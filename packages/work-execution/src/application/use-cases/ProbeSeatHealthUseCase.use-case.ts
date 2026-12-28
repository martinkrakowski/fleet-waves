/**
 * ProbeSeatHealthUseCase implements ProbeSeatHealthPort. A marked key is tried again off any
 * run, so healing spends no run's attempt. One call handles at most one key: the key probed
 * longest ago and not within five minutes, on a catalogue seat that builds it. Saving the
 * probe time before the probe keeps a crash from probing in a loop; a refused save means no
 * probe. Success removes the mark and records it as cleared; anything else keeps it. One
 * attention item per marked key is raised before the probe and resolved when it clears.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import { seatCredentialKeyOf, seatHealthAttentionKind } from '../../domain/seat-health.js';
import type { SeatCatalogSeat } from '../../domain/seat-selection.js';
import type {
  ProbeSeatHealthPort,
  ProbeSeatHealthRequest,
  ProbeSeatHealthResult,
} from '../ports/in/ProbeSeatHealthPort.in-port.js';
import type { SeatProbePort } from '../ports/out/SeatProbePort.out-port.js';
import type {
  SeatHealthMark,
  SeatHealthSaveResult,
  SeatHealthState,
  SeatHealthStorePort,
} from '../ports/out/SeatHealthStorePort.out-port.js';

/** Minutes a probed key rests before it may be probed again. */
const PROBE_COOLDOWN_MINUTES = 5;
const COOLDOWN_MS = PROBE_COOLDOWN_MINUTES * 60_000;
const PROBE_TOOL = 'opencode';

/** The attention body of one marked key: identifiers, the project as subject, a short summary. */
export interface SeatHealthAttentionBody {
  readonly kind: string;
  readonly subject: { readonly kind: 'project' };
  readonly workOrderId: null;
  readonly summary: string;
}

export interface ProbeSeatHealthDependencies {
  readonly store: SeatHealthStorePort;
  readonly probe: SeatProbePort;
  /** The catalogue seats, or `null` when the catalogue cannot be read. */
  readonly seats: () => readonly SeatCatalogSeat[] | null;
  readonly computeDigest: (text: string) => string;
  readonly raise: (body: SeatHealthAttentionBody) => Promise<unknown>;
  readonly resolve: (kind: string) => Promise<unknown>;
}

/** What a save decided: `stale` asks the caller to load again, everything else is final. */
type Saved = 'saved' | 'stale' | 'write-failed';

type RefusalReason = 'store-unreadable' | 'catalog-unreadable' | 'stale' | 'write-failed';

const refused = (reason: RefusalReason): ProbeSeatHealthResult => ({ outcome: 'refused', reason });

/** `<provider>|<tool>@<host>` split, or `null` when the key does not have the form. */
function partsOfKey(key: string): { provider: string; tool: string; host: string } | null {
  const bar = key.indexOf('|');
  const at = key.indexOf('@');
  if (bar < 1 || at < bar + 2) {
    return null;
  }
  return { provider: key.slice(0, bar), tool: key.slice(bar + 1, at), host: key.slice(at + 1) };
}

/** The catalogue seat that builds the key on its own host, or `null` when none does. */
function seatBuildingKey(
  seats: readonly SeatCatalogSeat[],
  host: string,
  key: string,
): SeatCatalogSeat | null {
  return seats.find((candidate) => seatCredentialKeyOf(candidate, host) === key) ?? null;
}

/** One mark a probe may try, with its seat and when it was last probed. */
interface Candidate {
  readonly mark: SeatHealthMark;
  readonly seat: SeatCatalogSeat;
  readonly parts: { readonly provider: string; readonly tool: string; readonly host: string };
  /** Millis of `lastProbeAtIso`, or `null` when the key was never probed. */
  readonly lastProbeMs: number | null;
}

/** The marks a probe may try: opencode keys a catalogue seat builds, outside the cooldown. */
function candidatesOf(state: SeatHealthState, seats: readonly SeatCatalogSeat[], nowMs: number): Candidate[] {
  const candidates: Candidate[] = [];
  for (const mark of state.marks) {
    const parts = partsOfKey(mark.key);
    if (parts === null || parts.tool !== PROBE_TOOL) {
      continue;
    }
    const seat = seatBuildingKey(seats, parts.host, mark.key);
    if (seat === null) {
      continue;
    }
    const lastProbeMs = parseIsoInstantMs(mark.lastProbeAtIso ?? '');
    if (lastProbeMs !== null && nowMs - lastProbeMs < COOLDOWN_MS) {
      continue;
    }
    candidates.push({ mark, seat, parts, lastProbeMs });
  }
  return candidates;
}

/** True when both marks come from the same refusal marking; a re-mark is a new one. */
function sameMark(a: SeatHealthMark, b: SeatHealthMark): boolean {
  return a.key === b.key && a.markedAtIso === b.markedAtIso && a.code === b.code;
}

/** The candidate probed longest ago; a key never probed is the oldest, a tie keeps the first. */
function oldestOf(candidates: readonly Candidate[]): Candidate | null {
  const ageOf = (candidate: Candidate): number => candidate.lastProbeMs ?? Number.NEGATIVE_INFINITY;
  return candidates.reduce<Candidate | null>(
    (oldest, next) => (oldest === null || ageOf(next) < ageOf(oldest) ? next : oldest),
    null,
  );
}

/** The attention body of one marked key: it names only provider, tool, host and code. */
function noticeOf(
  candidate: Candidate,
  computeDigest: (text: string) => string,
): SeatHealthAttentionBody {
  return {
    kind: seatHealthAttentionKind(computeDigest(candidate.mark.key)),
    subject: { kind: 'project' },
    workOrderId: null,
    summary: `The ${candidate.parts.provider} key of ${candidate.parts.tool} on ${candidate.parts.host} stays refused (${candidate.mark.code}).`,
  };
}

export class ProbeSeatHealthUseCase implements ProbeSeatHealthPort {
  constructor(private readonly deps: ProbeSeatHealthDependencies) {}

  async probe({ nowIso }: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult> {
    const state = await this.loadState();
    if (state === null) {
      return refused('store-unreadable');
    }
    const seats = this.readSeats();
    if (seats === null) {
      return refused('catalog-unreadable');
    }
    const nowMs = parseIsoInstantMs(nowIso);
    const chosen = nowMs === null ? null : oldestOf(candidatesOf(state, seats, nowMs));
    if (chosen === null) {
      return { outcome: 'none' };
    }
    await this.raiseNotice(chosen);
    const saved = await this.saveProbeTime(state, chosen.mark.key, nowIso);
    if (saved !== 'saved') {
      return refused(saved === 'stale' ? 'stale' : 'write-failed');
    }
    const answer = await this.runProbe(chosen);
    if (answer.outcome !== 'started') {
      return { outcome: 'probed', key: chosen.mark.key };
    }
    return this.clear(chosen, nowIso);
  }

  private async loadState(): Promise<SeatHealthState | null> {
    try {
      const loaded = await this.deps.store.load();
      return loaded.outcome === 'ok' ? loaded.state : null;
    } catch {
      return null;
    }
  }

  /** An unreadable catalogue, a throw included, is `null`: never an empty one. */
  private readSeats(): readonly SeatCatalogSeat[] | null {
    try {
      return this.deps.seats();
    } catch {
      return null;
    }
  }

  /** Advisory: a refused raise never fails the call. */
  private async raiseNotice(candidate: Candidate): Promise<void> {
    try {
      await this.deps.raise(noticeOf(candidate, this.deps.computeDigest));
    } catch {
      return undefined;
    }
  }

  /** Advisory: a refused resolve never fails the call. */
  private async resolveNotice(candidate: Candidate): Promise<void> {
    try {
      await this.deps.resolve(seatHealthAttentionKind(this.deps.computeDigest(candidate.mark.key)));
    } catch {
      return undefined;
    }
  }

  private async save(revision: number, next: Pick<SeatHealthState, 'marks' | 'cleared'>): Promise<Saved> {
    try {
      const saved: SeatHealthSaveResult = await this.deps.store.save(revision, next);
      if (saved.outcome === 'saved') {
        return 'saved';
      }
      return saved.reason === 'stale' ? 'stale' : 'write-failed';
    } catch {
      return 'write-failed';
    }
  }

  /** The probe time goes first, so a crash cannot probe the key in a loop. */
  private async saveProbeTime(state: SeatHealthState, key: string, nowIso: string): Promise<Saved> {
    const marks = state.marks.map((mark) =>
      mark.key === key ? { ...mark, lastProbeAtIso: nowIso } : mark,
    );
    return this.save(state.revision, { marks, cleared: state.cleared });
  }

  private async runProbe(candidate: Candidate): Promise<Awaited<ReturnType<SeatProbePort['probe']>>> {
    try {
      const { variant, agent } = candidate.seat;
      return await this.deps.probe.probe({
        host: candidate.parts.host,
        model: candidate.seat.model,
        ...(variant === undefined ? {} : { variant }),
        ...(agent === undefined ? {} : { agent }),
      });
    } catch {
      return { outcome: 'unknown' };
    }
  }

  /** Reload keeps another writer's marks; the mark goes, the clear time comes, then the notice closes. */
  private async clear(candidate: Candidate, nowIso: string): Promise<ProbeSeatHealthResult> {
    const key = candidate.mark.key;
    const state = await this.loadState();
    if (state === null) {
      return { outcome: 'probed', key };
    }
    const current = state.marks.find((mark) => mark.key === key);
    if (current === undefined || !sameMark(current, candidate.mark)) {
      return { outcome: 'probed', key };
    }
    const marks = state.marks.filter((mark) => mark.key !== key);
    const cleared = [...state.cleared, { key, clearedAtIso: nowIso }];
    if ((await this.save(state.revision, { marks, cleared })) !== 'saved') {
      return { outcome: 'probed', key };
    }
    await this.resolveNotice(candidate);
    return { outcome: 'cleared', key };
  }
}

/**
 * ProbeSeatHealthUseCase implements ProbeSeatHealthPort. A marked key is tried again off any
 * run, so healing spends no run's attempt. One call probes at most one key: the key probed
 * longest ago and not within five minutes, on a catalogue seat that builds it. Saving the
 * probe time before the probe keeps a crash from probing in a loop; a refused save means no
 * probe. Success removes the mark and records it as cleared; anything else keeps it.
 *
 * Notices follow the marks through one step, `settle`, run first and last: every marked key,
 * probed or not, has its notice raised, and every key the store lists as cleared has its notice
 * closed. Both calls may be repeated, so a call that was cut off at any point is repaired by the
 * next one. The store's revision tells whether another writer came in between.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import { isSeatInactive } from '../../domain/seat-availability.js';
import { seatCredentialKeyOf, seatHealthAttentionKind } from '../../domain/seat-health.js';
import type { SeatCatalogSeat } from '../../domain/seat-selection.js';
import type {
  ProbeSeatHealthPort,
  ProbeSeatHealthRequest,
  ProbeSeatHealthResult,
  SeatHealthNotices,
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
/** Probes one key may start per UTC day before it rests until the next day. */
export const PROBE_MAX_PER_KEY_PER_DAY = 24;
const PROBE_TOOL = 'opencode';

function utcDayOf(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10);
}

/** Probes already counted on the UTC day of `nowMs`; zero on a later day or an unprobed mark. */
function probesOnDay(mark: SeatHealthMark, lastProbeMs: number | null, nowMs: number): number {
  if (lastProbeMs === null || (lastProbeMs < nowMs && utcDayOf(lastProbeMs) !== utcDayOf(nowMs))) {
    return 0;
  }
  const count = mark.dailyProbeCount;
  return count !== undefined && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** The attention body of one marked key: identifiers, the project as subject, a short summary. */
export interface SeatHealthAttentionBody {
  readonly kind: string;
  readonly subject: { readonly kind: 'project' };
  readonly workOrderId: null;
  readonly summary: string;
}

/**
 * What one notice call says: the item was raised or closed, or the call refused. A thrown
 * call counts as a refusal, so a caller never has to tell a throw from an answer.
 */
export type SeatHealthNoticeResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened' | 'resolved' | 'unchanged' | 'not-found' }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface ProbeSeatHealthDependencies {
  readonly store: SeatHealthStorePort;
  readonly probe: SeatProbePort;
  /** The catalogue seats, or `null` when the catalogue cannot be read. */
  readonly seats: () => readonly SeatCatalogSeat[] | null;
  readonly computeDigest: (text: string) => string;
  /** Raises the notice of one marked key; a refusal is reported by the call, never swallowed. */
  readonly raise: (body: SeatHealthAttentionBody) => Promise<SeatHealthNoticeResult>;
  /** Closes the notice of one key; a refusal is reported by the call, never swallowed. */
  readonly resolve: (kind: string) => Promise<SeatHealthNoticeResult>;
}

/** Rounds of one settling before it leaves the rest to the next call: other writers keep coming first. */
const MAX_SETTLE_ROUNDS = 3;

type Saved = 'saved' | 'stale' | 'write-failed';

type RefusalReason = 'store-unreadable' | 'catalog-unreadable' | 'stale' | 'write-failed';

const refused = (reason: RefusalReason, notices: SeatHealthNotices): ProbeSeatHealthResult => ({
  outcome: 'refused',
  reason,
  notices,
});

/** What one settling found: the state it read last, and whether the notices agree with it. */
interface Settled {
  readonly state: SeatHealthState | null;
  readonly notices: SeatHealthNotices;
}

/** The parts of a seat key: the provider, the tool and the host it lives on. */
interface KeyParts {
  readonly provider: string;
  readonly tool: string;
  readonly host: string;
}

/** `<provider>|<tool>@<host>` split, or `null` when the key does not have the form. */
function partsOfKey(key: string): KeyParts | null {
  const bar = key.indexOf('|');
  const at = key.indexOf('@');
  if (bar < 1 || at < bar + 2) {
    return null;
  }
  return { provider: key.slice(0, bar), tool: key.slice(bar + 1, at), host: key.slice(at + 1) };
}

/** The active catalogue seat that builds the key on its own host, or `null` when none does. */
function seatBuildingKey(
  seats: readonly SeatCatalogSeat[],
  host: string,
  key: string,
  nowIso: string,
): SeatCatalogSeat | null {
  return (
    seats.find((candidate) => !isSeatInactive(candidate, nowIso) && seatCredentialKeyOf(candidate, host) === key) ?? null
  );
}

/** One mark a probe may try, with its seat and when it was last probed. */
interface Candidate {
  readonly mark: SeatHealthMark;
  readonly seat: SeatCatalogSeat;
  readonly parts: KeyParts;
  /** Millis of `lastProbeAtIso`, or `null` when the key was never probed. */
  readonly lastProbeMs: number | null;
}

/** The marks a probe may try: opencode keys an active catalogue seat builds, outside the cooldown and daily cap. */
function candidatesOf(
  state: SeatHealthState,
  seats: readonly SeatCatalogSeat[],
  nowMs: number,
  nowIso: string,
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const mark of state.marks) {
    const parts = partsOfKey(mark.key);
    if (parts === null || parts.tool !== PROBE_TOOL) {
      continue;
    }
    const seat = seatBuildingKey(seats, parts.host, mark.key, nowIso);
    if (seat === null) {
      continue;
    }
    const lastProbeMs = parseIsoInstantMs(mark.lastProbeAtIso ?? '');
    // Either way: a time ahead of a clock that was set back must not rest the key until then.
    if (lastProbeMs !== null && Math.abs(nowMs - lastProbeMs) < COOLDOWN_MS) {
      continue;
    }
    if (probesOnDay(mark, lastProbeMs, nowMs) >= PROBE_MAX_PER_KEY_PER_DAY) {
      continue;
    }
    candidates.push({ mark, seat, parts, lastProbeMs });
  }
  return candidates;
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
function noticeOf(mark: SeatHealthMark, kind: string): SeatHealthAttentionBody {
  const parts = partsOfKey(mark.key);
  const name = parts === null ? 'A seat key' : `The ${parts.provider} key of ${parts.tool} on ${parts.host}`;
  return {
    kind,
    subject: { kind: 'project' },
    workOrderId: null,
    summary: `${name} stays refused (${mark.code}).`,
  };
}

/** A throw counts as a refusal: either way the notice is not known to be as asked. */
async function isAccepted(call: () => Promise<SeatHealthNoticeResult>): Promise<boolean> {
  try {
    return (await call()).outcome !== 'refused';
  } catch {
    return false;
  }
}

/** True when this call's clear is already in the store under the given time. */
function hasClear(state: SeatHealthState, key: string, nowIso: string): boolean {
  return state.cleared.some((entry) => entry.key === key && entry.clearedAtIso === nowIso);
}

/** True when the stored mark is still the chosen one, with the probe time this call wrote. */
function isOwnMark(state: SeatHealthState, chosen: SeatHealthMark, nowIso: string): boolean {
  const mark = state.marks.find((entry) => entry.key === chosen.key);
  return (
    mark?.markedAtIso === chosen.markedAtIso &&
    mark?.code === chosen.code &&
    mark?.lastProbeAtIso === nowIso
  );
}

export class ProbeSeatHealthUseCase implements ProbeSeatHealthPort {
  constructor(private readonly deps: ProbeSeatHealthDependencies) {}

  async probe({ nowIso }: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult> {
    /** Every key this call has read, so a notice is closed even when the store no longer lists its key. */
    const known = new Set<string>();
    const { state, notices } = await this.settle(known, null);
    if (state === null) {
      return refused('store-unreadable', notices);
    }
    const seats = this.readSeats();
    if (seats === null) {
      return refused('catalog-unreadable', notices);
    }
    const nowMs = parseIsoInstantMs(nowIso);
    if (nowMs === null) {
      return { outcome: 'none', notices };
    }
    const chosen = oldestOf(candidatesOf(state, seats, nowMs, nowIso));
    if (chosen === null) {
      return { outcome: 'none', notices };
    }
    const settledRevision = notices === 'settled' ? state.revision : null;
    const saved = await this.saveProbeTime(state, chosen.mark.key, nowIso, nowMs);
    if (saved !== 'saved') {
      return refused(saved, (await this.settle(known, settledRevision)).notices);
    }
    // The save went through on the revision read, so the next one is this call's own.
    const ownRevision = state.revision + 1;
    const answer = await this.runProbe(chosen);
    const isCleared = answer.outcome === 'started' && (await this.clear(chosen, nowIso));
    const last = await this.settle(known, settledRevision === null ? null : ownRevision);
    return { outcome: isCleared ? 'cleared' : 'probed', key: chosen.mark.key, notices: last.notices };
  }

  /**
   * Brings the notices in line with the marks until the store still has the revision they were
   * aligned to. A refused notice call ends it: the next settling tries again.
   */
  private async settle(known: Set<string>, settledRevision: number | null): Promise<Settled> {
    let aligned = settledRevision;
    let state = await this.loadState();
    for (let round = 0; round < MAX_SETTLE_ROUNDS; round += 1) {
      if (state === null || state.revision === aligned) {
        break;
      }
      if (!(await this.alignNotices(state, known))) {
        return { state, notices: 'unsettled' };
      }
      aligned = state.revision;
      state = await this.loadState();
    }
    return { state, notices: state !== null && state.revision === aligned ? 'settled' : 'unsettled' };
  }

  /** One raise per marked key and one close per other known key; a refusal does not keep the rest back. */
  private async alignNotices(state: SeatHealthState, known: Set<string>): Promise<boolean> {
    for (const { key } of [...state.marks, ...state.cleared]) {
      known.add(key);
    }
    const markedKinds = new Set(state.marks.map((mark) => this.kindOf(mark.key)));
    let areAllAccepted = true;
    for (const mark of state.marks) {
      const isRaised = await isAccepted(() => this.deps.raise(noticeOf(mark, this.kindOf(mark.key))));
      areAllAccepted &&= isRaised;
    }
    // A kind holds a short digest: one that a marked key shares stays open.
    const unmarkedKinds = new Set([...known].map((key) => this.kindOf(key)).filter((kind) => !markedKinds.has(kind)));
    for (const kind of unmarkedKinds) {
      const isClosed = await isAccepted(() => this.deps.resolve(kind));
      areAllAccepted &&= isClosed;
    }
    return areAllAccepted;
  }

  private kindOf(key: string): string {
    return seatHealthAttentionKind(this.deps.computeDigest(key));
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

  /** The probe time and its daily count go first, so a crash cannot probe the key in a loop. */
  private async saveProbeTime(state: SeatHealthState, key: string, nowIso: string, nowMs: number): Promise<Saved> {
    const marks = state.marks.map((mark) => {
      if (mark.key !== key) {
        return mark;
      }
      const lastProbeMs = parseIsoInstantMs(mark.lastProbeAtIso ?? '');
      return {
        ...mark,
        lastProbeAtIso: nowIso,
        dailyProbeCount: probesOnDay(mark, lastProbeMs, nowMs) + 1,
      };
    });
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

  /**
   * Removes the mark after a started probe, retrying through revisions other writers advanced.
   * True when the store holds this call's clear.
   */
  private async clear(chosen: Candidate, nowIso: string): Promise<boolean> {
    const { key } = chosen.mark;
    for (let round = 0; round < MAX_SETTLE_ROUNDS; round += 1) {
      const state = await this.loadState();
      if (state === null) {
        return false;
      }
      const isCleared = hasClear(state, key, nowIso);
      const mark = state.marks.find((entry) => entry.key === key);
      if (mark === undefined) {
        return isCleared;
      }
      // A mark cleared and set again meanwhile can look the same, and it must stay.
      if (isCleared || !isOwnMark(state, chosen.mark, nowIso)) {
        return false;
      }
      const marks = state.marks.filter((entry) => entry.key !== key);
      const cleared = [...state.cleared, { key, clearedAtIso: nowIso }];
      const saved = await this.save(state.revision, { marks, cleared });
      if (saved === 'saved') {
        return true;
      }
      if (saved === 'stale') {
        continue;
      }
      // A save reported as failed may have been stored.
      const after = await this.loadState();
      return after !== null && after.marks.every((entry) => entry.key !== key) && hasClear(after, key, nowIso);
    }
    await this.restore(chosen, nowIso);
    return false;
  }

  /**
   * Puts the earlier probe time back when every clear save lost the revision, so the key is not
   * cooled down. Only a probe from the same UTC day is rewound: crossing midnight keeps the new
   * probe time and its incremented count, so the daily cap stays on the day it belongs to.
   */
  private async restore(chosen: Candidate, nowIso: string): Promise<void> {
    const { key } = chosen.mark;
    const nowMs = parseIsoInstantMs(nowIso);
    if (
      nowMs === null ||
      chosen.lastProbeMs === null ||
      utcDayOf(chosen.lastProbeMs) !== utcDayOf(nowMs)
    ) {
      return;
    }
    for (let round = 0; round < MAX_SETTLE_ROUNDS; round += 1) {
      const state = await this.loadState();
      if (state === null || hasClear(state, key, nowIso) || !isOwnMark(state, chosen.mark, nowIso)) {
        return;
      }
      const marks = state.marks.map((mark) =>
        mark.key === key ? { ...mark, lastProbeAtIso: chosen.mark.lastProbeAtIso } : mark,
      );
      if ((await this.save(state.revision, { marks, cleared: state.cleared })) !== 'stale') {
        return;
      }
    }
  }
}

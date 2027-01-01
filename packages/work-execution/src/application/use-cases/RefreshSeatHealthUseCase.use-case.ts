/**
 * RefreshSeatHealthUseCase implements RefreshSeatHealthPort. A dispatch that a provider refused leaves a refused
 * `dispatch` entry whose detail is the closed refusal code; a lane that ended on a billing refusal leaves a completed
 * `collect` entry with the stop reason `payment`. The attempt record names the runner that was asked.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import type { ProviderRefusalCode } from '../../domain/park-causes.js';
import {
  SEAT_HEALTH_WINDOW_MINUTES,
  seatCredentialKeyOf,
  unhealthyKeysOf,
  type SeatRefusal,
} from '../../domain/seat-health.js';
import { SEAT_HEALTH_MAX_MARKS } from '../ports/out/SeatHealthStorePort.out-port.js';
import type {
  RefreshSeatHealthPort,
  RefreshSeatHealthRefusalReason,
  RefreshSeatHealthRequest,
  RefreshSeatHealthResult,
} from '../ports/in/RefreshSeatHealthPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type {
  SeatHealthClearedKey,
  SeatHealthMark,
  SeatHealthSaveResult,
  SeatHealthState,
  SeatHealthStorePort,
} from '../ports/out/SeatHealthStorePort.out-port.js';

const WINDOW_MS = SEAT_HEALTH_WINDOW_MINUTES * 60_000;

/** The codes that speak against a credential; a rate limit passes on its own. */
type CountedCode = Exclude<ProviderRefusalCode, 'rate-limit'>;

interface CountedRefusal extends SeatRefusal {
  readonly code: CountedCode;
}

export interface RefreshSeatHealthDependencies {
  readonly store: SeatHealthStorePort;
  readonly journal: Pick<ExecutionJournalPort, 'listAllJournalEntries' | 'listJournalEntriesForAttempt'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'findAttemptById' | 'listAllAttempts'>;
}

const refused = (reason: RefreshSeatHealthRefusalReason): RefreshSeatHealthResult => ({ outcome: 'refused', reason });

/** One attempt whose read threw: distinct from a known absence, never cached as `null`. */
const UNREADABLE = Symbol('unreadable-attempt');

/** New marks take precedence over stored ones; at most the cap survive, in their original relative order. */
function cappedMarks(
  existing: readonly SeatHealthMark[],
  added: readonly SeatHealthMark[],
): SeatHealthMark[] {
  if (existing.length + added.length <= SEAT_HEALTH_MAX_MARKS) {
    return [...existing, ...added];
  }
  const keptAdded = added.slice(-SEAT_HEALTH_MAX_MARKS);
  const room = SEAT_HEALTH_MAX_MARKS - keptAdded.length;
  const keptExisting =
    room === 0
      ? []
      : existing
          .map((mark, index) => ({ mark, index, atMs: parseIsoInstantMs(mark.markedAtIso) ?? Number.NEGATIVE_INFINITY }))
          .sort((left, right) => left.atMs - right.atMs || left.index - right.index)
          .slice(-room)
          .sort((left, right) => left.index - right.index)
          .map(({ mark }) => mark);
  return [...keptAdded, ...keptExisting];
}

/** The stored marks the cap left out, in the stored order; a new mark that did not fit is none of them. */
function droppedMarks(
  existing: readonly SeatHealthMark[],
  kept: readonly SeatHealthMark[],
): SeatHealthMark[] {
  const keptKeys = new Set(kept.map(({ key }) => key));
  return existing.filter((mark) => !keptKeys.has(mark.key));
}

/**
 * The dropped stored marks join the cleared list, so the notice of each one closes. A key already cleared keeps one
 * entry: the older one is left out and the new one stands at the end.
 */
function clearedWith(
  cleared: readonly SeatHealthClearedKey[],
  dropped: readonly SeatHealthMark[],
  nowIso: string,
): readonly SeatHealthClearedKey[] {
  if (dropped.length === 0) {
    return cleared;
  }
  const droppedKeys = new Set(dropped.map(({ key }) => key));
  return [
    ...cleared.filter((entry) => !droppedKeys.has(entry.key)),
    ...dropped.map(({ key }) => ({ key, clearedAtIso: nowIso })),
  ];
}

function countedCodeOf(entry: ActionJournalEntryRecord): CountedCode | null {
  if (entry.action === 'collect' && entry.status === 'completed' && entry.stopReason === 'payment') {
    return 'provider-billing';
  }
  if (entry.action !== 'dispatch' || entry.status !== 'refused') {
    return null;
  }
  return entry.detail === 'provider-billing' || entry.detail === 'provider-auth' ? entry.detail : null;
}

function isInWindow(atIso: string, nowMs: number): boolean {
  const atMs = parseIsoInstantMs(atIso);
  return atMs !== null && atMs <= nowMs && nowMs - atMs <= WINDOW_MS;
}

/** The code of the key's newest refusal; the one listed later wins a tie. */
function newestCodeOf(refusals: readonly CountedRefusal[], key: string): CountedCode {
  const ofKey = refusals.filter((refusal) => refusal.key === key);
  return ofKey.reduce(
    (newest, next) => (parseIsoInstantMs(next.atIso)! >= parseIsoInstantMs(newest.atIso)! ? next : newest),
    ofKey[0]!,
  ).code;
}

export class RefreshSeatHealthUseCase implements RefreshSeatHealthPort {
  constructor(private readonly deps: RefreshSeatHealthDependencies) {}

  async refresh({ nowIso }: RefreshSeatHealthRequest): Promise<RefreshSeatHealthResult> {
    const state = await this.loadState();
    if (state === null) {
      return refused('store-unreadable');
    }
    let refusals: readonly CountedRefusal[];
    try {
      refusals = await this.refusalsUpTo(nowIso);
    } catch {
      return refused('journal-unreadable');
    }
    const clearedAtByKey = new Map(state.cleared.map((entry) => [entry.key, entry.clearedAtIso]));
    const marked = new Set(state.marks.map((mark) => mark.key));
    const added = unhealthyKeysOf({ refusals, nowIso, clearedAtByKey }).filter((key) => !marked.has(key));
    if (added.length === 0) {
      return { outcome: 'unchanged', added };
    }
    const marks = added.map(
      (key): SeatHealthMark => ({ key, markedAtIso: nowIso, code: newestCodeOf(refusals, key), lastProbeAtIso: null }),
    );
    // The cap drops stored marks to make room, never new ones: every new key that fits under it is marked.
    const kept = cappedMarks(state.marks, marks);
    const cleared = clearedWith(state.cleared, droppedMarks(state.marks, kept), nowIso);
    const saved = await this.save(state, kept, cleared);
    if (saved.outcome === 'saved') {
      const keys = new Set(kept.map((mark) => mark.key));
      return { outcome: 'marked', added: added.filter((key) => keys.has(key)) };
    }
    return refused(saved.reason === 'stale' ? 'stale' : 'write-failed');
  }

  private async loadState(): Promise<SeatHealthState | null> {
    try {
      const loaded = await this.deps.store.load();
      return loaded.outcome === 'ok' ? loaded.state : null;
    } catch {
      return null;
    }
  }

  private async save(
    state: SeatHealthState,
    marks: readonly SeatHealthMark[],
    cleared: readonly SeatHealthClearedKey[],
  ): Promise<SeatHealthSaveResult> {
    try {
      return await this.deps.store.save(state.revision, { marks, cleared });
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  /** The counted refusals of the window, each under the key of the seat that was asked. Throws when all needed reads fail. */
  private async refusalsUpTo(nowIso: string): Promise<CountedRefusal[]> {
    const nowMs = parseIsoInstantMs(nowIso);
    if (nowMs === null) {
      return [];
    }
    const keyByAttempt = new Map<string, string | null | typeof UNREADABLE>();
    const seen = new Set<string>();
    const refusals: CountedRefusal[] = [];
    let readAttempts = 0;
    let failedAttempts = 0;
    for (const entry of await this.entriesUpTo(nowMs)) {
      const code = countedCodeOf(entry);
      if (code === null) {
        continue;
      }
      // An attempt can be collected again: that repeats its first refusal, however old, and is never a new one.
      const repeated = entry.action === 'collect' && seen.has(entry.attemptId);
      seen.add(entry.attemptId);
      if (repeated || !isInWindow(entry.recordedAtIso, nowMs)) {
        continue;
      }
      if (!keyByAttempt.has(entry.attemptId)) {
        try {
          keyByAttempt.set(entry.attemptId, await this.keyOfAttempt(entry.attemptId));
          readAttempts += 1;
        } catch {
          keyByAttempt.set(entry.attemptId, UNREADABLE);
          failedAttempts += 1;
        }
      }
      const key = keyByAttempt.get(entry.attemptId) ?? null;
      if (key !== null && key !== UNREADABLE) {
        refusals.push({ key, code, atIso: entry.recordedAtIso });
      }
    }
    if (readAttempts === 0 && failedAttempts > 0) {
      throw new Error('journal-unreadable');
    }
    return refusals;
  }

  /** Every entry when the journal lists them at once, otherwise those of the attempts updated in the window. */
  private async entriesUpTo(nowMs: number): Promise<readonly ActionJournalEntryRecord[]> {
    const listed = await this.deps.journal.listAllJournalEntries?.();
    if (listed?.outcome === 'listed') {
      return listed.entries;
    }
    const entries: ActionJournalEntryRecord[] = [];
    let readAttempts = 0;
    let failedAttempts = 0;
    for (const attempt of await this.deps.attempts.listAllAttempts()) {
      if (isInWindow(attempt.updatedAtIso, nowMs)) {
        try {
          entries.push(...(await this.deps.journal.listJournalEntriesForAttempt(attempt.id)));
          readAttempts += 1;
        } catch {
          failedAttempts += 1;
        }
      }
    }
    if (readAttempts === 0 && failedAttempts > 0) {
      throw new Error('journal-unreadable');
    }
    return entries;
  }

  private async keyOfAttempt(attemptId: string): Promise<string | null> {
    const runner = (await this.deps.attempts.findAttemptById(attemptId))?.runner;
    return runner?.model ? seatCredentialKeyOf({ model: runner.model, tool: runner.kind }, runner.hostName) : null;
  }
}

// EX-3b: the pure compaction policy. Decides which stored records may be
// removed from the attempt-scoped stores (`attempts.json`, `journal.json`,
// `reservations.json`) without breaking the invariant that no live run, held
// reservation or uncollected attempt references a removed record. Pure domain
// code: no clock, no filesystem, no I/O.
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
} from './execution-records.js';
import { laneRunJournalState } from './lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import type { LaneRunRecord } from './lane-run-records.js';
import type { AttemptStateValue } from './value-objects/AttemptState.vo.js';
import { LANE_RUN_TERMINAL_STATES } from './value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** Attempt states that are terminal and collected: only these may be compacted. */
export const COMPACTABLE_ATTEMPT_STATES: readonly AttemptStateValue[] = ['collected', 'cancelled'];

/** Journal statuses that prove the entry's action is finished; an attempt named only by these may go. */
export const COMPACTABLE_JOURNAL_STATUSES: readonly ActionJournalEntryRecord['status'][] = ['completed', 'refused'];

export interface AttemptScopedCompactionInput {
  readonly attempts: readonly AttemptRecord[];
  readonly reservations: readonly CapacityReservationRecord[];
  readonly journalEntries: readonly ActionJournalEntryRecord[];
  /** The attempt ids a live (non-terminal) lane run still lists. */
  readonly liveRunAttemptIds: readonly string[];
}

export interface AttemptScopedCompactionPlan {
  readonly removableAttemptIds: readonly string[];
  readonly removableReservationIds: readonly string[];
  readonly removableJournalEntryIds: readonly string[];
}

/**
 * The attempt ids that are protected for a reason of their own: a live run
 * lists the attempt, a held reservation holds it, an unfinished journal entry
 * names it, or it is uncollected/live.
 */
function protectionSeedIds(input: AttemptScopedCompactionInput): readonly string[] {
  return [
    ...input.liveRunAttemptIds,
    ...input.reservations.filter((reservation) => reservation.held).map((reservation) => reservation.attemptId),
    ...input.journalEntries
      .filter((entry) => !COMPACTABLE_JOURNAL_STATUSES.includes(entry.status))
      .map((entry) => entry.attemptId),
    ...input.attempts
      .filter((attempt) => !COMPACTABLE_ATTEMPT_STATES.includes(attempt.state))
      .map((attempt) => attempt.id),
  ];
}

/**
 * Every seed id and the ids of all the attempts it came from. An id with no
 * record ends a chain; each id is walked once, so a circle ends too. Pure.
 */
function withEarlierAttemptIds(
  seedIds: readonly string[],
  attempts: readonly AttemptRecord[],
): ReadonlySet<string> {
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  const ids = new Set<string>();
  for (const seedId of seedIds) {
    let currentId: string | null = seedId;
    while (currentId !== null && !ids.has(currentId)) {
      ids.add(currentId);
      currentId = byId.get(currentId)?.priorAttemptId ?? null;
    }
  }
  return ids;
}

export function planAttemptScopedCompaction(
  input: AttemptScopedCompactionInput,
): AttemptScopedCompactionPlan {
  // 1. Protected attempt ids: every attempt with a reason of its own to be
  //    kept, and all the attempts that such an attempt came from.
  const protectedAttemptIds = withEarlierAttemptIds(protectionSeedIds(input), input.attempts);

  // 2. Removable attempts: terminal and not protected.
  const removableAttemptIds = input.attempts
    .filter((attempt) => COMPACTABLE_ATTEMPT_STATES.includes(attempt.state) && !protectedAttemptIds.has(attempt.id))
    .map((attempt) => attempt.id);
  const removableAttemptIdSet = new Set(removableAttemptIds);

  // 3. Removable journal entries: terminal entries of removable attempts. An
  //    entry of a kept attempt stays, so no kept entry ever names a removed
  //    attempt.
  const removableJournalEntryIds: string[] = [];
  for (const entry of input.journalEntries) {
    if (COMPACTABLE_JOURNAL_STATUSES.includes(entry.status) && removableAttemptIdSet.has(entry.attemptId)) {
      removableJournalEntryIds.push(entry.id);
    }
  }

  // 4. Removable reservations: released reservations of removable attempts. A
  //    held reservation is never removable; a released reservation of a kept
  //    attempt stays.
  const removableReservationIds: string[] = [];
  for (const reservation of input.reservations) {
    if (!reservation.held && removableAttemptIdSet.has(reservation.attemptId)) {
      removableReservationIds.push(reservation.id);
    }
  }

  return { removableAttemptIds, removableReservationIds, removableJournalEntryIds };
}

/**
 * EX-3c: the attempt ids every live (non-terminal) lane run still lists. A run
 * is live unless its last conduct entry is terminal; a run with no journal
 * entry reads as `ready`, so its attempts are protected. Pure.
 */
export function liveRunAttemptIds(
  runs: readonly LaneRunRecord[],
  journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
): readonly string[] {
  const ids = new Set<string>();
  for (const run of runs) {
    const state = laneRunJournalState(journals.get(run.runId) ?? [], run.runId);
    const terminal = (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
    if (!terminal) {
      for (const attemptId of run.attemptIds) {
        ids.add(attemptId);
      }
    }
  }
  return [...ids];
}

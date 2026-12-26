// @generated outbound contract scaffold — refined for migration step 1.
/**
 * ExecutionJournalPort: atomically record intent, capacity and action
 * receipts. Intent is durable before the subprocess runs; a host has one
 * designated dispatcher until shared arbitration is implemented.
 */

import type {
  ActionJournalEntryRecord,
  CapacityReservationRecord,
} from '../../../domain/execution-records.js';
import type { StartIncompleteFact } from '../../../domain/start-incomplete-fact.js';

/** A capacity reservation before a physical slot index is assigned under the lock. */
export type CapacityReservationClaim = Omit<CapacityReservationRecord, 'slotIndex'>;

/** One attempt's claim on one slot under its host's shared budget. */
export interface ReserveCapacityAtomicallyRequest {
  /** The attempt claiming the slot; it must hold no active reservation. */
  readonly attemptId: string;
  /**
   * The claiming host's shared slot budget. Required only when
   * `selectRecord` is absent (H9a2); with a selector the chosen host's
   * `maxLanes` arbitrates instead.
   */
  readonly maxSlots?: number;
  /**
   * The reservation appended when the claim is granted; `slotIndex` is
   * assigned under the lock. Required only when `selectRecord` is absent
   * (H9a2); with a selector the selected claim is appended instead.
   */
  readonly record?: CapacityReservationClaim;
  /**
   * Busy-worktree arbitration, run under the reservations lock after the held
   * reservations are re-read (Opus note on #58). It receives the freshly read
   * held reservations and decides whether the claim's worktree is already
   * busy; a busy verdict refuses the claim without writing. Keeping the check
   * inside the lock means a conflicting reservation that lands while the
   * claim is in flight is still seen.
   */
  readonly checkBusyWorktree?: (
    held: readonly CapacityReservationRecord[],
  ) => Promise<BusyWorktreeCheck>;
  /**
   * In-lock record selection (H9a2). When supplied it runs under the
   * reservations lock on the freshly read held reservations and decides which
   * claim — and which host's slot budget — arbitrates, or reports that no
   * candidate host has a free slot (`no-capacity`) or refuses with a reason.
   * When absent, `record` and `maxSlots` arbitrate as before.
   * `allReservations` is every reservation record, released ones included,
   * oldest first, read under the same lock as `held`.
   */
  readonly selectRecord?: (
    held: readonly CapacityReservationRecord[],
    allReservations?: readonly CapacityReservationRecord[],
  ) => Promise<SelectRecordUnderLockVerdict>;
}

/** The verdict of an in-lock record selection (H9a2). */
export type SelectRecordUnderLockVerdict =
  | {
      readonly outcome: 'selected';
      /** The claim appended when arbitration grants the slot. */
      readonly record: CapacityReservationClaim;
      /** The selected host's slot budget. */
      readonly maxSlots: number;
    }
  | { readonly outcome: 'no-capacity' }
  | { readonly outcome: 'refused'; readonly reason: string };

/** The busy-worktree verdict of a claim, decided under the lock. */
export type BusyWorktreeCheck =
  | { readonly outcome: 'ok' }
  | { readonly outcome: 'busy-worktree'; readonly blockingAttemptId: string };

export type ReserveCapacityAtomicallyResult =
  | { readonly outcome: 'reserved'; readonly reservation: CapacityReservationRecord }
  | {
      readonly outcome: 'duplicate-attempt';
      readonly attemptId: string;
      readonly existingReservationId: string;
    }
  | {
      readonly outcome: 'busy-worktree';
      readonly blockingAttemptId: string;
    }
  | {
      readonly outcome: 'no-free-slot';
      readonly heldCount: number;
      readonly maxSlots: number;
    }
  | { readonly outcome: 'no-capacity' }
  | { readonly outcome: 'refused'; readonly reason: string };

/**
 * A fenced capacity release (plan §3.9.2, "Releases are fenced"): the reaper
 * releases a leaked slot only while the attempt it read is still the attempt
 * it holds and the reservation it read is still the reservation it holds.
 */
export interface ReleaseCapacityReservationIfUnchangedRequest {
  /** The attempt whose reservation is released. */
  readonly attemptId: string;
  /** The reservation the caller read; another held reservation is `changed`. */
  readonly reservationId: string;
  /** The attempt revision the caller read (`record.revision ?? 0`), or `null` when the caller read the attempt as absent. */
  readonly attemptRevision: number | null;
  /** The moment the release is recorded. */
  readonly releasedAtIso: string;
  /**
   * The `reservedAtIso` the caller read. When present, a held reservation
   * whose `reservedAtIso` differs (a retry refreshed it) is `changed`.
   */
  readonly reservedAtIso?: string;
  /**
   * Re-reads the attempt's current revision while the reservations lock is
   * held — the same in-lock callback shape as `checkBusyWorktree` in
   * `reserveCapacityAtomically`. It returns the attempt's current revision, or
   * null when the attempt is known to be absent, and throws when the attempt
   * cannot be read (the release is then `attempt-unknown`). It is required:
   * without it the attempt side of the fence cannot be checked.
   */
  readonly readAttemptRevision: () => Promise<number | null>;
}

export type ReleaseCapacityReservationIfUnchangedResult =
  | { readonly outcome: 'released'; readonly reservationId: string }
  | { readonly outcome: 'changed' }
  | { readonly outcome: 'not-held' }
  | { readonly outcome: 'unknown'; readonly reason: 'unreadable' | 'attempt-unknown' | 'lock-timeout' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' };

/** A conditional refresh of one held reservation's `reservedAtIso` (a retry reusing it). */
export interface RefreshCapacityReservationIfHeldRequest {
  readonly attemptId: string;
  /** The reservation the caller read. */
  readonly reservationId: string;
  /** The `reservedAtIso` the caller read; any other value is `changed`. */
  readonly observedReservedAtIso: string;
  /** The new `reservedAtIso`. */
  readonly refreshedAtIso: string;
}

export type RefreshCapacityReservationIfHeldResult =
  | { readonly outcome: 'refreshed'; readonly reservation: CapacityReservationRecord }
  | { readonly outcome: 'changed' }
  | { readonly outcome: 'not-held' }
  | { readonly outcome: 'unknown'; readonly reason: 'unreadable' | 'lock-timeout' };

/**
 * The answer of `listAllJournalEntries`: every entry across every attempt, or
 * `per-attempt-only` when the store cannot list them in one bounded read.
 */
export type ListAllJournalEntriesResult =
  | { readonly outcome: 'listed'; readonly entries: readonly ActionJournalEntryRecord[] }
  | { readonly outcome: 'per-attempt-only' };

/** One journal entry named, without its content. */
export interface JournalEntryRef {
  readonly id: string;
  readonly attemptId: string;
}

export interface ExecutionJournalPort {
  /** Append one journal entry; the journal is append-only evidence. */
  /**
   * `options.lockTimeoutMs` lowers (never raises) the lock wait for this append, so a
   * caller sharing one deadline across several appends can bound the whole batch.
   */
  appendJournalEntry(
    entry: ActionJournalEntryRecord,
    options?: { readonly lockTimeoutMs?: number },
  ): Promise<void>;

  /** List the journal entries for one attempt in recorded order. */
  listJournalEntriesForAttempt(attemptId: string): Promise<readonly ActionJournalEntryRecord[]>;

  /**
   * The id and attempt of every journal entry of the given attempts, in ONE pass over the journal, whatever its
   * layout. A throw means the journal cannot be read whole, never a shorter list.
   */
  listJournalEntryRefs?(attemptIds: ReadonlySet<string>): Promise<readonly JournalEntryRef[]>;

  /**
   * List every journal entry across all attempts in one bounded read. A throw
   * means the journal is unreadable, never an empty list. `per-attempt-only`
   * means the store cannot answer in one read: use the per-attempt read.
   */
  listAllJournalEntries?(): Promise<ListAllJournalEntriesResult>;

  /**
   * Persist one capacity reservation or its release. A held claim never
   * supersedes another reservation for the same attempt; that refusal is an
   * error, never a silent replacement.
   */
  saveCapacityReservation(reservation: CapacityReservationRecord): Promise<void>;

  /** List held reservations, optionally narrowed to one host. */
  listActiveReservations(hostId?: string): Promise<readonly CapacityReservationRecord[]>;

  /** Release the held reservation for one attempt; false when none was held. */
  releaseCapacityReservation(attemptId: string, releasedAtIso: string): Promise<boolean>;

  /**
   * Reserve one slot for one attempt in a single locked read-modify-write.
   * The held reservations are re-read under the reservations lock; a claim by
   * an attempt that already holds one, a claim over a busy worktree (decided
   * by the request's `checkBusyWorktree`, run under the same lock) and a claim
   * over a full budget are refused without writing, and only a passing claim
   * is appended with the lowest free slot index. A reservation is never
   * superseded.
   */
  reserveCapacityAtomically(
    request: ReserveCapacityAtomicallyRequest,
  ): Promise<ReserveCapacityAtomicallyResult>;

  /**
   * Fenced release (plan §3.9.2): releases the attempt's reservation only
   * while the observed reservation is still the held one and the attempt still
   * reads at the observed revision; otherwise the release is `changed` and
   * nothing is written. An absent implementation is `unknown` for the caller.
   */
  releaseCapacityReservationIfUnchanged?(
    request: ReleaseCapacityReservationIfUnchangedRequest,
  ): Promise<ReleaseCapacityReservationIfUnchangedResult>;

  /**
   * Under the reservations lock, set `reservedAtIso` of the attempt's held
   * reservation only while it is still held with the same id and the same
   * observed `reservedAtIso`; otherwise nothing is written. Never an upsert:
   * a reservation released or re-granted in between is `changed` or
   * `not-held` and is not re-held. An absent implementation is a refusal for
   * the caller to fail closed on.
   */
  refreshCapacityReservationIfHeld?(
    request: RefreshCapacityReservationIfHeldRequest,
  ): Promise<RefreshCapacityReservationIfHeldResult>;

  /**
   * Append one closed-code start-incomplete fact. A fact the domain parser
   * refuses is `unrecorded reason invalid-fact` and writes nothing; the same
   * `(attemptId, step, reasonCode)` already stored is `recorded` and appends
   * nothing; one attempt caps at 16 facts and a 17th is
   * `unrecorded reason write-failed`.
   */
  appendStartIncomplete?(
    fact: unknown,
  ): Promise<{ outcome: 'recorded' } | { outcome: 'unrecorded'; reason: 'invalid-fact' | 'write-failed' }>;

  /** List the start-incomplete facts recorded for one attempt, in recorded order. */
  listStartIncompleteForAttempt?(
    attemptId: string,
  ): Promise<{ outcome: 'listed'; facts: readonly StartIncompleteFact[] } | { outcome: 'unreadable' }>;
}

/**
 * Raised by `appendJournalEntry` when an entry with the same id already exists.
 * Callers that treat "already journalled" as success match this type only; any
 * other append failure (for example a lock timeout) is a real failure.
 */
export class DuplicateJournalEntryError extends Error {
  constructor(readonly entryId: string) {
    super(`Duplicate journal entry id: ${entryId}`);
    this.name = 'DuplicateJournalEntryError';
  }
}

/** Total time one pending gate batch may spend appending job records (inside the conductor lease). */
export const GATE_JOB_RECORD_APPEND_BUDGET_MS = 120_000;

// Implemented for migration step 2 — stop before release, never assume the end.
/**
 * StopAttemptUseCase: request cancellation of the identified runner session
 * and establish its actual end before releasing capacity. A still-running or
 * unknown session keeps its reservation; capacity is released only on a
 * confirmed termination receipt. Stopped sessions may hold partial useful
 * work; the outcome is recorded as stopped, never as success.
 */

import type { ActionJournalEntryRecord, AttemptRecord } from '../../domain/execution-records.js';
import type { StopAttemptPort, StopAttemptRequest, StopAttemptResult } from '../ports/in/StopAttemptPort.in-port.js';
import {
  AttemptRevisionConflictError,
  canOverwriteAfterConflict,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../ports/out/ExecutionRunnerPort.out-port.js';
import type {
  ProcessTreeTerminationPort,
  TerminateWorktreeProcessesResult,
} from '../ports/out/ProcessTreeTerminationPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
import type { UsagePort } from '../ports/out/UsagePort.out-port.js';
import type { LaneUsageLogPort } from '../ports/out/LaneUsageLogPort.out-port.js';
import type { SpendLedgerPort } from '../ports/out/SpendLedgerPort.out-port.js';
import type { IsProxy } from '@fleet/shared';
import { recordAttemptUsageBestEffort } from './record-attempt-usage.js';

export interface StopAttemptDependencies {
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: ExecutionJournalPort;
  readonly runner: ExecutionRunnerPort;
  /**
   * Optional (PK-1b). When wired, every lane end on the runner side also
   * terminates the attempt's worktree process tree and journals the count.
   * Without it the behaviour is unchanged.
   */
  readonly processTreeTermination?: ProcessTreeTerminationPort;
  /**
   * Optional (H9b1). When given, an attempt whose recorded host changed or
   * was removed is refused, naming the recorded host, before any intent is
   * recorded or subprocess runs. Without it the behaviour is unchanged.
   */
  readonly runnerForAttempt?: RunnerForAttemptPort;
  /**
   * Optional usage recording ports. When wired, a stopped session's usage is
   * read and its lane usage and spend ledger rows are appended on a
   * best-effort basis. A read or append failure never changes the stop
   * outcome.
   */
  readonly usage?: UsagePort;
  readonly usageLog?: Partial<Pick<LaneUsageLogPort, 'append'>>;
  readonly spendLedger?: Partial<Pick<SpendLedgerPort, 'append'>>;
  /** The trusted Proxy detector; without it the spend ledger row is skipped. */
  readonly isProxy?: IsProxy;
  /**
   * Optional. Cancels the start still queued for a `dispatching` attempt that
   * has a dispatch revision, before its worktree is aborted and again after the
   * cancelled record is saved. Best effort: a failure never changes the stop. A
   * cancel covers only a start the server already holds, so the second one
   * reaches a start submitted while the record still read `dispatching`.
   */
  readonly cancelPendingStart?: (attempt: AttemptRecord) => Promise<void>;
}

type JournalEntryDraft = Omit<ActionJournalEntryRecord, 'id'>;

/** Append one journal entry with an identity derived from the attempt's history. */
async function appendJournalEntry(
  journal: ExecutionJournalPort,
  draft: JournalEntryDraft,
): Promise<ActionJournalEntryRecord> {
  const priorEntries = await journal.listJournalEntriesForAttempt(draft.attemptId);
  const entry: ActionJournalEntryRecord = {
    ...draft,
    id: `${draft.attemptId}:${draft.action}:${priorEntries.length + 1}`,
  };
  await journal.appendJournalEntry(entry);
  return entry;
}

/**
 * Terminate the attempt's worktree process tree once its lane ended on the
 * runner side (PK-1b) and journal the outcome. The termination never changes
 * the calling use case's own outcome: no port means no call and no entry, a
 * `terminated` answer appends one `completed` entry carrying the killed
 * count, and a refusal, an unavailable answer or a port throw appends one
 * `ambiguous` entry naming the outcome and reason (a throw's reason is the
 * fixed text `port threw`). The helper never throws.
 */
export async function terminateAttemptProcessTree(
  port: ProcessTreeTerminationPort | undefined,
  journal: ExecutionJournalPort,
  attempt: AttemptRecord,
  action: 'stop' | 'dispatch' | 'collect',
  gracePeriodSeconds: number,
  nowIso: string,
): Promise<void> {
  if (!port) {
    return;
  }
  // Only the port call is guarded: a throwing port reads `unavailable`. The
  // journal append is evidence and propagates like every other entry's.
  let outcome: TerminateWorktreeProcessesResult;
  try {
    outcome = await port.terminateWorktreeProcesses({
      attemptId: attempt.id,
      worktreePath: attempt.worktreePath,
      runner: attempt.runner ?? null,
      gracePeriodSeconds,
    });
  } catch {
    outcome = { outcome: 'unavailable', reason: 'port threw' };
  }
  {
    const entry: JournalEntryDraft =
      outcome.outcome === 'terminated'
        ? {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action,
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'completed',
            sessionId: attempt.sessionId,
            detail: `Process tree terminated: killed=${outcome.killed}`,
          }
        : {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action,
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId: attempt.sessionId,
            detail: `Process tree termination ${outcome.outcome}: ${outcome.reason}`,
          };
    await appendJournalEntry(journal, entry);
  }
}

/**
 * A record that already reached a state the stop decision cannot improve on:
 * cancelled, collected, or ended with an authoritative receipt.
 */
function isTerminalAttempt(record: AttemptRecord): boolean {
  return (
    record.state === 'cancelled' ||
    record.state === 'collected' ||
    (record.state === 'ended' && record.completionReceipt?.authoritative === true)
  );
}

/** What a save of the cancelled transition answers. */
interface CancelledSave {
  readonly record: AttemptRecord;
  readonly ownsReservation: boolean;
  /** Another writer had already finished the attempt when this save conflicted. */
  readonly finishedElsewhere?: boolean;
  readonly reason?: string;
}

/**
 * True only when the attempts can be read and every one in this worktree is
 * finished. An unfinished one may have processes there, or be about to.
 */
async function isWorktreeShownFree(
  attemptRepo: AttemptRepositoryPort,
  attempt: AttemptRecord,
): Promise<boolean> {
  try {
    const attempts = await attemptRepo.listAttemptsByWorkOrder(attempt.workOrderId);
    return attempts.every(
      (other) => other.worktreePath !== attempt.worktreePath || isTerminalAttempt(other),
    );
  } catch {
    return false;
  }
}

/**
 * Session-less states a stop resolves by aborting whatever runs in the
 * attempt's worktree directory, not by session id (brief-fix2 item 1b). Any
 * other session-less state is still refused.
 */
const SESSION_LESS_ABORTABLE_STATES: readonly AttemptRecord['state'][] = [
  'dispatching',
  'reconciling',
  'blocked',
];

/** True when a session-less record is in a state the worktree abort cannot resolve. */
function isSessionLessRefused(record: AttemptRecord): boolean {
  return !record.sessionId && !SESSION_LESS_ABORTABLE_STATES.includes(record.state);
}

/** One best-effort cancel of a dispatching attempt's pending start. Never throws. */
async function cancelPendingStartOf(
  cancel: StopAttemptDependencies['cancelPendingStart'],
  attempt: AttemptRecord,
): Promise<void> {
  // Only the fields the cancel uses are checked: a start can be queued for a record that other readers refuse.
  const revision = attempt.dispatchRevision;
  if (
    typeof attempt.id !== 'string' ||
    attempt.id === '' ||
    attempt.state !== 'dispatching' ||
    !Number.isSafeInteger(revision) ||
    Number(revision) < 0
  ) {
    return;
  }
  try {
    await cancel?.(attempt);
  } catch {
    // The stop goes on: the queue age limit still ends a start that was not cancelled.
  }
}

export class StopAttemptUseCase implements StopAttemptPort {
  constructor(private readonly deps?: StopAttemptDependencies) {}

  async stopAttempt(request: StopAttemptRequest): Promise<StopAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: StopAttemptUseCase');
    }

    const attempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);
    if (!attempt || isSessionLessRefused(attempt)) {
      return { outcome: 'refused', reason: 'Attempt not found or has no sessionId' };
    }

    return this.stopAttemptOnce(request, attempt);
  }

  /**
   * End the worktree's processes, then release the reservation: while it is
   * held no new lane can take the worktree and lose its processes to this
   * stop. The release also runs when the process step throws.
   *
   * An attempt finished by another writer may have released that reservation
   * long ago, so its processes are ended only in a worktree shown to be free.
   */
  private async endProcessesThenRelease(
    request: StopAttemptRequest,
    attempt: AttemptRecord,
    nowIso: string,
    finishedElsewhere: boolean | undefined,
  ): Promise<boolean> {
    const deps = this.deps!;
    let released = false;
    try {
      const leaveAlone =
        finishedElsewhere &&
        deps.processTreeTermination !== undefined &&
        !(await isWorktreeShownFree(deps.attemptRepo, attempt));
      if (leaveAlone) {
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'stop',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'ambiguous',
          sessionId: attempt.sessionId,
          detail: 'Process tree left alone: the worktree is not shown to be free',
        });
      } else {
        await terminateAttemptProcessTree(
          deps.processTreeTermination,
          deps.journal,
          attempt,
          'stop',
          request.gracePeriodSeconds ?? 10,
          nowIso,
        );
      }
    } finally {
      released = await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
    }
    return released;
  }

  /**
   * Run the stop decision on one recorded attempt, exactly once. A conflict
   * on a save that follows the runner side effect never re-runs the decision
   * or `stopSession`: the fresh record is re-read once, the same transition
   * is rebuilt on top of it (or skipped when the fresh record is already
   * terminal), and a second conflict propagates.
   */
  private async stopAttemptOnce(
    request: StopAttemptRequest,
    attempt: AttemptRecord,
  ): Promise<StopAttemptResult> {
    const deps = this.deps!;
    if (isSessionLessRefused(attempt)) {
      return { outcome: 'refused', reason: 'Attempt not found or has no sessionId' };
    }

    if (
      attempt.state === 'collected' ||
      attempt.state === 'cancelled' ||
      (attempt.state === 'ended' && attempt.completionReceipt?.authoritative === true)
    ) {
      return {
        outcome: 'refused',
        reason: `Attempt ${attempt.id} is in terminal state '${attempt.state}' and cannot be stopped`,
      };
    }

    const nowIso = request.nowIso ?? new Date().toISOString();

    // Resolve the runner through the attempt's recorded host (H9b1). A
    // recorded host that changed or was removed refuses before any journal
    // intent or subprocess; the reason names the recorded host.
    let runner: ExecutionRunnerPort = deps.runner;
    if (deps.runnerForAttempt) {
      const selection = deps.runnerForAttempt.runnerForAttempt({
        runner: attempt.runner ?? null,
      });
      if (!selection.ok) {
        return { outcome: 'refused', reason: selection.reason };
      }
      runner = selection.runner;
    }

    // A session-less attempt in a claiming state (dispatching, reconciling,
    // blocked) is resolved by aborting whatever runs in its worktree
    // directory, not by session id. Any other session-less state was refused
    // above.
    if (!attempt.sessionId) {
      if (!runner.abortWorktreeRun) {
        return { outcome: 'refused', reason: 'Runner cannot abort a worktree without a session' };
      }
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'stop',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'intent-recorded',
        sessionId: null,
        detail: 'Stop intent recorded before worktree abort',
      });
      await cancelPendingStartOf(deps.cancelPendingStart, attempt);

      const abortResult = await runner.abortWorktreeRun({
        attemptId: attempt.id,
        worktreePath: attempt.worktreePath,
        runner: attempt.runner,
        gracePeriodSeconds: request.gracePeriodSeconds ?? 10,
      });

      if (abortResult.outcome === 'aborted') {
        const { record: cancelled, ownsReservation, finishedElsewhere, reason } =
          await this.saveCancelledAfterWorktreeAbort(attempt, nowIso);
        if (!ownsReservation) {
          // The fresh record is neither terminal nor ours (a concurrent
          // reconcile adopted another session, or a re-dispatch took the
          // attempt over): nothing was cancelled and the reservation is not
          // this stop's to release. Journal the ambiguity and let a
          // reconcile resolve the fresh record.
          const detail = `Worktree aborted, but attempt ${cancelled.id} changed concurrently to ${cancelled.state} (session ${cancelled.sessionId ?? 'none'}); run 'attempt reconcile'`;
          await appendJournalEntry(deps.journal, {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action: 'stop',
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId: null,
            detail,
          });
          return { outcome: 'unknown', attempt: cancelled, reason: detail };
        }
        // A start submitted since the first cancel, before the save above, is queued by now.
        await cancelPendingStartOf(deps.cancelPendingStart, attempt);
        const capacityReleased = await this.endProcessesThenRelease(
          request,
          attempt,
          nowIso,
          finishedElsewhere,
        );
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'stop',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: null,
          detail: 'Worktree aborted and attempt cancelled',
        });
        return {
          outcome: 'cancelled',
          attempt: cancelled,
          capacityReleased,
          ...(reason !== undefined ? { reason } : {}),
        };
      }

      // still-running, refused or unknown: no state change, no release.
      if (abortResult.outcome === 'refused') {
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'stop',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'refused',
          sessionId: null,
          detail: abortResult.reason,
        });
        return { outcome: 'refused', reason: abortResult.reason };
      }
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'stop',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: abortResult.reason,
      });
      return { outcome: abortResult.outcome, attempt, reason: abortResult.reason };
    }

    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'stop',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'intent-recorded',
      sessionId: attempt.sessionId,
      detail: 'Stop intent recorded before cancellation request',
    });

    const stopResult = await runner.stopSession({
      attemptId: attempt.id,
      sessionId: attempt.sessionId,
      worktreePath: attempt.worktreePath,
      runner: attempt.runner,
      gracePeriodSeconds: request.gracePeriodSeconds ?? 10,
    });

    if (stopResult.outcome === 'terminated' && stopResult.receipt.authoritative === true) {
      const { record: cancelled, ownsReservation, finishedElsewhere, reason } =
        await this.saveCancelledOrSkip(attempt, stopResult.receipt, nowIso);
      // Capacity release and the completion entry run after a terminated
      // stop whether the save went in on the first try, went in on the
      // rebuilt record, or was skipped as already terminal. The one exception:
      // the fresh record holds a different session (a re-dispatch), whose
      // reservation is not this stop's to release, and whose process tree in
      // the same worktree is not this stop's to kill.
      const capacityReleased = ownsReservation
        ? await this.endProcessesThenRelease(request, attempt, nowIso, finishedElsewhere)
        : false;
      // After the release and the process-tree end, so a slow usage read never
      // holds either. A record this stop did not cancel is left alone.
      const { attempt: recorded, gap } =
        cancelled.state === 'cancelled'
          ? await recordAttemptUsageBestEffort({
              attempt: cancelled,
              nowIso,
              attemptRepo: deps.attemptRepo,
              deps,
            })
          : { attempt: cancelled, gap: undefined };
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'stop',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: attempt.sessionId,
        detail:
          'Session terminated and termination receipt recorded' +
          (gap !== undefined ? `; ${gap}` : ''),
      });
      return {
        outcome: 'terminated',
        attempt: recorded,
        receipt: stopResult.receipt,
        capacityReleased,
        ...(reason !== undefined ? { reason } : {}),
      };
    }

    if (stopResult.outcome === 'refused') {
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'stop',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'refused',
        sessionId: attempt.sessionId,
        detail: stopResult.reason,
      });
      return { outcome: 'refused', reason: stopResult.reason };
    }

    if (stopResult.outcome === 'still-running') {
      // Capacity stays held until the session's actual end is established.
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'stop',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: attempt.sessionId,
        detail: stopResult.reason,
      });
      return { outcome: 'still-running', attempt, reason: stopResult.reason };
    }

    const reconciling = await this.saveReconcilingOrSkip(attempt, nowIso);
    const failureReason =
      (stopResult as { reason?: string }).reason ?? 'Termination receipt was not authoritative';
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'stop',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: attempt.sessionId,
      detail: failureReason,
    });
    return { outcome: 'unknown', attempt: reconciling, reason: failureReason };
  }

  /**
   * Save the `cancelled` transition after a terminated stop. On a revision
   * conflict the fresh record is re-read once: a terminal fresh record skips
   * the save, otherwise the same transition is rebuilt on top of the fresh
   * record and saved once. A foreign re-dispatched `dispatching` fresh
   * record (different `dispatchRevision`) is never overwritten: the receipt
   * never lands on it, the reservation is not this stop's to release, and a
   * reason is surfaced to the caller. A second conflict propagates.
   */
  private async saveCancelledOrSkip(
    attempt: AttemptRecord,
    receipt: NonNullable<AttemptRecord['completionReceipt']>,
    nowIso: string,
  ): Promise<CancelledSave> {
    const build = (base: AttemptRecord): AttemptRecord => ({
      ...base,
      revision: nextAttemptRevision(base),
      state: 'cancelled',
      outcome: 'stopped',
      completionReceipt: receipt,
      updatedAtIso: nowIso,
    });
    try {
      const cancelled = build(attempt);
      await this.deps!.attemptRepo.saveAttempt(cancelled);
      return { record: cancelled, ownsReservation: true };
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        throw error;
      }
      const fresh = await this.deps!.attemptRepo.findAttemptById(attempt.id);
      if (fresh && isTerminalAttempt(fresh)) {
        return { record: fresh, ownsReservation: true, finishedElsewhere: true };
      }
      if (fresh && fresh.sessionId !== null && fresh.sessionId !== attempt.sessionId) {
        // A re-dispatch recorded another live session: the stopped session's
        // receipt never lands on it and its reservation is left alone.
        return { record: fresh, ownsReservation: false, reason: 'attempt re-dispatched concurrently' };
      }
      if (
        fresh &&
        fresh.state === 'dispatching' &&
        !canOverwriteAfterConflict(fresh, ['dispatching'], attempt)
      ) {
        // Defence in depth: dispatch now refuses a claiming state, so only a
        // writer that bypasses DispatchAttemptUseCase (an older binary
        // sharing the state dir, a direct repository write) can produce this
        // record. The record stays `dispatching`, the receipt never lands on
        // it, and the reservation is not this stop's to release.
        return { record: fresh, ownsReservation: false, reason: 'attempt re-dispatched concurrently' };
      }
      const rebuilt = build(fresh ?? attempt);
      await this.deps!.attemptRepo.saveAttempt(rebuilt);
      return { record: rebuilt, ownsReservation: true };
    }
  }

  /**
   * Save the `cancelled` transition after a worktree abort, following the
   * same conflict pattern as `saveCancelledOrSkip`: on a revision conflict
   * the fresh record is re-read once, a terminal fresh record skips the
   * save, a foreign re-dispatched record (different session or a
   * `dispatching` takeover) is never overwritten and its reservation is left
   * alone, and otherwise the same transition is rebuilt on the fresh record.
   * A second conflict propagates.
   */
  private async saveCancelledAfterWorktreeAbort(
    attempt: AttemptRecord,
    nowIso: string,
  ): Promise<CancelledSave> {
    const build = (base: AttemptRecord): AttemptRecord => ({
      ...base,
      revision: nextAttemptRevision(base),
      state: 'cancelled',
      outcome: 'stopped',
      updatedAtIso: nowIso,
    });
    try {
      const cancelled = build(attempt);
      await this.deps!.attemptRepo.saveAttempt(cancelled);
      return { record: cancelled, ownsReservation: true };
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        throw error;
      }
      const fresh = await this.deps!.attemptRepo.findAttemptById(attempt.id);
      if (fresh && isTerminalAttempt(fresh)) {
        return { record: fresh, ownsReservation: true, finishedElsewhere: true };
      }
      if (fresh && fresh.sessionId !== null && fresh.sessionId !== attempt.sessionId) {
        // A re-dispatch recorded another live session: its reservation is
        // not this stop's to release.
        return { record: fresh, ownsReservation: false, reason: 'attempt re-dispatched concurrently' };
      }
      if (
        fresh &&
        fresh.state === 'dispatching' &&
        !canOverwriteAfterConflict(fresh, ['dispatching'], attempt)
      ) {
        // Defence in depth: dispatch now refuses a claiming state, so only a
        // writer that bypasses DispatchAttemptUseCase (an older binary
        // sharing the state dir, a direct repository write) can produce this
        // record. The record stays `dispatching` and the reservation is not
        // this stop's to release.
        return { record: fresh, ownsReservation: false, reason: 'attempt re-dispatched concurrently' };
      }
      const rebuilt = build(fresh ?? attempt);
      await this.deps!.attemptRepo.saveAttempt(rebuilt);
      return { record: rebuilt, ownsReservation: true };
    }
  }

  /**
   * Save the `reconciling` transition after a non-authoritative stop. On a
   * revision conflict the fresh record is re-read once: `reconciling` is
   * rebuilt only when the fresh record is still `running`, `reconciling` or
   * `dispatching` (a vanished record rebuilds from the pre-conflict record).
   * Any `ended` — authoritative or not — plus `cancelled` and `collected`,
   * is someone else's move: the save is skipped and the fresh record is
   * returned untouched. A second conflict propagates.
   */
  private async saveReconcilingOrSkip(attempt: AttemptRecord, nowIso: string): Promise<AttemptRecord> {
    const build = (base: AttemptRecord): AttemptRecord => ({
      ...base,
      revision: nextAttemptRevision(base),
      state: 'reconciling',
      updatedAtIso: nowIso,
    });
    try {
      const reconciling = build(attempt);
      await this.deps!.attemptRepo.saveAttempt(reconciling);
      return reconciling;
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        throw error;
      }
      const fresh = await this.deps!.attemptRepo.findAttemptById(attempt.id);
      if (fresh && !canOverwriteAfterConflict(fresh, ['running', 'reconciling', 'dispatching'], attempt)) {
        return fresh;
      }
      const rebuilt = build(fresh ?? attempt);
      await this.deps!.attemptRepo.saveAttempt(rebuilt);
      return rebuilt;
    }
  }

  async execute(input?: unknown): Promise<StopAttemptResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: StopAttemptUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a refusal.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: StopAttemptUseCase');
    }
    return this.stopAttempt(input as StopAttemptRequest);
  }
}

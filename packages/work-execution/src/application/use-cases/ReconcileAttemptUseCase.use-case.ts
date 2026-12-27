// Implemented for migration step 2 — reconcile before retry, collection or release.
/**
 * ReconcileAttemptUseCase: compare durable action intent with the matching
 * runner session before any retry, collection or reservation release. Only a
 * reachable runner, an ended worker command and a matching completion receipt
 * establish the end; unknown stays unknown, never becomes ended and never
 * frees capacity.
 */

import type { ActionJournalEntryRecord, AttemptRecord } from '../../domain/execution-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type {
  ReconcileAttemptPort,
  ReconcileAttemptRequest,
  ReconcileAttemptResult,
} from '../ports/in/ReconcileAttemptPort.in-port.js';
import {
  AttemptRevisionConflictError,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
import {
  recordAttemptUsageBestEffort,
  type AttemptUsageRecordingDeps,
} from './record-attempt-usage.js';

export interface ReconcileAttemptDependencies
  extends Omit<AttemptUsageRecordingDeps, 'usageLog'> {
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: ExecutionJournalPort;
  readonly runner: ExecutionRunnerPort;
  /**
   * Optional (H9b1). When given, an attempt whose recorded host changed or
   * was removed refuses, naming the recorded host, before any state change.
   * Without it the behaviour is unchanged.
   */
  readonly runnerForAttempt?: RunnerForAttemptPort;
}

type JournalEntryDraft = Omit<ActionJournalEntryRecord, 'id'>;

/**
 * UN2: whether the attempt's history holds a `dispatch` entry with
 * `status: 'uncertain'` and no session id — a start whose runner call was made
 * and timed out or crashed before any session id came back. Cost bound: one
 * `listJournalEntriesForAttempt` read, an O(1) dense-array gate on the
 * history, and one linear walk whose entries are each snapshotted in O(K) over
 * their own keys. The history is untrusted: a non-array, an oversized list, a
 * hole, a Proxy, a getter-backed entry or a throwing reflection refuses the
 * whole read (it cannot establish what the history holds), which answers
 * false and keeps the pre-UN2 behaviour (an idle session-less `reconciling`
 * attempt is cancelled) instead of inventing an uncertain start that may not
 * exist.
 */
const JOURNAL_HISTORY_MAX = 256;

/**
 * The attempt's journal history as plain snapshots, or `null` when the history
 * cannot be read safely: a failed listing, a non-array, an oversized list, a
 * hole, a Proxy, a getter-backed entry or a throwing reflection leaves the
 * caller unable to establish what the history holds, and the caller refuses
 * rather than guessing. Cost bound: one `listJournalEntriesForAttempt` read,
 * an O(1) dense-array gate, and one linear walk whose entries are each
 * snapshotted in O(K) over their own keys.
 */
async function snapshotAttemptHistory(
  journal: ExecutionJournalPort,
  attemptId: string,
): Promise<Record<string, unknown>[] | null> {
  let rawHistory: unknown;
  try {
    rawHistory = await journal.listJournalEntriesForAttempt(attemptId);
  } catch {
    return null;
  }
  const history = readBoundedDenseArray(rawHistory, JOURNAL_HISTORY_MAX);
  if (history === null) {
    return null;
  }
  const snapshots: Record<string, unknown>[] = [];
  for (const rawEntry of history.array) {
    let entry: Record<string, unknown> | null;
    try {
      entry = snapshotPlainDataRecord(rawEntry);
    } catch {
      return null;
    }
    if (entry === null) {
      return null;
    }
    snapshots.push(entry);
  }
  return snapshots;
}

async function journalHasUncertainSessionlessDispatch(
  journal: ExecutionJournalPort,
  attemptId: string,
): Promise<boolean> {
  const snapshots = await snapshotAttemptHistory(journal, attemptId);
  if (snapshots === null) {
    return false;
  }
  return snapshots.some(
    (entry) =>
      entry['action'] === 'dispatch' && entry['status'] === 'uncertain' && entry['sessionId'] === null,
  );
}

/** Append one journal entry with an identity derived from the attempt's history. */
/**
 * True when `detail` names `sessionId` as a whole token: the id is bounded by
 * the start or end of the text or by a character that cannot be part of a
 * session id, so `ses_a` never matches inside `ses_ab`.
 */
export function detailNamesSession(detail: string, sessionId: string): boolean {
  if (sessionId.length === 0) return false;
  const isIdChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_-]/.test(ch);
  let from = 0;
  for (;;) {
    const at = detail.indexOf(sessionId, from);
    if (at < 0) return false;
    if (!isIdChar(detail[at - 1]) && !isIdChar(detail[at + sessionId.length])) return true;
    from = at + 1;
  }
}

async function appendJournalEntry(
  journal: ExecutionJournalPort,
  draft: JournalEntryDraft,
): Promise<ActionJournalEntryRecord> {
  // The prior listing is untrusted: a throwing, non-array or hostile listing
  // cannot establish the next index, so the entry id falls back to a
  // timestamp-suffixed form instead of letting the hostile read abort the
  // refusal entry itself. The bound matches `JOURNAL_HISTORY_MAX`.
  let nextIndex = 1;
  let listingFailed = false;
  try {
    const priorEntries = await journal.listJournalEntriesForAttempt(draft.attemptId);
    const bounded = readBoundedDenseArray(priorEntries, JOURNAL_HISTORY_MAX);
    if (bounded === null) {
      listingFailed = true;
    } else {
      nextIndex = bounded.array.length + 1;
    }
  } catch {
    listingFailed = true;
  }
  const entry: ActionJournalEntryRecord = {
    ...draft,
    id: listingFailed
      ? `${draft.attemptId}:${draft.action}:${draft.recordedAtIso}:${nextIndex}`
      : `${draft.attemptId}:${draft.action}:${nextIndex}`,
  };
  await journal.appendJournalEntry(entry);
  return entry;
}

/**
 * The answer when the session ended but its capacity could not be released:
 * the attempt stays as it was, so a later reconcile tries again. A journal that
 * fails too does not turn the answer into a throw.
 */
async function releaseFailed(
  journal: ExecutionJournalPort,
  attempt: AttemptRecord,
  nowIso: string,
): Promise<ReconcileAttemptResult> {
  const reason = 'Session ended, but its capacity reservation could not be released';
  try {
    await appendJournalEntry(journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: attempt.sessionId,
      detail: reason,
    });
  } catch {
    // The answer itself names the failure.
  }
  return { outcome: 'unknown', attempt, reason };
}

/** The journal text of an ended attempt; it names a recording gap, or usage that could not be read. */
function endedDetail(recorded: AttemptRecord, gap: string | undefined): string {
  const usage = recorded.usage ?? null;
  const unavailable =
    usage?.source === 'unavailable' ? `usage unavailable: ${usage.reason}` : undefined;
  const missing = gap ?? unavailable;
  return (
    'Authoritative completion receipt matched' +
    (missing !== undefined ? `; ${missing}` : '')
  );
}

export class ReconcileAttemptUseCase implements ReconcileAttemptPort {
  constructor(private readonly deps?: ReconcileAttemptDependencies) {}

  async reconcileAttempt(request: ReconcileAttemptRequest): Promise<ReconcileAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }

    const attempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);
    if (!attempt) {
      return { outcome: 'not-found', attemptId: request.attemptId };
    }

    return this.reconcileAttemptOnce(request, attempt, false);
  }

  /**
   * Run the reconcile decision on one recorded attempt, at most twice. A
   * stale write throws `AttemptRevisionConflictError`, handled here: the
   * attempt is re-read once and the decision runs again on the fresh record.
   * On the retry a fresh terminal state (cancelled, collected or ended)
   * writes nothing and refuses; a second conflict propagates.
   */
  private async reconcileAttemptOnce(
    request: ReconcileAttemptRequest,
    attempt: AttemptRecord,
    retried: boolean,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    try {
      const nowIso = request.nowIso ?? new Date().toISOString();

    // A terminal attempt is already resolved (minor 7): reconciling it could
    // write it back into a claiming state. Refuse before any runner contact
    // or attempt change. A crash between saving a terminal record and
    // releasing its capacity reservation (the blocked-idle path below, or the
    // `ended` path) would otherwise leave the reservation held forever, so it
    // is released here for `cancelled`, `collected`, and `ended` with an
    // authoritative completion receipt; the release is a no-op when nothing is
    // held. An `ended` attempt without an authoritative completion receipt
    // refuses before any runner contact, saves nothing, appends no journal
    // entry, and keeps its reservation held. The retry path's own check below
    // stays.
    if (
      attempt.state === 'cancelled' ||
      attempt.state === 'collected' ||
      (attempt.state === 'ended' && attempt.completionReceipt?.authoritative === true)
    ) {
      const released = await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
      if (released) {
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'reconcile',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: attempt.sessionId ?? null,
          detail: `Released a capacity reservation still held by terminal attempt (${attempt.state})`,
        });
      }
      return {
        outcome: 'refused',
        reason: `Attempt ${attempt.id} is in terminal state '${attempt.state}' and cannot be reconciled${
          released ? '; a reservation it still held was released' : ''
        }`,
      };
    }
    if (attempt.state === 'ended') {
      return {
        outcome: 'refused',
        reason: `Attempt ${attempt.id} ended without an authoritative completion receipt and cannot be reconciled; its reservation stays held`,
      };
    }

    // Resolve the runner through the attempt's recorded host (H9b1). A
    // recorded host that changed or was removed refuses, naming the recorded
    // host, before any state change or runner contact.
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
    // blocked) keeps its reservation; the worktree may still be running a
    // lane. Resolve it by directory, not by session id. A session-less
    // `intent-recorded` attempt keeps the fallback below. An idle `dispatching`
    // worktree is not proof the start failed (`DispatchAttemptUseCase` saves
    // `dispatching` before awaiting the runner start), so reconcile leaves it
    // and its reservation untouched (`attempt stop` is the explicit operator
    // exit for a crashed dispatch; `StopAttemptUseCase` is unchanged).
    if (
      !attempt.sessionId &&
      (attempt.state === 'dispatching' || attempt.state === 'reconciling' || attempt.state === 'blocked')
    ) {
      // UN2: an uncertain dispatch start (timeout/crash before any session id
      // was returned) is never resolved into a cancel by an idle worktree —
      // the session may exist unseen, so the attempt stays `reconciling` and
      // the reservation held. Cost bound: one `listJournalEntriesForAttempt`
      // read, only for a session-less `reconciling` attempt.
      const uncertainDispatchPending =
        attempt.state === 'reconciling' &&
        (await journalHasUncertainSessionlessDispatch(deps.journal, attempt.id));
      if (!runner.inspectWorktreeRun) {
        return {
          outcome: 'unknown',
          attempt,
          reason: 'Runner cannot inspect a worktree without a session',
        };
      }
      const worktreeState = await runner.inspectWorktreeRun({
        attemptId: attempt.id,
        worktreePath: attempt.worktreePath,
        runner: attempt.runner,
      });
      // Journal details and result reasons name the actual state, not always
      // 'blocked' (brief-fix2 item 1a).
      const stateLabel = `${attempt.state[0]!.toUpperCase()}${attempt.state.slice(1)}`;

      if (worktreeState.state === 'idle') {
        if (uncertainDispatchPending) {
          const reason =
            "The reconciling attempt's dispatch ended uncertain and nothing runs in its worktree, but the started session may still exist unseen. Run 'attempt reconcile' again later, or 'attempt stop' to cancel it";
          return { outcome: 'unknown', attempt, reason };
        }
        if (attempt.state === 'dispatching') {
          const reason =
            "Nothing runs in the dispatching attempt's worktree yet; a start may still be in progress. Run 'attempt reconcile' again later, or 'attempt stop' to cancel it";
          await appendJournalEntry(deps.journal, {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action: 'reconcile',
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId: null,
            detail: reason,
          });
          return {
            outcome: 'unknown',
            attempt,
            reason,
          };
        }

        const cancelled: AttemptRecord = {
          ...attempt,
          revision: nextAttemptRevision(attempt),
          state: 'cancelled',
          outcome: 'stopped',
          updatedAtIso: nowIso,
        };
        await deps.attemptRepo.saveAttempt(cancelled);
        await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'reconcile',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: null,
          detail: `Nothing runs in the ${attempt.state} attempt's worktree; cancelled and capacity released`,
        });
        return {
          outcome: 'cancelled',
          attempt: cancelled,
          reason: `Nothing runs in the ${attempt.state} attempt's worktree; cancelled and capacity released`,
        };
      }

      if (worktreeState.state === 'running') {
        const observedId = worktreeState.sessionId;
        // Adoption has an ownership check (brief-fix2 item 2b): the id is
        // adopted only when this attempt's own history named it — a journal
        // entry for this attempt with sessionId === id, or an ambiguous
        // DISPATCH entry whose detail names the id as a whole token (how an
        // ambiguous start records the session it may have created). Reconcile
        // and stop entries never name: a refusal below writes the id into its
        // own detail, and that must not make the next reconcile adopt it. An
        // id that appears only in a blocked entry's observedSessionIds is
        // evidence, never proof, and never names. The agy runner reports only
        // that a lane runs and derives a synthetic id from the attempt id, so
        // that id is never adoptable.
        const syntheticAgyId = `agy-${attempt.id}`;
        let refusalReason: string | undefined;
        if (observedId.length === 0) {
          refusalReason = `Worktree runs a lane that reports no session id, which attempt ${attempt.id} cannot adopt; run 'attempt stop' to abort it`;
        } else if (observedId === syntheticAgyId) {
          refusalReason = `Worktree runs session ${observedId}, which attempt ${attempt.id} never started; run 'attempt stop' to abort it`;
        } else {
          // The history is untrusted: every entry is read through a plain
          // snapshot (never a getter or Proxy), and a history that cannot be
          // read safely refuses the adoption — it can neither prove nor
          // disprove ownership, so the id is never adopted on a hostile read.
          const history = await snapshotAttemptHistory(deps.journal, attempt.id);
          if (history === null) {
            refusalReason = `The attempt's journal history could not be read safely, so attempt ${attempt.id} cannot establish whether it started session ${observedId}; run 'attempt stop' to abort it`;
          } else {
            const namedByHistory =
              history.some((entry) => entry['sessionId'] === observedId) ||
              history.some(
                (entry) =>
                  entry['action'] === 'dispatch' &&
                  // UN2: `uncertain` marks an unfinished dispatch start exactly
                  // like `ambiguous`, so a detail that names the id adopts too.
                  (entry['status'] === 'ambiguous' || entry['status'] === 'uncertain') &&
                  typeof entry['detail'] === 'string' &&
                  detailNamesSession(entry['detail'], observedId),
              ) ||
              // UN2: an uncertain start (timeout/crash before any session id
              // was returned) names no id, yet the attempt did start a
              // session: the one observed running in its own worktree is that
              // session, and it is adoptable.
              history.some(
                (entry) =>
                  entry['action'] === 'dispatch' && entry['status'] === 'uncertain' && entry['sessionId'] === null,
              );
            if (!namedByHistory) {
              refusalReason = `Worktree runs session ${observedId}, which attempt ${attempt.id} never started; run 'attempt stop' to abort it`;
            }
          }
        }
        if (refusalReason !== undefined) {
          // Not adoptable: no save, the reservation stays held, and the
          // operator is pointed at 'attempt stop'.
          await appendJournalEntry(deps.journal, {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action: 'reconcile',
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId: null,
            detail: refusalReason,
          });
          return { outcome: 'unknown', attempt, reason: refusalReason };
        }
        const running: AttemptRecord = {
          ...attempt,
          revision: nextAttemptRevision(attempt),
          state: 'running',
          sessionId: observedId,
          updatedAtIso: nowIso,
        };
        await deps.attemptRepo.saveAttempt(running);
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'reconcile',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: observedId,
          detail: `${stateLabel} attempt adopted the session running in its worktree: ${observedId}`,
        });
        return {
          outcome: 'active',
          attempt: running,
          status: {
            runnerReachable: 'reachable',
            workspacePreparation: 'prepared',
            workerCommand: 'active',
            completionReceipt: null,
            artifactsCollected: false,
          },
        };
      }

      // unknown: nothing is established, so nothing is written and the
      // reservation stays held.
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: worktreeState.reason,
      });
      return { outcome: 'unknown', attempt, reason: worktreeState.reason };
    }

    if (!attempt.sessionId) {
      const reconciling: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'reconciling',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(reconciling);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: 'No sessionId recorded for attempt',
      });
      return { outcome: 'unknown', attempt: reconciling, reason: 'No sessionId recorded for attempt' };
    }

    const status = await runner.inspectSession({
      attemptId: attempt.id,
      sessionId: attempt.sessionId,
      worktreePath: attempt.worktreePath,
      runner: attempt.runner,
    });

    if (status.runnerReachable !== 'reachable') {
      const reconciling: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'reconciling',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(reconciling);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: attempt.sessionId,
        detail: `Runner reachability is ${status.runnerReachable}`,
      });
      return {
        outcome: 'unknown',
        attempt: reconciling,
        reason: `Runner reachability is ${status.runnerReachable}`,
      };
    }

    const receipt = status.completionReceipt;
    const receiptMatches =
      status.workerCommand === 'ended' &&
      receipt !== null &&
      receipt.authoritative === true &&
      receipt.attemptId === attempt.id &&
      receipt.sessionId === attempt.sessionId;

    if (receiptMatches && receipt) {
      const ended: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'ended',
        completionReceipt: receipt,
        updatedAtIso: nowIso,
      };
      // Release before saving the terminal record. A failed release must leave
      // the attempt retryable: the conductor reconciles running attempts, but
      // skips an attempt already recorded as ended.
      try {
        await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
      } catch {
        return releaseFailed(deps.journal, attempt, nowIso);
      }
      await deps.attemptRepo.saveAttempt(ended);
      const { attempt: recorded, gap } = await recordAttemptUsageBestEffort({
        attempt: ended,
        nowIso,
        attemptRepo: deps.attemptRepo,
        deps: {
          usage: deps.usage,
          spendLedger: deps.spendLedger,
          isProxy: deps.isProxy,
        },
      });
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: attempt.sessionId,
        detail: endedDetail(recorded, gap),
      });
      return { outcome: 'ended', attempt: recorded, receipt };
    }

    if (status.workerCommand === 'active') {
      const running: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'running',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(running);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: attempt.sessionId,
        detail: 'Worker command still active',
      });
      return { outcome: 'active', attempt: running, status };
    }

    const reconciling: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'reconciling',
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(reconciling);
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: attempt.sessionId,
      detail: 'Ambiguous worker command state or mismatched receipt',
    });
    return {
      outcome: 'unknown',
      attempt: reconciling,
      reason: 'Ambiguous worker command state or mismatched receipt',
    };
    } catch (error) {
      if (error instanceof AttemptRevisionConflictError) {
        if (retried) {
          throw error;
        }
        const fresh = await deps.attemptRepo.findAttemptById(request.attemptId);
        if (!fresh) {
          return { outcome: 'not-found', attemptId: request.attemptId };
        }
        if (
          fresh.state === 'cancelled' ||
          fresh.state === 'collected' ||
          fresh.state === 'ended'
        ) {
          return {
            outcome: 'refused',
            reason: `Attempt ${fresh.id} changed to ${fresh.state} while reconciling`,
          };
        }
        return this.reconcileAttemptOnce(request, fresh, true);
      }
      throw error;
    }
  }

  async execute(input?: unknown): Promise<ReconcileAttemptResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a not-found.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }
    return this.reconcileAttempt(input as ReconcileAttemptRequest);
  }
}

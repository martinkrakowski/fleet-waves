// Implemented for FANOUT-7a — cancel one losing best-of-N candidate attempt safely.
/**
 * CancelFanOutCandidateUseCase: cancel one losing best-of-N candidate attempt
 * safely. Stops the candidate's session, releases its capacity reservation,
 * removes its worktree, and deletes its sibling branch. Never deletes
 * `fleet/<runId>`, never touches the winner or a non-fan-out run, and
 * refuses without side effects when `run.fanOut !== 'best-of-n'`.
 * It records the stop intent and its result in the run journal when one is wired.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  AttemptFanOutRole,
  AttemptRecord,
  AttemptRunnerRecord,
} from '../../domain/execution-records.js';
import {
  resolveAttemptFanOutRole,
  runnerHasHostName,
} from '../../domain/execution-records.js';
import {
  fanOutWinnerAttemptIdOf,
  LANE_RUN_ID_PATTERN,
  resolveLaneRunFanOutMode,
} from '../../domain/lane-run-records.js';
import { isNonFinalLaneRunOutcome } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalOutcome } from '../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../domain/lane-run-keys.js';
import {
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../domain/lane-run-step-facts.js';
import { isCalendarDateTime } from '../../domain/plain-record-reads.js';
import { ATTEMPT_ID_PATTERN } from '../../domain/start-incomplete-fact.js';
import type { CancelPreparedAttemptPort } from '../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { StopAttemptPort } from '../ports/in/StopAttemptPort.in-port.js';
import type {
  CancelFanOutCandidatePort,
  CancelFanOutCandidateRequest,
  CancelFanOutCandidateResult,
} from '../ports/in/CancelFanOutCandidatePort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';

export interface CancelFanOutCandidateDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  readonly executionJournal: Pick<
    ExecutionJournalPort,
    'listActiveReservations' | 'releaseCapacityReservation'
  >;
  readonly stopAttempt: StopAttemptPort;
  readonly cancelPreparedAttempt: CancelPreparedAttemptPort;
  readonly workspace: Pick<
    WorkspacePort,
    | 'removeFanOutCandidateWorktree'
    | 'deleteSiblingBranch'
    | 'inspectWorktree'
    | 'inspectWorktreeForRemoval'
    | 'archiveWorktreeHead'
  >;
  readonly runJournal?: Pick<LaneRunJournalPort, 'append' | 'listForKey'>;
  readonly newUlid?: () => string;
  readonly isProxy: IsProxy;
}

const REQUEST_LIMITS = {
  maxDepth: 2,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 256,
} as const;

const ALLOWED_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'runId',
  'attemptId',
  'nowIso',
  'round',
  'seatIndex',
  'gracePeriodSeconds',
]);

interface DecodedRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly nowIso: string;
  readonly round: number | undefined;
  readonly seatIndex: number | undefined;
  readonly gracePeriodSeconds: number;
}

interface StopJournalContext {
  readonly key: string;
  readonly hasFinalResult: boolean;
  readonly newUlid: () => string;
}

interface JournalContext {
  readonly runJournal: Pick<LaneRunJournalPort, 'append' | 'listForKey'>;
  readonly newUlid: () => string;
}

type KeepSiblingHeadResult =
  | { readonly ok: true; readonly detail: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-configured'
        | 'worktree-has-unsaved-work'
        | 'worktree-state-unreadable'
        | 'head-not-kept';
    };

function defaultRefForProfile(profile: { readonly defaultBranch?: string | null }): string {
  const branch =
    typeof profile.defaultBranch === 'string' && profile.defaultBranch !== ''
      ? profile.defaultBranch
      : 'main';
  return branch === 'main'
    ? 'refs/remotes/origin/main'
    : `refs/remotes/origin/${branch}`;
}

/** The journal detail names both the kept head and the ref the workspace returned. */
function keptHeadDetail(head: string, ref: string): string {
  const head12 = head.slice(0, 12);
  const normalizedRef = ref
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = `head-${head12}-`;
  const available = 64 - prefix.length;
  const withoutArchivePrefix = normalizedRef.startsWith('refs-archive-')
    ? normalizedRef.slice('refs-archive-'.length)
    : normalizedRef;
  const detailRef =
    normalizedRef.length <= available
      ? normalizedRef
      : withoutArchivePrefix.length <= available
        ? withoutArchivePrefix
        : normalizedRef.slice(0, available);
  return `${prefix}${detailRef}`;
}

/** A recorded path: a non-empty string without a NUL byte. */
function isRecordedPath(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\0');
}

/** Two paths are the same when they match after trailing slashes are dropped. */
function samePath(left: string, right: string): boolean {
  return left.replace(/\/+$/, '') === right.replace(/\/+$/, '');
}

function isTerminalAttempt(attempt: AttemptRecord): boolean {
  return (
    attempt.state === 'cancelled' ||
    attempt.state === 'collected' ||
    (attempt.state === 'ended' && attempt.completionReceipt?.authoritative === true)
  );
}

export class CancelFanOutCandidateUseCase implements CancelFanOutCandidatePort {
  constructor(private readonly deps: CancelFanOutCandidateDependencies) {}

  async cancelFanOutCandidate(
    request: CancelFanOutCandidateRequest,
  ): Promise<CancelFanOutCandidateResult> {
    const decoded = this.decodeRequest(request);
    if (decoded === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    const run = await this.deps.runRepo.get(decoded.runId);
    if (run === null) {
      return { outcome: 'refused', reason: 'run-not-found' };
    }
    if (resolveLaneRunFanOutMode(run) !== 'best-of-n') {
      return { outcome: 'refused', reason: 'not-fan-out-run' };
    }
    if (!run.attemptIds.includes(decoded.attemptId)) {
      return { outcome: 'refused', reason: 'attempt-not-in-run' };
    }

    const winnerAttemptId = fanOutWinnerAttemptIdOf(run);
    if (winnerAttemptId === decoded.attemptId) {
      return { outcome: 'refused', reason: 'cannot-cancel-winner' };
    }

    const attempt = await this.deps.attemptRepo.findAttemptById(decoded.attemptId);
    if (attempt === null) {
      return { outcome: 'refused', reason: 'attempt-missing' };
    }

    const attemptRole: AttemptFanOutRole | 'off' | 'unknown' =
      resolveAttemptFanOutRole(attempt);
    if (attemptRole === 'winner') {
      return { outcome: 'refused', reason: 'cannot-cancel-winner' };
    }
    if (attemptRole !== 'candidate' && attemptRole !== 'loser') {
      return { outcome: 'refused', reason: 'not-fan-out-candidate' };
    }
    if (winnerAttemptId === null) {
      return { outcome: 'refused', reason: 'not-fan-out-candidate' };
    }

    // The winner's record is read before anything is touched: a winner that cannot be read, that the run does not
    // list, or that records no branch or path of its own leaves nothing to compare the candidate against, so the
    // answer is a refusal and nothing is changed.
    const primaryBranch = run.branchName ?? `fleet/${run.runId}`;
    const siblingBranches = [`fleet/${run.runId}-c1`, `fleet/${run.runId}-c2`];
    const isOwnBranch = (branch: unknown): branch is string =>
      typeof branch === 'string' && (branch === primaryBranch || branch === `fleet/${run.runId}` || siblingBranches.includes(branch));
    const winner = run.attemptIds.includes(winnerAttemptId)
      ? await this.deps.attemptRepo.findAttemptById(winnerAttemptId)
      : null;
    if (winner === null || !isRecordedPath(winner.worktreePath) || !isOwnBranch(winner.fanOutBranch)) {
      return { outcome: 'refused', reason: 'winner-unreadable' };
    }

    // The candidate must RECORD its own branch and its own path. A record without a branch is never read as the
    // primary branch. A candidate on the primary branch (candidate 0) keeps that branch: only its session, slot and
    // worktree are cleaned. A branch or path shared with the winner, or the project clone itself, is never removed.
    const candidateBranch = attempt.fanOutBranch;
    if (typeof candidateBranch !== 'string' || candidateBranch === '') {
      return { outcome: 'refused', reason: 'candidate-branch-unrecorded' };
    }
    const onPrimaryBranch = candidateBranch === primaryBranch || candidateBranch === `fleet/${run.runId}`;
    if (!onPrimaryBranch && !siblingBranches.includes(candidateBranch)) {
      return { outcome: 'refused', reason: 'not-fan-out-candidate' };
    }
    if (candidateBranch === winner.fanOutBranch) {
      return { outcome: 'refused', reason: 'candidate-shares-winner-or-primary' };
    }
    if (!isRecordedPath(attempt.worktreePath)) {
      return { outcome: 'refused', reason: 'candidate-path-unrecorded' };
    }
    if (samePath(attempt.worktreePath, winner.worktreePath)) {
      return { outcome: 'refused', reason: 'candidate-shares-winner-or-primary' };
    }
    // The sibling branch to delete; null for candidate 0, whose branch (the primary branch) is never deleted.
    const siblingBranch: string | null = onPrimaryBranch ? null : candidateBranch;

    const workOrder = await this.deps.workOrderRepo.findWorkOrderById(run.workOrderId);
    if (workOrder === null) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const profile = await this.deps.profileRead.readProjectProfile(workOrder.projectId);
    if (profile === null) {
      return { outcome: 'refused', reason: 'not-configured' };
    }

    const recordedHost = attempt.runner;
    if (
      recordedHost === null ||
      recordedHost === undefined ||
      !runnerHasHostName(recordedHost)
    ) {
      return { outcome: 'refused', reason: 'no-recorded-host' };
    }
    const hostName = recordedHost.hostName;
    if (typeof hostName !== 'string') {
      return { outcome: 'refused', reason: 'no-recorded-host' };
    }
    const clone = profile.clones[hostName];
    if (clone === undefined) {
      return { outcome: 'refused', reason: 'clone-not-found' };
    }
    // The primary checkout is the project clone itself; a candidate recorded there is never removed.
    if (samePath(attempt.worktreePath, clone.path)) {
      return { outcome: 'refused', reason: 'candidate-shares-winner-or-primary' };
    }

    // Preflight the workspace cleanup methods before the first side effect so a
    // missing method answers `not-configured` without having stopped or
    // cancelled the attempt, released capacity, or left a worktree behind.
    const removeWorktree = this.deps.workspace.removeFanOutCandidateWorktree;
    if (typeof removeWorktree !== 'function') {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const deleteBranch = this.deps.workspace.deleteSiblingBranch;
    if (siblingBranch !== null && typeof deleteBranch !== 'function') {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const inspectForRemoval = this.deps.workspace.inspectWorktreeForRemoval;
    const archiveHead = this.deps.workspace.archiveWorktreeHead;
    if (siblingBranch !== null && typeof inspectForRemoval !== 'function') {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    if (siblingBranch !== null && typeof archiveHead !== 'function') {
      return { outcome: 'refused', reason: 'not-configured' };
    }

    let stopJournal: StopJournalContext | null = null;
    const journalContext = this.journalContext();
    if (journalContext !== null) {
      const stopKeyResult = buildLaneRunStepKey({
        runId: decoded.runId,
        round: decoded.round ?? 0,
        step: 'stop',
        seatIndex: decoded.seatIndex ?? attempt.seatSelection?.seatIndex ?? 0,
        attemptOrdinal: null,
        head12: null,
        retry: null,
      });
      if (!stopKeyResult.ok) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      const begun = await this.beginStopJournal(
        journalContext,
        decoded.runId,
        stopKeyResult.key,
        decoded.attemptId,
        decoded.nowIso,
      );
      if (!begun.ok) {
        return { outcome: 'refused', reason: 'journal-refused' };
      }
      stopJournal = {
        key: stopKeyResult.key,
        hasFinalResult: begun.hasFinalResult,
        newUlid: journalContext.newUlid,
      };
    }

    const stopNeeded = !isTerminalAttempt(attempt);
    if (attempt.state === 'intent-recorded') {
      const cancelResult = await this.deps.cancelPreparedAttempt.cancelPreparedAttempt({
        attemptId: decoded.attemptId,
        nowIso: decoded.nowIso,
      });
      if (cancelResult.outcome === 'refused') {
        const reread = await this.deps.attemptRepo.findAttemptById(decoded.attemptId);
        if (reread === null || !isTerminalAttempt(reread)) {
          await this.appendStopResult(
            stopJournal,
            decoded.runId,
            'refused',
            'cancel-refused',
            decoded.nowIso,
          );
          return { outcome: 'refused', reason: 'stop-refused' };
        }
      } else if (cancelResult.outcome !== 'cancelled') {
        await this.appendStopResult(
          stopJournal,
          decoded.runId,
          'ambiguous',
          'stop-unconfirmed',
          decoded.nowIso,
        );
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: 'stop-outcome-unknown',
        };
      }
    } else if (!isTerminalAttempt(attempt)) {
      const stopResult = await this.deps.stopAttempt.stopAttempt({
        attemptId: decoded.attemptId,
        nowIso: decoded.nowIso,
        gracePeriodSeconds: decoded.gracePeriodSeconds,
      });

      if (stopResult.outcome === 'still-running') {
        await this.appendStopResult(
          stopJournal,
          decoded.runId,
          'ambiguous',
          'stop-unconfirmed',
          decoded.nowIso,
        );
        return {
          outcome: 'still-running',
          attemptId: decoded.attemptId,
          reason: stopResult.reason,
        };
      }
      if (stopResult.outcome === 'unknown') {
        await this.appendStopResult(
          stopJournal,
          decoded.runId,
          'ambiguous',
          'stop-unconfirmed',
          decoded.nowIso,
        );
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: stopResult.reason,
        };
      }
      if (stopResult.outcome === 'refused') {
        const reread = await this.deps.attemptRepo.findAttemptById(decoded.attemptId);
        if (reread === null || !isTerminalAttempt(reread)) {
          await this.appendStopResult(
            stopJournal,
            decoded.runId,
            'refused',
            'cancel-refused',
            decoded.nowIso,
          );
          return { outcome: 'refused', reason: 'stop-refused' };
        }
      } else if (
        stopResult.outcome !== 'terminated' &&
        stopResult.outcome !== 'cancelled'
      ) {
        await this.appendStopResult(
          stopJournal,
          decoded.runId,
          'ambiguous',
          'stop-unconfirmed',
          decoded.nowIso,
        );
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: 'stop-outcome-unknown',
        };
      }

      const confirmed = stopResult.outcome === 'terminated' || stopResult.outcome === 'cancelled';
      if (
        confirmed &&
        stopResult.capacityReleased === false &&
        'reason' in stopResult &&
        stopResult.reason === 'attempt re-dispatched concurrently'
      ) {
        await this.appendStopResult(
          stopJournal,
          decoded.runId,
          'refused',
          'cancel-refused',
          decoded.nowIso,
        );
        return { outcome: 'refused', reason: 'attempt-redispatched' };
      }
    }

    const activeReservations = await this.deps.executionJournal.listActiveReservations();
    const held = activeReservations.some(
      (reservation) => reservation.attemptId === decoded.attemptId && reservation.held,
    );
    if (held) {
      await this.deps.executionJournal.releaseCapacityReservation(
        decoded.attemptId,
        decoded.nowIso,
      );
    }

    const remainingReservations = await this.deps.executionJournal.listActiveReservations();
    if (
      remainingReservations.some(
        (reservation) => reservation.attemptId === decoded.attemptId && reservation.held,
      )
    ) {
      return {
        outcome: 'unknown',
        attemptId: decoded.attemptId,
        reason: 'capacity-still-held',
      };
    }

    // Candidate 0 keeps its branch, so only work that lives in the worktree alone could vanish. The workspace
    // removal is forced and has no dirty check, so the worktree is read first: unsaved or unreadable state is a
    // typed answer and the worktree stays.
    if (onPrimaryBranch) {
      const unsaved = await this.unsavedWorkOf(attempt, decoded.attemptId);
      if (unsaved !== null) {
        return unsaved;
      }
    }

    let keptHead: string | null = null;
    if (siblingBranch !== null) {
      const siblingNumber = siblingBranch === `fleet/${run.runId}-c1` ? 1 : 2;
      const kept = await this.keepSiblingHead({
        repositoryRoot: clone.path,
        worktreePath: attempt.worktreePath,
        runId: `${run.runId}-c${siblingNumber}`,
        defaultRef: defaultRefForProfile(profile),
        recordedHost,
      });
      if (!kept.ok) {
        if (
          kept.reason === 'not-configured' ||
          kept.reason === 'worktree-has-unsaved-work'
        ) {
          return { outcome: 'refused', reason: kept.reason };
        }
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: kept.reason,
        };
      }
      keptHead = kept.detail;
    }

    const worktreeResult = await removeWorktree.call(this.deps.workspace, {
      clonePath: clone.path,
      worktreeRoot: clone.worktreeRoot,
      worktreePath: attempt.worktreePath,
      expectedBranch: candidateBranch,
      recordedHost,
    });
    if (worktreeResult.outcome === 'refused') {
      return { outcome: 'refused', reason: 'worktree-refused' };
    }
    if (
      worktreeResult.outcome !== 'removed' &&
      worktreeResult.outcome !== 'already-removed'
    ) {
      return {
        outcome: 'unknown',
        attemptId: decoded.attemptId,
        reason: 'worktree-removal-unconfirmed',
      };
    }

    if (siblingBranch !== null && typeof deleteBranch === 'function') {
      const branchResult = await deleteBranch.call(this.deps.workspace, {
        clonePath: clone.path,
        runId: run.runId,
        branch: siblingBranch,
        recordedHost,
      });
      if (branchResult.outcome === 'refused') {
        return { outcome: 'refused', reason: 'branch-delete-refused' };
      }
      if (
        branchResult.outcome !== 'deleted' &&
        branchResult.outcome !== 'already-deleted'
      ) {
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: 'branch-delete-unconfirmed',
        };
      }
    }

    await this.appendStopResult(
      stopJournal,
      decoded.runId,
      'completed',
      stopNeeded ? 'stop-confirmed' : 'capacity-released',
      decoded.nowIso,
      keptHead,
    );

    return {
      outcome: 'cancelled',
      attemptId: decoded.attemptId,
      capacityReleased: true,
      worktreeRemoved: true,
      branchDeleted: siblingBranch !== null,
      deletedBranch: siblingBranch,
    };
  }

  private journalContext(): JournalContext | null {
    const runJournal = this.deps.runJournal;
    const newUlid = this.deps.newUlid;
    if (runJournal === undefined || newUlid === undefined) {
      return null;
    }
    return { runJournal, newUlid };
  }

  /**
   * Record the stop intent before the stop. An existing intent is reused; a
   * missing intent is appended even when the key already has a final result.
   * The final result suppresses every later result row for the key.
   */
  private async beginStopJournal(
    context: JournalContext,
    runId: string,
    key: string,
    attemptId: string,
    nowIso: string,
  ): Promise<{ readonly ok: true; readonly hasFinalResult: boolean } | { readonly ok: false }> {
    try {
      const entries = await context.runJournal.listForKey(key);
      const hasFinalResult = entries.some(
        (entry) =>
          entry.kind === 'result' &&
          entry.key === key &&
          !isNonFinalLaneRunOutcome(entry.outcome),
      );
      const hasIntent = entries.some(
        (entry) => entry.kind === 'intent' && entry.key === key,
      );
      if (!hasIntent) {
        const intent = laneRunIntentEntry(
          context.newUlid(),
          runId,
          key,
          attemptId,
          nowIso,
        );
        const appended = await context.runJournal.append(intent);
        if (appended.outcome !== 'appended') {
          return { ok: false };
        }
      }
      return { ok: true, hasFinalResult };
    } catch {
      return { ok: false };
    }
  }

  /** A failed result append never changes the cleanup answer. */
  private async appendStopResult(
    context: StopJournalContext | null,
    runId: string,
    outcome: LaneRunJournalOutcome,
    reasonCode: LaneRunResultReasonCode,
    nowIso: string,
    detail: string | null = null,
  ): Promise<void> {
    if (context === null || context.hasFinalResult) {
      return;
    }
    try {
      const result = laneRunResultEntry(
        context.newUlid(),
        runId,
        context.key,
        outcome,
        reasonCode,
        nowIso,
        detail,
      );
      await this.deps.runJournal?.append(result);
    } catch {
      // The cleanup answer is independent of the result row.
    }
  }

  /** Keep a losing sibling's HEAD before its worktree and branch are removed. */
  private async keepSiblingHead(params: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
    readonly runId: string;
    readonly defaultRef: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<KeepSiblingHeadResult> {
    const inspect = this.deps.workspace.inspectWorktreeForRemoval;
    if (typeof inspect !== 'function') {
      return { ok: false, reason: 'not-configured' };
    }

    let inspection;
    try {
      inspection = await inspect.call(this.deps.workspace, {
        repositoryRoot: params.repositoryRoot,
        worktreePath: params.worktreePath,
        defaultRef: params.defaultRef,
        recordedHost: params.recordedHost,
      });
    } catch {
      return { ok: false, reason: 'worktree-state-unreadable' };
    }
    if (inspection.outcome !== 'inspected') {
      return { ok: false, reason: 'head-not-kept' };
    }

    let head: string | null;
    let dirty = false;
    try {
      const status = inspection.facts.status;
      if (
        !Number.isInteger(status.tracked) ||
        !Number.isInteger(status.untracked) ||
        !Number.isInteger(status.unmerged) ||
        status.tracked < 0 ||
        status.untracked < 0 ||
        status.unmerged < 0
      ) {
        return { ok: false, reason: 'worktree-state-unreadable' };
      }
      dirty = status.tracked > 0 || status.untracked > 0 || status.unmerged > 0;
      head = inspection.facts.head;
    } catch {
      return { ok: false, reason: 'worktree-state-unreadable' };
    }
    if (dirty) {
      return { ok: false, reason: 'worktree-has-unsaved-work' };
    }
    if (head === null || !/^[0-9a-f]{40,64}$/.test(head)) {
      return { ok: false, reason: 'head-not-kept' };
    }

    const archive = this.deps.workspace.archiveWorktreeHead;
    if (typeof archive !== 'function') {
      return { ok: false, reason: 'not-configured' };
    }
    let archived;
    try {
      archived = await archive.call(this.deps.workspace, {
        repositoryRoot: params.repositoryRoot,
        runId: params.runId,
        head,
        defaultRef: params.defaultRef,
        writeRef: true,
        recordedHost: params.recordedHost,
      });
    } catch {
      return { ok: false, reason: 'head-not-kept' };
    }
    if (archived.outcome === 'published') {
      return { ok: true, detail: keptHeadDetail(head, 'published') };
    }
    if (archived.outcome === 'patch-equivalent') {
      return { ok: true, detail: keptHeadDetail(head, 'patch-equivalent') };
    }
    if (archived.outcome === 'archived' && typeof archived.ref === 'string' && archived.ref !== '') {
      return { ok: true, detail: keptHeadDetail(head, archived.ref) };
    }
    return { ok: false, reason: 'head-not-kept' };
  }

  /** Null when the worktree holds no uncommitted or untracked path; else the answer that leaves it in place. */
  private async unsavedWorkOf(
    attempt: AttemptRecord,
    attemptId: string,
  ): Promise<CancelFanOutCandidateResult | null> {
    const inspect = this.deps.workspace.inspectWorktree;
    if (typeof inspect !== 'function') {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    try {
      const inspection = await inspect.call(this.deps.workspace, {
        worktreePath: attempt.worktreePath,
        baseCommit: attempt.baseCommit,
        expectedArtifactPaths: [],
        recordedHost: attempt.runner,
      });
      if (inspection.uncommittedPaths.length > 0 || inspection.untrackedPaths.length > 0) {
        return { outcome: 'refused', reason: 'worktree-has-unsaved-work' };
      }
      return null;
    } catch {
      return { outcome: 'unknown', attemptId, reason: 'worktree-state-unreadable' };
    }
  }

  private decodeRequest(request: CancelFanOutCandidateRequest): DecodedRequest | null {
    const snapshot = snapshotPlainData(request, this.deps.isProxy, REQUEST_LIMITS);
    if (!snapshot.ok) {
      return null;
    }
    if (
      typeof snapshot.value !== 'object' ||
      snapshot.value === null ||
      Array.isArray(snapshot.value)
    ) {
      return null;
    }

    const record = snapshot.value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_REQUEST_KEYS.has(key)) {
        return null;
      }
    }

    const runId = record['runId'];
    const attemptId = record['attemptId'];
    const nowIso = record['nowIso'];
    const round = record['round'];
    const seatIndex = record['seatIndex'];
    const gracePeriodSeconds = record['gracePeriodSeconds'];

    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return null;
    }
    if (typeof attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(attemptId)) {
      return null;
    }
    if (typeof nowIso !== 'string' || nowIso.length > 64 || !isCalendarDateTime(nowIso)) {
      return null;
    }
    if (
      round !== undefined &&
      (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > 2)
    ) {
      return null;
    }
    if (
      seatIndex !== undefined &&
      (typeof seatIndex !== 'number' ||
        !Number.isInteger(seatIndex) ||
        seatIndex < 0 ||
        seatIndex > 999)
    ) {
      return null;
    }
    if (
      gracePeriodSeconds !== undefined &&
      (typeof gracePeriodSeconds !== 'number' ||
        !Number.isInteger(gracePeriodSeconds) ||
        gracePeriodSeconds < 1 ||
        gracePeriodSeconds > 300)
    ) {
      return null;
    }

    return {
      runId,
      attemptId,
      nowIso,
      round,
      seatIndex,
      gracePeriodSeconds: gracePeriodSeconds ?? 10,
    };
  }
}

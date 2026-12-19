// Implemented for FANOUT-7a — cancel one losing best-of-N candidate attempt safely.
/**
 * CancelFanOutCandidateUseCase: cancel one losing best-of-N candidate attempt
 * safely. Stops the candidate's session, releases its capacity reservation,
 * removes its worktree, and deletes its sibling branch. Never deletes
 * `fleet/<runId>`, never touches the winner or a non-fan-out run, and
 * refuses without side effects when `run.fanOut !== 'best-of-n'`.
 * It records no run-journal row (FANOUT-7b adds the stop intent and result rows).
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  AttemptFanOutRole,
  AttemptRecord,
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
    'removeFanOutCandidateWorktree' | 'deleteSiblingBranch'
  >;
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

const SIBLING_BRANCH_PATTERN = /^fleet\/run-[0-7][0-9A-HJKMNP-TV-Z]{25}-c[1-2]$/;

interface DecodedRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly nowIso: string;
  readonly round: number | undefined;
  readonly seatIndex: number | undefined;
  readonly gracePeriodSeconds: number;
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

    const primaryBranch = run.branchName ?? `fleet/${run.runId}`;
    const candidateBranch = attempt.fanOutBranch ?? primaryBranch;
    const candidateBranchPattern = new RegExp(`^fleet/${decoded.runId}(?:-c[1-2])?$`);
    if (!candidateBranchPattern.test(candidateBranch)) {
      return { outcome: 'refused', reason: 'not-fan-out-candidate' };
    }

    const siblingBranch =
      candidateBranch !== primaryBranch &&
      candidateBranch !== `fleet/${run.runId}` &&
      SIBLING_BRANCH_PATTERN.test(candidateBranch)
        ? candidateBranch
        : null;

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

    if (attempt.state === 'intent-recorded') {
      const cancelResult = await this.deps.cancelPreparedAttempt.cancelPreparedAttempt({
        attemptId: decoded.attemptId,
        nowIso: decoded.nowIso,
      });
      if (cancelResult.outcome === 'refused') {
        const reread = await this.deps.attemptRepo.findAttemptById(decoded.attemptId);
        if (reread === null || !isTerminalAttempt(reread)) {
          return { outcome: 'refused', reason: 'stop-refused' };
        }
      } else if (cancelResult.outcome !== 'cancelled') {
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
        return {
          outcome: 'still-running',
          attemptId: decoded.attemptId,
          reason: stopResult.reason,
        };
      }
      if (stopResult.outcome === 'unknown') {
        return {
          outcome: 'unknown',
          attemptId: decoded.attemptId,
          reason: stopResult.reason,
        };
      }
      if (stopResult.outcome === 'refused') {
        const reread = await this.deps.attemptRepo.findAttemptById(decoded.attemptId);
        if (reread === null || !isTerminalAttempt(reread)) {
          return { outcome: 'refused', reason: 'stop-refused' };
        }
      } else if (
        stopResult.outcome !== 'terminated' &&
        stopResult.outcome !== 'cancelled'
      ) {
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

    if (siblingBranch !== null) {
      // Unreachable here (preflighted before any side effect) — kept to narrow
      // the optional method reference for the type-checker.
      if (typeof deleteBranch !== 'function') {
        return { outcome: 'refused', reason: 'not-configured' };
      }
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

    return {
      outcome: 'cancelled',
      attemptId: decoded.attemptId,
      capacityReleased: true,
      worktreeRemoved: true,
      branchDeleted: siblingBranch !== null,
      deletedBranch: siblingBranch,
    };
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

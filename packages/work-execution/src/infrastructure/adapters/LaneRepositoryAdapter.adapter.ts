/** LaneRepositoryPort on the recorded host: checks the request, finds the host's executor and turns every failure into an answer. */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  LaneRepositoryFailure,
  LaneRepositoryPort,
  LaneRepositoryTarget,
  ReceiveLaneCommitRequest,
} from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isProtectedParkBranchName, isSafeParkBranchName } from '../../domain/park-release.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { normaliseRepositoryUrl } from './GitClonePinning.helper.js';
import { createLaneRepository, releaseLaneBase } from './LaneRepositoryCreate.helper.js';
import { LaneRepositoryStop, notKnown, refuse } from './LaneRepositoryGit.helper.js';
import { DEFAULT_LANE_RECEIVE_LIMITS, receiveLaneCommit, type LaneReceiveLimits } from './LaneRepositoryReceive.helper.js';
import { isCleanAbsolutePath } from './WorktreeRecreateAdapter.adapter.js';

export interface LaneRepositoryAdapterOptions {
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
  readonly receiveLimits?: LaneReceiveLimits;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** An address with a password would end up in the lane's configuration. */
const HOLDS_PASSWORD = /^[a-z]+:\/\/[^/@]*:[^/]*@/i;

function targetIsValid(target: LaneRepositoryTarget): boolean {
  const { clonePath, worktreeRoot, worktreePath, branchName, baseCommit, repositoryAddress } = target;
  return (
    [clonePath, worktreeRoot, worktreePath].every(isCleanAbsolutePath) &&
    worktreePath.startsWith(`${worktreeRoot}/`) &&
    isSafeParkBranchName(branchName) &&
    !isProtectedParkBranchName(branchName) &&
    typeof baseCommit === 'string' &&
    COMMIT_ID.test(baseCommit) &&
    typeof repositoryAddress === 'string' &&
    normaliseRepositoryUrl(repositoryAddress) !== null &&
    !HOLDS_PASSWORD.test(repositoryAddress)
  );
}

export class LaneRepositoryAdapter implements LaneRepositoryPort {
  constructor(private readonly options: LaneRepositoryAdapterOptions) {}

  createLaneRepository(request: LaneRepositoryTarget) {
    return this.answer(request, (executor) => createLaneRepository(executor, request));
  }

  receiveLaneCommit(request: ReceiveLaneCommitRequest) {
    return this.answer(request, (executor) => {
      if (typeof request.commit !== 'string' || !COMMIT_ID.test(request.commit) || request.commit.length !== request.baseCommit.length) {
        throw refuse('invalid-request');
      }
      return receiveLaneCommit(executor, request, this.options.receiveLimits ?? DEFAULT_LANE_RECEIVE_LIMITS);
    });
  }

  releaseLaneBase(request: LaneRepositoryTarget) {
    return this.answer(request, (executor) => releaseLaneBase(executor, request));
  }

  private async answer<T>(
    request: LaneRepositoryTarget,
    work: (executor: CommandExecutorPort) => Promise<T>,
  ): Promise<T | LaneRepositoryFailure> {
    try {
      if (!targetIsValid(request)) {
        throw refuse('invalid-request');
      }
      const resolved = this.options.executorForRecordedHost(request.recordedHost);
      if (!resolved.ok) {
        throw notKnown('host-unresolved');
      }
      return await work(resolved.executor);
    } catch (error) {
      return error instanceof LaneRepositoryStop ? error.answer : { outcome: 'unknown', reason: 'failed' };
    }
  }
}

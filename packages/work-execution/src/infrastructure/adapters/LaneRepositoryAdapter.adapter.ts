/** LaneRepositoryPort on the recorded host: checks the request, finds the host's executor and turns every failure into an answer. */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  CreateLaneRepositoryRequest,
  LaneRepositoryClone,
  LaneRepositoryFailure,
  LaneRepositoryPort,
  LaneRepositoryTarget,
  ListLaneBasesRequest,
  ReceiveLaneCommitRequest,
  RemoveStaleReceivesRequest,
  ReplaceLaneCommitRequest,
} from '../../application/ports/out/LaneRepositoryPort.out-port.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { isProtectedParkBranchName, isSafeParkBranchName } from '../../domain/park-release.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';
import { normaliseRepositoryUrl } from './GitClonePinning.helper.js';
import { createLaneRepository } from './LaneRepositoryCreate.helper.js';
import { DEFAULT_LANE_RECEIVE_LIMITS, LaneRepositoryStop, notKnown, refuse, type LaneReceiveLimits } from './LaneRepositoryGit.helper.js';
import { listLaneBases, removeStaleReceives } from './LaneRepositoryKept.helper.js';
import { receiveLaneCommit, replaceLaneCommit } from './LaneRepositoryReceive.helper.js';
import { readLaneFolderNow, releaseLaneBase, secureLaneWork } from './LaneRepositoryRemove.helper.js';
import { isCleanAbsolutePath } from './WorktreeRecreateAdapter.adapter.js';

export interface LaneRepositoryAdapterOptions {
  readonly executorForRecordedHost: (recorded: AttemptRunnerRecord) => ExecutorForRecordedHostResult;
  readonly receiveLimits?: LaneReceiveLimits;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The run id becomes part of a ref name. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** An address with a password would end up in the lane's configuration. */
const HOLDS_PASSWORD = /^[a-z]+:\/\/[^/@]*:[^/]*@/i;

/** A full commit id of the same kind as the base commit's. */
function isCommitId(value: unknown, baseCommit: string): boolean {
  return typeof value === 'string' && COMMIT_ID.test(value) && value.length === baseCommit.length;
}

/** Checked before any command runs, so every part of it is safe as an argument. */
export function targetIsValid(target: LaneRepositoryTarget): boolean {
  const { clonePath, worktreeRoot, worktreePath, branchName, baseCommit, repositoryAddress } = target;
  return (
    [clonePath, worktreeRoot, worktreePath].every(isCleanAbsolutePath) &&
    worktreePath.startsWith(`${worktreeRoot}/`) &&
    isSafeParkBranchName(branchName) &&
    !isProtectedParkBranchName(branchName) &&
    isCommitId(baseCommit, baseCommit) &&
    addressIsValid(repositoryAddress)
  );
}

function addressIsValid(address: unknown): boolean {
  return typeof address === 'string' && normaliseRepositoryUrl(address) !== null && !HOLDS_PASSWORD.test(address);
}

const cloneIsValid = ({ clonePath, repositoryAddress }: LaneRepositoryClone): boolean =>
  isCleanAbsolutePath(clonePath) && addressIsValid(repositoryAddress);

export class LaneRepositoryAdapter implements LaneRepositoryPort {
  constructor(private readonly options: LaneRepositoryAdapterOptions) {}

  createLaneRepository(request: CreateLaneRepositoryRequest) {
    return this.answer(request, (executor) => {
      if (request.headCommit !== undefined && !isCommitId(request.headCommit, request.baseCommit)) {
        throw refuse('invalid-request');
      }
      return createLaneRepository(executor, request, this.limits);
    }, targetIsValid);
  }

  readLaneFolder(request: LaneRepositoryTarget) {
    return this.answer(request, (executor) => readLaneFolderNow(executor, request), targetIsValid);
  }

  receiveLaneCommit(request: ReceiveLaneCommitRequest) {
    return this.answer(request, (executor) => {
      if (!isCommitId(request.commit, request.baseCommit)) {
        throw refuse('invalid-request');
      }
      return receiveLaneCommit(executor, request, this.limits);
    }, targetIsValid);
  }

  replaceLaneCommit(request: ReplaceLaneCommitRequest) {
    return this.answer(request, (executor) => {
      const { runId, baseCommit, replacedCommit, commit, newBaseCommit } = request;
      if (
        ![replacedCommit, commit, newBaseCommit].every((id) => isCommitId(id, baseCommit)) ||
        commit === replacedCommit ||
        typeof runId !== 'string' ||
        !RUN_ID.test(runId) ||
        runId.includes('..') ||
        runId.endsWith('.')
      ) {
        throw refuse('invalid-request');
      }
      if (commit === newBaseCommit) {
        throw refuse('no-new-commit');
      }
      return replaceLaneCommit(executor, request, this.limits);
    }, targetIsValid);
  }

  secureLaneWork(request: ReceiveLaneCommitRequest) {
    return this.answer(request, (executor) => {
      if (!isCommitId(request.commit, request.baseCommit)) {
        throw refuse('invalid-request');
      }
      return secureLaneWork(executor, request, this.limits);
    }, targetIsValid);
  }

  releaseLaneBase(request: LaneRepositoryTarget) {
    return this.answer(request, (executor) => releaseLaneBase(executor, request), targetIsValid);
  }

  listLaneBases(request: ListLaneBasesRequest) {
    return this.answer(request, (executor) => listLaneBases(executor, request, request.worktreePaths), cloneIsValid);
  }

  removeStaleReceives(request: RemoveStaleReceivesRequest) {
    // Only an explicit false deletes.
    return this.answer(request, (executor) => removeStaleReceives(executor, request, request.dryRun !== false), cloneIsValid);
  }

  private get limits(): LaneReceiveLimits {
    return this.options.receiveLimits ?? DEFAULT_LANE_RECEIVE_LIMITS;
  }

  private async answer<T, R extends LaneRepositoryClone>(
    request: R,
    work: (executor: CommandExecutorPort) => Promise<T>,
    isValid: (request: R) => boolean,
  ): Promise<T | LaneRepositoryFailure> {
    try {
      if (!isValid(request)) {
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

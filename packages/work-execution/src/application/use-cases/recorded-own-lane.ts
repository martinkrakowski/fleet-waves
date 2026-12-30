/**
 * The lane repository an attempt's record names, for a step that knows the attempt and not its run. The form comes from
 * the record alone; the branch from the run, and the clone and the address from the project's profile, as for every
 * other step that works on such a lane.
 */
import { runnerHasHostName } from '../../domain/execution-records.js';
import { parkReleaseBranchFor } from '../../domain/park-release.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRepositoryTarget } from '../ports/out/LaneRepositoryPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export interface RecordedOwnLaneDependencies {
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
}

export type RecordedOwnLane =
  | { readonly kind: 'worktree' }
  | { readonly kind: 'own'; readonly target: LaneRepositoryTarget }
  /** The record names a lane repository, and something that is needed to work on it is not recorded. */
  | { readonly kind: 'incomplete' };

/** Throws when a store cannot be read: the form is not known then. No attempt is a lane fleet did not start, a worktree. */
export async function recordedOwnLane(deps: RecordedOwnLaneDependencies, attemptId: string | null): Promise<RecordedOwnLane> {
  const attempt = attemptId === null ? null : await deps.attemptRepo.findAttemptById(attemptId);
  const folder = attempt?.laneFolder;
  if (attempt === null || folder?.form !== 'own') {
    return { kind: 'worktree' };
  }
  const recordedHost = attempt.runner;
  const run = (await deps.runRepo.list()).find(({ attemptIds }) => attemptIds.includes(attempt.id));
  const workOrder = await deps.workOrderRepo.findWorkOrderById(attempt.workOrderId);
  const profile = workOrder === null ? null : await deps.profileRead.readProjectProfile(workOrder.projectId);
  if (run === undefined || profile === null || recordedHost === null || recordedHost === undefined || !runnerHasHostName(recordedHost)) {
    return { kind: 'incomplete' };
  }
  const { hostName } = recordedHost;
  const clone = typeof hostName === 'string' && Object.hasOwn(profile.clones, hostName) ? profile.clones[hostName] : undefined;
  const branch = parkReleaseBranchFor(run.runId, run.branchName);
  // While a replacement is unfinished the clone may keep either base commit; the resume of the run ends that first.
  if (clone === undefined || !branch.ok || folder.replacing !== undefined) {
    return { kind: 'incomplete' };
  }
  return {
    kind: 'own',
    target: {
      clonePath: clone.path, worktreeRoot: clone.worktreeRoot, worktreePath: attempt.worktreePath, branchName: branch.branchName,
      baseCommit: folder.baseCommit, repositoryAddress: profile.repository, recordedHost,
    },
  };
}

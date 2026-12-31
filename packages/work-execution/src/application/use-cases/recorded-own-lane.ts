/**
 * The lane repository an attempt's record names, for a step that knows the attempt and not its run. The form comes from
 * the record alone; the branch from the run, and the clone and the address from the project's profile, as for every
 * other step that works on such a lane.
 *
 * And what a start adds for one. Only a start reads `policy.conductor.laneRepository`, and only while its attempt is not
 * recorded. The record then names the form, and it is saved before the folder is made: a folder of that form never exists
 * without a record that says so, and a repeated start goes on in the recorded form whatever the setting says by then.
 */
import { laneFolderFormOf, runnerHasHostName, type AttemptRecord } from '../../domain/execution-records.js';
import { parkReleaseBranchFor } from '../../domain/park-release.js';
import type { StartIncompleteReasonCode } from '../../domain/start-incomplete-fact.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRepositoryFailure, LaneRepositoryPort, LaneRepositoryTarget } from '../ports/out/LaneRepositoryPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { ownLaneReason } from './own-lane-cleanup.js';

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

export type StartOwnLanePort = Pick<LaneRepositoryPort, 'readLaneFolder' | 'createLaneRepository'>;

/** The form this start's folder has or gets, or the reason why the start stops before it writes anything. */
export type StartLaneForm = { readonly form: 'worktree' | 'own' } | { readonly stopped: string };

const REFUSAL_CODES: Readonly<Record<string, StartIncompleteReasonCode>> = {
  'path-exists-other': 'worktree-path-exists-other',
  'lane-set-aside': 'worktree-path-exists-other',
  'branch-exists': 'worktree-branch-exists-other',
  'branch-moved': 'worktree-branch-exists-other',
  'branch-in-use': 'worktree-branch-exists-other',
  'clone-config-untrusted': 'worktree-clone-config-untrusted',
};

/** The closed code of an incomplete start, then the port's own reason. */
function stoppedBy(answer: LaneRepositoryFailure): string {
  const detail = ownLaneReason(answer).replace(/^unknown:/, '');
  const code = answer.outcome === 'unknown' ? 'worktree-unknown' : (REFUSAL_CODES[answer.reason] ?? 'worktree-git-refused');
  return `${code}: ${detail}`;
}

/**
 * The recorded form of a saved attempt; without one, the setting's. An earlier call of this start may have made a
 * worktree before the setting changed and stopped before it saved its attempt, so with `own` the path is looked at
 * first. A folder that no lane repository was made at is left to the worktree step, which takes only its own worktree.
 */
export async function startLaneFormOf(
  setting: 'worktree' | 'own' | undefined,
  port: StartOwnLanePort | undefined,
  attempt: AttemptRecord | null,
  target: LaneRepositoryTarget,
): Promise<StartLaneForm> {
  if (attempt !== null) {
    return { form: laneFolderFormOf(attempt) };
  }
  if (setting !== 'own') {
    return { form: 'worktree' };
  }
  if (port === undefined) {
    return { stopped: 'worktree-unknown: not-configured' };
  }
  try {
    const now = await port.readLaneFolder(target);
    if (now.outcome === 'missing') {
      return { form: 'own' };
    }
    if (now.outcome === 'present') {
      return { stopped: 'worktree-path-exists-other: lane-without-record' };
    }
    return now.outcome === 'refused' && now.reason === 'lane-not-known' ? { form: 'worktree' } : { stopped: stoppedBy(now) };
  } catch {
    return { stopped: 'worktree-unknown: lane-read' };
  }
}

/** Makes the recorded lane repository, or finds it as it was made; null when it is there, or why it is not. */
export async function makeOwnLane(port: StartOwnLanePort | undefined, target: LaneRepositoryTarget): Promise<string | null> {
  if (port === undefined) {
    return 'worktree-unknown: not-configured';
  }
  try {
    const made = await port.createLaneRepository(target);
    return made.outcome === 'refused' || made.outcome === 'unknown' ? stoppedBy(made) : null;
  } catch {
    return 'worktree-unknown: lane-create';
  }
}

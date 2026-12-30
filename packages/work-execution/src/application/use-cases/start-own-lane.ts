/**
 * What a start adds when its lane folder is to be a git repository of its own.
 *
 * Only a start reads `policy.conductor.laneRepository`, and only while its attempt is not recorded. The record then
 * names the form, and it is saved before the folder is made: a folder of that form never exists without a record that
 * says so, and a repeated start goes on in the recorded form whatever the setting says by then.
 */
import { laneFolderFormOf, type AttemptRecord } from '../../domain/execution-records.js';
import type { StartIncompleteReasonCode } from '../../domain/start-incomplete-fact.js';
import type { LaneRepositoryFailure, LaneRepositoryPort, LaneRepositoryTarget } from '../ports/out/LaneRepositoryPort.out-port.js';
import { ownLaneReason } from './own-lane-cleanup.js';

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

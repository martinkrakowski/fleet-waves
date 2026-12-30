/**
 * What cleaning up after a lane adds when its folder is a git repository of its own. The attempt's record alone decides
 * the form, never what lies on the disk. For a worktree nothing here is called.
 */
import type { AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import type { LaneRepositoryPort, LaneRepositoryTarget } from '../ports/out/LaneRepositoryPort.out-port.js';

export type OwnLaneCleanupPort = Pick<LaneRepositoryPort, 'secureLaneWork' | 'releaseLaneBase'>;

/** Longer than a read: a receive copies the lane's objects, and a removal deletes a whole folder. */
export const OWN_LANE_CALL_TIMEOUT_MS = 330_000;

/** A lane folder with a repository of its own, as its attempt records it, and the port that works on it. */
export interface OwnLane<Port = OwnLaneCleanupPort> {
  readonly port: Port;
  readonly target: LaneRepositoryTarget;
  /** The base commit of a replacement the record has not finished: the clone may keep this one already. */
  readonly nextBaseCommit: string | null;
}

export type OwnLaneRead<Port = OwnLaneCleanupPort> =
  | { readonly kind: 'worktree' }
  | { readonly kind: 'own'; readonly lane: OwnLane<Port> }
  | { readonly kind: 'refused'; readonly reason: 'not-configured' | 'record-malformed' };

/** What the attempt's record says about its folder, with what the port needs to know to work on it. */
export function ownLaneOf<Port = OwnLaneCleanupPort>(
  attempt: Pick<AttemptRecord, 'laneFolder' | 'worktreePath'>,
  port: Port | undefined,
  place: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly branchName: string;
    readonly repositoryAddress: unknown;
    readonly recordedHost: AttemptRunnerRecord;
  },
): OwnLaneRead<Port> {
  const folder = attempt.laneFolder;
  if (folder === undefined || folder.form === 'worktree') {
    return { kind: 'worktree' };
  }
  if (port === undefined) {
    return { kind: 'refused', reason: 'not-configured' };
  }
  const { repositoryAddress, ...rest } = place;
  if (typeof repositoryAddress !== 'string') {
    return { kind: 'refused', reason: 'record-malformed' };
  }
  return {
    kind: 'own',
    lane: {
      port,
      target: { ...rest, repositoryAddress, worktreePath: attempt.worktreePath, baseCommit: folder.baseCommit },
      nextBaseCommit: folder.replacing?.newBaseCommit ?? null,
    },
  };
}

/** A code, and for a folder that is not at its path the name it has next to it. */
const REASON = /^(?:[a-z][a-z0-9-]{0,63}|lane-set-aside:\.fleet-held-[0-9a-f-]{1,80})$/;
/** The code of an answer of the lane repository's port: a refusal as it is, anything else as unknown. */
export function ownLaneReason(answer: { readonly outcome: unknown; readonly reason?: unknown }): string {
  const code = typeof answer.reason === 'string' && REASON.test(answer.reason) ? answer.reason : 'lane-answer';
  return answer.outcome === 'refused' ? code : `unknown:${code}`;
}

/**
 * Makes the clone hold everything the lane has committed; null when it does, or the reason why the folder stays. A dry
 * run calls nothing.
 */
export async function secureOwnLane(
  { port, target, nextBaseCommit }: OwnLane,
  head: string,
  dryRun: boolean,
  call: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<string | null> {
  if (nextBaseCommit !== null) {
    return 'replace-unfinished';
  }
  if (dryRun) {
    return null;
  }
  try {
    const answer = await call(() => port.secureLaneWork({ ...target, commit: head }));
    return answer.outcome === 'secured' ? null : ownLaneReason(answer);
  } catch {
    return 'unknown:lane-secure';
  }
}

/** Releases what the clone keeps for a lane whose folder is gone, only as the record names it; null when that is done. */
export async function releaseOwnLane(
  { port, target, nextBaseCommit }: OwnLane,
  call: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<string | null> {
  try {
    let answer = await call(() => port.releaseLaneBase(target));
    if (answer.outcome === 'refused' && answer.reason === 'base-differs' && nextBaseCommit !== null) {
      answer = await call(() => port.releaseLaneBase({ ...target, baseCommit: nextBaseCommit }));
    }
    return answer.outcome === 'released' || answer.outcome === 'already-released' ? null : ownLaneReason(answer);
  } catch {
    return 'unknown:lane-release';
  }
}

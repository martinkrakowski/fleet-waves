/** The merged tree a failed CI ran on, for the brief of the fix round it opened. Reads only; it never refuses a round. */

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { mergedTreeSectionOf } from '../../../domain/merged-tree.js';
import type { ReadPullRequestMergeResult } from '../../ports/out/WorkspacePort.out-port.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { AdvanceStepContext } from './step-context.js';

/**
 * Journalled on the completed prepare: the lane was told, the section was built but left out of
 * the brief, the head already holds the base branch, the forge holds no merge commit, it holds
 * one of another head, or nothing could be read.
 */
export type CiMergedTreeDetail =
  | 'merged-tree-told'
  | 'merged-tree-omitted'
  | 'merged-tree-same'
  | 'merged-tree-missing'
  | 'merged-tree-other-head'
  | 'merged-tree-unread';

export interface CiMergedTree {
  readonly section: readonly string[] | null;
  readonly detail: CiMergedTreeDetail | null;
}

/** The switch is off, or no CI failure opened the round: the brief and the journal stay as they are. */
export const CI_MERGED_TREE_OFF: CiMergedTree = Object.freeze({ section: null, detail: null });

const UNREAD: CiMergedTree = Object.freeze({ section: null, detail: 'merged-tree-unread' });

/** Ask for the merge commit of the run's pull request at the prior's collected head, in the clone on its host. */
async function readMerge(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  prior: AttemptRecord,
): Promise<ReadPullRequestMergeResult> {
  const { pullRequestMerge, profileRead, workOrderRepo } = ctx.deps;
  const recordedHost = conductedRunnerOf(prior);
  const headCommit = prior.artifacts?.headCommit;
  const hostName = recordedHost?.hostName;
  const workOrder = await workOrderRepo?.findWorkOrderById(record.workOrderId);
  if (
    pullRequestMerge?.readPullRequestMerge === undefined || record.prNumber === null || headCommit === undefined ||
    recordedHost === null || typeof hostName !== 'string' || workOrder === null || workOrder === undefined
  ) {
    return { outcome: 'unknown' };
  }
  const profile = await profileRead?.readProjectProfile(workOrder.projectId);
  const clone = profile?.clones[hostName];
  if (profile === null || profile === undefined || clone === undefined) {
    return { outcome: 'unknown' };
  }
  return pullRequestMerge.readPullRequestMerge({
    clonePath: clone.path,
    pullRequestNumber: record.prNumber,
    headCommit,
    recordedHost,
    expectedRepository: profile.repository,
  });
}

export async function ciMergedTreeOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  prior: AttemptRecord,
  ownedPaths: readonly string[],
  options: { readonly uncommittedHandover: boolean },
): Promise<CiMergedTree> {
  if (ctx.deps.pullRequestMerge === undefined) {
    return CI_MERGED_TREE_OFF;
  }
  try {
    const read = await readMerge(ctx, record, prior);
    if (read.outcome === 'missing' || read.outcome === 'other-head') {
      return { section: null, detail: `merged-tree-${read.outcome}` };
    }
    if (read.outcome !== 'read') {
      return UNREAD;
    }
    if (read.changedPaths.length === 0) {
      return { section: null, detail: 'merged-tree-same' };
    }
    const section = mergedTreeSectionOf({
      ...read,
      ownedPaths,
      uncommittedHandover: options.uncommittedHandover,
    });
    return section === null ? UNREAD : { section, detail: 'merged-tree-told' };
  } catch {
    return UNREAD;
  }
}

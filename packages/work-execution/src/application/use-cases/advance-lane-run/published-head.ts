/** The published head of a run at collection: a round adds to it, and an amended commit is rebuilt on top of it. */
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { laneFolderFormOf, type AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunPublishedHead, OWN_LANE_NOT_REBUILT, PUBLISHED_HEAD_REPLACED_DETAIL } from '../../../domain/lane-run-step-facts.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';

/** The detail of a collection whose head could not be compared with the published one. */
export const PUBLISHED_HEAD_UNREADABLE_DETAIL = 'published-head-unreadable';
/** The detail of a collected round whose amended commit was rebuilt on the published head. */
export const PUBLISHED_HEAD_KEPT_DETAIL = 'published-head-kept';

export type PublishedHeadCheck =
  /** Nothing is published, or the round's head contains what is. */
  | { readonly kind: 'kept' }
  /** The amended commit was rebuilt as a new commit on the published head. */
  | { readonly kind: 'rebuilt' }
  /** The round's head does not contain the published head and was left as it is. */
  | { readonly kind: 'refused'; readonly detail: typeof PUBLISHED_HEAD_REPLACED_DETAIL | typeof OWN_LANE_NOT_REBUILT }
  /** The comparison or the rebuild has no answer. */
  | { readonly kind: 'unknown'; readonly detail: typeof PUBLISHED_HEAD_UNREADABLE_DETAIL };

const REPLACED: PublishedHeadCheck = { kind: 'refused', detail: PUBLISHED_HEAD_REPLACED_DETAIL };
const UNREADABLE: PublishedHeadCheck = { kind: 'unknown', detail: PUBLISHED_HEAD_UNREADABLE_DETAIL };

/** The full id of the one collected head of the run that `head12` abbreviates, else null. */
function fullHeadOf(records: readonly (AttemptRecord | null)[], head12: string): string | null {
  const heads = new Set<string>();
  for (const attempt of records) {
    const head = attempt?.artifacts?.headCommit;
    if (typeof head === 'string' && head.startsWith(head12)) {
      heads.add(head);
    }
  }
  return heads.size === 1 ? [...heads][0]! : null;
}

/**
 * The branch of the run's open pull request when the forge shows exactly `publishedHead` there, else null:
 * nothing is rebuilt on a head that somebody else moved.
 */
async function publishedBranchOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  publishedHead: string,
): Promise<string | null> {
  if (ctx.deps.forgeRead === undefined || record.prNumber === null) {
    return null;
  }
  try {
    const read = await ctx.deps.forgeRead.readPullRequest({ ref: { kind: 'number', number: record.prNumber } });
    if (read.outcome !== 'found') {
      return null;
    }
    const { state, isCrossRepository, headSha, headRef } = read.pullRequest;
    const ownBranch = record.branchName === undefined || record.branchName === headRef;
    return state === 'open' && isCrossRepository === false && headSha === publishedHead && ownBranch ? headRef : null;
  } catch {
    return null;
  }
}

/**
 * Compare an ended round's head with the head the run last published, before anything is collected. A head that
 * contains it is collected as it is. An amended commit is rebuilt with the same content on the published head, when
 * no later publication is open and the pull request still shows that head. Everything else is not collected. The
 * remote branch is only read. Safe to repeat: a rebuilt head contains the published one.
 */
export async function keepPublishedHead(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
): Promise<PublishedHeadCheck> {
  const published = laneRunPublishedHead(await ctx.deps.runJournal.listForRun(request.runId), request.runId);
  if (published === null) {
    return { kind: 'kept' };
  }
  const port = ctx.deps.publishedHead;
  const publishedHead = fullHeadOf(gathered.attemptRecords, published.head12);
  if (port?.keepPublishedHead === undefined || publishedHead === null) {
    return UNREADABLE;
  }
  const compare = {
    worktreePath: latest.worktreePath, publishedHead, attemptId: latest.id, recordedHost: latest.runner ?? null,
  };
  try {
    const compared = await port.keepPublishedHead({ ...compare, rebuildOnBranch: null });
    if (compared.outcome === 'contained') {
      return { kind: 'kept' };
    }
    if (compared.outcome === 'error') {
      return UNREADABLE;
    }
    if (compared.outcome === 'amended' && laneFolderFormOf(latest) === 'own') {
      // A rebuilt commit would have to replace the received one in the clone, which no step does yet.
      return { kind: 'refused', detail: OWN_LANE_NOT_REBUILT };
    }
    const branch = compared.outcome === 'amended' && published.settled
      ? await publishedBranchOf(ctx, record, publishedHead)
      : null;
    if (branch === null) {
      return REPLACED;
    }
    const rebuilt = await port.keepPublishedHead({ ...compare, rebuildOnBranch: branch });
    if (rebuilt.outcome === 'error') {
      return UNREADABLE;
    }
    return rebuilt.outcome === 'rebuilt' ? { kind: 'rebuilt' } : REPLACED;
  } catch {
    return UNREADABLE;
  }
}

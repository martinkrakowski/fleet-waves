/**
 * Merge train candidates (`.github/workflows/gate.yml`). A lane pull request into main opened with the exact
 * title suffix runs only the quick jobs and gets no required `gate` check until the merge train has either put it
 * in a batch, whose own pull request runs the full suites, or removed the suffix, which starts the full run.
 *
 * The suffix is worth its cost only when a partner is in sight, so it is added on a positive fact alone. A wrong
 * "yes" costs a bounded wait in the train; a wrong "no" costs nothing over a plain full run. Pure: no reads here.
 */

import type { LaneRunRecord } from './lane-run-records.js';
import { resolveLaneRunBaseBranch } from './base-branch.js';
import { parseLegacyTrainQueue } from './legacy-train-queue.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

export const MERGE_TRAIN_TITLE_CODE = ' [train]';
const CONDUCTED_BRANCH_PREFIX = 'fleet/run-';
const TRAIN_BASE = 'main';
/** GitHub's own title limit. A title with no room for the suffix goes without it, which means a full run. */
const FORGE_TITLE_MAX_LENGTH = 256;
/** Newest runs considered; an older run is not about to land. */
export const MERGE_TRAIN_PARTNER_RUN_LIMIT = 50;

/** A run past its reviews: its pull request is open, or about to be. */
const PARTNER_STATES: ReadonlySet<LaneRunStateValue> = new Set<LaneRunStateValue>([
  'accepting', 'awaiting-premerge', 'opening-pr', 'pushing', 'watching-ci', 'merging',
]);
/** Parks that wait for the merge train and nothing else. */
const PARTNER_PARKS: ReadonlySet<string> = new Set(['owner-merge', 'branch-behind']);

/** Whether this run's pull request may carry the suffix at all, whoever else is around. */
export function mayBeMergeTrainCandidate(record: LaneRunRecord): boolean {
  return record.branchName?.startsWith(CONDUCTED_BRANCH_PREFIX) === true && resolveLaneRunBaseBranch(record) === TRAIN_BASE;
}

/** The other runs that could be partners by their record alone, newest first; their state is judged separately. */
export function mergeTrainPartnerRuns(self: LaneRunRecord, runs: readonly LaneRunRecord[]): readonly LaneRunRecord[] {
  return runs
    .filter(
      (run) =>
        run.runId !== self.runId &&
        run.workOrderId !== self.workOrderId &&
        resolveLaneRunBaseBranch(run) === TRAIN_BASE &&
        (run.parked === null || PARTNER_PARKS.has(run.parked.reason)),
    )
    .sort((left, right) => (left.runId < right.runId ? 1 : -1))
    .slice(0, MERGE_TRAIN_PARTNER_RUN_LIMIT);
}

export function isMergeTrainPartnerState(run: LaneRunRecord, state: LaneRunStateValue): boolean {
  return PARTNER_STATES.has(state) || (state === 'parked' && run.parked !== null && PARTNER_PARKS.has(run.parked.reason));
}

/** Whether the shell train's queue file holds a pull request for main; an unusable file holds none. */
export function mergeTrainQueueHasPartner(lines: readonly string[]): boolean {
  const parsed = parseLegacyTrainQueue(lines.join('\n'));
  return parsed.ok && parsed.lines.some((line) => line.ok && line.entry.base === TRAIN_BASE);
}

export function withMergeTrainCode(title: string): string {
  return title.endsWith(MERGE_TRAIN_TITLE_CODE) || title.length + MERGE_TRAIN_TITLE_CODE.length > FORGE_TITLE_MAX_LENGTH
    ? title
    : title + MERGE_TRAIN_TITLE_CODE;
}

/**
 * Whether a merge train partner is in sight at the moment a lane pull request opens (see
 * `domain/merge-train-candidate.ts`). Reads only local state the conductor already holds: the train's queue
 * file, the run records and their journals. No forge call. A failed, unreadable or slow read is "no".
 */

import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunJournalState } from '../../../domain/lane-run-journal.js';
import {
  isMergeTrainPartnerState,
  mayBeMergeTrainCandidate,
  mergeTrainPartnerRuns,
  mergeTrainQueueHasPartner,
} from '../../../domain/merge-train-candidate.js';
import { journalsForRuns } from '../run-journal-reads.js';
import { suitesInCiOf } from './collect-gate.js';
import type { AdvanceStepContext } from './step-context.js';

export const DEFAULT_MERGE_TRAIN_PARTNER_TIMEOUT_MS = 3_000;

export interface MergeTrainPartnerOptions {
  /** The lines of the train's queue file; empty when there is none. */
  readonly readQueueLines: () => Promise<readonly string[]>;
  readonly timeoutMs?: number;
}

export async function mergeTrainPartnerInSight(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  repository: string,
): Promise<boolean> {
  const options = ctx.deps.mergeTrainPartner;
  if (options === undefined || !mayBeMergeTrainCandidate(record)) {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), options.timeoutMs ?? DEFAULT_MERGE_TRAIN_PARTNER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([search(ctx, record, repository, options).catch(() => false), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function search(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  repository: string,
  options: MergeTrainPartnerOptions,
): Promise<boolean> {
  // Such a run waits for the full suites of its own pull request, which a candidate's first run leaves out.
  if (await suitesInCiOf(ctx, record)) {
    return false;
  }
  if (mergeTrainQueueHasPartner(await options.readQueueLines().catch(() => []))) {
    return true;
  }
  const runs = mergeTrainPartnerRuns(record, await ctx.deps.runRepo.list());
  const journals = await journalsForRuns(ctx.deps.runJournal, runs.map((run) => run.runId));
  for (const run of runs) {
    if (!isMergeTrainPartnerState(run, laneRunJournalState(journals.get(run.runId) ?? [], run.runId))) {
      continue;
    }
    const order = await ctx.deps.workOrderRepo?.findWorkOrderById(run.workOrderId);
    if (order?.repository === repository) {
      return true;
    }
  }
  return false;
}

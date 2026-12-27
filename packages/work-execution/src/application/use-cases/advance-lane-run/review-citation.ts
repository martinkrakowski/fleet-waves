/** CRI C7: the post-review citation check of a code-review receipt (the journal-derived, once-per-head re-review). */

import { buildLaneRunStepKey, head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import { invalidBlockingCitations, REVIEW_CITATION_INVALID_DETAIL } from '../../../domain/review-citation.js';
import { laneRunReviewKeyIsSeatFirstVerdict } from '../../../domain/lane-run-review-facts.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { ReviewRequestFinding } from '../../ports/out/ReviewRequestPort.out-port.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { AdvanceStepContext } from './step-context.js';

/** Whether the journal already holds a citation re-review request for this head's code-review (the once-per-head rule). */
async function citationReReviewAsked(ctx: AdvanceStepContext, runId: string, head12: string): Promise<boolean> {
  try {
    const entries = await ctx.deps.runJournal.listForRun(runId);
    return entries.some((entry) => {
      if (entry.kind !== 'result' || entry.detail !== REVIEW_CITATION_INVALID_DETAIL || entry.key === null) {
        return false;
      }
      const parsed = parseLaneRunKey(entry.key);
      return parsed?.kind === 'step' && parsed.step === 'code-review' && parsed.head12 === head12;
    });
  } catch {
    // An unreadable journal reads as asked: never loop a re-review on a journal that cannot prove it is the first.
    return true;
  }
}

/**
 * `reReview`: the head has an invalid blocking citation and no citation re-review yet, so the caller
 * journals `review-unknown`/`citation-invalid` and the decider's one-retry rule re-reviews the head.
 * `stands`: the citation is invalid again after that re-review; the finding stands and the run proceeds.
 * `ok`: every checkable blocking citation resolves (or nothing could be checked).
 */
export async function citationCheckOf(
  ctx: AdvanceStepContext,
  runId: string,
  prior: AttemptRecord,
  head: string,
  findings: readonly ReviewRequestFinding[],
): Promise<'ok' | 'reReview' | 'stands'> {
  const head12 = head12Of(head);
  const host = conductedRunnerOf(prior);
  const artifacts = ctx.deps.artifactPort;
  if (head12 === null || host === null || artifacts.readTrackedPaths === undefined || artifacts.readFileLineCount === undefined) {
    return 'ok';
  }
  let invalid: readonly string[];
  try {
    const trackedPaths = (await artifacts.readTrackedPaths(prior.worktreePath, head, host)) ?? null;
    const readLines = artifacts.readFileLineCount.bind(artifacts);
    invalid = await invalidBlockingCitations(findings, prior.worktreePath, {
      trackedPaths,
      lineCountOf: async (path) => (await readLines(prior.worktreePath, head, path, host)) ?? null,
    });
  } catch {
    return 'ok';
  }
  if (invalid.length === 0) {
    return 'ok';
  }
  return (await citationReReviewAsked(ctx, runId, head12)) ? 'stands' : 'reReview';
}

/** Whether `reviewedKey` is its seat's first counted code-review verdict at the head; an unreadable journal reads false. */
async function isSeatFirstVerdict(ctx: AdvanceStepContext, runId: string, head: string, reviewedKey: string): Promise<boolean> {
  try {
    const entries = await ctx.deps.runJournal.listForRun(runId);
    return laneRunReviewKeyIsSeatFirstVerdict(entries, runId, 'code-review', head12Of(head), reviewedKey);
  } catch {
    return false;
  }
}

/**
 * The one citation decision the live review and the restart reconcile share, so a receipt found after a
 * crash is checked exactly as a live one: only a code-review receipt already mapped to `review-failed`
 * is checked.
 */
export async function citationDecisionOf(
  ctx: AdvanceStepContext,
  runId: string,
  step: string,
  prior: AttemptRecord,
  head: string,
  receipt: { readonly receiptId: string; readonly findings: readonly ReviewRequestFinding[] },
  mappedReasonCode: string,
  reviewedKey: string,
): Promise<{ readonly reReview: boolean; readonly stands: boolean; readonly storeUnavailable?: true }> {
  if (step !== 'code-review' || mappedReasonCode !== 'review-failed') {
    return { reReview: false, stands: false };
  }
  const citation = await citationCheckOf(ctx, runId, prior, head, receipt.findings);
  if (citation === 'reReview' && !(await isSeatFirstVerdict(ctx, runId, head, reviewedKey))) {
    // Only the seat's first verdict may ask for the re-review: another review-unknown on a later one
    // would park the run as ambiguous instead of sending the valid blockers to a fix round. Whether it
    // is the first is read from the journal's intent order and results, never from the key's retry suffix
    // (a busy reopen or a second-review seat's own keys run under `/retryN`).
    return { reReview: false, stands: false };
  }
  const nextKey = nextReviewKeyOf(reviewedKey);
  if (citation === 'reReview') {
    const superseded = nextKey === null ? 'refused' : await supersedeReceipt(ctx, prior, head, receipt.receiptId, nextKey);
    if (superseded === 'unavailable') {
      return { reReview: false, stands: false, storeUnavailable: true };
    }
    if (superseded === 'refused') {
      // Without the supersede the discarded receipt would keep blocking acceptance after a passing
      // re-review, so the re-review is not asked for: the receipt stands as it does today.
      return { reReview: false, stands: false };
    }
  }
  return { reReview: citation === 'reReview', stands: citation === 'stands' };
}

/**
 * Records the supersession fact for the discarded receipt (never a finding disposition): the assessment
 * drops it only once a later receipt for the head and kind has passed, so a head whose re-review is
 * unavailable or fails stays blocked by it. The receipt and its journal result stay for audit. `refused`
 * when the fact will not be recorded, `unavailable` when whether it can be is not established.
 */
async function supersedeReceipt(
  ctx: AdvanceStepContext,
  prior: AttemptRecord,
  head: string,
  receiptId: string,
  supersedingReviewKey: string,
): Promise<'recorded' | 'refused' | 'unavailable'> {
  const port = ctx.deps.reviewRequest;
  if (port?.recordSupersession === undefined) {
    return 'refused';
  }
  try {
    const { outcome } = await port.recordSupersession({ attemptId: prior.id, candidateHeadSha: head, receiptId, supersedingReviewKey });
    return outcome === 'recorded' || outcome === 'refused' ? outcome : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/**
 * The key the decider's one retry will give the re-review: the reviewed key with its retry bumped.
 * An audit label only (the supersession record never resolves it). Null when the key is not a step key
 * or its retry segment is exhausted.
 */
function nextReviewKeyOf(reviewedKey: string): string | null {
  const parsed = parseLaneRunKey(reviewedKey);
  if (parsed === null || parsed.kind !== 'step') {
    return null;
  }
  const built = buildLaneRunStepKey({ ...parsed, retry: (parsed.retry ?? 0) + 1 });
  return built.ok ? built.key : null;
}

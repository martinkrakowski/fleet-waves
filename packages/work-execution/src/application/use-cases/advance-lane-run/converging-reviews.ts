/**
 * The facts for the converging rule (`domain/converging-review.ts`): whether a review after a fix round may use it,
 * and the lines the fix changed. Everything is read through what the caller hands in, and nothing is written.
 *
 * A fact that is missing, cannot be read or contradicts another one answers null: the review is then judged without
 * the rule. Nothing here throws.
 */

import { isConvergingReviewEligible } from '../../../domain/converging-review.js';
import type { ChangedFileLines, ConvergingReviewKind, RoundZeroReview } from '../../../domain/converging-review.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { isNonFinalLaneRunOutcome } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { ReviewReceiptSummary } from '../../ports/out/ReviewRequestPort.out-port.js';
import { conductedRunnerOf } from './conducted-host.js';

/** What the rule needs to know of one receipt; of its findings only how many there are. */
export type ConvergingReceipt = Pick<
  ReviewReceiptSummary,
  'kind' | 'reviewerModel' | 'candidateHeadSha' | 'verdict' | 'superseded'
> & { readonly findings: { readonly length: number } };

/** The stored receipts of the run. Null means "not established", never "there is none". */
export interface ConvergingReceiptReader {
  /** The receipt recorded under this request id at the head with these first 12 characters. */
  receiptOf(requestId: string, head12: string): Promise<ConvergingReceipt | null>;
  /** Every receipt of this kind at this head. */
  receiptsAt(kind: ConvergingReviewKind, headSha: string): Promise<readonly ConvergingReceipt[] | null>;
}

export interface ConvergingScopeInput {
  readonly receipts: ConvergingReceiptReader;
  /** The run's journal. */
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly artifacts: Pick<AttemptArtifactPort, 'readChangedLineRanges'>;
  /** The attempt whose head is reviewed; its worktree and host are read, as for the fix files. */
  readonly latest: AttemptRecord;
  readonly head: string;
  /** The head the fix started from. */
  readonly baseHead: string;
  /** The files that git reports as changed between `baseHead` and `head`. */
  readonly fixFiles: readonly string[];
  readonly tier: LaneRunRecord['tier'];
  readonly kind: ConvergingReviewKind;
}

export interface ConvergingScope {
  /** The lines the fix changed; never null here, because without them the rule is not used. */
  readonly changedLines: readonly ChangedFileLines[];
  /** The models that gave a verdict of this kind at the head the fix started from. */
  readonly baseReviewerModels: readonly string[];
  /** Whether a review by this model may use the rule. Another model has not read the whole change yet. */
  eligibleFor(reviewerModel: string): boolean;
}

/** The final reason code of every key that has a final result. */
function finalReasonsOf(entries: readonly LaneRunJournalEntryRecord[]): ReadonlyMap<string, string | null> {
  const reasons = new Map<string, string | null>();
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key !== null && !isNonFinalLaneRunOutcome(entry.outcome)) {
      reasons.set(entry.key, entry.reasonCode);
    }
  }
  return reasons;
}

interface RoundZeroIntent {
  readonly kind: ConvergingReviewKind;
  readonly head12: string | null;
  readonly requestId: string | null;
}

/** The brief checks and code reviews of round 0 that the journal closed with a verdict. */
function roundZeroIntentsOf(entries: readonly LaneRunJournalEntryRecord[]): readonly RoundZeroIntent[] {
  const reasons = finalReasonsOf(entries);
  const intents: RoundZeroIntent[] = [];
  for (const entry of entries) {
    const parsed = entry.kind === 'intent' && entry.key !== null ? parseLaneRunKey(entry.key) : null;
    if (entry.key === null || parsed === null || parsed.kind !== 'step' || parsed.round !== 0) {
      continue;
    }
    const reason = reasons.get(entry.key);
    if (
      (parsed.step === 'brief-check' || parsed.step === 'code-review') &&
      (reason === 'review-passed' || reason === 'review-failed')
    ) {
      intents.push({ kind: parsed.step, head12: parsed.head12, requestId: entry.mintedId });
    }
  }
  return intents;
}

/** The reviews of round 0 by kind; null when the receipt of one is not established or is not about its key. */
async function roundZeroOf(input: ConvergingScopeInput): Promise<Record<ConvergingReviewKind, RoundZeroReview[]> | null> {
  const reviews: Record<ConvergingReviewKind, RoundZeroReview[]> = { 'brief-check': [], 'code-review': [] };
  for (const { kind, head12, requestId } of roundZeroIntentsOf(input.entries)) {
    if (head12 === null || requestId === null) {
      return null;
    }
    const receipt = await input.receipts.receiptOf(requestId, head12);
    if (receipt === null || receipt.kind !== kind || head12Of(receipt.candidateHeadSha) !== head12) {
      return null;
    }
    reviews[kind].push({
      headSha: receipt.candidateHeadSha,
      verdict: receipt.verdict,
      superseded: receipt.superseded === true,
      findingCount: receipt.findings.length,
    });
  }
  return reviews;
}

/** The models whose verdict of this kind counts at the head the fix started from. */
async function baseReviewerModelsOf(input: ConvergingScopeInput): Promise<readonly string[] | null> {
  const receipts = await input.receipts.receiptsAt(input.kind, input.baseHead);
  if (
    receipts === null ||
    receipts.some((receipt) => receipt.kind !== input.kind || receipt.candidateHeadSha !== input.baseHead)
  ) {
    return null;
  }
  const counted = receipts.filter(
    ({ verdict, superseded }) => superseded !== true && (verdict === 'passed' || verdict === 'failed'),
  );
  return [...new Set(counted.map((receipt) => receipt.reviewerModel))];
}

/** The lines the fix changed; null when they cannot be read, name other files than the fix files do, or are none. */
async function changedLinesOf(input: ConvergingScopeInput): Promise<readonly ChangedFileLines[] | null> {
  const host = conductedRunnerOf(input.latest);
  if (host === null) {
    return null;
  }
  const lines =
    (await input.artifacts.readChangedLineRanges?.(input.latest.worktreePath, input.baseHead, input.head, host)) ?? null;
  if (lines === null || !lines.some((file) => file.ranges.length > 0)) {
    return null;
  }
  const named = new Set(lines.map((file) => file.path));
  const fixFiles = new Set(input.fixFiles);
  return named.size === fixFiles.size && [...fixFiles].every((path) => named.has(path)) ? lines : null;
}

/**
 * The facts for one review after a fix round, or null when no reviewer may use the rule for it. The changed lines
 * are read last, and only when some model that reviewed the earlier head is eligible.
 */
export async function convergingScopeOf(input: ConvergingScopeInput): Promise<ConvergingScope | null> {
  // Only a tier 2 run owes a pre-merge review, which reads the whole change again.
  const preMergeOwed = input.tier === 2;
  if (!preMergeOwed) {
    return null;
  }
  try {
    const roundZero = await roundZeroOf(input);
    const baseReviewerModels = roundZero === null ? null : await baseReviewerModelsOf(input);
    if (roundZero === null || baseReviewerModels === null) {
      return null;
    }
    const eligibleFor = (reviewerModel: string): boolean =>
      isConvergingReviewEligible({ preMergeOwed, roundZero, baseReviewerModels, reviewerModel });
    if (!baseReviewerModels.some(eligibleFor)) {
      return null;
    }
    const changedLines = await changedLinesOf(input);
    return changedLines === null ? null : { changedLines, baseReviewerModels, eligibleFor };
  } catch {
    return null;
  }
}

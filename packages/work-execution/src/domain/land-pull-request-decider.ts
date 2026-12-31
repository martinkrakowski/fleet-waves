/**
 * Pure decision for landing one pull request through the merge train.
 *
 * The receipt judgement is supplied by the caller: this rule only checks that
 * it applies to this exact head and this exact tier. Every refusal is
 * fail-closed, and landing never produces a direct merge step.
 */

export type LandRefusalReason =
  | 'invalid-input'
  | 'pr-not-open'
  | 'head-moved'
  | 'missing-tier-label'
  | 'multiple-tier-labels'
  | 'invalid-tier-label'
  | 'missing-receipt'
  | 'receipt-failed'
  | 'forge-unknown';

export type LandStepKind = 'mark-ready' | 'post-premerge' | 'enqueue';

/** The judgement of the required receipts, made for one head and one tier. */
export interface LandReceiptCheck {
  readonly headSha: string;
  readonly tier: 0 | 1 | 2;
  readonly outcome: 'satisfied' | 'missing' | 'failed' | 'unknown';
}

export interface LandPullRequestFacts {
  readonly expectedHeadSha: string;
  readonly liveHeadSha: string | null;
  readonly prState: 'open' | 'merged' | 'closed' | 'unknown';
  readonly isDraft: boolean | null;
  readonly labels: readonly string[];
  readonly receiptCheck: LandReceiptCheck | null;
  readonly premergePostedOnHead: boolean;
  readonly alreadyEnqueuedOnHead: boolean;
}

export type LandPullRequestDecision =
  | { readonly outcome: 'proceed'; readonly tier: 0 | 1 | 2; readonly headSha: string; readonly steps: readonly LandStepKind[] }
  | { readonly outcome: 'refused'; readonly reason: LandRefusalReason };

const HEAD_SHA = /^[0-9a-f]{40}$/i;
const TIER_LABEL = /^tier:(.*)$/;

type TierLabelRead =
  | { readonly kind: 'tier'; readonly tier: 0 | 1 | 2 }
  | { readonly kind: 'reason'; readonly reason: 'missing-tier-label' | 'multiple-tier-labels' | 'invalid-tier-label' };

function refuse(reason: LandRefusalReason): LandPullRequestDecision {
  return { outcome: 'refused', reason };
}

function validInput(facts: LandPullRequestFacts): boolean {
  if (typeof facts?.expectedHeadSha !== 'string' || !HEAD_SHA.test(facts.expectedHeadSha)) return false;
  if (!Array.isArray(facts.labels)) return false;
  for (const label of facts.labels) {
    if (typeof label !== 'string') return false;
  }
  // A flag that is missing must not read as done: its step would be left out silently.
  return typeof facts.premergePostedOnHead === 'boolean' && typeof facts.alreadyEnqueuedOnHead === 'boolean';
}

function unknownForge(facts: LandPullRequestFacts): boolean {
  return facts.prState === 'unknown' || facts.liveHeadSha === null || typeof facts.isDraft !== 'boolean';
}

function readTierLabel(labels: readonly string[]): TierLabelRead {
  const values: string[] = [];
  for (const label of labels) {
    const match = TIER_LABEL.exec(label);
    if (match) values.push(match[1]);
  }
  if (values.length === 0) return { kind: 'reason', reason: 'missing-tier-label' };
  if (values.length > 1) return { kind: 'reason', reason: 'multiple-tier-labels' };
  const [value] = values;
  if (value === '0' || value === '1' || value === '2') {
    return { kind: 'tier', tier: Number(value) as 0 | 1 | 2 };
  }
  return { kind: 'reason', reason: 'invalid-tier-label' };
}

function receiptRefusal(check: LandReceiptCheck | null, headSha: string, tier: 0 | 1 | 2): LandRefusalReason | null {
  if (check === null || typeof check !== 'object') return 'missing-receipt';
  if (typeof check.headSha !== 'string' || check.headSha.toLowerCase() !== headSha || check.tier !== tier) {
    return 'missing-receipt';
  }
  if (check.outcome === 'failed') return 'receipt-failed';
  // Only a satisfied judgement about this head and tier goes on. Every other outcome,
  // including a value the closed type does not name, is a judgement we cannot rely on
  // and is refused like an unknown one.
  if (check.outcome !== 'satisfied') return 'missing-receipt';
  return null;
}

function remainingSteps(facts: LandPullRequestFacts): readonly LandStepKind[] {
  const steps: LandStepKind[] = [];
  if (facts.isDraft === true) steps.push('mark-ready');
  if (facts.premergePostedOnHead === false) steps.push('post-premerge');
  if (facts.alreadyEnqueuedOnHead === false) steps.push('enqueue');
  return Object.freeze(steps);
}

export function decideLandPullRequest(facts: LandPullRequestFacts): LandPullRequestDecision {
  try {
    if (!validInput(facts)) return refuse('invalid-input');
    if (unknownForge(facts)) return refuse('forge-unknown');
    if (facts.prState !== 'open') return refuse('pr-not-open');
    const headSha = facts.expectedHeadSha.toLowerCase();
    if (typeof facts.liveHeadSha !== 'string' || facts.liveHeadSha.toLowerCase() !== headSha) return refuse('head-moved');
    const tierLabel = readTierLabel(facts.labels);
    if (tierLabel.kind === 'reason') return refuse(tierLabel.reason);
    const receiptReason = receiptRefusal(facts.receiptCheck, headSha, tierLabel.tier);
    if (receiptReason !== null) return refuse(receiptReason);
    return Object.freeze({
      outcome: 'proceed',
      tier: tierLabel.tier,
      headSha,
      steps: remainingSteps(facts),
    });
  } catch {
    return refuse('invalid-input');
  }
}

/**
 * The conductor's PR body, rendered purely from records (plan §3.5, §5, D7):
 * the title comes from the work order and the body from the run's journal
 * facts and the brief package's frozen D7 sections. Never lane output, never
 * reviewer text beyond reviewer model names, verdicts and finding counts and
 * severities. No attribution footer. Pure: nothing throws, nothing reads
 * stores, clocks or the forge.
 */

import { containsSecretShape } from '@fleet/shared';

import type { LaneRunTier } from './lane-run-records.js';
import type { LaneRunReviewKind } from './lane-run-review-facts.js';

/** The review rounds a PR body may name, one line each (counts and severities only). */
export interface LaneRunPrBodyReview {
  readonly kind: LaneRunReviewKind;
  readonly reviewerModel: string;
  readonly round: number;
  readonly verdict: 'passed' | 'failed' | 'no-receipt' | 'unknown';
  readonly findingCounts: {
    readonly blocker: number;
    readonly major: number;
    readonly minor: number;
    readonly nit: number;
  };
}

/** The frozen D7 sections carried by the brief package; all three are required. */
export interface LaneRunPrBodyFrozen {
  readonly hardToUndo: string;
  readonly assumptions: string;
  readonly challengeThis: string;
}

/**
 * GB1: one carried minor from a passing review receipt, as the caller hands it
 * in. Every entry is checked, but the body states only how many there are; the
 * full list stays in the run's stored receipts.
 */
export interface LaneRunCarriedMinor {
  readonly severity: 'minor' | 'nit';
  readonly filePath: string | null;
  readonly line: number | null;
}

/** How many remarks were kept for later; never what they say. */
export interface LaneRunFollowUpCount {
  readonly total: number;
  readonly complete: boolean;
}

export interface RenderPrBodyInput {
  readonly workOrderId: string;
  readonly title: string;
  readonly tier: LaneRunTier;
  readonly runId: string;
  readonly rounds: number;
  /** `fast-passed`: the test suites are taken from this pull request's CI. */
  readonly gate: 'passed' | 'fast-passed';
  readonly reviews: readonly LaneRunPrBodyReview[];
  readonly frozen: LaneRunPrBodyFrozen;
  /** GB1: the minors whose number the Challenge section states; absent or empty renders the body unchanged. */
  readonly carriedMinors?: readonly LaneRunCarriedMinor[];
  /**
   * The remarks that the reviews of the run kept for later. `complete` is false when a review could not be read.
   * Absent, or complete without any, renders the body unchanged.
   */
  readonly followUps?: LaneRunFollowUpCount;
}

/** The PR body refusals: the D7 note refusal, the secret-shape refusal, the size refusal. */
export type RenderPrBodyRefusalReason = 'missing-pr-notes' | 'secret-shaped' | 'too-long' | 'invalid-review';

export type RenderPrBodyResult =
  | { readonly ok: true; readonly title: string; readonly body: string }
  | { readonly ok: false; readonly reason: RenderPrBodyRefusalReason };

/** The PR body's hard size cap: a longer body refuses with `too-long`. */
export const LANE_RUN_PR_BODY_MAX_CHARS = 60_000 as const;

const FINDING_COUNT_LABELS = ['blocker', 'major', 'minor', 'nit'] as const;
const REVIEW_KINDS: readonly string[] = ['brief-check', 'code-review', 'pre-merge'];
const REVIEW_VERDICTS: readonly string[] = ['passed', 'failed', 'no-receipt', 'unknown'];

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Every value interpolated into a proof line is allow-listed or a non-negative integer; nothing else reaches the body. */
function isRenderableReview(review: LaneRunPrBodyReview): boolean {
  return (
    REVIEW_KINDS.includes(review.kind) &&
    REVIEW_VERDICTS.includes(review.verdict) &&
    isCount(review.round) &&
    typeof review.findingCounts === 'object' &&
    review.findingCounts !== null &&
    FINDING_COUNT_LABELS.every((label) => isCount(review.findingCounts[label]))
  );
}

function findingCountsLine(counts: LaneRunPrBodyReview['findingCounts']): string {
  const parts: string[] = [];
  for (const label of FINDING_COUNT_LABELS) {
    const value = counts[label];
    if (value > 0) {
      parts.push(`${label} ${value}`);
    }
  }
  return parts.length === 0 ? 'no findings' : parts.join(', ');
}

/** GB1: a carried minor's `filePath` is null or a repository-relative path: 1–300 chars, no empty, `.` or `..` components. */
const CARRIED_PATH_PATTERN = /^[A-Za-z0-9._@+/-]+$/;

function isCarriedFilePath(filePath: unknown): filePath is string | null {
  if (filePath === null) {
    return true;
  }
  if (typeof filePath !== 'string' || filePath.length < 1 || filePath.length > 300) {
    return false;
  }
  if (!CARRIED_PATH_PATTERN.test(filePath)) {
    return false;
  }
  return filePath.split('/').every((component) => component.length > 0 && component !== '.' && component !== '..');
}

function isCarriedLine(line: unknown): line is number | null {
  return line === null || (typeof line === 'number' && Number.isSafeInteger(line) && line >= 1);
}

/** A carried minor counts only when its severity, path and line are all in shape; anything else refuses. */
function isCarriedMinor(entry: unknown): entry is LaneRunCarriedMinor {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  return (
    (record.severity === 'minor' || record.severity === 'nit') &&
    isCarriedFilePath(record.filePath) &&
    isCarriedLine(record.line)
  );
}

/** The caller collects at most this many carried minors, so a full list may stand for more. */
const CARRIED_MINORS_CALLER_LIMIT = 50;

/**
 * GB1: one Challenge-section line with the number of carried minors and nits,
 * and no line for an empty list. The caller stops collecting at its limit, so
 * from there on the exact number is not known and the line says `50 or more`.
 */
function carriedMinorLines(minors: readonly LaneRunCarriedMinor[]): string[] {
  if (minors.length === 0) {
    return [];
  }
  const count =
    minors.length >= CARRIED_MINORS_CALLER_LIMIT ? `${CARRIED_MINORS_CALLER_LIMIT} or more` : String(minors.length);
  return [`- Minor remarks not fixed here: ${count}`];
}

/** At most two Challenge-section lines: the number of remarks kept for later, and that some reviews could not be read. */
function followUpLines(followUps: LaneRunFollowUpCount | undefined): string[] {
  if (followUps === undefined) {
    return [];
  }
  return [
    ...(followUps.total > 0 ? [`- Remarks kept for later (not fixed here): ${followUps.total}`] : []),
    ...(followUps.complete ? [] : ['- Some earlier reviews could not be read; the run status has the list.']),
  ];
}

function isFollowUpCount(value: unknown): value is LaneRunFollowUpCount {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { total, complete } = value as Record<string, unknown>;
  return isCount(total) && typeof complete === 'boolean';
}

function readFrozenSections(frozen: RenderPrBodyInput['frozen']): LaneRunPrBodyFrozen | null {
  const hardToUndo = typeof frozen?.hardToUndo === 'string' ? frozen.hardToUndo : '';
  const assumptions = typeof frozen?.assumptions === 'string' ? frozen.assumptions : '';
  const challengeThis = typeof frozen?.challengeThis === 'string' ? frozen.challengeThis : '';
  if (hardToUndo.trim().length === 0 || assumptions.trim().length === 0 || challengeThis.trim().length === 0) {
    return null;
  }
  return { hardToUndo, assumptions, challengeThis };
}

/** The carried minors and the follow-ups are optional; when present they must be in shape. */
function hasInvalidReviewInputs(input: RenderPrBodyInput): boolean {
  return (
    !isCount(input.rounds) ||
    !input.reviews.every(isRenderableReview) ||
    (input.carriedMinors !== undefined && !input.carriedMinors.every(isCarriedMinor)) ||
    (input.followUps !== undefined && !isFollowUpCount(input.followUps))
  );
}

/** Every string the caller declares, including the carried minors' paths (§5: records only). */
function collectDeclaredStrings(input: RenderPrBodyInput, frozen: LaneRunPrBodyFrozen): string[] {
  const declared = [
    input.workOrderId,
    input.title,
    input.runId,
    frozen.hardToUndo,
    frozen.assumptions,
    frozen.challengeThis,
  ];
  // Sparse arrays (holes) are dereferenced here, throwing like the pre-extraction loops did.
  for (const review of input.reviews) {
    declared.push(review.reviewerModel);
  }
  for (const minor of input.carriedMinors ?? []) {
    if (typeof minor.filePath === 'string') {
      declared.push(minor.filePath);
    }
  }
  return declared;
}

function hasSecretShapedValue(values: readonly string[]): boolean {
  return values.some((value) => typeof value === 'string' && containsSecretShape(value));
}

function buildProofLines(input: RenderPrBodyInput): string[] {
  return [
    '## Proof',
    '',
    input.gate === 'fast-passed'
      ? `Tier ${input.tier}; fast gate passed, test suites run in this pull request's CI; rounds ${input.rounds}.`
      : `Tier ${input.tier}; gate passed; rounds ${input.rounds}.`,
    ...input.reviews.map(
      (review) =>
        `- ${review.kind} round ${review.round}: ${review.verdict} (${findingCountsLine(review.findingCounts)}) — ${review.reviewerModel}`,
    ),
  ];
}

export function renderPrBody(input: RenderPrBodyInput): RenderPrBodyResult {
  // D7: the brief package's frozen sections are mandatory; an empty one refuses.
  const frozen = readFrozenSections(input.frozen);
  if (frozen === null) {
    return { ok: false, reason: 'missing-pr-notes' };
  }

  if (hasInvalidReviewInputs(input)) {
    return { ok: false, reason: 'invalid-review' };
  }

  if (hasSecretShapedValue(collectDeclaredStrings(input, frozen))) {
    return { ok: false, reason: 'secret-shaped' };
  }

  // The number of carried minors, then that of the follow-ups, joins the Challenge section
  // after its paragraph; without both the body is byte-identical to the one without them.
  const body = [
    '## What',
    '',
    input.title,
    '',
    `Work order: ${input.workOrderId}`,
    `Run: ${input.runId}`,
    '',
    ...buildProofLines(input),
    '',
    '## Hard to undo',
    '',
    frozen.hardToUndo,
    '',
    '## Assumptions',
    '',
    frozen.assumptions,
    '',
    '## Challenge this',
    '',
    frozen.challengeThis,
    ...carriedMinorLines(input.carriedMinors ?? []),
    ...followUpLines(input.followUps),
    '',
  ].join('\n');

  if (body.length > LANE_RUN_PR_BODY_MAX_CHARS) {
    return { ok: false, reason: 'too-long' };
  }

  return { ok: true, title: input.title, body };
}

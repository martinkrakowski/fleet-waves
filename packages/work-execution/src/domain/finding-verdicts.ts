/**
 * One verdict per review finding, derived only from recorded facts.
 *
 * A finding's own recorded state is not the last word: a state that carries no
 * evidence is checked against the later reviews of the same kind in the same
 * run. The function stores nothing, changes no recorded state and does no I/O;
 * the caller supplies `cause` as a class name and `lineEvidence` as what it saw
 * of the finding's line at the later head. A finding without evidence stays
 * `open`: the function never guesses `fixed` or `wrong`.
 */

import type { ReReviewPriorRef } from './re-review-scope.js';
import { resolvedPriorIdsOf } from './re-review-scope.js';
import { normalisedRepoPathOf } from './review-finding-scope.js';

export type FindingVerdictSeverity = 'blocker' | 'major' | 'minor' | 'nit';

/** The recorded disposition state of a finding. */
export type FindingVerdictState = 'unresolved' | 'fixed' | 'refuted' | 'out-of-scope';

/** What the caller saw of a finding's line at the later head. */
export type FindingLineEvidence = 'changed' | 'unchanged' | 'unreadable' | 'no-later-head';

/** One finding as recorded, plus the two facts the caller derives. */
export interface FindingVerdictFinding {
  readonly findingId: string;
  readonly severity: FindingVerdictSeverity;
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly state: FindingVerdictState;
  readonly dispositionReason: string | null;
  readonly dispositionEvidenceRef: string | null;
  /** A class name the caller supplies; carried through to the entry and the summary. */
  readonly cause: string;
  readonly lineEvidence: FindingLineEvidence;
}

/** One attributable review of an exact head. */
export interface FindingVerdictReview {
  readonly receiptId: string;
  readonly headSha: string;
  readonly reviewerModel: string;
  readonly kind: string;
  readonly completedAtIso: string;
  readonly findings: readonly FindingVerdictFinding[];
}

/** One run: its reviews, each with its findings. */
export interface FindingVerdictRun {
  readonly runId: string;
  readonly reviews: readonly FindingVerdictReview[];
}

export type FindingVerdict = 'fixed' | 'wrong' | 'deferred' | 'out-of-scope' | 'open';

export type FindingVerdictBasis =
  | 'rejected-with-reason'
  | 'follow-up'
  | 'scope-rule'
  | 'recorded'
  | 'confirmed'
  | 'lines-changed'
  | 'unreadable'
  | 'no-later-head'
  | 'no-evidence';

/** The verdict of one finding, with the fact it rests on. */
export interface FindingVerdictEntry {
  readonly runId: string;
  readonly receiptId: string;
  readonly findingId: string;
  readonly reviewerModel: string;
  readonly kind: string;
  readonly cause: string;
  readonly severity: FindingVerdictSeverity;
  readonly completedAtIso: string;
  readonly verdict: FindingVerdict;
  readonly basis: FindingVerdictBasis;
}

/** The verdict counts of one reviewer model, kind and cause. */
export interface FindingVerdictSummaryRow {
  readonly reviewerModel: string;
  readonly kind: string;
  readonly cause: string;
  readonly findings: number;
  readonly fixedConfirmed: number;
  readonly fixedLinesChanged: number;
  readonly wrong: number;
  readonly deferred: number;
  readonly outOfScope: number;
  readonly open: number;
}

interface VerdictWithBasis {
  readonly verdict: FindingVerdict;
  readonly basis: FindingVerdictBasis;
}

/** How many lines a later review may move away and still count as the same defect. */
const SAME_DEFECT_LINE_WINDOW = 3;

function isNonBlank(value: string | null): boolean {
  return value !== null && value.trim().length > 0;
}

/** The comparable path a finding names, or null when it names no file (null, empty or whitespace). */
function namedFileOf(finding: { readonly filePath: string | null }): string | null {
  const path = finding.filePath?.trim() ?? '';
  if (path.length === 0) {
    return null;
  }
  return normalisedRepoPathOf(path) ?? path;
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/** The reviews of a run in reading order: by completion time, then receipt id. */
function orderedByTime(reviews: readonly FindingVerdictReview[]): readonly FindingVerdictReview[] {
  return [...reviews].sort(
    (left, right) =>
      compareText(left.completedAtIso, right.completedAtIso) || compareText(left.receiptId, right.receiptId),
  );
}

/** Rules 1 to 4: what the recorded state itself says, or null when it carries no evidence. */
function recordedVerdictOf(finding: FindingVerdictFinding): VerdictWithBasis | null {
  if (finding.state === 'refuted') {
    if (isNonBlank(finding.dispositionReason)) {
      return { verdict: 'wrong', basis: 'rejected-with-reason' };
    }
    return null;
  }
  if (finding.state === 'out-of-scope') {
    const reference = finding.dispositionEvidenceRef;
    if (reference !== null && reference.startsWith('followup:')) {
      return { verdict: 'deferred', basis: 'follow-up' };
    }
    return { verdict: 'out-of-scope', basis: 'scope-rule' };
  }
  if (finding.state === 'fixed' && isNonBlank(finding.dispositionEvidenceRef)) {
    return { verdict: 'fixed', basis: 'recorded' };
  }
  return null;
}

/** The first review after `index` with the same kind, or null. */
function nextReviewOfKind(
  reviews: readonly FindingVerdictReview[],
  index: number,
): FindingVerdictReview | null {
  const kind = reviews[index].kind;
  for (let later = index + 1; later < reviews.length; later += 1) {
    if (reviews[later].kind === kind) {
      return reviews[later];
    }
  }
  return null;
}

/** True when a review carries the resolved mark for this finding, citing its file. */
function marksResolved(review: FindingVerdictReview, finding: FindingVerdictFinding): boolean {
  const prior: readonly ReReviewPriorRef[] = [{ findingId: finding.findingId, filePath: finding.filePath }];
  return resolvedPriorIdsOf(review.findings, prior).has(finding.findingId);
}

/** True when a review raises a blocker or major in the file within the line window. */
function raisesNear(review: FindingVerdictReview, file: string, line: number): boolean {
  return review.findings.some((candidate) => {
    if (candidate.severity !== 'blocker' && candidate.severity !== 'major') {
      return false;
    }
    if (namedFileOf(candidate) !== file || candidate.line === null) {
      return false;
    }
    return Math.abs(candidate.line - line) <= SAME_DEFECT_LINE_WINDOW;
  });
}

/** True when a later review of the same kind raises the finding again near its line. */
function raisedInLaterReviewOfKind(
  reviews: readonly FindingVerdictReview[],
  index: number,
  finding: FindingVerdictFinding,
  file: string,
): boolean {
  if (finding.line === null) {
    return false;
  }
  const kind = reviews[index].kind;
  for (let later = index + 1; later < reviews.length; later += 1) {
    const review = reviews[later];
    if (review.kind === kind && raisesNear(review, file, finding.line)) {
      return true;
    }
  }
  return false;
}

/** Rules 5 and 6: what the later reviews of the same kind show, or null. */
function lineVerdictOf(
  reviews: readonly FindingVerdictReview[],
  index: number,
  finding: FindingVerdictFinding,
): VerdictWithBasis | null {
  if (finding.lineEvidence !== 'changed') {
    return null;
  }
  const file = namedFileOf(finding);
  if (file === null || finding.line === null) {
    return null;
  }
  const next = nextReviewOfKind(reviews, index);
  if (next !== null && marksResolved(next, finding)) {
    return { verdict: 'fixed', basis: 'confirmed' };
  }
  if (!raisedInLaterReviewOfKind(reviews, index, finding, file)) {
    return { verdict: 'fixed', basis: 'lines-changed' };
  }
  return null;
}

/** Rule 7: why nothing better could be said. */
function openBasisOf(lineEvidence: FindingLineEvidence): FindingVerdictBasis {
  if (lineEvidence === 'unreadable') {
    return 'unreadable';
  }
  if (lineEvidence === 'no-later-head') {
    return 'no-later-head';
  }
  return 'no-evidence';
}

/**
 * One entry per finding, in run order and then in each run's review order
 * (completion time, then receipt id), findings in their recorded order. Rules
 * are tried in order and the first match wins; a repeated finding id in two
 * receipts gives two entries, and one run's receipt never supplies evidence to
 * another run's finding.
 */
export function deriveFindingVerdicts(
  runs: readonly FindingVerdictRun[],
): readonly FindingVerdictEntry[] {
  const entries: FindingVerdictEntry[] = [];
  for (const run of runs) {
    const reviews = orderedByTime(run.reviews);
    reviews.forEach((review, index) => {
      for (const finding of review.findings) {
        const outcome = recordedVerdictOf(finding) ??
          lineVerdictOf(reviews, index, finding) ?? {
            verdict: 'open' as const,
            basis: openBasisOf(finding.lineEvidence),
          };
        entries.push({
          runId: run.runId,
          receiptId: review.receiptId,
          findingId: finding.findingId,
          reviewerModel: review.reviewerModel,
          kind: review.kind,
          cause: finding.cause,
          severity: finding.severity,
          completedAtIso: review.completedAtIso,
          ...outcome,
        });
      }
    });
  }
  return entries;
}

interface VerdictCounts {
  findings: number;
  fixedConfirmed: number;
  fixedLinesChanged: number;
  wrong: number;
  deferred: number;
  outOfScope: number;
  open: number;
}

interface MutableSummaryRow extends VerdictCounts {
  readonly reviewerModel: string;
  readonly kind: string;
  readonly cause: string;
}

function emptyCounts(): VerdictCounts {
  return {
    findings: 0,
    fixedConfirmed: 0,
    fixedLinesChanged: 0,
    wrong: 0,
    deferred: 0,
    outOfScope: 0,
    open: 0,
  };
}

/** Adds one entry to its row; a recorded fix counts as confirmed. */
function countVerdict(counts: VerdictCounts, basis: FindingVerdictBasis): void {
  counts.findings += 1;
  switch (basis) {
    case 'recorded':
    case 'confirmed':
      counts.fixedConfirmed += 1;
      break;
    case 'lines-changed':
      counts.fixedLinesChanged += 1;
      break;
    case 'rejected-with-reason':
      counts.wrong += 1;
      break;
    case 'follow-up':
      counts.deferred += 1;
      break;
    case 'scope-rule':
      counts.outOfScope += 1;
      break;
    default:
      counts.open += 1;
  }
}

function summaryKeyOf(entry: FindingVerdictEntry): string {
  return [entry.reviewerModel, entry.kind, entry.cause].join('\u0000');
}

function compareSummaryRows(left: FindingVerdictSummaryRow, right: FindingVerdictSummaryRow): number {
  if (left.findings !== right.findings) {
    return right.findings - left.findings;
  }
  return (
    compareText(left.reviewerModel, right.reviewerModel) ||
    compareText(left.kind, right.kind) ||
    compareText(left.cause, right.cause)
  );
}

/**
 * One row per reviewer model, kind and cause: the six verdict columns of a row
 * always add up to its `findings`. Rows are sorted by findings (highest first),
 * then by model, kind and cause.
 */
export function summariseFindingVerdicts(
  entries: readonly FindingVerdictEntry[],
): readonly FindingVerdictSummaryRow[] {
  const rows = new Map<string, MutableSummaryRow>();
  for (const entry of entries) {
    const key = summaryKeyOf(entry);
    let row = rows.get(key);
    if (row === undefined) {
      row = {
        reviewerModel: entry.reviewerModel,
        kind: entry.kind,
        cause: entry.cause,
        ...emptyCounts(),
      };
      rows.set(key, row);
    }
    countVerdict(row, entry.basis);
  }
  return [...rows.values()].map((row) => ({ ...row })).sort(compareSummaryRows);
}

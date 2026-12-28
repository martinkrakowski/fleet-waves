/**
 * The converging rule for a review of a head after a fix round. It answers two questions: may this review use the
 * rule at all, and which of its new `major` findings are kept as follow-ups instead of costing another round.
 *
 * Strict by default: a finding blocks unless every condition for keeping it holds, and input that is missing,
 * malformed or cannot be read means "not eligible" or "blocking". A `blocker` always blocks. The reviewer's tag is
 * only a request; the changed lines come from git and the guard words are checked here.
 *
 * Pure: no I/O. Every input is read once into plain values, nothing is changed and nothing is thrown.
 */

import { AUTO_MERGE_HEAD_PATTERN as FULL_COMMIT_ID } from './auto-merge.js';
import { reopenedPriorIdsOf, resolvedPriorIdsOf } from './re-review-scope.js';
import type { ReReviewPartition, ReReviewPriorRef, ReReviewScopedFinding } from './re-review-scope.js';
import { normalisedRepoPathOf } from './review-finding-scope.js';

/** The lines of one file that a fix changed, on the new side; both ends belong to the range. */
export interface ChangedFileLines {
  readonly path: string;
  readonly ranges: readonly { readonly first: number; readonly last: number }[];
}

export type ConvergingReviewKind = 'brief-check' | 'code-review';

/** One review of the first round, as far as eligibility needs it. */
export interface RoundZeroReview {
  readonly headSha: string;
  readonly verdict: string;
  readonly superseded: boolean;
  readonly findingCount: number;
}

export interface ConvergingReviewEligibility {
  /** Whether the change owes a pre-merge review, which reads the whole change again. */
  readonly preMergeOwed: boolean;
  readonly roundZero: Readonly<Record<ConvergingReviewKind, readonly RoundZeroReview[]>>;
  /** The models that gave a verdict of this kind at the head the fix started from. */
  readonly baseReviewerModels: readonly string[];
  readonly reviewerModel: string;
}

export interface ConvergingReviewFinding extends ReReviewScopedFinding {
  readonly line?: number | null;
}

/** A review with more findings than this was not read whole, so it does not count as complete. */
const MAX_COMPLETE_REVIEW_FINDINGS = 999;

/** A finding this close to a changed line may be about the change. */
const CHANGED_LINE_DISTANCE = 3;

/** More majors than this set aside at once is a sign that the tags are not used with care. */
const MAX_FOLLOW_UPS = 3;

/** The tags of a finding that can wait, each with its one trailing space. */
export const EARLIER_TAGS = ['[earlier:robustness] ', '[earlier:test] ', '[earlier:clarity] '] as const;

const EARLIER_TAG_START = '[earlier:';

/**
 * Word stems that speak of harm no tag may set aside. They match anywhere in the lower-case text, so inside a word or
 * an identifier too ("insecure", `dataLoss`). The match is coarse on purpose: a false hit ("dropdown", "island") only
 * makes the review stricter. The one exception is "lose", see `LOSE_AT_WORD_START`.
 */
export const GUARD_WORDS = [
  'lost', 'lose', 'loss', 'drop', 'corrupt', 'overwrit', 'delet', 'silent', 'wrong', 'incorrect', 'secur', 'secret',
  'credential', 'inject', 'travers', 'escap', 'bypass', 'unauthor', 'contract', 'broke', 'break', 'crash', 'land',
  'merg', 'accept', 'approv', 'continu', 'skip', 'success',
] as const;

/** A brief check answers whether the goal and the required tests are met, so words about those block there too. */
export const BRIEF_CHECK_GUARD_WORDS = [...GUARD_WORDS, 'goal', 'step', 'refusal', 'required', 'missing'] as const;

/** The value, or the fallback when reading it throws. */
function readOr<V, F>(read: () => V, fallback: F): V | F {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The elements of an array, each through `view`; null for anything else and when one element cannot be read. */
function listOf<V>(read: () => unknown, view: (element: unknown) => V | null): readonly V[] | null {
  return readOr(() => {
    const value = read();
    const views = Array.isArray(value) ? Array.from(value as readonly unknown[], view) : null;
    return views === null || views.includes(null) ? null : (views as readonly V[]);
  }, null);
}

function textOf(element: unknown): string | null {
  return typeof element === 'string' ? element : null;
}

/** The head of one complete review, '' when it is not complete, null when it names no full commit id. */
function completeHeadOf(element: unknown): string | null {
  return readOr(() => {
    const { headSha, verdict, superseded, findingCount } = element as RoundZeroReview;
    if (typeof headSha !== 'string' || !FULL_COMMIT_ID.test(headSha)) {
      return null;
    }
    const complete =
      (verdict === 'passed' || verdict === 'failed') &&
      superseded === false &&
      Number.isSafeInteger(findingCount) &&
      findingCount >= 0 &&
      findingCount <= MAX_COMPLETE_REVIEW_FINDINGS;
    return complete ? headSha : '';
  }, null);
}

/** Whether a review of a head after a fix round may use the converging rule. */
export function isConvergingReviewEligible(input: ConvergingReviewEligibility): boolean {
  return readOr(() => {
    const { preMergeOwed, roundZero, baseReviewerModels, reviewerModel } = input;
    if (preMergeOwed !== true || typeof reviewerModel !== 'string' || reviewerModel.trim() === '') {
      return false;
    }
    const models = listOf(() => baseReviewerModels, textOf);
    const briefChecked = new Set(listOf(() => roundZero['brief-check'], completeHeadOf));
    const codeReviewed = listOf(() => roundZero['code-review'], completeHeadOf) ?? [];
    return (
      models !== null &&
      models.includes(reviewerModel) &&
      codeReviewed.some((head) => head !== '' && briefChecked.has(head))
    );
  }, false);
}

/** A path no rule recognises: it never clears an earlier finding and never keeps a new one for later. */
const UNUSABLE_PATH = '..';

/** One finding, read once: the element the caller gave, and the plain values the rule judges by. */
interface FindingView<T> {
  readonly original: T;
  readonly fields: ReReviewScopedFinding & { readonly line: unknown };
}

const UNREADABLE_FIELDS: FindingView<unknown>['fields'] = {
  severity: 'blocker',
  summary: '',
  filePath: UNUSABLE_PATH,
  line: null,
};

function pathFieldOf(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === 'string' ? value : UNUSABLE_PATH;
}

/** An unknown severity counts as a blocker, so a finding that cannot be read is never set aside. */
function findingViewOf<T>(original: T): FindingView<T> {
  const fields = readOr(() => {
    const { severity, summary, filePath, line } = original as ConvergingReviewFinding;
    const known = severity === 'major' || severity === 'minor' || severity === 'nit';
    return {
      severity: known ? severity : ('blocker' as const),
      summary: textOf(summary) ?? '',
      filePath: pathFieldOf(filePath),
      line: line as unknown,
    };
  }, UNREADABLE_FIELDS);
  return { original, fields };
}

/** One earlier finding; an id that cannot be read becomes '', which no answer can resolve. */
function priorRefOf(element: unknown): ReReviewPriorRef {
  return readOr(() => {
    const { findingId, filePath } = element as ReReviewPriorRef;
    return { findingId: textOf(findingId) ?? '', filePath: pathFieldOf(filePath) };
  }, { findingId: '', filePath: UNUSABLE_PATH });
}

interface LineRange {
  readonly first: number;
  readonly last: number;
}

/** The ranges of one file; null when they are not known or none is given, which counts as changed on every line. */
interface FileLines {
  readonly path: string;
  readonly ranges: readonly LineRange[] | null;
}

function rangeOf(element: unknown): LineRange | null {
  const { first, last } = element as LineRange;
  const valid = Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first;
  return valid ? { first, last } : null;
}

function fileLinesOf(element: unknown): FileLines | null {
  const { path, ranges } = element as ChangedFileLines;
  if (typeof path !== 'string' || path === '') {
    return null;
  }
  // The file is in the change, so an entry that names no line of it does not say that its lines are the old ones.
  const known = listOf(() => ranges, rangeOf);
  return { path, ranges: known === null || known.length === 0 ? null : known };
}

/** The spellings under which a finding may name a path that git reported. */
function spellingsOf(path: string, worktreePath: string | null): ReadonlySet<string> {
  return new Set([path, normalisedRepoPathOf(path, worktreePath) ?? path]);
}

/** The changed ranges by path; null stands for "every line". A path that is not in the map did not change. */
type ChangedLinesByPath = ReadonlyMap<string, readonly LineRange[] | null>;

function changedLinesByPathOf(
  changedLines: readonly FileLines[],
  fixFiles: readonly string[],
  worktreePath: string | null,
): ChangedLinesByPath {
  const byPath = new Map<string, LineRange[] | null>();
  for (const { path, ranges } of changedLines) {
    for (const spelling of spellingsOf(path, worktreePath)) {
      const known = byPath.get(spelling);
      if (ranges === null || known === null) {
        byPath.set(spelling, null);
      } else if (known === undefined) {
        byPath.set(spelling, [...ranges]);
      } else {
        for (const range of ranges) {
          known.push(range);
        }
      }
    }
  }
  for (const spelling of fixFiles.flatMap((path) => [...spellingsOf(path, worktreePath)])) {
    if (!byPath.has(spelling)) {
      byPath.set(spelling, null);
    }
  }
  return byPath;
}

/** What the rule knows about the reviewed change; null as a whole when any part of it is unknown. */
interface ChangeFacts {
  readonly worktreePath: string | null;
  readonly tracked: ReadonlySet<string>;
  readonly changed: ChangedLinesByPath;
}

function changeFactsOf(input: {
  readonly fixFiles: readonly string[];
  readonly changedLines: readonly ChangedFileLines[] | null;
  readonly trackedPaths: readonly string[] | null;
}, worktreePath: string | null): ChangeFacts | null {
  const changedLines = listOf(() => input.changedLines, fileLinesOf);
  const fixFiles = listOf(() => input.fixFiles, textOf);
  const trackedPaths = listOf(() => input.trackedPaths, textOf);
  if (changedLines === null || fixFiles === null || trackedPaths === null) {
    return null;
  }
  return {
    worktreePath,
    tracked: new Set(trackedPaths),
    changed: changedLinesByPathOf(changedLines, fixFiles, worktreePath),
  };
}

/** Whether a finding cites a tracked file at a known line that is clear of every changed line. */
function citesUnchangedLine(filePath: string | null | undefined, line: unknown, facts: ChangeFacts): boolean {
  if (typeof filePath !== 'string' || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) {
    return false;
  }
  const path = normalisedRepoPathOf(filePath, facts.worktreePath);
  if (path === null || !facts.tracked.has(path)) {
    return false;
  }
  const ranges = facts.changed.get(path);
  if (ranges === null) {
    return false;
  }
  return (ranges ?? []).every(
    ({ first, last }) => line < first - CHANGED_LINE_DISTANCE || line > last + CHANGED_LINE_DISTANCE,
  );
}

/** The summary after its one known tag; null without a tag, with a second one, or with nothing behind it. */
function taggedTextOf(summary: string): string | null {
  const tag = EARLIER_TAGS.find((known) => summary.startsWith(known));
  if (tag === undefined) {
    return null;
  }
  const text = summary.slice(tag.length);
  return text.trim() === '' || text.toLowerCase().includes(EARLIER_TAG_START) ? null : text;
}

/** The guard words of a kind of review; null for a kind the rule does not know, which sets nothing aside. */
function guardWordsOf(kind: unknown): readonly string[] | null {
  if (kind === 'code-review') {
    return GUARD_WORDS;
  }
  return kind === 'brief-check' ? BRIEF_CHECK_GUARD_WORDS : null;
}

/** "lose" counts only where a word starts, also inside an identifier (`mayLoseData`), so "close" is no hit. */
const LOSE_AT_WORD_START = /(?<!\p{L})[Ll][Oo][Ss][Ee]|Lose/u;

function holdsGuardWord(text: string, guards: readonly string[]): boolean {
  const lowerCase = text.toLowerCase();
  return guards.some((guard) => (guard === 'lose' ? LOSE_AT_WORD_START.test(text) : lowerCase.includes(guard)));
}

/**
 * Partition the findings of an eligible review. A `major` is a follow-up only when it repeats no earlier finding,
 * cites a tracked file at a line clear of every changed line, and carries exactly one tag and no guard word.
 * A review that leaves an earlier finding without an answer, or that would set aside more than three majors, sets
 * nothing aside. An unreadable list of findings answers with one open id, so it never looks like a clean review.
 */
export function partitionConvergingReview<T extends ConvergingReviewFinding>(input: {
  readonly kind: ConvergingReviewKind;
  readonly findings: readonly T[];
  readonly prior: readonly ReReviewPriorRef[];
  readonly fixFiles: readonly string[];
  /** The lines the fix changed; null (unreadable) makes every major block. */
  readonly changedLines: readonly ChangedFileLines[] | null;
  /** Strips this prefix from an absolute finding path. */
  readonly worktreePath?: string | null;
  /** The exact tracked file paths at the reviewed head; null (unreadable) makes every major block. */
  readonly trackedPaths: readonly string[] | null;
}): ReReviewPartition<T> {
  const worktreePath = readOr(() => textOf(input.worktreePath), null);
  const guards = guardWordsOf(readOr(() => input.kind, null));
  const views = listOf(() => input.findings, (element) => findingViewOf(element as T));
  const prior = listOf(() => input.prior, priorRefOf) ?? [{ findingId: '', filePath: UNUSABLE_PATH }];
  if (views === null) {
    return { blocking: [], followUps: [], unresolvedPriorIds: [...prior.map((ref) => ref.findingId), ''] };
  }

  const fields = views.map((view) => view.fields);
  const resolved = resolvedPriorIdsOf(fields, prior, worktreePath);
  const reopened = reopenedPriorIdsOf(fields, prior);
  const answered = prior.every(
    ({ findingId }) => findingId !== '' && (resolved.has(findingId) || reopened.has(findingId)),
  );
  const facts = answered ? changeFactsOf(input, worktreePath) : null;

  // Only an id that some finding reopens can be repeated by one, so usually there is nothing to compare with.
  const reopenedPrior = prior.filter((ref) => reopened.has(ref.findingId));
  const canWait = ({ fields: finding }: FindingView<T>): boolean => {
    if (facts === null || guards === null || finding.severity !== 'major') {
      return false;
    }
    if (reopenedPriorIdsOf([finding], reopenedPrior).size > 0) {
      return false;
    }
    const text = taggedTextOf(finding.summary);
    return text !== null && !holdsGuardWord(text, guards) && citesUnchangedLine(finding.filePath, finding.line, facts);
  };
  const waiting = new Set(views.filter(canWait));
  if (waiting.size > MAX_FOLLOW_UPS) {
    waiting.clear();
  }
  const costly = views.filter(({ fields: { severity } }) => severity === 'blocker' || severity === 'major');
  return {
    blocking: costly.filter((view) => !waiting.has(view)).map((view) => view.original),
    followUps: [...waiting].map((view) => view.original),
    unresolvedPriorIds: prior.filter((ref) => !resolved.has(ref.findingId)).map((ref) => ref.findingId),
  };
}

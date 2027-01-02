/**
 * The re-review scope (owner decision 2026-12-15, redesigned after review).
 * Deterministic code, never the reviewer's tags, decides what a re-review
 * (a code-review at round >= 1 after a failed code-review) may exclude.
 *
 * The reviewer answers each previous-round finding with a per-ID verdict: a
 * `minor`/`nit` finding whose summary starts `[resolved] <findingId>`. Then:
 *
 * - every prior finding id WITHOUT an explicit resolved verdict is unresolved,
 *   and an `[unresolved] <findingId>` finding overrides a resolved verdict on it.
 *   A resolved verdict names the id exactly, followed by whitespace or the end, with
 *   at most one colon or full stop before that; an id next to the word "unresolved"
 *   anywhere in a summary stays open, whatever the punctuation, formatting or case,
 *   so doubt leaves it open;
 * - a returned blocking finding that so names a prior id as unresolved is that
 *   prior finding, so it blocks whatever file it cites;
 * - a returned blocking finding is in scope (blocking) when it is a blocker,
 *   has no file, names a file of any prior finding, or names a file the fix
 *   diff touched (the fix files come from git, not from the reviewer);
 * - only a `major` outside every prior file and every fix-diff file is a
 *   follow-up: kept with its severity, never failing the verdict.
 *
 * Pure: no I/O. Summaries are untrusted data; only the verdict words and ids are read.
 */

import { normalisedRepoPathOf } from './review-finding-scope.js';

const RESOLVED_TAG = /^\s{0,3}\[resolved\]\s+/i;

/**
 * The known prior ids a summary resolves: the tag, the id as listed, then whitespace or the end. Reviewers also
 * write "<id>: what changed" and "<id>."; that one mark is accepted only when no id fits without it, so a listed
 * id that itself ends in a mark is never taken for the shorter one.
 */
function resolvedIdsIn(summary: unknown, knownIds: Iterable<string>): readonly string[] {
  const match = typeof summary === 'string' ? RESOLVED_TAG.exec(summary) : null;
  if (match === null) {
    return [];
  }
  const rest = match.input.slice(match[0].length);
  const named = [...knownIds].filter((id) => id !== '' && rest.startsWith(id));
  const endingIn = (end: RegExp) => named.filter((id) => end.test(rest.slice(id.length, id.length + 2)));
  const exact = endingIn(/^(?:\s|$)/);
  return exact.length > 0 ? exact : endingIn(/^[:.](?:\s|$)/);
}

/** The words of a text, lower case and space-separated, everything but letters and digits dropped. */
function wordsOf(text: string): string {
  return ` ${text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '').join(' ')} `;
}

/**
 * The known prior ids that stand next to the word "unresolved" anywhere in a summary, whatever marks or case
 * surround them. An id without a letter or digit cannot be told apart, so any "unresolved" keeps it open.
 */
function reopenedIdsIn(summary: unknown, knownIds: Iterable<string>): readonly string[] {
  const words = typeof summary === 'string' ? wordsOf(summary) : '';
  if (!words.includes(' unresolved ')) {
    return [];
  }
  return [...knownIds].filter((id) => {
    const idWords = wordsOf(id).trim();
    return idWords === '' || words.includes(` unresolved ${idWords} `) || words.includes(` ${idWords} unresolved `);
  });
}

export interface ReReviewScopedFinding {
  readonly findingId?: string;
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  readonly summary: string;
  readonly filePath?: string | null;
}

export interface ReReviewPriorRef {
  readonly findingId: string;
  readonly filePath: string | null;
}

export interface ReReviewPartition<T extends ReReviewScopedFinding> {
  /** Blocking-severity findings that still fail the verdict. */
  readonly blocking: readonly T[];
  /** Majors outside every prior file and fix-diff file that repeat no prior id: follow-ups, never failing. */
  readonly followUps: readonly T[];
  /** Prior finding ids with no explicit resolved verdict. */
  readonly unresolvedPriorIds: readonly string[];
}

function normalizedPath(path: string): string {
  return path.startsWith('./') ? path.slice(2) : path;
}

/** The comparable path of a finding, or null when its spelling is unrecognised (always in scope). */
function findingPathOf(path: string, worktreePath: string | null): string | null {
  return normalisedRepoPathOf(path, worktreePath);
}

const UNRESOLVABLE = Symbol('unresolvable');

/** null for a path-less field, UNRESOLVABLE for a non-empty path that cannot be normalised, else the path. */
function pathKeyOf(raw: unknown, worktreePath: string | null): string | null | typeof UNRESOLVABLE {
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    return UNRESOLVABLE;
  }
  return normalisedRepoPathOf(raw, worktreePath) ?? UNRESOLVABLE;
}

/** The prior ids the reviewer explicitly marked resolved (minor/nit findings only) and nowhere marked unresolved. */
export function resolvedPriorIdsOf(
  findings: readonly ReReviewScopedFinding[],
  prior: readonly ReReviewPriorRef[],
  worktreePath: string | null = null,
): ReadonlySet<string> {
  const priorFile = new Map<string, string | null>(prior.map((ref) => [ref.findingId, ref.filePath]));
  const ids = new Set<string>();
  for (const finding of findings) {
    if (finding.severity !== 'minor' && finding.severity !== 'nit') {
      continue;
    }
    const named = resolvedIdsIn(finding.summary, priorFile.keys());
    // A tag that could name two known ids clears neither.
    if (named.length !== 1) {
      continue;
    }
    // A verdict clears a prior id only when it cites the same (normalised) file.
    // Path-less (raw null, undefined or empty) matches path-less only; an unresolvable
    // non-empty path on either side never clears; otherwise the normalised files must be equal.
    const id = named[0]!;
    const expected = pathKeyOf(priorFile.get(id), worktreePath);
    const cited = pathKeyOf(finding.filePath, worktreePath);
    if (expected === UNRESOLVABLE || cited === UNRESOLVABLE || expected !== cited) {
      continue;
    }
    ids.add(id);
  }
  // Contradictory verdicts on one id leave it open.
  for (const finding of findings) {
    for (const id of reopenedIdsIn(finding.summary, priorFile.keys())) {
      ids.delete(id);
    }
  }
  return ids;
}

/** The prior ids that some finding, of whatever severity, names as unresolved. */
export function reopenedPriorIdsOf(
  findings: readonly ReReviewScopedFinding[],
  prior: readonly ReReviewPriorRef[],
): ReadonlySet<string> {
  const priorIds = new Set(prior.map((ref) => ref.findingId));
  return new Set(findings.flatMap((finding) => reopenedIdsIn(finding.summary, priorIds)));
}

/** Partition a re-review receipt's findings. Pure; O(findings + files). */
export function partitionReReview<T extends ReReviewScopedFinding>(input: {
  readonly findings: readonly T[];
  readonly prior: readonly ReReviewPriorRef[];
  readonly fixFiles: readonly string[];
  /** Strips this prefix from an absolute finding path. */
  readonly worktreePath?: string | null;
  /**
   * The exact tracked file paths at the reviewed head. A finding is a follow-up
   * only when its path is one of them; null (unreadable) makes every finding block.
   */
  readonly trackedPaths: readonly string[] | null;
}): ReReviewPartition<T> {
  const worktreePath = input.worktreePath ?? null;
  const resolved = resolvedPriorIdsOf(input.findings, input.prior, worktreePath);
  const unresolvedPriorIds = input.prior.filter((ref) => !resolved.has(ref.findingId)).map((ref) => ref.findingId);
  const protectedFiles = new Set<string>();
  for (const path of input.fixFiles) {
    protectedFiles.add(normalizedPath(path));
    // The same normalisation a finding's path gets, so a spelling that differs only there still matches.
    const comparable = findingPathOf(path, worktreePath);
    if (comparable !== null) {
      protectedFiles.add(comparable);
    }
  }
  for (const ref of input.prior) {
    const refPath = ref.filePath === null ? null : findingPathOf(ref.filePath, worktreePath);
    if (refPath !== null) {
      protectedFiles.add(refPath);
    }
  }
  const tracked = input.trackedPaths === null ? null : new Set(input.trackedPaths);
  const priorIds = new Set(input.prior.map((ref) => ref.findingId));
  const blocking: T[] = [];
  const followUps: T[] = [];
  for (const finding of input.findings) {
    if (finding.severity !== 'blocker' && finding.severity !== 'major') {
      continue;
    }
    const file = typeof finding.filePath === 'string' ? findingPathOf(finding.filePath, worktreePath) : null;
    const repeatsPrior = reopenedIdsIn(finding.summary, priorIds).length > 0;
    // An unrecognised spelling yields null: in scope, so it blocks.
    if (finding.severity === 'major' && !repeatsPrior && file !== null && tracked !== null && tracked.has(file) && !protectedFiles.has(file)) {
      followUps.push(finding);
    } else {
      blocking.push(finding);
    }
  }
  return { blocking, followUps, unresolvedPriorIds };
}

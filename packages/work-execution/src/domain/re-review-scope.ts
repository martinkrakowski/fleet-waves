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
 *   A resolved verdict names the id exactly, followed by whitespace or the end; an
 *   unresolved one counts in any spelling that holds the id, so doubt leaves it open;
 * - a returned blocking finding that starts `[unresolved] <prior id>` is that
 *   prior finding, so it blocks whatever file it cites;
 * - a returned blocking finding is in scope (blocking) when it is a blocker,
 *   has no file, names a file of any prior finding, or names a file the fix
 *   diff touched (the fix files come from git, not from the reviewer);
 * - only a `major` outside every prior file and every fix-diff file is a
 *   follow-up: kept with its severity, never failing the verdict.
 *
 * Pure: no I/O. Summaries are untrusted data; only the verdict prefix is read.
 */

import { normalisedRepoPathOf } from './review-finding-scope.js';

const VERDICT_TAG = /^(\s*)\[(resolved|unresolved)\](\s*)/i;
/** A character that continues an id, so the text around it names another one. */
const ID_CHARACTER = /[A-Za-z0-9_-]/;

/** The known prior ids one summary's leading verdict tag speaks of. */
interface VerdictTag {
  readonly resolved: boolean;
  /** Ids the tag names exactly: the known id itself, then whitespace or the end. */
  readonly exact: readonly string[];
  /** Ids its first word contains in any other spelling (`<id>:`, a quoted id): never enough to clear one. */
  readonly loose: readonly string[];
}

/** Whether `word` holds `id` as a whole, not as a part of a longer id. */
function containsWholeId(word: string, id: string): boolean {
  for (let at = word.indexOf(id); at !== -1; at = word.indexOf(id, at + 1)) {
    if (!ID_CHARACTER.test(word.charAt(at - 1)) && !ID_CHARACTER.test(word.charAt(at + id.length))) {
      return true;
    }
  }
  return false;
}

/**
 * Read a summary's verdict tag against the known prior ids, the same way for both tags. The ids are matched as
 * listed, never edited: an id may itself end in punctuation. Null when the summary starts with no tag.
 */
function verdictTagOf(finding: ReReviewScopedFinding, knownIds: Iterable<string>): VerdictTag | null {
  const match = typeof finding.summary === 'string' ? VERDICT_TAG.exec(finding.summary) : null;
  if (match === null) {
    return null;
  }
  const rest = finding.summary!.slice(match[0].length);
  const isTagExact = match[1]!.length <= 3 && match[3]!.length > 0;
  const word = /^\S*/.exec(rest)![0];
  const exact: string[] = [];
  const loose: string[] = [];
  for (const id of knownIds) {
    if (id === '') {
      continue;
    }
    if (isTagExact && rest.startsWith(id) && /^(?:\s|$)/.test(rest.slice(id.length, id.length + 1))) {
      exact.push(id);
    } else if (containsWholeId(word, id)) {
      loose.push(id);
    }
  }
  return { resolved: match[2]!.toLowerCase() === 'resolved', exact, loose };
}

/** The known prior ids an `[unresolved]` summary reports as still open, in any spelling. */
function reopenedIdsOf(finding: ReReviewScopedFinding, knownIds: Iterable<string>): readonly string[] {
  const tag = verdictTagOf(finding, knownIds);
  return tag === null || tag.resolved ? [] : [...tag.exact, ...tag.loose];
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
    const tag = verdictTagOf(finding, priorFile.keys());
    // A tag that could name two known ids clears neither.
    if (tag === null || !tag.resolved || tag.exact.length !== 1) {
      continue;
    }
    // A verdict clears a prior id only when it cites the same (normalised) file.
    // Path-less (raw null, undefined or empty) matches path-less only; an unresolvable
    // non-empty path on either side never clears; otherwise the normalised files must be equal.
    const id = tag.exact[0]!;
    const expected = pathKeyOf(priorFile.get(id), worktreePath);
    const cited = pathKeyOf(finding.filePath, worktreePath);
    if (expected === UNRESOLVABLE || cited === UNRESOLVABLE || expected !== cited) {
      continue;
    }
    ids.add(id);
  }
  // Contradictory verdicts on one id leave it open.
  for (const finding of findings) {
    for (const id of reopenedIdsOf(finding, priorFile.keys())) {
      ids.delete(id);
    }
  }
  return ids;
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
    const repeatsPrior = reopenedIdsOf(finding, priorIds).length > 0;
    // An unrecognised spelling yields null: in scope, so it blocks.
    if (finding.severity === 'major' && !repeatsPrior && file !== null && tracked !== null && tracked.has(file) && !protectedFiles.has(file)) {
      followUps.push(finding);
    } else {
      blocking.push(finding);
    }
  }
  return { blocking, followUps, unresolvedPriorIds };
}

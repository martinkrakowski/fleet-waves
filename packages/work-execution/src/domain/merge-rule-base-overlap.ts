export interface MergeRuleChangedFile {
  readonly path: string;
  readonly status: string;
  readonly previousPath: string | null;
}

export interface BaseOverlapInput {
  readonly headContainsBaseTip: boolean;
  /** What the pull request changed since it left its base; null when it could not be read. */
  readonly own: readonly MergeRuleChangedFile[] | null;
  /** What the base changed since then; null when it could not be read. */
  readonly base: readonly MergeRuleChangedFile[] | null;
  /** The `index.ts` files whose first line on the base tip begins with the marker of the generator. */
  readonly generatedPaths: ReadonlySet<string>;
}

export type BaseOverlapUndecidedReason = 'files-unreadable' | 'files-may-be-cut' | 'renamed-file' | 'no-own-files';

export type BaseOverlapResult =
  | { readonly outcome: 'pass' }
  | { readonly outcome: 'refuse'; readonly reason: 'changed-on-base'; readonly paths: readonly string[] }
  | { readonly outcome: 'undecided'; readonly reason: BaseOverlapUndecidedReason };

/** A comparison of the forge lists at most this many files, so a list of this length may be cut. */
export const BASE_OVERLAP_MAX_FILES = 300;

/** Why a list cannot be used at all, or null. */
function listProblem(files: readonly MergeRuleChangedFile[] | null): BaseOverlapUndecidedReason | null {
  if (files === null) {
    return 'files-unreadable';
  }
  return files.length >= BASE_OVERLAP_MAX_FILES ? 'files-may-be-cut' : null;
}

const isRenamed = (file: MergeRuleChangedFile): boolean => file.status === 'renamed' || file.previousPath !== null;

/** The order of a sort without a compare function: by code units, the same on every host. */
function byCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * The paths both sides changed, sorted, each once. A generated export list that both sides only modified is left out on
 * purpose: a clean merge of two such lists keeps the lines of both sides, so it is no untested combination of code.
 * Any other shared file counts, a lock file too.
 */
function sharedPaths(
  own: readonly MergeRuleChangedFile[], base: readonly MergeRuleChangedFile[], generatedPaths: ReadonlySet<string>,
): readonly string[] {
  const onBase = new Map(base.map((file) => [file.path, file.status]));
  const shared = own.filter(({ path, status }) =>
    onBase.has(path) && !(generatedPaths.has(path) && status === 'modified' && onBase.get(path) === 'modified'));
  return [...new Set(shared.map(({ path }) => path))].sort(byCodeUnits);
}

const undecided = (reason: BaseOverlapUndecidedReason): BaseOverlapResult => ({ outcome: 'undecided', reason });

export function evaluateBaseOverlap(input: BaseOverlapInput): BaseOverlapResult {
  const own = input.own ?? [];
  const base = input.base ?? [];
  const ownProblem = listProblem(input.own);
  if (ownProblem !== null) {
    return undecided(ownProblem);
  }
  // Nothing on the base is left to combine the head with, so renames do not matter either.
  if (input.headContainsBaseTip) {
    return { outcome: 'pass' };
  }
  if (own.length === 0) {
    return undecided('no-own-files');
  }
  const baseProblem = listProblem(input.base);
  if (baseProblem !== null) {
    return undecided(baseProblem);
  }
  if (own.some(isRenamed) || base.some(isRenamed)) {
    return undecided('renamed-file');
  }
  const paths = sharedPaths(own, base, input.generatedPaths);
  return paths.length === 0 ? { outcome: 'pass' } : { outcome: 'refuse', reason: 'changed-on-base', paths };
}

/**
 * KF-33a: the pure scope rule for a fix round's review findings. A finding is
 * in scope when it names no file (a general finding) or its file is one of the
 * paths the lane changed between the run's base and the prior attempt's head,
 * or a path the work order owns, changed or not.
 * Fail closed: an unreadable changed-path or owned-path set (null) keeps every
 * finding in scope. Pure: no reads, no throws.
 */

import { ownedRootOf } from './lane-run-packages.js';
import { isOwnedPath } from './park-class.js';

/** A finding as the scope rule sees it: it may name no file at all. */
interface ScopedFinding {
  readonly filePath: string | null;
}

/**
 * Normalise a finding path for comparison against a `git diff --name-only`
 * entry: trim; strip ONE pair of surrounding backticks or single/double
 * quotes; when `worktreePath` is non-null, strip the worktree prefix from an
 * absolute path under it; strip one leading `./`; strip one trailing `/`.
 */
function normaliseFindingPath(filePath: string, worktreePath: string | null): string {
  let path = filePath.trim();
  const quoted = /^(?:`([^`]*)`|'([^']*)'|"([^"]*)")$/.exec(path);
  if (quoted !== null) {
    path = quoted[1] ?? quoted[2] ?? quoted[3]!;
  }
  if (worktreePath !== null && path.startsWith(worktreePath + '/')) {
    path = path.slice(worktreePath.length + 1);
  }
  if (path.startsWith('./')) {
    path = path.slice(2);
  }
  if (path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return path;
}

/**
 * Unknown spellings fail closed. Beyond empty, absolute and `..`-segment
 * paths (KF-33a), a normalised path that carries a `:` (a range suffix such
 * as `src/a.ts:4-9`), a `//` or an interior `./` segment, or that ends in
 * `,`, `.` or `;` (trailing punctuation copied out of prose) is
 * unrecognised too: it is never git's spelling of a changed path, so it
 * stays in scope rather than silently dropping a real finding (KF-33b).
 */
function isUnrecognisedPath(path: string): boolean {
  return (
    path === '' ||
    path.startsWith('/') ||
    path.split('/').includes('..') ||
    path.includes(':') ||
    path.includes('//') ||
    path.includes('./') ||
    /[,.;]$/.test(path)
  );
}

/**
 * The repository-relative spelling of a finding path, or null when it is an
 * unrecognised spelling (empty, absolute outside the worktree, `..`, `:line`,
 * `#L` ranges, `//`, trailing punctuation). Shared by every scope rule so a
 * spelling that fails closed in one fails closed in all. Pure; never throws.
 */
export function normalisedRepoPathOf(filePath: string, worktreePath: string | null = null): string | null {
  const normalised = normaliseFindingPath(filePath, worktreePath);
  return isUnrecognisedPath(normalised) || normalised.includes('#') ? null : normalised;
}

/**
 * The literal files and directories the owned paths name, or null when that is not known: no list, an empty
 * one, or an entry that is not a plain path with at most a trailing `/*` or `/**` (another wildcard, a dot segment).
 * When `worktreePath` is non-null, an absolute entry inside it loses its worktree prefix first: an owned entry
 * `/wt/src/x.ts` with `worktreePath = '/wt'` names the repository-relative `src/x.ts`. An absolute entry outside
 * `worktreePath` (or any absolute entry when `worktreePath` is null) names nothing: `ownedRootOf` rejects it, which
 * fails closed.
 */
function ownedRootsOf(ownedPaths: readonly string[] | null, worktreePath: string | null = null): readonly string[] | null {
  if (ownedPaths === null || ownedPaths.length === 0) {
    return null;
  }
  // Never strip when `worktreePath` is empty or `/`.
  const prefix = worktreePath === null ? null : worktreePath.replace(/\/+$/u, '') || '/';
  const roots: string[] = [];
  for (const ownedPath of ownedPaths) {
    let entry = ownedPath.trim();
    if (prefix !== null && prefix !== '' && prefix !== '/' && entry.startsWith(`${prefix}/`)) {
      entry = entry.slice(prefix.length + 1);
    }
    const root = ownedRootOf(entry);
    if (
      root === null ||
      root.includes('*') ||
      /[^/*]\*+$/u.test(entry) ||
      root.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
      return null;
    }
    roots.push(root);
  }
  return roots;
}

/**
 * Partition findings into in-scope and out-of-scope against the changed-path
 * set, preserving order in both lists. `changedPaths === null` (the set could
 * not be read) puts every finding in scope, and so does an unknown
 * `ownedPaths` (null, empty, or an entry that names no literal root). An
 * absolute owned entry inside `worktreePath` is normalised to its
 * repository-relative spelling first; an absolute owned entry outside
 * `worktreePath` (or any absolute entry when it is null) names nothing. A finding
 * on an owned path is in scope whether or not the lane changed it. Each finding path is normalised
 * against the prior attempt's `worktreePath` (when given) before comparing;
 * only an exact match with a changed path counts — a path that is merely a prefix of a changed
 * path is out of scope. A path that stays unrecognised after normalising
 * (empty, absolute, with a `..` segment, carrying a `:` or `//`, an interior
 * `./` segment, or ending in `,`, `.` or `;`) stays in scope: unknown
 * spellings fail closed. Case variants are not matched — they would be dropped only if
 * they are clean relative paths that differ from git's spelling; the reviewer
 * prompt asks for repository paths.
 */
export function partitionFindingsByScope<T extends ScopedFinding>(
  findings: readonly T[],
  changedPaths: readonly string[] | null,
  ownedPaths: readonly string[] | null,
  worktreePath: string | null = null,
  trackedPaths?: readonly string[] | null,
): { readonly inScope: readonly T[]; readonly outOfScope: readonly T[] } {
  const ownedRoots = ownedRootsOf(ownedPaths, worktreePath);
  if (changedPaths === null || ownedRoots === null) {
    return { inScope: [...findings], outOfScope: [] };
  }
  if (trackedPaths === null) {
    return { inScope: [...findings], outOfScope: [] };
  }
  const changed = new Set(changedPaths);
  const tracked = trackedPaths === undefined ? null : new Set(trackedPaths);
  const inScope: T[] = [];
  const outOfScope: T[] = [];
  for (const finding of findings) {
    if (finding.filePath === null) {
      inScope.push(finding);
      continue;
    }
    const normalised = normaliseFindingPath(finding.filePath, worktreePath);
    // Structural: out of scope only when the path is an exact tracked file (when the set is given).
    if (
      changed.has(normalised) ||
      isOwnedPath(normalised, ownedRoots) ||
      isUnrecognisedPath(normalised) ||
      normalised.includes('#') ||
      (tracked !== null && !tracked.has(normalised))
    ) {
      inScope.push(finding);
    } else {
      outOfScope.push(finding);
    }
  }
  return { inScope, outOfScope };
}

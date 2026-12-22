/**
 * The packages a lane run owns (K7-D5, owner decision of 2026-10-27): a
 * package is the repository plus the `packages/<x>` / `apps/<x>` prefixes of
 * a work order's `ownedPaths`. Pure: never throws, reads no clock and no
 * store; used by conductor admission to refuse while another active run
 * shares a package of the same repository.
 */

import { sameRepository } from '@fleet/shared';

/** The first path segment, trimmed; blank and `..` segments are skipped. */
function firstSegmentOf(ownedPath: string): string | null {
  if (typeof ownedPath !== 'string') {
    return null;
  }
  const segments = ownedPath.split('/');
  const first = segments[0]?.trim() ?? '';
  if (first === '' || first === '..') {
    return null;
  }
  return first;
}

/**
 * The packages a work order owns (K7-D5): `packages/<x>` or `apps/<x>` when
 * a path starts so, else its first segment; deduplicated, sorted with a
 * compare function. A blank or `..` segment is skipped; never throws.
 */
export function laneRunPackageKeys(ownedPaths: readonly string[]): readonly string[] {
  const keys = new Set<string>();
  for (const ownedPath of ownedPaths) {
    const first = firstSegmentOf(ownedPath);
    if (first === null) {
      continue;
    }
    if (first === 'packages' || first === 'apps') {
      const second = ownedPath.split('/')[1]?.trim() ?? '';
      if (second !== '' && second !== '..') {
        keys.add(first + '/' + second);
      } else if (ownedPath.trim().replace(/\/+$/u, '') === first) {
        // Exactly `packages` / `apps` (a trailing slash allowed) owns the whole tree: its key overlaps every
        // `packages/<x>` / `apps/<x>` key. Any other blank or `..` second segment is still skipped.
        keys.add(first);
      }
      continue;
    }
    keys.add(first);
  }
  return [...keys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Whether two package keys overlap: equal, or a bare tree key over its own children. */
function packageKeysOverlap(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (a === 'packages' || a === 'apps') {
    return b.startsWith(a + '/');
  }
  if (b === 'packages' || b === 'apps') {
    return a.startsWith(b + '/');
  }
  return false;
}

/** Same repository and at least one shared package key. */
export function laneRunPackagesOverlap(
  a: { readonly repository: string; readonly ownedPaths: readonly string[] },
  b: { readonly repository: string; readonly ownedPaths: readonly string[] },
): boolean {
  if (!sameRepository(a.repository, b.repository)) {
    return false;
  }
  const bKeys = laneRunPackageKeys(b.ownedPaths);
  return laneRunPackageKeys(a.ownedPaths).some((key) => bKeys.some((other) => packageKeysOverlap(key, other)));
}

/** The literal tree root an owned path names: a trailing glob segment (`/**`, `/*`, `*`)
 *  and any trailing `/` are stripped; blank and `..` entries and a stripped-empty
 *  result yield null. Pure; never throws. */
export function ownedRootOf(ownedPath: string): string | null {
  if (typeof ownedPath !== 'string') {
    return null;
  }
  const trimmed = ownedPath.trim();
  if (trimmed === '' || trimmed === '..') {
    return null;
  }
  let root = trimmed.replace(/\/+$/u, '');
  root = root.replace(/\/\*\*$|\/\*$|\*$/u, '');
  if (root === '') {
    return null;
  }
  return root;
}

/** The non-null owned roots of a work order, in order. */
function usableOwnedRoots(ownedPaths: readonly string[]): string[] {
  const roots: string[] = [];
  for (const ownedPath of ownedPaths) {
    const root = ownedRootOf(ownedPath);
    if (root !== null) {
      roots.push(root);
    }
  }
  return roots;
}

/** Whether two owned roots overlap: equal, or one a `/`-boundary directory prefix of the other. */
function ownedRootsOverlap(left: string, right: string): boolean {
  return left === right || right.startsWith(left + '/') || left.startsWith(right + '/');
}

/**
 * Shared append-style files (CG2): files a lane only ever appends to, so two
 * lanes listing the exact same path do not conflict. Pure: never throws, exact
 * match only; no directory is ever shared, and no glob is ever shared.
 */
export const SHARED_APPEND_PATHS: readonly string[] = ['.architecture/manifest.yaml', 'yarn.lock'];

/**
 * Whether an owned path is a shared append-style file: a non-empty, glob-free,
 * dot-segment-free path that names one of `SHARED_APPEND_PATHS` exactly, or a
 * sync-generated barrel from the explicit list (never a hand-written `index.ts`). A directory such as `packages/a/src`
 * is never shared, and a trailing glob (`yarn.lock*`) is never shared. Pure;
 * never throws; exact match only.
 */
export function isSharedAppendPath(ownedPath: string): boolean {
  if (typeof ownedPath !== 'string') {
    return false;
  }
  const trimmed = ownedPath.trim();
  if (trimmed === '' || trimmed.includes('*')) {
    return false;
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  return SHARED_APPEND_PATHS.includes(trimmed) || isSyncGeneratedBarrelPath(trimmed);
}

/**
 * The explicit list of `yarn sync` generated barrels: exactly the files that carry the
 * `// @generated by @hexagen/sync` header today, per package. It is a list, not a pattern:
 * a hand-written `index.ts` (for example a package root `src/index.ts` that sync does not
 * write, or a nested one) is never on it. A new generated barrel is added here when hexagen
 * starts writing it; until then it keeps today's exclusive behaviour.
 */
const SYNC_GENERATED_BARRELS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  [
    'packages/billing',
    ['src/domain/index.ts', 'src/index.ts'],
  ],
  [
    'packages/brief-knowledge',
    ['src/application/index.ts', 'src/application/ports/in/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/application/services/index.ts', 'src/application/use-cases/index.ts', 'src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts', 'src/infrastructure/adapters/index.ts', 'src/infrastructure/index.ts'],
  ],
  [
    'packages/cloud-runtime',
    ['src/application/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/domain/index.ts', 'src/index.ts'],
  ],
  [
    'packages/evidence-and-acceptance',
    ['src/application/index.ts', 'src/application/ports/in/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/application/use-cases/index.ts', 'src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts', 'src/infrastructure/adapters/index.ts', 'src/infrastructure/index.ts'],
  ],
  [
    'packages/merge-coordination',
    ['src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts'],
  ],
  [
    'packages/operator-coordination',
    ['src/application/index.ts', 'src/application/ports/in/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/application/use-cases/index.ts', 'src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts', 'src/infrastructure/adapters/index.ts', 'src/infrastructure/index.ts'],
  ],
  [
    'packages/tenancy',
    ['src/application/index.ts', 'src/application/ports/in/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/application/use-cases/index.ts', 'src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts', 'src/infrastructure/adapters/index.ts', 'src/infrastructure/index.ts'],
  ],
  [
    'packages/work-execution',
    ['src/application/index.ts', 'src/application/ports/in/index.ts', 'src/application/ports/index.ts', 'src/application/ports/out/index.ts', 'src/application/use-cases/index.ts', 'src/domain/entities/index.ts', 'src/domain/index.ts', 'src/domain/value-objects/index.ts', 'src/index.ts', 'src/infrastructure/adapters/index.ts', 'src/infrastructure/adapters/journal-segments/index.ts', 'src/infrastructure/index.ts'],
  ],
]);

/**
 * Whether an owned path names a sync-generated barrel exactly (the explicit list only,
 * no glob, no dot or empty segment). Admission cannot read files, so the generated header
 * is verified later, on both sides of a replay conflict, before any barrel is regenerated. Such a path is non-exclusive for admission: it is
 * regenerated from the folder by `yarn sync`, so two runs that overlap only on barrels
 * do not contend. Pure; never throws.
 */
export function isSyncGeneratedBarrelPath(ownedPath: string): boolean {
  if (typeof ownedPath !== 'string') {
    return false;
  }
  const trimmed = ownedPath.trim();
  if (trimmed === '' || trimmed.includes('*') || trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  const match = /^(packages\/[^/]+)\/(src\/.+)$/u.exec(trimmed);
  return match !== null && (SYNC_GENERATED_BARRELS.get(match[1] as string)?.includes(match[2] as string) ?? false);
}

/** Whether an owned path has a `.` or `..` segment, so its literal text does not say which tree it names. */
function hasDotSegment(ownedPath: string): boolean {
  return typeof ownedPath === 'string' && ownedPath.trim().split('/').some((segment) => segment === '.' || segment === '..');
}

/**
 * The file-level admission overlap (KS5, D30): same repository, and at least one
 * pair of owned roots equal or one a `/`-boundary directory prefix of the other.
 * When either brief names no usable root (empty or all-skipped ownedPaths),
 * fall back to the package-level rule only when both sides still name at least
 * one package key; a side with no package key fails closed (overlaps) for the
 * same repository. An owned path with a `.` or `..` segment on either side also
 * fails closed, whatever its other paths say. Pure; never throws.
 */
export function laneRunOwnedPathsOverlap(
  a: { readonly repository: string; readonly ownedPaths: readonly string[] },
  b: { readonly repository: string; readonly ownedPaths: readonly string[] },
): boolean {
  if (!sameRepository(a.repository, b.repository)) {
    return false;
  }
  if (a.ownedPaths.some(hasDotSegment) || b.ownedPaths.some(hasDotSegment)) {
    return true;
  }
  // Sync-generated barrels are non-exclusive: only the remaining paths can contend. A side that
  // names nothing but barrels holds nothing exclusive, so it overlaps nobody.
  const aReal = a.ownedPaths.filter((path) => !isSyncGeneratedBarrelPath(path));
  const bReal = b.ownedPaths.filter((path) => !isSyncGeneratedBarrelPath(path));
  if (aReal.length !== a.ownedPaths.length || bReal.length !== b.ownedPaths.length) {
    if ((aReal.length === 0 && a.ownedPaths.length > 0) || (bReal.length === 0 && b.ownedPaths.length > 0)) {
      return false;
    }
    return laneRunOwnedPathsOverlap({ repository: a.repository, ownedPaths: aReal }, { repository: b.repository, ownedPaths: bReal });
  }
  const aRoots = usableOwnedRoots(a.ownedPaths);
  const bRoots = usableOwnedRoots(b.ownedPaths);
  // The shared sets hold the trimmed paths themselves, not their normalized
  // roots: a glob such as `yarn.lock*` reduces to the root `yarn.lock` but is
  // never shared, so a root that a non-shared path also produces must not be
  // exempt on that path's behalf.
  const aShared = new Set(a.ownedPaths.filter((path) => isSharedAppendPath(path)).map((path) => path.trim()));
  const bShared = new Set(b.ownedPaths.filter((path) => isSharedAppendPath(path)).map((path) => path.trim()));
  const aNonSharedRoots = usableOwnedRoots(a.ownedPaths.filter((path) => !isSharedAppendPath(path)));
  const bNonSharedRoots = usableOwnedRoots(b.ownedPaths.filter((path) => !isSharedAppendPath(path)));
  if (aRoots.length > 0 && bRoots.length > 0) {
    return aRoots.some(
      (left) =>
        bRoots.some(
          (right) =>
            !(left === right && aShared.has(left) && bShared.has(right) && !aNonSharedRoots.includes(left) && !bNonSharedRoots.includes(right)) &&
            ownedRootsOverlap(left, right),
        ),
    );
  }
  const aKeys = laneRunPackageKeys(a.ownedPaths);
  const bKeys = laneRunPackageKeys(b.ownedPaths);
  if (aKeys.length > 0 && bKeys.length > 0) {
    return laneRunPackagesOverlap(a, b);
  }
  return true;
}

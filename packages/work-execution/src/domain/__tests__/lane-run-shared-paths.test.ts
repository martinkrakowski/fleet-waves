import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  SHARED_APPEND_PATHS,
  isSharedAppendPath,
  isSyncGeneratedBarrelPath,
  laneRunOwnedPathsOverlap,
} from '../lane-run-packages.js';

describe('isSharedAppendPath (CG2)', () => {
  it('is true for the shared append files and a barrel', () => {
    expect(isSharedAppendPath('.architecture/manifest.yaml')).toBe(true);
    expect(isSharedAppendPath('yarn.lock')).toBe(true);
    expect(isSharedAppendPath('packages/work-execution/src/index.ts')).toBe(true);
    expect(isSharedAppendPath('index.ts')).toBe(false);
    expect(isSharedAppendPath('packages/a/src/feature/index.ts')).toBe(false);
    expect(isSharedAppendPath('packages/shared/src/index.ts')).toBe(false);
  });

  it('is false for directories, globs, dot segments and non-matching names', () => {
    expect(isSharedAppendPath('packages/a/src')).toBe(false);
    expect(isSharedAppendPath('yarn.lock*')).toBe(false);
    expect(isSharedAppendPath('./yarn.lock')).toBe(false);
    expect(isSharedAppendPath('../yarn.lock')).toBe(false);
    expect(isSharedAppendPath('/yarn.lock')).toBe(false);
    expect(isSharedAppendPath('packages/a/src/index.tsx')).toBe(false);
    expect(isSharedAppendPath('')).toBe(false);
  });
});

describe('SHARED_APPEND_PATHS (CG2)', () => {
  it('lists exactly the shared append files', () => {
    expect(SHARED_APPEND_PATHS).toEqual(['.architecture/manifest.yaml', 'yarn.lock']);
  });
});

describe('laneRunOwnedPathsOverlap shared append exemption (CG2)', () => {
  const repo = (ownedPaths: readonly string[]) => ({ repository: 'repo-example-1', ownedPaths });

  it('two lanes sharing only the manifest plus disjoint packages do not overlap', () => {
    expect(
      laneRunOwnedPathsOverlap(
        repo(['.architecture/manifest.yaml', 'packages/a/src']),
        repo(['.architecture/manifest.yaml', 'packages/b/src']),
      ),
    ).toBe(false);
  });

  it('two lanes sharing only yarn.lock plus disjoint packages do not overlap', () => {
    expect(
      laneRunOwnedPathsOverlap(repo(['yarn.lock', 'packages/a/src']), repo(['yarn.lock', 'packages/b/src'])),
    ).toBe(false);
  });

  it('two lanes sharing only the same barrel do not overlap', () => {
    expect(
      laneRunOwnedPathsOverlap(
        repo(['packages/work-execution/src/index.ts']),
        repo(['packages/work-execution/src/index.ts']),
      ),
    ).toBe(false);
  });

  it('a directory still overlaps a nested hand-written index', () => {
    expect(laneRunOwnedPathsOverlap(repo(['packages/a/src']), repo(['packages/a/src/feature/index.ts']))).toBe(true);
  });

  it('a directory still overlaps a file inside it (the manifest)', () => {
    expect(laneRunOwnedPathsOverlap(repo(['.architecture']), repo(['.architecture/manifest.yaml']))).toBe(true);
  });

  it('a glob is not shared', () => {
    expect(laneRunOwnedPathsOverlap(repo(['yarn.lock*']), repo(['yarn.lock']))).toBe(true);
  });

  it('a shared file listed next to a glob of itself still overlaps (the glob is not exempt)', () => {
    expect(laneRunOwnedPathsOverlap(repo(['yarn.lock', 'yarn.lock*']), repo(['yarn.lock']))).toBe(true);
  });

  it('equal non-shared directories still overlap', () => {
    expect(laneRunOwnedPathsOverlap(repo(['packages/a/src']), repo(['packages/a/src']))).toBe(true);
  });

  it('a dot segment fails closed even for a shared file', () => {
    expect(laneRunOwnedPathsOverlap(repo(['./yarn.lock']), repo(['yarn.lock']))).toBe(true);
  });

  it('different repositories never overlap', () => {
    expect(
      laneRunOwnedPathsOverlap(
        { repository: 'repo-a', ownedPaths: ['.architecture/manifest.yaml'] },
        { repository: 'repo-b', ownedPaths: ['.architecture/manifest.yaml'] },
      ),
    ).toBe(false);
  });
});

describe('sync-generated barrels are non-exclusive (CRI C9)', () => {
  const repo = (ownedPaths: readonly string[]) => ({ repository: 'repo-example-1', ownedPaths });
  const domainBarrel = 'packages/work-execution/src/domain/index.ts';
  const adaptersBarrel = 'packages/work-execution/src/infrastructure/adapters/index.ts';

  it('identifies the declared barrel locations only', () => {
    expect(isSyncGeneratedBarrelPath(domainBarrel)).toBe(true);
    expect(isSyncGeneratedBarrelPath(adaptersBarrel)).toBe(true);
    expect(isSyncGeneratedBarrelPath('packages/work-execution/src/application/ports/in/index.ts')).toBe(true);
    expect(isSyncGeneratedBarrelPath('packages/work-execution/src/application/use-cases/advance-lane-run/index.ts')).toBe(false);
    expect(isSyncGeneratedBarrelPath('packages/a/src/domain/foo.ts')).toBe(false);
    expect(isSyncGeneratedBarrelPath('packages/a/eslint.config.js')).toBe(false);
    expect(isSyncGeneratedBarrelPath('packages/a/src/domain/ChangeSet.adapter.ts')).toBe(false);
    expect(isSyncGeneratedBarrelPath('packages/work-execution/src/domain/index.ts*')).toBe(false);
    expect(isSyncGeneratedBarrelPath('packages/work-execution/src/domain/../domain/index.ts')).toBe(false);
  });

  it('recognizes the value-objects barrel of work-execution and of every bounded context on disk', () => {
    const valueObjectsBarrel = 'packages/work-execution/src/domain/value-objects/index.ts';
    expect(isSyncGeneratedBarrelPath(valueObjectsBarrel)).toBe(true);
    expect(laneRunOwnedPathsOverlap(repo([valueObjectsBarrel]), repo([valueObjectsBarrel]))).toBe(false);
    expect(
      laneRunOwnedPathsOverlap(repo(['packages/work-execution/src/domain/value-objects']), repo([valueObjectsBarrel])),
    ).toBe(false);

    const packagesDir = fileURLToPath(new URL('../../../../', import.meta.url));
    const onDisk = readdirSync(packagesDir)
      .filter((name) => existsSync(join(packagesDir, name, 'src/domain/value-objects/index.ts')))
      .map((name) => `packages/${name}/src/domain/value-objects/index.ts`);
    expect(onDisk).toContain(valueObjectsBarrel);
    for (const barrel of onDisk) {
      expect(isSyncGeneratedBarrelPath(barrel), barrel).toBe(true);
      expect(laneRunOwnedPathsOverlap(repo([barrel]), repo([barrel])), barrel).toBe(false);
    }
  });

  it('two units overlapping only on a barrel are both admitted', () => {
    expect(
      laneRunOwnedPathsOverlap(
        repo([domainBarrel, 'packages/work-execution/src/domain/a.ts', adaptersBarrel]),
        repo([domainBarrel, 'packages/work-execution/src/domain/b.ts', adaptersBarrel]),
      ),
    ).toBe(false);
  });

  it('a unit owning the barrel as a directory root and another listing only the barrel do not contend', () => {
    expect(laneRunOwnedPathsOverlap(repo(['packages/work-execution/src/domain']), repo([domainBarrel]))).toBe(false);
  });

  it('overlap on a barrel plus a real file is refused', () => {
    expect(
      laneRunOwnedPathsOverlap(
        repo([domainBarrel, 'packages/work-execution/src/domain/a.ts']),
        repo([domainBarrel, 'packages/work-execution/src/domain/a.ts']),
      ),
    ).toBe(true);
  });

  it('a non-barrel generated file is not exempted', () => {
    expect(laneRunOwnedPathsOverlap(repo(['packages/a/eslint.config.js']), repo(['packages/a/eslint.config.js']))).toBe(true);
    expect(
      laneRunOwnedPathsOverlap(
        repo(['packages/a/src/infrastructure/adapters/X.adapter.ts']),
        repo(['packages/a/src/infrastructure/adapters/X.adapter.ts']),
      ),
    ).toBe(true);
  });

  it('hand-written index.ts files are exclusive, nested or at a package root', () => {
    expect(isSyncGeneratedBarrelPath('packages/shared/src/index.ts')).toBe(false);
    expect(isSyncGeneratedBarrelPath('apps/cli/src/index.ts')).toBe(false);
    expect(laneRunOwnedPathsOverlap(repo(['packages/a/src/feature/index.ts']), repo(['packages/a/src/feature/index.ts']))).toBe(true);
    expect(laneRunOwnedPathsOverlap(repo(['packages/shared/src/index.ts']), repo(['packages/shared/src/index.ts']))).toBe(true);
  });

  it('a dot segment still fails closed beside a barrel', () => {
    expect(laneRunOwnedPathsOverlap(repo([domainBarrel, './x.ts']), repo([domainBarrel]))).toBe(true);
  });
});

describe('laneRunOwnedPathsOverlap directory boundary', () => {
  const repo = (ownedPaths: readonly string[]) => ({ repository: 'repo-example-1', ownedPaths });

  it('a path that only shares a name start is no overlap', () => {
    expect(laneRunOwnedPathsOverlap(repo(['a/b']), repo(['a/bc']))).toBe(false);
    expect(laneRunOwnedPathsOverlap(repo(['a/bc']), repo(['a/b']))).toBe(false);
  });
});

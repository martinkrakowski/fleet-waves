/**
 * Unit tests for the KF-33a scope rule: which review findings drive a fix
 * round. Pure partitioning only — no store, no reads, no throws.
 */

import { describe, expect, it } from 'vitest';

import { partitionFindingsByScope } from '../review-finding-scope.js';

interface Finding {
  readonly findingId: string;
  readonly filePath: string | null;
}

function finding(findingId: string, filePath: string | null): Finding {
  return { findingId, filePath };
}

/** A work order's owned paths that none of the shared findings below is on. */
const OWNED: readonly string[] = ['src/mine.ts'];

describe('partitionFindingsByScope (KF-33a)', () => {
  it('an unreadable changed-path set keeps every finding in scope (fail closed)', () => {
    const findings = [finding('f1', 'src/a.ts'), finding('f2', null)];
    const partition = partitionFindingsByScope(findings, null, OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a finding with no filePath stays in scope', () => {
    const findings = [finding('f1', null)];
    const partition = partitionFindingsByScope(findings, ['src/other.ts'], OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('an exact match with a changed path is in scope', () => {
    const findings = [finding('f1', 'src/a.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a ./-prefixed finding path matches its changed path', () => {
    const findings = [finding('f1', './src/a.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('an absolute path under the given worktree matches its changed path', () => {
    const findings = [finding('f1', '/tmp/wo/wt/src/a.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a backticked finding path matches its changed path', () => {
    const findings = [finding('f1', '`src/a.ts`')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a double-quoted finding path matches its changed path', () => {
    const findings = [finding('f1', '"src/a.ts"')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a finding path with a trailing slash matches its changed path', () => {
    const findings = [finding('f1', 'src/a.ts/')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a foreign absolute path stays in scope (unknown spellings fail closed)', () => {
    const findings = [finding('f1', '/etc/x.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a `..`-segment path stays in scope (unknown spellings fail closed)', () => {
    const findings = [finding('f1', '../x.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  // KF-33b: a line-range suffix or trailing punctuation is never git's
  // spelling of a changed path; each unknown spelling stays in scope.
  it.each([
    ['a range suffix', 'src/a.ts:4-9'],
    ['a doubled slash', 'src//a.ts'],
    ['an interior ./ segment', 'src/./a.ts'],
    ['a trailing comma', 'src/a.ts,'],
    ['a trailing period', 'src/a.ts.'],
    ['a trailing semicolon', 'src/a.ts;'],
  ])('a path with %s stays in scope (unknown spellings fail closed)', (_label, filePath) => {
    const findings = [finding('f1', filePath)];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED);
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('an empty-after-normalising path stays in scope (unknown spellings fail closed)', () => {
    const findings = [finding('f1', '``')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED, '/tmp/wo/wt');
    expect(partition.inScope).toEqual(findings);
    expect(partition.outOfScope).toEqual([]);
  });

  it('a file the lane did not change is out of scope', () => {
    const findings = [finding('f1', 'src/other.ts')];
    const partition = partitionFindingsByScope(findings, ['src/a.ts'], OWNED);
    expect(partition.inScope).toEqual([]);
    expect(partition.outOfScope).toEqual(findings);
  });

  it('a path that is only a prefix of a changed path is out of scope', () => {
    const findings = [finding('f1', 'a/b')];
    const partition = partitionFindingsByScope(findings, ['a/bc.ts'], OWNED);
    expect(partition.inScope).toEqual([]);
    expect(partition.outOfScope).toEqual(findings);
  });

  it('order is preserved in both lists', () => {
    const findings = [
      finding('f1', 'src/a.ts'),
      finding('f2', 'src/other.ts'),
      finding('f3', null),
      finding('f4', 'src/another.ts'),
    ];
    const partition = partitionFindingsByScope(findings, ['src/a.ts', 'src/another.ts'], OWNED);
    expect(partition.inScope.map((f) => f.findingId)).toEqual(['f1', 'f3', 'f4']);
    expect(partition.outOfScope.map((f) => f.findingId)).toEqual(['f2']);
  });
});

describe('partitionFindingsByScope on the paths the work order owns', () => {
  const CHANGED = ['apps/tool/src/composition/task.ts'];
  const split = (filePath: string, owned: readonly string[] | null) =>
    partitionFindingsByScope([finding('f1', filePath)], CHANGED, owned, '/tmp/wo/wt', [filePath]);

  it.each<[string, string, readonly string[]]>([
    ['an owned file', 'apps/tool/src/task.ts', ['apps/tool/src/task.ts', ...CHANGED]],
    ['a file under an owned directory', 'apps/tool/src/task.ts', ['apps/tool/src']],
    ['a file under an owned directory with a trailing slash', 'apps/tool/src/task.ts', ['apps/tool/']],
    ['a file under an owned `/**` tree', 'apps/tool/src/task.ts', ['apps/tool/**']],
    ['an owned file whose name has brackets', 'apps/tool/[id].get.ts', ['apps/tool/[id].get.ts']],
  ])('keeps a finding on %s in scope although the lane did not change it', (_label, filePath, owned) => {
    expect(split(filePath, owned).inScope).toHaveLength(1);
    expect(split(filePath, owned).outOfScope).toEqual([]);
  });

  it.each<[string, string]>([
    ['not owned', 'packages/other/src/a.ts'],
    ['only sharing a name prefix with an owned path', 'apps/tool/src-old/a.ts'],
  ])('a finding on an unchanged file %s is out of scope', (_label, filePath) => {
    expect(split(filePath, ['apps/tool/src']).inScope).toEqual([]);
    expect(split(filePath, ['apps/tool/src']).outOfScope).toHaveLength(1);
  });

  it.each<[string, readonly string[] | null]>([
    ['unreadable', null],
    ['empty', []],
    ['blank', [' ']],
    ['a bare wildcard', ['**']],
    ['a wildcard inside the path', ['apps/*/src']],
    ['a wildcard at the end of a name', ['apps/tool/src/ta*']],
    ['a path with a dot segment', ['apps/../packages']],
  ])('every finding stays in scope when the owned paths are %s', (_label, owned) => {
    expect(split('packages/other/src/a.ts', owned).inScope).toHaveLength(1);
  });

  it('splits a mixed list by ownership and keeps the order', () => {
    const findings = ['apps/tool/src/task.ts', 'packages/other/src/a.ts', CHANGED[0]!].map((path, index) => finding(`f${index}`, path));
    const partition = partitionFindingsByScope(findings, CHANGED, ['apps/tool/src/task.ts']);
    expect(partition.inScope.map((entry) => entry.findingId)).toEqual(['f0', 'f2']);
    expect(partition.outOfScope.map((entry) => entry.findingId)).toEqual(['f1']);
  });
});

describe('partitionFindingsByScope on absolute owned entries inside the worktree', () => {
  const CHANGED = ['packages/base/src/changed.ts'];

  it('keeps a finding on an owned file when the owned entry is absolute inside the worktree', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', 'src/owned.ts'), finding('f2', 'src/other.ts')],
      CHANGED,
      ['/wt/src/owned.ts'],
      '/wt',
      ['src/owned.ts', 'src/other.ts'],
    );
    expect(partition.inScope.map((entry) => entry.findingId)).toEqual(['f1']);
    expect(partition.outOfScope.map((entry) => entry.findingId)).toEqual(['f2']);
  });

  it('keeps a finding spelled with the worktree prefix on an absolute owned file', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', '/wt/src/owned.ts')],
      CHANGED,
      ['/wt/src/owned.ts'],
      '/wt',
      ['src/owned.ts'],
    );
    expect(partition.inScope).toHaveLength(1);
    expect(partition.outOfScope).toEqual([]);
  });

  it('keeps a finding under an absolute owned directory glob inside the worktree in scope', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', '/wt/packages/a/file.ts')],
      CHANGED,
      ['/wt/packages/a/**'],
      '/wt',
      ['packages/a/file.ts'],
    );
    expect(partition.inScope).toHaveLength(1);
    expect(partition.outOfScope).toEqual([]);
  });

  it('matches an absolute owned entry even when the worktree path carries a trailing slash', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', 'src/owned.ts')],
      CHANGED,
      ['/wt/src/owned.ts'],
      '/wt/',
      ['src/owned.ts'],
    );
    expect(partition.inScope).toHaveLength(1);
    expect(partition.outOfScope).toEqual([]);
  });

  it('an absolute owned entry outside the worktree keeps matching nothing', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', 'src/owned.ts'), finding('f2', '/other/src/owned.ts')],
      CHANGED,
      ['/other/src/owned.ts'],
      '/wt',
      ['src/owned.ts'],
    );
    expect(partition.inScope.map((entry) => entry.findingId)).toEqual(['f2']);
    expect(partition.outOfScope.map((entry) => entry.findingId)).toEqual(['f1']);
  });

  it('an absolute owned entry with a null worktree path keeps matching nothing', () => {
    const partition = partitionFindingsByScope(
      [finding('f1', 'src/owned.ts')],
      CHANGED,
      ['/wt/src/owned.ts'],
      null,
      ['src/owned.ts'],
    );
    expect(partition.inScope).toEqual([]);
    expect(partition.outOfScope).toHaveLength(1);
  });
});

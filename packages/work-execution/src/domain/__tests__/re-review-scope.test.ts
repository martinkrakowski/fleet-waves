/** The re-review partition (owner decision 2026-12-15): pure, deterministic, fail closed. */
import { describe, expect, it } from 'vitest';

import { partitionReReview, resolvedPriorIdsOf } from '../re-review-scope.js';

type Sev = 'blocker' | 'major' | 'minor' | 'nit';
const f = (severity: Sev, summary: string, filePath: string | null) => ({ severity, summary, filePath });
const TRACKED = ['src/a.ts', 'src/fix.ts', 'src/other.ts', 'src/x.ts', 'src/untouched.ts'];
const PRIOR = [{ findingId: 'p-1', filePath: 'src/a.ts' }];

describe('resolvedPriorIdsOf', () => {
  it('reads only minor and nit verdict lines', () => {
    const ids = resolvedPriorIdsOf([f('nit', '[resolved] p-1 fixed', 'src/a.ts'), f('major', '[resolved] p-2', 'src/a.ts')]);
    expect([...ids]).toEqual(['p-1']);
  });
});

describe('partitionReReview', () => {
  const base = { prior: PRIOR, fixFiles: ['src/fix.ts'], trackedPaths: TRACKED };

  it('an omitted prior id is unresolved', () => {
    expect(partitionReReview({ ...base, findings: [] }).unresolvedPriorIds).toEqual(['p-1']);
  });

  it('an explicit resolved verdict clears the id', () => {
    const result = partitionReReview({ ...base, findings: [f('nit', '[resolved] p-1', 'src/a.ts')] });
    expect(result.unresolvedPriorIds).toEqual([]);
  });

  it('a prior finding mis-tagged new stays blocking by its file', () => {
    const result = partitionReReview({ ...base, findings: [f('major', '[new] same defect again', 'src/a.ts')] });
    expect(result.blocking).toHaveLength(1);
    expect(result.followUps).toHaveLength(0);
  });

  it('a major in a fix-diff file is blocking', () => {
    const result = partitionReReview({ ...base, findings: [f('major', '[new] x', 'src/fix.ts')] });
    expect(result.blocking).toHaveLength(1);
  });

  it('a major in an untouched file is a follow-up and keeps its severity', () => {
    const result = partitionReReview({ ...base, findings: [f('major', 'x', 'src/other.ts')] });
    expect(result.followUps).toEqual([f('major', 'x', 'src/other.ts')]);
    expect(result.blocking).toHaveLength(0);
  });

  it('any blocker and any finding without a file is blocking', () => {
    const result = partitionReReview({
      ...base,
      findings: [f('blocker', 'x', 'src/other.ts'), f('major', 'y', null)],
    });
    expect(result.blocking).toHaveLength(2);
  });
});

describe('partitionReReview path spellings', () => {
  const run = (path: string | null) =>
    partitionReReview({
      findings: [f('major', 'x', path)],
      prior: PRIOR,
      fixFiles: ['src/x.ts'],
      trackedPaths: TRACKED,
      worktreePath: '/wt',
    });

  it.each(['`src/x.ts`', '/wt/src/x.ts', 'src/x.ts:2', 'src/x.ts#L2', './src/x.ts', 'src/x.ts', '/other/src/x.ts', '..//x', '', 'b/src/x.ts', 'a/src/other.ts', 'Src/other.ts', 'src/other.ts (line 2)', 'src/other.ts#L3', '`src/other.ts:4`', 'see the parser', 'src/not-tracked.ts'])(
    'an unrecognised, untracked or mismatched spelling %s stays in scope (blocking)',
    (path) => {
      const result = run(path);
      expect(result.blocking).toHaveLength(1);
      expect(result.followUps).toHaveLength(0);
    },
  );

  it('a clean path outside every file is still a follow-up', () => {
    expect(run('src/untouched.ts').followUps).toHaveLength(1);
  });
});

describe('partitionReReview fix-diff path spellings', () => {
  it.each(['./src/other.ts', '/wt/src/other.ts', 'src/other.ts/'])('a fix-diff path spelled %s still protects its file', (fixPath) => {
    const result = partitionReReview({
      findings: [f('major', 'x', 'src/other.ts')],
      prior: PRIOR,
      fixFiles: [fixPath],
      trackedPaths: TRACKED,
      worktreePath: '/wt',
    });
    expect(result.blocking).toHaveLength(1);
    expect(result.followUps).toHaveLength(0);
  });
});

describe('partitionReReview tracked-file requirement', () => {
  it('an unreadable tracked list makes every finding block', () => {
    const result = partitionReReview({
      findings: [f('major', 'x', 'src/untouched.ts')],
      prior: PRIOR,
      fixFiles: [],
      trackedPaths: null,
    });
    expect(result.blocking).toHaveLength(1);
  });
  it('a tracked file that is neither prior nor fix-diff is the only follow-up', () => {
    const result = partitionReReview({
      findings: [f('major', 'x', 'src/untouched.ts'), f('major', 'y', 'src/a.ts')],
      prior: PRIOR,
      fixFiles: [],
      trackedPaths: TRACKED,
    });
    expect(result.followUps.map((finding) => finding.filePath)).toEqual(['src/untouched.ts']);
    expect(result.blocking.map((finding) => finding.filePath)).toEqual(['src/a.ts']);
  });
});

describe('resolved verdicts must cite the prior finding file', () => {
  it('a verdict on another file does not resolve the id; a normalised same file does', () => {
    expect([...resolvedPriorIdsOf([f('nit', '[resolved] p-1', 'src/other.ts')], PRIOR)]).toEqual([]);
    expect([...resolvedPriorIdsOf([f('nit', '[resolved] p-1', './src/a.ts')], PRIOR)]).toEqual(['p-1']);
    expect([...resolvedPriorIdsOf([f('nit', '[resolved] p-1', null)], PRIOR)]).toEqual([]);
  });

  it.each([
    ['prior with a file, verdict with the same file', 'src/a.ts', 'src/a.ts', true],
    ['prior with a file, path-less verdict', 'src/a.ts', null, false],
    ['path-less prior, verdict with a file', null, 'src/a.ts', false],
    ['path-less prior, path-less verdict', null, null, true],
    ['path-less prior (empty string), path-less verdict', '', null, true],
    ['malformed prior path, path-less verdict', '..//x', null, false],
    ['path-less prior, malformed verdict path', null, '..//x', false],
    ['malformed on both sides', '..//x', '..//x', false],
  ])('%s', (_name, priorPath, verdictPath, clears) => {
    const ids = resolvedPriorIdsOf([f('nit', '[resolved] p-1', verdictPath)], [{ findingId: 'p-1', filePath: priorPath }]);
    expect(ids.has('p-1')).toBe(clears);
  });
});

describe('resolved verdicts with a non-string path', () => {
  it('a null prior path is not cleared by a verdict whose filePath is the number 0', () => {
    const verdict = { severity: 'nit' as const, summary: '[resolved] p-1', filePath: 0 as unknown as string };
    expect(resolvedPriorIdsOf([verdict], [{ findingId: 'p-1', filePath: null }]).has('p-1')).toBe(false);
  });
});

/** The re-review partition (owner decision 2026-12-15): pure, deterministic, fail closed. */
import { describe, expect, it } from 'vitest';

import { partitionReReview, resolvedPriorIdsOf } from '../re-review-scope.js';

type Sev = 'blocker' | 'major' | 'minor' | 'nit';
const f = (severity: Sev, summary: string, filePath: string | null) => ({ severity, summary, filePath });
const TRACKED = ['src/a.ts', 'src/fix.ts', 'src/other.ts', 'src/x.ts', 'src/untouched.ts'];
const PRIOR = [{ findingId: 'p-1', filePath: 'src/a.ts' }];

describe('resolvedPriorIdsOf', () => {
  it('reads only minor and nit verdict lines', () => {
    const ids = resolvedPriorIdsOf([f('nit', '[resolved] p-1 fixed', 'src/a.ts'), f('major', '[resolved] p-2', 'src/a.ts')], [...PRIOR, { findingId: 'p-2', filePath: 'src/a.ts' }]);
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

describe('findings reported again as [unresolved]', () => {
  const base = { prior: PRIOR, fixFiles: ['src/fix.ts'], trackedPaths: TRACKED };

  it.each(['blocker', 'major'] as const)('a still-open %s blocks and its id stays unresolved', (severity) => {
    const result = partitionReReview({ ...base, findings: [f(severity, '[unresolved] p-1 the check is missing', 'src/a.ts')] });
    expect(result.blocking).toHaveLength(1);
    expect(result.followUps).toHaveLength(0);
    expect(result.unresolvedPriorIds).toEqual(['p-1']);
  });

  it.each(['[unresolved] p-1 still open', '[unresolved] p-1: still open'])('%s blocks although it cites an untouched file', (summary) => {
    const result = partitionReReview({ ...base, findings: [f('major', summary, 'src/other.ts')] });
    expect(result.blocking).toHaveLength(1);
    expect(result.followUps).toHaveLength(0);
  });

  it.each(['[unresolved] p-9 x', '[unresolved] __proto__ x', '[unresolved]', 'unresolved since p-1'])(
    'the summary %s names no prior id, so an untouched file is still a follow-up',
    (summary) => {
      const result = partitionReReview({ ...base, findings: [f('major', summary, 'src/other.ts')] });
      expect(result.followUps).toHaveLength(1);
      expect(result.unresolvedPriorIds).toEqual(['p-1']);
    },
  );

  it.each(['minor', 'nit'] as const)('a repeat downgraded to %s neither blocks nor clears the id', (severity) => {
    const result = partitionReReview({ ...base, findings: [f(severity, '[unresolved] p-1 x', 'src/a.ts')] });
    expect(result.blocking).toHaveLength(0);
    expect(result.unresolvedPriorIds).toEqual(['p-1']);
  });

  it.each([0, 1])('contradictory verdicts on one id leave it open (order %i)', (order) => {
    const findings = [f('nit', '[resolved] p-1', 'src/a.ts'), f('nit', '[unresolved] p-1 x', 'src/a.ts')];
    const result = partitionReReview({ ...base, findings: order === 0 ? findings : findings.reverse() });
    expect(result.unresolvedPriorIds).toEqual(['p-1']);
  });

  it('a repeat that holds a second id in the open list needs both ids resolved, and never passes on one', () => {
    const prior = [...PRIOR, { findingId: 'q-1', filePath: 'src/a.ts' }];
    const first = f('nit', '[resolved] p-1', 'src/a.ts');
    const second = f('nit', '[resolved] q-1', 'src/a.ts');
    expect(partitionReReview({ ...base, prior, findings: [first] }).unresolvedPriorIds).toEqual(['q-1']);
    expect(partitionReReview({ ...base, prior, findings: [second] }).unresolvedPriorIds).toEqual(['p-1']);
    expect(partitionReReview({ ...base, prior, findings: [first, second] }).unresolvedPriorIds).toEqual([]);
    // Reported once under the first id: it blocks, so the receipt fails with a finding to act on.
    const open = partitionReReview({ ...base, prior, findings: [f('blocker', '[unresolved] p-1 x', 'src/a.ts')] });
    expect(open.blocking).toHaveLength(1);
    expect(open.unresolvedPriorIds).toEqual(['p-1', 'q-1']);
  });

  it.each([
    ['p-1.', '[unresolved] p-1. still open'],
    ['p-1.', '[UNRESOLVED] p-1.'],
    ['p-1:;', '[unresolved] p-1:;\nstill open'],
    ['p-1', '[unresolved] p-1. still open'],
    ['p-1', '[unresolved] p-1:still open'],
    ['p-1', '[unresolved] `p-1` still open'],
    ['p-1', '[unresolved]p-1 still open'],
    ['p-1', '     [unresolved] p-1 still open'],
    ['a.b/c', '[unresolved] (a.b/c), still open'],
    ['p-1', '[unresolved] p-1'],
    ['p-1', '**[unresolved] p-1**'],
    ['p-1', '_[Unresolved]_ **p-1** still open'],
    ['p-1', '`[unresolved] p-1`'],
    ['p-1', '> [unresolved] p-1'],
    ['p-1', '- [unresolved] p-1'],
    ['p-1', '1. ~~x~~ [unresolved] P-1'],
    ['p-1', 'see [unresolved] p-1'],
    ['p-1', 'p-1: **UNRESOLVED**'],
    ['p-1', '[resolved] p-1 [unresolved] p-1'],
    ['#!', '[unresolved] #!'],
  ])('prior id %s stays open and blocks when %j contradicts its resolved verdict', (id, summary) => {
    const prior = [{ findingId: id, filePath: 'src/a.ts' }];
    const cleared = f('nit', '[resolved] ' + id, 'src/a.ts');
    expect(partitionReReview({ ...base, prior, findings: [cleared] }).unresolvedPriorIds).toEqual([]);
    const nit = partitionReReview({ ...base, prior, findings: [cleared, f('nit', summary, 'src/a.ts')] });
    expect(nit.unresolvedPriorIds).toEqual([id]);
    const major = partitionReReview({ ...base, prior, findings: [f('major', summary, 'src/other.ts'), cleared] });
    expect(major.blocking).toHaveLength(1);
    expect(major.unresolvedPriorIds).toEqual([id]);
  });

  it('two ids that differ only by punctuation are told apart by a resolved verdict, and an unresolved one keeps both open', () => {
    const prior = ['p-1', 'p-1.'].map((findingId) => ({ findingId, filePath: 'src/a.ts' }));
    const both = [f('nit', '[resolved] p-1', 'src/a.ts'), f('nit', '[resolved] p-1. fixed', 'src/a.ts')];
    const open = (extra: string[]) =>
      partitionReReview({ ...base, prior, findings: [...both, ...extra.map((summary) => f('nit', summary, 'src/a.ts'))] }).unresolvedPriorIds;
    expect(partitionReReview({ ...base, prior, findings: both.slice(1) }).unresolvedPriorIds).toEqual(['p-1']);
    expect(open([])).toEqual([]);
    expect(open(['[unresolved] p-1 x'])).toEqual(['p-1', 'p-1.']);
    expect(open(['[unresolved] p-1. x'])).toEqual(['p-1', 'p-1.']);
  });

  it.each(['[resolved] p-1:fixed', '[resolved] p-1.5 fixed', '[resolved] p-1:: fixed', '[resolved] p-1, fixed', '[resolved] p-1; fixed', '[resolved] `p-1`', '[resolved]p-1', '[resolved] p-10', '[resolved]', '[resolved] ', '**[resolved] p-1**', '- [resolved] p-1', '[resolved] P-1'])(
    '%j is no exact verdict, so p-1 stays open',
    (summary) => {
      expect(partitionReReview({ ...base, findings: [f('nit', summary, 'src/a.ts')] }).unresolvedPriorIds).toEqual(['p-1']);
    },
  );

  // The wording of recorded answers, with made-up ids of the real form.
  const ID = 'rr-assessment-attempt-01AAAAAAAAAAAAAAAAAAAAAAAA-0a1b2c3d-review-0123456789ABCDEF0123456789:review-';
  it.each([
    [1, `[resolved] ${ID}1: Pinned directory handles prevent symlink redirection.`],
    [2, `[resolved] ${ID}2.`],
    [1, `[resolved] ${ID}1. Normal starts are now snapshotted and malformed inputs are refused.`],
  ])('a verdict on finding %i with one mark after the id clears that finding only: %j', (number, summary) => {
    const prior = [1, 2, 10].map((n) => ({ findingId: `${ID}${n}`, filePath: 'src/a.ts' }));
    const open = (findings: ReturnType<typeof f>[]) => partitionReReview({ ...base, prior, findings }).unresolvedPriorIds;
    const others = prior.map(({ findingId }) => findingId).filter((id) => id !== `${ID}${number}`);
    expect(open([f('nit', summary, 'src/a.ts')])).toEqual(others);
    // The other rules of a verdict stay: its file, its severity, and no word that reopens the id.
    expect(open([f('nit', summary, 'src/other.ts')])).toHaveLength(3);
    expect(open([f('major', summary, 'src/a.ts')])).toHaveLength(3);
    expect(open([f('nit', summary, 'src/a.ts'), f('nit', `[unresolved] ${ID}${number}: still open`, 'src/a.ts')])).toHaveLength(3);
  });

  it.each(['The finding p-1 is not [resolved] yet', '*[resolved] p-1', '    [resolved] p-1'])(
    '%j does not start with the tag, so p-1 stays open',
    (summary) => {
      expect(partitionReReview({ ...base, findings: [f('nit', summary, 'src/a.ts')] }).unresolvedPriorIds).toEqual(['p-1']);
    },
  );

  it.each(['   [resolved] p-1', '[resolved]  p-1'])('%j is still an exact verdict', (summary) => {
    expect(partitionReReview({ ...base, findings: [f('nit', summary, 'src/a.ts')] }).unresolvedPriorIds).toEqual([]);
  });

  it('a tag that names nothing does not clear a prior finding with an empty id', () => {
    const prior = [{ findingId: '', filePath: 'src/a.ts' }];
    expect(partitionReReview({ ...base, prior, findings: [f('nit', '[resolved] ', 'src/a.ts')] }).unresolvedPriorIds).toEqual(['']);
  });

  it('a finding whose summary is no text resolves nothing and still blocks', () => {
    const result = partitionReReview({ ...base, findings: [f('blocker', undefined as unknown as string, 'src/a.ts')] });
    expect(result.unresolvedPriorIds).toEqual(['p-1']);
    expect(result.blocking).toHaveLength(1);
  });

  it('a verdict that could name two known ids clears neither, and reopens both', () => {
    const prior = ['p-1', 'p-1 b'].map((findingId) => ({ findingId, filePath: 'src/a.ts' }));
    const run = (findings: ReturnType<typeof f>[]) => partitionReReview({ ...base, prior, findings }).unresolvedPriorIds;
    expect(run([f('nit', '[resolved] p-1 b', 'src/a.ts')])).toEqual(['p-1', 'p-1 b']);
  });

  it('an unresolved verdict on a longer id does not reopen the shorter one', () => {
    const findings = [f('nit', '[resolved] p-1', 'src/a.ts'), f('nit', '[unresolved] p-10 x', 'src/a.ts'), f('nit', '[unresolved] up-1 x', 'src/a.ts')];
    expect(partitionReReview({ ...base, findings }).unresolvedPriorIds).toEqual([]);
  });
});

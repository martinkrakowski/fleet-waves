import { describe, expect, it } from 'vitest';

import { invalidBlockingCitations } from '../review-citation.js';

const WT = '/work/tree';
const finding = (id: string, severity: 'blocker' | 'major' | 'minor' | 'nit', filePath: string | null, line: number | null) => ({
  findingId: id, severity, filePath, line,
});
const evidence = (lines: number | null, tracked: readonly string[] | null = ['src/a.ts']) => ({
  trackedPaths: tracked,
  lineCountOf: async () => lines,
});

describe('invalidBlockingCitations (CRI C7)', () => {
  it('flags a missing file and an out-of-range line, in receipt order', async () => {
    const found = await invalidBlockingCitations(
      [finding('f1', 'blocker', 'src/gone.ts', 1), finding('f2', 'major', 'src/a.ts', 11), finding('f3', 'major', 'src/a.ts', 10)],
      WT, evidence(10),
    );
    expect(found).toEqual(['f1', 'f2']);
  });

  it('flags line 0 and a non-integer line, and accepts the last line', async () => {
    const found = await invalidBlockingCitations(
      [finding('f1', 'major', 'src/a.ts', 0), finding('f2', 'major', 'src/a.ts', 1.5), finding('f3', 'major', 'src/a.ts', 10)],
      WT, evidence(10),
    );
    expect(found).toEqual(['f1', 'f2']);
  });

  it('normalises a worktree-absolute path and a leading ./', async () => {
    expect(await invalidBlockingCitations([finding('f1', 'major', WT + '/src/a.ts', 2), finding('f2', 'major', './src/a.ts', 2)], WT, evidence(10))).toEqual([]);
  });

  it('never flags minors, uncited findings, unrecognised spellings or an unreadable tracked set', async () => {
    expect(await invalidBlockingCitations(
      [finding('f1', 'minor', 'src/gone.ts', 1), finding('f2', 'major', null, null), finding('f3', 'major', 'src/a.ts:4-9', 1), finding('f4', 'major', 'src/a.ts', null)],
      WT, evidence(10),
    )).toEqual([]);
    expect(await invalidBlockingCitations([finding('f1', 'major', 'src/gone.ts', 1)], WT, evidence(10, null))).toEqual([]);
    expect(await invalidBlockingCitations([finding('f1', 'major', 'src/a.ts', 99)], WT, evidence(null))).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';

import { MAX_HANDOVER_BRIEF_BYTES, originalBriefOf, renderHandoverBrief } from '../lane-run-handover.js';
import type { RenderHandoverBriefInput } from '../lane-run-handover.js';
import { MAX_MERGED_TREE_PATHS, MERGED_TREE_SECTION_HEADING, mergedTreeSectionOf } from '../merged-tree.js';

const MERGE = 'd'.repeat(40);
const BASE = 'b'.repeat(40);
const INPUT = {
  mergeCommit: MERGE, baseCommit: BASE,
  changedPaths: ['apps/web/a.ts', 'packages/example/src/list.ts'], ownedPaths: ['packages/example/src/mine.ts'],
};

/** The named files: the lines of the first fenced block. */
function namedIn(section: readonly string[] | null): readonly string[] {
  const from = section!.indexOf('```');
  return section!.slice(from + 1, section!.indexOf('```', from + 1));
}

describe('mergedTreeSectionOf', () => {
  it('names both commits and the files, those of the unit\'s workspaces first', () => {
    const section = mergedTreeSectionOf(INPUT);
    expect(section![0]).toBe(MERGED_TREE_SECTION_HEADING);
    expect(section!.join('\n')).toContain(`git diff HEAD ${MERGE} -- <file>`);
    expect(section!.join('\n')).toContain(`(${BASE})`);
    expect(namedIn(section)).toEqual(['packages/example/src/list.ts', 'apps/web/a.ts']);
  });

  it('counts the files it does not name: past the limit, too long together, or not renderable', () => {
    const many = Array.from({ length: MAX_MERGED_TREE_PATHS + 5 }, (_, index) => `apps/web/f${index}.ts`);
    expect(namedIn(mergedTreeSectionOf({ ...INPUT, changedPaths: many })).at(-1)).toBe('… and 5 more files');
    const long = Array.from({ length: 10 }, (_, index) => `apps/web/${'x'.repeat(280)}${index}.ts`);
    expect(namedIn(mergedTreeSectionOf({ ...INPUT, changedPaths: long }))).toHaveLength(7);
    expect(namedIn(mergedTreeSectionOf({ ...INPUT, changedPaths: ['a b.ts', 'x\n```\n', '../up.ts'] })))
      .toEqual(['… and 3 more files']);
  });

  it('is null without a changed file or a full commit id', () => {
    expect(mergedTreeSectionOf({ ...INPUT, changedPaths: [] })).toBeNull();
    expect(mergedTreeSectionOf({ ...INPUT, mergeCommit: 'HEAD; true' })).toBeNull();
    expect(mergedTreeSectionOf({ ...INPUT, baseCommit: BASE.slice(1) })).toBeNull();
  });
});

describe('renderHandoverBrief with a merged-tree section', () => {
  const render = (overrides: Partial<RenderHandoverBriefInput> = {}) => renderHandoverBrief({
    runId: 'run-example', round: 1, branchName: 'fleet/run-example', head12: 'a'.repeat(12), source: 'gate',
    findings: [], gateReasonCodes: ['ci-failed'], gatePredicates: [], proofCommands: [['yarn', 'build']],
    originalBrief: '# Task\n', mergedTreeSection: mergedTreeSectionOf(INPUT)!, ...overrides,
  });

  it('puts the section before the original brief, which reads back unchanged', () => {
    const brief = render();
    expect(brief.ok && brief.text.indexOf(MERGED_TREE_SECTION_HEADING)).toBeGreaterThan(0);
    expect(brief.ok && originalBriefOf(brief.text)).toBe('# Task\n');
    expect(brief.ok && brief.numberedFixes).toEqual(['[gate] ci-failed']);
  });

  it('keeps the section and the size limit when the original brief has to be cut', () => {
    const brief = render({ originalBrief: 'line of the brief\n'.repeat(5000) });
    expect(brief.ok && brief.text).toContain(MERGE);
    expect(brief.ok && new TextEncoder().encode(brief.text).byteLength).toBeLessThanOrEqual(MAX_HANDOVER_BRIEF_BYTES);
  });
});

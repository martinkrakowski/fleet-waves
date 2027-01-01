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

  it('names the merge commit of the moment in both wordings', () => {
    const clean = mergedTreeSectionOf(INPUT)!.join('\n');
    const dirty = mergedTreeSectionOf({ ...INPUT, uncommittedHandover: true })!.join('\n');
    for (const text of [clean, dirty]) {
      expect(text).toContain("This is the forge's merge commit from when this brief was written.");
      expect(text).toContain('they can have run on an earlier merge commit');
    }
  });

  it('keeps the clean wording for a clean worktree', () => {
    const text = mergedTreeSectionOf(INPUT)!.join('\n');
    expect(text).toContain(`git diff --binary HEAD ${MERGE} | git apply`);
    expect(text).toContain(`git diff --binary HEAD ${MERGE} | git apply -R`);
    expect(text).toContain('`git status --porcelain` must be empty before you edit.');
  });

  it('keeps the commits, the files and the read-only command in the dirty wording', () => {
    const section = mergedTreeSectionOf({ ...INPUT, uncommittedHandover: true })!;
    const text = section.join('\n');
    expect(text).toContain(`(${BASE})`);
    expect(text).toContain(MERGE);
    expect(text).toContain(`git diff HEAD ${MERGE} -- <file>`);
    expect(namedIn(section)).toEqual(['packages/example/src/list.ts', 'apps/web/a.ts']);
  });

  it('omits the commands that would overwrite the uncommitted work in the dirty wording', () => {
    const text = mergedTreeSectionOf({ ...INPUT, uncommittedHandover: true })!.join('\n');
    expect(text).not.toContain(`git diff --binary HEAD ${MERGE} | git apply`);
    expect(text).not.toContain(`git diff --binary HEAD ${MERGE} | git apply -R`);
    expect(text).not.toContain('`git status --porcelain` must be empty before you edit');
    expect(text).toContain('uncommitted edits from the previous seat');
    expect(text).toContain('do not discard them');
    expect(text).toContain('Never merge the base branch and never commit its files.');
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

  it('leaves the section out when the original brief has to be cut in any case', () => {
    const brief = render({ originalBrief: 'line of the brief\n'.repeat(5000) });
    expect(brief.ok).toBe(true);
    if (!brief.ok) {
      throw new Error('brief render failed');
    }
    // The section should not be included
    expect(brief.text).not.toContain(MERGED_TREE_SECTION_HEADING);
    // The brief text should fit within the byte limit
    expect(new TextEncoder().encode(brief.text).byteLength).toBeLessThanOrEqual(MAX_HANDOVER_BRIEF_BYTES);
    // The result should equal rendering without the merged tree section
    const withoutSection = render({ originalBrief: 'line of the brief\n'.repeat(5000), mergedTreeSection: [] });
    if (!withoutSection.ok) {
      throw new Error('withoutSection render failed');
    }
    expect(brief.text).toEqual(withoutSection.text);
  });

  it('says the section is included when it is kept', () => {
    const brief = render();
    expect(brief.ok && brief.mergedTreeIncluded).toBe(true);
    expect(brief.ok && brief.text).toContain(MERGED_TREE_SECTION_HEADING);
  });

  it('drops the section when the whole brief would not fit', () => {
    const brief = render({ mergedTreeSection: [MERGED_TREE_SECTION_HEADING, 'x'.repeat(MAX_HANDOVER_BRIEF_BYTES)] });
    expect(brief.ok).toBe(true);
    expect(brief.ok && brief.mergedTreeIncluded).not.toBe(true);
    expect(brief.ok && brief.text).not.toContain(MERGED_TREE_SECTION_HEADING);
    expect(brief.ok && new TextEncoder().encode(brief.text).byteLength).toBeLessThanOrEqual(MAX_HANDOVER_BRIEF_BYTES);
  });

  it('drops the section when it is screened out', () => {
    const secret = `gh${'p_'}${'A'.repeat(30)}`;
    const brief = render({ mergedTreeSection: [MERGED_TREE_SECTION_HEADING, `a token ${secret}`] });
    expect(brief.ok).toBe(true);
    expect(brief.ok && brief.mergedTreeIncluded).not.toBe(true);
    expect(brief.ok && brief.text).not.toContain(secret);
  });

  it('leaves the section out when it names a file the screen withholds, and keeps the other paths', () => {
    // Assembled at runtime, so this source holds no credential-shaped literal.
    const withheldPath = `src/${['antigravity', 'oauth', 'token'].join('-')}.ts`;
    const section = mergedTreeSectionOf({ ...INPUT, changedPaths: [withheldPath] })!;
    expect(namedIn(section)).toEqual([withheldPath]);
    const brief = render({ mergedTreeSection: section, unownedFailingFiles: ['packages/other/src/broken.test.ts'] });
    expect(brief.ok).toBe(true);
    expect(brief.ok && brief.mergedTreeIncluded).not.toBe(true);
    expect(brief.ok && brief.text).not.toContain(withheldPath);
    expect(brief.ok && brief.text).not.toContain(MERGED_TREE_SECTION_HEADING);
    expect(brief.ok && brief.text).toContain('packages/other/src/broken.test.ts');
  });

  it('leaves the section out with the other paths when only the whole text matches the screen', () => {
    // The quote opens in the section and closes in the fixed line after it.
    const opening = `${'Pass'}${'word'}='`;
    const brief = render({
      mergedTreeSection: [MERGED_TREE_SECTION_HEADING, opening], proofCommands: [],
      unownedFailingFiles: ['packages/other/src/broken.test.ts'],
    });
    expect(brief.ok).toBe(true);
    expect(brief.ok && brief.mergedTreeIncluded).not.toBe(true);
    expect(brief.ok && brief.text).not.toContain(opening);
    expect(brief.ok && brief.text).toContain('[path withheld]');
    expect(brief.ok && originalBriefOf(brief.text)).toBe('# Task\n');
  });

  it('refuses when the brief does not fit without the section either', () => {
    const paths = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `src/${prefix}${index}${'a'.repeat(280)}`);
    const withPaths = (count: number, mergedTreeSection: readonly string[]) => render({
      unownedFailingFiles: paths('u', 100), diffRefusalPaths: paths('d', count), mergedTreeSection,
    });
    const section = mergedTreeSectionOf(INPUT)!;
    let most = 50;
    while (most < 150 && withPaths(most + 1, []).ok) {
      most += 1;
    }
    expect(most).toBeGreaterThan(50);
    expect(most).toBeLessThan(150);
    // The last brief that fits only without the section, then the first that does not fit at all.
    const dropped = withPaths(most, section);
    expect(dropped).toEqual(withPaths(most, []));
    expect(dropped.ok && dropped.text).not.toContain(MERGED_TREE_SECTION_HEADING);
    expect(withPaths(most + 1, section)).toEqual({ ok: false, reason: 'handover-too-large' });
  });

  it('keeps the section when the original brief fits beside it to the last byte', () => {
    // The longest brief that fits beside the section:
    // MAX_HANDOVER_BRIEF_BYTES - bytes(render({ originalBrief: 'x' }).text) + 1 bytes
    const minimalBrief = render({ originalBrief: 'x' });
    if (!minimalBrief.ok) {
      throw new Error('minimalBrief render failed');
    }
    const maxBriefLength = MAX_HANDOVER_BRIEF_BYTES - new TextEncoder().encode(minimalBrief.text).byteLength + 1;
    const brief = 'x'.repeat(maxBriefLength);
    const result = render({ originalBrief: brief });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('result render failed');
    }
    expect(result.mergedTreeIncluded).toBe(true);
    // The whole text exactly fills the byte budget
    expect(new TextEncoder().encode(result.text).byteLength).toBe(MAX_HANDOVER_BRIEF_BYTES);
    // The original brief reads back unchanged
    expect(originalBriefOf(result.text)).toBe(brief);
  });

  it('leaves the section out when only the section would cut the original brief', () => {
    // One byte more than the maximum that fits beside the section
    const minimalBrief = render({ originalBrief: 'x' });
    if (!minimalBrief.ok) {
      throw new Error('minimalBrief render failed');
    }
    const maxBriefLength = MAX_HANDOVER_BRIEF_BYTES - new TextEncoder().encode(minimalBrief.text).byteLength + 1;
    const brief = 'x'.repeat(maxBriefLength + 1);
    const result = render({ originalBrief: brief });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('result render failed');
    }
    expect(result.mergedTreeIncluded).not.toBe(true);
    // The result equals rendering without the merged tree section
    const withoutSection = render({ originalBrief: brief, mergedTreeSection: [] });
    if (!withoutSection.ok) {
      throw new Error('withoutSection render failed');
    }
    expect(result.text).toEqual(withoutSection.text);
    // The original brief reads back unchanged
    expect(originalBriefOf(result.text)).toBe(brief);
  });

  it('leaves the section out when the original brief has to be cut in any case', () => {
    const brief = 'line of the brief\n'.repeat(5000);
    const result = render({ originalBrief: brief });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('result render failed');
    }
    expect(result.mergedTreeIncluded).not.toBe(true);
    // The result equals rendering without the merged tree section
    const withoutSection = render({ originalBrief: brief, mergedTreeSection: [] });
    if (!withoutSection.ok) {
      throw new Error('withoutSection render failed');
    }
    expect(result.text).toEqual(withoutSection.text);
    // The text fits within the byte limit
    expect(new TextEncoder().encode(result.text).byteLength).toBeLessThanOrEqual(MAX_HANDOVER_BRIEF_BYTES);
  });
});

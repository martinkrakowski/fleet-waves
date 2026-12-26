import { describe, expect, it } from 'vitest';

import { BRIEF_TEST_WARNINGS_MAX, changedModulesOf, isTestFile, unlistedTestWarnings } from '../brief-test-references.js';

describe('brief test references', () => {
  it('counts a file under __tests__ only when it is TypeScript', () => {
    expect(['a/__tests__/x.ts', 'a/__tests__/deep/x.tsx', 'a/x.test.ts', 'x.spec.tsx'].filter(isTestFile)).toHaveLength(4);
    expect(['a/__tests__/x.json', 'a/__tests__/x.snap', 'a/__tests__/x.md', 'a/x.ts'].filter(isTestFile)).toEqual([]);
  });

  it('keeps the likeliest tests under the cap and counts the rest', () => {
    const modules = changedModulesOf(['packages/x/src/sub/thing.ts']);
    const rest = Array.from({ length: BRIEF_TEST_WARNINGS_MAX }, (_, i) => `packages/x/a/t${String(i).padStart(2, '0')}.test.ts`);
    const likely = ['packages/x/src/sub/__tests__/near.test.ts', 'packages/x/z/thing.test.ts'];
    const warnings = unlistedTestWarnings([...rest, ...likely], [], modules);
    expect(warnings.slice(0, 3)).toEqual([
      'test-not-listed: packages/x/z/thing.test.ts',
      'test-not-listed: packages/x/src/sub/__tests__/near.test.ts',
      'test-not-listed: packages/x/a/t00.test.ts',
    ]);
    expect(warnings).toHaveLength(BRIEF_TEST_WARNINGS_MAX + 1);
    expect(warnings.at(-1)).toBe('test-not-listed: 2 more');
  });
});

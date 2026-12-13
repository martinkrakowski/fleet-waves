import { describe, expect, it } from 'vitest';

import { LAND_ADOPTION_MAX_PATHS } from '../land-adoption.js';
import { reReviewKindOf } from '../land-adoption-rereview.js';

describe('reReviewKindOf', () => {
  it.each([
    ['equal lists', ['a.ts', 'b.ts'], ['a.ts', 'b.ts'], 'luna-recheck'],
    ['reordered', ['a.ts', 'b.ts'], ['b.ts', 'a.ts'], 'luna-recheck'],
    ['duplicates collapse', ['a.ts', 'a.ts'], ['a.ts'], 'luna-recheck'],
    ['a subset', ['a.ts', 'b.ts'], ['a.ts'], 'fable-pass'],
    ['a superset', ['a.ts'], ['a.ts', 'b.ts'], 'fable-pass'],
    ['a different path', ['a.ts'], ['b.ts'], 'fable-pass'],
    ['empty reviewed list', [], ['a.ts'], 'fable-pass'],
    ['empty current list', ['a.ts'], [], 'fable-pass'],
    ['both empty', [], [], 'fable-pass'],
  ] as const)('%s', (_name, reviewed, current, kind) => {
    expect(reReviewKindOf(reviewed, current)).toBe(kind);
  });

  it('is fable-pass for unreadable or hostile lists and never throws', () => {
    const getter: string[] = [];
    Object.defineProperty(getter, '0', { enumerable: true, get() { throw new Error('boom'); } });
    const holey: unknown[] = new Array(2);
    const huge = Array.from({ length: LAND_ADOPTION_MAX_PATHS + 1 }, (_, i) => `f${i}`);
    for (const bad of [null, undefined, 'a.ts', 7, {}, [1], [''], getter, holey, huge]) {
      expect(reReviewKindOf(bad, ['a.ts'])).toBe('fable-pass');
      expect(reReviewKindOf(['a.ts'], bad)).toBe('fable-pass');
    }
  });
});

import { describe, expect, it } from 'vitest';

import { compareCodeUnits } from '../code-unit-order.js';

describe('compareCodeUnits', () => {
  it('orders like the default sort: upper case before lower case, non-ASCII by code unit', () => {
    const values = ['b', 'é', 'a', 'B', 'Z', 'z', 'ä', 'A', '10', '9', ''];
    expect([...values].sort(compareCodeUnits)).toEqual([...values].sort());
    expect([...values].sort(compareCodeUnits)).toEqual(['', '10', '9', 'A', 'B', 'Z', 'a', 'b', 'z', 'ä', 'é']);
  });

  it('returns -1, 1 and 0', () => {
    expect(compareCodeUnits('a', 'b')).toBe(-1);
    expect(compareCodeUnits('b', 'a')).toBe(1);
    expect(compareCodeUnits('a', 'a')).toBe(0);
  });
});

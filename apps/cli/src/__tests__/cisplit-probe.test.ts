// Throwaway: shows on GitHub that a new failing test file is picked up and turns `gate` red.
import { expect, it } from 'vitest';

it('fails on purpose', () => {
  expect(1).toBe(2);
});

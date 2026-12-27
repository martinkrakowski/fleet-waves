import { describe, expect, it } from 'vitest';

import { looksLikeUnparsedFinding } from '../OcmReviewTransport.adapter.js';

describe('OcmReviewTransport bounded finding detection', () => {
  // The limit is far above the linear cost (milliseconds) and far below the
  // quadratic one, so a busy machine does not change the outcome.
  it('completes long non-matching file-reference lines in bounded time', () => {
    const longLine = 'major ' + 'a.'.repeat(50_000);

    const started = performance.now();
    expect(looksLikeUnparsedFinding(longLine)).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('keeps existing file-reference finding detection unchanged', () => {
    for (const line of [
      'major src/a.ts:3',
      'critical ./src/a.ts:3',
      'minor path.with.dots/file.ts:7',
      'nit src/a.ts:12 and more prose',
      'major a:b src/a.ts:3',
      'major ..ts:3',
      'major (src/a.ts:3)',
    ]) {
      expect(looksLikeUnparsedFinding(line), line).toBe(true);
    }

    for (const line of [
      'major src/a.ts',
      'major src/a.ts:abc',
      'major .ts:3',
      'major src/a.:3',
      'major src/a-ts:3',
      'major src/a.b-ts:3',
      'prose src/a.ts:3',
    ]) {
      expect(looksLikeUnparsedFinding(line), line).toBe(false);
    }
  });
});

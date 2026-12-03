import { describe, expect, it } from 'vitest';

import { findBlindChecks, withBlindFailures } from '../invariant-blindness.js';
import { INVARIANT_IDS, type InvariantResult } from '../invariant-checks.js';

const AT = '2026-12-02T12:00:00.000Z';
const run = (unknownIds: readonly string[] = []): readonly InvariantResult[] =>
  INVARIANT_IDS.map((id) => ({ id, verdict: unknownIds.includes(id) ? 'unknown' : 'ok', evidence: ['refusal:probe-unavailable'], observedAt: AT }));

describe('findBlindChecks', () => {
  it('reports a check unknown for the last N runs in a row, with its streak', () => {
    const history = [run(), run(['INV1']), run(['INV1', 'INV7']), run(['INV1', 'INV7']), run(['INV1', 'INV7'])];
    expect(findBlindChecks(history, 3)).toEqual([{ id: 'INV1', consecutive: 4 }, { id: 'INV7', consecutive: 3 }]);
  });

  it('reports nothing below the threshold or when any run in the streak answered', () => {
    expect(findBlindChecks(Array.from({ length: 5 }, () => run(['INV1'])), 6)).toEqual([]);
    const broken = [...Array.from({ length: 5 }, () => run(['INV1'])), run(), ...Array.from({ length: 5 }, () => run(['INV1']))];
    expect(findBlindChecks(broken, 6)).toEqual([]);
  });

  it('defaults to 6 runs and treats an invalid threshold or history as none', () => {
    expect(findBlindChecks(Array.from({ length: 6 }, () => run(['INV3'])))).toEqual([{ id: 'INV3', consecutive: 6 }]);
    expect(findBlindChecks(Array.from({ length: 6 }, () => run(['INV3'])), 1)).toEqual([]);
    expect(findBlindChecks(null as never, 6)).toEqual([]);
  });
});

describe('withBlindFailures', () => {
  it('restates a blind check as a probe-unavailable failure and leaves the rest', () => {
    const out = withBlindFailures(run(['INV1']), [{ id: 'INV1', consecutive: 6 }]);
    expect(out[0]).toMatchObject({ id: 'INV1', verdict: 'fail' });
    expect(out[0].evidence.slice(0, 3)).toEqual(['kind:probe-unavailable', 'sentinel-blind', 'consecutive-unknown=6']);
    expect(out[1].verdict).toBe('ok');
  });

  it('returns the same results when nothing is blind', () => {
    const results = run(['INV1']);
    expect(withBlindFailures(results, [])).toBe(results);
  });
});

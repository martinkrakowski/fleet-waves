import { describe, expect, it } from 'vitest';

import { GATE_LIST_MAX_SKIPPED, decodeGateListResult } from './gate-read.js';

describe('gate.list truncation fields', () => {
  it('a gate.list result carries the truncated flag as sent', () => {
    for (const truncated of [true, false]) {
      const decoded = decodeGateListResult({ entries: [], truncated, skipped: 2 });
      expect(decoded).toEqual({ ok: true, value: { entries: [], truncated, skipped: 2 } });
    }
  });

  it('a gate.list result without the flag decodes as truncated', () => {
    const decoded = decodeGateListResult({ entries: [] });
    expect(decoded.ok && decoded.value.truncated).toBe(true);
  });

  it('a non-boolean truncated flag is refused', () => {
    for (const truncated of [1, 'true', null]) {
      expect(decodeGateListResult({ entries: [], truncated }).ok).toBe(false);
    }
  });

  it('an absent skipped count decodes as zero', () => {
    const decoded = decodeGateListResult({ entries: [], truncated: false });
    expect(decoded.ok && decoded.value.skipped).toBe(0);
  });

  it('a skipped count that is negative, fractional, a string, NaN or over the bound is refused', () => {
    for (const skipped of [-1, 1.5, '3', Number.NaN, GATE_LIST_MAX_SKIPPED + 1]) {
      expect(decodeGateListResult({ entries: [], truncated: false, skipped }).ok).toBe(false);
    }
    expect(decodeGateListResult({ entries: [], truncated: false, skipped: GATE_LIST_MAX_SKIPPED }).ok).toBe(true);
  });

  it('a hostile gate.list result is refused', () => {
    let invoked = false;
    const throwing = {
      entries: [],
      get truncated(): boolean {
        invoked = true;
        throw new Error('trapped');
      },
    };
    const proxy = new Proxy({ entries: [] }, { get: () => { throw new Error('trapped'); } });
    const proto = JSON.parse('{"entries": [], "__proto__": {"x": 1}}') as unknown;
    for (const input of [proxy, throwing, proto, { entries: [], extra: 1 }, null, 'x', 7]) {
      expect(decodeGateListResult(input).ok).toBe(false);
    }
    expect(invoked).toBe(false);
  });
});

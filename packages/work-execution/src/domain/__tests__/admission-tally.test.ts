import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { tallyAdmissionVerdicts } from '../admission-tally.js';

const VERDICTS = ['ready', 'done-evidence', 'stale-facts', 'format', 'needs-owner', 'unknown'];
const INVALID = { outcome: 'unknown', reason: 'invalid-record' };
const ZEROS = { ready: 0, 'done-evidence': 0, 'stale-facts': 0, format: 0, 'needs-owner': 0, unknown: 0 };

function record(verdict: unknown = 'ready'): Record<string, unknown> {
  return { digest: 'd'.repeat(64), base: 'a'.repeat(40), verdict, reason: 'admitted' };
}

const tally = (input: unknown) => tallyAdmissionVerdicts(input, types.isProxy);

describe('tallyAdmissionVerdicts', () => {
  it('each verdict is counted', () => {
    const result = tally(VERDICTS.map((verdict) => record(verdict)));
    expect(result).toEqual({
      outcome: 'reported',
      counts: { ready: 1, 'done-evidence': 1, 'stale-facts': 1, format: 1, 'needs-owner': 1, unknown: 1 },
    });
    const counts = result.outcome === 'reported' ? Object.values(result.counts) : [];
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(6);
  });

  it('repeated verdicts add up to the list length', () => {
    const result = tally([record(), record(), record('format')]);
    expect(result).toEqual({ outcome: 'reported', counts: { ...ZEROS, ready: 2, format: 1 } });
  });

  it('an empty list reports six zeros', () => {
    expect(tally([])).toEqual({ outcome: 'reported', counts: ZEROS });
  });

  it('a record outside the six verdicts returns unknown', () => {
    for (const verdict of ['admitted', 'toString', '', 7, null]) {
      expect(tally([record(), record(verdict)])).toEqual(INVALID);
    }
  });

  it('a null, undefined or non-array list returns unknown', () => {
    for (const input of [null, undefined, 7, 'ready', record(), { length: 1, 0: record() }, { length: 2 ** 40 }]) {
      expect(tally(input)).toEqual(INVALID);
    }
    expect(tally(new Set([record()]))).toEqual(INVALID);
  });

  it('a sparse list returns unknown', () => {
    const sparse = [record(), record()];
    delete sparse[0];
    expect(tally(sparse)).toEqual(INVALID);
  });

  it('an entry that is not a record returns unknown', () => {
    for (const entry of [7, 'ready', null, [], ['ready']]) {
      expect(tally([record(), entry])).toEqual(INVALID);
    }
  });

  it('a record with a missing field returns unknown', () => {
    for (const field of ['verdict', 'digest', 'base', 'reason']) {
      const partial = record();
      delete partial[field];
      expect(tally([partial])).toEqual(INVALID);
    }
  });

  it('a digest or base that is not a string returns unknown', () => {
    for (const field of ['digest', 'base']) {
      for (const value of [7, null, true, [], {}]) {
        expect(tally([{ ...record(), [field]: value }])).toEqual(INVALID);
      }
    }
  });

  it('a reason that is not a declared reason returns unknown', () => {
    for (const reason of [7, null, true, [], {}, '', 'other', 'toString', 'ready']) {
      expect(tally([{ ...record(), reason }])).toEqual(INVALID);
    }
  });

  it('a reserved key in place of or beside a field returns unknown', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const { reason, ...three } = record();
      const swapped: unknown = JSON.parse(`{"${key}":"x",${JSON.stringify(three).slice(1)}`);
      const added: unknown = JSON.parse(`{"${key}":"x",${JSON.stringify({ ...three, reason }).slice(1)}`);
      expect(tally([swapped])).toEqual(INVALID);
      expect(tally([added])).toEqual(INVALID);
    }
  });

  it('a throwing getter returns unknown without running it', () => {
    let reads = 0;
    const hostile = Object.defineProperty(record(), 'verdict', {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error('read');
      },
    });
    expect(tally([hostile])).toEqual(INVALID);
    expect(reads).toBe(0);
  });

  it('a Proxy list returns unknown', () => {
    const result = tally(new Proxy([record(), record()], {}));
    expect(result).toEqual(INVALID);
    expect(result).not.toHaveProperty('counts');
  });

  it('a Proxy record returns unknown', () => {
    expect(tally([new Proxy(record(), {})])).toEqual(INVALID);
  });

  it('a list of 4096 records is counted and one more returns unknown', () => {
    const full = Array.from({ length: 4096 }, () => record());
    expect(tally(full)).toEqual({ outcome: 'reported', counts: { ...ZEROS, ready: 4096 } });
    expect(tally([...full, record()])).toEqual(INVALID);
  });

  it('a missing detector returns unknown', () => {
    expect(tallyAdmissionVerdicts([record()])).toEqual(INVALID);
  });
});

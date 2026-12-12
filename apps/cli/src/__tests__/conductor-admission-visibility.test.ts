/**
 * Admission refusals name their reason and pending dependencies on stdout and stderr (CVIS1a):
 * the closed reason code, validated work-order id tokens, and closed overlap path codes in
 * place of raw untrusted paths. The three helpers are pure, so these tests call them directly.
 */

import { describe, expect, it } from 'vitest';

import { formatAdmissionNoCapacityLog, sanitizeAdmissionBlockersForOutput } from '../conductor.js';

const RUN_A = 'run-01JB0000000000000000000001';
const ATT_A = 'attempt-01JB000000000000000000001';
const tokenShaped = `gh${'p'}_${'a1B2'.repeat(8)}`;

function throwingGetter(target: Record<string, unknown>, key: string, counter: { n: number }): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      counter.n += 1;
      throw new Error('getter ran');
    },
  });
}

describe('sanitizeAdmissionBlockersForOutput: pendingDependencies', () => {
  it('keeps validated work-order id tokens in order and drops duplicates', () => {
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: [],
      attemptIds: [],
      pendingDependencies: ['wo-prereq-1', 'wo-prereq-2', 'wo-prereq-1'],
    });
    expect(out?.pendingDependencies).toEqual(['wo-prereq-1', 'wo-prereq-2']);
  });

  it('drops whitespace, slash, control-char, over-long, non-string and credential-shaped entries', () => {
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: [],
      attemptIds: [],
      pendingDependencies: ['ok-1', 'has space', 'a/b', 'ctl\u001b[31m', 'x'.repeat(121), 7, null, tokenShaped, '-leading'],
    });
    expect(out?.pendingDependencies).toEqual(['ok-1']);
  });

  it('emits pendingDependencyCount, not a null or empty list, when every pending id fails validation', () => {
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: [],
      attemptIds: [],
      pendingDependencies: ['has space', 'a/b'],
    });
    expect(out).toEqual({ runIds: [], attemptIds: [], pendingDependencyCount: 2 });
  });

  it('drops pendingDependencies when it is non-array, sparse, or over-long', () => {
    const sparse = new Array<string>(2);
    sparse[0] = 'wo-1';
    const lying = { length: 1_000_000_000, 0: 'wo-1' };
    for (const bad of ['wo-1', sparse, lying, new Array<string>(10_001).fill('wo-1'), 5, null]) {
      const out = sanitizeAdmissionBlockersForOutput({ runIds: [], attemptIds: [], pendingDependencies: bad });
      expect(out, String(bad)).toEqual({ runIds: [], attemptIds: [] });
    }
  });
});

describe('sparse blocker lists', () => {
  it('omits runIds, attemptIds and unreadable when the array has a hole, never reading around it', () => {
    const sparse = (first: string): string[] => {
      const list = new Array<string>(3);
      list[0] = first;
      list[2] = 'other';
      return list;
    };
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: sparse(RUN_A),
      attemptIds: sparse(ATT_A),
      unreadable: sparse('wo-1'),
    });
    expect(out).toEqual({ runIds: [], attemptIds: [] });
    expect(formatAdmissionNoCapacityLog({ runIds: sparse(RUN_A), attemptIds: [], overlaps: [] })).toBeNull();
  });
});

describe('sparse overlaps', () => {
  it('omits overlaps when the array has a hole, never reading the entries around it', () => {
    const sparse = new Array<unknown>(3);
    sparse[0] = { kind: 'run', id: RUN_A, path: 'p' };
    sparse[2] = { kind: 'attempt', id: ATT_A, path: 'q' };
    expect(sanitizeAdmissionBlockersForOutput({ runIds: [RUN_A], attemptIds: [], overlaps: sparse })).toEqual({
      runIds: [RUN_A],
      attemptIds: [],
    });
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], overlaps: sparse })).toBe(
      `blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`,
    );
  });
});

describe('sanitizeAdmissionBlockersForOutput: overlaps', () => {
  it('maps overlap entries to closed path codes and never echoes raw paths', () => {
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: [RUN_A],
      attemptIds: [],
      overlaps: [
        { kind: 'run', id: RUN_A, path: '(whole work order)' },
        { kind: 'run', id: RUN_A, path: 'packages/secret/src' },
        { kind: 'attempt', id: ATT_A, path: tokenShaped },
      ],
    });
    expect(out?.overlaps).toEqual([
      { kind: 'run', id: RUN_A, path: 'whole-work-order' },
      { kind: 'run', id: RUN_A, path: 'path-overlap' },
      { kind: 'attempt', id: ATT_A, path: 'path-overlap' },
    ]);
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(JSON.stringify(out)).not.toContain(tokenShaped);
  });

  it('drops overlap entries with an invalid kind or an invalid id', () => {
    const out = sanitizeAdmissionBlockersForOutput({
      runIds: [],
      attemptIds: [],
      overlaps: [
        { kind: 'bad', id: RUN_A, path: 'p' },
        { kind: 'run', id: 'has space', path: 'p' },
        { kind: 'run', id: tokenShaped, path: 'p' },
        { kind: 'run', id: RUN_A, path: 'p' },
      ],
    });
    expect(out?.overlaps).toEqual([{ kind: 'run', id: RUN_A, path: 'path-overlap' }]);
  });
});

describe('admission blockers refuse hostile input', () => {
  it('returns undefined for null, undefined, non-object, array, and Proxy blockedBy', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const bad of [null, undefined, 7, 'x', [], revoked.proxy]) {
      expect(sanitizeAdmissionBlockersForOutput(bad)).toBeUndefined();
      expect(formatAdmissionNoCapacityLog(bad)).toBeNull();
    }
  });

  it('never invokes a throwing getter on pendingDependencies, overlaps or an array index', () => {
    const counter = { n: 0 };
    const source: Record<string, unknown> = { runIds: [RUN_A], attemptIds: [] };
    throwingGetter(source, 'pendingDependencies', counter);
    throwingGetter(source, 'overlaps', counter);
    const indexed: unknown[] = [];
    throwingGetter(indexed as unknown as Record<string, unknown>, '0', counter);
    const withIndex = { runIds: [], attemptIds: [], pendingDependencies: indexed };
    expect(sanitizeAdmissionBlockersForOutput(source)).toEqual({ runIds: [RUN_A], attemptIds: [] });
    expect(sanitizeAdmissionBlockersForOutput(withIndex)).toEqual({ runIds: [], attemptIds: [] });
    expect(formatAdmissionNoCapacityLog(source)).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`);
    expect(counter.n).toBe(0);
  });

  it('refuses a Proxy as blockedBy, a nested array or an overlap entry before any trap runs', () => {
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get() { traps += 1; throw new Error('trap'); },
      getOwnPropertyDescriptor() { traps += 1; throw new Error('trap'); },
      getPrototypeOf() { traps += 1; throw new Error('trap'); },
      has() { traps += 1; throw new Error('trap'); },
      ownKeys() { traps += 1; throw new Error('trap'); },
    };
    const valid = { runIds: [RUN_A], attemptIds: [], pendingDependencies: ['wo-1'] };
    const whole = new Proxy(valid, handler);
    expect(sanitizeAdmissionBlockersForOutput(whole)).toBeUndefined();
    expect(formatAdmissionNoCapacityLog(whole)).toBeNull();
    const nested = {
      runIds: new Proxy([RUN_A], handler),
      attemptIds: new Proxy([ATT_A], handler),
      pendingDependencies: new Proxy(['wo-1'], handler),
      overlaps: new Proxy([{ kind: 'run', id: RUN_A, path: 'p' }], handler),
    };
    expect(sanitizeAdmissionBlockersForOutput(nested)).toEqual({ runIds: [], attemptIds: [] });
    expect(formatAdmissionNoCapacityLog(nested)).toBeNull();
    const entry = { runIds: [RUN_A], attemptIds: [], overlaps: [new Proxy({ kind: 'run', id: RUN_A, path: 'p' }, handler)] };
    expect(sanitizeAdmissionBlockersForOutput(entry)?.overlaps).toEqual([]);
    expect(traps).toBe(0);
  });

  it('ignores prototype-polluting keys and assigns nothing onto Object.prototype', () => {
    const source = JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"prototype":2,"runIds":[],"attemptIds":[]}') as unknown;
    const out = sanitizeAdmissionBlockersForOutput(source);
    expect(out).toEqual({ runIds: [], attemptIds: [] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('formatAdmissionNoCapacityLog: pending dependencies and closed codes', () => {
  it('emits one bounded line naming pending dependencies when no run, attempt or unreadable blocks', () => {
    const line = formatAdmissionNoCapacityLog({
      runIds: [],
      attemptIds: [],
      pendingDependencies: ['wo-1', 'wo-2', 'wo-3', 'wo-4', 'wo-5', 'wo-6', 'wo-7'],
    });
    expect(line).toBe(
      'blocked by 0 run(s) and 0 reservation(s); pending dependencies: wo-1, wo-2, wo-3, wo-4, wo-5, +2 more',
    );
  });

  it('counts every valid unique pending id in +N more, past the 64 kept for stdout', () => {
    const ids = Array.from({ length: 70 }, (_, index) => `wo-${index}`);
    const line = formatAdmissionNoCapacityLog({ runIds: [], attemptIds: [], pendingDependencies: [...ids, 'wo-0', 'bad id'] });
    expect(line).toBe('blocked by 0 run(s) and 0 reservation(s); pending dependencies: wo-0, wo-1, wo-2, wo-3, wo-4, +65 more');
    expect(sanitizeAdmissionBlockersForOutput({ runIds: [], attemptIds: [], pendingDependencies: ids })?.pendingDependencies).toHaveLength(64);
  });

  it('returns null when only invalid pending ids remain and no run or reservation blocks', () => {
    expect(formatAdmissionNoCapacityLog({ runIds: [], attemptIds: [], pendingDependencies: ['a b', 'c/d'] })).toBeNull();
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], pendingDependencies: ['a b'] })).toBe(
      `blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`,
    );
  });

  it('uses closed overlap codes instead of raw paths', () => {
    const whole = formatAdmissionNoCapacityLog({
      runIds: [RUN_A],
      attemptIds: [],
      overlaps: [{ kind: 'run', id: RUN_A, path: '(whole work order)' }],
    });
    const raw = formatAdmissionNoCapacityLog({
      runIds: [RUN_A],
      attemptIds: [],
      overlaps: [{ kind: 'run', id: RUN_A, path: 'packages/a/src' }],
    });
    expect(whole).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A} (whole-work-order)`);
    expect(raw).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A} (path-overlap)`);
  });

  it('returns null when no valid blocker remains', () => {
    for (const source of [
      { runIds: [], attemptIds: [] },
      { runIds: [], attemptIds: [], pendingDependencies: [] },
      { runIds: [], attemptIds: [], pendingDependencies: 'x' },
      { runIds: [], attemptIds: [], pendingDependencies: new Array<string>(2) },
    ]) {
      expect(formatAdmissionNoCapacityLog(source)).toBeNull();
    }
  });
});

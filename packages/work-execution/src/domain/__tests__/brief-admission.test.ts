// The admission verdict of a brief, decided from five named check results.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { buildAdmissionRecord, decideBriefAdmission } from '../brief-admission.js';

const NAMES = ['intent', 'symbols', 'citations', 'depends', 'done'] as const;
const INVALID = { verdict: 'unknown', reason: 'invalid-input' };
const NO_CHECKS = { verdict: 'format', reason: 'no-checks' };
const BAD_RECORD = { ok: false, reason: 'invalid-input' };

function checks(overrides: Record<string, string> = {}): { name: string; verdict: string }[] {
  return NAMES.map((name) => ({ name, verdict: overrides[name] ?? 'ready' }));
}

function decide(input: unknown) {
  return decideBriefAdmission(input, types.isProxy);
}

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { digest: 'a'.repeat(64), base: 'b'.repeat(40), verdict: 'ready', reason: 'admitted', ...overrides };
}

function build(input: unknown) {
  return buildAdmissionRecord(input, types.isProxy);
}

/** A Proxy over `target` that counts every trap that runs. */
function countingProxy<T extends object>(target: T): { proxy: T; traps: () => number } {
  let count = 0;
  const handler = new Proxy<ProxyHandler<T>>({}, {
    get: (_unused, trap) => {
      count += 1;
      return Reflect.get(Reflect, trap);
    },
  });
  return { proxy: new Proxy(target, handler), traps: () => count };
}

describe('decideBriefAdmission', () => {
  it('a missing detector returns unknown', () => {
    let reads = 0;
    const input = Object.defineProperty({}, 'checks', {
      enumerable: true,
      get: () => {
        reads += 1;
        return checks();
      },
    });
    expect(decideBriefAdmission(input)).toEqual(INVALID);
    expect(reads).toBe(0);
    expect(decideBriefAdmission({ checks: checks() })).toEqual(INVALID);
    expect(decideBriefAdmission({ checks: checks() }, 'no' as never)).toEqual(INVALID);
  });

  it('a Proxy record returns unknown', () => {
    const outer = countingProxy({ checks: checks() });
    expect(decide(outer.proxy)).toEqual(INVALID);
    expect(outer.traps()).toBe(0);
    const list = countingProxy(checks());
    expect(decide({ checks: list.proxy })).toEqual(INVALID);
    expect(list.traps()).toBe(0);
  });

  it('an unknown check never returns ready', () => {
    for (const name of NAMES) {
      expect(decide({ checks: checks({ [name]: 'unknown' }) })).toEqual({ verdict: 'unknown', reason: 'check-unknown' });
    }
  });

  it('no checks returns format', () => {
    expect(decide({ checks: [] })).toEqual(NO_CHECKS);
    expect(decide({ checks: checks().slice(1) })).toEqual(NO_CHECKS);
    const repeatedInPlace = checks();
    repeatedInPlace[4] = { name: 'intent', verdict: 'ready' };
    expect(decide({ checks: repeatedInPlace })).toEqual(NO_CHECKS);
    expect(decide({ checks: [...checks(), { name: 'done', verdict: 'ready' }] })).toEqual(NO_CHECKS);
  });

  it('a verdict outside the six returns unknown', () => {
    for (const verdict of ['passed', 'READY', '', 'ready ']) {
      expect(decide({ checks: checks({ done: verdict }) })).toEqual(INVALID);
    }
  });

  it('a format check returns format', () => {
    expect(decide({ checks: checks({ symbols: 'format' }) })).toEqual({ verdict: 'format', reason: 'check-format' });
  });

  it('a needs-owner check returns needs-owner', () => {
    expect(decide({ checks: checks({ intent: 'needs-owner' }) })).toEqual({
      verdict: 'needs-owner',
      reason: 'check-needs-owner',
    });
  });

  it('a stale check returns stale-facts', () => {
    expect(decide({ checks: checks({ citations: 'stale-facts' }) })).toEqual({
      verdict: 'stale-facts',
      reason: 'check-stale',
    });
  });

  it('a done check returns done-evidence', () => {
    expect(decide({ checks: checks({ done: 'done-evidence' }) })).toEqual({
      verdict: 'done-evidence',
      reason: 'check-done',
    });
  });

  it('five ready checks return ready', () => {
    const result = decide({ checks: checks() });
    expect(result).toEqual({ verdict: 'ready', reason: 'admitted' });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('the stronger of two verdicts wins in either position', () => {
    const order = ['unknown', 'format', 'needs-owner', 'stale-facts', 'done-evidence'];
    order.forEach((stronger, index) => {
      for (const weaker of order.slice(index + 1)) {
        expect(decide({ checks: checks({ intent: stronger, done: weaker }) }).verdict).toBe(stronger);
        expect(decide({ checks: checks({ intent: weaker, done: stronger }) }).verdict).toBe(stronger);
      }
    });
  });

  it('an unknown check outranks an incomplete list, which outranks a format check', () => {
    expect(decide({ checks: [{ name: 'intent', verdict: 'unknown' }] }).reason).toBe('check-unknown');
    expect(decide({ checks: [{ name: 'intent', verdict: 'format' }] })).toEqual(NO_CHECKS);
  });

  it('the same input returns the same verdict', () => {
    const input = { checks: checks({ depends: 'stale-facts' }) };
    const before = structuredClone(input);
    const first = decide(input);
    expect(first).toEqual({ verdict: 'stale-facts', reason: 'check-stale' });
    expect(decide(input)).toEqual(first);
    expect(decide({ checks: [...input.checks].reverse() })).toEqual(first);
    expect(input).toEqual(before);
    expect(Object.isFrozen(input.checks)).toBe(false);
  });

  it('a misshapen or hostile input returns unknown without throwing', () => {
    const sparse = checks();
    delete sparse[2];
    const throwing = Object.defineProperty({}, 'checks', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const inputs: unknown[] = [
      null,
      undefined,
      7,
      'checks',
      [],
      {},
      throwing,
      revoked.proxy,
      { checks: 5 },
      { checks: { length: 5 } },
      { checks: { length: Number.MAX_SAFE_INTEGER } },
      { checks: new Array(2 ** 31) },
      { checks: sparse },
      { checks: [...checks(), ...checks()] },
      { checks: checks(), extra: true },
      { checks: checks(), constructor: 'x' },
      { checks: checks(), prototype: 'x' },
      JSON.parse(`{"__proto__":{"a":1},"checks":${JSON.stringify(checks())}}`),
      { checks: [...checks().slice(1), null] },
      { checks: [...checks().slice(1), { name: 'intent' }] },
      { checks: [...checks().slice(1), { name: 'intent', verdict: 'ready', note: 'x' }] },
      { checks: [...checks().slice(1), { name: 'other', verdict: 'ready' }] },
      { checks: [...checks().slice(1), { name: 1, verdict: 'ready' }] },
      { checks: [...checks().slice(1), { name: 'intent', verdict: 1 }] },
      { checks: [...checks().slice(1), JSON.parse('{"name":"intent","verdict":"ready","__proto__":{}}')] },
    ];
    for (const input of inputs) {
      expect(decide(input)).toEqual(INVALID);
    }
  });
});

describe('buildAdmissionRecord', () => {
  it('a well formed record is copied and frozen', () => {
    for (const base of ['b'.repeat(40), 'c'.repeat(64)]) {
      const input = record({ base, verdict: 'stale-facts', reason: 'check-stale' });
      const result = build(input);
      expect(result).toEqual({ ok: true, record: input });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result.ok && Object.isFrozen(result.record)).toBe(true);
      expect(result.ok && result.record !== (input as unknown)).toBe(true);
    }
  });

  it('a bad digest is not a record', () => {
    for (const digest of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(63)}\n`, 1, null]) {
      expect(build(record({ digest }))).toEqual(BAD_RECORD);
    }
  });

  it('a bad base, verdict or reason is not a record', () => {
    const bad = [
      { base: 'b'.repeat(39) },
      { base: 'b'.repeat(41) },
      { base: 'b'.repeat(63) },
      { base: 'b'.repeat(65) },
      { base: 'B'.repeat(40) },
      { base: 40 },
      { verdict: 'passed' },
      { verdict: 1 },
      { reason: 'because' },
      { reason: null },
    ];
    for (const overrides of bad) {
      expect(build(record(overrides))).toEqual(BAD_RECORD);
    }
  });

  it('only a verdict and reason pair the decider returns makes a record', () => {
    const pairs = [
      ['unknown', 'invalid-input'],
      ['unknown', 'check-unknown'],
      ['format', 'no-checks'],
      ['format', 'check-format'],
      ['needs-owner', 'check-needs-owner'],
      ['stale-facts', 'check-stale'],
      ['done-evidence', 'check-done'],
      ['ready', 'admitted'],
    ];
    const allowed = new Set(pairs.map((pair) => pair.join(' ')));
    for (const [verdict] of pairs) {
      for (const [, reason] of pairs) {
        expect(build(record({ verdict, reason })).ok).toBe(allowed.has(`${verdict} ${reason}`));
      }
    }
  });

  it('a misshapen or hostile input is not a record and does not throw', () => {
    const missing = record();
    delete missing.digest;
    const throwing = Object.defineProperty(record(), 'digest', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    const sparse: unknown[] = new Array(1);
    const counted = countingProxy(record());
    const inputs: unknown[] = [
      null,
      undefined,
      'record',
      [],
      sparse,
      { length: Number.MAX_SAFE_INTEGER },
      missing,
      record({ note: 'x' }),
      record({ prototype: 'x' }),
      record({ digest: sparse }),
      JSON.parse(`{"__proto__":{},${JSON.stringify(record()).slice(1)}`),
      throwing,
      counted.proxy,
    ];
    for (const input of inputs) {
      expect(build(input)).toEqual(BAD_RECORD);
    }
    expect(counted.traps()).toBe(0);
    expect(buildAdmissionRecord(record())).toEqual(BAD_RECORD);
  });
});

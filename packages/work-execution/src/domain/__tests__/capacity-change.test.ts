// WUO8: pure capacity-change notices between the capacity a plan assumed and the capacity now.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { detectCapacityChange } from '../capacity-change.js';

const INVALID = { ok: false, reason: 'invalid-input' } as const;

function host(name: string, eligible: boolean, maxLanes: number): Record<string, unknown> {
  return { name, eligible, maxLanes };
}

function capacityEnvelope(previous: readonly unknown[], current: readonly unknown[]): Record<string, unknown> {
  return { previous: { hosts: previous }, current: { hosts: current } };
}

function detect(input: unknown) {
  return detectCapacityChange(input, types.isProxy);
}

describe('detectCapacityChange', () => {
  it('reports a host that was drained and is now eligible as undrained', () => {
    const result = detect(capacityEnvelope([host('solstice', false, 6)], [host('solstice', true, 6)]));
    expect(result).toEqual({
      ok: true,
      change: {
        notices: [{ host: 'solstice', code: 'host-undrained', from: false, to: true }],
        slotsBefore: 0,
        slotsAfter: 6,
      },
    });
  });

  it('reports drained added removed and lane-count changes with exact codes', () => {
    const result = detect(
      capacityEnvelope(
        [host('delta', true, 2), host('alpha', true, 4), host('bravo', true, 8), host('charlie', true, 3)],
        [host('alpha', false, 4), host('bravo', true, 5), host('charlie', true, 3), host('echo', true, 1)],
      ),
    );
    expect(result).toEqual({
      ok: true,
      change: {
        notices: [
          { host: 'alpha', code: 'host-drained', from: true, to: false },
          { host: 'bravo', code: 'lanes-changed', from: 8, to: 5 },
          { host: 'delta', code: 'host-removed', from: 2, to: null },
          { host: 'echo', code: 'host-added', from: null, to: 1 },
        ],
        slotsBefore: 17,
        slotsAfter: 9,
      },
    });
    // An empty `previous.hosts` is no earlier plan, not a refusal: every current host is added.
    const withoutPlan = detect(capacityEnvelope([], [host('zulu', true, 2), host('alpha', false, 7)]));
    expect(withoutPlan).toEqual({
      ok: true,
      change: {
        notices: [
          { host: 'alpha', code: 'host-added', from: null, to: 7 },
          { host: 'zulu', code: 'host-added', from: null, to: 2 },
        ],
        slotsBefore: 0,
        slotsAfter: 2,
      },
    });
  });

  it('reports totals before and after over eligible hosts only', () => {
    const result = detect(
      capacityEnvelope(
        [host('a', true, 3), host('b', false, 10), host('c', true, 4)],
        [host('a', true, 3), host('b', false, 20), host('c', false, 4), host('d', true, 5)],
      ),
    );
    // `b` offers 10 and then 20 lanes but is eligible in neither snapshot: neither sum counts them.
    expect(result).toMatchObject({ ok: true, change: { slotsBefore: 7, slotsAfter: 8 } });
  });

  it('reports no notice when capacity is unchanged', () => {
    const hosts = [host('b', true, 4), host('a', false, 2)];
    const result = detect(capacityEnvelope(hosts, [host('a', false, 2), host('b', true, 4)]));
    expect(result).toEqual({ ok: true, change: { notices: [], slotsBefore: 4, slotsAfter: 4 } });
  });

  it('refuses malformed and adversarial inputs for capacity change without throwing or invoking getters', () => {
    const good = [host('a', true, 1)];
    let getterCalls = 0;
    const throwingHost = { name: 'a', eligible: true } as Record<string, unknown>;
    Object.defineProperty(throwingHost, 'maxLanes', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('the getter ran');
      },
    });
    const throwingHosts = { previous: {}, current: { hosts: good } } as Record<string, unknown>;
    Object.defineProperty(throwingHosts.previous, 'hosts', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return good;
      },
    });
    const sparse: unknown[] = [host('a', true, 1), host('b', true, 1)];
    delete sparse[1];
    const lyingLength = { length: 1, 0: host('a', true, 1) };
    const enormousLength = new Array<unknown>(2 ** 31);
    const pollutedEnvelope = (key: string): Record<string, unknown> =>
      Object.fromEntries([...Object.entries(capacityEnvelope(good, good)), [key, 1]]);
    const pollutedHost = (key: string): Record<string, unknown> =>
      Object.fromEntries([...Object.entries(host('a', true, 1)), [key, 1]]);
    const tooManyHosts = Array.from({ length: 65 }, (_, index) => host(`h${index}`, true, 1));

    const inputs: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['a string', 'previous'],
      ['an array envelope', [good, good]],
      ['a missing current', { previous: { hosts: good } }],
      ['an extra envelope key', { ...capacityEnvelope(good, good), extra: 1 }],
      ['a null snapshot', { previous: null, current: { hosts: good } }],
      ['an undefined snapshot', { previous: undefined, current: { hosts: good } }],
      ['a non-iterable where hosts is declared', { previous: { hosts: { 0: host('a', true, 1) } }, current: { hosts: good } }],
      ['a number where hosts is declared', { previous: { hosts: 3 }, current: { hosts: good } }],
      ['a string where hosts is declared', { previous: { hosts: 'a' }, current: { hosts: good } }],
      ['an array hole', capacityEnvelope(sparse, good)],
      ['a number where a name is declared', capacityEnvelope([host('a', true, 1), { ...host('b', true, 1), name: 7 }], good)],
      ['a string where an eligibility is declared', capacityEnvelope([{ ...host('a', true, 1), eligible: 'true' }], good)],
      ['a string where a lane count is declared', capacityEnvelope([{ ...host('a', true, 1), maxLanes: '4' }], good)],
      ['an empty name', capacityEnvelope([host('', true, 1)], good)],
      ['a missing lane count', capacityEnvelope([{ name: 'a', eligible: true }], good)],
      ['an extra host key', capacityEnvelope([{ ...host('a', true, 1), note: 'x' }], good)],
      ['a fractional lane count', capacityEnvelope([host('a', true, 1.5)], good)],
      ['a negative lane count', capacityEnvelope([host('a', true, -1)], good)],
      ['a lane count above 64', capacityEnvelope([host('a', true, 65)], good)],
      ['an infinite lane count', capacityEnvelope([host('a', true, Number.POSITIVE_INFINITY)], good)],
      ['a NaN lane count', capacityEnvelope([host('a', true, Number.NaN)], good)],
      ['a duplicate host name', capacityEnvelope([host('a', true, 1), host('a', false, 2)], good)],
      ['a duplicate host name in current', capacityEnvelope(good, [host('a', true, 1), host('a', true, 1)])],
      ['a throwing getter', capacityEnvelope([throwingHost], good)],
      ['a getter on hosts', throwingHosts],
      ['a Proxy host', capacityEnvelope([new Proxy(host('a', true, 1), {})], good)],
      ['a Proxy envelope', new Proxy(capacityEnvelope(good, good), {})],
      ['a Proxy hosts array', capacityEnvelope([new Proxy([host('a', true, 1)], {})], good)],
      ['an array-like with a lying length', { previous: { hosts: lyingLength }, current: { hosts: good } }],
      ['an array with an enormous length', { previous: { hosts: enormousLength }, current: { hosts: good } }],
      ['a __proto__ envelope key', pollutedEnvelope('__proto__')],
      ['a constructor envelope key', pollutedEnvelope('constructor')],
      ['a prototype envelope key', pollutedEnvelope('prototype')],
      ['a __proto__ host key', capacityEnvelope([pollutedHost('__proto__')], good)],
      ['a constructor host key', capacityEnvelope([pollutedHost('constructor')], good)],
      ['a prototype host key', capacityEnvelope([pollutedHost('prototype')], good)],
      ['more than 64 hosts', capacityEnvelope(tooManyHosts, good)],
      ['more than 64 hosts in current', capacityEnvelope(good, tooManyHosts)],
      ['a class instance', new (class Capacity {})()],
      ['a function', () => undefined],
    ];

    for (const [label, input] of inputs) {
      expect(detect(input), label).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
  });

  it('reports a drain over a lane-count change as one drain notice', () => {
    const result = detect(capacityEnvelope([host('alpha', true, 4)], [host('alpha', false, 9)]));
    expect(result).toEqual({
      ok: true,
      change: {
        notices: [{ host: 'alpha', code: 'host-drained', from: true, to: false }],
        slotsBefore: 4,
        slotsAfter: 0,
      },
    });
  });

  it('accepts the largest allowed snapshot of 64 hosts at 64 lanes', () => {
    const hosts = Array.from({ length: 64 }, (_, index) => host(`h${String(index).padStart(2, '0')}`, true, 64));
    const result = detect(capacityEnvelope(hosts, hosts));
    expect(result).toEqual({ ok: true, change: { notices: [], slotsBefore: 4096, slotsAfter: 4096 } });
  });

  it('counts an eligible host that offers no lane as no free slot', () => {
    const result = detect(capacityEnvelope([host('a', true, 0)], [host('a', true, 0)]));
    expect(result).toEqual({ ok: true, change: { notices: [], slotsBefore: 0, slotsAfter: 0 } });
  });

  it('refuses every input when no proxy detector is given', () => {
    const input = capacityEnvelope([host('a', true, 1)], [host('a', true, 1)]);
    expect(detectCapacityChange(input)).toEqual(INVALID);
  });

  it('does not change the input it reads', () => {
    const input = capacityEnvelope([host('a', true, 1)], [host('a', false, 1)]);
    const before = JSON.stringify(input);
    detect(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('keeps a host name that looks like a prototype key as an ordinary host', () => {
    const result = detect(capacityEnvelope([host('constructor', true, 1)], [host('__proto__', true, 1)]));
    expect(result).toEqual({
      ok: true,
      change: {
        notices: [
          { host: '__proto__', code: 'host-added', from: null, to: 1 },
          { host: 'constructor', code: 'host-removed', from: 1, to: null },
        ],
        slotsBefore: 1,
        slotsAfter: 1,
      },
    });
  });

  it('never echoes input text into a refusal', () => {
    const secret = 'secret-host-name';
    const result = detect(capacityEnvelope([{ name: secret, eligible: 'yes', maxLanes: 1 }], []));
    expect(result).toEqual(INVALID);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

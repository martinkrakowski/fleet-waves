// WUO8: pure capacity-change notices between the capacity a plan assumed and the capacity now.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { detectCapacityChange } from '../capacity-change.js';

const INVALID = { ok: false, reason: 'invalid-input' } as const;

function host(name: string, eligible: boolean, maxLanes: number): Record<string, unknown> {
  return { name, eligible, maxLanes };
}

function envelope(previous: unknown[], current: unknown[]): Record<string, unknown> {
  return { previous: { hosts: previous }, current: { hosts: current } };
}

function detect(input: unknown) {
  return detectCapacityChange(input, types.isProxy);
}

describe('detectCapacityChange', () => {
  it('reports a host that was drained and is now eligible as undrained', () => {
    const result = detect(envelope([host('solstice', false, 6)], [host('solstice', true, 6)]));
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
      envelope(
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
  });

  it('reports every current host as added when there was no earlier plan', () => {
    const result = detect(envelope([], [host('zulu', true, 2), host('alpha', false, 7)]));
    expect(result).toEqual({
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

  it('reports a drain over a lane-count change as one drain notice', () => {
    const result = detect(envelope([host('alpha', true, 4)], [host('alpha', false, 9)]));
    expect(result).toMatchObject({
      ok: true,
      change: { notices: [{ host: 'alpha', code: 'host-drained', from: true, to: false }] },
    });
  });

  it('reports totals before and after over eligible hosts only', () => {
    const result = detect(
      envelope(
        [host('a', true, 3), host('b', false, 10), host('c', true, 4)],
        [host('a', true, 3), host('b', false, 20), host('c', false, 4), host('d', true, 5)],
      ),
    );
    expect(result).toMatchObject({ ok: true, change: { slotsBefore: 7, slotsAfter: 8 } });
  });

  it('reports no notice when capacity is unchanged', () => {
    const hosts = [host('b', true, 4), host('a', false, 2)];
    const result = detect(envelope(hosts, [host('a', false, 2), host('b', true, 4)]));
    expect(result).toEqual({ ok: true, change: { notices: [], slotsBefore: 4, slotsAfter: 4 } });
  });

  it('does not change the input it reads', () => {
    const input = envelope([host('a', true, 1)], [host('a', false, 1)]);
    const before = JSON.stringify(input);
    detect(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('accepts the largest allowed snapshot of 64 hosts at 64 lanes', () => {
    const hosts = Array.from({ length: 64 }, (_, index) => host(`h${String(index).padStart(2, '0')}`, true, 64));
    const result = detect(envelope(hosts, hosts));
    expect(result).toEqual({ ok: true, change: { notices: [], slotsBefore: 4096, slotsAfter: 4096 } });
  });

  it('refuses malformed and adversarial inputs for capacity change without throwing or invoking getters', () => {
    const good = [host('a', true, 1)];
    let getterCalls = 0;
    const throwingGetter = { name: 'a', eligible: true } as Record<string, unknown>;
    Object.defineProperty(throwingGetter, 'maxLanes', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter ran');
      },
    });
    const hostsGetter = { previous: {}, current: { hosts: good } } as Record<string, unknown>;
    Object.defineProperty(hostsGetter.previous, 'hosts', {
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
    const proxiedHost = new Proxy(host('a', true, 1), {});
    const proxiedEnvelope = new Proxy(envelope(good, good), {});
    const proxiedHosts = new Proxy([host('a', true, 1)], {});
    const polluted = (key: string): Record<string, unknown> =>
      Object.fromEntries([...Object.entries(envelope(good, good)), [key, 1]]);
    const pollutedHost = (key: string): Record<string, unknown> =>
      Object.fromEntries([...Object.entries(host('a', true, 1)), [key, 1]]);
    const tooMany = Array.from({ length: 65 }, (_, index) => host(`h${index}`, true, 1));

    const inputs: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['a string', 'previous'],
      ['an array envelope', [good, good]],
      ['missing current', { previous: { hosts: good } }],
      ['extra envelope key', { ...envelope(good, good), extra: 1 }],
      ['a null snapshot', { previous: null, current: { hosts: good } }],
      ['a non-iterable where hosts is declared', { previous: { hosts: { 0: host('a', true, 1) } }, current: { hosts: good } }],
      ['a number where hosts is declared', { previous: { hosts: 3 }, current: { hosts: good } }],
      ['a string where hosts is declared', { previous: { hosts: 'a' }, current: { hosts: good } }],
      ['an array hole', envelope(sparse, good)],
      ['a number name', envelope([host('a', true, 1), { ...host('b', true, 1), name: 7 }], good)],
      ['a string eligible', envelope([{ ...host('a', true, 1), eligible: 'true' }], good)],
      ['a string maxLanes', envelope([{ ...host('a', true, 1), maxLanes: '4' }], good)],
      ['an empty name', envelope([host('', true, 1)], good)],
      ['a missing maxLanes', envelope([{ name: 'a', eligible: true }], good)],
      ['an extra host key', envelope([{ ...host('a', true, 1), note: 'x' }], good)],
      ['a fractional maxLanes', envelope([host('a', true, 1.5)], good)],
      ['a negative maxLanes', envelope([host('a', true, -1)], good)],
      ['a maxLanes above 64', envelope([host('a', true, 65)], good)],
      ['a non-finite maxLanes', envelope([host('a', true, Number.POSITIVE_INFINITY)], good)],
      ['a NaN maxLanes', envelope([host('a', true, Number.NaN)], good)],
      ['a duplicate host name', envelope([host('a', true, 1), host('a', false, 2)], good)],
      ['a duplicate host name in current', envelope(good, [host('a', true, 1), host('a', true, 1)])],
      ['a throwing getter', envelope([throwingGetter], good)],
      ['a getter on hosts', hostsGetter],
      ['a Proxy host', envelope([proxiedHost], good)],
      ['a Proxy envelope', proxiedEnvelope],
      ['a Proxy hosts array', envelope(proxiedHosts, good)],
      ['an array-like with a lying length', { previous: { hosts: lyingLength }, current: { hosts: good } }],
      ['an array with an enormous length', { previous: { hosts: enormousLength }, current: { hosts: good } }],
      ['a __proto__ envelope key', polluted('__proto__')],
      ['a constructor envelope key', polluted('constructor')],
      ['a prototype envelope key', polluted('prototype')],
      ['a __proto__ host key', envelope([pollutedHost('__proto__')], good)],
      ['a constructor host key', envelope([pollutedHost('constructor')], good)],
      ['a prototype host key', envelope([pollutedHost('prototype')], good)],
      ['more than 64 hosts', envelope(tooMany, good)],
      ['more than 64 hosts in current', envelope(good, tooMany)],
      ['a class instance', new (class Capacity {})()],
      ['a function', () => undefined],
      ['an undefined snapshot', { previous: undefined, current: { hosts: good } }],
    ];

    for (const [label, input] of inputs) {
      expect(detect(input), label).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
  });

  it('refuses every input when no proxy detector is given', () => {
    const input = envelope([host('a', true, 1)], [host('a', true, 1)]);
    expect(detectCapacityChange(input)).toEqual(INVALID);
  });

  it('never echoes input text into a refusal', () => {
    const secret = 'secret-host-name';
    const result = detect(envelope([{ name: secret, eligible: 'yes', maxLanes: 1 }], []));
    expect(result).toEqual(INVALID);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('keeps host names that look like prototype keys as ordinary hosts', () => {
    const result = detect(envelope([host('constructor', true, 1)], [host('__proto__', true, 1)]));
    expect(result).toMatchObject({
      ok: true,
      change: {
        notices: [
          { host: '__proto__', code: 'host-added', from: null, to: 1 },
          { host: 'constructor', code: 'host-removed', from: 1, to: null },
        ],
      },
    });
  });
});

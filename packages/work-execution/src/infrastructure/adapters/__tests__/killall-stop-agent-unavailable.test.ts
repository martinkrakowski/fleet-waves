// Lane WE1T: KillallStopAgentUnavailableAdapter has no live stop transport, so
// stop always answers the named `unavailable` result. These tests keep that
// named-result contract and prove hostile inputs are ignored without any
// property read, getter call or Proxy trap firing.

import { describe, expect, it } from 'vitest';

import { KillallStopAgentUnavailableAdapter } from '../KillallStopAgentUnavailableAdapter.adapter.js';

const unavailableResult = { ok: false, reason: 'unavailable' } as const;

/** An object whose every own key is an enumerable getter that throws if read. */
function objectWithThrowingGetters(keys: string[]): Record<string, unknown> {
  const target: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        throw new Error(`getter for ${key} must never be read`);
      },
    });
  }
  return target;
}

/** A Proxy whose every trap throws, so any trap invocation fails the test. */
function throwingProxy(): unknown {
  return new Proxy({}, {
    get() {
      throw new Error('proxy get trap must never run');
    },
    has() {
      throw new Error('proxy has trap must never run');
    },
    ownKeys() {
      throw new Error('proxy ownKeys trap must never run');
    },
  });
}

describe('KillallStopAgentUnavailableAdapter.stop', () => {
  it('returns unavailable without echoing haltedAtIso', async () => {
    const adapter = new KillallStopAgentUnavailableAdapter();
    const result = await adapter.stop({ haltedAtIso: '2026-11-30T00:00:00Z' });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(Object.keys(result).sort()).toEqual(['ok', 'reason']);
    expect('haltedAtIso' in result).toBe(false);
  });

  it('ignores malformed inputs without invoking getters or proxy traps', async () => {
    const adapter = new KillallStopAgentUnavailableAdapter();
    const hostileCases: ReadonlyArray<{ label: string; input: unknown }> = [
      { label: 'null', input: null },
      { label: 'undefined', input: undefined },
      { label: 'number primitive', input: 42 },
      { label: 'string primitive', input: 'bad' },
      { label: 'boolean primitive', input: true },
      { label: 'non-iterable object', input: {} },
      { label: 'array with holes', input: new Array(2) },
      { label: 'array-like object', input: { length: 2, 0: 'a' } },
      { label: 'enormous length', input: { length: 1e9 } },
      { label: 'own __proto__ key', input: JSON.parse('{"__proto__":{}}') },
      { label: 'constructor and prototype keys', input: { constructor: {}, prototype: {} } },
      { label: 'throwing getter', input: objectWithThrowingGetters(['haltedAtIso']) },
      { label: 'throwing proxy', input: throwingProxy() },
    ];

    for (const { label, input } of hostileCases) {
      const result = await adapter.stop(input as { readonly haltedAtIso: string });
      expect(result, label).toEqual(unavailableResult);
      expect(Object.keys(result as unknown as Record<string, unknown>), label).toEqual(['ok', 'reason']);
    }
  });
});

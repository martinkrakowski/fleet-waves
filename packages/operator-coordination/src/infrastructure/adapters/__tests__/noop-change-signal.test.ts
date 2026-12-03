// Lane WE1T: NoopChangeSignalAdapter (operator-coordination) is the in-process
// no-op ChangeSignalPort: emit must return undefined, never throw, never mutate
// its input, and ignore hostile inputs without any property read, getter call
// or Proxy trap firing. No I/O of any kind.

import { describe, expect, it } from 'vitest';

import type { ChangeSignal } from '../../../application/ports/out/ChangeSignalPort.out-port.js';
import { NoopChangeSignalAdapter } from '../NoopChangeSignalAdapter.adapter.js';

function makeSignal(overrides: Partial<ChangeSignal> = {}): ChangeSignal {
  return {
    kind: 'question',
    id: 'question-1',
    stateFile: null,
    before: null,
    written: null,
    ...overrides,
  };
}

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

describe('NoopChangeSignalAdapter.emit', () => {
  it('returns undefined for a valid signal without side effects', () => {
    const adapter = new NoopChangeSignalAdapter();
    const signal = makeSignal();

    const returned = adapter.emit(signal);

    expect(returned).toBeUndefined();
    // The input object is left exactly as built.
    expect(signal).toEqual(makeSignal());
  });

  it('ignores malformed inputs without invoking getters or proxy traps', () => {
    const adapter = new NoopChangeSignalAdapter();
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
      { label: 'throwing getter on kind and id', input: objectWithThrowingGetters(['kind', 'id']) },
      { label: 'throwing proxy', input: throwingProxy() },
    ];

    for (const { label, input } of hostileCases) {
      expect(adapter.emit(input as ChangeSignal), label).toBeUndefined();
    }
  });
});

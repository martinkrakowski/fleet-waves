// WUO11: pure park-loop and seat-quality suggestions for the suggest-only work-unit optimizer.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { suggestSeatActions } from '../seat-quality-suggestions.js';
import { UNIT_INVENTORY_MAX_UNITS } from '../unit-inventory.js';

const INVALID = { ok: false, reason: 'invalid-input' };

function unit(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    repository: 'fleet-v2',
    ownedPaths: [`packages/${id}/src/`],
    dependsOn: [],
    tier: 1,
    venue: 'fleet-v2',
    seatHints: [],
    status: 'queued',
    briefFile: `briefs/${id}.md`,
    ...overrides,
  };
}

function historyEntry(unitId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { unitId, parkCount: 0, noOpFixes: [], ...overrides };
}

function envelope(units: unknown, history: unknown, criticalPath: unknown): Record<string, unknown> {
  return { units, history, criticalPath };
}

const units = [unit('a'), unit('b'), unit('c')];

describe('seat-quality suggestions', () => {
  it('suggests a split for a unit parked three or more times', () => {
    const input = envelope(units, [historyEntry('a', { parkCount: 3 })], []);
    expect(suggestSeatActions(input, types.isProxy)).toEqual({
      ok: true,
      suggestions: [{ unitId: 'a', action: 'split', reason: 'park-loop' }],
    });
  });

  it('does not suggest a split at two parks', () => {
    const input = envelope(units, [historyEntry('a', { parkCount: 2 })], []);
    expect(suggestSeatActions(input, types.isProxy)).toEqual({ ok: true, suggestions: [] });
  });

  it('suggests a stronger seat after repeated no-op fixes by one seat and names the seat', () => {
    const input = envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 'glm-seat', count: 2 }] })], []);
    expect(suggestSeatActions(input, types.isProxy)).toEqual({
      ok: true,
      suggestions: [{ unitId: 'a', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'glm-seat' }],
    });
  });

  it('does not suggest a stronger seat at one no-op fix', () => {
    const input = envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 'glm-seat', count: 1 }] })], []);
    expect(suggestSeatActions(input, types.isProxy)).toEqual({ ok: true, suggestions: [] });
  });

  it('adds the sonnet-first hint only for critical-path units', () => {
    const critical = envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 'glm-seat', count: 2 }] })], ['a']);
    expect(suggestSeatActions(critical, types.isProxy)).toEqual({
      ok: true,
      suggestions: [
        { unitId: 'a', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'glm-seat', hint: 'sonnet-first' },
      ],
    });
    const nonCritical = envelope(units, [historyEntry('b', { noOpFixes: [{ seat: 'glm-seat', count: 2 }] })], ['a']);
    expect(suggestSeatActions(nonCritical, types.isProxy)).toEqual({
      ok: true,
      suggestions: [{ unitId: 'b', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'glm-seat' }],
    });
  });

  it('gives both suggestions for a unit that qualifies for both, split first', () => {
    const input = envelope(
      units,
      [historyEntry('a', { parkCount: 4, noOpFixes: [{ seat: 'glm-seat', count: 3 }] })],
      ['a'],
    );
    expect(suggestSeatActions(input, types.isProxy)).toEqual({
      ok: true,
      suggestions: [
        { unitId: 'a', action: 'split', reason: 'park-loop' },
        { unitId: 'a', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'glm-seat', hint: 'sonnet-first' },
      ],
    });
  });

  it('sorts suggestions by unitId, split before route-stronger-seat, then seat', () => {
    const input = envelope(
      [unit('b'), unit('a')],
      [
        historyEntry('b', { parkCount: 3, noOpFixes: [{ seat: 'zeta', count: 2 }, { seat: 'alpha', count: 2 }] }),
        historyEntry('a', { noOpFixes: [{ seat: 'mid', count: 2 }] }),
      ],
      [],
    );
    expect(suggestSeatActions(input, types.isProxy)).toEqual({
      ok: true,
      suggestions: [
        { unitId: 'a', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'mid' },
        { unitId: 'b', action: 'split', reason: 'park-loop' },
        { unitId: 'b', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'alpha' },
        { unitId: 'b', action: 'route-stronger-seat', reason: 'repeated-no-op-fixes', seat: 'zeta' },
      ],
    });
  });

  it('skips merged units and units without history', () => {
    const input = envelope(
      [unit('a', { status: 'merged' }), unit('b'), unit('c')],
      [historyEntry('a', { parkCount: 5 }), historyEntry('c', { parkCount: 2 })],
      [],
    );
    expect(suggestSeatActions(input, types.isProxy)).toEqual({ ok: true, suggestions: [] });
  });

  it('refuses malformed and adversarial inputs for seat-quality suggestions without throwing or invoking getters', () => {
    const goodUnit = unit('a');
    let getterRuns = 0;
    const throwingGetter = (): unknown => {
      getterRuns += 1;
      throw new Error('getter must never run');
    };

    const sparseHistory = (): unknown[] => {
      const items: unknown[] = [historyEntry('a', { parkCount: 3 })];
      items[10] = historyEntry('a');
      return items;
    };

    const withThrowingGetter = (target: Record<string, unknown>, key: string): Record<string, unknown> => {
      Object.defineProperty(target, key, {
        enumerable: true,
        get: () => {
          getterRuns += 1;
          throw new Error('getter must never run');
        },
      });
      return target;
    };

    const cases: readonly [string, unknown][] = [
      ['null input', null],
      ['undefined input', undefined],
      ['non-object envelope', 42],
      ['non-iterable where an array is declared', envelope(units, 42, [])],
      ['non-iterable units', envelope(42, [], [])],
      ['non-iterable critical path', envelope(units, [], 'nope')],
      ['sparse array inside history', envelope(units, sparseHistory(), [])],
      ['wrong primitive type in a unit', envelope([unit('a', { tier: '1' })], [], [])],
      ['wrong primitive type in history', envelope(units, [historyEntry('a', { parkCount: '3' })], [])],
      ['hostile object with a throwing getter', withThrowingGetter(envelope(units, [historyEntry('a', { parkCount: 3 })], []), 'history')],
      ['array-like object with a lying length', envelope({ length: 3, 0: goodUnit }, [], [])],
      ['enormous array length', envelope(units, Array.from({ length: 600 }, () => historyEntry('a')), [])],
      ['prototype-polluting envelope key', { ...envelope(units, [], []), constructor: {} }],
      ['own __proto__ key', JSON.parse('{"__proto__":{},"units":[],"history":[],"criticalPath":[]}')],
      ['oversized units', envelope(Array.from({ length: UNIT_INVENTORY_MAX_UNITS + 1 }, () => unit('x')), [], [])],
      ['negative parkCount', envelope(units, [historyEntry('a', { parkCount: -1 })], [])],
      ['non-integer parkCount', envelope(units, [historyEntry('a', { parkCount: 1.5 })], [])],
      ['non-integer no-op fix count', envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 's', count: 0.5 }] })], [])],
      ['seat name longer than 64 characters', envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 's'.repeat(65), count: 2 }] })], [])],
      ['seat name with a control character', envelope(units, [historyEntry('a', { noOpFixes: [{ seat: 'seat\nname', count: 2 }] })], [])],
      ['history entry for an unknown unit', envelope(units, [historyEntry('zz-unknown', { parkCount: 3 })], [])],
      ['more than 16 seats in one entry', envelope(units, [historyEntry('a', { noOpFixes: Array.from({ length: 17 }, (_, i) => ({ seat: `seat-${i}`, count: 2 })) })], [])],
      ['proxy wrapping a valid-looking record', new Proxy(envelope(units, [historyEntry('a', { parkCount: 3 })], []), {})],
      ['proxy around the units array', envelope(new Proxy(units, {}), [], [])],
    ];

    for (const [label, input] of cases) {
      expect(() => suggestSeatActions(input, types.isProxy), label).not.toThrow();
      expect(suggestSeatActions(input, types.isProxy), label).toEqual(INVALID);
    }
    expect(suggestSeatActions(cases[0][1] as unknown, undefined), 'missing detector refuses null input').toEqual(INVALID);
    expect(
      suggestSeatActions(cases[0][1] as unknown, 'nope' as never),
      'non-function detector refuses null input',
    ).toEqual(INVALID);
    expect(suggestSeatActions(envelope(units, [], []), undefined), 'missing detector').toEqual(INVALID);
    expect(suggestSeatActions(envelope(units, [], []), 'nope' as never), 'non-function detector').toEqual(INVALID);

    const getterHostile = envelope(units, [historyEntry('a', { parkCount: 3 })], []);
    Object.defineProperty(getterHostile, 'history', { enumerable: true, get: throwingGetter });
    expect(suggestSeatActions(getterHostile, types.isProxy)).toEqual(INVALID);
    expect(getterRuns).toBe(0);

    const trapRuns = { get: 0, getOwnPropertyDescriptor: 0, ownKeys: 0 };
    const trapped = new Proxy(envelope(units, [historyEntry('a', { parkCount: 3 })], []), {
      get: () => {
        trapRuns.get += 1;
        throw new Error('trap');
      },
      getOwnPropertyDescriptor: () => {
        trapRuns.getOwnPropertyDescriptor += 1;
        throw new Error('trap');
      },
      ownKeys: () => {
        trapRuns.ownKeys += 1;
        throw new Error('trap');
      },
    });
    expect(suggestSeatActions(trapped, types.isProxy)).toEqual(INVALID);
    expect(trapRuns).toEqual({ get: 0, getOwnPropertyDescriptor: 0, ownKeys: 0 });
  });

  it('never mutates its input', () => {
    const input = envelope(units, [historyEntry('a', { parkCount: 3 })], ['a']);
    const before = JSON.stringify(input);
    const result = suggestSeatActions(input, types.isProxy);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
  });
});

// WUO5: pure stale and duplicate unit detection for the suggest-only work-unit optimizer.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  STALE_DETECTION_MAX_EVIDENCE,
  STALE_DETECTION_MAX_SPLITS,
  STALE_DETECTION_MAX_SPLIT_PARTS,
  detectStaleUnits,
} from '../stale-detection.js';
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

function evidence(unitId: string, source = 'pr-title'): Record<string, unknown> {
  return { unitId, source };
}

function envelope(
  units: readonly unknown[],
  mergedEvidence: readonly unknown[] = [],
  splits: readonly unknown[] = [],
): Record<string, unknown> {
  return { units, mergedEvidence, splits };
}

describe('stale unit detection', () => {
  it('flags an unmerged unit that has merged evidence as already merged', () => {
    const input = envelope(
      [unit('a', { status: 'queued' }), unit('b', { status: 'briefed' }), unit('c', { status: 'queued' })],
      [evidence('a', 'pr-title'), evidence('b', 'commit')],
    );
    const before = structuredCloneForTest(input);

    expect(detectStaleUnits(input, types.isProxy)).toEqual({
      ok: true,
      findings: [
        { unitId: 'a', code: 'already-merged', severity: 'close' },
        { unitId: 'b', code: 'already-merged', severity: 'close' },
      ],
    });
    expect(input).toEqual(before);

    // A unit that is already merged has nothing left to close, whatever the evidence says.
    expect(detectStaleUnits(envelope([unit('a', { status: 'merged' })], [evidence('a')]), types.isProxy)).toEqual({
      ok: true,
      findings: [],
    });
    // Repeated evidence for one unit yields one finding.
    expect(
      detectStaleUnits(envelope([unit('a')], [evidence('a', 'pr-title'), evidence('a', 'commit')]), types.isProxy),
    ).toEqual({ ok: true, findings: [{ unitId: 'a', code: 'already-merged', severity: 'close' }] });
  });

  it('flags an active run of a merged unit as a stop-severity duplicate', () => {
    const result = detectStaleUnits(
      envelope(
        [unit('fanout-1', { status: 'active' }), unit('agyseat-1', { status: 'parked' }), unit('plain', { status: 'queued' })],
        [evidence('fanout-1'), evidence('agyseat-1', 'commit'), evidence('plain')],
      ),
      types.isProxy,
    );

    expect(result).toEqual({
      ok: true,
      findings: [
        { unitId: 'agyseat-1', code: 'active-run-of-merged-unit', severity: 'stop' },
        { unitId: 'agyseat-1', code: 'already-merged', severity: 'close' },
        { unitId: 'fanout-1', code: 'active-run-of-merged-unit', severity: 'stop' },
        { unitId: 'fanout-1', code: 'already-merged', severity: 'close' },
        { unitId: 'plain', code: 'already-merged', severity: 'close' },
      ],
    });
    // Only a held run (active or parked) is a duplicate run; a queued or briefed unit is not.
    const held = result.ok ? result.findings.filter((finding) => finding.code === 'active-run-of-merged-unit') : [];
    expect(held.map((finding) => finding.unitId)).toEqual(['agyseat-1', 'fanout-1']);
  });

  it('flags a parent superseded by split parts only when every part exists', () => {
    const units = [unit('parent'), unit('part-1'), unit('part-2'), unit('other'), unit('other-1')];

    const complete = detectStaleUnits(
      envelope(units, [], [{ parent: 'parent', parts: ['part-1', 'part-2'] }]),
      types.isProxy,
    );
    expect(complete).toEqual({
      ok: true,
      findings: [{ unitId: 'parent', code: 'superseded-by-split', severity: 'close' }],
    });

    const partial = detectStaleUnits(
      envelope(units, [], [{ parent: 'other', parts: ['other-1', 'other-2'] }]),
      types.isProxy,
    );
    expect(partial).toEqual({ ok: true, findings: [] });

    // A parent that is not in the inventory is ignored, and a split is not reported twice.
    expect(
      detectStaleUnits(envelope(units, [], [{ parent: 'ghost', parts: ['part-1'] }]), types.isProxy),
    ).toEqual({ ok: true, findings: [] });
    expect(
      detectStaleUnits(
        envelope(
          units,
          [],
          [
            { parent: 'parent', parts: ['part-1'] },
            { parent: 'parent', parts: ['part-2'] },
          ],
        ),
        types.isProxy,
      ),
    ).toEqual({ ok: true, findings: [{ unitId: 'parent', code: 'superseded-by-split', severity: 'close' }] });

    // A parent that is already merged is still superseded when every part exists; its status does not hide the split.
    expect(
      detectStaleUnits(
        envelope(
          [unit('parent', { status: 'merged' }), unit('part-1'), unit('part-2')],
          [evidence('parent')],
          [{ parent: 'parent', parts: ['part-1', 'part-2'] }],
        ),
        types.isProxy,
      ),
    ).toEqual({ ok: true, findings: [{ unitId: 'parent', code: 'superseded-by-split', severity: 'close' }] });

    // A parent may carry several findings, each once, sorted by code.
    expect(
      detectStaleUnits(
        envelope(
          [unit('parent', { status: 'active' }), unit('part-1')],
          [evidence('parent')],
          [{ parent: 'parent', parts: ['part-1'] }],
        ),
        types.isProxy,
      ),
    ).toEqual({
      ok: true,
      findings: [
        { unitId: 'parent', code: 'active-run-of-merged-unit', severity: 'stop' },
        { unitId: 'parent', code: 'already-merged', severity: 'close' },
        { unitId: 'parent', code: 'superseded-by-split', severity: 'close' },
      ],
    });
  });

  it('reports nothing for units without evidence', () => {
    const units = [unit('a'), unit('b', { status: 'active' }), unit('c', { status: 'merged' })];

    expect(detectStaleUnits(envelope(units), types.isProxy)).toEqual({ ok: true, findings: [] });
    expect(detectStaleUnits(envelope([]), types.isProxy)).toEqual({ ok: true, findings: [] });
    // Evidence for a unit id that is not in the inventory is ignored, not an error and not a finding.
    expect(detectStaleUnits(envelope(units, [evidence('unknown-unit'), evidence('c')]), types.isProxy)).toEqual({
      ok: true,
      findings: [],
    });
  });

  it('refuses malformed and adversarial inputs for stale detection without throwing or invoking getters', () => {
    let getterCalls = 0;
    let trapCalls = 0;
    const countingHandler: ProxyHandler<object> = {
      get: () => {
        trapCalls += 1;
        return undefined;
      },
      getOwnPropertyDescriptor: () => {
        trapCalls += 1;
        return undefined;
      },
      ownKeys: () => {
        trapCalls += 1;
        return [];
      },
      getPrototypeOf: () => {
        trapCalls += 1;
        return null;
      },
      has: () => {
        trapCalls += 1;
        return false;
      },
    };
    const throwingGetter = {
      enumerable: true,
      configurable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('getter must never run');
      },
    };
    const withGetter = (target: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy = { ...target };
      Object.defineProperty(copy, key, throwingGetter);
      return copy;
    };
    const holes = (first: unknown): unknown[] => {
      const sparse = new Array<unknown>(2);
      sparse[0] = first;
      return sparse;
    };
    const polluted = (base: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy = { ...base };
      Object.defineProperty(copy, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      return copy;
    };
    const split = { parent: 'a', parts: ['b'] };
    const valid = (): Record<string, unknown> => envelope([unit('a'), unit('b')], [evidence('a')], [split]);
    const lyingLength = { length: 2 ** 32 - 1, 0: evidence('a') };
    const enormousSparse = new Array<unknown>(1_000_000);
    class NotPlain {
      units = [unit('a')];
      mergedEvidence = [];
      splits = [];
    }

    const cases: Array<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 5],
      ['string', 'units'],
      ['array envelope', [[unit('a')], [], []]],
      ['class instance envelope', new NotPlain()],
      ['missing mergedEvidence key', { units: [unit('a')], splits: [] }],
      ['missing splits key', { units: [unit('a')], mergedEvidence: [] }],
      ['extra envelope key', { ...valid(), extra: true }],
      ['units object where an array is declared', { ...valid(), units: { 0: unit('a'), length: 1 } }],
      ['units Set where an array is declared', { ...valid(), units: new Set([unit('a')]) }],
      ['mergedEvidence string where an array is declared', { ...valid(), mergedEvidence: 'a' }],
      ['mergedEvidence Set where an array is declared', { ...valid(), mergedEvidence: new Set([evidence('a')]) }],
      ['splits null where an array is declared', { ...valid(), splits: null }],
      ['parts string where an array is declared', envelope([unit('a')], [], [{ parent: 'a', parts: 'b' }])],
      ['sparse units array', { ...valid(), units: holes(unit('a')) }],
      ['sparse mergedEvidence array', { ...valid(), mergedEvidence: holes(evidence('a')) }],
      ['sparse splits array', { ...valid(), splits: holes(split) }],
      ['sparse parts array', envelope([unit('a'), unit('b')], [], [{ parent: 'a', parts: holes('b') }])],
      ['evidence unitId number', envelope([unit('a')], [{ unitId: 5, source: 'commit' }])],
      ['evidence unitId empty', envelope([unit('a')], [evidence('')])],
      ['evidence source number', envelope([unit('a')], [{ unitId: 'a', source: 1 }])],
      ['evidence source unknown', envelope([unit('a')], [{ unitId: 'a', source: 'issue' }])],
      ['evidence entry null', envelope([unit('a')], [null])],
      ['evidence entry string', envelope([unit('a')], ['a'])],
      ['evidence entry missing source', envelope([unit('a')], [{ unitId: 'a' }])],
      ['evidence entry extra key', envelope([unit('a')], [{ unitId: 'a', source: 'commit', extra: 1 }])],
      ['split parent number', envelope([unit('a')], [], [{ parent: 5, parts: ['b'] }])],
      ['split parent empty', envelope([unit('a')], [], [{ parent: '', parts: ['b'] }])],
      ['split part number', envelope([unit('a')], [], [{ parent: 'a', parts: [1] }])],
      ['split part empty', envelope([unit('a')], [], [{ parent: 'a', parts: [''] }])],
      ['split with no parts', envelope([unit('a')], [], [{ parent: 'a', parts: [] }])],
      ['split entry extra key', envelope([unit('a')], [], [{ parent: 'a', parts: ['b'], extra: 1 }])],
      ['split entry missing parts', envelope([unit('a')], [], [{ parent: 'a' }])],
      ['split parent listed as its own part', envelope([unit('a'), unit('b')], [], [{ parent: 'a', parts: ['b', 'a'] }])],
      ['unit id number', { ...valid(), units: [unit('a', { id: 5 })] }],
      ['unit status unknown', { ...valid(), units: [unit('a', { status: 'done' })] }],
      ['unit missing key', { ...valid(), units: [(() => { const copy = unit('a'); delete copy.briefFile; return copy; })()] }],
      ['duplicate unit id', { ...valid(), units: [unit('a'), unit('a')] }],
      ['throwing getter on the envelope', withGetter(valid(), 'splits')],
      ['throwing getter on a unit', { ...valid(), units: [withGetter(unit('a'), 'tier')] }],
      ['throwing getter on an evidence entry', envelope([unit('a')], [withGetter(evidence('a'), 'source')])],
      ['throwing getter on a split', envelope([unit('a')], [], [withGetter(split, 'parts')])],
      ['proxy envelope', new Proxy(valid(), countingHandler)],
      ['proxy units array', { ...valid(), units: new Proxy([unit('a')], countingHandler) }],
      ['proxy unit', { ...valid(), units: [new Proxy(unit('a'), countingHandler)] }],
      ['proxy mergedEvidence array', { ...valid(), mergedEvidence: new Proxy([evidence('a')], countingHandler) }],
      ['proxy evidence entry', envelope([unit('a')], [new Proxy(evidence('a'), countingHandler)])],
      ['proxy splits array', { ...valid(), splits: new Proxy([split], countingHandler) }],
      ['proxy split', envelope([unit('a')], [], [new Proxy(split, countingHandler)])],
      ['proxy parts array', envelope([unit('a')], [], [{ parent: 'a', parts: new Proxy(['b'], countingHandler) }])],
      ['mergedEvidence with a lying length', { ...valid(), mergedEvidence: lyingLength }],
      ['splits with a lying length', { ...valid(), splits: { length: 2 ** 32 - 1, 0: split } }],
      ['enormous sparse units array', { ...valid(), units: enormousSparse }],
      ['enormous sparse mergedEvidence array', { ...valid(), mergedEvidence: new Array<unknown>(1_000_000) }],
      ['__proto__ envelope key', polluted(valid(), '__proto__')],
      ['constructor envelope key', polluted(valid(), 'constructor')],
      ['prototype envelope key', polluted(valid(), 'prototype')],
      ['__proto__ evidence key', envelope([unit('a')], [polluted(evidence('a'), '__proto__')])],
      ['constructor evidence key', envelope([unit('a')], [polluted(evidence('a'), 'constructor')])],
      ['prototype split key', envelope([unit('a')], [], [polluted(split, 'prototype')])],
      ['__proto__ split key', envelope([unit('a')], [], [polluted(split, '__proto__')])],
      ['non-enumerable envelope key', (() => { const copy = valid(); Object.defineProperty(copy, 'hidden', { value: 1, enumerable: false }); return copy; })()],
      ['symbol envelope key', (() => { const copy = valid(); Object.defineProperty(copy, Symbol('k'), { value: 1, enumerable: true }); return copy; })()],
      [
        'too many units',
        {
          ...valid(),
          units: Array.from({ length: UNIT_INVENTORY_MAX_UNITS + 1 }, (_, index) => unit(`u${index}`, { ownedPaths: [] })),
        },
      ],
      [
        'too many evidence entries',
        { ...valid(), mergedEvidence: Array.from({ length: STALE_DETECTION_MAX_EVIDENCE + 1 }, () => evidence('a')) },
      ],
      [
        'too many splits',
        { ...valid(), splits: Array.from({ length: STALE_DETECTION_MAX_SPLITS + 1 }, () => split) },
      ],
      [
        'too many parts in a split',
        envelope(
          [unit('a')],
          [],
          [{ parent: 'a', parts: Array.from({ length: STALE_DETECTION_MAX_SPLIT_PARTS + 1 }, (_, index) => `p${index}`) }],
        ),
      ],
      ['too long evidence unit id', envelope([unit('a')], [evidence('x'.repeat(257))])],
      ['too deep nesting', envelope([unit('a')], [{ unitId: 'a', source: { nested: { deeper: { deepest: 1 } } } }])],
      [
        'too many nodes',
        envelope(
          Array.from({ length: 300 }, (_, index) =>
            unit(`n${index}`, { ownedPaths: [], dependsOn: Array.from({ length: 30 }, (_, i) => `d${i}`) }),
          ),
        ),
      ],
      ['function field', envelope([unit('a')], [{ unitId: 'a', source: () => 'commit' }])],
      ['bigint field', envelope([unit('a', { tier: 1n })])],
    ];

    // Positive controls: a constant refusal could not pass both halves.
    expect(detectStaleUnits(valid(), types.isProxy).ok).toBe(true);
    const atLimits = envelope(
      [unit('a'), unit('b')],
      Array.from({ length: STALE_DETECTION_MAX_EVIDENCE }, () => evidence('a')),
      [
        {
          parent: 'a',
          parts: Array.from({ length: STALE_DETECTION_MAX_SPLIT_PARTS }, (_, index) => (index === 0 ? 'b' : `p${index}`)),
        },
        ...Array.from({ length: STALE_DETECTION_MAX_SPLITS - 1 }, () => split),
      ],
    );
    expect(detectStaleUnits(atLimits, types.isProxy).ok).toBe(true);

    for (const [label, input] of cases) {
      expect(() => detectStaleUnits(input, types.isProxy), label).not.toThrow();
      expect(detectStaleUnits(input, types.isProxy), label).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);

    // A detector that is absent, not a function, or throws cannot vouch for anything.
    expect(detectStaleUnits(valid())).toEqual(INVALID);
    expect(detectStaleUnits(valid(), 'nope' as never)).toEqual(INVALID);
    expect(
      detectStaleUnits(valid(), () => {
        throw new Error('detector');
      }),
    ).toEqual(INVALID);
    expect(detectStaleUnits(new Proxy(valid(), countingHandler))).toEqual(INVALID);
    expect(trapCalls).toBe(0);
  });
});

function structuredCloneForTest(value: Record<string, unknown>): Record<string, unknown> {
  return {
    units: (value.units as Record<string, unknown>[]).map((entry) => ({ ...entry })),
    mergedEvidence: (value.mergedEvidence as Record<string, unknown>[]).map((entry) => ({ ...entry })),
    splits: (value.splits as Record<string, unknown>[]).map((entry) => ({ ...entry })),
  };
}

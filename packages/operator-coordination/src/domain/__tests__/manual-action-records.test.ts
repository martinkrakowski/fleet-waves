import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { parseManualActionRecord, summarizeManualActions } from '../manual-action-records.js';

const REFUSED = { ok: false, reason: 'invalid-input' };
const SINCE = '2026-03-01T00:00:00Z';
const UNTIL = '2026-04-01T00:00:00Z';
const FINDING_KINDS = ['forced-fix', 'verdict-reversed', 'finding-dismissed', 'manual-rescue'];

/** Assembled at runtime so this file holds no credential-shaped literal. */
function fakeSecretShape(): string {
  return `gh${'p_'}${'a'.repeat(30)}`;
}

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'action-1',
    recordedAtIso: '2026-03-10T12:00:00Z',
    actor: 'operator-1',
    kind: 'forced-fix',
    reasonCode: 'gate-red',
    runId: 'run-1',
    unitId: 'unit-1',
    findingId: 'finding-1',
    ruleStatus: 'candidate',
    ruleRef: null,
    ...overrides,
  };
}

function parse(input: unknown) {
  return parseManualActionRecord(input, types.isProxy);
}

function summarize(records: unknown, window: Record<string, unknown> = {}) {
  return summarizeManualActions({ records, sinceIso: SINCE, untilIso: UNTIL, ...window }, types.isProxy);
}

function without(key: string): Record<string, unknown> {
  const copy = record();
  delete copy[key];
  return copy;
}

/** A Proxy that records every trap that runs on it. */
function trappedProxy(target: object, ran: string[]): unknown {
  const handler = new Proxy({}, {
    get: (_unused, trap) => () => {
      ran.push(String(trap));
      throw new Error('trap ran');
    },
  });
  return new Proxy(target, handler);
}

function withGetter(target: object, key: string | number, ran: string[]): object {
  return Object.defineProperty(target, key, {
    enumerable: true,
    get: () => {
      ran.push(String(key));
      throw new Error('getter ran');
    },
  });
}

describe('manual action record', () => {
  it('parses a complete record and returns a frozen copy', () => {
    const input = record();
    const result = parse(input);
    expect(result).toEqual({ ok: true, record: record() });
    if (!result.ok) return;
    expect(result.record).not.toBe(input);
    expect(Object.isFrozen(result.record)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);

    const unplanned = record({
      kind: 'manual-action',
      recordedAtIso: '2028-02-29T23:59:59.999Z',
      runId: null,
      unitId: null,
      findingId: null,
      ruleStatus: 'linked',
      ruleRef: 'rule-1',
    });
    expect(parse(unplanned)).toEqual({ ok: true, record: unplanned });
  });

  it('refuses a record with a wrong key, id, date or kind', () => {
    const bad: unknown[] = [
      null,
      undefined,
      7,
      'record',
      [],
      [record()],
      without('ruleRef'),
      without('version'),
      { ...record(), extra: 1 },
      { ...without('actor'), Actor: 'operator-1' },
      record({ version: 2 }),
      record({ version: '1' }),
      record({ id: '' }),
      record({ id: '-leading' }),
      record({ id: 'a'.repeat(129) }),
      record({ id: 5 }),
      record({ actor: 'two words' }),
      record({ actor: null }),
      record({ runId: 'a/b' }),
      record({ unitId: '' }),
      record({ unitId: undefined }),
      record({ findingId: 3 }),
      record({ reasonCode: 'Gate-Red' }),
      record({ reasonCode: '1-red' }),
      record({ reasonCode: 'a'.repeat(65) }),
      record({ recordedAtIso: '2026-02-31T12:00:00Z' }),
      record({ recordedAtIso: '2026-02-29T12:00:00Z' }),
      record({ recordedAtIso: '2026-13-01T12:00:00Z' }),
      record({ recordedAtIso: '2026-03-10T24:00:00Z' }),
      record({ recordedAtIso: '2026-03-10T12:00:00' }),
      record({ recordedAtIso: '2026-03-10T12:00:00+01:00' }),
      record({ recordedAtIso: '2026-03-10T12:00:00.5Z' }),
      record({ recordedAtIso: '2026-03-10' }),
      record({ recordedAtIso: 1_770_000_000 }),
      record({ kind: 'merge' }),
      record({ ruleStatus: 'open' }),
      // A trailing line terminator is not part of any of these forms.
      ...['\n', '\r', '\u2028', '\u2029'].flatMap((end) => [
        record({ id: `action-1${end}` }),
        record({ reasonCode: `gate-red${end}` }),
        record({ recordedAtIso: `2026-03-10T12:00:00Z${end}` }),
      ]),
    ];
    expect(parse(record({ id: 'a'.repeat(128), reasonCode: 'a'.repeat(64) })).ok).toBe(true);
    for (const [index, input] of bad.entries()) {
      expect(parse(input), `case ${index}`).toEqual(REFUSED);
    }
  });

  it('refuses a missing finding id and a rule reference that disagrees with its status', () => {
    for (const kind of FINDING_KINDS) {
      expect(parse(record({ kind })).ok, kind).toBe(true);
      expect(parse(record({ kind, findingId: null })), kind).toEqual(REFUSED);
    }
    expect(parse(record({ kind: 'manual-action', findingId: null })).ok).toBe(true);

    expect(parse(record({ ruleStatus: 'linked', ruleRef: 'rule-1' })).ok).toBe(true);
    expect(parse(record({ ruleStatus: 'dismissed', ruleRef: null })).ok).toBe(true);
    expect(parse(record({ ruleStatus: 'linked', ruleRef: null }))).toEqual(REFUSED);
    expect(parse(record({ ruleStatus: 'linked', ruleRef: 'a b' }))).toEqual(REFUSED);
    expect(parse(record({ ruleStatus: 'candidate', ruleRef: 'rule-1' }))).toEqual(REFUSED);
    expect(parse(record({ ruleStatus: 'dismissed', ruleRef: 'rule-1' }))).toEqual(REFUSED);
  });

  it('refuses a getter, a proxy and reserved keys without running them', () => {
    const ran: string[] = [];
    const summaryInput = { records: [record()], sinceIso: SINCE, untilIso: UNTIL };
    const symbolKeyed = { ...record(), [Symbol('extra')]: 1 };
    const reserved = ['__proto__', 'constructor', 'prototype'].map((key) =>
      Object.defineProperty(record(), key, { enumerable: true, value: { polluted: true } }),
    );
    const badRecords: unknown[] = [
      withGetter(record(), 'actor', ran),
      trappedProxy(record(), ran),
      symbolKeyed,
      ...reserved,
    ];
    const badSummaries: unknown[] = [
      null,
      undefined,
      7,
      trappedProxy(summaryInput, ran),
      withGetter({ ...summaryInput }, 'records', ran),
      { ...summaryInput, records: trappedProxy([record()], ran) },
      { ...summaryInput, records: withGetter([record()], 0, ran) },
      ...badRecords.map((bad) => ({ ...summaryInput, records: [bad] })),
      ...['__proto__', 'constructor', 'prototype'].map((key) =>
        Object.defineProperty({ ...summaryInput }, key, { enumerable: true, value: {} }),
      ),
    ];

    expect(parse(record()).ok).toBe(true);
    expect(summarizeManualActions(summaryInput, types.isProxy).ok).toBe(true);
    for (const [index, input] of badRecords.entries()) {
      expect(parse(input), `record case ${index}`).toEqual(REFUSED);
    }
    for (const [index, input] of badSummaries.entries()) {
      expect(summarizeManualActions(input, types.isProxy), `summary case ${index}`).toEqual(REFUSED);
    }
    expect(ran).toEqual([]);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('refuses a secret-shaped field and echoes nothing', () => {
    const secret = fakeSecretShape();
    const fields = ['id', 'actor', 'reasonCode', 'runId', 'unitId', 'findingId', 'ruleRef'];
    for (const field of fields) {
      // `_` is outside the reason-code pattern, so that field takes a lowercase shape without it.
      const value = field === 'reasonCode' ? `sk-${'a'.repeat(30)}` : secret;
      const linked = field === 'ruleRef' ? { ruleStatus: 'linked' } : {};
      expect(parse(record({ ...linked, [field]: 'plain' })).ok, field).toBe(true);
      const input = record({ ...linked, [field]: value });
      // toStrictEqual on the whole result: no extra property can carry the value.
      expect(parse(input), field).toStrictEqual(REFUSED);
      expect(summarize([input]), field).toStrictEqual(REFUSED);
    }
  });
});

describe('manual action summary', () => {
  it('counts by kind and reason inside a half-open window', () => {
    const records = [
      record({ id: 'at-since', recordedAtIso: '2026-03-01T00:00:00.000Z', reasonCode: 'zeta' }),
      record({ id: 'inside', recordedAtIso: '2026-03-15T00:00:00Z', reasonCode: 'alpha' }),
      record({ id: 'last', recordedAtIso: '2026-03-31T23:59:59.999Z', kind: 'manual-rescue', reasonCode: 'zeta' }),
      record({ id: 'before', recordedAtIso: '2026-02-28T23:59:59.999Z', reasonCode: 'before-window' }),
      record({ id: 'at-until', recordedAtIso: '2026-04-01T00:00:00.000Z', reasonCode: 'at-end' }),
    ];
    expect(summarize(records)).toEqual({
      ok: true,
      total: 3,
      byKind: {
        'forced-fix': 2,
        'verdict-reversed': 0,
        'finding-dismissed': 0,
        'manual-rescue': 1,
        'manual-action': 0,
      },
      byReason: [
        { reasonCode: 'alpha', count: 1 },
        { reasonCode: 'zeta', count: 2 },
      ],
      openCandidates: ['at-since', 'inside', 'last'],
    });
    expect(summarize(records, { untilIso: SINCE })).toMatchObject({ ok: true, total: 0, byReason: [] });
  });

  it('lists open candidates oldest first', () => {
    const records = [
      record({ id: 'late', recordedAtIso: '2026-03-20T00:00:00Z' }),
      // As strings, ".000Z" sorts before "Z"; as instants these two are equal, so the id decides.
      record({ id: 'tie-b', recordedAtIso: '2026-03-10T00:00:00.000Z' }),
      record({ id: 'tie-a', recordedAtIso: '2026-03-10T00:00:00Z' }),
      record({ id: 'linked', recordedAtIso: '2026-03-02T00:00:00Z', ruleStatus: 'linked', ruleRef: 'rule-1' }),
      record({ id: 'dismissed', recordedAtIso: '2026-03-03T00:00:00Z', ruleStatus: 'dismissed' }),
      record({ id: 'early', recordedAtIso: '2026-03-05T00:00:00Z' }),
    ];
    expect(summarize(records)).toMatchObject({
      ok: true,
      total: 6,
      openCandidates: ['early', 'tie-a', 'tie-b', 'late'],
    });
  });

  it('refuses the whole summary for a bad list, a bad record or a duplicate id', () => {
    const many = (count: number) => Array.from({ length: count }, (_unused, index) =>
      record({ id: `action-${index}`, ruleStatus: 'linked', ruleRef: 'rule-1' }));
    expect(summarize(many(1024))).toMatchObject({ ok: true, total: 1024 });

    // A hole at index 0 with the right length.
    const sparse = [record({ id: 'a' }), record({ id: 'b' })];
    delete sparse[0];
    const lists: unknown[] = [
      undefined,
      null,
      7,
      'records',
      {},
      { 0: record(), length: 1 },
      { length: Number.MAX_SAFE_INTEGER },
      new Array(2 ** 32 - 1),
      sparse,
      many(1025),
      [record(), record({ id: 'other', kind: 'merge' })],
      [record(), null],
      // A duplicate refuses even when one copy is outside the window.
      [record(), record({ recordedAtIso: '2025-01-01T00:00:00Z' })],
    ];
    for (const [index, records] of lists.entries()) {
      expect(summarize(records), `case ${index}`).toEqual(REFUSED);
    }

    const windows: Record<string, unknown>[] = [
      { sinceIso: UNTIL, untilIso: SINCE },
      { sinceIso: '2026-02-31T00:00:00Z' },
      { untilIso: 'tomorrow' },
      { untilIso: null },
      { extra: true },
    ];
    for (const [index, window] of windows.entries()) {
      expect(summarize([], window), `window ${index}`).toEqual(REFUSED);
    }
    // The same instant written both ways is an empty window, not a reversed one.
    expect(summarize([], { sinceIso: '2026-03-01T00:00:00Z', untilIso: '2026-03-01T00:00:00.000Z' })).toMatchObject({
      ok: true,
      total: 0,
    });
  });
});

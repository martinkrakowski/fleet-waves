import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SEAT_HEALTH_MAX_DAILY_PROBE_COUNT,
  type SeatHealthClearedKey,
  type SeatHealthMark,
  type SeatHealthState,
} from '../../../application/ports/out/SeatHealthStorePort.out-port.js';
import { inspectSeatHealthStore, SeatHealthStoreAdapter } from '../SeatHealthStoreAdapter.adapter.js';

const T0 = '2026-03-01T12:00:00.000Z';
const T1 = '2026-03-01T12:05:00.000Z';
const MAX_BYTES = 64 * 1024;

const mark = (n: number, overrides: Partial<SeatHealthMark> = {}): SeatHealthMark => ({
  key: `acme|opencode@host-${n}`,
  markedAtIso: T0,
  code: 'provider-billing',
  lastProbeAtIso: null,
  ...overrides,
});
const clearedAt = (n: number, clearedAtIso = T0): SeatHealthClearedKey => ({ key: `acme|agy@host-${n}`, clearedAtIso });
/** A time `n` seconds after T0. */
const later = (n: number): string => new Date(Date.parse(T0) + n * 1000).toISOString();
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

const VALID: SeatHealthState = { version: 1, revision: 3, marks: [mark(1)], cleared: [clearedAt(1)] };
const EMPTY: SeatHealthState = { version: 1, revision: 0, marks: [], cleared: [] };
const NEXT = { marks: [mark(2)], cleared: [] };

let stateDir: string;
let file: string;
let store: SeatHealthStoreAdapter;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'seat-health-'));
  file = path.join(stateDir, 'seat-health.json');
  store = new SeatHealthStoreAdapter({ stateDir });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(stateDir, { recursive: true, force: true });
});

const readText = (): Promise<string> => fs.readFile(file, 'utf8');

/** The text is refused with this outcome by a load, refused by a save, reported by the inspector and left as it was. */
async function expectRefusedText(text: string, outcome: 'unreadable' | 'unknown-version'): Promise<void> {
  await fs.writeFile(file, text);
  expect(await store.load(), text.slice(0, 80)).toEqual({ outcome });
  for (const revision of [0, VALID.revision]) {
    expect(await store.save(revision, NEXT)).toEqual({ outcome: 'refused', reason: 'unreadable' });
  }
  expect(inspectSeatHealthStore(Buffer.from(text)).status).toBe(outcome);
  expect(await readText()).toBe(text);
}

describe('SeatHealthStoreAdapter', () => {
  it('saves and loads the marks and the cleared keys', async () => {
    const marks = [mark(1), mark(2, { code: 'provider-auth', lastProbeAtIso: T1 })];
    const cleared = [clearedAt(1), clearedAt(2, T1)];
    expect(await store.save(0, { marks, cleared })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toEqual({ outcome: 'ok', state: { version: 1, revision: 1, marks, cleared } });
    expect(inspectSeatHealthStore(await fs.readFile(file))).toEqual({ status: 'ok', recordCount: 1 });

    expect(await store.save(1, { marks: [], cleared })).toEqual({ outcome: 'saved' });
    const reopened = new SeatHealthStoreAdapter({ stateDir });
    expect(await reopened.load()).toEqual({ outcome: 'ok', state: { version: 1, revision: 2, marks: [], cleared } });
    expect((await fs.readdir(stateDir)).sort()).toEqual(['.seat-health.json.seen', 'seat-health.json']);
  });

  it('reads a missing file as none marked', async () => {
    expect(await store.load()).toEqual({ outcome: 'ok', state: EMPTY });
    expect(await fs.readdir(stateDir)).toEqual([]);
  });

  it('reads a store file that disappeared after a save as unreadable and refuses to recreate it', async () => {
    const marks = [mark(1, { lastProbeAtIso: T1, dailyProbeCount: SEAT_HEALTH_MAX_DAILY_PROBE_COUNT })];
    expect(await store.save(0, { marks, cleared: [] })).toEqual({ outcome: 'saved' });
    await fs.rm(file);
    expect(await store.load()).toEqual({ outcome: 'unreadable' });
    expect(await store.save(0, { marks: [], cleared: [] })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readdir(stateDir)).toEqual(['.seat-health.json.seen']);
  });

  it('writes the marker before the store file, so a crash before the marker stores nothing', async () => {
    const realWrite = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      if (String(target).endsWith('.seat-health.json.seen')) {
        throw new Error('the marker could not be written');
      }
      return realWrite(target, data, options);
    });

    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await fs.readdir(stateDir)).toEqual([]);
    expect(await store.load()).toEqual({ outcome: 'ok', state: EMPTY });

    vi.restoreAllMocks();
    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toEqual({
      outcome: 'ok',
      state: { version: 1, revision: 1, marks: [mark(1)], cleared: [] },
    });
  });

  it('leaves no marker when the first save fails before the file is written', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await fs.readdir(stateDir)).toEqual([]);
    expect(await store.load()).toEqual({ outcome: 'ok', state: EMPTY });
  });

  it('keeps the marker when a later save fails, so a store that goes missing stays unreadable', async () => {
    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'saved' });
    const before = await readText();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await store.save(1, NEXT)).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await readText()).toBe(before);
    expect((await fs.readdir(stateDir)).sort()).toEqual(['.seat-health.json.seen', 'seat-health.json']);

    await fs.rm(file);
    expect(await store.load()).toEqual({ outcome: 'unreadable' });
  });

  it('accepts marks with or without dailyProbeCount and round-trips boundary counts', async () => {
    const legacyText =
      '{"version":1,"revision":3,"marks":[{"key":"acme|opencode@host-1","markedAtIso":"2026-03-01T12:00:00.000Z","code":"provider-billing","lastProbeAtIso":null}],"cleared":[{"key":"acme|agy@host-1","clearedAtIso":"2026-03-01T12:00:00.000Z"}]}';
    const probedText =
      '{"version":1,"revision":4,"marks":[{"key":"acme|opencode@host-1","markedAtIso":"2026-03-01T12:00:00.000Z","code":"provider-billing","lastProbeAtIso":"2026-03-01T12:05:00.000Z","dailyProbeCount":1}],"cleared":[{"key":"acme|agy@host-1","clearedAtIso":"2026-03-01T12:00:00.000Z"}]}';
    await fs.writeFile(file, legacyText);
    expect(await store.load()).toEqual({
      outcome: 'ok',
      state: { version: 1, revision: 3, marks: [mark(1)], cleared: [clearedAt(1)] },
    });
    expect(inspectSeatHealthStore(Buffer.from(legacyText))).toEqual({ status: 'ok', recordCount: 1 });

    await fs.writeFile(file, probedText);
    expect(await store.load()).toEqual({
      outcome: 'ok',
      state: {
        version: 1,
        revision: 4,
        marks: [mark(1, { lastProbeAtIso: T1, dailyProbeCount: 1 })],
        cleared: [clearedAt(1)],
      },
    });
    expect(inspectSeatHealthStore(Buffer.from(probedText))).toEqual({ status: 'ok', recordCount: 1 });

    for (const [index, count] of [1, SEAT_HEALTH_MAX_DAILY_PROBE_COUNT].entries()) {
      const marks = [mark(1, { lastProbeAtIso: T1, dailyProbeCount: count }), mark(2)];
      const cleared = [clearedAt(1)];
      const expectedRevision = 5 + index;
      expect(await store.save(expectedRevision - 1, { marks, cleared })).toEqual({ outcome: 'saved' });
      expect(await store.load()).toEqual({
        outcome: 'ok',
        state: { version: 1, revision: expectedRevision, marks, cleared },
      });
      expect(await readText()).toBe(JSON.stringify({ version: 1, revision: expectedRevision, marks, cleared }));
    }
  });

  it('refuses a stale revision on save', async () => {
    expect(await store.save(1, NEXT)).toEqual({ outcome: 'refused', reason: 'stale' });
    expect(await fs.readdir(stateDir)).toEqual([]);

    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'saved' });
    const before = await readText();
    for (const revision of [0, 2, Number.NaN]) {
      expect(await store.save(revision, NEXT)).toEqual({ outcome: 'refused', reason: 'stale' });
    }
    expect(await readText()).toBe(before);
  });

  it('lets one of two writers with the same revision save', async () => {
    const second = new SeatHealthStoreAdapter({ stateDir });
    const results = await Promise.all([
      store.save(0, { marks: [mark(1)], cleared: [] }),
      second.save(0, { marks: [mark(2)], cleared: [] }),
    ]);
    expect(results).toContainEqual({ outcome: 'saved' });
    expect(results).toContainEqual({ outcome: 'refused', reason: 'stale' });
    expect(await store.load()).toMatchObject({ outcome: 'ok', state: { revision: 1 } });
  });

  it('refuses an unreadable, symlinked or oversized file without replacing it', async () => {
    const padded = JSON.stringify(VALID).padEnd(MAX_BYTES, ' ');
    await fs.writeFile(file, padded);
    expect(await store.load()).toEqual({ outcome: 'ok', state: VALID });
    await expectRefusedText(`${padded} `, 'unreadable');

    for (const text of ['', '{"version":1', 'null', '[]', '"text"']) {
      await expectRefusedText(text, 'unreadable');
    }

    const target = path.join(stateDir, 'elsewhere.json');
    await fs.rename(file, target);
    await fs.writeFile(target, JSON.stringify(VALID));
    await fs.symlink(target, file);
    expect(await store.load()).toEqual({ outcome: 'unreadable' });
    expect(await store.save(VALID.revision, NEXT)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readlink(file)).toBe(target);
    expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify(VALID));

    await fs.rm(file);
    await fs.mkdir(file);
    expect(await store.load()).toEqual({ outcome: 'unreadable' });
    expect(await store.save(0, NEXT)).toEqual({ outcome: 'refused', reason: 'unreadable' });
  });

  it('refuses a missing field, a null, a wrong type or a wrong value', async () => {
    const without = (record: object, name: string): object =>
      Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
    const broken: unknown[] = [
      ...Object.keys(VALID).map((name) => without(VALID, name)),
      ...Object.keys(VALID).map((name) => ({ ...VALID, [name]: null })),
      ...Object.keys(mark(1)).map((name) => ({ ...VALID, marks: [without(mark(1), name)] })),
      ...Object.keys(clearedAt(1)).map((name) => ({ ...VALID, cleared: [without(clearedAt(1), name)] })),
      ...['version', 'revision'].map((name) => ({ ...VALID, [name]: '1' })),
      { ...VALID, version: 0 },
      { ...VALID, revision: -1 },
      { ...VALID, revision: 1.5 },
      { ...VALID, marks: [{ ...mark(1), key: 'no key' }] },
      { ...VALID, marks: [{ ...mark(1), code: 'other' }] },
      { ...VALID, marks: [{ ...mark(1), markedAtIso: 'today' }] },
      { ...VALID, marks: [{ ...mark(1), lastProbeAtIso: 'today' }] },
      { ...VALID, marks: [mark(1), mark(1)] },
      { ...VALID, marks: range(129).map((n) => mark(n)) },
      { ...VALID, cleared: [{ ...clearedAt(1), key: 'no key' }] },
      { ...VALID, cleared: [clearedAt(1, 'today')] },
      { ...VALID, cleared: [clearedAt(1), clearedAt(1, T1)] },
      { ...VALID, cleared: range(65).map((n) => clearedAt(n)) },
    ];
    for (const value of broken) {
      await expectRefusedText(JSON.stringify(value), 'unreadable');
    }
  });

  it('reports an unknown version as unknown-version', async () => {
    await expectRefusedText(JSON.stringify({ ...VALID, version: 2 }), 'unknown-version');
    await expectRefusedText(JSON.stringify({ version: 7, seats: {} }), 'unknown-version');
  });

  it('refuses an unknown key, a reserved key and an array-like list', async () => {
    const asText = (value: unknown): string => JSON.stringify(value);
    const arrayLike = { 0: mark(1), length: 1 };
    const texts = [
      asText({ ...VALID, extra: 1 }),
      asText({ ...VALID, marks: [{ ...mark(1), extra: 1 }] }),
      asText({ ...VALID, cleared: [{ ...clearedAt(1), extra: 1 }] }),
      asText({ ...VALID, marks: arrayLike }),
      asText({ ...VALID, cleared: { 0: clearedAt(1), length: 1 } }),
      ...['__proto__', 'constructor', 'prototype'].flatMap((name) => [
        asText(VALID).replace('{', `{"${name}":{},`),
        asText(VALID).replace('"marks":[{', `"marks":[{"${name}":{},`),
      ]),
    ];
    for (const text of texts) {
      await expectRefusedText(text, 'unreadable');
    }
  });

  const probedMark = (count: unknown): SeatHealthMark =>
    mark(1, { lastProbeAtIso: T1, dailyProbeCount: count as number });
  const probedRecord = { version: 1, revision: 4, marks: [probedMark(1)], cleared: [clearedAt(1)] };
  const asText = (value: unknown): string => JSON.stringify(value);
  const omit = (record: object, name: string): object =>
    Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
  const expectInvalidSave = async (next: Pick<SeatHealthState, 'marks' | 'cleared'>): Promise<void> => {
    expect(await store.save(0, next)).toEqual({ outcome: 'refused', reason: 'invalid' });
    expect(await fs.readdir(stateDir)).toEqual([]);
  };

  const refuse = (text: string, outcome: 'unreadable' | 'unknown-version' = 'unreadable') => () =>
    expectRefusedText(text, outcome);
  const withCount = (count: unknown): string => asText({ ...probedRecord, marks: [probedMark(count)] });
  const refuseSave = (count: unknown): (() => Promise<void>) => () =>
    expectInvalidSave({ marks: [probedMark(count)], cleared: [] });
  const probedText = asText(probedRecord);

  const hostileDailyCount: readonly (readonly [string, () => Promise<void>])[] = [
    ['oversized probed text', refuse(probedText.padEnd(MAX_BYTES + 1, ' '))],
    ['malformed JSON', refuse('{"version":1')],
    ['missing root field', refuse(asText(omit(probedRecord, 'marks')))],
    ['missing mark field', refuse(asText({ ...probedRecord, marks: [omit(probedMark(1), 'code')] }))],
    ['null root field', refuse(asText({ ...probedRecord, revision: null }))],
    ['null dailyProbeCount', refuse(withCount(null))],
    ['string dailyProbeCount', refuse(withCount('1'))],
    ['boolean dailyProbeCount', refuse(withCount(true))],
    ['object dailyProbeCount', refuse(withCount({}))],
    ['zero dailyProbeCount', refuse(withCount(0))],
    ['negative dailyProbeCount', refuse(withCount(-1))],
    ['fractional dailyProbeCount', refuse(withCount(1.5))],
    ['dailyProbeCount above bound', refuse(withCount(SEAT_HEALTH_MAX_DAILY_PROBE_COUNT + 1))],
    ['dailyProbeCount on an unprobed mark', refuse(asText({ ...VALID, marks: [mark(1, { dailyProbeCount: 1 })] }))],
    ['unknown root key', refuse(asText({ ...probedRecord, extra: 1 }))],
    ['unknown mark key', refuse(asText({ ...probedRecord, marks: [{ ...probedMark(1), extra: 1 }] }))],
    ...['__proto__', 'constructor', 'prototype'].flatMap((name) => [
      [`reserved root key ${name}`, refuse(probedText.replace('{', `{"${name}":{},`))],
      [
        `reserved mark key ${name}`,
        refuse(probedText.replace('"marks":[{', `"marks":[{"${name}":{},`)),
      ],
    ] as const),
    ['array-like root', refuse(asText({ 0: probedRecord, length: 1 }))],
    ['array-like mark', refuse(asText({ ...probedRecord, marks: [{ 0: probedMark(1), length: 1 }] }))],
    ['array-like marks', refuse(asText({ ...probedRecord, marks: { 0: probedMark(1), length: 1 } }))],
    ['array-like cleared', refuse(asText({ ...probedRecord, cleared: { 0: clearedAt(1), length: 1 } }))],
    ['array-like dailyProbeCount', refuse(withCount({ 0: 1, length: 1 }))],
    ['unknown version with a count', refuse(asText({ ...probedRecord, version: 2 }), 'unknown-version')],
    ['invalid save count zero', refuseSave(0)],
    ['invalid save count above bound', refuseSave(SEAT_HEALTH_MAX_DAILY_PROBE_COUNT + 1)],
    ['invalid save fractional count', refuseSave(1.5)],
    ['invalid save string count', refuseSave('1')],
    ['invalid save null count', refuseSave(null)],
    ['invalid save unprobed count', () => expectInvalidSave({ marks: [mark(1, { dailyProbeCount: 1 })], cleared: [] })],
    [
      'invalid save extra field with count',
      () => expectInvalidSave({ marks: [{ ...probedMark(1), extra: 1 } as SeatHealthMark], cleared: [] }),
    ],
    [
      'save above the byte cap with counts',
      () =>
        expectInvalidSave({
          marks: range(128).map((n) =>
            mark(n, {
              key: `acme|opencode@${String(n).padStart(242, 'h')}`,
              lastProbeAtIso: T1,
              dailyProbeCount: SEAT_HEALTH_MAX_DAILY_PROBE_COUNT,
            }),
          ),
          cleared: range(64).map((n) => ({ key: `acme|agy@${String(n).padStart(242, 'h')}`, clearedAtIso: T0 })),
        }),
    ],
  ];

  it.each(hostileDailyCount)(
    'refuses hostile or invalid dailyProbeCount seat-health.json input (%s)',
    async (_name, check) => {
      await check();
    },
  );

  it('refuses lists it could not read back and writes nothing', async () => {
    const wide = (n: number): string => `acme|opencode@${String(n).padStart(242, 'h')}`;
    const invalid = [
      { marks: [mark(1, { key: 'no key' })], cleared: [] },
      { marks: [mark(1), mark(1)], cleared: [] },
      { marks: [], cleared: [clearedAt(1, 'today')] },
      { marks: [], cleared: [{ key: 'no key', clearedAtIso: T0 }] },
      {
        marks: range(128).map((n) => mark(n, { key: wide(n), lastProbeAtIso: T1 })),
        cleared: range(64).map((n) => ({ key: wide(n), clearedAtIso: T0 })),
      },
    ];
    for (const next of invalid) {
      expect(await store.save(0, next)).toEqual({ outcome: 'refused', reason: 'invalid' });
    }
    expect(await fs.readdir(stateDir)).toEqual([]);
    expect(await store.save(0, { marks: range(128).map((n) => mark(n)), cleared: [] })).toEqual({ outcome: 'saved' });
  });

  it('keeps the newest 128 marks and drops the oldest so a longer list still saves', async () => {
    const at = (n: number) => mark(n, { markedAtIso: later(n) });
    const replace = (marks: SeatHealthMark[], index: number, patch: object): SeatHealthMark[] =>
      marks.map((held, position) => (position === index ? ({ ...held, ...patch } as SeatHealthMark) : held));
    const increasing = range(129).map(at);
    const invalid = [
      replace(increasing, 128, { code: 'other' }),
      replace(increasing, 0, { code: 'other' }),
      replace(increasing, 128, { extra: 1 }),
      replace(increasing, 0, { extra: 1 }),
      replace(increasing, 128, { key: 'no key' }),
      replace(increasing, 0, { key: 'no key' }),
      replace(increasing, 128, { markedAtIso: 'today' }),
      replace(increasing, 0, { markedAtIso: 'today' }),
      replace(increasing, 128, { key: mark(127).key }),
      replace(increasing, 0, { key: mark(1).key }),
    ];
    for (const marks of invalid) {
      expect(await store.save(0, { marks, cleared: [] })).toEqual({ outcome: 'refused', reason: 'invalid' });
      expect(await fs.readdir(stateDir)).toEqual([]);
    }

    const ordered = range(128).map((n) => mark(n));
    expect(await store.save(0, { marks: ordered, cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toMatchObject({ outcome: 'ok', state: { revision: 1, marks: ordered } });

    expect(await store.save(1, { marks: increasing, cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toMatchObject({ outcome: 'ok', state: { revision: 2, marks: increasing.slice(1) } });

    const earlier = replace(increasing, 100, { markedAtIso: later(-1) });
    expect(await store.save(2, { marks: earlier, cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toMatchObject({
      outcome: 'ok',
      state: { revision: 3, marks: [...increasing.slice(0, 100), ...increasing.slice(101)] },
    });

    const tied = replace(increasing, 0, { markedAtIso: later(1) });
    expect(await store.save(3, { marks: tied, cleared: [] })).toEqual({ outcome: 'saved' });
    expect(await store.load()).toMatchObject({ outcome: 'ok', state: { revision: 4, marks: increasing.slice(1) } });
  });

  it('keeps the last entry given for a cleared key and drops the oldest keys above 64', async () => {
    const entries = range(66).map((n) => clearedAt(n, later(n)));
    const cleared = [clearedAt(65, later(1000)), ...[...entries].reverse()];
    expect(await store.save(0, { marks: [], cleared })).toEqual({ outcome: 'saved' });
    const expected = entries.slice(2);
    expect(await store.load()).toMatchObject({ outcome: 'ok', state: { cleared: expected } });
  });

  it('reports a failed write as write-failed', async () => {
    expect(await store.save(0, { marks: [mark(1)], cleared: [] })).toEqual({ outcome: 'saved' });
    const before = await readText();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await store.save(1, NEXT)).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await readText()).toBe(before);
    expect((await fs.readdir(stateDir)).sort()).toEqual(['.seat-health.json.seen', 'seat-health.json']);

    // The lock cannot be created below a regular file.
    const blocked = new SeatHealthStoreAdapter({ stateDir: path.join(file, 'below') });
    expect(await blocked.save(0, NEXT)).toEqual({ outcome: 'refused', reason: 'write-failed' });
  });

  it('requires a state directory', () => {
    expect(() => new SeatHealthStoreAdapter({ stateDir: ' ' })).toThrow(TypeError);
  });
});

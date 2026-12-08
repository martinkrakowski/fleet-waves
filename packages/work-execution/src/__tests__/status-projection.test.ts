// SB2a: the status event / snapshot entry / snapshot index readers. Every reader
// refuses with a typed `{ ok: false, reason }` and never throws; the reason table
// and the guard order are pinned here case by case.
import { types } from 'node:util';

import { containsSecretShape } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import * as workExecution from '../index.js';
import {
  STATUS_EVENT_KINDS,
  STATUS_INDEX_MAX_RUNS,
  STATUS_PROJECTION_VERSION,
  STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  readStatusEvent,
  readStatusSnapshotEntry,
  readStatusSnapshotIndex,
} from '../domain/status-projection.js';
import type { StatusEventKind } from '../domain/status-projection.js';

const isProxy = types.isProxy;

type Rec = Record<string, unknown>;

const RUN_A = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const RUN_B = 'run-01BX5ZZKBKACTAV9WEVGEMMVRZ';
const SECRET_BRANCH = 'chain/' + 'sk-' + 'a'.repeat(20);

const NULLABLE = ['state', 'round', 'tier', 'baseBranch', 'stopMode', 'prNumber'] as const;

const VALID_FIELD_VALUE: Record<(typeof NULLABLE)[number], unknown> = {
  state: 'running',
  round: 1,
  tier: 2,
  baseBranch: 'chain/alpha-beta',
  stopMode: 'graceful',
  prNumber: 42,
};

const REQUIRED_BY_KIND: Record<StatusEventKind, readonly (typeof NULLABLE)[number][]> = {
  'run-created': ['state', 'round', 'tier', 'baseBranch'],
  'state-changed': ['state'],
  'round-updated': ['round'],
  'base-branch-updated': ['baseBranch'],
  'stop-requested': ['stopMode'],
  'pr-updated': ['prNumber'],
  'run-removed': [],
};

function eventOf(kind: StatusEventKind, overrides: Rec = {}): Rec {
  const record: Rec = {
    version: 1,
    runId: RUN_A,
    revision: 3,
    recordedAtMs: 1_700_000_000_000,
    kind,
    state: null,
    round: null,
    tier: null,
    baseBranch: null,
    stopMode: null,
    prNumber: null,
  };
  for (const field of REQUIRED_BY_KIND[kind]) {
    record[field] = VALID_FIELD_VALUE[field];
  }
  return { ...record, ...overrides };
}

function validEvent(overrides: Rec = {}): Rec {
  return eventOf('run-created', overrides);
}

function validEntry(overrides: Rec = {}): Rec {
  return {
    runId: RUN_A,
    revision: 4,
    updatedAtMs: 1_700_000_000_500,
    state: 'gating',
    round: 2,
    tier: 1,
    baseBranch: 'main',
    stopMode: 'force',
    prNumber: 7,
    ...overrides,
  };
}

function validIndex(overrides: Rec = {}): Rec {
  return {
    version: 1,
    indexRevision: 9,
    updatedAtMs: 1_700_000_001_000,
    runs: { [RUN_A]: validEntry() },
    removedRevisions: { [RUN_B]: 5 },
    ...overrides,
  };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function runIdN(n: number): string {
  const digits = [n >> 10, (n >> 5) & 31, n & 31].map((d) => CROCKFORD.charAt(d)).join('');
  return `run-0${'0'.repeat(22)}${digits}`;
}

function runsOf(count: number): Rec {
  const runs: Rec = {};
  for (let i = 0; i < count; i += 1) {
    const runId = runIdN(i);
    runs[runId] = validEntry({ runId });
  }
  return runs;
}

function without(base: Rec, key: string): Rec {
  return Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));
}

function withOwn(base: Rec, key: string, value: unknown): Rec {
  const copy: Rec = { ...base };
  Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
  return copy;
}

const READERS = [
  { name: 'readStatusEvent', read: readStatusEvent, valid: validEvent, numberKey: 'revision' },
  { name: 'readStatusSnapshotEntry', read: readStatusSnapshotEntry, valid: validEntry, numberKey: 'revision' },
  { name: 'readStatusSnapshotIndex', read: readStatusSnapshotIndex, valid: validIndex, numberKey: 'indexRevision' },
] as const;

const REFUSED_HOSTILE = { ok: false, reason: 'hostile-input' };

describe('constants and exports', () => {
  it('pins the version, bounds and event kinds', () => {
    expect(STATUS_PROJECTION_VERSION).toBe(1);
    expect(STATUS_INDEX_MAX_RUNS).toBe(4096);
    expect(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK).toBe(1024);
    expect(STATUS_EVENT_KINDS).toEqual([
      'run-created',
      'state-changed',
      'round-updated',
      'base-branch-updated',
      'stop-requested',
      'pr-updated',
      'run-removed',
    ]);
  });

  it('re-exports the readers from the package root', () => {
    expect(workExecution.readStatusEvent).toBe(readStatusEvent);
    expect(workExecution.readStatusSnapshotEntry).toBe(readStatusSnapshotEntry);
    expect(workExecution.readStatusSnapshotIndex).toBe(readStatusSnapshotIndex);
  });
});

describe('valid records round-trip', () => {
  it.each(STATUS_EVENT_KINDS)('readStatusEvent accepts a %s event and returns an equal frozen copy', (kind) => {
    const input = eventOf(kind);
    const result = readStatusEvent(input, isProxy);
    expect(result).toEqual({ ok: true, value: input });
    if (!result.ok) {
      throw new Error('unreachable');
    }
    expect(result.value).not.toBe(input);
    expect(Object.isFrozen(result.value)).toBe(true);
  });

  it('readStatusEvent accepts a main base branch and round 0 and the largest round', () => {
    expect(readStatusEvent(validEvent({ baseBranch: 'main', round: 0 }), isProxy)).toEqual({
      ok: true,
      value: validEvent({ baseBranch: 'main', round: 0 }),
    });
    expect(readStatusEvent(eventOf('round-updated', { round: 2 }), isProxy).ok).toBe(true);
  });

  it('readStatusSnapshotEntry accepts a full entry and an entry with null stopMode and prNumber', () => {
    const full = validEntry();
    const result = readStatusSnapshotEntry(full, isProxy);
    expect(result).toEqual({ ok: true, value: full });
    if (!result.ok) {
      throw new Error('unreachable');
    }
    expect(result.value).not.toBe(full);
    expect(Object.isFrozen(result.value)).toBe(true);
    const bare = validEntry({ stopMode: null, prNumber: null });
    expect(readStatusSnapshotEntry(bare, isProxy)).toEqual({ ok: true, value: bare });
  });

  it('readStatusSnapshotIndex accepts an index with runs and removed revisions and returns frozen copies', () => {
    const input = validIndex({
      runs: { [RUN_A]: validEntry(), [RUN_B]: validEntry({ runId: RUN_B, state: 'merged' }) },
      removedRevisions: { [runIdN(1)]: 0, [runIdN(2)]: 12 },
    });
    const result = readStatusSnapshotIndex(input, isProxy);
    expect(result).toEqual({ ok: true, value: input });
    if (!result.ok) {
      throw new Error('unreachable');
    }
    expect(result.value).not.toBe(input);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.runs)).toBe(true);
    expect(Object.isFrozen(result.value.removedRevisions)).toBe(true);
    expect(Object.keys(result.value.runs)).toEqual([RUN_A, RUN_B]);
  });

  it('readStatusSnapshotIndex accepts an empty index and exactly STATUS_INDEX_MAX_RUNS runs', () => {
    const empty = validIndex({ runs: {}, removedRevisions: {}, indexRevision: 0 });
    expect(readStatusSnapshotIndex(empty, isProxy)).toEqual({ ok: true, value: empty });
    const full = validIndex({ runs: runsOf(STATUS_INDEX_MAX_RUNS), removedRevisions: {} });
    const result = readStatusSnapshotIndex(full, isProxy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.value.runs)).toHaveLength(STATUS_INDEX_MAX_RUNS);
    }
  });
});

describe('hostile input', () => {
  const counter = { count: 0 };

  const HOSTILE_CASES: readonly (readonly [string, (base: Rec, key: string) => unknown])[] = [
    ['Infinity', (base, key) => ({ ...base, [key]: Infinity })],
    ['NaN', (base, key) => ({ ...base, [key]: NaN })],
    ['-0', (base, key) => ({ ...base, [key]: -0 })],
    ['bigint', (base, key) => ({ ...base, [key]: 1n })],
    ['symbol', (base, key) => ({ ...base, [key]: Symbol('x') })],
    ['function', (base, key) => ({ ...base, [key]: () => 1 })],
    ['symbol key', (base) => ({ ...base, [Symbol('extra')]: 1 })],
    [
      'non-enumerable property',
      (base) => Object.defineProperty({ ...base }, 'extra', { value: 1, enumerable: false }),
    ],
    [
      'accessor (getter)',
      (base, key) =>
        Object.defineProperty({ ...base }, key, {
          enumerable: true,
          configurable: true,
          get() {
            counter.count += 1;
            return 1;
          },
        }),
    ],
    [
      'cycle',
      (base) => {
        const record: Rec = { ...base };
        record['self'] = record;
        return record;
      },
    ],
    [
      'Proxy',
      (base) => {
        const handler: ProxyHandler<Rec> = {};
        for (const trap of [
          'get',
          'has',
          'ownKeys',
          'getPrototypeOf',
          'getOwnPropertyDescriptor',
          'isExtensible',
          'set',
          'defineProperty',
          'deleteProperty',
        ] as const) {
          (handler as Record<string, unknown>)[trap] = (...args: unknown[]) => {
            counter.count += 1;
            return Reflect.apply((Reflect as unknown as Record<string, (...a: unknown[]) => unknown>)[trap]!, Reflect, args);
          };
        }
        return new Proxy({ ...base }, handler);
      },
    ],
    ['__proto__ own key', (base) => withOwn(base, '__proto__', 1)],
    ['non-plain prototype', (base) => Object.assign(Object.create({ inherited: 1 }) as Rec, base)],
  ];

  const matrix = READERS.flatMap((reader) =>
    HOSTILE_CASES.map(([caseName, build]) => [`${reader.name} refuses ${caseName} as hostile-input`, reader, build] as const),
  );

  it.each(matrix)('%s', (_title, reader, build) => {
    counter.count = 0;
    expect(reader.read(build(reader.valid(), reader.numberKey), isProxy)).toEqual(REFUSED_HOSTILE);
    expect(counter.count).toBe(0);
  });

  it('readStatusSnapshotIndex refuses hostile values nested inside a runs entry', () => {
    for (const bad of [Infinity, -0, 1n]) {
      const index = validIndex({ runs: { [RUN_A]: validEntry({ revision: bad }) } });
      expect(readStatusSnapshotIndex(index, isProxy)).toEqual(REFUSED_HOSTILE);
    }
    const getterEntry = Object.defineProperty(validEntry(), 'state', {
      enumerable: true,
      get() {
        counter.count += 1;
        return 'running';
      },
    });
    counter.count = 0;
    expect(readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: getterEntry } }), isProxy)).toEqual(
      REFUSED_HOSTILE,
    );
    expect(counter.count).toBe(0);
  });

  const longRunId = 'run-' + 'A'.repeat(296);
  const LONG_RUN_ID_INPUTS: readonly (readonly [(typeof READERS)[number], unknown])[] = [
    [READERS[0], validEvent({ runId: longRunId })],
    [READERS[1], validEntry({ runId: longRunId })],
    [READERS[2], validIndex({ removedRevisions: { [longRunId]: 1 } })],
  ];

  it.each(LONG_RUN_ID_INPUTS.map(([reader, input]) => [reader.name, reader, input] as const))(
    '%s refuses 300-char runId over maxStringLength as hostile-input',
    (_name, reader, input) => {
      expect(longRunId).toHaveLength(300);
      expect(reader.read(input, isProxy)).toEqual(REFUSED_HOSTILE);
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'])(
    'every reader refuses an own %s key as hostile-input, even beside an unknown version',
    (key) => {
      for (const reader of READERS) {
        expect(reader.read(withOwn(reader.valid(), key, 1), isProxy)).toEqual(REFUSED_HOSTILE);
      }
      expect(readStatusEvent(withOwn(validEvent({ version: 2 }), key, 1), isProxy)).toEqual(REFUSED_HOSTILE);
      expect(readStatusSnapshotIndex(withOwn(validIndex({ version: 2 }), key, 1), isProxy)).toEqual(
        REFUSED_HOSTILE,
      );
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'])(
    'readStatusSnapshotIndex refuses an own %s key in runs, an entry or removedRevisions as hostile-input',
    (key) => {
      expect(readStatusSnapshotIndex(validIndex({ runs: withOwn({}, key, validEntry()) }), isProxy)).toEqual(
        REFUSED_HOSTILE,
      );
      expect(
        readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: withOwn(validEntry(), key, 1) } }), isProxy),
      ).toEqual(REFUSED_HOSTILE);
      expect(
        readStatusSnapshotIndex(validIndex({ removedRevisions: withOwn({}, key, 1) }), isProxy),
      ).toEqual(REFUSED_HOSTILE);
    },
  );

  it('every reader refuses a non-function detector as hostile-input', () => {
    for (const reader of READERS) {
      expect(reader.read(reader.valid(), undefined as never)).toEqual(REFUSED_HOSTILE);
    }
  });

  it('every reader refuses a detector that reports a plain record as a proxy as hostile-input', () => {
    for (const reader of READERS) {
      expect(reader.read(reader.valid(), () => true)).toEqual(REFUSED_HOSTILE);
    }
  });
});

describe('top-level and shape refusals', () => {
  const TOP_LEVEL: readonly (readonly [string, unknown])[] = [
    ['null', null],
    ['undefined', undefined],
    ['string', 'string'],
    ['true', true],
  ];
  const matrix = READERS.flatMap((reader) =>
    TOP_LEVEL.map(([caseName, input]) => [`${reader.name} refuses top-level ${caseName} as malformed`, reader, input] as const),
  );

  it.each(matrix)('%s', (_title, reader, input) => {
    expect(reader.read(input, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('every reader refuses a top-level finite number and an empty array as malformed, and NaN as hostile-input', () => {
    for (const reader of READERS) {
      expect(reader.read(5, isProxy)).toEqual({ ok: false, reason: 'malformed' });
      expect(reader.read([], isProxy)).toEqual({ ok: false, reason: 'malformed' });
      expect(reader.read(NaN, isProxy)).toEqual(REFUSED_HOSTILE);
    }
  });

  it('readStatusEvent refuses plain-object array-like as malformed', () => {
    expect(readStatusEvent({ length: 1_000_000, 0: validEvent() }, isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('readStatusEvent refuses missing or extra keys as malformed', () => {
    const missing = without(validEvent(), 'runId');
    expect(readStatusEvent(missing, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(readStatusEvent(validEvent({ extra: 1 }), isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(readStatusEvent({}, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('readStatusSnapshotEntry refuses missing or extra keys as malformed', () => {
    const missing = without(validEntry(), 'prNumber');
    expect(readStatusSnapshotEntry(missing, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(readStatusSnapshotEntry(validEntry({ extra: 1 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('readStatusSnapshotIndex refuses missing or extra keys as malformed', () => {
    const missing = without(validIndex(), 'removedRevisions');
    expect(readStatusSnapshotIndex(missing, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(readStatusSnapshotIndex(validIndex({ extra: 1 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('readStatusEvent refuses invalid runId pattern under 256 chars as malformed', () => {
    for (const runId of ['bad id!', 'run-', RUN_A.toLowerCase(), `${RUN_A}X`, 5]) {
      expect(readStatusEvent(validEvent({ runId }), isProxy)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(readStatusSnapshotEntry(validEntry({ runId: 'bad id!' }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it.each([
    ['revision zero', { revision: 0 }],
    ['revision fractional', { revision: 1.5 }],
    ['revision above the safe integers', { revision: 2 ** 53 }],
    ['revision as a string', { revision: '3' }],
    ['recordedAtMs negative', { recordedAtMs: -1 }],
    ['recordedAtMs as a string', { recordedAtMs: '1' }],
    ['kind unknown', { kind: 'run-exploded' }],
    ['kind as a number', { kind: 1 }],
    ['version as a string', { version: '1' }],
    ['version fractional', { version: 1.5 }],
    ['state unknown', { state: 'sleeping' }],
    ['state as a number', { state: 3 }],
    ['round above the maximum', { round: 3 }],
    ['round negative', { round: -1 }],
    ['round as a string', { round: '1' }],
    ['tier outside 1 or 2', { tier: 3 }],
    ['tier as a string', { tier: '1' }],
    ['baseBranch in the wrong case', { baseBranch: 'Main' }],
    ['baseBranch with a doubled dash', { baseBranch: 'chain/a--b' }],
    ['baseBranch as a number', { baseBranch: 1 }],
  ])('readStatusEvent refuses %s as malformed', (_name, overrides) => {
    expect(readStatusEvent(validEvent(overrides), isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each([
    ['revision zero', { revision: 0 }],
    ['updatedAtMs negative', { updatedAtMs: -1 }],
    ['updatedAtMs as a string', { updatedAtMs: '1' }],
    ['state null', { state: null }],
    ['state unknown', { state: 'sleeping' }],
    ['round null', { round: null }],
    ['round above the maximum', { round: 3 }],
    ['tier null', { tier: null }],
    ['tier outside 1 or 2', { tier: 0 }],
    ['baseBranch null', { baseBranch: null }],
    ['baseBranch malformed', { baseBranch: 'feature/x' }],
    ['stopMode unknown', { stopMode: 'soft' }],
    ['prNumber zero', { prNumber: 0 }],
    ['prNumber fractional', { prNumber: 1.5 }],
  ])('readStatusSnapshotEntry refuses %s as malformed', (_name, overrides) => {
    expect(readStatusSnapshotEntry(validEntry(overrides), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('readStatusEvent refuses an event whose non-null fields do not match its kind', () => {
    for (const kind of STATUS_EVENT_KINDS) {
      const required = REQUIRED_BY_KIND[kind];
      for (const field of NULLABLE) {
        const mismatched = required.includes(field)
          ? eventOf(kind, { [field]: null })
          : eventOf(kind, { [field]: VALID_FIELD_VALUE[field] });
        expect({ kind, field, result: readStatusEvent(mismatched, isProxy) }).toEqual({
          kind,
          field,
          result: { ok: false, reason: 'malformed' },
        });
      }
    }
  });

  it('readStatusSnapshotIndex refuses non-safe-integer indexRevision as malformed', () => {
    for (const indexRevision of [1.5, -1, 2 ** 53, '9', null]) {
      expect(readStatusSnapshotIndex(validIndex({ indexRevision }), isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect(readStatusSnapshotIndex(validIndex({ updatedAtMs: -1 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('readStatusSnapshotIndex refuses runs or removedRevisions that are not records as malformed', () => {
    for (const bad of [null, 5, 'x', [], true]) {
      expect(readStatusSnapshotIndex(validIndex({ runs: bad }), isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
      expect(readStatusSnapshotIndex(validIndex({ removedRevisions: bad }), isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    for (const bad of [null, 5, 'x', []]) {
      expect(readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: bad } }), isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('readStatusSnapshotIndex refuses runs key mismatch with entry runId as malformed', () => {
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: validEntry({ runId: RUN_B }) } }), isProxy),
    ).toEqual({ ok: false, reason: 'malformed' });
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { 'bad id!': validEntry({ runId: 'bad id!' }) } }), isProxy),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('readStatusSnapshotIndex refuses a malformed entry inside runs as malformed', () => {
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: validEntry({ round: 9 }) } }), isProxy),
    ).toEqual({ ok: false, reason: 'malformed' });
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: validEntry({ extra: 1 }) } }), isProxy),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('readStatusSnapshotIndex refuses invalid removedRevisions key or negative value as malformed', () => {
    for (const removedRevisions of [
      { 'bad id!': 1 },
      { [RUN_B]: -1 },
      { [RUN_B]: 1.5 },
      { [RUN_B]: '1' },
      { [RUN_B]: 2 ** 53 },
    ]) {
      expect(readStatusSnapshotIndex(validIndex({ removedRevisions }), isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('readStatusSnapshotIndex refuses runId present in both runs and removedRevisions as malformed', () => {
    expect(readStatusSnapshotIndex(validIndex({ removedRevisions: { [RUN_A]: 1 } }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('version is checked before the exact keys', () => {
  const UNKNOWN = { ok: false, reason: 'unknown-version' };

  it('readStatusEvent returns unknown-version for version 2 even with extra or missing keys', () => {
    const missing = without(validEvent({ version: 2 }), 'runId');
    expect(readStatusEvent(validEvent({ version: 2 }), isProxy)).toEqual(UNKNOWN);
    expect(readStatusEvent(validEvent({ version: 2, extra: 1 }), isProxy)).toEqual(UNKNOWN);
    expect(readStatusEvent(missing, isProxy)).toEqual(UNKNOWN);
    expect(readStatusEvent({ version: 0 }, isProxy)).toEqual(UNKNOWN);
    expect(readStatusEvent({ version: -3 }, isProxy)).toEqual(UNKNOWN);
  });

  it('readStatusSnapshotIndex returns unknown-version for version 2 even with extra or missing keys', () => {
    const missing = without(validIndex({ version: 2 }), 'runs');
    expect(readStatusSnapshotIndex(validIndex({ version: 2 }), isProxy)).toEqual(UNKNOWN);
    expect(readStatusSnapshotIndex(validIndex({ version: 2, extra: 1 }), isProxy)).toEqual(UNKNOWN);
    expect(readStatusSnapshotIndex(missing, isProxy)).toEqual(UNKNOWN);
    expect(readStatusSnapshotIndex({ version: 7 }, isProxy)).toEqual(UNKNOWN);
  });

  it('readStatusSnapshotEntry has no version and treats a version key as an extra key', () => {
    expect(readStatusSnapshotEntry(validEntry({ version: 2 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('secret shape', () => {
  it('builds a branch that is accepted by field checks and flagged by the secret scan', () => {
    expect(containsSecretShape(SECRET_BRANCH)).toBe(true);
    expect(containsSecretShape('chain/alpha-beta')).toBe(false);
  });

  it('readStatusEvent refuses secret-shaped baseBranch as secret-shape', () => {
    expect(readStatusEvent(validEvent({ baseBranch: SECRET_BRANCH }), isProxy)).toEqual({
      ok: false,
      reason: 'secret-shape',
    });
    expect(readStatusEvent(eventOf('base-branch-updated', { baseBranch: SECRET_BRANCH }), isProxy)).toEqual({
      ok: false,
      reason: 'secret-shape',
    });
  });

  it('readStatusSnapshotEntry refuses secret-shaped baseBranch as secret-shape', () => {
    expect(readStatusSnapshotEntry(validEntry({ baseBranch: SECRET_BRANCH }), isProxy)).toEqual({
      ok: false,
      reason: 'secret-shape',
    });
  });

  it('readStatusSnapshotIndex refuses secret-shaped baseBranch inside runs entry as secret-shape', () => {
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: validEntry({ baseBranch: SECRET_BRANCH }) } }), isProxy),
    ).toEqual({ ok: false, reason: 'secret-shape' });
  });

  it('reports a field-level malformed record before a secret shape', () => {
    expect(readStatusEvent(validEvent({ baseBranch: SECRET_BRANCH, extra: 1 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readStatusEvent(validEvent({ baseBranch: SECRET_BRANCH, round: 9 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readStatusSnapshotEntry(validEntry({ baseBranch: SECRET_BRANCH, tier: 9 }), isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const index = validIndex({
      runs: {
        [RUN_A]: validEntry({ baseBranch: SECRET_BRANCH }),
        [RUN_B]: validEntry({ runId: RUN_B, round: 9 }),
      },
      removedRevisions: {},
    });
    expect(readStatusSnapshotIndex(index, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('too large', () => {
  const TOO_LARGE = { ok: false, reason: 'too-large' };

  it('readStatusEvent refuses actual array exceeding maxArrayLength as too-large', () => {
    expect(readStatusEvent([1], isProxy)).toEqual(TOO_LARGE);
    expect(readStatusEvent(validEvent({ state: ['running'] }), isProxy)).toEqual(TOO_LARGE);
  });

  it('every reader refuses an array field exceeding maxArrayLength as too-large, a sparse one included', () => {
    for (const reader of READERS) {
      expect(reader.read({ ...reader.valid(), [reader.numberKey]: [1] }, isProxy)).toEqual(TOO_LARGE);
      // the length bound is checked before the holes, so a hole is not reached
      expect(reader.read({ ...reader.valid(), [reader.numberKey]: new Array(1) as unknown[] }, isProxy)).toEqual(
        TOO_LARGE,
      );
    }
  });

  it('readStatusEvent and readStatusSnapshotEntry refuse more than 16 keys as too-large', () => {
    const extras: Rec = {};
    for (let i = 0; i < 8; i += 1) {
      extras[`extra${i}`] = i;
    }
    expect(readStatusEvent(validEvent(extras), isProxy)).toEqual(TOO_LARGE);
    expect(readStatusSnapshotEntry(validEntry(extras), isProxy)).toEqual(TOO_LARGE);
  });

  it('readStatusSnapshotIndex refuses more than STATUS_INDEX_MAX_RUNS runs as too-large', () => {
    expect(
      readStatusSnapshotIndex(validIndex({ runs: runsOf(STATUS_INDEX_MAX_RUNS + 1), removedRevisions: {} }), isProxy),
    ).toEqual(TOO_LARGE);
  });

  it('readStatusSnapshotIndex refuses more than STATUS_INDEX_MAX_RUNS removedRevisions as too-large', () => {
    const removed: Rec = {};
    for (let i = 0; i <= STATUS_INDEX_MAX_RUNS; i += 1) {
      removed[runIdN(i)] = 1;
    }
    expect(readStatusSnapshotIndex(validIndex({ runs: {}, removedRevisions: removed }), isProxy)).toEqual(
      TOO_LARGE,
    );
  });
});

// SB2a: the status event / snapshot entry / snapshot index readers. Every reader
// refuses with a typed `{ ok: false, reason }` and never throws; the reason table
// and the guard order are pinned here case by case.
//
// Break-test proofs: each rule below was disabled in status-projection.ts, this file
// was run and the named tests failed, then the implementation was restored.
// - guard step 1 (top-level null/undefined/string/boolean): all 30 'refuses top-level
//   <case> as malformed without calling detector' tests (five functions, six cases).
// - update-event revision floor: 'ignores a lower or equal revision event for an
//   existing run', 'replaying a chunk onto its own result yields an identical snapshot
//   index', 'increments indexRevision once per applied event and not for a no-op',
//   'sets index updatedAtMs to the maximum applied recordedAtMs', 'sets entry updatedAtMs
//   to the last applied event recordedAtMs', 'allows ignored duplicate when indexRevision
//   is MAX_SAFE_INTEGER'.
// - run-created tombstone floor: 'does not resurrect a removed run when its earlier
//   events are replayed', 'replaying a chunk onto its own result ...', 'reduces chunks
//   sequentially through baseIndex to the same result as one pass'.
// - freshness precedence (revision-mismatch before clock-skew): 'checkStatusIndexFreshness
//   enforces exact precedence when multiple stale conditions hold'.
// - prototype-polluting key scan in reduceStatusEvents: 'reduceStatusEvents refuses
//   __proto__ own key as hostile-input' and the three 'refuse an own <key> key anywhere
//   as hostile-input' tests.
// - revision-overflow check: 'refuses revision-overflow at MAX_SAFE_INTEGER without
//   incrementing'.
// - result size cap: 'refuses when result would exceed STATUS_INDEX_MAX_RUNS as too-large'.
// - index updatedAtMs as max (not last event): 'sets index updatedAtMs to the maximum
//   applied recordedAtMs'.
import { types } from 'node:util';

import { containsSecretShape } from '@fleet/shared';
import { describe, expect, it, vi } from 'vitest';

import * as workExecution from '../index.js';
import {
  STATUS_EVENT_KINDS,
  STATUS_INDEX_MAX_RUNS,
  STATUS_PROJECTION_VERSION,
  STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  checkStatusIndexFreshness,
  readStatusEvent,
  reduceStatusEvents,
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
const REFUSED_MALFORMED = { ok: false, reason: 'malformed' };
const REFUSED_TOO_LARGE = { ok: false, reason: 'too-large' };

const NOW_MS = 1_700_000_002_000;

function freshnessInput(overrides: Rec = {}): Rec {
  return { index: validIndex(), nowMs: NOW_MS, maxAgeMs: 10_000, expectedRevision: 9, ...overrides };
}

/** Wraps `target` in a Proxy whose every trap bumps `counter.count`. */
function countingProxy(target: Rec, counter: { count: number }): Rec {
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
  return new Proxy({ ...target }, handler);
}

/** `levels` nested single-key records. */
function nested(levels: number): Rec {
  let node: Rec = {};
  for (let i = 1; i < levels; i += 1) {
    node = { k: node };
  }
  return node;
}

/** A record of `outer` records of `inner` numbers: 1 + outer * (1 + inner) nodes, 3 deep. */
function wide(outer: number, inner: number): Rec {
  const innerRecord: Rec = {};
  for (let i = 0; i < inner; i += 1) {
    innerRecord[`k${i}`] = 1;
  }
  const record: Rec = {};
  for (let i = 0; i < outer; i += 1) {
    record[`k${i}`] = { ...innerRecord };
  }
  return record;
}

/** The reducer and the freshness check, called alike, over a hostile record they each contain. */
const SUBJECTS = [
  {
    name: 'reduceStatusEvents',
    contain: (mutate: (base: Rec, key: string) => unknown): unknown => [mutate(validEvent(), 'revision')],
    call: (input: unknown, detector: (value: unknown) => boolean = isProxy): unknown =>
      reduceStatusEvents(input, detector),
    topLevelOk: [validEvent()],
  },
  {
    name: 'checkStatusIndexFreshness',
    contain: (mutate: (base: Rec, key: string) => unknown): unknown => mutate(freshnessInput(), 'nowMs'),
    call: (input: unknown, detector: (value: unknown) => boolean = isProxy): unknown =>
      checkStatusIndexFreshness(detector, input),
    topLevelOk: freshnessInput(),
  },
] as const;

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

  it('re-exports the reducer and the freshness check from the package root', () => {
    expect(workExecution.reduceStatusEvents).toBe(reduceStatusEvents);
    expect(workExecution.checkStatusIndexFreshness).toBe(checkStatusIndexFreshness);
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
    ['Proxy', (base) => countingProxy(base, counter)],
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

  it.each(
    SUBJECTS.map(
      (subject) =>
        [
          subject.name,
          subject,
          subject.name === 'reduceStatusEvents'
            ? [validEvent({ runId: longRunId })]
            : freshnessInput({ index: validIndex({ removedRevisions: { [longRunId]: 1 } }) }),
        ] as const,
    ),
  )('%s refuses 300-char runId over maxStringLength as hostile-input', (_name, subject, input) => {
    expect(subject.call(input)).toEqual(REFUSED_HOSTILE);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'reduceStatusEvents and checkStatusIndexFreshness refuse an own %s key anywhere as hostile-input',
    (key) => {
      expect(reduceStatusEvents([withOwn(validEvent(), key, 1)], isProxy)).toEqual(REFUSED_HOSTILE);
      expect(reduceStatusEvents([withOwn(validEvent({ version: 2 }), key, 1)], isProxy)).toEqual(REFUSED_HOSTILE);
      expect(reduceStatusEvents([validEvent()], isProxy, withOwn(validIndex(), key, 1))).toEqual(REFUSED_HOSTILE);
      expect(
        reduceStatusEvents([validEvent()], isProxy, validIndex({ runs: { [RUN_A]: withOwn(validEntry(), key, 1) } })),
      ).toEqual(REFUSED_HOSTILE);
      expect(checkStatusIndexFreshness(isProxy, withOwn(freshnessInput(), key, 1))).toEqual(REFUSED_HOSTILE);
      expect(
        checkStatusIndexFreshness(isProxy, freshnessInput({ index: withOwn(validIndex(), key, 1) })),
      ).toEqual(REFUSED_HOSTILE);
      expect(
        checkStatusIndexFreshness(
          isProxy,
          freshnessInput({ index: validIndex({ removedRevisions: withOwn({}, key, 1) }) }),
        ),
      ).toEqual(REFUSED_HOSTILE);
      expect(
        checkStatusIndexFreshness(
          isProxy,
          freshnessInput({ index: validIndex({ runs: { [RUN_A]: withOwn(validEntry(), key, 1) } }) }),
        ),
      ).toEqual(REFUSED_HOSTILE);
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

  const subjectMatrix = SUBJECTS.flatMap((subject) =>
    HOSTILE_CASES.map(
      ([caseName, build]) => [`${subject.name} refuses ${caseName} as hostile-input`, subject, build] as const,
    ),
  );

  it.each(subjectMatrix)('%s', (_title, subject, build) => {
    counter.count = 0;
    expect(subject.call(subject.contain(build))).toEqual(REFUSED_HOSTILE);
    expect(counter.count).toBe(0);
  });

  it.each(SUBJECTS.map((subject) => [subject.name, subject] as const))(
    '%s accepts the valid baseline the hostile matrix mutates',
    (_name, subject) => {
      expect(subject.call(subject.topLevelOk)).toMatchObject({ ok: true });
    },
  );

  it('reduceStatusEvents refuses sparse array in events as hostile-input', () => {
    expect(reduceStatusEvents(new Array(1), isProxy)).toEqual(REFUSED_HOSTILE);
    const holey: unknown[] = new Array(2);
    holey[0] = validEvent();
    expect(reduceStatusEvents(holey, isProxy)).toEqual(REFUSED_HOSTILE);
  });

  it('checkStatusIndexFreshness refuses a sparse array as too-large', () => {
    expect(checkStatusIndexFreshness(isProxy, new Array(1))).toEqual(REFUSED_TOO_LARGE);
  });

  it('every reader refuses too-deep nesting as hostile-input and too-many-nodes as too-large', () => {
    // root record = level 1, so 3 nested levels reach maxDepth 4 and 4 exceed it
    expect(readStatusEvent(validEvent({ state: nested(3) }), isProxy)).toEqual(REFUSED_MALFORMED);
    expect(readStatusEvent(validEvent({ state: nested(4) }), isProxy)).toEqual(REFUSED_HOSTILE);
    expect(readStatusSnapshotEntry(validEntry({ state: nested(3) }), isProxy)).toEqual(REFUSED_MALFORMED);
    expect(readStatusSnapshotEntry(validEntry({ state: nested(4) }), isProxy)).toEqual(REFUSED_HOSTILE);
    // root record = level 1, so 5 nested levels reach maxDepth 6 and 6 exceed it
    expect(readStatusSnapshotIndex(validIndex({ removedRevisions: nested(5) }), isProxy)).toEqual(REFUSED_MALFORMED);
    expect(readStatusSnapshotIndex(validIndex({ removedRevisions: nested(6) }), isProxy)).toEqual(REFUSED_HOSTILE);

    // 1 + 1 + 6 * 11 = 68 nodes > 64, each record within maxKeys 16 and depth 4
    expect(readStatusEvent(validEvent({ state: wide(6, 10) }), isProxy)).toEqual(REFUSED_TOO_LARGE);
    expect(readStatusSnapshotEntry(validEntry({ state: wide(6, 10) }), isProxy)).toEqual(REFUSED_TOO_LARGE);
    // 1 + 1 + 4096 * 41 nodes > 131_072, each record within maxKeys 4096 and depth 6
    expect(readStatusSnapshotIndex(validIndex({ runs: wide(4096, 40) }), isProxy)).toEqual(REFUSED_TOO_LARGE);
  });

  it('readers, reducer, and freshness check refuse a nested Proxy as hostile-input without firing traps', () => {
    const traps = { count: 0 };
    expect(
      readStatusSnapshotIndex(validIndex({ runs: { [RUN_A]: countingProxy(validEntry(), traps) } }), isProxy),
    ).toEqual(REFUSED_HOSTILE);
    expect(reduceStatusEvents([countingProxy(validEvent(), traps)], isProxy)).toEqual(REFUSED_HOSTILE);
    expect(
      checkStatusIndexFreshness(isProxy, freshnessInput({ index: countingProxy(validIndex(), traps) })),
    ).toEqual(REFUSED_HOSTILE);
    expect(traps.count).toBe(0);
  });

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
    ['false', false],
    ['300-char string', 'x'.repeat(300)],
  ];
  const matrix = READERS.flatMap((reader) =>
    TOP_LEVEL.map(([caseName, input]) => [`${reader.name} refuses top-level ${caseName} as malformed without calling detector`, reader, input] as const),
  );

  it.each(matrix)('%s', (_title, reader, input) => {
    const detector = vi.fn(() => true);
    expect(reader.read(input, detector)).toEqual(REFUSED_MALFORMED);
    expect(detector).not.toHaveBeenCalled();
  });

  const subjectMatrix = SUBJECTS.flatMap((subject) =>
    TOP_LEVEL.map(
      ([caseName, input]) =>
        [`${subject.name} refuses top-level ${caseName} as malformed without calling detector`, subject, input] as const,
    ),
  );

  it.each(subjectMatrix)('%s', (_title, subject, input) => {
    const detector = vi.fn(() => true);
    expect(subject.call(input, detector)).toEqual(REFUSED_MALFORMED);
    expect(detector).not.toHaveBeenCalled();
  });

  it('reduceStatusEvents and checkStatusIndexFreshness refuse a top-level number or wrong container as malformed and NaN as hostile-input', () => {
    for (const subject of SUBJECTS) {
      expect(subject.call(5)).toEqual(REFUSED_MALFORMED);
      expect(subject.call(NaN)).toEqual(REFUSED_HOSTILE);
    }
    expect(reduceStatusEvents({}, isProxy)).toEqual(REFUSED_MALFORMED);
    expect(checkStatusIndexFreshness(isProxy, [])).toEqual(REFUSED_MALFORMED);
  });

  it('checkStatusIndexFreshness refuses non-function isProxy as missing-detector without touching input', () => {
    const reads = { count: 0 };
    const trap = Object.defineProperty({}, 'index', {
      enumerable: true,
      get() {
        reads.count += 1;
        return null;
      },
    });
    for (const detector of [undefined, null, 'yes', {}]) {
      expect(checkStatusIndexFreshness(detector as never, trap)).toEqual({ ok: false, reason: 'missing-detector' });
      expect(checkStatusIndexFreshness(detector as never, null)).toEqual({ ok: false, reason: 'missing-detector' });
    }
    expect(reads.count).toBe(0);
  });

  it('reduceStatusEvents refuses plain-object array-like as malformed', () => {
    expect(reduceStatusEvents({ length: 1_000_000, 0: validEvent() }, isProxy)).toEqual(REFUSED_MALFORMED);
    expect(reduceStatusEvents({ length: 1, 0: validEvent() }, isProxy)).toEqual(REFUSED_MALFORMED);
  });

  it('reduceStatusEvents refuses unknown runId on update event as malformed', () => {
    expect(reduceStatusEvents([eventOf('state-changed')], isProxy)).toEqual(REFUSED_MALFORMED);
    // the whole chunk is refused, not only the offending event
    expect(
      reduceStatusEvents([validEvent({ runId: RUN_B }), eventOf('state-changed', { revision: 4 })], isProxy),
    ).toEqual(REFUSED_MALFORMED);
    for (const kind of STATUS_EVENT_KINDS.filter((k) => k !== 'run-created' && k !== 'run-removed')) {
      expect(reduceStatusEvents([eventOf(kind)], isProxy)).toEqual(REFUSED_MALFORMED);
    }
  });

  it('reduceStatusEvents validates baseIndex and returns its refusal', () => {
    const events = [validEvent()];
    expect(reduceStatusEvents(events, isProxy, null)).toEqual(REFUSED_MALFORMED);
    expect(reduceStatusEvents(events, isProxy, validIndex({ version: 2 }))).toEqual({
      ok: false,
      reason: 'unknown-version',
    });
    expect(reduceStatusEvents(events, isProxy, validIndex({ extra: 1 }))).toEqual(REFUSED_MALFORMED);
    expect(
      reduceStatusEvents(events, isProxy, validIndex({ runs: { [RUN_A]: validEntry({ baseBranch: SECRET_BRANCH }) } })),
    ).toEqual({ ok: false, reason: 'secret-shape' });
    expect(
      reduceStatusEvents(events, isProxy, validIndex({ runs: runsOf(STATUS_INDEX_MAX_RUNS + 1), removedRevisions: {} })),
    ).toEqual(REFUSED_TOO_LARGE);
    expect(reduceStatusEvents(events, isProxy, withOwn(validIndex(), '__proto__', 1))).toEqual(REFUSED_HOSTILE);
    // the baseIndex refusal wins over a malformed events argument
    expect(reduceStatusEvents('not events', isProxy, validIndex({ version: 2 }))).toEqual({
      ok: false,
      reason: 'unknown-version',
    });
    // a valid baseIndex does not rescue a refused events argument
    expect(reduceStatusEvents('not events', isProxy, validIndex())).toEqual(REFUSED_MALFORMED);
  });

  it('checkStatusIndexFreshness refuses missing or extra keys on input as malformed', () => {
    for (const key of ['index', 'nowMs', 'maxAgeMs', 'expectedRevision']) {
      expect(checkStatusIndexFreshness(isProxy, without(freshnessInput(), key))).toEqual(REFUSED_MALFORMED);
    }
    expect(checkStatusIndexFreshness(isProxy, freshnessInput({ extra: 1 }))).toEqual(REFUSED_MALFORMED);
    expect(checkStatusIndexFreshness(isProxy, {})).toEqual(REFUSED_MALFORMED);
    // an index missing is `null`, never absent; an unknown version on the input is just an extra key
    expect(checkStatusIndexFreshness(isProxy, freshnessInput({ version: 2 }))).toEqual(REFUSED_MALFORMED);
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

const EMPTY_INDEX = { version: 1, indexRevision: 0, updatedAtMs: 0, runs: {}, removedRevisions: {} };

function ev(kind: StatusEventKind, runId: string, revision: number, recordedAtMs: number, overrides: Rec = {}): Rec {
  return eventOf(kind, { runId, revision, recordedAtMs, ...overrides });
}

function reduced(events: unknown, baseIndex?: unknown) {
  const result = reduceStatusEvents(events, isProxy, baseIndex);
  if (!result.ok) {
    throw new Error(`reduceStatusEvents refused: ${result.reason}`);
  }
  return result;
}

function creates(count: number): Rec[] {
  return Array.from({ length: count }, (_, i) => validEvent({ runId: runIdN(i), revision: 1 }));
}

describe('reduceStatusEvents refusals', () => {
  it('reduceStatusEvents refuses more than STATUS_REDUCE_MAX_EVENTS_PER_CHUNK events as too-large', () => {
    expect(reduceStatusEvents(creates(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK + 1), isProxy)).toEqual(REFUSED_TOO_LARGE);
    const atLimit = reduced(creates(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK));
    expect(atLimit.applied).toBe(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
    expect(Object.keys(atLimit.value.runs)).toHaveLength(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
  });

  it('reduceStatusEvents refuses when result would exceed STATUS_INDEX_MAX_RUNS as too-large', () => {
    const fullRuns = validIndex({ runs: runsOf(STATUS_INDEX_MAX_RUNS), removedRevisions: {} });
    const newRun = validEvent({ runId: runIdN(STATUS_INDEX_MAX_RUNS), revision: 1 });
    expect(reduceStatusEvents([newRun], isProxy, fullRuns)).toEqual(REFUSED_TOO_LARGE);

    const almostFull = validIndex({ runs: runsOf(STATUS_INDEX_MAX_RUNS - 1), removedRevisions: {} });
    const filled = reduced([newRun], almostFull);
    expect(Object.keys(filled.value.runs)).toHaveLength(STATUS_INDEX_MAX_RUNS);

    const removed: Rec = {};
    for (let i = 0; i < STATUS_INDEX_MAX_RUNS; i += 1) {
      removed[runIdN(i)] = 1;
    }
    const fullTombstones = validIndex({ runs: { [RUN_A]: validEntry() }, removedRevisions: removed });
    expect(reduceStatusEvents([ev('run-removed', RUN_A, 5, 1)], isProxy, fullTombstones)).toEqual(
      REFUSED_TOO_LARGE,
    );
    // an ignored event adds nothing, so the same full index is accepted
    expect(reduced([ev('run-removed', runIdN(9000), 5, 1)], fullTombstones).ignored).toBe(1);
  });

  it('reduceStatusEvents refuses the whole chunk when any event fails to read', () => {
    const good = validEvent();
    const bad: readonly (readonly [string, Rec, string])[] = [
      ['unknown-version', validEvent({ version: 2, runId: RUN_B }), 'unknown-version'],
      ['secret-shape', validEvent({ runId: RUN_B, baseBranch: SECRET_BRANCH }), 'secret-shape'],
      ['malformed', validEvent({ runId: RUN_B, round: 9 }), 'malformed'],
      // Decoded once at the chunk boundary, an array in a field is no longer the
      // old per-event snapshot's too-many-items: it is a wrong field type.
      ['array field', validEvent({ runId: RUN_B, state: ['running'] }), 'malformed'],
    ];
    for (const [, event, reason] of bad) {
      expect(reduceStatusEvents([good, event], isProxy)).toEqual({ ok: false, reason });
      expect(reduceStatusEvents([event, good], isProxy)).toEqual({ ok: false, reason });
    }
  });

  it('reduceStatusEvents refuses revision-overflow at MAX_SAFE_INTEGER without incrementing', () => {
    const atMax = validIndex({ indexRevision: Number.MAX_SAFE_INTEGER });
    expect(reduceStatusEvents([eventOf('state-changed', { revision: 5 })], isProxy, atMax)).toEqual({
      ok: false,
      reason: 'revision-overflow',
    });
    // one below the maximum the same event applies and reaches it; a second then overflows
    const belowMax = validIndex({ indexRevision: Number.MAX_SAFE_INTEGER - 1 });
    const first = eventOf('state-changed', { revision: 5 });
    const second = eventOf('state-changed', { revision: 6 });
    expect(reduced([first], belowMax).value.indexRevision).toBe(Number.MAX_SAFE_INTEGER);
    expect(reduceStatusEvents([first, second], isProxy, belowMax)).toEqual({
      ok: false,
      reason: 'revision-overflow',
    });
  });

  it('reduceStatusEvents allows ignored duplicate when indexRevision is MAX_SAFE_INTEGER', () => {
    const atMax = validIndex({ indexRevision: Number.MAX_SAFE_INTEGER });
    const result = reduced([eventOf('state-changed', { revision: 4 })], atMax);
    expect(result.value.indexRevision).toBe(Number.MAX_SAFE_INTEGER);
    expect(result).toMatchObject({ ok: true, applied: 0, ignored: 1 });
  });
});

describe('reduceStatusEvents semantics', () => {
  it('treats run-removed for an absent run as a no-op that leaves the index unchanged', () => {
    expect(reduced([ev('run-removed', RUN_A, 3, 50)])).toEqual({
      ok: true,
      value: EMPTY_INDEX,
      applied: 0,
      ignored: 1,
    });
    // against a populated index: neither a never-seen nor an already-removed run gains or changes a tombstone
    const base = validIndex();
    const result = reduced(
      [ev('run-removed', runIdN(7), 2, 1), ev('run-removed', RUN_B, 99, 2)],
      base,
    );
    expect(result).toEqual({ ok: true, value: base, applied: 0, ignored: 2 });
    expect(result.value.removedRevisions).toEqual({ [RUN_B]: 5 });
  });

  it('replaying a chunk onto its own result yields an identical snapshot index', () => {
    const chunk = [
      ev('run-created', RUN_A, 1, 100),
      ev('state-changed', RUN_A, 2, 200, { state: 'merged' }),
      ev('run-created', RUN_B, 1, 300),
      ev('run-removed', RUN_B, 2, 400),
    ];
    const first = reduced(chunk);
    expect(first).toMatchObject({ applied: 4, ignored: 0 });
    expect(first.value.indexRevision).toBe(4);
    expect(Object.keys(first.value.runs)).toEqual([RUN_A]);
    expect(first.value.runs[RUN_A]?.state).toBe('merged');
    expect(first.value.removedRevisions).toEqual({ [RUN_B]: 2 });
    const replay = reduced(chunk, first.value);
    expect(replay.value).toEqual(first.value);
    expect(replay).toMatchObject({ applied: 0, ignored: 4 });
  });

  it('ignores a lower or equal revision event for an existing run', () => {
    const base = validIndex();
    const stale = [
      eventOf('state-changed', { revision: 4, state: 'merged', recordedAtMs: 9_000_000_000_000 }),
      eventOf('state-changed', { revision: 3, state: 'merged', recordedAtMs: 9_000_000_000_000 }),
    ];
    const staleRemovals = [ev('run-removed', RUN_A, 4, 1), ev('run-removed', RUN_A, 3, 1)];
    const result = reduced([...stale, ...staleRemovals], base);
    expect(result).toMatchObject({ applied: 0, ignored: 4 });
    expect(result.value).toEqual(base);
    expect(result.value.runs[RUN_A]?.state).toBe('gating');
    // a removal one revision higher is the first to apply
    expect(reduced([ev('run-removed', RUN_A, 5, 1)], base).value.removedRevisions[RUN_A]).toBe(5);
    // one revision higher is the first to apply
    const applied = reduced([eventOf('state-changed', { revision: 5, state: 'merged' })], base);
    expect(applied.applied).toBe(1);
    expect(applied.value.runs[RUN_A]).toMatchObject({ state: 'merged', revision: 5 });
  });

  it('does not resurrect a removed run when its earlier events are replayed', () => {
    const removedOnce = reduced([ev('run-created', RUN_A, 1, 10), ev('run-removed', RUN_A, 3, 20)]);
    expect(removedOnce.value.removedRevisions).toEqual({ [RUN_A]: 3 });
    const replay = reduced(
      [
        ev('run-created', RUN_A, 1, 10),
        eventOf('state-changed', { revision: 2 }),
        ev('run-created', RUN_A, 3, 30),
        ev('run-removed', RUN_A, 4, 40),
      ],
      removedOnce.value,
    );
    expect(replay).toMatchObject({ applied: 0, ignored: 4 });
    expect(replay.value.runs).toEqual({});
    expect(replay.value.removedRevisions).toEqual({ [RUN_A]: 3 });
    expect(replay.value).toEqual(removedOnce.value);
  });

  it('resurrects a removed run on run-created with higher revision and deletes tombstone', () => {
    const history = reduced([
      ev('run-created', RUN_A, 1, 10),
      eventOf('stop-requested', { revision: 2, recordedAtMs: 11 }),
      eventOf('pr-updated', { revision: 3, recordedAtMs: 12 }),
      ev('run-removed', RUN_A, 4, 13),
    ]);
    expect(history.value.removedRevisions).toEqual({ [RUN_A]: 4 });
    const revived = reduced(
      [ev('run-created', RUN_A, 5, 50, { state: 'ready', round: 0, tier: 1, baseBranch: 'main' })],
      history.value,
    );
    expect(revived.applied).toBe(1);
    expect(revived.value.removedRevisions).toEqual({});
    expect(revived.value.runs[RUN_A]).toEqual({
      runId: RUN_A,
      revision: 5,
      updatedAtMs: 50,
      state: 'ready',
      round: 0,
      tier: 1,
      baseBranch: 'main',
      stopMode: null,
      prNumber: null,
    });
  });

  it('ignores run-created for a run that already exists', () => {
    const base = validIndex();
    const result = reduced([validEvent({ revision: 99, state: 'merged', tier: 2 })], base);
    expect(result).toMatchObject({ applied: 0, ignored: 1 });
    expect(result.value).toEqual(base);
    expect(result.value.runs[RUN_A]).toEqual(validEntry());
  });

  it('applies each update kind to its own field only and keeps the others', () => {
    const base = reduced([validEvent({ revision: 1 })]).value;
    const created = base.runs[RUN_A];
    const cases: readonly (readonly [StatusEventKind, Rec, Rec])[] = [
      ['state-changed', { state: 'merged' }, { state: 'merged' }],
      ['round-updated', { round: 2 }, { round: 2 }],
      ['base-branch-updated', { baseBranch: 'chain/other' }, { baseBranch: 'chain/other' }],
      ['stop-requested', { stopMode: 'force' }, { stopMode: 'force' }],
      ['pr-updated', { prNumber: 77 }, { prNumber: 77 }],
    ];
    for (const [kind, fields, expected] of cases) {
      const next = reduced([eventOf(kind, { revision: 2, recordedAtMs: 7, ...fields })], base).value.runs[RUN_A];
      expect({ kind, entry: next }).toEqual({
        kind,
        entry: { ...created, ...expected, revision: 2, updatedAtMs: 7 },
      });
    }
  });

  it('increments indexRevision once per applied event and not for a no-op', () => {
    const run = runIdN(1);
    const chunk = [
      ev('run-created', run, 1, 10),
      ev('run-created', run, 1, 11),
      eventOf('state-changed', { runId: run, revision: 2, recordedAtMs: 12, state: 'merged' }),
      eventOf('state-changed', { runId: run, revision: 2, recordedAtMs: 13, state: 'merged' }),
    ];
    const fromBase = reduced(chunk, validIndex());
    expect(fromBase).toMatchObject({ applied: 2, ignored: 2 });
    expect(fromBase.value.indexRevision).toBe(11);
    const fromEmpty = reduced(chunk);
    expect(fromEmpty).toMatchObject({ applied: 2, ignored: 2 });
    expect(fromEmpty.value.indexRevision).toBe(2);
    expect(reduced([], validIndex()).value.indexRevision).toBe(9);
  });

  it('sets index updatedAtMs to the maximum applied recordedAtMs', () => {
    const descending = reduced([
      ev('run-created', RUN_A, 1, 5000),
      eventOf('state-changed', { revision: 2, recordedAtMs: 3000, state: 'merged' }),
    ]);
    expect(descending.value.updatedAtMs).toBe(5000);
    // an ignored event, however late, does not move it
    const withIgnored = reduced(
      [eventOf('state-changed', { revision: 2, recordedAtMs: 9000, state: 'merged' })],
      descending.value,
    );
    expect(withIgnored.value.updatedAtMs).toBe(5000);
    // an applied event earlier than the base's own updatedAtMs does not lower it
    const base = validIndex();
    const earlier = reduced([eventOf('state-changed', { revision: 5, recordedAtMs: 1 })], base);
    expect(earlier.applied).toBe(1);
    expect(earlier.value.updatedAtMs).toBe(base['updatedAtMs']);
  });

  it('sets entry updatedAtMs to the last applied event recordedAtMs', () => {
    const result = reduced([
      ev('run-created', RUN_A, 1, 5000),
      eventOf('state-changed', { revision: 2, recordedAtMs: 3000, state: 'merged' }),
      eventOf('state-changed', { revision: 2, recordedAtMs: 9000, state: 'ready' }),
    ]);
    expect(result).toMatchObject({ applied: 2, ignored: 1 });
    expect(result.value.runs[RUN_A]).toMatchObject({ revision: 2, updatedAtMs: 3000, state: 'merged' });
  });

  it('reduces chunks sequentially through baseIndex to the same result as one pass', () => {
    const events = [
      ev('run-created', RUN_A, 1, 100),
      ev('run-created', RUN_B, 1, 110),
      eventOf('pr-updated', { runId: RUN_A, revision: 2, recordedAtMs: 120 }),
      ev('run-removed', RUN_B, 2, 130),
      ev('run-created', RUN_B, 1, 140),
      eventOf('state-changed', { runId: RUN_A, revision: 3, recordedAtMs: 150, state: 'merged' }),
    ];
    const onePass = reduced(events);
    expect(onePass).toMatchObject({ applied: 5, ignored: 1 });
    for (const split of [[2, 4], [1, 5], [3, 3], [1, 1, 1, 1, 1, 1]]) {
      let base: unknown;
      let applied = 0;
      let ignored = 0;
      let offset = 0;
      for (const size of split) {
        const step = reduced(events.slice(offset, offset + size), base);
        offset += size;
        base = step.value;
        applied += step.applied;
        ignored += step.ignored;
      }
      expect({ split, base, applied, ignored }).toEqual({ split, base: onePass.value, applied: 5, ignored: 1 });
    }
  });

  it('reduceStatusEvents returns a frozen index and leaves its inputs unchanged', () => {
    const added = runIdN(1);
    const events = [validEvent(), ev('run-created', added, 1, 1)];
    const base = validIndex();
    const eventsBefore = structuredClone(events);
    const baseBefore = structuredClone(base);
    const result = reduced(events, base);
    expect(events).toEqual(eventsBefore);
    expect(base).toEqual(baseBefore);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.runs)).toBe(true);
    expect(Object.isFrozen(result.value.removedRevisions)).toBe(true);
    expect(result).toMatchObject({ applied: 1, ignored: 1 });
    expect(Object.isFrozen(result.value.runs[added])).toBe(true);
    expect(readStatusSnapshotIndex(result.value, isProxy)).toEqual({ ok: true, value: result.value });
  });
});

describe('checkStatusIndexFreshness', () => {
  const U = 1_700_000_001_000;

  const check = (overrides: Rec) => checkStatusIndexFreshness(isProxy, freshnessInput(overrides));

  it('checkStatusIndexFreshness returns missing when index is null even with invalid clock', () => {
    const missing = { ok: true, status: 'missing', reason: 'missing', indexRevision: null, indexAgeMs: null };
    expect(check({ index: null })).toEqual(missing);
    expect(check({ index: null, nowMs: 1.5, maxAgeMs: -1, expectedRevision: 'x' })).toEqual(missing);
  });

  it('checkStatusIndexFreshness returns stale invalid-index when index fails validation', () => {
    const invalid = { ok: true, status: 'stale', reason: 'invalid-index', indexRevision: null, indexAgeMs: null };
    for (const index of [
      validIndex({ version: 2 }),
      validIndex({ extra: 1 }),
      validIndex({ runs: { [RUN_A]: validEntry({ round: 9 }) } }),
      validIndex({ runs: { [RUN_A]: validEntry({ baseBranch: SECRET_BRANCH }) } }),
      without(validIndex(), 'runs'),
      {},
      [],
      5,
      'index',
      true,
    ]) {
      expect({ index, result: check({ index }) }).toEqual({ index, result: invalid });
    }
  });

  it('checkStatusIndexFreshness returns stale invalid-clock for fractional or negative nowMs or maxAgeMs', () => {
    const invalid = { ok: true, status: 'stale', reason: 'invalid-clock', indexRevision: 9, indexAgeMs: null };
    for (const overrides of [
      { nowMs: 1.5 },
      { nowMs: -1 },
      { nowMs: '1' },
      { nowMs: null },
      { nowMs: 2 ** 53 },
      { maxAgeMs: 0.5 },
      { maxAgeMs: -1 },
      { maxAgeMs: '1' },
      { maxAgeMs: null },
      { expectedRevision: 1.5 },
      { expectedRevision: -1 },
      { expectedRevision: '9' },
      { expectedRevision: null },
    ]) {
      expect({ overrides, result: check(overrides) }).toEqual({ overrides, result: invalid });
    }
  });

  it('checkStatusIndexFreshness returns stale clock-skew when nowMs is before index updatedAtMs', () => {
    expect(check({ nowMs: U - 1 })).toEqual({
      ok: true,
      status: 'stale',
      reason: 'clock-skew',
      indexRevision: 9,
      indexAgeMs: null,
    });
    expect(check({ nowMs: U })).toMatchObject({ status: 'fresh', indexAgeMs: 0 });
  });

  it('checkStatusIndexFreshness returns stale revision-mismatch when expectedRevision differs', () => {
    for (const expectedRevision of [8, 10, 0]) {
      expect(check({ expectedRevision })).toEqual({
        ok: true,
        status: 'stale',
        reason: 'revision-mismatch',
        indexRevision: 9,
        indexAgeMs: NOW_MS - U,
      });
    }
  });

  it('checkStatusIndexFreshness returns stale age-exceeded when age exceeds maxAgeMs', () => {
    expect(check({ maxAgeMs: NOW_MS - U - 1 })).toEqual({
      ok: true,
      status: 'stale',
      reason: 'age-exceeded',
      indexRevision: 9,
      indexAgeMs: NOW_MS - U,
    });
    expect(check({ maxAgeMs: 0 })).toMatchObject({ reason: 'age-exceeded' });
  });

  it('checkStatusIndexFreshness returns fresh when all checks pass', () => {
    const fresh = { ok: true, status: 'fresh', reason: 'fresh', indexRevision: 9, indexAgeMs: NOW_MS - U };
    expect(check({})).toEqual(fresh);
    // age equal to maxAgeMs is still fresh
    expect(check({ maxAgeMs: NOW_MS - U })).toEqual(fresh);
    expect(check({ index: validIndex({ indexRevision: 0, runs: {}, removedRevisions: {} }), expectedRevision: 0 })).toEqual({
      ...fresh,
      indexRevision: 0,
    });
  });

  it('checkStatusIndexFreshness enforces exact precedence when multiple stale conditions hold', () => {
    const everythingWrong = { nowMs: U - 1, maxAgeMs: 0, expectedRevision: 1 };
    // invalid-index beats an invalid clock, skew and mismatch
    expect(check({ index: validIndex({ version: 2 }), ...everythingWrong, nowMs: 1.5 })).toMatchObject({
      reason: 'invalid-index',
    });
    // invalid-clock beats skew and mismatch
    expect(check({ ...everythingWrong, maxAgeMs: 0.5 })).toMatchObject({ reason: 'invalid-clock' });
    expect(check({ ...everythingWrong, expectedRevision: -1 })).toMatchObject({ reason: 'invalid-clock' });
    // clock-skew beats mismatch
    expect(check(everythingWrong)).toMatchObject({ reason: 'clock-skew', indexAgeMs: null });
    // revision-mismatch beats age-exceeded
    expect(check({ maxAgeMs: 0, expectedRevision: 1 })).toMatchObject({
      reason: 'revision-mismatch',
      indexAgeMs: NOW_MS - U,
    });
    // age-exceeded alone
    expect(check({ maxAgeMs: 0 })).toMatchObject({ reason: 'age-exceeded' });
  });
});

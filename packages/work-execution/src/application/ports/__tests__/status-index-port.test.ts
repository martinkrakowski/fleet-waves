// SB3: the LaneRunStatusIndexPort boundary parsers and result unions.
//
// Break-test proofs: each rule below was disabled in LaneRunStatusIndexPort.out-port.ts,
// this file was run and the named test failed, then the implementation was restored.
// - LANE_RUN_ID_PATTERN check in parseLaneRunStatusRunId: 'parseLaneRunStatusRunId refuses
//   null, undefined, wrong primitives, Proxy, getter, and malformed runIds with
//   invalid-run-id'.
// - top-level null/undefined/string/boolean guard and the too-many-items mapping in
//   parseStatusEventBatch: 'parseStatusEventBatch refuses oversized, sparse, array-like,
//   hostile, secret-shaped, and unknown-version batches' (and, for the guard, 'parseStatusEventBatch
//   refuses top-level null, undefined, string, and boolean as malformed without calling detector').
// - the element-level `too-large` mapping in parseStatusEventBatch: 'returns malformed rather than
//   too-large when an event field is an array'.
// - the batch-wide hostile-input precedence in parseStatusEventBatch: 'prioritizes batch-wide
//   hostile-input over earlier unknown-version elements with zero proxy traps'.
// - the position independence of that precedence: 'answers hostile-input for a hostile element in any
//   position of the batch'.
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { STATUS_REDUCE_MAX_EVENTS_PER_CHUNK } from '../../../domain/status-projection.js';
import type {
  StatusEventRecord,
  StatusSnapshotEntry,
  StatusSnapshotIndex,
} from '../../../domain/status-projection.js';
import {
  parseLaneRunStatusRunId,
  parseStatusEventBatch,
  type LaneRunStatusAppendResult,
  type LaneRunStatusIndexPort,
  type LaneRunStatusIndexReadResult,
  type LaneRunStatusReplaceResult,
  type LaneRunStatusRunReadResult,
} from '../out/LaneRunStatusIndexPort.out-port.js';
import * as outBarrel from '../out/index.js';

const isProxy = types.isProxy;
const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SECRET_CANARY = `ghp_${'a'.repeat(24)}`;
const SECRET_BRANCH = 'chain/' + 'sk-' + 'a'.repeat(20);

type Rec = Record<string, unknown>;

function validEvent(overrides: Rec = {}): Rec {
  return {
    version: 1,
    runId: RUN_ID,
    revision: 1,
    recordedAtMs: 1_000,
    kind: 'run-created',
    state: 'running',
    round: 1,
    tier: 2,
    baseBranch: 'main',
    stopMode: null,
    prNumber: null,
    ...overrides,
  };
}

const throwingDetector = (): boolean => {
  throw new Error('detector failure');
};

const BAD_DETECTORS = [undefined, null, 'detector', {}, throwingDetector] as const;

/**
 * A Proxy that counts every trap it fires and then throws; the boundary must
 * fire none, so the count stays at zero and the refusal is the detector's.
 */
function trapCountingProxy(target: Rec, counter: { count: number }): Rec {
  const trap = (): never => {
    counter.count += 1;
    throw new Error('a proxy trap must never run');
  };
  const handler: ProxyHandler<Rec> = {
    get: trap,
    has: trap,
    ownKeys: trap,
    getOwnPropertyDescriptor: trap,
    getPrototypeOf: trap,
  };
  return new Proxy({ ...target }, handler);
}

describe('outbound port barrel', () => {
  it('outbound port barrel re-exports LaneRunStatusIndexPort parsers', () => {
    expect(outBarrel.parseLaneRunStatusRunId).toBe(parseLaneRunStatusRunId);
    expect(outBarrel.parseStatusEventBatch).toBe(parseStatusEventBatch);
  });
});

describe('parseLaneRunStatusRunId', () => {
  it('parseLaneRunStatusRunId refuses non-function or throwing detector with invalid-detector without reading input', () => {
    const raw = {
      get runId(): string {
        throw new Error('input must not be read');
      },
    };
    for (const detector of BAD_DETECTORS) {
      expect(parseLaneRunStatusRunId(raw, detector as never)).toEqual({
        ok: false,
        reason: 'invalid-detector',
      });
    }
    expect(parseLaneRunStatusRunId(RUN_ID, undefined as never)).toEqual({
      ok: false,
      reason: 'invalid-detector',
    });
    expect(parseLaneRunStatusRunId(RUN_ID, throwingDetector)).toEqual({
      ok: false,
      reason: 'invalid-detector',
    });
  });

  it('parseLaneRunStatusRunId refuses null, undefined, wrong primitives, Proxy, getter, and malformed runIds with invalid-run-id', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const getter = {
      get runId(): string {
        throw new Error('getter must never run');
      },
    };
    for (const raw of [
      null,
      undefined,
      7,
      true,
      false,
      10n,
      Symbol('run'),
      () => RUN_ID,
      {},
      [],
      [RUN_ID],
      { runId: RUN_ID },
      new Proxy({}, {}),
      new Proxy([RUN_ID], {}),
      revocable.proxy,
      getter,
      '',
      'run-',
      'x'.repeat(257),
      `run-${'0'.repeat(1000)}`,
      RUN_ID.toLowerCase(),
      `${RUN_ID}x`,
      ` ${RUN_ID}`,
      `${RUN_ID}\n`,
      'run-81ARZ3NDEKTSV4RRFFQ69G5FAV',
      '../etc/passwd',
      SECRET_CANARY,
    ]) {
      expect(parseLaneRunStatusRunId(raw, isProxy)).toEqual({ ok: false, reason: 'invalid-run-id' });
    }
  });

  it('parseLaneRunStatusRunId accepts a valid ULID runId and never echoes refused values', () => {
    const accepted = parseLaneRunStatusRunId(RUN_ID, isProxy);
    expect(accepted).toEqual({ ok: true, runId: RUN_ID });
    expect(Object.isFrozen(accepted)).toBe(true);
    for (const raw of [SECRET_CANARY, `${SECRET_CANARY}\n`, { runId: SECRET_CANARY }, 'x'.repeat(1000)]) {
      const refused = parseLaneRunStatusRunId(raw, isProxy);
      expect(refused).toEqual({ ok: false, reason: 'invalid-run-id' });
      expect(Object.isFrozen(refused)).toBe(true);
      expect(JSON.stringify(refused)).not.toContain(SECRET_CANARY);
      expect(JSON.stringify(refused)).not.toContain('xxxx');
    }
  });
});

describe('parseStatusEventBatch', () => {
  it('parseStatusEventBatch refuses non-function or throwing detector with missing-detector', () => {
    const raw = [validEvent()];
    for (const detector of BAD_DETECTORS) {
      expect(parseStatusEventBatch(raw, detector as never)).toEqual({
        ok: false,
        reason: 'missing-detector',
      });
    }
    const getter = {
      get length(): number {
        throw new Error('input must not be read');
      },
    };
    expect(parseStatusEventBatch(getter, undefined as never)).toEqual({
      ok: false,
      reason: 'missing-detector',
    });
  });

  it('parseStatusEventBatch refuses top-level null, undefined, string, and boolean as malformed without calling detector', () => {
    for (const raw of [null, undefined, 'batch', '', true, false]) {
      const detector = vi.fn(() => false);
      expect(parseStatusEventBatch(raw, detector)).toEqual({ ok: false, reason: 'malformed' });
      expect(detector).not.toHaveBeenCalled();
    }
  });

  it('parseStatusEventBatch refuses oversized, sparse, array-like, hostile, secret-shaped, and unknown-version batches', () => {
    const malformed = (raw: unknown): void =>
      expect(parseStatusEventBatch(raw, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    const tooLarge = (raw: unknown): void =>
      expect(parseStatusEventBatch(raw, isProxy)).toEqual({ ok: false, reason: 'too-large' });
    const hostile = (raw: unknown): void =>
      expect(parseStatusEventBatch(raw, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });

    malformed(5);
    malformed({});
    malformed({ length: 1, 0: validEvent() });
    malformed({ length: 1_000_000, 0: validEvent() });
    malformed([null]);
    malformed(['event']);
    malformed([validEvent({ kind: 'nope' })]);
    malformed([validEvent(), validEvent({ extra: 1 })]);

    tooLarge(Array.from({ length: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK + 1 }, () => validEvent()));
    tooLarge(new Array(1_000_000));

    hostile(new Array(2));
    const holed = ['x', 'y'];
    delete holed[0];
    hostile(holed);
    hostile(new Proxy([validEvent()], {}));
    hostile([new Proxy(validEvent(), {})]);
    const revocable = Proxy.revocable([validEvent()], {});
    revocable.revoke();
    hostile(revocable.proxy);
    hostile([
      {
        ...validEvent(),
        get runId(): string {
          throw new Error('getter must never run');
        },
      },
    ]);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    hostile(cyclic);
    hostile([validEvent({ revision: Number.NaN })]);
    hostile([validEvent({ revision: Number.POSITIVE_INFINITY })]);
    hostile([validEvent({ revision: -0 })]);
    hostile([validEvent({ revision: 1n })]);
    hostile([validEvent({ revision: Symbol('r') })]);
    hostile([validEvent({ revision: () => 1 })]);
    hostile([Object.create({ ...validEvent() }) as unknown]);
    hostile([Object.defineProperty(validEvent(), Symbol('hidden'), { value: 1, enumerable: true })]);
    hostile([Object.defineProperty(validEvent(), 'hidden', { value: 1, enumerable: false })]);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      hostile([Object.defineProperty(validEvent(), key, { value: {}, enumerable: true, configurable: true, writable: true })]);
    }

    for (const baseBranch of [SECRET_BRANCH]) {
      const result = parseStatusEventBatch([validEvent(), validEvent({ baseBranch })], isProxy);
      expect(result).toEqual({ ok: false, reason: 'secret-shape' });
      expect(JSON.stringify(result)).not.toContain('sk-');
    }

    for (const version of [0, 2, 99]) {
      expect(parseStatusEventBatch([validEvent(), validEvent({ version })], isProxy)).toEqual({
        ok: false,
        reason: 'unknown-version',
      });
    }
  });

  it('returns malformed rather than too-large when an event field is an array', () => {
    const arrayFields: readonly Rec[] = [
      { state: ['running'] },
      { round: [1] },
      { tier: [2] },
      { baseBranch: ['main'] },
      { stopMode: ['manual'] },
      { prNumber: [7] },
    ];
    for (const overrides of arrayFields) {
      expect(parseStatusEventBatch([validEvent(overrides)], isProxy)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    // A field that is not a primitive at all is a shape error as well.
    expect(parseStatusEventBatch([validEvent({ state: { value: 'running' } })], isProxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('prioritizes batch-wide hostile-input over earlier unknown-version elements with zero proxy traps', () => {
    const ownKey = (key: string): Rec =>
      Object.defineProperty(validEvent(), key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(parseStatusEventBatch([validEvent({ version: 2 }), ownKey(key)], isProxy)).toEqual({
        ok: false,
        reason: 'hostile-input',
      });
    }
    // An element-level refusal before the hostile element does not hide it.
    expect(parseStatusEventBatch([validEvent({ extra: 1 }), ownKey('__proto__')], isProxy)).toEqual({
      ok: false,
      reason: 'hostile-input',
    });

    const traps = { count: 0 };
    const counted = trapCountingProxy(validEvent(), traps);
    expect(parseStatusEventBatch([validEvent({ version: 2 }), counted], isProxy)).toEqual({
      ok: false,
      reason: 'hostile-input',
    });
    expect(traps.count).toBe(0);
  });

  it('answers hostile-input for a hostile element in any position of the batch', () => {
    const ownKey = (key: string): Rec =>
      Object.defineProperty(validEvent(), key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    const hostile = ownKey('__proto__');
    for (const batch of [
      [hostile, validEvent()],
      [validEvent(), hostile],
      [validEvent(), hostile, validEvent()],
    ]) {
      expect(parseStatusEventBatch(batch, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    }
    // Beside an element refused for another reason, the batch is still hostile.
    expect(parseStatusEventBatch([validEvent({ version: 2 }), hostile], isProxy)).toEqual({
      ok: false,
      reason: 'hostile-input',
    });
    // A Proxy anywhere in the batch is refused as hostile without one trap.
    const traps = { count: 0 };
    const counted = trapCountingProxy(validEvent(), traps);
    expect(parseStatusEventBatch([counted, validEvent()], isProxy)).toEqual({
      ok: false,
      reason: 'hostile-input',
    });
    expect(traps.count).toBe(0);
  });

  it('parseStatusEventBatch accepts an empty batch and valid StatusEventRecord batches as frozen copies detached from input', () => {
    const empty = parseStatusEventBatch([], isProxy);
    expect(empty).toEqual({ ok: true, events: [] });
    expect(Object.isFrozen(empty)).toBe(true);
    expect(empty.ok && Object.isFrozen(empty.events)).toBe(true);

    const first = validEvent();
    const second = validEvent({
      kind: 'state-changed',
      revision: 2,
      recordedAtMs: 2_000,
      state: 'merged',
      round: null,
      tier: null,
      baseBranch: null,
    });
    const raw = [first, second];
    const result = parseStatusEventBatch(raw, isProxy);
    expect(result).toEqual({ ok: true, events: [first, second] });
    if (!result.ok) {
      throw new Error('expected an accepted batch');
    }
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.events)).toBe(true);
    expect(result.events).not.toBe(raw);
    result.events.forEach((event, index) => {
      expect(Object.isFrozen(event)).toBe(true);
      expect(event).not.toBe(raw[index]);
    });
    first['revision'] = 99;
    raw.push(validEvent());
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.revision).toBe(1);

    const full = parseStatusEventBatch(
      Array.from({ length: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK }, () => validEvent()),
      isProxy,
    );
    expect(full.ok && full.events.length).toBe(STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
  });
});

describe('LaneRunStatusIndexPort results', () => {
  const entry: StatusSnapshotEntry = {
    runId: RUN_ID,
    revision: 1,
    updatedAtMs: 1_000,
    state: 'running',
    round: 1,
    tier: 2,
    baseBranch: 'main' as StatusSnapshotEntry['baseBranch'],
    stopMode: null,
    prNumber: null,
  };
  const index: StatusSnapshotIndex = {
    version: 1,
    indexRevision: 1,
    updatedAtMs: 1_000,
    runs: { [RUN_ID]: entry },
    removedRevisions: {},
  };

  it('LaneRunStatusIndexPort result unions distinguish appended/read/found/replaced from absent, not-found, unreadable, and refused', async () => {
    const appends: LaneRunStatusAppendResult[] = [
      { outcome: 'appended', applied: 1, ignored: 0, indexRevision: 1, updatedAtMs: 1_000 },
      { outcome: 'refused', reason: 'malformed' },
      { outcome: 'refused', reason: 'read-only' },
      { outcome: 'refused', reason: 'store-unreadable' },
      { outcome: 'refused', reason: 'write-failed' },
      { outcome: 'refused', reason: 'lock-busy' },
    ];
    const reads: LaneRunStatusIndexReadResult[] = [
      { outcome: 'read', index },
      { outcome: 'absent' },
      { outcome: 'unreadable', reason: 'io-error' },
      { outcome: 'unreadable', reason: 'unknown-version' },
    ];
    const runs: LaneRunStatusRunReadResult[] = [
      { outcome: 'found', entry, indexRevision: 1, updatedAtMs: 1_000 },
      { outcome: 'not-found', indexRevision: 1, updatedAtMs: 1_000 },
      { outcome: 'absent' },
      { outcome: 'refused', reason: 'invalid-detector' },
      { outcome: 'refused', reason: 'invalid-run-id' },
      { outcome: 'unreadable', reason: 'io-error' },
      { outcome: 'unreadable', reason: 'hostile-input' },
    ];
    const replaces: LaneRunStatusReplaceResult[] = [
      { outcome: 'replaced', indexRevision: 1, updatedAtMs: 1_000, runCount: 1 },
      { outcome: 'refused', reason: 'too-large' },
      { outcome: 'refused', reason: 'read-only' },
      { outcome: 'refused', reason: 'store-unreadable' },
      { outcome: 'refused', reason: 'write-failed' },
      { outcome: 'refused', reason: 'lock-busy' },
    ];
    expect(new Set(appends.map((r) => r.outcome))).toEqual(new Set(['appended', 'refused']));
    expect(new Set(reads.map((r) => r.outcome))).toEqual(new Set(['read', 'absent', 'unreadable']));
    expect(new Set(runs.map((r) => r.outcome))).toEqual(
      new Set(['found', 'not-found', 'absent', 'refused', 'unreadable']),
    );
    expect(new Set(replaces.map((r) => r.outcome))).toEqual(new Set(['replaced', 'refused']));

    const port: LaneRunStatusIndexPort = {
      appendEvents: (events: readonly StatusEventRecord[]) =>
        Promise.resolve<LaneRunStatusAppendResult>(
          events.length === 0
            ? { outcome: 'refused', reason: 'write-failed' }
            : { outcome: 'appended', applied: events.length, ignored: 0, indexRevision: 1, updatedAtMs: 1_000 },
        ),
      readIndex: () => Promise.resolve<LaneRunStatusIndexReadResult>({ outcome: 'absent' }),
      readRun: (runId: string) =>
        Promise.resolve<LaneRunStatusRunReadResult>(
          runId === RUN_ID
            ? { outcome: 'found', entry, indexRevision: 1, updatedAtMs: 1_000 }
            : { outcome: 'not-found', indexRevision: 1, updatedAtMs: 1_000 },
        ),
      replaceIndex: (next: StatusSnapshotIndex) =>
        Promise.resolve<LaneRunStatusReplaceResult>({
          outcome: 'replaced',
          indexRevision: next.indexRevision,
          updatedAtMs: next.updatedAtMs,
          runCount: Object.keys(next.runs).length,
        }),
    };
    const parsed = parseStatusEventBatch([validEvent()], isProxy);
    if (!parsed.ok) {
      throw new Error('expected an accepted batch');
    }
    await expect(port.appendEvents(parsed.events)).resolves.toMatchObject({ outcome: 'appended', applied: 1 });
    await expect(port.appendEvents([])).resolves.toEqual({ outcome: 'refused', reason: 'write-failed' });
    await expect(port.readIndex()).resolves.toEqual({ outcome: 'absent' });
    await expect(port.readRun(RUN_ID)).resolves.toMatchObject({ outcome: 'found' });
    await expect(port.readRun('run-01BX5ZZKBKACTAV9WEVGEMMVRZ')).resolves.toMatchObject({ outcome: 'not-found' });
    await expect(port.replaceIndex(index, null)).resolves.toEqual({
      outcome: 'replaced',
      indexRevision: 1,
      updatedAtMs: 1_000,
      runCount: 1,
    });
  });
});

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { LifecycleOperationRecord } from '../../../domain/lifecycle-operation.js';
import { LifecycleStatusUseCase, type LifecycleStatusDependencies } from '../LifecycleStatusUseCase.use-case.js';

const ID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const ID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAB';
const ID_C = '01ARZ3NDEKTSV4RRFFQ69G5FAC';
const AT = '2026-11-01T10:00:00.000Z';
const LATER = '2026-11-01T11:00:00.000Z';
const SECRET = 'reason-that-stays-private';

function operation(over: Partial<LifecycleOperationRecord> = {}): LifecycleOperationRecord {
  return {
    version: 1,
    operationId: ID_A,
    kind: 'drain',
    scope: 'installation',
    reason: SECRET,
    startedAtIso: AT,
    steps: [],
    status: 'started',
    ...over,
  };
}

const marker = { version: 1, scope: 'train', operationId: ID_A, writtenAtIso: AT, reason: SECRET };
const haltRecord = { version: 1, halted: true, changedAtIso: AT };

type Source = keyof Omit<LifecycleStatusDependencies, 'isProxy'>;
type Answers = Partial<Record<Source, () => unknown>>;

function read(answers: Answers = {}) {
  const answer = (source: Source, fallback: unknown) => async () =>
    (answers[source] === undefined ? fallback : answers[source]()) as never;
  return new LifecycleStatusUseCase({
    drainMarker: { read: answer('drainMarker', { state: 'clear', record: null }) },
    operations: { list: answer('operations', { status: 'ok', operations: [] }) },
    killallHalt: { read: answer('killallHalt', { state: 'clear' }) },
    conductorHalt: { read: answer('conductorHalt', { state: 'clear', record: null }) },
    isProxy: types.isProxy,
  }).readStatus();
}

const listOf = (...operations: unknown[]): Answers => ({ operations: () => ({ status: 'ok', operations }) });

const busy: Answers = {
  drainMarker: () => ({ state: 'draining', record: marker }),
  killallHalt: () => ({ state: 'halted' }),
  conductorHalt: () => ({ state: 'halted', record: haltRecord }),
  ...listOf(operation({ operationId: ID_B, scope: 'train', status: 'completed' }), operation()),
};

describe('lifecycle status', () => {
  it('reports a clear installation with exit 0', async () => {
    await expect(read()).resolves.toEqual({
      outcome: 'completed',
      exitCode: 0,
      drain: { state: 'clear' },
      operations: [],
      killallHalt: 'clear',
      conductorHalt: 'clear',
      unreadable: [],
    });
  });

  it('reports a drain, both halts and the last operation of each scope with exit 0', async () => {
    const summary = { kind: 'drain', startedAtIso: AT, stepsWithoutResult: 0 };
    await expect(read(busy)).resolves.toEqual({
      outcome: 'completed',
      exitCode: 0,
      drain: { state: 'draining', scope: 'train', operationId: ID_A, writtenAtIso: AT },
      operations: [
        { ...summary, scope: 'installation', operationId: ID_A, status: 'started' },
        { ...summary, scope: 'train', operationId: ID_B, status: 'completed' },
      ],
      killallHalt: 'halted',
      conductorHalt: 'halted',
      unreadable: [],
    });
  });

  it('picks the later start when two operations share a scope, and the greater id at the same instant', async () => {
    const picked = async (...operations: LifecycleOperationRecord[]) =>
      (await read(listOf(...operations))).operations?.map((entry) => entry.operationId);
    const late = operation({ operationId: ID_A, startedAtIso: LATER });
    const early = operation({ operationId: ID_C });
    await expect(picked(early, late)).resolves.toEqual([ID_A]);
    await expect(picked(late, early)).resolves.toEqual([ID_A]);
    // The same instant written with another offset is a tie, not a later text.
    const offset = operation({ operationId: ID_A, startedAtIso: '2026-11-01T12:00:00.000+02:00' });
    const zulu = operation({ operationId: ID_B });
    await expect(picked(offset, zulu)).resolves.toEqual([ID_B]);
    await expect(picked(zulu, offset)).resolves.toEqual([ID_B]);
    // A difference below a millisecond still orders the two.
    const finer = operation({ operationId: ID_A, startedAtIso: '2026-11-01T10:00:00.000000002Z' });
    const coarser = operation({ operationId: ID_B, startedAtIso: '2026-11-01T10:00:00.000000001Z' });
    await expect(picked(coarser, finer)).resolves.toEqual([ID_A]);
    await expect(picked(finer, coarser)).resolves.toEqual([ID_A]);
  });

  it('counts the steps without a result', async () => {
    const done = { name: 'a', intentAtIso: AT, result: { outcome: 'ok' as const, recordedAtIso: AT } };
    const steps = [done, { name: 'b', intentAtIso: AT }, { name: 'c', intentAtIso: AT }];
    const result = await read(listOf(operation({ steps })));
    expect(result.operations?.[0]?.stepsWithoutResult).toBe(2);
  });

  it('never prints a reason text', async () => {
    const withReason = operation({
      steps: [{ name: 'a', intentAtIso: AT, result: { outcome: 'failed', recordedAtIso: AT, reason: SECRET } }],
    });
    const result = await read({ ...busy, ...listOf(withReason) });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain('reason');
  });

  it('reports the other three when one source cannot be read, for each source', async () => {
    const full = await read(busy);
    const sources = [
      ['drainMarker', 'drain', { state: 'unknown' }, { state: 'unknown' }],
      ['operations', 'operations', { status: 'unknown' }, null],
      ['killallHalt', 'killallHalt', { state: 'unreadable' }, 'unknown'],
      ['conductorHalt', 'conductorHalt', { state: 'unreadable' }, 'unknown'],
    ] as const;
    const trap = new Proxy({}, { get: () => undefined });
    for (const [source, field, unreadableAnswer, unknownValue] of sources) {
      const failures: (() => unknown)[] = [
        () => unreadableAnswer,
        () => {
          throw new Error('cannot read');
        },
        () => null,
        () => 'clear',
        () => ({}),
        () => ({ state: 'clear', status: 'ok' }),
        () => trap,
      ];
      for (const failure of failures) {
        await expect(read({ ...busy, [source]: failure })).resolves.toEqual({
          ...full,
          outcome: 'unknown',
          exitCode: 1,
          [field]: unknownValue,
          unreadable: [field],
        });
      }
    }
  });

  it('names every unknown field in the order of the result', async () => {
    const fail = () => {
      throw new Error('cannot read');
    };
    const result = await read({ conductorHalt: fail, killallHalt: fail, operations: fail, drainMarker: fail });
    expect(result.unreadable).toEqual(['drain', 'operations', 'killallHalt', 'conductorHalt']);
  });

  it('treats an answer whose record contradicts its state as unknown', async () => {
    const cases: [Source, unknown][] = [
      ['drainMarker', { state: 'clear', record: marker }],
      ['drainMarker', { state: 'draining', record: null }],
      ['drainMarker', { state: 'draining', record: { ...marker, extra: 1 } }],
      ['conductorHalt', { state: 'clear', record: haltRecord }],
      ['conductorHalt', { state: 'halted', record: null }],
      ['conductorHalt', { state: 'halted', record: { ...haltRecord, halted: false } }],
      ['killallHalt', { state: 'halted', record: null }],
    ];
    for (const [source, answer] of cases) {
      const result = await read({ [source]: () => answer });
      expect(result.unreadable).toHaveLength(1);
      expect(result.exitCode).toBe(1);
    }
  });

  it('one malformed operation makes the operations unknown', async () => {
    const good = operation();
    const reserved = JSON.parse(`{"__proto__": 1, ${JSON.stringify(good).slice(1)}`) as unknown;
    const lists: unknown[] = [
      [good, null],
      [good, { ...good, startedAtIso: 5 }],
      [good, { ...good, extra: 1 }],
      [good, reserved],
      [good, new Proxy(good, {})],
      { 0: good, length: 1 },
      new Proxy([good], {}),
      new Array(2),
      Array.from({ length: 1001 }, () => good),
    ];
    for (const operations of lists) {
      const result = await read({ operations: () => ({ status: 'ok', operations }) });
      expect(result.operations).toBeNull();
      expect(result.unreadable).toEqual(['operations']);
    }
  });

  it('accepts as many records as the store can hold, and a record with a full step list', async () => {
    const steps = Array.from({ length: 256 }, (_, index) => ({ name: `s${index}`, intentAtIso: AT }));
    const long = operation({ operationId: ID_B, scope: 'train', steps });
    const short = operation({ steps: steps.slice(0, 1) });
    const result = await read(listOf(...Array.from({ length: 999 }, () => short), long));
    expect(result.exitCode).toBe(0);
    expect(result.operations?.map((entry) => entry.stepsWithoutResult)).toEqual([1, 256]);
  });
});

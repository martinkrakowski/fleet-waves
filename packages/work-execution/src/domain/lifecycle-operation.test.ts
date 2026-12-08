import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  abandon,
  complete,
  isLifecycleOperationId,
  isLifecycleReason,
  isLifecycleScope,
  LIFECYCLE_OPERATION_RECORD_VERSION,
  MAX_LIFECYCLE_OPERATION_STEPS,
  readLifecycleOperationRecord,
  recordIntent,
  recordResult,
  type LifecycleOperationRecord,
  type LifecycleOperationStep,
} from './lifecycle-operation.js';

const isProxy = types.isProxy;
const OPERATION_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AT = '2026-11-01T10:00:00Z';
const LATER = '2026-11-01T10:05:00.250+01:00';
const SECRET = 'SECRET-VALUE-3f9a';

function validRecord(): Record<string, unknown> {
  return {
    version: 1,
    operationId: OPERATION_ID,
    kind: 'drain',
    scope: 'host:alpha',
    reason: 'planned maintenance',
    startedAtIso: AT,
    deadlineAtIso: LATER,
    steps: [
      { name: 'stop-intake', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: LATER } },
      { name: 'wait-idle', intentAtIso: LATER },
    ],
    status: 'started',
  };
}

function operation(overrides: Partial<LifecycleOperationRecord> = {}): LifecycleOperationRecord {
  return {
    version: LIFECYCLE_OPERATION_RECORD_VERSION,
    operationId: OPERATION_ID,
    kind: 'drain',
    scope: 'conductor',
    reason: 'planned maintenance',
    startedAtIso: AT,
    steps: [],
    status: 'started',
    ...overrides,
  };
}

function readOk(input: unknown): LifecycleOperationRecord {
  const read = readLifecycleOperationRecord(input, isProxy);
  if (!read.ok) {
    throw new Error(`expected an accepted record, got ${read.error}`);
  }
  return read.record;
}

function countingForwardingProxy<T extends object>(target: T): { proxy: T; counter: { trapCalls: number } } {
  const counter = { trapCalls: 0 };
  const handler: ProxyHandler<T> = {
    get(t, key, receiver) {
      counter.trapCalls += 1;
      return Reflect.get(t, key, receiver);
    },
    has(t, key) {
      counter.trapCalls += 1;
      return Reflect.has(t, key);
    },
    getPrototypeOf(t) {
      counter.trapCalls += 1;
      return Reflect.getPrototypeOf(t);
    },
    getOwnPropertyDescriptor(t, key) {
      counter.trapCalls += 1;
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
    ownKeys(t) {
      counter.trapCalls += 1;
      return Reflect.ownKeys(t);
    },
  };
  return { proxy: new Proxy(target, handler), counter };
}

function withOwnKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  Object.defineProperty(record, key, { value: 'x', enumerable: true, configurable: true, writable: true });
  return record;
}

function stepsOf(count: number): LifecycleOperationStep[] {
  return Array.from({ length: count }, (_, index) => ({ name: `step-${index}`, intentAtIso: AT }));
}

describe('lifecycle operation validators', () => {
  it('accepts exactly installation, conductor, train and host:/container: names of 1..128 safe characters', () => {
    for (const value of ['installation', 'conductor', 'train', 'host:alpha', 'container:db_1.x-y', `host:${'a'.repeat(128)}`]) {
      expect(isLifecycleScope(value)).toBe(true);
    }
    for (const value of [
      'Installation',
      'unknown',
      'host:',
      'container:',
      `host:${'a'.repeat(129)}`,
      'host:a b',
      'host:a\n',
      'host:a/b',
      'conductor\n',
      'cluster:alpha',
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isLifecycleScope(value)).toBe(false);
    }
  });

  it('accepts a ULID and refuses lowercase, excluded letters, a first digit above 7, wrong lengths and a trailing newline', () => {
    expect(isLifecycleOperationId(OPERATION_ID)).toBe(true);
    expect(isLifecycleOperationId('7ZZZZZZZZZZZZZZZZZZZZZZZZZ')).toBe(true);
    for (const value of [
      OPERATION_ID.toLowerCase(),
      '01ARZ3NDEKTSV4RRFFQ69G5FAI',
      '01ARZ3NDEKTSV4RRFFQ69G5FAL',
      '01ARZ3NDEKTSV4RRFFQ69G5FAO',
      '01ARZ3NDEKTSV4RRFFQ69G5FAU',
      '81ARZ3NDEKTSV4RRFFQ69G5FAV',
      OPERATION_ID.slice(1),
      `${OPERATION_ID}A`,
      `${OPERATION_ID}\n`,
      null,
      42,
    ]) {
      expect(isLifecycleOperationId(value)).toBe(false);
    }
  });

  it('accepts a trimmed 1..256 character reason and refuses padded, empty, over-long and control-character reasons', () => {
    expect(isLifecycleReason('reason')).toBe(true);
    expect(isLifecycleReason('a')).toBe(true);
    expect(isLifecycleReason('r'.repeat(256))).toBe(true);
    expect(isLifecycleReason('two words')).toBe(true);
    expect(isLifecycleReason(' reason ')).toBe(false);
    expect(isLifecycleReason(' reason')).toBe(false);
    expect(isLifecycleReason('reason ')).toBe(false);
    expect(isLifecycleReason('')).toBe(false);
    expect(isLifecycleReason(' ')).toBe(false);
    expect(isLifecycleReason('r'.repeat(257))).toBe(false);
    expect(isLifecycleReason('a\nb')).toBe(false);
    expect(isLifecycleReason('a\u0000b')).toBe(false);
    expect(isLifecycleReason('a\u007fb')).toBe(false);
    expect(isLifecycleReason(null)).toBe(false);
    expect(isLifecycleReason(7)).toBe(false);
  });
});

describe('readLifecycleOperationRecord', () => {
  it('reads a valid record into a frozen copy with the same fields and optional keys only when present', () => {
    const input = validRecord();
    const record = readOk(input);
    expect(record).toEqual(input);
    expect(record).not.toBe(input);
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.steps)).toBe(true);
    expect(Object.isFrozen(record.steps[0])).toBe(true);

    const withoutDeadline: Record<string, unknown> = { ...validRecord(), steps: [] };
    delete withoutDeadline.deadlineAtIso;
    const minimal = readOk(withoutDeadline);
    expect(Object.hasOwn(minimal, 'deadlineAtIso')).toBe(false);
    expect(minimal.steps).toEqual([]);
  });

  it('reads a step result with an optional reason and refuses one with a padded reason', () => {
    const input = validRecord();
    input.steps = [
      { name: 'stop-intake', intentAtIso: AT, result: { outcome: 'failed', recordedAtIso: LATER, reason: 'timed out' } },
    ];
    expect(readOk(input).steps[0]?.result).toEqual({ outcome: 'failed', recordedAtIso: LATER, reason: 'timed out' });

    const padded = validRecord();
    padded.steps = [
      { name: 'stop-intake', intentAtIso: AT, result: { outcome: 'failed', recordedAtIso: LATER, reason: ' timed out ' } },
    ];
    expect(readLifecycleOperationRecord(padded, isProxy)).toEqual({ ok: false, error: 'invalid-record' });
  });

  it('refuses a completed record that carries a step without a result, and accepts the same record once resolved', () => {
    const pending = validRecord();
    pending.status = 'completed';
    expect(readLifecycleOperationRecord(pending, isProxy)).toEqual({ ok: false, error: 'invalid-record' });

    const resolved = validRecord();
    resolved.status = 'completed';
    (resolved.steps as Array<Record<string, unknown>>)[1] = {
      name: 'wait-idle',
      intentAtIso: LATER,
      result: { outcome: 'skipped', recordedAtIso: LATER },
    };
    expect(readOk(resolved).status).toBe('completed');

    const abandoned = validRecord();
    abandoned.status = 'abandoned';
    expect(readOk(abandoned).status).toBe('abandoned');
  });

  it('stores a snapshot, so mutating the input afterwards does not change the read record', () => {
    const input = validRecord();
    const record = readOk(input);
    input.reason = 'changed';
    (input.steps as Array<Record<string, unknown>>)[1]!.name = 'changed';
    expect(record.reason).toBe('planned maintenance');
    expect(record.steps[1]?.name).toBe('wait-idle');
  });

  it('accepts exactly MAX_LIFECYCLE_OPERATION_STEPS steps', () => {
    const input = { ...validRecord(), steps: stepsOf(MAX_LIFECYCLE_OPERATION_STEPS) };
    expect(readOk(input).steps).toHaveLength(MAX_LIFECYCLE_OPERATION_STEPS);
  });

  it('refuses malformed records without echoing input', () => {
    const cases: Array<[string, (record: Record<string, unknown>) => void]> = [
      ['wrong version', (r) => (r.version = 2)],
      ['version as a string', (r) => (r.version = '1')],
      ['lowercase operation id', (r) => (r.operationId = OPERATION_ID.toLowerCase() + SECRET)],
      ['ULID with excluded letter', (r) => (r.operationId = '01ARZ3NDEKTSV4RRFFQ69G5FAU')],
      ['unknown kind', (r) => (r.kind = SECRET)],
      ['invalid scope', (r) => (r.scope = `host:${SECRET} x`)],
      ['non-zoned startedAtIso', (r) => (r.startedAtIso = '2026-11-01T10:00:00')],
      ['calendar-impossible startedAtIso', (r) => (r.startedAtIso = '2026-02-31T10:00:00Z')],
      ['calendar-impossible deadlineAtIso', (r) => (r.deadlineAtIso = '2026-02-31T10:00:00Z')],
      ['non-string deadlineAtIso', (r) => (r.deadlineAtIso = 5)],
      ['padded reason', (r) => (r.reason = ` ${SECRET} `)],
      ['blank reason', (r) => (r.reason = '   ')],
      ['empty reason', (r) => (r.reason = '')],
      ['control-character reason', (r) => (r.reason = `${SECRET}\nline`)],
      ['unknown status', (r) => (r.status = SECRET)],
      ['extra key', (r) => (r[SECRET] = 1)],
      ['extra constructor key', (r) => withOwnKey(r, 'constructor')],
      ['extra prototype key', (r) => withOwnKey(r, 'prototype')],
      ['missing steps', (r) => delete r.steps],
      ['missing status', (r) => delete r.status],
      ['missing operationId', (r) => delete r.operationId],
      ['step with unknown key', (r) => (r.steps = [{ name: 'a', intentAtIso: AT, [SECRET]: 1 }])],
      ['step name uppercase', (r) => (r.steps = [{ name: `A${SECRET}`, intentAtIso: AT }])],
      ['step without intent', (r) => (r.steps = [{ name: 'a' }])],
      ['step with calendar-impossible intent', (r) => (r.steps = [{ name: 'a', intentAtIso: '2026-02-31T10:00:00Z' }])],
      ['step result with unknown outcome', (r) => (r.steps = [{ name: 'a', intentAtIso: AT, result: { outcome: SECRET, recordedAtIso: AT } }])],
      ['step result without recordedAtIso', (r) => (r.steps = [{ name: 'a', intentAtIso: AT, result: { outcome: 'ok' } }])],
      ['step result with extra key', (r) => (r.steps = [{ name: 'a', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: AT, [SECRET]: 1 } }])],
      ['step result that is not a record', (r) => (r.steps = [{ name: 'a', intentAtIso: AT, result: 'ok' }])],
      [
        'duplicate step name',
        (r) =>
          (r.steps = [
            { name: 'same', intentAtIso: AT },
            { name: 'same', intentAtIso: LATER },
          ]),
      ],
    ];
    for (const [title, mutate] of cases) {
      const record = validRecord();
      mutate(record);
      const read = readLifecycleOperationRecord(record, isProxy);
      expect(read, title).toEqual({ ok: false, error: 'invalid-record' });
      expect(JSON.stringify(read), title).not.toContain(SECRET);
    }
  });

  it('refuses a padded reason such as " reason " in a record', () => {
    const record = { ...validRecord(), reason: ' reason ' };
    expect(readLifecycleOperationRecord(record, isProxy)).toEqual({ ok: false, error: 'invalid-record' });
    expect(readOk({ ...validRecord(), reason: 'reason' }).reason).toBe('reason');
  });

  it('refuses null, undefined, a number, a string and a boolean without throwing', () => {
    for (const value of [null, undefined, 42, 'str', true, 1n, () => 1, Symbol('s')]) {
      const read = readLifecycleOperationRecord(value, isProxy);
      expect(read.ok).toBe(false);
    }
    expect(readLifecycleOperationRecord(null, isProxy)).toEqual({ ok: false, error: 'invalid-record' });
    expect(readLifecycleOperationRecord(undefined, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
    expect(readLifecycleOperationRecord([], isProxy)).toEqual({ ok: false, error: 'invalid-record' });
  });

  it('refuses an array of records, a non-plain object and a class instance as the record', () => {
    expect(readLifecycleOperationRecord([validRecord()], isProxy).ok).toBe(false);
    expect(readLifecycleOperationRecord(new Map(), isProxy).ok).toBe(false);
    class Record1 {
      version = 1;
    }
    expect(readLifecycleOperationRecord(Object.assign(new Record1(), validRecord()), isProxy)).toEqual({
      ok: false,
      error: 'untrusted-input',
    });
  });

  it('refuses non-array and sparse steps', () => {
    for (const steps of ['abc', {}, null, 42, true, { 0: { name: 'a', intentAtIso: AT }, length: 1 }, new Array(2)]) {
      const read = readLifecycleOperationRecord({ ...validRecord(), steps }, isProxy);
      expect(read.ok, String(steps)).toBe(false);
    }
    const sparse: unknown[] = new Array<unknown>(3);
    sparse[0] = { name: 'a', intentAtIso: AT };
    sparse[2] = { name: 'b', intentAtIso: AT };
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: sparse }, isProxy)).toEqual({
      ok: false,
      error: 'untrusted-input',
    });
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: [{ name: 'a', intentAtIso: AT }] }, isProxy).ok).toBe(true);
  });

  it('refuses an array-like steps object with an enormous length without iterating it', () => {
    let reads = 0;
    const plain: Record<string, unknown> = {};
    Object.defineProperty(plain, 'length', { value: 2 ** 32, enumerable: true });
    Object.defineProperty(plain, '0', {
      get() {
        reads += 1;
        return { name: 'a', intentAtIso: AT };
      },
      enumerable: true,
    });
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: plain }, isProxy).ok).toBe(false);
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: { length: 2 ** 32 } }, isProxy)).toEqual({
      ok: false,
      error: 'invalid-record',
    });
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: new Array(2 ** 32 - 2) }, isProxy).ok).toBe(false);
    expect(reads).toBe(0);
  });

  it('refuses steps beyond MAX_LIFECYCLE_OPERATION_STEPS', () => {
    const input = { ...validRecord(), steps: stepsOf(MAX_LIFECYCLE_OPERATION_STEPS + 1) };
    expect(readLifecycleOperationRecord(input, isProxy).ok).toBe(false);
  });

  it('never invokes a throwing getter on operationId, scope, steps, a step field or a result field', () => {
    let getterCalls = 0;
    const thrower = {
      get() {
        getterCalls += 1;
        throw new Error(SECRET);
      },
      enumerable: true,
      configurable: true,
    };
    const hostile: Array<[string, () => Record<string, unknown>]> = [
      ['operationId', () => Object.defineProperty(validRecord(), 'operationId', thrower)],
      ['scope', () => Object.defineProperty(validRecord(), 'scope', thrower)],
      ['steps', () => Object.defineProperty(validRecord(), 'steps', thrower)],
      [
        'a step field',
        () => ({ ...validRecord(), steps: [Object.defineProperty({ name: 'a', intentAtIso: AT }, 'name', thrower)] }),
      ],
      [
        'a result field',
        () => ({
          ...validRecord(),
          steps: [
            {
              name: 'a',
              intentAtIso: AT,
              result: Object.defineProperty({ outcome: 'ok', recordedAtIso: AT }, 'outcome', thrower),
            },
          ],
        }),
      ],
    ];
    for (const [title, build] of hostile) {
      const read = readLifecycleOperationRecord(build(), isProxy);
      expect(read, title).toEqual({ ok: false, error: 'untrusted-input' });
      expect(JSON.stringify(read), title).not.toContain(SECRET);
    }
    expect(getterCalls).toBe(0);
  });

  it('refuses a Proxy whose traps throw and a throwing detector without throwing', () => {
    const throwing = new Proxy(validRecord(), {
      get() {
        throw new Error(SECRET);
      },
      ownKeys() {
        throw new Error(SECRET);
      },
      getPrototypeOf() {
        throw new Error(SECRET);
      },
      getOwnPropertyDescriptor() {
        throw new Error(SECRET);
      },
    });
    expect(readLifecycleOperationRecord(throwing, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
    expect(
      readLifecycleOperationRecord(validRecord(), () => {
        throw new Error(SECRET);
      }),
    ).toEqual({ ok: false, error: 'untrusted-input' });
    expect(readLifecycleOperationRecord(validRecord(), 'not a function' as never)).toEqual({
      ok: false,
      error: 'untrusted-input',
    });
  });

  it('refuses a transparent forwarding Proxy record without running any trap', () => {
    const target = validRecord();
    const root = countingForwardingProxy(target);
    expect(readLifecycleOperationRecord(root.proxy, isProxy)).toEqual({ ok: false, error: 'untrusted-input' });
    expect(root.counter.trapCalls).toBe(0);

    const steps = countingForwardingProxy([{ name: 'a', intentAtIso: AT }]);
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: steps.proxy }, isProxy)).toEqual({
      ok: false,
      error: 'untrusted-input',
    });
    expect(steps.counter.trapCalls).toBe(0);

    const step = countingForwardingProxy({ name: 'a', intentAtIso: AT });
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: [step.proxy] }, isProxy)).toEqual({
      ok: false,
      error: 'untrusted-input',
    });
    expect(step.counter.trapCalls).toBe(0);

    const result = countingForwardingProxy({ outcome: 'ok', recordedAtIso: AT });
    expect(
      readLifecycleOperationRecord({ ...validRecord(), steps: [{ name: 'a', intentAtIso: AT, result: result.proxy }] }, isProxy),
    ).toEqual({ ok: false, error: 'untrusted-input' });
    expect(result.counter.trapCalls).toBe(0);

    expect(readOk(validRecord()).operationId).toBe(OPERATION_ID);
  });

  it('refuses a valid lifecycle operation that carries an own __proto__ key', () => {
    const control = validRecord();
    expect(readLifecycleOperationRecord(control, isProxy).ok).toBe(true);

    const hostile = withOwnKey(validRecord(), '__proto__');
    expect(Object.keys(hostile)).toContain('__proto__');
    expect(readLifecycleOperationRecord(hostile, isProxy)).toEqual({ ok: false, error: 'invalid-record' });

    const parsed = JSON.parse(`{"__proto__":"x",${JSON.stringify(validRecord()).slice(1)}`) as unknown;
    expect(readLifecycleOperationRecord(parsed, isProxy)).toEqual({ ok: false, error: 'invalid-record' });

    const nestedStep = { name: 'a', intentAtIso: AT };
    withOwnKey(nestedStep, '__proto__');
    expect(readLifecycleOperationRecord({ ...validRecord(), steps: [nestedStep] }, isProxy)).toEqual({
      ok: false,
      error: 'invalid-record',
    });
  });
});

describe('recordIntent', () => {
  it('appends a pending step without mutating the original operation', () => {
    const original = operation();
    const result = recordIntent(original, 'stop-intake', AT);
    expect(result).toEqual({
      ok: true,
      operation: { ...original, steps: [{ name: 'stop-intake', intentAtIso: AT }] },
      changed: true,
    });
    expect(original.steps).toEqual([]);
  });

  it('refuses when the operation is not started', () => {
    for (const status of ['completed', 'abandoned'] as const) {
      expect(recordIntent(operation({ status }), 'stop-intake', AT)).toEqual({ ok: false, reason: 'operation-not-active' });
    }
  });

  it('refuses an invalid step name or intent timestamp', () => {
    for (const name of ['', 'Stop', '1step', 'a b', 'a'.repeat(129), 'a\n', null, 5, undefined]) {
      expect(recordIntent(operation(), name, AT), String(name)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    for (const at of ['2026-02-31T10:00:00Z', '2026-11-01T10:00:00', '', null, 5]) {
      expect(recordIntent(operation(), 'stop-intake', at), String(at)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expect(recordIntent(operation(), 'a'.repeat(128), AT).ok).toBe(true);
  });

  it('replaying a completed step is a no-op', () => {
    const done = operation({
      steps: [{ name: 'stop-intake', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: LATER } }],
    });
    const replay = recordIntent(done, 'stop-intake', LATER);
    expect(replay).toEqual({ ok: true, operation: done, changed: false });
    expect(replay.ok && replay.operation).toBe(done);
  });

  it('refuses an already-pending step', () => {
    const pending = operation({ steps: [{ name: 'stop-intake', intentAtIso: AT }] });
    expect(recordIntent(pending, 'stop-intake', LATER)).toEqual({ ok: false, reason: 'step-already-pending' });
  });

  it('refuses a new step at MAX_LIFECYCLE_OPERATION_STEPS steps and accepts the last one before it', () => {
    const full = operation({ steps: stepsOf(MAX_LIFECYCLE_OPERATION_STEPS) });
    expect(recordIntent(full, 'one-more', AT)).toEqual({ ok: false, reason: 'step-budget-exceeded' });
    const almost = operation({ steps: stepsOf(MAX_LIFECYCLE_OPERATION_STEPS - 1) });
    const last = recordIntent(almost, 'one-more', AT);
    expect(last.ok && last.operation.steps).toHaveLength(MAX_LIFECYCLE_OPERATION_STEPS);
  });
});

describe('recordResult', () => {
  const pending = operation({ steps: [{ name: 'stop-intake', intentAtIso: AT }] });
  const goodResult = { outcome: 'ok', recordedAtIso: LATER };

  it('sets the result on the named pending step only and leaves the original operation unchanged', () => {
    const two = operation({
      steps: [
        { name: 'stop-intake', intentAtIso: AT },
        { name: 'wait-idle', intentAtIso: AT },
      ],
    });
    const result = recordResult(two, 'wait-idle', { ...goodResult, reason: 'idle' }, isProxy);
    expect(result).toEqual({
      ok: true,
      operation: {
        ...two,
        steps: [
          { name: 'stop-intake', intentAtIso: AT },
          { name: 'wait-idle', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: LATER, reason: 'idle' } },
        ],
      },
      changed: true,
    });
    expect(two.steps[1]?.result).toBeUndefined();
  });

  it('refuses when the operation is not started', () => {
    for (const status of ['completed', 'abandoned'] as const) {
      expect(recordResult({ ...pending, status }, 'stop-intake', goodResult, isProxy)).toEqual({
        ok: false,
        reason: 'operation-not-active',
      });
    }
  });

  it('refuses a missing step', () => {
    expect(recordResult(pending, 'missing-step', goodResult, isProxy)).toEqual({ ok: false, reason: 'step-not-found' });
  });

  it('refuses an invalid step name and an invalid result', () => {
    expect(recordResult(pending, 'Stop', goodResult, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(recordResult(pending, 5, goodResult, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    const badResults: unknown[] = [
      null,
      undefined,
      42,
      'ok',
      [],
      {},
      { outcome: 'ok' },
      { outcome: 'maybe', recordedAtIso: LATER },
      { outcome: 'ok', recordedAtIso: '2026-02-31T10:00:00Z' },
      { outcome: 'ok', recordedAtIso: LATER, reason: ' padded ' },
      { outcome: 'ok', recordedAtIso: LATER, extra: 1 },
    ];
    for (const bad of badResults) {
      expect(recordResult(pending, 'stop-intake', bad, isProxy), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('replaying a completed step result is a no-op', () => {
    const done = operation({
      steps: [{ name: 'stop-intake', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: LATER } }],
    });
    const replay = recordResult(done, 'stop-intake', { outcome: 'failed', recordedAtIso: AT }, isProxy);
    expect(replay).toEqual({ ok: true, operation: done, changed: false });
    expect(replay.ok && replay.operation).toBe(done);
  });

  it('returns invalid-input for a result with a throwing getter without invoking it', () => {
    let getterCalls = 0;
    const result: Record<string, unknown> = { recordedAtIso: LATER };
    Object.defineProperty(result, 'outcome', {
      get() {
        getterCalls += 1;
        throw new Error(SECRET);
      },
      enumerable: true,
    });
    expect(recordResult(pending, 'stop-intake', result, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalls).toBe(0);
  });

  it('returns invalid-input for a result with an own prototype-polluting key', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const control = { ...goodResult };
      expect(recordResult(pending, 'stop-intake', control, isProxy).ok, `${key} control`).toBe(true);

      const result: Record<string, unknown> = { ...goodResult };
      Object.defineProperty(result, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      expect(Object.keys(result)).toContain(key);
      expect(recordResult(pending, 'stop-intake', result, isProxy), key).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('recordResult returns the typed refusal for a Proxy result whose get trap throws and never reads the original', () => {
    let getCalls = 0;
    const proxy = new Proxy(
      { outcome: 'ok', recordedAtIso: LATER },
      {
        get() {
          getCalls += 1;
          throw new Error(SECRET);
        },
      },
    );
    expect(Object.getOwnPropertyDescriptor(proxy, 'outcome')?.value).toBe('ok');
    expect(() => recordResult(pending, 'stop-intake', proxy, isProxy)).not.toThrow();
    expect(recordResult(pending, 'stop-intake', proxy, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getCalls).toBe(0);
  });

  it('refuses a transparent forwarding Proxy result without running any trap', () => {
    const { proxy, counter } = countingForwardingProxy({ outcome: 'ok', recordedAtIso: LATER });
    expect(recordResult(pending, 'stop-intake', proxy, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(counter.trapCalls).toBe(0);
  });

  it('returns invalid-input when the detector throws', () => {
    expect(
      recordResult(pending, 'stop-intake', goodResult, () => {
        throw new Error(SECRET);
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('recordResult stores a snapshot, so mutating the argument afterwards does not change the stored result', () => {
    const result: Record<string, unknown> = { outcome: 'ok', recordedAtIso: LATER, reason: 'first' };
    const recorded = recordResult(pending, 'stop-intake', result, isProxy);
    result.outcome = 'failed';
    result.reason = 'second';
    result.recordedAtIso = AT;
    delete result.reason;
    expect(recorded.ok && recorded.operation.steps[0]?.result).toEqual({ outcome: 'ok', recordedAtIso: LATER, reason: 'first' });
    expect(recorded.ok && recorded.operation.steps[0]?.result).not.toBe(result);
  });
});

describe('complete and abandon', () => {
  it('complete moves a started operation with only resolved steps to completed and keeps the steps', () => {
    const started = operation({
      steps: [{ name: 'a', intentAtIso: AT, result: { outcome: 'ok', recordedAtIso: LATER } }],
    });
    expect(complete(started)).toEqual({ ok: true, operation: { ...started, status: 'completed' }, changed: true });
    expect(started.status).toBe('started');
  });

  it('complete refuses a started operation while a step has no result (step-pending)', () => {
    const pending = operation({ steps: [{ name: 'a', intentAtIso: AT }] });
    expect(complete(pending)).toEqual({ ok: false, reason: 'step-pending' });
    expect(pending.status).toBe('started');
    const mixed = operation({
      steps: [
        { name: 'a', intentAtIso: AT, result: { outcome: 'failed', recordedAtIso: LATER } },
        { name: 'b', intentAtIso: AT },
      ],
    });
    expect(complete(mixed)).toEqual({ ok: false, reason: 'step-pending' });
  });

  it('complete on a completed operation is a no-op and on an abandoned one is refused', () => {
    const done = operation({ status: 'completed' });
    const again = complete(done);
    expect(again).toEqual({ ok: true, operation: done, changed: false });
    expect(again.ok && again.operation).toBe(done);
    expect(complete(operation({ status: 'abandoned' }))).toEqual({ ok: false, reason: 'operation-already-abandoned' });
  });

  it('abandon moves a started operation to abandoned and keeps the steps', () => {
    const started = operation({ steps: [{ name: 'a', intentAtIso: AT }] });
    expect(abandon(started)).toEqual({ ok: true, operation: { ...started, status: 'abandoned' }, changed: true });
    expect(started.status).toBe('started');
  });

  it('abandon on an abandoned operation is a no-op and on a completed one is refused', () => {
    const gone = operation({ status: 'abandoned' });
    const again = abandon(gone);
    expect(again).toEqual({ ok: true, operation: gone, changed: false });
    expect(again.ok && again.operation).toBe(gone);
    expect(abandon(operation({ status: 'completed' }))).toEqual({ ok: false, reason: 'operation-already-completed' });
  });
});

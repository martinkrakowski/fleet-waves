import { describe, expect, it } from 'vitest';

import {
  FAN_OUT_PLAN_RECORD_VERSION,
  FAN_OUT_PLAN_SCHEMA_VERSION,
  createFanOutPlanRecord,
  pendingLandsAfterWorkOrderIds,
  readFanOutPlanRecord,
} from '../fan-out-plan.js';

const PLAN_INPUT = {
  planId: 'plan-001',
  chainName: 'example-chain',
  parts: [
    { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
    { partId: 'part-b', workOrderId: 'wo-b', landsAfter: ['part-a'] },
  ],
  createdAtIso: '2026-12-17T10:00:00+02:00',
};

const storedPlan = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: FAN_OUT_PLAN_RECORD_VERSION,
  ...PLAN_INPUT,
  ...overrides,
});

describe('FanOutPlanRecord', () => {
  it('creates and reads a valid FanOutPlanRecord v1 and stamps absent schemaVersion as 1', () => {
    const created = createFanOutPlanRecord(PLAN_INPUT);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.record.version).toBe(1);
    expect(created.record.schemaVersion).toBe(1);
    expect(FAN_OUT_PLAN_RECORD_VERSION).toBe(1);
    expect(FAN_OUT_PLAN_SCHEMA_VERSION).toBe(1);
    expect(created.record.planId).toBe('plan-001');
    expect(created.record.chainName).toBe('example-chain');
    expect(created.record.createdAtIso).toBe('2026-12-17T08:00:00.000Z');
    expect(created.record.parts).toEqual(PLAN_INPUT.parts);
    expect(Object.isFrozen(created.record)).toBe(true);
    expect(Object.isFrozen(created.record.parts)).toBe(true);
    expect(Object.isFrozen(created.record.parts[0])).toBe(true);
    expect(Object.isFrozen(created.record.parts[0].landsAfter)).toBe(true);
    expect(pendingLandsAfterWorkOrderIds(created.record, 'wo-b')).toEqual(['wo-a']);
    expect(pendingLandsAfterWorkOrderIds(created.record, 'wo-a')).toEqual([]);
    expect(pendingLandsAfterWorkOrderIds(created.record, 'wo-missing')).toEqual([]);

    const read = readFanOutPlanRecord(storedPlan());
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.record.schemaVersion).toBe(1);
    expect(read.record.version).toBe(1);
    expect(read.record.parts).toEqual(PLAN_INPUT.parts);
    expect(Object.isFrozen(read.record)).toBe(true);
    expect(Object.isFrozen(read.record.parts)).toBe(true);
    expect(Object.isFrozen(read.record.parts[0].landsAfter)).toBe(true);

    const explicit = readFanOutPlanRecord(storedPlan({ schemaVersion: 1 }));
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.record.schemaVersion).toBe(1);
  });

  it('refuses FanOutPlanRecord with unknown schemaVersion, extra keys, bad chainName, or more than 3 parts', () => {
    for (const schemaVersion of [0, -1, 2, 99, '1', null, undefined]) {
      expect(readFanOutPlanRecord(storedPlan({ schemaVersion }))).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
    }
    expect(
      readFanOutPlanRecord(
        storedPlan({ schemaVersion: 99, unknownFutureField: 'x' }),
      ),
    ).toEqual({ ok: false, reason: 'unknown-schema-version' });

    let schemaGetterCalls = 0;
    const accessor = storedPlan();
    Object.defineProperty(accessor, 'schemaVersion', {
      enumerable: true,
      get: () => {
        schemaGetterCalls += 1;
        return 1;
      },
    });
    expect(readFanOutPlanRecord(accessor)).toEqual({ ok: false, reason: 'malformed' });
    expect(schemaGetterCalls).toBe(0);

    const hidden = storedPlan();
    Object.defineProperty(hidden, 'schemaVersion', { enumerable: false, value: 1 });
    expect(readFanOutPlanRecord(hidden)).toEqual({ ok: false, reason: 'malformed' });

    expect(readFanOutPlanRecord(storedPlan({ extra: 'x' }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = storedPlan();
      Object.defineProperty(polluted, key, {
        enumerable: true,
        value: { polluted: true },
      });
      expect(readFanOutPlanRecord(polluted)).toEqual({ ok: false, reason: 'malformed' });
    }

    expect(readFanOutPlanRecord(storedPlan({ chainName: 'not a chain' }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const createdBadChain = createFanOutPlanRecord({ ...PLAN_INPUT, chainName: 'not a chain' });
    expect(createdBadChain).toEqual({ ok: false, reason: 'invalid-chain-name' });

    const fourParts = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        { partId: 'part-b', workOrderId: 'wo-b', landsAfter: [] },
        { partId: 'part-c', workOrderId: 'wo-c', landsAfter: [] },
        { partId: 'part-d', workOrderId: 'wo-d', landsAfter: [] },
      ],
    };
    expect(readFanOutPlanRecord(storedPlan({ parts: fourParts.parts }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(createFanOutPlanRecord(fourParts)).toEqual({ ok: false, reason: 'invalid-parts' });
    expect(
      readFanOutPlanRecord(storedPlan({ parts: [PLAN_INPUT.parts[0]] })),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses FanOutPlanRecord with duplicate ids, missing landsAfter target, self-edge, or cycle', () => {
    const duplicatePart = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        { partId: 'part-a', workOrderId: 'wo-b', landsAfter: [] },
      ],
    };
    expect(createFanOutPlanRecord(duplicatePart)).toEqual({
      ok: false,
      reason: 'duplicate-part-id',
    });
    expect(readFanOutPlanRecord(storedPlan({ parts: duplicatePart.parts }))).toEqual({
      ok: false,
      reason: 'malformed',
    });

    const duplicateWorkOrder = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-same', landsAfter: [] },
        { partId: 'part-b', workOrderId: 'wo-same', landsAfter: [] },
      ],
    };
    expect(createFanOutPlanRecord(duplicateWorkOrder)).toEqual({
      ok: false,
      reason: 'duplicate-work-order-id',
    });

    const missingTarget = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        { partId: 'part-b', workOrderId: 'wo-b', landsAfter: ['part-missing'] },
      ],
    };
    expect(createFanOutPlanRecord(missingTarget)).toEqual({
      ok: false,
      reason: 'unknown-lands-after',
    });
    expect(readFanOutPlanRecord(storedPlan({ parts: missingTarget.parts }))).toEqual({
      ok: false,
      reason: 'malformed',
    });

    const selfEdge = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: ['part-a'] },
        { partId: 'part-b', workOrderId: 'wo-b', landsAfter: [] },
      ],
    };
    expect(createFanOutPlanRecord(selfEdge)).toEqual({ ok: false, reason: 'cycle' });
    expect(readFanOutPlanRecord(storedPlan({ parts: selfEdge.parts }))).toEqual({
      ok: false,
      reason: 'malformed',
    });

    const cycle = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: ['part-b'] },
        { partId: 'part-b', workOrderId: 'wo-b', landsAfter: ['part-a'] },
      ],
    };
    expect(createFanOutPlanRecord(cycle)).toEqual({ ok: false, reason: 'cycle' });
    expect(readFanOutPlanRecord(storedPlan({ parts: cycle.parts }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('bounds malformed dependency lists before traversing them', () => {
    let iterations = 0;
    const oversizedLandsAfter = new Proxy(['part-a', 'part-a', 'part-a'], {
      get(target, property, receiver) {
        if (property === Symbol.iterator) {
          iterations += 1;
          return function* () {
            yield 'part-a';
            yield 'part-a';
            yield 'part-a';
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const malformedPlan = {
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        { partId: 'part-b', workOrderId: 'wo-b', landsAfter: oversizedLandsAfter },
      ],
    };

    expect(pendingLandsAfterWorkOrderIds(malformedPlan as never, 'wo-b')).toEqual([]);
    expect(iterations).toBe(0);
  });

  it('refuses adversarial inputs on FanOutPlanRecord without running getters or Proxy traps', () => {
    for (const input of [null, undefined, 42, 'plan', true, []]) {
      expect(createFanOutPlanRecord(input)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(readFanOutPlanRecord(input)).toEqual({ ok: false, reason: 'malformed' });
    }

    let rootGetterCalls = 0;
    const rootGetter = { ...PLAN_INPUT } as Record<string, unknown>;
    Object.defineProperty(rootGetter, 'planId', {
      enumerable: true,
      get: () => {
        rootGetterCalls += 1;
        return 'plan-001';
      },
    });
    expect(createFanOutPlanRecord(rootGetter)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(readFanOutPlanRecord(rootGetter)).toEqual({ ok: false, reason: 'malformed' });
    expect(rootGetterCalls).toBe(0);

    let partGetterCalls = 0;
    const partGetter = {
      ...PLAN_INPUT,
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        {
          partId: 'part-b',
          workOrderId: 'wo-b',
          landsAfter: Object.defineProperty([], '0', {
            enumerable: true,
            get: () => {
              partGetterCalls += 1;
              return 'part-a';
            },
          }),
        },
      ],
    };
    expect(createFanOutPlanRecord(partGetter)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(partGetterCalls).toBe(0);

    let trapCalls = 0;
    const trap = (): never => {
      trapCalls += 1;
      throw new Error('trap ran');
    };
    const proxy = new Proxy({}, {
      get: trap,
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
    });
    expect(createFanOutPlanRecord(proxy, () => true)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(readFanOutPlanRecord(proxy, undefined, () => true)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(trapCalls).toBe(0);

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(createFanOutPlanRecord(revoked.proxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(readFanOutPlanRecord(revoked.proxy)).toEqual({
      ok: false,
      reason: 'malformed',
    });

    const sparseParts = new Array(2);
    sparseParts[1] = PLAN_INPUT.parts[1];
    expect(createFanOutPlanRecord({ ...PLAN_INPUT, parts: sparseParts })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const symbolPart = { ...PLAN_INPUT.parts[1] } as Record<string, unknown>;
    Object.defineProperty(symbolPart, Symbol('extra'), { enumerable: true, value: 'x' });
    expect(
      createFanOutPlanRecord({
        ...PLAN_INPUT,
        parts: [PLAN_INPUT.parts[0], symbolPart],
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const hiddenPart = { ...PLAN_INPUT.parts[1] } as Record<string, unknown>;
    Object.defineProperty(hiddenPart, 'hidden', { enumerable: false, value: 'x' });
    expect(
      readFanOutPlanRecord(
        storedPlan({ parts: [PLAN_INPUT.parts[0], hiddenPart] }),
      ),
    ).toEqual({ ok: false, reason: 'malformed' });

    expect(
      createFanOutPlanRecord({ ...PLAN_INPUT, parts: { 0: 'x', length: Number.MAX_SAFE_INTEGER } }),
    ).toEqual({ ok: false, reason: 'invalid-parts' });
    expect(
      createFanOutPlanRecord({ ...PLAN_INPUT, parts: new Array(1_000_000) }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const secret = `gh${'p_'}${'A'.repeat(30)}`;
    expect(createFanOutPlanRecord({ ...PLAN_INPUT, planId: secret })).toEqual({
      ok: false,
      reason: 'invalid-plan-id',
    });
    expect(
      createFanOutPlanRecord({
        ...PLAN_INPUT,
        parts: [
          { partId: secret, workOrderId: 'wo-a', landsAfter: [] },
          { partId: 'part-b', workOrderId: 'wo-b', landsAfter: [] },
        ],
      }),
    ).toEqual({ ok: false, reason: 'invalid-parts' });
    expect(
      createFanOutPlanRecord({
        ...PLAN_INPUT,
        parts: [
          { partId: 'part-a', workOrderId: secret, landsAfter: [] },
          { partId: 'part-b', workOrderId: 'wo-b', landsAfter: [] },
        ],
      }),
    ).toEqual({ ok: false, reason: 'invalid-parts' });

    expect(
      createFanOutPlanRecord({
        ...PLAN_INPUT,
        parts: [
          { partId: 'part-a', workOrderId: 'a'.repeat(257), landsAfter: [] },
          { partId: 'part-b', workOrderId: 'wo-b', landsAfter: [] },
        ],
      }),
    ).toEqual({ ok: false, reason: 'invalid-parts' });
    expect(createFanOutPlanRecord({ ...PLAN_INPUT, planId: 'p'.repeat(513) })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const tooManyKeys = { ...PLAN_INPUT } as Record<string, unknown>;
    for (let index = 0; index < 17; index += 1) {
      tooManyKeys[`extra-${index}`] = 'x';
    }
    expect(createFanOutPlanRecord(tooManyKeys)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const invalidPartShape = {
      ...PLAN_INPUT,
      parts: [
        { ...PLAN_INPUT.parts[0], extra: 'x' },
        PLAN_INPUT.parts[1],
      ],
    };
    expect(createFanOutPlanRecord(invalidPartShape)).toEqual({
      ok: false,
      reason: 'invalid-parts',
    });
    const duplicateDependency = {
      ...PLAN_INPUT,
      parts: [
        PLAN_INPUT.parts[0],
        { ...PLAN_INPUT.parts[1], landsAfter: ['part-a', 'part-a'] },
      ],
    };
    expect(createFanOutPlanRecord(duplicateDependency)).toEqual({
      ok: false,
      reason: 'invalid-parts',
    });

    expect(pendingLandsAfterWorkOrderIds(null as never, 'wo-a')).toEqual([]);
    expect(pendingLandsAfterWorkOrderIds({} as never, 'wo-a')).toEqual([]);
    const hostilePlan = {
      parts: [
        {
          workOrderId: 'wo-a',
          landsAfter: Object.defineProperty([], '0', {
            enumerable: true,
            get: () => {
              throw new Error('getter ran');
            },
          }),
        },
      ],
    };
    expect(pendingLandsAfterWorkOrderIds(hostilePlan as never, 'wo-a')).toEqual([]);
  });

  it('reads pendingLandsAfterWorkOrderIds as own data only: no inherited property and no getter is honoured', () => {
    const plan = {
      parts: [
        { partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] },
        { partId: 'part-b', workOrderId: 'wo-b' },
      ],
    };
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.landsAfter = ['part-a'];
    try {
      expect(pendingLandsAfterWorkOrderIds(plan as never, 'wo-b')).toEqual([]);
    } finally {
      delete proto.landsAfter;
    }

    let getterRuns = 0;
    const getterPart: Record<string, unknown> = { partId: 'part-b', workOrderId: 'wo-b' };
    Object.defineProperty(getterPart, 'landsAfter', {
      enumerable: true,
      get: () => {
        getterRuns += 1;
        return ['part-a'];
      },
    });
    const getterPlan = { parts: [{ partId: 'part-a', workOrderId: 'wo-a', landsAfter: [] }, getterPart] };
    expect(pendingLandsAfterWorkOrderIds(getterPlan as never, 'wo-b')).toEqual([]);
    const throwingParts = {
      get parts(): unknown {
        getterRuns += 1;
        throw new Error('getter ran');
      },
    };
    expect(pendingLandsAfterWorkOrderIds(throwingParts as never, 'wo-b')).toEqual([]);
    expect(getterRuns).toBe(0);
  });

  it('reads pendingLandsAfterWorkOrderIds as [] unless the input is a whole valid plan', () => {
    const created = createFanOutPlanRecord(PLAN_INPUT);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // A parts-only object is not a plan, even when its parts are well formed.
    expect(pendingLandsAfterWorkOrderIds({ parts: created.record.parts } as never, 'wo-b')).toEqual([]);
    expect(pendingLandsAfterWorkOrderIds(created.record, 'wo-b')).toEqual(['wo-a']);
  });
});

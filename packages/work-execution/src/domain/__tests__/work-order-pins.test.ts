import { describe, expect, it } from 'vitest';
import {
  evaluateWorkOrderPins,
  isWorkOrderPinExpired,
  parsePinWorkOrderInput,
  parseWorkOrderPinRecord,
  WORK_ORDER_PIN_KINDS,
  type WorkOrderPinEvaluationInput,
  type WorkOrderPinRecord,
} from '../work-order-pins.js';

const NOW_ISO = '2026-12-19T12:00:00Z';
const FUTURE_ISO = '2099-12-19T12:00:00Z';

function inputFor(kind: (typeof WORK_ORDER_PIN_KINDS)[number]): Record<string, unknown> {
  const base: Record<string, unknown> = {
    pinId: 'pin-1',
    projectId: 'project-1',
    pinKind: kind,
    workOrderId: 'unit-a',
  };
  if (kind === 'pin-before' || kind === 'pin-after') {
    base.targetWorkOrderId = 'unit-b';
  }
  if (kind === 'lock-order') {
    base.lockedWorkOrderIds = ['unit-b', 'unit-c'];
  }
  return base;
}

function recordFor(
  kind: (typeof WORK_ORDER_PIN_KINDS)[number],
  overrides: Partial<WorkOrderPinRecord> = {},
): WorkOrderPinRecord {
  const base: {
    pinId: string;
    projectId: string;
    pinKind: WorkOrderPinRecord['pinKind'];
    workOrderId: string;
    targetWorkOrderId: string | null;
    lockedWorkOrderIds: readonly string[];
    actor: WorkOrderPinRecord['actor'];
    createdAtIso: string;
    expiresAtIso: string | null;
    reason: string | null;
  } = {
    pinId: 'pin-1',
    projectId: 'project-1',
    pinKind: kind,
    workOrderId: 'unit-a',
    targetWorkOrderId: null,
    lockedWorkOrderIds: [],
    actor: 'owner',
    createdAtIso: NOW_ISO,
    expiresAtIso: null,
    reason: null,
  };
  if (kind === 'pin-before' || kind === 'pin-after') {
    base.targetWorkOrderId = 'unit-b';
  }
  if (kind === 'lock-order') {
    base.lockedWorkOrderIds = ['unit-b', 'unit-c'];
  }
  return { ...base, ...overrides };
}

function evaluationInput(
  pins: readonly WorkOrderPinRecord[],
  baseUnitIds: readonly string[],
  hardBlockedUnitIds: WorkOrderPinEvaluationInput['hardBlockedUnitIds'] = [],
): WorkOrderPinEvaluationInput {
  return { pins, baseUnitIds, hardBlockedUnitIds, nowIso: NOW_ISO };
}

describe('work-order pins', () => {
  it('accepts all five pin kinds and rejects invalid or mismatched pin arguments', () => {
    for (const kind of WORK_ORDER_PIN_KINDS) {
      const parsed = parsePinWorkOrderInput(inputFor(kind), NOW_ISO, 'owner', () => false);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.record.pinKind).toBe(kind);
        expect(parsed.record.actor).toBe('owner');
        expect(parsed.record.createdAtIso).toBe(NOW_ISO);
      }

      const stored = parseWorkOrderPinRecord(recordFor(kind), () => false);
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.record.pinKind).toBe(kind);
      }
    }

    expect(parsePinWorkOrderInput(inputFor('pin-first'), NOW_ISO, 'cli', () => false).ok).toBe(true);
    for (const actor of ['agent', '', 'reviewer']) {
      const refused = parsePinWorkOrderInput(inputFor('pin-first'), NOW_ISO, actor, () => false);
      expect(refused).toMatchObject({ ok: false, code: 'unauthorized-actor' });
    }

    const mismatches: readonly Record<string, unknown>[] = [
      { pinKind: 'pin-before' },
      { pinKind: 'pin-after' },
      { pinKind: 'pin-first', targetWorkOrderId: 'unit-b' },
      { pinKind: 'hold', targetWorkOrderId: 'unit-b' },
      { pinKind: 'lock-order', lockedWorkOrderIds: ['unit-b'] },
      { pinKind: 'lock-order', lockedWorkOrderIds: ['unit-b', 'unit-b'] },
      { pinKind: 'pin-before', targetWorkOrderId: 'unit-a' },
      { pinId: 'bad/id' },
      { projectId: 'bad/project' },
      { workOrderId: 'bad/work' },
      { pinKind: 'unknown-kind' },
    ];
    for (const mismatch of mismatches) {
      const refused = parsePinWorkOrderInput(
        { ...inputFor('pin-first'), ...mismatch },
        NOW_ISO,
        'owner',
        () => false,
      );
      expect(refused).toMatchObject({ ok: false, code: 'invalid-input' });
    }

    const lockedTooLong = parsePinWorkOrderInput(
      {
        ...inputFor('lock-order'),
        lockedWorkOrderIds: Array.from({ length: 65 }, (_, index) => `unit-${index}`),
      },
      NOW_ISO,
      'owner',
      () => false,
    );
    expect(lockedTooLong).toMatchObject({ ok: false, code: 'input-too-large' });

    const invalidExpiry = parsePinWorkOrderInput(
      { ...inputFor('pin-first'), expiresAtIso: NOW_ISO },
      NOW_ISO,
      'owner',
      () => false,
    );
    expect(invalidExpiry).toMatchObject({ ok: false, code: 'invalid-expiry' });
    expect(
      parsePinWorkOrderInput(
        { ...inputFor('pin-first'), expiresAtIso: 'not-a-time' },
        NOW_ISO,
        'owner',
        () => false,
      ),
    ).toMatchObject({ ok: false, code: 'invalid-expiry' });
    const futureExpiry = parsePinWorkOrderInput(
      { ...inputFor('pin-first'), expiresAtIso: FUTURE_ISO },
      NOW_ISO,
      'owner',
      () => false,
    );
    expect(futureExpiry.ok).toBe(true);
    if (futureExpiry.ok) {
      expect(futureExpiry.record.expiresAtIso).toBe(FUTURE_ISO);
    }
    expect(parsePinWorkOrderInput(inputFor('pin-first'), '2026-12-19T12:00:00', 'owner', () => false)).toMatchObject({
      ok: false,
      code: 'unknown-clock',
    });

    for (const reason of ['src/file.ts', 'https://example.test/a', 'line\nbreak', 'x'.repeat(201)]) {
      expect(
        parsePinWorkOrderInput(
          { ...inputFor('pin-first'), reason },
          NOW_ISO,
          'owner',
          () => false,
        ),
      ).toMatchObject({ ok: false, code: 'invalid-pin-reason' });
    }

    const invalidCreatedAt = parseWorkOrderPinRecord(
      recordFor('pin-first', { createdAtIso: '2026-12-19T12:00:00' }),
      () => false,
    );
    expect(invalidCreatedAt).toMatchObject({ ok: false, code: 'unknown-clock' });
    const invalidStoredActor = parseWorkOrderPinRecord(recordFor('pin-first', { actor: 'agent' as 'owner' }), () => false);
    expect(invalidStoredActor).toMatchObject({ ok: false, code: 'unauthorized-actor' });
  });

  it('rejects null, undefined, wrong primitive, array holes, hostile getter/Proxy, lying length, prototype-polluting keys, and oversized input within O(P+U) bound', () => {
    const wrongPrimitives: readonly unknown[] = [null, undefined, true, 7, 7n, Symbol('pin'), 'pin', () => undefined];
    for (const value of wrongPrimitives) {
      const refused = parseWorkOrderPinRecord(value, () => false);
      expect(refused).toMatchObject({ ok: false, code: 'invalid-input' });
    }

    const sparseTopLevel = new Array<unknown>(2);
    sparseTopLevel[0] = recordFor('pin-first');
    expect(parseWorkOrderPinRecord(sparseTopLevel, () => false)).toMatchObject({
      ok: false,
      code: 'hostile-input',
    });

    const sparseLocked = new Array<string>(2);
    sparseLocked[0] = 'unit-b';
    expect(
      parseWorkOrderPinRecord(recordFor('lock-order', { lockedWorkOrderIds: sparseLocked }), () => false),
    ).toMatchObject({ ok: false, code: 'hostile-input' });

    let getterCalls = 0;
    const getterInput = { ...recordFor('pin-first') } as Record<string, unknown>;
    Object.defineProperty(getterInput, 'reason', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return null;
      },
    });
    expect(parseWorkOrderPinRecord(getterInput, () => false)).toMatchObject({
      ok: false,
      code: 'hostile-input',
    });
    expect(getterCalls).toBe(0);

    let proxyTraps = 0;
    const proxyInput = new Proxy<Record<string, unknown>>({}, {
      get: () => {
        proxyTraps += 1;
        return null;
      },
      ownKeys: () => {
        proxyTraps += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        proxyTraps += 1;
        return undefined;
      },
    });
    expect(parseWorkOrderPinRecord(proxyInput, () => true)).toMatchObject({
      ok: false,
      code: 'hostile-input',
    });
    expect(proxyTraps).toBe(0);

    expect(
      parseWorkOrderPinRecord({ ...recordFor('pin-first'), length: 999 }, () => false),
    ).toMatchObject({ ok: false, code: 'invalid-input' });

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluting = { ...recordFor('pin-first') } as Record<string, unknown>;
      Object.defineProperty(polluting, key, {
        value: 'polluted',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(parseWorkOrderPinRecord(polluting, () => false)).toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      // The refusal mutates nothing: a fresh object keeps its prototype and
      // `Object.prototype` carries no polluted value.
      const fresh = {} as Record<string, unknown>;
      expect(Object.getPrototypeOf(fresh)).toBe(Object.prototype);
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      expect(fresh[key]).not.toBe('polluted');
    }

    expect(parseWorkOrderPinRecord(new Array(501).fill(null), () => false)).toMatchObject({
      ok: false,
      code: 'input-too-large',
    });
    expect(
      parsePinWorkOrderInput(
        { ...inputFor('pin-first'), reason: 'x'.repeat(201) },
        NOW_ISO,
        'owner',
        () => false,
      ),
    ).toMatchObject({ ok: false, code: 'invalid-pin-reason', reason: expect.any(String) });
    expect(
      parsePinWorkOrderInput(
        {
          ...inputFor('lock-order'),
          lockedWorkOrderIds: Array.from({ length: 65 }, (_, index) => `unit-${index}`),
        },
        NOW_ISO,
        'owner',
        () => false,
      ),
    ).toMatchObject({ ok: false, code: 'input-too-large' });

    const sparsePins = new Array<WorkOrderPinRecord>(2);
    sparsePins[0] = recordFor('pin-first');
    expect(
      evaluateWorkOrderPins(evaluationInput(sparsePins, ['unit-a']), () => false),
    ).toMatchObject({ outcome: 'refused', code: 'hostile-input' });

    const tooManyPins = new Array<WorkOrderPinRecord | null>(501).fill(null);
    expect(
      evaluateWorkOrderPins(
        evaluationInput(tooManyPins as unknown as readonly WorkOrderPinRecord[], ['unit-a']),
        () => false,
      ),
    ).toMatchObject({ outcome: 'refused', code: 'too-many-pins' });

    expect(
      evaluateWorkOrderPins(evaluationInput([], 'not-an-array' as unknown as readonly string[]), () => false),
    ).toMatchObject({ outcome: 'refused', code: 'invalid-input' });

    let evaluatorGetterCalls = 0;
    const evaluatorGetter = {
      pins: [],
      baseUnitIds: ['unit-a'],
      hardBlockedUnitIds: [],
      nowIso: NOW_ISO,
    } as unknown as WorkOrderPinEvaluationInput;
    Object.defineProperty(evaluatorGetter, 'baseUnitIds', {
      enumerable: true,
      get: () => {
        evaluatorGetterCalls += 1;
        return ['unit-a'];
      },
    });
    expect(evaluateWorkOrderPins(evaluatorGetter, () => false)).toMatchObject({
      outcome: 'refused',
      code: 'hostile-input',
    });
    expect(evaluatorGetterCalls).toBe(0);

    let evaluatorProxyTraps = 0;
    const evaluatorPins = new Proxy<WorkOrderPinRecord[]>([], {
      get: () => {
        evaluatorProxyTraps += 1;
        return [];
      },
      ownKeys: () => {
        evaluatorProxyTraps += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        evaluatorProxyTraps += 1;
        return undefined;
      },
    });
    const proxyEvaluation = evaluationInput(evaluatorPins, ['unit-a']);
    expect(evaluateWorkOrderPins(proxyEvaluation, () => true)).toMatchObject({
      outcome: 'refused',
      code: 'hostile-input',
    });
    expect(evaluatorProxyTraps).toBe(0);

    const unitIds = Array.from({ length: 500 }, (_, index) => `unit-${index}`);
    const bounded = evaluateWorkOrderPins(
      evaluationInput([recordFor('pin-first', { workOrderId: 'unit-499' })], unitIds),
      () => false,
    );
    expect(bounded.outcome).toBe('ordered');
    if (bounded.outcome === 'ordered') {
      expect(bounded.readyUnitIds).toHaveLength(500);
      expect(bounded.readyUnitIds[0]).toBe('unit-499');
    }
  });

  it('pin overrides score without overriding H1, H2, H3, or cap and marks contradicting pins pin-blocked', () => {
    const pins = [
      recordFor('pin-before', {
        pinId: 'pin-before',
        workOrderId: 'score-second',
        targetWorkOrderId: 'score-first',
      }),
      recordFor('hold', { pinId: 'pin-hold', workOrderId: 'held' }),
      recordFor('pin-first', { pinId: 'pin-blocked', workOrderId: 'blocked' }),
    ];
    const evaluated = evaluateWorkOrderPins(
      evaluationInput(pins, ['score-first', 'score-second', 'held', 'blocked'], [
        { unitId: 'blocked', constraint: 'H1', detailCode: 'dependency-missing' },
      ]),
      () => false,
    );

    expect(evaluated.outcome).toBe('ordered');
    if (evaluated.outcome === 'ordered') {
      expect(evaluated.readyUnitIds).toEqual(['score-second', 'score-first']);
      expect(evaluated.heldUnitIds).toEqual(['held']);
      const blocked = evaluated.pinStatuses.find((status) => status.pinId === 'pin-blocked');
      expect(blocked).toEqual({
        pinId: 'pin-blocked',
        pinKind: 'pin-first',
        workOrderId: 'blocked',
        status: 'pin-blocked',
        blockingConstraint: 'H1',
      });
      expect(evaluated.pinStatuses.some((status) => status.pinId === 'pin-blocked')).toBe(true);
    }

    for (const constraint of ['H1', 'H2', 'H3', 'cap'] as const) {
      const result = evaluateWorkOrderPins(
        evaluationInput(
          [recordFor('pin-first', { pinId: `pin-${constraint}`, workOrderId: 'blocked' })],
          ['blocked', 'ready'],
          [{ unitId: 'blocked', constraint, detailCode: `block-${constraint.toLowerCase()}` }],
        ),
        () => false,
      );
      expect(result.outcome).toBe('ordered');
      if (result.outcome === 'ordered') {
        expect(result.readyUnitIds).toEqual(['ready']);
        expect(result.pinStatuses[0]).toMatchObject({
          status: 'pin-blocked',
          blockingConstraint: constraint,
        });
      }
    }
  });

  it('active pin cycle is refused with pin-cycle while expired pins are ignored', () => {
    const cycle = evaluateWorkOrderPins(
      evaluationInput(
        [
          recordFor('pin-before', {
            pinId: 'pin-a-before-b',
            workOrderId: 'unit-a',
            targetWorkOrderId: 'unit-b',
          }),
          recordFor('pin-before', {
            pinId: 'pin-b-before-a',
            workOrderId: 'unit-b',
            targetWorkOrderId: 'unit-a',
          }),
        ],
        ['unit-a', 'unit-b'],
      ),
      () => false,
    );
    expect(cycle).toMatchObject({ outcome: 'refused', code: 'pin-cycle' });
    if (cycle.outcome === 'refused' && cycle.code === 'pin-cycle') {
      expect(new Set(cycle.cycleUnitIds)).toEqual(new Set(['unit-a', 'unit-b']));
    }

    const expired = recordFor('pin-before', {
      pinId: 'expired-pin',
      workOrderId: 'unit-a',
      targetWorkOrderId: 'unit-b',
      expiresAtIso: '2026-12-19T11:59:59Z',
    });
    const expiredResult = evaluateWorkOrderPins(evaluationInput([expired], ['unit-b', 'unit-a']), () => false);
    expect(expiredResult.outcome).toBe('ordered');
    if (expiredResult.outcome === 'ordered') {
      expect(expiredResult.readyUnitIds).toEqual(['unit-b', 'unit-a']);
      expect(expiredResult.pinStatuses[0]).toMatchObject({ status: 'expired' });
    }

    const expiry = isWorkOrderPinExpired(expired, NOW_ISO);
    expect(expiry).toEqual({ ok: true, expired: true });
    expect(isWorkOrderPinExpired(recordFor('pin-first'), NOW_ISO)).toEqual({ ok: true, expired: false });
    expect(isWorkOrderPinExpired(recordFor('pin-first'), 'not-zoned')).toMatchObject({
      ok: false,
      code: 'unknown-clock',
    });

    const expiredCycle = evaluateWorkOrderPins(
      evaluationInput(
        [
          recordFor('pin-before', {
            pinId: 'expired-a',
            workOrderId: 'unit-a',
            targetWorkOrderId: 'unit-b',
            expiresAtIso: '2026-12-19T11:59:59Z',
          }),
          recordFor('pin-before', {
            pinId: 'expired-b',
            workOrderId: 'unit-b',
            targetWorkOrderId: 'unit-a',
            expiresAtIso: '2026-12-19T11:59:59Z',
          }),
        ],
        ['unit-a', 'unit-b'],
      ),
      () => false,
    );
    expect(expiredCycle.outcome).toBe('ordered');
  });
});

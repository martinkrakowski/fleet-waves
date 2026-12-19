import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import {
  evaluateWorkOrderPins,
  isWorkOrderPinExpired,
  parsePinWorkOrderInput,
  parseWorkOrderPinRecord,
  WORK_ORDER_PIN_KINDS,
  WORK_ORDER_PIN_SIGNS,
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

/**
 * The unsigned evaluation: the ready order and the held list the module
 * produces without any sign, computed here from the documented rules of the
 * evaluator. The identity test compares the module against this reference:
 * a sign that changed the order would break the comparison.
 */
function unsignedEvaluation(input: {
  readonly pins: readonly WorkOrderPinRecord[];
  readonly baseUnitIds: readonly string[];
  readonly hardBlockedUnitIds: readonly { readonly unitId: string }[];
  readonly nowIso: string;
}): { readonly readyUnitIds: readonly string[]; readonly heldUnitIds: readonly string[] } {
  const blockedUnits = new Set(input.hardBlockedUnitIds.map((block) => block.unitId));
  const live = input.pins.filter((pin) => {
    const expired = pin.expiresAtIso !== null && Date.parse(pin.expiresAtIso) <= Date.parse(input.nowIso);
    const blocked = blockedUnits.has(pin.workOrderId)
      || (pin.targetWorkOrderId !== null && blockedUnits.has(pin.targetWorkOrderId))
      || pin.lockedWorkOrderIds.some((lockedId) => blockedUnits.has(lockedId));
    return !expired && !blocked;
  });
  const heldUnits = new Set(live.filter((pin) => pin.pinKind === 'hold').map((pin) => pin.workOrderId));
  const frontUnits = new Set(live.filter((pin) => pin.pinKind === 'pin-first').map((pin) => pin.workOrderId));
  const pairs: readonly (readonly [string, string])[] = live
    .filter((pin) => pin.pinKind !== 'hold')
    .flatMap((pin) => {
      if (pin.pinKind === 'pin-before' && pin.targetWorkOrderId !== null) {
        return [[pin.workOrderId, pin.targetWorkOrderId] as const];
      }
      if (pin.pinKind === 'pin-after' && pin.targetWorkOrderId !== null) {
        return [[pin.targetWorkOrderId, pin.workOrderId] as const];
      }
      if (pin.pinKind === 'lock-order') {
        return pin.lockedWorkOrderIds
          .slice(1)
          .map((lockedId, index) => [pin.lockedWorkOrderIds[index], lockedId] as const);
      }
      return [];
    });
  const eligible = input.baseUnitIds.filter(
    (unitId, index, all) => all.indexOf(unitId) === index
      && !heldUnits.has(unitId)
      && !blockedUnits.has(unitId),
  );
  const waiting = new Map<string, number>(eligible.map((unitId) => [unitId, 0] as const));
  for (const [from, to] of pairs) {
    if (waiting.has(from) && waiting.has(to)) {
      waiting.set(to, (waiting.get(to) ?? 0) + 1);
    }
  }
  const place = new Map(eligible.map((unitId, index) => [unitId, index] as const));
  const rank = (unitId: string): number =>
    (frontUnits.has(unitId) ? 0 : 1) * (eligible.length + 1) + (place.get(unitId) ?? 0);
  const readyUnitIds: string[] = [];
  const placed = new Set<string>();
  while (placed.size < eligible.length) {
    const next = eligible
      .filter((unitId) => !placed.has(unitId) && (waiting.get(unitId) ?? 0) === 0)
      .sort((left, right) => rank(left) - rank(right))[0];
    if (next === undefined) {
      // A cycle: the module refuses, the reference has no order to compare.
      break;
    }
    placed.add(next);
    readyUnitIds.push(next);
    for (const [from, to] of pairs) {
      if (from === next && waiting.has(to)) {
        waiting.set(to, (waiting.get(to) ?? 0) - 1);
      }
    }
  }
  const heldUnitIds: string[] = [];
  for (const unitId of [...input.baseUnitIds, ...heldUnits]) {
    if (heldUnits.has(unitId) && !heldUnitIds.includes(unitId)) {
      heldUnitIds.push(unitId);
    }
  }
  return { readyUnitIds, heldUnitIds };
}

/**
 * Deterministic scenarios: a fixed seed, a small candidate order and pins
 * that name candidates as well as units outside the order. Every scenario is
 * a valid envelope, so the evaluation orders it or refuses a cycle.
 */
function generatedScenarios(count: number): WorkOrderPinEvaluationInput[] {
  let state = 20261219;
  const random = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const kinds = WORK_ORDER_PIN_KINDS;
  const scenarios: WorkOrderPinEvaluationInput[] = [];
  for (let index = 0; index < count; index += 1) {
    const unitCount = 2 + Math.floor(random() * 5);
    const candidates: string[] = [];
    for (let unit = 0; unit < unitCount; unit += 1) {
      candidates.push(`unit-${unit}`);
    }
    const order = [...candidates];
    for (let slot = order.length - 1; slot > 0; slot -= 1) {
      const swap = Math.floor(random() * (slot + 1));
      const moved = order[slot] ?? 'unit-0';
      order[slot] = order[swap] ?? moved;
      order[swap] = moved;
    }
    const pool = [...candidates, `ghost-${Math.floor(random() * 3)}`];
    const pins: WorkOrderPinRecord[] = [];
    const pinCount = Math.floor(random() * 4);
    for (let pinIndex = 0; pinIndex < pinCount; pinIndex += 1) {
      const kind = kinds[Math.floor(random() * kinds.length)] ?? 'pin-first';
      const workOrderId = pool[Math.floor(random() * pool.length)] ?? 'unit-0';
      let other = pool[Math.floor(random() * pool.length)] ?? 'unit-1';
      if (other === workOrderId) {
        other = 'other-unit';
      }
      const expired = random() < 0.2;
      pins.push(recordFor(kind, {
        pinId: `pin-${index}-${pinIndex}`,
        workOrderId,
        ...(kind === 'pin-before' || kind === 'pin-after' ? { targetWorkOrderId: other } : {}),
        ...(kind === 'lock-order' ? { lockedWorkOrderIds: [workOrderId, other] } : {}),
        ...(expired ? { expiresAtIso: '2026-12-19T11:00:00Z' } : {}),
      }));
    }
    const blockedUnit = candidates[Math.floor(random() * candidates.length)] ?? 'unit-0';
    scenarios.push(evaluationInput(
      pins,
      order,
      random() < 0.3 ? [{ unitId: blockedUnit, constraint: 'H1', detailCode: 'dependency-missing' }] : [],
    ));
  }
  return scenarios;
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
        signs: [],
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

  describe('evaluation envelope bounds and hostile shapes', () => {
    function pinList(count: number): WorkOrderPinRecord[] {
      return Array.from({ length: count }, (_, index) =>
        recordFor('pin-first', { pinId: `pin-${index}`, workOrderId: `unit-${index}` }),
      );
    }
    const units = (count: number): string[] => Array.from({ length: count }, (_, index) => `unit-${index}`);

    it('evaluates 500 valid pins, refuses 501 with too-many-pins and keeps pins over the ordering bound apart', () => {
      const ok = evaluateWorkOrderPins(evaluationInput(pinList(500), units(500)), () => false);
      expect(ok.outcome).toBe('ordered');
      if (ok.outcome === 'ordered') {
        expect(ok.pinStatuses).toHaveLength(500);
        expect(ok.readyUnitIds).toHaveLength(500);
      }
      expect(evaluateWorkOrderPins(evaluationInput(pinList(501), units(500)), () => false)).toMatchObject({
        outcome: 'refused',
        code: 'too-many-pins',
      });
      expect(evaluateWorkOrderPins(evaluationInput(pinList(10), units(501)), () => false)).toMatchObject({
        outcome: 'refused',
        code: 'input-too-large',
      });
    });

    it('evaluates 500 maximal lock-order pins within the node bound and refuses a larger envelope early', () => {
      const locked = Array.from({ length: 64 }, (_, index) => `locked-${index}`);
      const maximal = Array.from({ length: 500 }, (_, index) =>
        recordFor('lock-order', { pinId: `lock-${index}`, workOrderId: `owner-${index}`, lockedWorkOrderIds: locked }),
      );
      const ok = evaluateWorkOrderPins(evaluationInput(maximal, locked), () => false);
      expect(ok.outcome).toBe('ordered');
      if (ok.outcome === 'ordered') {
        expect(ok.readyUnitIds).toEqual(locked);
      }
      // A hostile envelope past the node bound is refused as too large before any pin is read.
      const flood = Array.from({ length: 500 }, (_, index) => ({
        ...recordFor('lock-order', { pinId: `lock-${index}`, workOrderId: `owner-${index}` }),
        lockedWorkOrderIds: Array.from({ length: 100 }, (_unused, item) => `locked-${item}`),
      }));
      expect(
        evaluateWorkOrderPins(evaluationInput(flood as unknown as WorkOrderPinRecord[], locked), () => false),
      ).toMatchObject({ outcome: 'refused', code: 'input-too-large' });
      const huge = new Array<unknown>(100_000).fill(null);
      expect(
        evaluateWorkOrderPins(evaluationInput(huge as unknown as WorkOrderPinRecord[], ['unit-a']), () => false),
      ).toMatchObject({ outcome: 'refused', code: 'too-many-pins' });
      let deep: unknown = 'leaf';
      for (let level = 0; level < 50; level += 1) {
        deep = { next: deep };
      }
      expect(
        evaluateWorkOrderPins({ ...evaluationInput([], ['unit-a']), pins: deep } as never, () => false),
      ).toMatchObject({ outcome: 'refused', code: 'input-too-large' });
    });

    it('refuses duplicate pin ids instead of evaluating both', () => {
      const twin = recordFor('pin-first', { pinId: 'same', workOrderId: 'unit-a' });
      expect(
        evaluateWorkOrderPins(evaluationInput([twin, { ...twin, workOrderId: 'unit-b' }], ['unit-a', 'unit-b']), () => false),
      ).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
    });

    it('requires a function detector everywhere and reads a throwing detector as hostile input', () => {
      const notFunction = undefined as unknown as () => boolean;
      expect(parseWorkOrderPinRecord(recordFor('pin-first'), notFunction)).toMatchObject({ ok: false, code: 'invalid-input' });
      expect(parsePinWorkOrderInput(inputFor('pin-first'), NOW_ISO, 'owner', notFunction)).toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      expect(evaluateWorkOrderPins(evaluationInput([], ['unit-a']), notFunction)).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
      });
      const throwing = (): boolean => {
        throw new Error('detector failed');
      };
      expect(parseWorkOrderPinRecord(recordFor('pin-first'), throwing)).toMatchObject({ ok: false, code: 'hostile-input' });
      expect(evaluateWorkOrderPins(evaluationInput([recordFor('pin-first')], ['unit-a']), throwing)).toMatchObject({
        outcome: 'refused',
        code: 'hostile-input',
      });
    });

    it('reads an unreadable pin as a refusal when asking whether it expired', () => {
      expect(isWorkOrderPinExpired(null as unknown as WorkOrderPinRecord, NOW_ISO)).toMatchObject({ ok: false });
      expect(isWorkOrderPinExpired('pin' as unknown as WorkOrderPinRecord, NOW_ISO)).toMatchObject({ ok: false });
    });

    it('orders pin-after and lock-order pins over the score, and keeps a pin whose target is held back apart', () => {
      const after = evaluateWorkOrderPins(
        evaluationInput([recordFor('pin-after', { workOrderId: 'unit-a', targetWorkOrderId: 'unit-c' })], ['unit-a', 'unit-b', 'unit-c']),
        () => false,
      );
      expect(after).toMatchObject({ outcome: 'ordered', readyUnitIds: ['unit-b', 'unit-c', 'unit-a'] });
      const lock = evaluateWorkOrderPins(
        evaluationInput([recordFor('lock-order', { lockedWorkOrderIds: ['unit-c', 'unit-a', 'unit-b'] })], ['unit-a', 'unit-b', 'unit-c', 'unit-d']),
        () => false,
      );
      expect(lock).toMatchObject({ outcome: 'ordered', readyUnitIds: ['unit-c', 'unit-a', 'unit-b', 'unit-d'] });
      const lockCycle = evaluateWorkOrderPins(
        evaluationInput(
          [
            recordFor('lock-order', { pinId: 'lock-1', lockedWorkOrderIds: ['unit-a', 'unit-b'] }),
            recordFor('pin-before', { pinId: 'before', workOrderId: 'unit-b', targetWorkOrderId: 'unit-a' }),
          ],
          ['unit-a', 'unit-b'],
        ),
        () => false,
      );
      expect(lockCycle).toMatchObject({ outcome: 'refused', code: 'pin-cycle' });
      const blockedTarget = evaluateWorkOrderPins(
        evaluationInput([recordFor('pin-before', { workOrderId: 'unit-a', targetWorkOrderId: 'unit-b' })], ['unit-a', 'unit-b'], [
          { unitId: 'unit-b', constraint: 'H2', detailCode: 'overlap' },
        ]),
        () => false,
      );
      expect(blockedTarget).toMatchObject({ outcome: 'ordered', readyUnitIds: ['unit-a'] });
      if (blockedTarget.outcome === 'ordered') {
        expect(blockedTarget.pinStatuses[0]).toMatchObject({ status: 'pin-blocked', blockingConstraint: 'H2' });
      }
    });
  });

  describe('pin signs', () => {
    it('a pin whose target or locked member is not a candidate carries the target-not-candidate sign', () => {
      // The list of signs is closed: three names, no more.
      expect(WORK_ORDER_PIN_SIGNS).toEqual([
        'target-not-candidate',
        'weakened-by-relative-pin',
        'hold-waits-for-block',
      ]);

      const missingTarget = evaluateWorkOrderPins(
        evaluationInput(
          [recordFor('pin-before', { pinId: 'before-missing', workOrderId: 'unit-a', targetWorkOrderId: 'unit-ghost' })],
          ['unit-a', 'unit-b'],
        ),
        () => false,
      );
      expect(missingTarget.outcome).toBe('ordered');
      if (missingTarget.outcome === 'ordered') {
        expect(missingTarget.pinStatuses).toHaveLength(1);
        expect(missingTarget.pinStatuses[0]).toEqual({
          pinId: 'before-missing',
          pinKind: 'pin-before',
          workOrderId: 'unit-a',
          status: 'active',
          signs: ['target-not-candidate'],
        });
        expect(Object.isFrozen(missingTarget.pinStatuses[0].signs)).toBe(true);
        expect(missingTarget.readyUnitIds).toEqual(['unit-a', 'unit-b']);
      }

      const missingLocked = evaluateWorkOrderPins(
        evaluationInput(
          [recordFor('lock-order', { pinId: 'lock-missing', workOrderId: 'unit-a', lockedWorkOrderIds: ['unit-b', 'unit-ghost'] })],
          ['unit-a', 'unit-b'],
        ),
        () => false,
      );
      expect(missingLocked.outcome).toBe('ordered');
      if (missingLocked.outcome === 'ordered') {
        expect(missingLocked.pinStatuses[0]).toEqual({
          pinId: 'lock-missing',
          pinKind: 'lock-order',
          workOrderId: 'unit-a',
          status: 'active',
          signs: ['target-not-candidate'],
        });
        expect(missingLocked.readyUnitIds).toEqual(['unit-a', 'unit-b']);
      }

      // A pin whose units are all candidates carries no sign.
      const present = evaluateWorkOrderPins(
        evaluationInput(
          [recordFor('pin-before', { pinId: 'before-present', workOrderId: 'unit-a', targetWorkOrderId: 'unit-b' })],
          ['unit-a', 'unit-b'],
        ),
        () => false,
      );
      expect(present.outcome).toBe('ordered');
      if (present.outcome === 'ordered') {
        expect(present.pinStatuses[0]).toEqual({
          pinId: 'before-present',
          pinKind: 'pin-before',
          workOrderId: 'unit-a',
          status: 'active',
          signs: [],
        });
      }
    });

    it('a pin-first that a relative pin weakens carries the weakened-by-relative-pin sign, lock-order included', () => {
      const weakened = evaluateWorkOrderPins(
        evaluationInput(
          [
            recordFor('pin-first', { pinId: 'first-a', workOrderId: 'unit-a' }),
            recordFor('pin-before', { pinId: 'before-b', workOrderId: 'unit-b', targetWorkOrderId: 'unit-a' }),
          ],
          ['unit-a', 'unit-b'],
        ),
        () => false,
      );
      expect(weakened.outcome).toBe('ordered');
      if (weakened.outcome === 'ordered') {
        expect(weakened.pinStatuses.find((status) => status.pinId === 'first-a')).toEqual({
          pinId: 'first-a',
          pinKind: 'pin-first',
          workOrderId: 'unit-a',
          status: 'active',
          signs: ['weakened-by-relative-pin'],
        });
        expect(weakened.pinStatuses.find((status) => status.pinId === 'before-b')?.signs).toEqual([]);
        expect(weakened.readyUnitIds).toEqual(['unit-b', 'unit-a']);
      }

      const weakenedByAfter = evaluateWorkOrderPins(
        evaluationInput(
          [
            recordFor('pin-first', { pinId: 'first-d', workOrderId: 'unit-d' }),
            recordFor('pin-after', { pinId: 'after-d', workOrderId: 'unit-d', targetWorkOrderId: 'unit-e' }),
          ],
          ['unit-d', 'unit-e'],
        ),
        () => false,
      );
      expect(weakenedByAfter.outcome).toBe('ordered');
      if (weakenedByAfter.outcome === 'ordered') {
        expect(weakenedByAfter.pinStatuses.find((status) => status.pinId === 'first-d')?.signs).toEqual([
          'weakened-by-relative-pin',
        ]);
        expect(weakenedByAfter.readyUnitIds).toEqual(['unit-e', 'unit-d']);
      }

      const weakenedByLock = evaluateWorkOrderPins(
        evaluationInput(
          [
            recordFor('pin-first', { pinId: 'first-c', workOrderId: 'unit-c' }),
            recordFor('lock-order', { pinId: 'lock', workOrderId: 'unit-a', lockedWorkOrderIds: ['unit-a', 'unit-b', 'unit-c'] }),
          ],
          ['unit-a', 'unit-b', 'unit-c'],
        ),
        () => false,
      );
      expect(weakenedByLock.outcome).toBe('ordered');
      if (weakenedByLock.outcome === 'ordered') {
        expect(weakenedByLock.pinStatuses.find((status) => status.pinId === 'first-c')).toEqual({
          pinId: 'first-c',
          pinKind: 'pin-first',
          workOrderId: 'unit-c',
          status: 'active',
          signs: ['weakened-by-relative-pin'],
        });
        expect(weakenedByLock.pinStatuses.find((status) => status.pinId === 'lock')?.signs).toEqual([]);
        expect(weakenedByLock.readyUnitIds).toEqual(['unit-a', 'unit-b', 'unit-c']);
      }

      // A pin-first that no relative pin pushes behind anything carries no sign.
      const alone = evaluateWorkOrderPins(
        evaluationInput([recordFor('pin-first', { pinId: 'first-alone', workOrderId: 'unit-b' })], ['unit-a', 'unit-b']),
        () => false,
      );
      expect(alone.outcome).toBe('ordered');
      if (alone.outcome === 'ordered') {
        expect(alone.pinStatuses[0]).toEqual({
          pinId: 'first-alone',
          pinKind: 'pin-first',
          workOrderId: 'unit-b',
          status: 'active',
          signs: [],
        });
        expect(alone.readyUnitIds).toEqual(['unit-b', 'unit-a']);
      }
    });

    it('a hold on a hard-blocked unit is pin-blocked, absent from heldUnitIds and carries the hold-waits-for-block sign', () => {
      const blocked = evaluateWorkOrderPins(
        evaluationInput(
          [recordFor('hold', { pinId: 'hold-blocked', workOrderId: 'unit-h' })],
          ['unit-h', 'unit-x'],
          [{ unitId: 'unit-h', constraint: 'H1', detailCode: 'dependency-missing' }],
        ),
        () => false,
      );
      expect(blocked.outcome).toBe('ordered');
      if (blocked.outcome === 'ordered') {
        expect(blocked.pinStatuses).toEqual([
          {
            pinId: 'hold-blocked',
            pinKind: 'hold',
            workOrderId: 'unit-h',
            status: 'pin-blocked',
            blockingConstraint: 'H1',
            signs: ['hold-waits-for-block'],
          },
        ]);
        expect(blocked.heldUnitIds).toEqual([]);
        expect(blocked.readyUnitIds).toEqual(['unit-x']);
      }

      // The same hold without the block holds the unit back.
      const holding = evaluateWorkOrderPins(
        evaluationInput([recordFor('hold', { pinId: 'hold-plain', workOrderId: 'unit-h' })], ['unit-h', 'unit-x']),
        () => false,
      );
      expect(holding.outcome).toBe('ordered');
      if (holding.outcome === 'ordered') {
        expect(holding.pinStatuses[0]).toEqual({
          pinId: 'hold-plain',
          pinKind: 'hold',
          workOrderId: 'unit-h',
          status: 'held',
          signs: [],
        });
        expect(holding.heldUnitIds).toEqual(['unit-h']);
        expect(holding.readyUnitIds).toEqual(['unit-x']);
      }
    });

    it('readyUnitIds and heldUnitIds are identical to the unsigned evaluation for every input', () => {
      const table: WorkOrderPinEvaluationInput[] = [
        evaluationInput(
          [
            recordFor('pin-first', { pinId: 'first', workOrderId: 'unit-b' }),
            recordFor('hold', { pinId: 'hold', workOrderId: 'unit-c' }),
          ],
          ['unit-a', 'unit-b', 'unit-c'],
        ),
        evaluationInput(
          [recordFor('pin-before', { pinId: 'before', workOrderId: 'unit-a', targetWorkOrderId: 'unit-b' })],
          ['unit-b', 'unit-a'],
        ),
        evaluationInput(
          [recordFor('lock-order', { pinId: 'lock', lockedWorkOrderIds: ['unit-c', 'unit-a', 'unit-b'] })],
          ['unit-a', 'unit-b', 'unit-c', 'unit-d'],
        ),
        evaluationInput(
          [recordFor('hold', { pinId: 'hold', workOrderId: 'unit-b' })],
          ['unit-a', 'unit-b', 'unit-c'],
          [{ unitId: 'unit-c', constraint: 'H2', detailCode: 'overlap' }],
        ),
        evaluationInput(
          [recordFor('pin-first', { pinId: 'expired', workOrderId: 'unit-a', expiresAtIso: '2026-12-19T11:59:59Z' })],
          ['unit-a', 'unit-b'],
        ),
        evaluationInput(
          [recordFor('pin-before', { pinId: 'ghost', workOrderId: 'unit-a', targetWorkOrderId: 'unit-ghost' })],
          ['unit-a', 'unit-b'],
        ),
        evaluationInput(
          [
            recordFor('pin-first', { pinId: 'first-a', workOrderId: 'unit-a' }),
            recordFor('pin-first', { pinId: 'first-b', workOrderId: 'unit-b' }),
          ],
          ['unit-a', 'unit-b', 'unit-c'],
        ),
      ];
      const scenarios = [...table, ...generatedScenarios(80)];
      let compared = 0;
      for (const scenario of scenarios) {
        const evaluated = evaluateWorkOrderPins(scenario, () => false);
        if (evaluated.outcome !== 'ordered') {
          // A refused evaluation (a cycle) has no order to compare.
          continue;
        }
        const reference = unsignedEvaluation(scenario);
        expect(evaluated.readyUnitIds).toEqual(reference.readyUnitIds);
        expect(evaluated.heldUnitIds).toEqual(reference.heldUnitIds);
        compared += 1;
      }
      expect(compared).toBeGreaterThanOrEqual(40);
    });

    it('the expiry check is documented and used on parsed records only', () => {
      const source = readFileSync(new URL('../work-order-pins.ts', import.meta.url), 'utf8');
      const declaration = source.indexOf('export function isWorkOrderPinExpired');
      expect(declaration).toBeGreaterThan(0);
      const documented = source.slice(0, declaration);
      const comment = documented.slice(documented.lastIndexOf('/**'));
      expect(comment).toContain('parsed or');
      expect(comment).toContain('evaluator-snapshotted records only');
      expect(comment).toContain('never');
      expect(comment).toContain('caller object');
      // The check takes no detector: it reads a parsed or snapshotted record.
      expect(isWorkOrderPinExpired.length).toBe(2);
      const parsed = parseWorkOrderPinRecord(recordFor('pin-first', { expiresAtIso: FUTURE_ISO }), () => false);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(isWorkOrderPinExpired(parsed.record, NOW_ISO)).toEqual({ ok: true, expired: false });
        expect(isWorkOrderPinExpired(parsed.record, FUTURE_ISO)).toEqual({ ok: true, expired: true });
      }
    });

    it('the evaluation refuses a null, primitive, non-iterable, holed, hostile or polluting envelope with a typed refusal', () => {
      for (const value of [null, undefined, true, 7, 'pins', () => undefined]) {
        expect(evaluateWorkOrderPins(value as unknown as WorkOrderPinEvaluationInput, () => false)).toMatchObject({
          outcome: 'refused',
          code: 'invalid-input',
        });
      }
      // A non-iterable pin list and an array-like with an enormous length.
      expect(
        evaluateWorkOrderPins({ ...evaluationInput([], ['unit-a']), pins: 7 } as never, () => false),
      ).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      expect(
        evaluateWorkOrderPins({ ...evaluationInput([], ['unit-a']), pins: { length: 2 ** 53 } } as never, () => false),
      ).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      expect(
        evaluateWorkOrderPins(
          evaluationInput(new Array(100_000).fill(null) as unknown as WorkOrderPinRecord[], ['unit-a']),
          () => false,
        ),
      ).toMatchObject({ outcome: 'refused', code: 'too-many-pins' });
      // An array hole.
      const holed = new Array<WorkOrderPinRecord>(2);
      holed[0] = recordFor('pin-first');
      expect(evaluateWorkOrderPins(evaluationInput(holed, ['unit-a']), () => false)).toMatchObject({
        outcome: 'refused',
        code: 'hostile-input',
      });
      // An own getter never runs.
      let getterCalls = 0;
      const getterEnvelope = evaluationInput([], ['unit-a']) as unknown as Record<string, unknown>;
      Object.defineProperty(getterEnvelope, 'pins', {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          return [];
        },
      });
      expect(evaluateWorkOrderPins(getterEnvelope as unknown as WorkOrderPinEvaluationInput, () => false)).toMatchObject({
        outcome: 'refused',
        code: 'hostile-input',
      });
      expect(getterCalls).toBe(0);
      // A Proxy runs no trap.
      let proxyTraps = 0;
      const proxyEnvelope = new Proxy<Record<string, unknown>>({}, {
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
      expect(evaluateWorkOrderPins(proxyEnvelope as unknown as WorkOrderPinEvaluationInput, () => true)).toMatchObject({
        outcome: 'refused',
        code: 'hostile-input',
      });
      expect(proxyTraps).toBe(0);
      // A prototype-polluting key is refused by name and mutates nothing.
      const polluting = { ...evaluationInput([], ['unit-a']) } as Record<string, unknown>;
      Object.defineProperty(polluting, '__proto__', {
        value: 'polluted',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(evaluateWorkOrderPins(polluting as unknown as WorkOrderPinEvaluationInput, () => false)).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
      });
      const fresh = {} as Record<string, unknown>;
      expect(Object.getPrototypeOf(fresh)).toBe(Object.prototype);
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});

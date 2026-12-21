import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT,
  DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT,
  evaluateUnitFixCap,
  type UnitFixCapAttempt,
  type UnitFixCapInput,
  type UnitFixCapWorkOrder,
} from '../unit-fix-cap.js';

const ACTIVATED_AT = '2026-12-21T00:00:00.000Z';

function attempt(kind: UnitFixCapAttempt['kind'], seatId?: string): UnitFixCapAttempt {
  const base = { kind, createdAtIso: '2026-12-21T08:00:00.000Z', cancelled: false, committed: true };
  return seatId === undefined ? base : { ...base, seatSelection: { seatId } };
}

function cancelledFix(overrides: Partial<UnitFixCapAttempt> = {}): UnitFixCapAttempt {
  return { ...attempt('fix'), cancelled: true, committed: false, ...overrides };
}

function fixCountOf(attempts: readonly UnitFixCapAttempt[], overrides: Partial<UnitFixCapInput> = {}): number | string {
  const result = evaluateUnitFixCap(input([workOrder('wo-1', attempts)], overrides), types.isProxy);
  return 'fixAttemptCount' in result ? result.fixAttemptCount : result.reason;
}

function workOrder(workOrderId: string, attempts: readonly UnitFixCapAttempt[]): UnitFixCapWorkOrder {
  return { workOrderId, attempts };
}

function input(
  workOrders: readonly UnitFixCapWorkOrder[],
  overrides: Partial<UnitFixCapInput> = {},
): UnitFixCapInput {
  return { workOrders, activatedAtIso: ACTIVATED_AT, ...overrides };
}

const INVALID = { allowed: false, reason: 'invalid-cap-input' } as const;

describe('evaluateUnitFixCap', () => {
  it('uses the default limits of three fix attempts and one escalation attempt', () => {
    expect(DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT).toBe(3);
    expect(DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT).toBe(1);
  });

  it('allows two fix attempts and refuses a third at the default fix cap', () => {
    const two = [attempt('fix'), attempt('fix')];
    const three = [...two, attempt('fix')];

    expect(evaluateUnitFixCap(input([workOrder('wo-1', two)]), types.isProxy)).toEqual({
      allowed: true,
      fixAttemptCount: 2,
      escalationAttemptCount: 0,
    });
    expect(evaluateUnitFixCap(input([workOrder('wo-1', three)]), types.isProxy)).toEqual({
      allowed: false,
      reason: 'unit-fix-cap-reached',
      fixAttemptCount: 3,
      escalationAttemptCount: 0,
    });
  });

  it('allows no prior escalation attempt and refuses the first matching escalation attempt', () => {
    const none = [attempt('fix', 'other-seat')];
    const one = [attempt('fix', 'other-seat'), attempt('fix', 'escalation-seat')];

    expect(
      evaluateUnitFixCap(input([workOrder('wo-1', none)], { escalationSeatId: 'escalation-seat' }), types.isProxy),
    ).toEqual({
      allowed: true,
      fixAttemptCount: 1,
      escalationAttemptCount: 0,
    });
    expect(
      evaluateUnitFixCap(input([workOrder('wo-1', one)], { escalationSeatId: 'escalation-seat' }), types.isProxy),
    ).toEqual({
      allowed: false,
      reason: 'unit-escalation-cap-reached',
      fixAttemptCount: 2,
      escalationAttemptCount: 1,
    });
  });

  it('counts fix attempts across work orders supplied for the same unit', () => {
    const result = evaluateUnitFixCap(
      input([
        workOrder('wo-1', [attempt('fix'), attempt('fix')]),
        workOrder('wo-2', [attempt('fix')]),
      ]),
      types.isProxy,
    );

    expect(result).toEqual({
      allowed: false,
      reason: 'unit-fix-cap-reached',
      fixAttemptCount: 3,
      escalationAttemptCount: 0,
    });
  });

  it('refuses duplicate work-order identities instead of counting their attempts twice', () => {
    const result = evaluateUnitFixCap(
      input([
        workOrder('wo-1', [attempt('fix')]),
        workOrder('wo-1', [attempt('fix')]),
      ]),
      types.isProxy,
    );

    expect(result).toEqual(INVALID);
  });

  it('counts a matching escalation attempt across work orders supplied for the same unit', () => {
    const result = evaluateUnitFixCap(
      input(
        [
          workOrder('wo-1', [attempt('fix', 'escalation-seat')]),
          workOrder('wo-2', [attempt('fix', 'other-seat')]),
        ],
        { escalationSeatId: 'escalation-seat' },
      ),
      types.isProxy,
    );

    expect(result).toEqual({
      allowed: false,
      reason: 'unit-escalation-cap-reached',
      fixAttemptCount: 2,
      escalationAttemptCount: 1,
    });
  });

  it('excludes initial attempts from the fix and escalation counts', () => {
    const result = evaluateUnitFixCap(
      input(
        [workOrder('wo-1', [attempt('initial', 'escalation-seat'), attempt('initial')])],
        { escalationSeatId: 'escalation-seat' },
      ),
      types.isProxy,
    );

    expect(result).toEqual({
      allowed: true,
      fixAttemptCount: 0,
      escalationAttemptCount: 0,
    });
  });

  it('honours custom fix and escalation limits', () => {
    const attempts = [attempt('fix', 'escalation-seat'), attempt('fix', 'escalation-seat')];

    expect(
      evaluateUnitFixCap(
        input([workOrder('wo-1', attempts)], {
          maxFixAttemptsPerUnit: 3,
          maxEscalationAttemptsPerUnit: 3,
          escalationSeatId: 'escalation-seat',
        }),
        types.isProxy,
      ),
    ).toEqual({
      allowed: true,
      fixAttemptCount: 2,
      escalationAttemptCount: 2,
    });
    expect(
      evaluateUnitFixCap(
        input([workOrder('wo-1', attempts)], {
          maxFixAttemptsPerUnit: 3,
          maxEscalationAttemptsPerUnit: 2,
          escalationSeatId: 'escalation-seat',
        }),
        types.isProxy,
      ),
    ).toEqual({
      allowed: false,
      reason: 'unit-escalation-cap-reached',
      fixAttemptCount: 2,
      escalationAttemptCount: 2,
    });
    expect(
      evaluateUnitFixCap(
        input([workOrder('wo-1', attempts)], {
          maxFixAttemptsPerUnit: 2,
          maxEscalationAttemptsPerUnit: 3,
          escalationSeatId: 'escalation-seat',
        }),
        types.isProxy,
      ),
    ).toEqual({
      allowed: false,
      reason: 'unit-fix-cap-reached',
      fixAttemptCount: 2,
      escalationAttemptCount: 2,
    });
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 7],
    ['a string', 'work-orders'],
    ['a boolean', true],
  ])('refuses %s as the root input', (_label, value) => {
    expect(evaluateUnitFixCap(value, types.isProxy)).toEqual(INVALID);
  });

  it('refuses a non-iterable work-orders value', () => {
    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: undefined } as never, types.isProxy)).toEqual(INVALID);
    expect(
      evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: 42 } as never, types.isProxy),
    ).toEqual(INVALID);
  });

  it('refuses an array-like work-orders value', () => {
    const arrayLike = { 0: workOrder('wo-1', []), length: 1 };

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: arrayLike } as never, types.isProxy)).toEqual(INVALID);
  });

  it('refuses a sparse work-orders array', () => {
    const sparse: UnitFixCapWorkOrder[] = [];
    sparse.length = 1;

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: sparse }, types.isProxy)).toEqual(INVALID);
  });

  it('refuses a sparse attempts array', () => {
    const attempts: UnitFixCapAttempt[] = [];
    attempts.length = 1;

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', attempts)] }, types.isProxy)).toEqual(INVALID);
  });

  it('refuses a work-orders array whose length exceeds the bound', () => {
    const excessive = new Array<UnitFixCapWorkOrder>(513);
    const enormous = new Array<UnitFixCapWorkOrder>(1);
    Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: excessive }, types.isProxy)).toEqual(INVALID);
    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: enormous }, types.isProxy)).toEqual(INVALID);
  });

  it('refuses an attempts array whose length exceeds the per-work-order bound', () => {
    const excessive = new Array<UnitFixCapAttempt>(257);
    const enormous = new Array<UnitFixCapAttempt>(1);
    Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });

    expect(
      evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', excessive)] }, types.isProxy),
    ).toEqual(INVALID);
    expect(
      evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', enormous)] }, types.isProxy),
    ).toEqual(INVALID);
  });

  it('refuses a Proxy input without invoking a trap', () => {
    let traps = 0;
    const proxy = new Proxy(input([workOrder('wo-1', [])]), {
      getPrototypeOf(): object {
        traps += 1;
        return Object.prototype;
      },
    });

    expect(evaluateUnitFixCap(proxy, types.isProxy)).toEqual(INVALID);
    expect(traps).toBe(0);
  });

  it('refuses a Proxy input without a trusted detector and without invoking a trap', () => {
    let traps = 0;
    const proxy = new Proxy(input([workOrder('wo-1', [])]), {
      getPrototypeOf(): object {
        traps += 1;
        return Object.prototype;
      },
    });
    const evaluateWithoutDetector = evaluateUnitFixCap as (
      rawInput: unknown,
    ) => ReturnType<typeof evaluateUnitFixCap>;

    expect(evaluateWithoutDetector(proxy)).toEqual(INVALID);
    expect(traps).toBe(0);
  });

  it('refuses a revoked Proxy whose reflection would throw', () => {
    const revoked = Proxy.revocable(input([workOrder('wo-1', [])]), {});
    revoked.revoke();

    expect(evaluateUnitFixCap(revoked.proxy, types.isProxy)).toEqual(INVALID);
  });

  it('refuses getter-backed input without invoking the getter', () => {
    let reads = 0;
    const getter = Object.defineProperty({ activatedAtIso: ACTIVATED_AT, workOrders: [] }, 'extra', {
      enumerable: true,
      get(): boolean {
        reads += 1;
        throw new Error('getter must not run');
      },
    });

    expect(evaluateUnitFixCap(getter, types.isProxy)).toEqual(INVALID);
    expect(reads).toBe(0);
  });

  it('refuses a non-plain root object', () => {
    class WorkOrders {
      readonly activatedAtIso = ACTIVATED_AT;
      readonly workOrders: readonly UnitFixCapWorkOrder[] = [];
    }

    expect(evaluateUnitFixCap(new WorkOrders(), types.isProxy)).toEqual(INVALID);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses the prototype-polluting key %s on the root input',
    (key) => {
      const polluted = Object.defineProperty({ activatedAtIso: ACTIVATED_AT, workOrders: [] }, key, {
        enumerable: true,
        configurable: true,
        value: true,
      });

      expect(evaluateUnitFixCap(polluted, types.isProxy)).toEqual(INVALID);
    },
  );

  it('refuses a symbol key on the root input', () => {
    const symbol = Symbol('extra');
    const withSymbol = { ...input([]), [symbol]: true };

    expect(evaluateUnitFixCap(withSymbol, types.isProxy)).toEqual(INVALID);
  });

  it('refuses an extra root key', () => {
    expect(evaluateUnitFixCap({ ...input([]), extra: true } as never, types.isProxy)).toEqual(INVALID);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses the prototype-polluting key %s on a work-order record',
    (key) => {
      const polluted = Object.defineProperty(workOrder('wo-1', []), key, {
        enumerable: true,
        configurable: true,
        value: true,
      });

      expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [polluted] } as never, types.isProxy)).toEqual(INVALID);
    },
  );

  it('refuses an extra work-order key', () => {
    const extra = { ...workOrder('wo-1', []), extra: true };

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [extra] } as never, types.isProxy)).toEqual(INVALID);
  });

  it('refuses an extra attempt key', () => {
    const extra = { ...attempt('fix'), extra: true };

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', [extra])] } as never, types.isProxy)).toEqual(INVALID);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses the prototype-polluting key %s on an attempt record',
    (key) => {
      const polluted = Object.defineProperty(attempt('fix'), key, {
        enumerable: true,
        configurable: true,
        value: true,
      });

      expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', [polluted])] } as never, types.isProxy)).toEqual(INVALID);
    },
  );

  it('refuses an extra seat-selection key', () => {
    const extra = {
      ...attempt('fix'),
      seatSelection: { seatId: 'escalation-seat', extra: true },
    };

    expect(evaluateUnitFixCap({ activatedAtIso: ACTIVATED_AT, workOrders: [workOrder('wo-1', [extra])] } as never, types.isProxy)).toEqual(INVALID);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '3', null])(
    'refuses the invalid fix cap %s',
    (value) => {
      expect(
        evaluateUnitFixCap(input([], { maxFixAttemptsPerUnit: value as never }), types.isProxy),
      ).toEqual(INVALID);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1', null])(
    'refuses the invalid escalation cap %s',
    (value) => {
      expect(
        evaluateUnitFixCap(input([], { maxEscalationAttemptsPerUnit: value as never }), types.isProxy),
      ).toEqual(INVALID);
    },
  );

  it('counts only fix attempts created at or after the activation time, comparing instants across zones', () => {
    const at = (createdAtIso: string) => ({ ...attempt('fix', 'escalation-seat'), createdAtIso });
    const attempts = [
      at('2026-12-20T23:59:59.999Z'),
      at('2026-12-21T01:00:00.000+02:00'),
      at('2026-12-21T00:00:00.000Z'),
      at('2026-12-20T20:00:00.000-05:00'),
    ];

    expect(evaluateUnitFixCap(
      input([workOrder('wo-1', attempts)], { escalationSeatId: 'escalation-seat', maxEscalationAttemptsPerUnit: 9 }),
      types.isProxy,
    )).toEqual({ allowed: true, fixAttemptCount: 2, escalationAttemptCount: 2 });
  });

  it.each([
    ['null', null],
    ['empty', ''],
    ['a number', 1],
    ['without a zone', '2026-12-21T00:00:00.000'],
    ['a date only', '2026-12-21'],
    ['not in the calendar', '2026-02-30T00:00:00.000Z'],
  ])('refuses an activation time that is %s', (_label, activatedAtIso) => {
    expect(fixCountOf([], { activatedAtIso: activatedAtIso as never })).toBe('invalid-cap-input');
  });

  it('refuses a missing activation time', () => {
    expect(evaluateUnitFixCap({ workOrders: [] }, types.isProxy)).toEqual(INVALID);
  });

  it.each([
    ['createdAtIso', 'yesterday'],
    ['cancelled', 'yes'],
    ['committed', undefined],
    ['stopReason', 7],
    ['stopResultCode', {}],
  ])('refuses an attempt with a malformed %s', (key, value) => {
    expect(fixCountOf([{ ...attempt('fix'), [key]: value }])).toBe('invalid-cap-input');
  });

  it.each(['payment', 'rate-limited', 'runner-refused', 'runner-unavailable'])(
    'does not count a cancelled attempt whose stop reason is %s',
    (stopReason) => {
      expect(fixCountOf([cancelledFix({ stopReason })])).toBe(0);
    },
  );

  it.each(['stop-force', 'stop-force-slot-held', 'capacity-released', 'capacity-none-held', 'capacity-held'])(
    'does not count a cancelled attempt whose run stop result is %s',
    (stopResultCode) => {
      expect(fixCountOf([cancelledFix({ stopResultCode })])).toBe(0);
    },
  );

  it.each([
    ['the time limit or no progress', { stopResultCode: 'stop-timeout' }],
    ['an unconfirmed stop', { stopResultCode: 'stop-unconfirmed' }],
    ['no commit', { stopReason: 'no-commit' }],
    ['a start that timed out', { stopReason: 'timeout' }],
    ['an unknown stop reason', { stopReason: 'unknown' }],
    ['a code this version does not know', { stopReason: 'later-code', stopResultCode: 'later-code' }],
    ['null codes', { stopReason: null, stopResultCode: null }],
    ['no codes', {}],
  ])('counts a cancelled attempt with %s', (_label, codes) => {
    expect(fixCountOf([cancelledFix(codes)])).toBe(1);
  });

  it('counts an attempt that left a commit, or was not cancelled, whatever its codes', () => {
    const codes = { stopReason: 'runner-unavailable', stopResultCode: 'stop-force' };

    expect(fixCountOf([cancelledFix({ ...codes, committed: true })])).toBe(1);
    expect(fixCountOf([cancelledFix({ ...codes, cancelled: false })])).toBe(1);
  });

  it('does not count an excused attempt toward the escalation cap', () => {
    const excused = cancelledFix({ stopReason: 'payment', seatSelection: { seatId: 'escalation-seat' } });

    expect(evaluateUnitFixCap(
      input([workOrder('wo-1', [excused])], { escalationSeatId: 'escalation-seat' }),
      types.isProxy,
    )).toEqual({ allowed: true, fixAttemptCount: 0, escalationAttemptCount: 0 });
  });
});

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import { LANE_RUN_PARK_REASONS } from '../lane-run-records.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import {
  LANE_RUN_STOP_INTENT_SCAN_MAX,
  pendingStopIntentKeys,
} from '../lane-run-journal.js';
import { LANE_RUN_RESULT_REASON_CODES } from '../lane-run-step-facts.js';
import { laneRunHaltLiftExit, laneRunParkedStopExit } from '../lane-run-transitions.js';
import {
  buildLaneRunStepKey,
  laneRunStopForceKey,
  laneRunStopKey,
} from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';

const isProxy: IsProxy = types.isProxy;

const RUN_ID = 'run-01JB0000000000000000000000';
const RUN_ID_2 = 'run-01JB0000000000000000000001';
const HEAD12 = '0123456789ab';

function mustBuild(result: LaneRunKeyResult): string {
  if (!result.ok) {
    throw new Error('unreachable: key builder');
  }
  return result.key;
}

const STOP_WEB_KEY = mustBuild(laneRunStopKey(RUN_ID, 'web'));
const STOP_CLI_KEY = mustBuild(laneRunStopKey(RUN_ID, 'cli'));
const STOP_FORCE_KEY = mustBuild(laneRunStopForceKey(RUN_ID, 'web'));
const STEP_KEY = mustBuild(buildLaneRunStepKey({
  runId: RUN_ID, round: 1, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
}));

function intent(key: string, runId: string = RUN_ID): Record<string, unknown> {
  return { kind: 'intent', runId, key };
}

const OTHER_RUN_STOP_KEY = mustBuild(laneRunStopKey(RUN_ID_2, 'web'));

function result(key: string, outcome: unknown): Record<string, unknown> {
  return { kind: 'result', runId: RUN_ID, key, outcome };
}

describe('pendingStopIntentKeys', () => {
  it('returns only unique unclosed stop intent keys for the target run', () => {
    const entries = [
      intent(STOP_WEB_KEY),
      intent(STEP_KEY),
      intent(STOP_CLI_KEY, RUN_ID_2),
      intent(OTHER_RUN_STOP_KEY, RUN_ID_2),
      intent(STOP_FORCE_KEY),
      intent(STOP_WEB_KEY),
      result(STOP_CLI_KEY, 'completed'),
      intent(STOP_CLI_KEY),
      result(STEP_KEY, 'completed'),
    ];

    expect(pendingStopIntentKeys(entries, RUN_ID, isProxy)).toEqual([STOP_WEB_KEY, STOP_FORCE_KEY]);

    const withAmbiguous = [
      intent(STOP_CLI_KEY),
      result(STOP_CLI_KEY, 'ambiguous'),
    ];
    expect(pendingStopIntentKeys(withAmbiguous, RUN_ID, isProxy)).toEqual([STOP_CLI_KEY]);

    const withUncertain = [
      intent(STOP_CLI_KEY),
      result(STOP_CLI_KEY, 'uncertain'),
    ];
    expect(pendingStopIntentKeys(withUncertain, RUN_ID, isProxy)).toEqual([STOP_CLI_KEY]);

    const closed = [intent(STOP_CLI_KEY), result(STOP_CLI_KEY, 'cancelled-unstarted')];
    expect(pendingStopIntentKeys(closed, RUN_ID, isProxy)).toEqual([]);

    const appendedAfterClose = [intent(STOP_CLI_KEY), result(STOP_CLI_KEY, 'refused'), intent(STOP_CLI_KEY)];
    expect(pendingStopIntentKeys(appendedAfterClose, RUN_ID, isProxy)).toEqual([]);
  });

  it('keeps a stop intent pending when its result outcome is malformed', () => {
    const malformedOutcomes: readonly unknown[] = ['not-an-outcome', null, 7, { code: 'unknown' }];

    for (const outcome of malformedOutcomes) {
      const entries = [intent(STOP_CLI_KEY), result(STOP_CLI_KEY, outcome)];
      expect(pendingStopIntentKeys(entries, RUN_ID, isProxy)).toEqual([STOP_CLI_KEY]);
    }
  });

  it('returns empty array for invalid runId, non-array, sparse array, and over-bound input', () => {
    const validEntries = [intent(STOP_WEB_KEY)];

    // Typed refusals: [] (never a named error).
    expect(pendingStopIntentKeys(validEntries, 42, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(validEntries, 'not-a-run-id', isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(validEntries, null, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(validEntries, undefined, isProxy)).toEqual([]);

    expect(pendingStopIntentKeys(null, RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(undefined, RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys({ 0: intent(STOP_WEB_KEY), length: 1 }, RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(STOP_WEB_KEY, RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(7, RUN_ID, isProxy)).toEqual([]);

    const sparse: unknown[] = [];
    sparse[1] = intent(STOP_WEB_KEY);
    expect(pendingStopIntentKeys(sparse, RUN_ID, isProxy)).toEqual([]);

    const overBound = Array.from(
      { length: LANE_RUN_STOP_INTENT_SCAN_MAX + 1 },
      () => intent(STOP_WEB_KEY),
    );
    expect(pendingStopIntentKeys(overBound, RUN_ID, isProxy)).toEqual([]);

    const lyingLength = { 0: intent(STOP_WEB_KEY), length: 1e15 };
    expect(pendingStopIntentKeys(lyingLength, RUN_ID, isProxy)).toEqual([]);
  });

  it('scans a dense array at the exact entry bound and collapses duplicate stop keys', () => {
    const atBound = Array.from(
      { length: LANE_RUN_STOP_INTENT_SCAN_MAX },
      () => intent(STOP_WEB_KEY),
    );
    expect(pendingStopIntentKeys(atBound, RUN_ID, isProxy)).toEqual([STOP_WEB_KEY]);
  });

  it('refuses throwing getters and Proxies without invoking getters', () => {
    let getterCalls = 0;
    const hostileEntry: Record<string, unknown> = { kind: 'intent', runId: RUN_ID };
    Object.defineProperty(hostileEntry, 'key', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter boom');
      },
    });

    // Typed refusals: [] (never a named error), and the getter never runs.
    expect(pendingStopIntentKeys([hostileEntry], RUN_ID, isProxy)).toEqual([]);
    expect(getterCalls).toBe(0);

    let topGetterCalls = 0;
    const hostileTopLevel: unknown[] = [];
    Object.defineProperty(hostileTopLevel, '0', {
      enumerable: true,
      get() {
        topGetterCalls += 1;
        throw new Error('getter boom');
      },
    });
    hostileTopLevel.length = 1;
    expect(pendingStopIntentKeys(hostileTopLevel, RUN_ID, isProxy)).toEqual([]);
    expect(topGetterCalls).toBe(0);

    let proxyTraps = 0;
    const transparentProxy = new Proxy([intent(STOP_WEB_KEY)], {
      get(target, key, receiver) {
        proxyTraps += 1;
        return Reflect.get(target, key, receiver);
      },
      ownKeys(target) {
        proxyTraps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        proxyTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(pendingStopIntentKeys(transparentProxy, RUN_ID, isProxy)).toEqual([]);
    expect(proxyTraps).toBe(0);

    // Without a trusted detector the function refuses before reflecting, so an
    // omitted detector cannot let a Proxy run a trap.
    expect(pendingStopIntentKeys(transparentProxy, RUN_ID, undefined)).toEqual([]);
    expect(pendingStopIntentKeys([intent(STOP_WEB_KEY)], RUN_ID, undefined)).toEqual([]);
    expect(proxyTraps).toBe(0);

    const throwingProxy = new Proxy({}, {
      get() {
        throw new Error('proxy trap');
      },
      ownKeys() {
        throw new Error('proxy trap');
      },
      getOwnPropertyDescriptor() {
        throw new Error('proxy trap');
      },
    });
    expect(pendingStopIntentKeys([throwingProxy], RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys([intent(STOP_WEB_KEY)], RUN_ID, () => true)).toEqual([]);
  });

  it('does not pollute Object.prototype or forge stop keys through own polluting keys', () => {
    const forged = JSON.parse(
      `{"__proto__":{"kind":"intent","runId":"${RUN_ID}","key":"${STOP_WEB_KEY}"},`
      + '"constructor":{"kind":"intent","runId":"' + RUN_ID + '","key":"' + STOP_WEB_KEY + '"},'
      + '"prototype":{"kind":"intent","runId":"' + RUN_ID + '","key":"' + STOP_WEB_KEY + '"}}',
    ) as unknown;
    const hostileEntries = JSON.parse(
      `{"__proto__":{"kind":"intent","runId":"${RUN_ID}","key":"${STOP_WEB_KEY}"},`
      + `"0":{"__proto__":{"kind":"intent","runId":"${RUN_ID}","key":"${STOP_WEB_KEY}"},`
      + `"constructor":{"kind":"intent","runId":"${RUN_ID}","key":"${STOP_WEB_KEY}"},`
      + '"prototype":{"kind":"intent","runId":"' + RUN_ID + '","key":"' + STOP_WEB_KEY + '"}},'
      + '"length":1}',
    ) as unknown;

    // Typed refusals: [] (never a named error).
    expect(pendingStopIntentKeys(forged, RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys([forged], RUN_ID, isProxy)).toEqual([]);
    expect(pendingStopIntentKeys(hostileEntries, RUN_ID, isProxy)).toEqual([]);

    const probe = {} as Record<string, unknown>;
    expect(probe.kind).toBeUndefined();
    expect(probe.runId).toBeUndefined();
    expect(probe.key).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('kind');
    expect(Object.prototype).not.toHaveProperty('key');
  });

  it('includes stopped-by-intent in the result reason codes', () => {
    expect(LANE_RUN_RESULT_REASON_CODES).toContain('stopped-by-intent');
  });
});

describe('laneRunParkedStopExit', () => {
  it('returns null for unhalted graceful halt-lift and stopped for all other parked reasons', () => {
    const reasons: readonly unknown[] = [...LANE_RUN_PARK_REASONS, 'unknown-park-reason'];
    const stopModes = ['graceful', 'force'] as const;
    const phases = [null, 'ended', 'collected', 'cancelled'] as const;

    for (const parkedReason of reasons) {
      for (const halted of [false, true]) {
        for (const stopMode of stopModes) {
          for (const attemptPhase of phases) {
            const input = { state: 'parked', stopMode, attemptPhase, parkedReason, halted };
            const expected = parkedReason === 'halted' && halted === false && stopMode === 'graceful'
              ? null
              : 'stopped';
            expect(laneRunParkedStopExit(input, isProxy), JSON.stringify(input)).toBe(expected);
          }
        }
      }
    }

    const record = {
      parked: { reason: 'halted', parkedFrom: 'running' },
    } as unknown as LaneRunRecord;

    // A missing parked reason is malformed. It must not manufacture a
    // `stopped` exit that pre-empts the halt-lift exit.
    const missingReasonInput = {
      state: 'parked', stopMode: 'graceful', attemptPhase: null, halted: false,
    };
    expect(laneRunParkedStopExit(missingReasonInput, isProxy)).toBeNull();
    expect(laneRunHaltLiftExit({ record, state: 'parked', halted: false, stopMode: 'graceful' })).toBe('running');

    const haltLiftInput = {
      state: 'parked',
      stopMode: 'graceful' as const,
      attemptPhase: null,
      parkedReason: 'halted',
      halted: false,
    };
    expect(laneRunParkedStopExit(haltLiftInput, isProxy)).toBeNull();
    expect(laneRunHaltLiftExit({ record, state: 'parked', halted: false, stopMode: 'graceful' })).toBe('running');
  });

  it('returns null on null, live attempts, unknown stopMode, non-boolean halted, getters, and Proxies', () => {
    const valid = {
      state: 'parked',
      stopMode: 'graceful',
      attemptPhase: 'ended',
      parkedReason: 'stop-confirmed',
      halted: true,
    };
    expect(laneRunParkedStopExit(valid, isProxy)).toBe('stopped');

    // Typed refusals: null (never a named error).
    expect(laneRunParkedStopExit(null, isProxy)).toBeNull();
    expect(laneRunParkedStopExit(undefined, isProxy)).toBeNull();
    expect(laneRunParkedStopExit([], isProxy)).toBeNull();
    expect(laneRunParkedStopExit('parked', isProxy)).toBeNull();

    for (const attemptPhase of ['dispatching', 'running', 'blocked', 'prepared', undefined, 'unknown']) {
      expect(laneRunParkedStopExit({ ...valid, attemptPhase }, isProxy)).toBeNull();
    }

    for (const state of ['running', 'stopped', 'dispatching', 'ready', undefined, 1]) {
      expect(laneRunParkedStopExit({ ...valid, state }, isProxy)).toBeNull();
    }

    for (const stopMode of [null, undefined, 'stop', 'GRACEFUL', 1]) {
      expect(laneRunParkedStopExit({ ...valid, stopMode }, isProxy)).toBeNull();
    }

    for (const halted of ['true', 1, 0, null, undefined]) {
      expect(laneRunParkedStopExit({ ...valid, halted }, isProxy)).toBeNull();
    }

    for (const parkedReason of [null, undefined, 7, {}]) {
      expect(laneRunParkedStopExit({ ...valid, parkedReason }, isProxy)).toBeNull();
    }

    let getterCalls = 0;
    const hostile: Record<string, unknown> = {
      stopMode: 'graceful',
      attemptPhase: null,
      parkedReason: 'stop-confirmed',
      halted: true,
    };
    Object.defineProperty(hostile, 'state', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter boom');
      },
    });
    expect(laneRunParkedStopExit(hostile, isProxy)).toBeNull();
    expect(getterCalls).toBe(0);

    let proxyTraps = 0;
    const transparentProxy = new Proxy(valid, {
      get(target, key, receiver) {
        proxyTraps += 1;
        return Reflect.get(target, key, receiver);
      },
      ownKeys(target) {
        proxyTraps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        proxyTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(laneRunParkedStopExit(transparentProxy, isProxy)).toBeNull();
    expect(proxyTraps).toBe(0);

    // Without a trusted detector the function refuses before reflecting, so an
    // omitted detector cannot let a Proxy run a trap.
    expect(laneRunParkedStopExit(transparentProxy, undefined)).toBeNull();
    expect(laneRunParkedStopExit(valid, undefined)).toBeNull();
    expect(proxyTraps).toBe(0);

    const throwingProxy = new Proxy(valid, {
      get() {
        throw new Error('proxy trap');
      },
      ownKeys() {
        throw new Error('proxy trap');
      },
      getOwnPropertyDescriptor() {
        throw new Error('proxy trap');
      },
    });
    expect(laneRunParkedStopExit(throwingProxy, isProxy)).toBeNull();
    expect(laneRunParkedStopExit(valid, () => true)).toBeNull();
  });

  it('does not pollute Object.prototype or forge a stopped exit through own polluting keys', () => {
    const forged = JSON.parse(
      '{"__proto__":{"state":"parked","stopMode":"graceful","attemptPhase":null,"halted":true},'
      + '"constructor":{"state":"parked","stopMode":"graceful","attemptPhase":null,"halted":true},'
      + '"prototype":{"state":"parked","stopMode":"graceful","attemptPhase":null,"halted":true}}',
    ) as unknown;

    // Typed refusal: null (never a named error).
    expect(laneRunParkedStopExit(forged, isProxy)).toBeNull();

    const probe = {} as Record<string, unknown>;
    expect(probe.state).toBeUndefined();
    expect(probe.halted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('state');
    expect(Object.prototype).not.toHaveProperty('halted');
  });

  it('bounds own keys at eight and depth at one', () => {
    const eightKeys = {
      state: 'parked',
      stopMode: 'graceful',
      attemptPhase: null,
      parkedReason: 'stop-confirmed',
      halted: true,
      pad1: 1,
      pad2: 2,
      pad3: 3,
    };
    expect(laneRunParkedStopExit(eightKeys, isProxy)).toBe('stopped');

    const nineKeys = { ...eightKeys, pad4: 4 };
    expect(laneRunParkedStopExit(nineKeys, isProxy)).toBeNull();

    const nested = {
      state: 'parked',
      stopMode: 'graceful',
      attemptPhase: null,
      parkedReason: 'stop-confirmed',
      halted: true,
      nested: { value: 1 },
    };
    expect(laneRunParkedStopExit(nested, isProxy)).toBeNull();
  });
});

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import * as domain from '../index.js';
import {
  evaluateSeatHealth,
  SEAT_HEALTH_THRESHOLD,
  SEAT_HEALTH_WINDOW_MINUTES,
  seatCredentialKeyOf,
  seatIdsOfKeys,
} from '../seat-health.js';

const isProxy = types.isProxy;

const NOW = '2026-12-18T12:00:00.000Z';
const KEY = JSON.stringify(['openrouter', 'opencode', 'lane-a']);
const LANE_B_KEY = JSON.stringify(['openrouter', 'opencode', 'lane-b']);

interface Overrides {
  refusals?: unknown;
  nowIso?: unknown;
  windowMinutes?: unknown;
  threshold?: unknown;
}

function healthInput(overrides: Overrides = {}): Record<string, unknown> {
  return {
    refusals: [],
    nowIso: NOW,
    ...overrides,
  };
}

function inputWithPollutingKey(): unknown {
  return JSON.parse(`{
    "refusals": [],
    "nowIso": "${NOW}",
    "__proto__": { "polluted": true }
  }`);
}

describe('seat-health constants', () => {
  it('pins the threshold and window', () => {
    expect(SEAT_HEALTH_THRESHOLD).toBe(2);
    expect(SEAT_HEALTH_WINDOW_MINUTES).toBe(30);
  });

  it('is exported from the domain barrel', () => {
    expect(domain.evaluateSeatHealth).toBe(evaluateSeatHealth);
    expect(domain.seatCredentialKeyOf).toBe(seatCredentialKeyOf);
    expect(domain.seatIdsOfKeys).toBe(seatIdsOfKeys);
  });
});

describe('seatCredentialKeyOf', () => {
  it('keys two seats on one provider, tool and host together and a seat on another host separately', () => {
    const seatA = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash', tool: 'opencode' };
    const seatB = { id: 'seat-b', model: 'openrouter/nvidia/nemotron', tool: 'opencode' };

    expect(seatCredentialKeyOf(seatA, 'lane-a', isProxy)).toEqual({
      ok: true,
      key: KEY,
    });
    expect(seatCredentialKeyOf(seatB, 'lane-a', isProxy)).toEqual({
      ok: true,
      key: KEY,
    });
    expect(seatCredentialKeyOf(seatA, 'lane-b', isProxy)).toEqual({
      ok: true,
      key: LANE_B_KEY,
    });
  });

  it('does not collide when a delimiter is part of the model or tool', () => {
    const delimitedProviderSeat = { id: 'seat-p', model: 'x|z/m', tool: 'y' };
    const delimitedToolSeat = { id: 'seat-t', model: 'x/m', tool: 'z|y' };
    const providerKey = seatCredentialKeyOf(delimitedProviderSeat, 'h', isProxy);
    const toolKey = seatCredentialKeyOf(delimitedToolSeat, 'h', isProxy);

    expect(providerKey).toEqual({ ok: true, key: JSON.stringify(['x|z', 'y', 'h']) });
    expect(toolKey).toEqual({ ok: true, key: JSON.stringify(['x', 'z|y', 'h']) });
    expect(providerKey).not.toEqual(toolKey);
  });

  it('uses opencode when the seat has no tool and has no key without a host or provider route', () => {
    const seat = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash' };

    expect(seatCredentialKeyOf(seat, 'lane-a', isProxy)).toEqual({
      ok: true,
      key: KEY,
    });
    expect(seatCredentialKeyOf(seat, undefined, isProxy)).toEqual({ ok: true, key: null });
    expect(seatCredentialKeyOf({ id: 'seat-a', model: 'minimax-m3.1-flash' }, 'lane-a', isProxy)).toEqual({
      ok: true,
      key: null,
    });
  });

  it('refuses hostile seat or host input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };
    const seat = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash' };

    expect(seatCredentialKeyOf(null, 'lane-a', isProxy)).toEqual(refusal);
    expect(seatCredentialKeyOf(seat, 42, isProxy)).toEqual(refusal);
    expect(seatCredentialKeyOf({ id: 'seat-a', model: 42 }, 'lane-a', isProxy)).toEqual(refusal);
    expect(seatCredentialKeyOf(new Proxy(seat, {}), 'lane-a', isProxy)).toEqual(refusal);
    expect(seatCredentialKeyOf(seat, new Proxy({}, {}), isProxy)).toEqual(refusal);
    expect(seatCredentialKeyOf(JSON.parse('{"model":"openrouter/model","__proto__":{}}'), 'lane-a', isProxy)).toEqual(
      refusal,
    );

    let getterRan = false;
    const getterSeat = { id: 'seat-a' };
    Object.defineProperty(getterSeat, 'model', {
      enumerable: true,
      get() {
        getterRan = true;
        return 'openrouter/model';
      },
    });
    expect(seatCredentialKeyOf(getterSeat, 'lane-a', isProxy)).toEqual(refusal);
    expect(getterRan).toBe(false);
  });
});

describe('seatIdsOfKeys', () => {
  it('returns plan seat ids whose credential key is in the key set', () => {
    const result = seatIdsOfKeys(
      [
        { id: 'seat-a', credentialKey: KEY },
        { id: 'seat-b', credentialKey: LANE_B_KEY },
        { id: 'seat-c', credentialKey: null },
        { id: 'seat-d', key: KEY },
      ],
      [KEY],
      isProxy,
    );

    expect(result).toEqual({ ok: true, seatIds: ['seat-a', 'seat-d'] });
  });

  it('refuses hostile plan-seat or key input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };
    const sparse = new Array<unknown>(2);
    sparse[1] = { id: 'seat-a', credentialKey: KEY };

    expect(seatIdsOfKeys(null, [KEY], isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys([{ id: 'seat-a', credentialKey: KEY }], null, isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys(sparse, [KEY], isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys(new Proxy([{ id: 'seat-a', credentialKey: KEY }], {}), [KEY], isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys([{ id: 'seat-a', credentialKey: KEY }], new Proxy([KEY], {}), isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys(JSON.parse('[{"id":"seat-a","credentialKey":"key","__proto__":{}}]'), [KEY], isProxy)).toEqual(
      refusal,
    );

    let getterRan = false;
    const getterSeat = { id: 'seat-a' };
    Object.defineProperty(getterSeat, 'credentialKey', {
      enumerable: true,
      get() {
        getterRan = true;
        return KEY;
      },
    });
    expect(seatIdsOfKeys([getterSeat], [KEY], isProxy)).toEqual(refusal);
    expect(getterRan).toBe(false);
  });
});

describe('evaluateSeatHealth', () => {
  it('marks a key after two billing or auth refusals within 30 minutes', () => {
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:40:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
      ignored: 0,
    });
  });

  it('counts every refusal of one key without combining different keys', () => {
    const otherKey = LANE_B_KEY;
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:45:00.000Z' },
          { key: otherKey, code: 'provider-auth', atIso: '2026-12-18T11:45:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2, [otherKey]: 1 },
      ignored: 0,
    });
  });

  it('never marks on rate-limit refusals', () => {
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { key: KEY, code: 'rate-limit', atIso: '2026-12-18T11:59:00.000Z' },
          { key: KEY, code: 'rate-limit', atIso: '2026-12-18T11:58:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 2,
    });
  });

  it('does not count a refusal older than the window or one dated in the future', () => {
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:29:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:29:00.000Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T12:00:00.001Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T12:00:00.001Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 4,
    });
  });

  it('includes a refusal exactly 30 minutes old', () => {
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:30:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:30:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toMatchObject({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
    });
  });

  it('uses the supplied positive threshold and window', () => {
    const result = evaluateSeatHealth(
      healthInput({
        threshold: 3,
        windowMinutes: 1,
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:59:30.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:59:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: { [KEY]: 2 },
      ignored: 0,
    });
  });

  it('ignores and counts a row with a missing key or an unparseable time', () => {
    const result = evaluateSeatHealth(
      healthInput({
        refusals: [
          { code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: 'not-a-time' },
          null,
          { key: KEY, code: 'unknown-provider-code', atIso: '2026-12-18T11:50:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 4,
    });
  });

  it('ignores refusal rows with impossible calendar dates instead of counting them', () => {
    const result = evaluateSeatHealth(
      healthInput({
        nowIso: '2026-03-02T12:00:00.000Z',
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-02-30T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-02-30T11:40:00.000Z' },
        ],
      }),
      isProxy,
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 2,
    });
  });

  it('refuses invalid window, threshold, and clock values as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(evaluateSeatHealth(healthInput({ windowMinutes: 0 }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ windowMinutes: 1.5 }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ threshold: -1 }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ threshold: Number.NaN }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ nowIso: 'not-a-time' }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ nowIso: '2026-02-30T12:00:00.000Z' }), isProxy)).toEqual(refusal);
  });

  it('refuses a hostile input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(evaluateSeatHealth(null, isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(undefined, isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth('refusals', isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth([], isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ refusals: null }), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput({ refusals: { length: 1_000_000, 0: [] } }), isProxy)).toEqual(refusal);

    const sparse = new Array<unknown>(2);
    sparse[1] = { key: KEY, code: 'provider-auth', atIso: NOW };
    expect(evaluateSeatHealth(healthInput({ refusals: sparse }), isProxy)).toEqual(refusal);

    const oversized = Array.from({ length: 10_001 }, () => ({ key: KEY, code: 'provider-auth', atIso: NOW }));
    expect(evaluateSeatHealth(healthInput({ refusals: oversized }), isProxy)).toEqual(refusal);

    expect(
      evaluateSeatHealth(
        healthInput({ refusals: [new Proxy({ key: KEY, code: 'provider-auth', atIso: NOW }, {})] }),
        isProxy,
      ),
    ).toEqual({ ok: true, unhealthyKeys: [], countsByKey: {}, ignored: 1 });

    let getterRan = false;
    const getterInput = healthInput();
    Object.defineProperty(getterInput, 'refusals', {
      enumerable: true,
      get() {
        getterRan = true;
        return [];
      },
    });
    expect(evaluateSeatHealth(getterInput, isProxy)).toEqual(refusal);
    expect(getterRan).toBe(false);

    let rowGetterRan = false;
    const rowWithGetter = { key: KEY, atIso: NOW };
    Object.defineProperty(rowWithGetter, 'code', {
      enumerable: true,
      get() {
        rowGetterRan = true;
        return 'provider-auth';
      },
    });
    expect(evaluateSeatHealth(healthInput({ refusals: [rowWithGetter] }), isProxy)).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 1,
    });
    expect(rowGetterRan).toBe(false);

    expect(evaluateSeatHealth(new Proxy(healthInput(), {}), isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(inputWithPollutingKey(), isProxy)).toEqual(refusal);

    let rootTraps = 0;
    const hostileRoot = new Proxy(healthInput(), {
      getPrototypeOf(target) {
        rootTraps += 1;
        return Reflect.getPrototypeOf(target);
      },
      get(target, property, receiver) {
        rootTraps += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        rootTraps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        rootTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(evaluateSeatHealth(hostileRoot, isProxy)).toEqual(refusal);
    expect(rootTraps).toBe(0);

    let listTraps = 0;
    const hostileList = new Proxy([], {
      getPrototypeOf(target) {
        listTraps += 1;
        return Reflect.getPrototypeOf(target);
      },
      get(target, property, receiver) {
        listTraps += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        listTraps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        listTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(evaluateSeatHealth(healthInput({ refusals: hostileList }), isProxy)).toEqual(refusal);
    expect(listTraps).toBe(0);

    let rowTraps = 0;
    const hostileRow = new Proxy({ key: KEY, code: 'provider-auth', atIso: NOW }, {
      getPrototypeOf(target) {
        rowTraps += 1;
        return Reflect.getPrototypeOf(target);
      },
      get(target, property, receiver) {
        rowTraps += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        rowTraps += 1;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        rowTraps += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(evaluateSeatHealth(healthInput({ refusals: [hostileRow] }), isProxy)).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 1,
    });
    expect(rowTraps).toBe(0);
    expect(evaluateSeatHealth(healthInput(), undefined as unknown as typeof isProxy)).toEqual(refusal);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

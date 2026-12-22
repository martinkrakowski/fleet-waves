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

const isProxy = (value: unknown): boolean => types.isProxy(value);
const keyOf = (seat: unknown, host: unknown) => seatCredentialKeyOf(seat, host, isProxy);
const healthOf = (input: unknown) => evaluateSeatHealth(input, isProxy);
const idsOf = (seats: unknown, keys: unknown) => seatIdsOfKeys(seats, keys, isProxy);

const NOW = '2026-12-18T12:00:00.000Z';
const KEY = 'openrouter|opencode@lane-a';
const LANE_B_KEY = 'openrouter|opencode@lane-b';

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

  it('uses the injected proxy detector and refuses a missing detector', () => {
    const seat = { id: 'seat-a', model: 'openrouter/model' };
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(seatCredentialKeyOf(seat, 'lane-a', () => true)).toEqual(refusal);
    expect(seatCredentialKeyOf(seat, 'lane-a', undefined as unknown as typeof isProxy)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput(), () => true)).toEqual(refusal);
    expect(evaluateSeatHealth(healthInput(), undefined as unknown as typeof isProxy)).toEqual(refusal);
    expect(seatIdsOfKeys([{ id: 'seat-a', key: KEY }], [KEY], () => true)).toEqual(refusal);
    expect(
      seatIdsOfKeys([{ id: 'seat-a', key: KEY }], [KEY], undefined as unknown as typeof isProxy),
    ).toEqual(refusal);
  });

  it('accepts valid input when only the runtime detector is injected', () => {
    const seat = { id: 'seat-a', model: 'openrouter/model' };

    expect(seatCredentialKeyOf(seat, 'lane-a', types.isProxy)).toEqual({
      ok: true,
      key: 'openrouter|opencode@lane-a',
    });
    expect(evaluateSeatHealth(healthInput(), types.isProxy)).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 0,
    });
    expect(seatIdsOfKeys([{ id: 'seat-a', key: KEY }], [KEY], types.isProxy)).toEqual({
      ok: true,
      seatIds: ['seat-a'],
    });
  });
});

describe('seatCredentialKeyOf', () => {
  it('keys two seats on one provider, tool and host together and a seat on another host separately', () => {
    const seatA = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash', tool: 'opencode' };
    const seatB = { id: 'seat-b', model: 'openrouter/nvidia/nemotron', tool: 'opencode' };

    expect(keyOf(seatA, 'lane-a')).toEqual({
      ok: true,
      key: KEY,
    });
    expect(keyOf(seatB, 'lane-a')).toEqual({
      ok: true,
      key: KEY,
    });
    expect(keyOf(seatA, 'lane-b')).toEqual({
      ok: true,
      key: LANE_B_KEY,
    });
  });

  it('formats the credential key as provider|tool@host', () => {
    const seat = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash', tool: 'agy' };

    expect(keyOf(seat, 'lane-a')).toEqual({
      ok: true,
      key: 'openrouter|agy@lane-a',
    });
  });

  it('uses opencode when the seat has no tool and has no key without a host or provider route', () => {
    const seat = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash' };

    expect(keyOf(seat, 'lane-a')).toEqual({
      ok: true,
      key: KEY,
    });
    expect(keyOf(seat, undefined)).toEqual({ ok: true, key: null });
    expect(keyOf({ id: 'seat-a', model: 'minimax-m3.1-flash' }, 'lane-a')).toEqual({
      ok: true,
      key: null,
    });
  });

  it('refuses hostile seat or host input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };
    const seat = { id: 'seat-a', model: 'openrouter/minimax/minimax-m3.1-flash' };

    expect(keyOf(null, 'lane-a')).toEqual(refusal);
    expect(keyOf(seat, 42)).toEqual(refusal);
    expect(keyOf({ id: 'seat-a', model: 42 }, 'lane-a')).toEqual(refusal);
    expect(keyOf(new Proxy(seat, {}), 'lane-a')).toEqual(refusal);
    expect(keyOf(seat, new Proxy({}, {}))).toEqual(refusal);
    expect(keyOf(JSON.parse('{"model":"openrouter/model","__proto__":{}}'), 'lane-a')).toEqual(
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
    expect(keyOf(getterSeat, 'lane-a')).toEqual(refusal);
    expect(getterRan).toBe(false);
  });

  it('refuses a seat without a model as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(keyOf({ id: 'seat-a' }, 'lane-a')).toEqual(refusal);
    expect(keyOf({ id: 'seat-a', tool: 'opencode' }, 'lane-a')).toEqual(refusal);
    expect(keyOf({ id: 'seat-a', variant: 'free' }, 'lane-a')).toEqual(refusal);
  });

  it('refuses an array-like seat with an enormous length', () => {
    expect(
      keyOf(
        { id: 'seat-a', model: 'openrouter/model', length: 1_000_000, 0: 'not-a-seat' },
        'lane-a',
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('seatIdsOfKeys', () => {
  it('returns plan seat ids whose credential key is in the key set', () => {
    const result = idsOf(
      [
        { id: 'seat-a', credentialKey: KEY },
        { id: 'seat-b', credentialKey: LANE_B_KEY },
        { id: 'seat-c', credentialKey: null },
        { id: 'seat-d', key: KEY },
      ],
      [KEY],
    );

    expect(result).toEqual({ ok: true, seatIds: ['seat-a', 'seat-d'] });
  });

  it('refuses hostile plan-seat or key input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };
    const sparse = new Array<unknown>(2);
    sparse[1] = { id: 'seat-a', credentialKey: KEY };

    expect(idsOf(null, [KEY])).toEqual(refusal);
    expect(idsOf([{ id: 'seat-a', credentialKey: KEY }], null)).toEqual(refusal);
    expect(idsOf(sparse, [KEY])).toEqual(refusal);
    expect(idsOf(new Proxy([{ id: 'seat-a', credentialKey: KEY }], {}), [KEY])).toEqual(refusal);
    expect(idsOf([{ id: 'seat-a', credentialKey: KEY }], new Proxy([KEY], {}))).toEqual(refusal);
    expect(idsOf(JSON.parse('[{"id":"seat-a","credentialKey":"key","__proto__":{}}]'), [KEY])).toEqual(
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
    expect(idsOf([getterSeat], [KEY])).toEqual(refusal);
    expect(getterRan).toBe(false);
  });
});

describe('evaluateSeatHealth', () => {
  it('marks a key after two billing or auth refusals within 30 minutes', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:40:00.000Z' },
        ],
      }),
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
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:45:00.000Z' },
          { key: otherKey, code: 'provider-auth', atIso: '2026-12-18T11:45:00.000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2, [otherKey]: 1 },
      ignored: 0,
    });
  });

  it('never marks on rate-limit refusals', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'rate-limit', atIso: '2026-12-18T11:59:00.000Z' },
          { key: KEY, code: 'rate-limit', atIso: '2026-12-18T11:58:00.000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 2,
    });
  });

  it('does not count a refusal older than the window or one dated in the future', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:29:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:29:00.000Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T12:00:00.001Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T12:00:00.001Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 4,
    });
  });

  it('includes a refusal exactly 30 minutes old', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:30:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:30:00.000Z' },
        ],
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
    });
  });

  it('uses the supplied positive threshold and window', () => {
    const result = healthOf(
      healthInput({
        threshold: 3,
        windowMinutes: 1,
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:59:30.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:59:00.000Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:58:00.000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: { [KEY]: 2 },
      ignored: 1,
    });
  });

  it('ignores and counts a row with a missing key or an unparseable time', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: 'not-a-time' },
          null,
          { key: KEY, code: 'unknown-provider-code', atIso: '2026-12-18T11:50:00.000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 4,
    });
  });

  it('ignores refusal rows with impossible calendar dates instead of counting them', () => {
    const result = healthOf(
      healthInput({
        nowIso: '2026-03-02T12:00:00.000Z',
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-02-30T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-02-30T11:40:00.000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 2,
    });
  });

  it('requires an explicit timezone and ignores a zone-less refusal time', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50:00.000Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:40:00' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: { [KEY]: 1 },
      ignored: 1,
    });
    expect(healthOf(healthInput({ nowIso: '2026-12-18T12:00:00' }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('accepts an explicit numeric offset', () => {
    const result = healthOf(
      healthInput({
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T03:50:00.000-08:00' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:40:00+00:00' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
      ignored: 0,
    });
  });

  it('accepts minute-precision instants with an explicit timezone', () => {
    const result = healthOf(
      healthInput({
        nowIso: '2026-12-18T12:00Z',
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:50Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:40Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
      ignored: 0,
    });
  });

  it('keeps the window boundary exact below one millisecond', () => {
    const result = healthOf(
      healthInput({
        nowIso: '2026-12-18T12:00:00.000000001Z',
        refusals: [
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:30:00.000000001Z' },
          { key: KEY, code: 'provider-auth', atIso: '2026-12-18T11:30:00.000000001Z' },
          { key: KEY, code: 'provider-billing', atIso: '2026-12-18T11:30:00.000000000Z' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      unhealthyKeys: [KEY],
      countsByKey: { [KEY]: 2 },
      ignored: 1,
    });
  });

  it('refuses invalid window, threshold, and clock values as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(healthOf(healthInput({ windowMinutes: 0 }))).toEqual(refusal);
    expect(healthOf(healthInput({ windowMinutes: 1.5 }))).toEqual(refusal);
    expect(healthOf(healthInput({ threshold: -1 }))).toEqual(refusal);
    expect(healthOf(healthInput({ threshold: Number.NaN }))).toEqual(refusal);
    expect(healthOf(healthInput({ nowIso: 'not-a-time' }))).toEqual(refusal);
    expect(healthOf(healthInput({ nowIso: '2026-02-30T12:00:00.000Z' }))).toEqual(refusal);
  });

  it('refuses an overlong clock value as invalid-input', () => {
    const overlongNowIso = '2026-12-18T12:00:00.' + '0'.repeat(513) + 'Z';

    expect(healthOf(healthInput({ nowIso: overlongNowIso }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses a hostile input as invalid-input', () => {
    const refusal = { ok: false, reason: 'invalid-input' };

    expect(healthOf(null)).toEqual(refusal);
    expect(healthOf(undefined)).toEqual(refusal);
    expect(healthOf('refusals')).toEqual(refusal);
    expect(healthOf([])).toEqual(refusal);
    expect(healthOf(healthInput({ refusals: null }))).toEqual(refusal);
    expect(healthOf(healthInput({ refusals: { length: 1_000_000, 0: [] } }))).toEqual(refusal);

    const sparse = new Array<unknown>(2);
    sparse[1] = { key: KEY, code: 'provider-auth', atIso: NOW };
    expect(healthOf(healthInput({ refusals: sparse }))).toEqual(refusal);

    const oversized = Array.from({ length: 10_001 }, () => ({ key: KEY, code: 'provider-auth', atIso: NOW }));
    expect(healthOf(healthInput({ refusals: oversized }))).toEqual(refusal);

    expect(
      healthOf(
        healthInput({ refusals: [new Proxy({ key: KEY, code: 'provider-auth', atIso: NOW }, {})] }),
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
    expect(healthOf(getterInput)).toEqual(refusal);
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
    expect(healthOf(healthInput({ refusals: [rowWithGetter] }))).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 1,
    });
    expect(rowGetterRan).toBe(false);

    expect(healthOf(new Proxy(healthInput(), {}))).toEqual(refusal);
    expect(healthOf(inputWithPollutingKey())).toEqual(refusal);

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
    expect(healthOf(hostileRoot)).toEqual(refusal);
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
    expect(healthOf(healthInput({ refusals: hostileList }))).toEqual(refusal);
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
    expect(healthOf(healthInput({ refusals: [hostileRow] }))).toEqual({
      ok: true,
      unhealthyKeys: [],
      countsByKey: {},
      ignored: 1,
    });
    expect(rowTraps).toBe(0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

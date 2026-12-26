import { describe, expect, it } from 'vitest';

import {
  readAttemptRecord,
  readRequestedSeatOverride,
  readStoredSeatOverride,
} from '../execution-record-readers.js';

const attempt = {
  schemaVersion: 1,
  id: 'att_1',
  workOrderId: 'wo_1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '.lane/worktrees/abc',
  baseCommit: 'deadbeef',
  state: 'running',
  revision: 1,
  outcome: null,
  briefDigest: null,
  briefPackagePath: null,
  sessionId: null,
  completionReceipt: null,
  artifacts: null,
  runner: null,
  createdAtIso: '2026-11-01T00:00:00.000Z',
  updatedAtIso: '2026-11-01T00:00:00.000Z',
};
const override = { model: 'p/m', reason: 'why', setBy: 'op', expiresAtIso: '2099-01-01T00:00:00.000Z' };
const UNDECLARED =
  'Seat override accepts only model, seatTool, agent, variant, reason, setBy and expiresAtIso';
const NOT_PLAIN = 'Seat override must be a plain object';
const notText = "Seat override field 'seatTool' must be text";
const unknownTool = 'Seat override declares an unknown seat tool';
const invalidTools: readonly unknown[] = ['bash', '', 'AGY', null, 42, 'a'.repeat(16_385)];

function throwingGetter() {
  const calls = { count: 0 };
  const value = Object.defineProperty({ ...override }, 'seatTool', {
    enumerable: true,
    get: () => {
      calls.count += 1;
      throw new Error('getter ran');
    },
  });
  return { value, calls };
}

function throwingProxy(): object {
  const trap = () => {
    throw new Error('trap ran');
  };
  return new Proxy({ ...override }, { ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap });
}

function revokedProxy(): object {
  const revocable = Proxy.revocable({ ...override }, {});
  revocable.revoke();
  return revocable.proxy;
}

const ownProto = (): object => ({ ...override, ...(JSON.parse('{"__proto__":{}}') as object) });
const sparse = (): unknown[] => Object.assign(new Array<unknown>(2), { 1: 'agy' });
const enormous = { 0: 'agy', length: Number.MAX_SAFE_INTEGER };

const read = (seatOverride: unknown) => readAttemptRecord({ ...attempt, seatOverride });

describe('seat tool on seat overrides', () => {
  it('readAttemptRecord accepts valid seatOverride.seatTool and omits it when absent', () => {
    for (const seatTool of ['opencode', 'agy']) {
      const result = read({ ...override, seatTool });
      expect(result.ok && result.record.seatOverride).toStrictEqual({ ...override, seatTool });
      expect(readStoredSeatOverride({ ...override, seatTool })).toStrictEqual({
        ok: true,
        override: { ...override, seatTool },
      });
    }
    const absent = read(override);
    expect(absent.ok && absent.record.seatOverride).toStrictEqual(override);
    expect(readStoredSeatOverride(null)).toStrictEqual({ ok: true, override: null });
  });

  it('readAttemptRecord refuses invalid and hostile seatOverride.seatTool values', () => {
    const getter = throwingGetter();
    const hostile: unknown[] = [
      ...invalidTools.map((seatTool) => ({ ...override, seatTool })),
      getter.value,
      throwingProxy(),
      revokedProxy(),
      sparse(),
      enormous,
      ownProto(),
    ];
    for (const seatOverride of hostile) {
      expect(read(seatOverride)).toStrictEqual({ ok: false, reason: 'malformed' });
      expect(readStoredSeatOverride(seatOverride)).toStrictEqual({ ok: false });
    }
    expect(readStoredSeatOverride(undefined)).toStrictEqual({ ok: false });
    expect(readAttemptRecord(null)).toStrictEqual({ ok: false, reason: 'malformed' });
    expect(readAttemptRecord(undefined)).toStrictEqual({ ok: false, reason: 'malformed' });
    expect(getter.calls.count).toBe(0);
  });

  it('readRequestedSeatOverride accepts valid seatTool and refuses invalid or hostile overrides', () => {
    for (const seatTool of ['opencode', 'agy']) {
      expect(readRequestedSeatOverride({ ...override, seatTool })).toStrictEqual({
        ok: true,
        override: { ...override, seatTool },
      });
    }
    expect(readRequestedSeatOverride({ ...override, seatTool: undefined })).toStrictEqual({
      ok: true,
      override,
    });
    expect(readRequestedSeatOverride(null)).toStrictEqual({ ok: true, override: undefined });
    expect(readRequestedSeatOverride(undefined)).toStrictEqual({ ok: true, override: undefined });

    const getter = throwingGetter();
    const refusals: [unknown, string][] = [
      [{ ...override, seatTool: 'bash' }, unknownTool],
      [{ ...override, seatTool: '' }, unknownTool],
      [{ ...override, seatTool: 'AGY' }, unknownTool],
      [{ ...override, seatTool: 'a'.repeat(16_385) }, unknownTool],
      [{ ...override, seatTool: 42 }, notText],
      [{ ...override, seatTool: null }, notText],
      [{ ...override, extra: 'x' }, UNDECLARED],
      [{ ...override, constructor: 'x' }, UNDECLARED],
      [{ ...override, prototype: 'x' }, UNDECLARED],
      [ownProto(), UNDECLARED],
      [enormous, UNDECLARED],
      [getter.value, "Seat override field 'seatTool' must be a plain data value"],
      [throwingProxy(), 'Seat override cannot be read'],
      [revokedProxy(), 'Seat override cannot be read'],
      [sparse(), NOT_PLAIN],
    ];
    for (const [value, reason] of refusals) {
      expect(readRequestedSeatOverride(value)).toStrictEqual({ ok: false, reason });
    }
    expect(getter.calls.count).toBe(0);
  });
});

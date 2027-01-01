import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_RECORDS,
  readStopWhenRecord,
  readStoredStopWhenRecord,
} from '../stop-when-records.js';

function validDriverRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'stop-1',
    target: { kind: 'driver' },
    condition: {
      kind: 'pr-merged',
      repository: { owner: 'fleet', repo: 'v2' },
      pullRequest: 42,
    },
    state: 'pending',
    createdAtIso: '2026-12-31T10:00:00.000Z',
    firedAtIso: null,
    ...over,
  };
}

function validRunRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return validDriverRecord({
    id: 'stop_run.2',
    target: { kind: 'run', runId: 'run-abc_1' },
    ...over,
  });
}

function withNested(
  base: Record<string, unknown>,
  key: 'target' | 'condition' | 'repository',
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (key === 'repository') {
    const condition = base.condition as Record<string, unknown>;
    const repository = condition.repository as Record<string, unknown>;
    return {
      ...base,
      condition: { ...condition, repository: { ...repository, ...patch } },
    };
  }
  return { ...base, [key]: { ...(base[key] as Record<string, unknown>), ...patch } };
}

describe('StopWhen record validation', () => {
  it('accepts valid driver and run StopWhen records and rejects invalid targets, conditions, and timestamps', () => {
    expect(MAX_STOP_WHEN_RECORDS).toBe(500);

    const driver = readStopWhenRecord(validDriverRecord());
    expect(driver.ok).toBe(true);
    if (driver.ok) {
      expect(driver.record.target).toEqual({ kind: 'driver' });
      expect(driver.record.state).toBe('pending');
      expect(driver.record.firedAtIso).toBeNull();
    }

    const run = readStopWhenRecord(validRunRecord());
    expect(run.ok).toBe(true);
    if (run.ok) {
      expect(run.record.target).toEqual({ kind: 'run', runId: 'run-abc_1' });
    }

    const fired = readStopWhenRecord(
      validDriverRecord({ state: 'fired', firedAtIso: '2026-12-31T11:00:00+02:00' }),
    );
    expect(fired.ok).toBe(true);

    const cancelled = readStopWhenRecord(validRunRecord({ state: 'cancelled' }));
    expect(cancelled.ok).toBe(true);

    const invalidInputs: unknown[] = [
      null,
      undefined,
      'record',
      42,
      [],
      [validDriverRecord()],
      {},
      validDriverRecord({ version: 2 }),
      validDriverRecord({ version: '1' }),
      validDriverRecord({ id: '' }),
      validDriverRecord({ id: '-leading' }),
      validDriverRecord({ id: 'a b' }),
      validDriverRecord({ id: 'x'.repeat(129) }),
      validDriverRecord({ extra: true }),
      validDriverRecord({ target: { kind: 'unknown' } }),
      validDriverRecord({ target: { kind: 'driver', runId: 'run-1' } }),
      validDriverRecord({ target: { kind: 'run' } }),
      validDriverRecord({ target: { kind: 'run', runId: '' } }),
      validDriverRecord({ target: { kind: 'run', runId: 'bad id' } }),
      validDriverRecord({ target: { kind: 'run', runId: 'run-1', extra: 1 } }),
      validDriverRecord({ target: [] }),
      validDriverRecord({ target: null }),
      withNested(validDriverRecord(), 'condition', { kind: 'pr-closed' }),
      withNested(validDriverRecord(), 'condition', { pullRequest: 0 }),
      withNested(validDriverRecord(), 'condition', { pullRequest: -1 }),
      withNested(validDriverRecord(), 'condition', { pullRequest: 1.5 }),
      withNested(validDriverRecord(), 'condition', { pullRequest: '42' }),
      withNested(validDriverRecord(), 'condition', { pullRequest: Number.MAX_SAFE_INTEGER + 1 }),
      withNested(validDriverRecord(), 'condition', { extra: 1 }),
      withNested(withNested(validDriverRecord(), 'condition', {}), 'repository', { owner: '' }),
      withNested(withNested(validDriverRecord(), 'condition', {}), 'repository', { owner: 'bad owner' }),
      withNested(withNested(validDriverRecord(), 'condition', {}), 'repository', { repo: 'r'.repeat(101) }),
      withNested(withNested(validDriverRecord(), 'condition', {}), 'repository', { extra: 'x' }),
      validDriverRecord({ state: 'other' }),
      validDriverRecord({ createdAtIso: '2026-12-31T10:00:00' }),
      validDriverRecord({ createdAtIso: '2026-02-31T10:00:00.000Z' }),
      validDriverRecord({ createdAtIso: 'not-a-time' }),
      validDriverRecord({ state: 'fired', firedAtIso: null }),
      validDriverRecord({ state: 'fired', firedAtIso: '2026-12-31T10:00:00' }),
      validDriverRecord({ state: 'pending', firedAtIso: '2026-12-31T10:00:00.000Z' }),
      validDriverRecord({ state: 'cancelled', firedAtIso: '2026-12-31T10:00:00.000Z' }),
    ];
    for (const input of invalidInputs) {
      const result = readStopWhenRecord(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe('string');
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }

    const missingKey = validDriverRecord();
    delete missingKey.firedAtIso;
    expect(readStopWhenRecord(missingKey).ok).toBe(false);

    const withGetter = validDriverRecord();
    Object.defineProperty(withGetter, 'id', {
      enumerable: true,
      get: () => 'stop-1',
    });
    expect(readStopWhenRecord(withGetter).ok).toBe(false);

    const withNestedGetter = withNested(validDriverRecord(), 'target', {});
    Object.defineProperty(withNestedGetter.target as object, 'kind', {
      enumerable: true,
      get: () => 'driver',
    });
    expect(readStopWhenRecord(withNestedGetter).ok).toBe(false);

    const reserved = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(readStopWhenRecord(reserved).ok).toBe(false);
    const constructorRecord = validDriverRecord();
    Object.defineProperty(constructorRecord, 'constructor', {
      value: 'x',
      enumerable: true,
    });
    expect(readStopWhenRecord(constructorRecord).ok).toBe(false);
    const prototypeRecord = validDriverRecord();
    Object.defineProperty(prototypeRecord, 'prototype', {
      value: 'x',
      enumerable: true,
    });
    expect(readStopWhenRecord(prototypeRecord).ok).toBe(false);

    const hostile = new Proxy(validDriverRecord(), {
      ownKeys: () => {
        throw new Error('hostile');
      },
    });
    expect(readStopWhenRecord(hostile).ok).toBe(false);
  });

  it('accepts legacy records without claimedAtIso and validates an optional claimedAtIso', () => {
    expect(DEFAULT_STOP_WHEN_CLAIM_TTL_MS).toBe(5 * 60_000);
    expect(MAX_STOP_WHEN_CLAIM_TTL_MS).toBe(24 * 60 * 60_000);

    const legacy = validDriverRecord();
    expect(Object.hasOwn(legacy, 'claimedAtIso')).toBe(false);
    const legacyRead = readStopWhenRecord(legacy);
    expect(legacyRead.ok).toBe(true);
    if (legacyRead.ok) {
      expect(Object.hasOwn(legacyRead.record, 'claimedAtIso')).toBe(false);
    }

    const nullClaim = readStopWhenRecord(validDriverRecord({ claimedAtIso: null }));
    expect(nullClaim.ok).toBe(true);
    if (nullClaim.ok) {
      expect(nullClaim.record.claimedAtIso).toBeNull();
    }

    const zonedClaim = readStopWhenRecord(
      validDriverRecord({ claimedAtIso: '2026-12-31T11:00:00+02:00' }),
    );
    expect(zonedClaim.ok).toBe(true);
    if (zonedClaim.ok) {
      expect(zonedClaim.record.claimedAtIso).toBe('2026-12-31T11:00:00+02:00');
      // The record holds exactly the seven required fields and the optional
      // claim time: the window a claim holds is not part of the record.
      expect(Object.keys(zonedClaim.record).sort()).toEqual([
        'claimedAtIso',
        'condition',
        'createdAtIso',
        'firedAtIso',
        'id',
        'state',
        'target',
        'version',
      ]);
    }

    const invalidClaims: unknown[] = [
      '2026-12-31T10:00:00',
      'not-a-time',
      '2026-02-31T10:00:00.000Z',
      '',
      0,
      12345,
      true,
      {},
      [],
      undefined,
    ];
    for (const claimedAtIso of invalidClaims) {
      const result = readStopWhenRecord(validDriverRecord({ claimedAtIso }));
      expect(result.ok).toBe(false);
    }

    // A ninth key is refused, whatever it holds: a claim window never rides in
    // the record, and a window that ends before the claim starts is no window
    // at all.
    const extraKeys: unknown[] = [
      validDriverRecord({ claimExpiresAtIso: '2026-12-31T10:05:00.000Z' }),
      validDriverRecord({
        claimedAtIso: '2026-12-31T10:00:00.000Z',
        claimExpiresAtIso: '2026-12-31T10:05:00.000Z',
      }),
      validDriverRecord({
        claimedAtIso: '2026-12-31T10:00:00.000Z',
        claimExpiresAtIso: '2026-12-31T09:00:00.000Z',
      }),
      validDriverRecord({ claimedAtIso: null, claimExpiresAtIso: '2026-12-31T10:05:00.000Z' }),
    ];
    for (const input of extraKeys) {
      expect(readStopWhenRecord(input).ok).toBe(false);
    }
  });

  it('refuses dot repository parts in owner or repo', () => {
    for (const key of ['owner', 'repo']) {
      // The same record with a dot inside the name is valid, so only the dot rule can refuse below.
      const control = readStopWhenRecord(withNested(validDriverRecord(), 'repository', { [key]: 'a.b' }));
      expect(control.ok).toBe(true);
      for (const part of ['.', '..']) {
        const input = withNested(validDriverRecord(), 'repository', { [key]: part });
        expect(readStopWhenRecord(input)).toEqual({ ok: false, reason: 'StopWhen condition is invalid' });
        expect(readStoredStopWhenRecord(input).ok).toBe(true);
      }
    }
  });
});

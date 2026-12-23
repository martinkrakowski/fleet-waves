import { describe, expect, it } from 'vitest';

import type { AttemptRecord, AttemptUsageRecord } from './execution-records.js';
import { readAttemptRecord } from './execution-record-readers.js';
import { buildLaneUsageLogRow, parseLaneUsageLogRow } from './lane-usage-log.js';

const BASE_COMMIT = 'a'.repeat(40);
const NOW_ISO = '2026-12-19T00:00:00.000Z';

function agyUsage(overrides: Partial<AttemptUsageRecord> = {}): AttemptUsageRecord {
  return {
    source: 'agy-run',
    readAtIso: NOW_ISO,
    sessionId: 'agy-att-1',
    steps: null,
    wallSeconds: 3.5,
    runnerMinutes: 1,
    tokensInput: null,
    tokensOutput: null,
    tokensReasoning: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    tokensTotal: 120,
    costUsd: null,
    model: null,
    agent: null,
    reason: null,
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    schemaVersion: 1,
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/att-1',
    baseCommit: BASE_COMMIT,
    state: 'running',
    revision: 0,
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: 'agy-att-1',
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'agy',
      remotePort: null,
      host: null,
      agent: null,
      model: 'gemini-3.1-pro',
      variant: null,
    },
    usage: agyUsage(),
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

describe('agy-run usage records', () => {
  it('agyRunUsage and an agy-run usage record round-trip', () => {
    const read = readAttemptRecord(
      makeAttempt({
        agyRunUsage: { tokensTotal: 120, wallSeconds: 3.5 },
      }),
    );

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.record.agyRunUsage).toEqual({ tokensTotal: 120, wallSeconds: 3.5 });
    expect(read.record.usage?.source).toBe('agy-run');
    expect(read.record.usage?.tokensTotal).toBe(120);

    for (const measurement of [
      { tokensTotal: null, wallSeconds: null },
      { tokensTotal: 120, wallSeconds: null },
      { tokensTotal: null, wallSeconds: 3.5 },
    ]) {
      const withNull = readAttemptRecord(makeAttempt({ agyRunUsage: measurement }));
      expect(withNull.ok).toBe(true);
      if (withNull.ok) expect(withNull.record.agyRunUsage).toStrictEqual(measurement);
    }

    const invalidTotal = readAttemptRecord(
      makeAttempt({ usage: agyUsage({ tokensTotal: -1 }) }),
    );
    expect(invalidTotal.ok).toBe(true);
    if (invalidTotal.ok) expect(invalidTotal.record.usage).not.toHaveProperty('tokensTotal');

    for (const total of [Number.NaN, Number.POSITIVE_INFINITY, '120', null]) {
      const read = readAttemptRecord(makeAttempt({ usage: agyUsage({ tokensTotal: total as never }) }));
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.record.usage).not.toHaveProperty('tokensTotal');
    }

    const unknownSource = makeAttempt({
      usage: agyUsage({ source: 'unknown-source' as AttemptUsageRecord['source'] }),
    });
    expect(readAttemptRecord(unknownSource).ok).toBe(false);
  });

  it('malformed agyRunUsage reads as absent', () => {
    const notRecords: unknown[] = [
      null,
      'agy',
      42,
      true,
      [],
      [12, 4],
      { length: 2, 0: 12, 1: 4 },
      { length: 0, tokensTotal: 12, wallSeconds: 4 },
    ];
    for (const value of notRecords) {
      const read = readAttemptRecord(makeAttempt({ agyRunUsage: value as never }));
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.record).not.toHaveProperty('agyRunUsage');
    }

    const missing = readAttemptRecord(makeAttempt());
    expect(missing.ok).toBe(true);
    if (missing.ok) expect(missing.record).not.toHaveProperty('agyRunUsage');

    for (const value of ['12', -1, Number.POSITIVE_INFINITY, Number.NaN, {}, undefined]) {
      const read = readAttemptRecord(
        makeAttempt({ agyRunUsage: { tokensTotal: value, wallSeconds: value } as never }),
      );
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.agyRunUsage).toEqual({ tokensTotal: null, wallSeconds: null });
      }
    }

    const reserved = JSON.parse(
      '{"tokensTotal":12,"wallSeconds":4,"extra":1,"__proto__":{"a":1},"constructor":2,"prototype":3}',
    ) as never;
    const extraRead = readAttemptRecord(makeAttempt({ agyRunUsage: reserved }));
    expect(extraRead.ok).toBe(true);
    if (!extraRead.ok) return;
    const copied = extraRead.record.agyRunUsage;
    expect(copied).toEqual({ tokensTotal: 12, wallSeconds: 4 });
    expect(Reflect.ownKeys(copied ?? {}).sort()).toEqual(['tokensTotal', 'wallSeconds']);
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
  });

  it('an agy-run source row is accepted', () => {
    const row = buildLaneUsageLogRow({
      attempt: makeAttempt(),
      nowIso: NOW_ISO,
    });

    expect(row).not.toBeNull();
    expect(row?.source).toBe('agy-run');
    expect(row?.wallSeconds).toBe(3.5);
    expect(row).not.toHaveProperty('tokensTotal');
    expect(parseLaneUsageLogRow(row)).not.toBeNull();

    for (const source of ['agy_run', 'AGY-RUN', 'agy-run\n']) {
      expect(parseLaneUsageLogRow({ ...row!, source })).toBeNull();
    }
  });
});

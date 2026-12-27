import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AttemptRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  type AttemptRecord,
  type AttemptUsageRecord,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
  type LaneRunStateValue,
} from '@fleet/work-execution';

import type { CliIo } from '../index.js';
import { trialCommand } from '../trial.js';

interface RunResult {
  readonly code: number;
  readonly json: Record<string, unknown> | undefined;
}

interface StoreRows {
  readonly attempts: readonly AttemptRecord[];
  readonly runs: readonly LaneRunRecord[];
  readonly conduct: readonly LaneRunJournalEntryRecord[];
}

async function run(argv: readonly string[], stateDir: string): Promise<RunResult> {
  let out = '';
  const io: CliIo = {
    stdout: (text) => { out += text; },
    stderr: () => undefined,
  };
  const code = await trialCommand(argv, io, { stateDir });
  return { code, json: out.trim() === '' ? undefined : JSON.parse(out.trim()) as Record<string, unknown> };
}

/** A ULID-shaped id: 26 characters whose first is below eight. */
function ulid(seed: number): string {
  return `01HZX${String(seed).padStart(21, '0')}`;
}

function runId(seed: number): string {
  return `run-${ulid(seed)}`;
}

function usage(costUsd: number): AttemptUsageRecord {
  return {
    source: 'opencode-db',
    readAtIso: '2026-12-01T11:00:00.000Z',
    sessionId: null,
    steps: 3,
    wallSeconds: 600,
    tokensInput: 100,
    tokensOutput: 50,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    costUsd,
    model: null,
    agent: null,
    reason: null,
  };
}

function attempt(
  id: string,
  workOrderId: string,
  overrides: Partial<AttemptRecord> = {},
): AttemptRecord {
  return {
    id,
    workOrderId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/worktrees/one',
    baseCommit: 'a'.repeat(40),
    state: 'collected',
    outcome: 'done',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-12-01T10:00:00.000Z',
    updatedAtIso: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function laneRun(
  id: string,
  workOrderId: string,
  overrides: Partial<LaneRunRecord> = {},
): LaneRunRecord {
  return {
    version: 1,
    runId: id,
    workOrderId,
    tier: 1,
    seatPlanRef: 'b'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-revision-1',
    ...overrides,
  };
}

function conduct(
  id: string,
  state: LaneRunStateValue,
  recordedAtIso: string,
  entryId: string,
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'conduct',
    key: null,
    runId: id,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  };
}

/** Write the rows into the state directory's own stores, so the report reads what a lane wrote. */
async function seedStores(stateDir: string, rows: StoreRows): Promise<void> {
  const attempts = new AttemptRepositoryAdapter({ stateDir });
  for (const record of rows.attempts) {
    await attempts.saveAttempt(record);
  }
  const runs = new LaneRunRepositoryAdapter({ stateDir });
  for (const record of rows.runs) {
    expect((await runs.create(record)).outcome).toBe('saved');
  }
  const journal = new LaneRunJournalAdapter({ stateDir });
  for (const entry of rows.conduct) {
    expect((await journal.append(entry)).outcome).toBe('appended');
  }
}

async function assignWorkOrder(stateDir: string, trial: string, arms: string, workOrder: string): Promise<void> {
  const result = await run(['assign', '--trial', trial, '--arms', arms, '--work-order', workOrder], stateDir);
  expect(result.code).toBe(0);
}

function armsOf(result: RunResult): readonly Record<string, unknown>[] {
  return result.json?.['arms'] as readonly Record<string, unknown>[];
}

describe('trial report', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fleet-trial-report-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('summarises each arm', async () => {
    await assignWorkOrder(dir, 'alpha', 'a,b', 'wo-1');
    await assignWorkOrder(dir, 'alpha', 'a,b', 'wo-2');
    await seedStores(dir, {
      attempts: [
        attempt('attempt-1', 'wo-1', { usage: usage(0.5) }),
        attempt('attempt-2', 'wo-1', {
          kind: 'fix',
          fixNumber: 1,
          priorAttemptId: 'attempt-1',
          createdAtIso: '2026-12-01T10:30:00.000Z',
          updatedAtIso: '2026-12-01T10:30:00.000Z',
          usage: usage(0.25),
        }),
        attempt('attempt-3', 'wo-2', { usage: usage(1) }),
      ],
      runs: [laneRun(runId(1), 'wo-1'), laneRun(runId(2), 'wo-2', { parkCount: 2 })],
      conduct: [
        conduct(runId(1), 'merged', '2026-12-01T11:00:00.000Z', ulid(11)),
        conduct(runId(2), 'merged', '2026-12-01T12:00:00.000Z', ulid(12)),
      ],
    });

    const result = await run(['report', '--trial', 'alpha'], dir);

    expect(result.code).toBe(0);
    expect(result.json?.['outcome']).toBe('reported');
    expect(result.json?.['trial']).toBe('alpha');
    expect(armsOf(result)).toEqual([
      {
        arm: 'a',
        units: 1,
        merged: 1,
        mergeRate: 1,
        fixAttemptsPerMergedUnit: 1,
        totalMeasuredCostUsd: 0.75,
        costPerMergedUnitUsd: 0.75,
        meanMinutesToMerge: 60,
        parks: 0,
      },
      {
        arm: 'b',
        units: 1,
        merged: 1,
        mergeRate: 1,
        fixAttemptsPerMergedUnit: 0,
        totalMeasuredCostUsd: 1,
        costPerMergedUnitUsd: 1,
        meanMinutesToMerge: 120,
        parks: 2,
      },
    ]);
  });

  it('an unmeasured cost makes the total unknown', async () => {
    await assignWorkOrder(dir, 'beta', 'a', 'wo-3');
    await seedStores(dir, {
      attempts: [
        attempt('attempt-4', 'wo-3', { usage: usage(0.5) }),
        attempt('attempt-5', 'wo-3', { usage: null }),
      ],
      runs: [laneRun(runId(3), 'wo-3')],
      conduct: [conduct(runId(3), 'merged', '2026-12-01T11:00:00.000Z', ulid(13))],
    });

    const result = await run(['report', '--trial', 'beta'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toEqual({
      arm: 'a',
      units: 1,
      merged: 1,
      mergeRate: 1,
      fixAttemptsPerMergedUnit: 0,
      totalMeasuredCostUsd: 'unknown',
      costPerMergedUnitUsd: 'unknown',
      meanMinutesToMerge: 60,
      parks: 0,
    });
  });

  it('an arm with no merged unit has no cost per unit', async () => {
    await assignWorkOrder(dir, 'gamma', 'a,b', 'wo-4');
    await assignWorkOrder(dir, 'gamma', 'a,b', 'wo-5');
    await seedStores(dir, {
      attempts: [
        attempt('attempt-6', 'wo-4', { usage: usage(2) }),
        attempt('attempt-7', 'wo-5', { usage: usage(4) }),
      ],
      runs: [laneRun(runId(4), 'wo-4'), laneRun(runId(5), 'wo-5')],
      conduct: [
        conduct(runId(4), 'stopped', '2026-12-01T11:00:00.000Z', ulid(14)),
        conduct(runId(5), 'merged', '2026-12-01T11:00:00.000Z', ulid(15)),
      ],
    });

    const result = await run(['report', '--trial', 'gamma'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toEqual({
      arm: 'a',
      units: 1,
      merged: 0,
      mergeRate: 0,
      fixAttemptsPerMergedUnit: 'unknown',
      totalMeasuredCostUsd: 2,
      costPerMergedUnitUsd: 'unknown',
      meanMinutesToMerge: 'unknown',
      parks: 0,
    });
    expect(armsOf(result)[1]).toMatchObject({
      arm: 'b',
      units: 1,
      merged: 1,
      mergeRate: 1,
      fixAttemptsPerMergedUnit: 0,
      totalMeasuredCostUsd: 4,
      costPerMergedUnitUsd: 4,
      meanMinutesToMerge: 60,
      parks: 0,
    });
  });

  it('the last appended conduct entry decides the run state when timestamps skew', async () => {
    await assignWorkOrder(dir, 'epsilon', 'a', 'wo-7');
    await seedStores(dir, {
      attempts: [attempt('attempt-9', 'wo-7', { usage: usage(1) })],
      runs: [laneRun(runId(7), 'wo-7')],
      conduct: [
        conduct(runId(7), 'merged', '2026-12-01T12:00:00.000Z', ulid(17)),
        conduct(runId(7), 'stopped', '2026-12-01T11:00:00.000Z', ulid(18)),
      ],
    });

    const result = await run(['report', '--trial', 'epsilon'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toMatchObject({
      arm: 'a',
      units: 1,
      merged: 0,
      mergeRate: 0,
      meanMinutesToMerge: 'unknown',
    });
  });

  it('a merged unit without a measurable span makes the mean unknown', async () => {
    await assignWorkOrder(dir, 'zeta', 'a', 'wo-8');
    await assignWorkOrder(dir, 'zeta', 'a', 'wo-9');
    await seedStores(dir, {
      attempts: [attempt('attempt-10', 'wo-8', { usage: usage(0.5) })],
      runs: [laneRun(runId(8), 'wo-8'), laneRun(runId(9), 'wo-9')],
      conduct: [
        conduct(runId(8), 'merged', '2026-12-01T11:00:00.000Z', ulid(21)),
        conduct(runId(9), 'merged', '2026-12-01T12:00:00.000Z', ulid(22)),
      ],
    });

    const result = await run(['report', '--trial', 'zeta'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toMatchObject({
      arm: 'a',
      units: 2,
      merged: 2,
      mergeRate: 1,
      meanMinutesToMerge: 'unknown',
    });
  });

  it('a merged unit without any attempt makes the cost and the fix attempts unknown', async () => {
    await assignWorkOrder(dir, 'theta', 'a', 'wo-11');
    await assignWorkOrder(dir, 'theta', 'a', 'wo-12');
    await seedStores(dir, {
      attempts: [attempt('attempt-12', 'wo-11', { usage: usage(0.5) })],
      runs: [laneRun(runId(11), 'wo-11'), laneRun(runId(12), 'wo-12')],
      conduct: [
        conduct(runId(11), 'merged', '2026-12-01T11:00:00.000Z', ulid(24)),
        conduct(runId(12), 'merged', '2026-12-01T12:00:00.000Z', ulid(25)),
      ],
    });

    const result = await run(['report', '--trial', 'theta'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toEqual({
      arm: 'a',
      units: 2,
      merged: 2,
      mergeRate: 1,
      fixAttemptsPerMergedUnit: 'unknown',
      totalMeasuredCostUsd: 'unknown',
      costPerMergedUnitUsd: 'unknown',
      meanMinutesToMerge: 'unknown',
      parks: 0,
    });
  });

  it('a unit that has not started adds a cost of 0', async () => {
    await assignWorkOrder(dir, 'iota', 'a,b', 'wo-13');
    await assignWorkOrder(dir, 'iota', 'a,b', 'wo-14');
    await assignWorkOrder(dir, 'iota', 'a,b', 'wo-15');
    await seedStores(dir, {
      attempts: [attempt('attempt-13', 'wo-13', { usage: usage(0.5) })],
      runs: [laneRun(runId(13), 'wo-13')],
      conduct: [conduct(runId(13), 'merged', '2026-12-01T11:00:00.000Z', ulid(26))],
    });

    const result = await run(['report', '--trial', 'iota'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toMatchObject({
      arm: 'a',
      units: 2,
      merged: 1,
      fixAttemptsPerMergedUnit: 0,
      totalMeasuredCostUsd: 0.5,
      costPerMergedUnitUsd: 0.5,
      meanMinutesToMerge: 60,
    });
    expect(armsOf(result)[1]).toMatchObject({
      arm: 'b',
      units: 1,
      merged: 0,
      totalMeasuredCostUsd: 0,
      costPerMergedUnitUsd: 'unknown',
    });
  });

  it('an attempt time that does not parse makes the mean unknown', async () => {
    await assignWorkOrder(dir, 'kappa', 'a', 'wo-16');
    await assignWorkOrder(dir, 'kappa', 'a', 'wo-17');
    await seedStores(dir, {
      attempts: [
        attempt('attempt-14', 'wo-16', { createdAtIso: 'not-a-time', usage: usage(0.5) }),
        attempt('attempt-15', 'wo-16', {
          kind: 'fix',
          fixNumber: 1,
          priorAttemptId: 'attempt-14',
          createdAtIso: '2026-12-01T10:30:00.000Z',
          usage: usage(0.25),
        }),
        attempt('attempt-16', 'wo-17', { usage: usage(1) }),
      ],
      runs: [laneRun(runId(16), 'wo-16'), laneRun(runId(17), 'wo-17')],
      conduct: [
        conduct(runId(16), 'merged', '2026-12-01T11:00:00.000Z', ulid(27)),
        conduct(runId(17), 'merged', '2026-12-01T11:00:00.000Z', ulid(28)),
      ],
    });

    const result = await run(['report', '--trial', 'kappa'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toMatchObject({
      merged: 2,
      fixAttemptsPerMergedUnit: 0.5,
      totalMeasuredCostUsd: 1.75,
      meanMinutesToMerge: 'unknown',
    });
  });

  it('a unit with several runs uses the merge time of the merged run and the parks of all runs', async () => {
    await assignWorkOrder(dir, 'lambda', 'a', 'wo-18');
    await seedStores(dir, {
      attempts: [
        attempt('attempt-17', 'wo-18', { usage: usage(0.5) }),
        attempt('attempt-18', 'wo-18', { createdAtIso: '2026-12-01T11:30:00.000Z', usage: usage(1) }),
      ],
      runs: [
        laneRun(runId(18), 'wo-18', { parkCount: 2 }),
        laneRun(runId(19), 'wo-18', { parkCount: 1 }),
      ],
      conduct: [
        conduct(runId(18), 'stopped', '2026-12-01T11:00:00.000Z', ulid(29)),
        conduct(runId(19), 'merged', '2026-12-01T12:00:00.000Z', ulid(30)),
      ],
    });

    const result = await run(['report', '--trial', 'lambda'], dir);

    expect(result.code).toBe(0);
    expect(armsOf(result)[0]).toMatchObject({
      units: 1,
      merged: 1,
      totalMeasuredCostUsd: 1.5,
      costPerMergedUnitUsd: 1.5,
      meanMinutesToMerge: 120,
      parks: 3,
    });
  });

  it('refuses when a stored attempt record does not read', async () => {
    await assignWorkOrder(dir, 'eta', 'a', 'wo-10');
    await seedStores(dir, {
      attempts: [attempt('attempt-11', 'wo-10', { usage: usage(1), worktreePath: '' })],
      runs: [laneRun(runId(10), 'wo-10')],
      conduct: [conduct(runId(10), 'merged', '2026-12-01T11:00:00.000Z', ulid(23))],
    });

    const result = await run(['report', '--trial', 'eta'], dir);

    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });
    expect(result.json).not.toHaveProperty('arms');
  });

  it('refuses when a store cannot be read', async () => {
    await assignWorkOrder(dir, 'delta', 'a', 'wo-6');
    await seedStores(dir, {
      attempts: [attempt('attempt-8', 'wo-6', { usage: usage(1) })],
      runs: [laneRun(runId(6), 'wo-6')],
      conduct: [conduct(runId(6), 'merged', '2026-12-01T11:00:00.000Z', ulid(16))],
    });
    const trialFile = join(dir, 'trials', 'delta.json');
    const before = await readFile(trialFile, 'utf8');

    for (const store of ['attempts.json', 'lane-runs.json']) {
      await writeFile(join(dir, store), '{');
      const result = await run(['report', '--trial', 'delta'], dir);
      expect(result.code).toBe(1);
      expect(result.json).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });
      expect(result.json).not.toHaveProperty('arms');
      expect(await readFile(trialFile, 'utf8')).toBe(before);
      await rm(join(dir, store));
    }
  });
});

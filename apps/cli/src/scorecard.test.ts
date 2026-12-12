// Lane CLIW1: `fleet-v2 scorecard append` and `scorecard compare` through the production composition.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, LaneRunJournalEntryRecord, LaneRunRecord, WorkOrderRecord } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from './composition.js';
import { exitCodeForResult, runCli, type CliIo } from './index.js';

const NOW = '2026-11-20T12:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000001';
const MISSING_RUN_ID = 'run-01JB0000000000000000000009';
const WORK_ORDER_ID = 'wo-scorecard-1';
const STOPPED_AT = '2026-11-10T12:00:00.000Z';

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'fleet-scorecard-cli-'));
  vi.stubEnv('FLEET_STATE_DIR', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(stateDir, { recursive: true, force: true });
});

function runtimeFor(dir: string = stateDir): FleetCliRuntime {
  return createFleetCliRuntime({ stateDir: dir, daemonNow: () => NOW });
}

interface CliRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly json: Record<string, unknown> | null;
}

async function run(runtime: FleetCliRuntime, argv: readonly string[]): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await runCli(argv, io, runtime);
  const text = out.join('');
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { code, out: text, err: err.join(''), json };
}

function laneRun(runId: string, workOrderId: string): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-scorecard-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
  } as LaneRunRecord;
}

function conduct(index: number, state: 'running' | 'stopped', recordedAtIso: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `01JB00000000000000000000${String(index).padStart(2, '0')}`,
    kind: 'conduct',
    key: null,
    runId: RUN_ID,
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

/** One stopped run with its work order, one attempt and a journal ending in `stopped`. */
async function seedStoppedRun(runtime: FleetCliRuntime, finish: boolean = true): Promise<void> {
  const workOrder = {
    id: WORK_ORDER_ID,
    projectId: 'project-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'fleet/v2',
    baseCommit: 'b'.repeat(40),
    ownedPaths: [],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'registered',
    revision: 1,
    createdAtIso: '2026-11-09T08:00:00.000Z',
    updatedAtIso: '2026-11-09T08:00:00.000Z',
  } as unknown as WorkOrderRecord;
  await runtime.execution.workOrderRepository.saveWorkOrder(workOrder);
  const attempt = {
    id: 'attempt-scorecard-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'dispatch',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/worktree/path',
    baseCommit: 'b'.repeat(40),
    state: 'ended',
    outcome: 'done',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: 'ses_example',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-11-09T08:10:00.000Z',
    updatedAtIso: '2026-11-10T11:00:00.000Z',
  } as unknown as AttemptRecord;
  await runtime.execution.attemptRepository.saveAttempt(attempt);
  expect((await runtime.conductor.laneRunRepository.create(laneRun(RUN_ID, WORK_ORDER_ID))).outcome).toBe('saved');
  const running = await runtime.conductor.laneRunJournal.append(conduct(1, 'running', '2026-11-09T09:00:00.000Z'));
  expect(running.outcome).toBe('appended');
  if (finish) {
    const stopped = await runtime.conductor.laneRunJournal.append(conduct(2, 'stopped', STOPPED_AT));
    expect(stopped.outcome).toBe('appended');
  }
}

const scorecardFile = (): string => join(stateDir, 'scorecard', 'scorecard.jsonl');
const SCORECARD_HEADER = '{"schemaVersion":1}\n';

function listStateDir(): string[] {
  return readdirSync(stateDir).sort();
}

/** A usage error exits 2, prints to stderr only, and writes nothing under the state directory. */
async function expectUsageError(runtime: FleetCliRuntime, argv: readonly string[]): Promise<void> {
  const before = listStateDir();
  const result = await run(runtime, argv);
  expect(result.code).toBe(2);
  expect(result.out).toBe('');
  expect(result.err.length).toBeGreaterThan(0);
  expect(existsSync(scorecardFile())).toBe(false);
  expect(listStateDir()).toEqual(before);
}

describe('fleet-v2 scorecard help and subcommand lookup', () => {
  it('lists scorecard append and compare in the top-level help and in scorecard --help', async () => {
    const runtime = runtimeFor();
    const top = await run(runtime, ['--help']);
    expect(top.code).toBe(0);
    expect(top.out).toContain('scorecard append --run-id <id> [--now-iso <iso>]');
    expect(top.out).toContain(
      'scorecard compare --split <date|iso> [--from <date|iso>] [--to <date|iso>] [--budget-ms <ms>]',
    );

    const help = await run(runtime, ['scorecard', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('append');
    expect(help.out).toContain('compare');
    expect(help.err).toBe('');
  });

  it('refuses unknown or missing scorecard subcommand with exit code 2 and prints scorecard help', async () => {
    const runtime = runtimeFor();
    for (const argv of [['scorecard'], ['scorecard', 'bogus'], ['scorecard', '--run-id', RUN_ID]]) {
      const result = await run(runtime, argv);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toContain('Subcommands: append, compare');
    }
    expect(existsSync(scorecardFile())).toBe(false);
  });
});

describe('fleet-v2 scorecard usage errors (exit 2, nothing written)', () => {
  it('refuses missing required --run-id on append with exit code 2 and no write', async () => {
    const runtime = runtimeFor();
    await expectUsageError(runtime, ['scorecard', 'append']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', '   ']);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', '{"runId":7}']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--now-iso']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--now-iso', ' ']);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}","nowIso":null}`]);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}","nowIso":12}`]);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}","nowIso":["x"]}`]);
  });

  it('refuses missing required --split on compare with exit code 2', async () => {
    const runtime = runtimeFor();
    await expectUsageError(runtime, ['scorecard', 'compare']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--split']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '  ']);
    for (const from of ['true', 'null', '5', '{}', '" "']) {
      await expectUsageError(runtime, ['scorecard', 'compare', '--json', `{"split":"2026-11-15","from":${from}}`]);
      await expectUsageError(runtime, ['scorecard', 'compare', '--json', `{"split":"2026-11-15","to":${from}}`]);
    }
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--from']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--to']);
  });

  it('refuses an option given twice on append and compare with exit code 2 and no partial write', async () => {
    const runtime = runtimeFor();
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--run-id', MISSING_RUN_ID]);
    await expectUsageError(runtime, ['scorecard', 'append', `--run-id=${RUN_ID}`, '--run-id', MISSING_RUN_ID]);
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--split', '2026-11-16']);
    await expectUsageError(runtime, [
      'scorecard', 'compare', '--split', '2026-11-15', '--budget-ms', '10', '--budget-ms', '20',
    ]);
  });

  it('refuses duplicate --state-dir or flag duplicated in --json with exit code 2', async () => {
    const runtime = runtimeFor();
    await expectUsageError(runtime, [
      'scorecard', 'append', '--run-id', RUN_ID, '--state-dir', stateDir, '--state-dir', stateDir,
    ]);
    await expectUsageError(runtime, [
      'scorecard', 'append', '--run-id', RUN_ID, `--state-dir=${stateDir}`, '--state-dir', stateDir,
    ]);
    await expectUsageError(runtime, [
      '--state-dir', stateDir, 'scorecard', 'append', '--run-id', RUN_ID, '--state-dir', stateDir,
    ]);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}"}`, '--json', '{}']);
    await expectUsageError(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}","runId":"${MISSING_RUN_ID}"}`]);
    await expectUsageError(runtime, [
      'scorecard', 'compare', '--json', '{"split":"2026-11-15","nested":{"a":1,"a":2},"split":"2026-11-16"}',
    ]);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--json', `{"runId":"${RUN_ID}"}`]);
    await expectUsageError(runtime, ['scorecard', 'compare', '--json', '{"split":"2026-11-15"}', '--split', '2026-11-15']);
  });

  it('refuses an extra key inside --json before any store is touched', async () => {
    const runtime = runtimeFor();
    const result = await run(runtime, ['scorecard', 'append', '--json', `{"runId":"${RUN_ID}","nowIso":"a","x":1}`]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('Unknown option for scorecard append: x.');
  });

  it('refuses a __proto__ key inside --json as an unknown option without polluting Object.prototype', async () => {
    const runtime = runtimeFor();
    const before = JSON.stringify(Object.getOwnPropertyDescriptor(Object.prototype, '__proto__'));
    const result = await run(runtime, ['scorecard', 'append', '--json', `{"__proto__":{"runId":"${RUN_ID}"}}`]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('Unknown option for scorecard append: __proto__.');
    expect(existsSync(scorecardFile())).toBe(false);
    expect(JSON.stringify(Object.getOwnPropertyDescriptor(Object.prototype, '__proto__'))).toBe(before);
    expect(({} as Record<string, unknown>)['runId']).toBeUndefined();
  });

  it('refuses malformed --json payload with exit code 2 and no write', async () => {
    const runtime = runtimeFor();
    for (const raw of ['{bad', '[]', 'null', '123', '"text"', '']) {
      await expectUsageError(runtime, ['scorecard', 'append', '--json', raw]);
      await expectUsageError(runtime, ['scorecard', 'compare', '--json', raw]);
    }
    await expectUsageError(runtime, ['scorecard', 'append', '--json']);
  });

  it('refuses non-integer --budget-ms and unknown flags with exit code 2', async () => {
    const runtime = runtimeFor();
    for (const budget of ['abc', '1000ms', '1.5', '1e3', '0x10', '']) {
      await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--budget-ms', budget]);
    }
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--budget-ms']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--json', '{"split":"2026-11-15","budgetMs":true}']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--json', '{"split":"2026-11-15","budgetMs":1.5}']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--json', '{"split":"2026-11-15","budgetMs":null}']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--foo', 'bar']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--file', 'x.jsonl']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--path', stateDir]);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--split', '2026-11-15']);
    await expectUsageError(runtime, ['scorecard', 'compare', '--split', '2026-11-15', '--run-id', RUN_ID]);
    await expectUsageError(runtime, ['scorecard', 'compare', '--json', '{"split":"2026-11-15","extra":1}']);
    await expectUsageError(runtime, ['scorecard', 'append', '--run-id', RUN_ID, 'stray']);
  });

  it('refuses a state-dir path that does not exist with exit code 2 and does not create directories', async () => {
    const runtime = runtimeFor();
    const missing = join(stateDir, 'does-not-exist');
    for (const argv of [
      ['scorecard', 'append', '--run-id', RUN_ID, '--state-dir', missing],
      ['scorecard', 'compare', '--split', '2026-11-15', '--state-dir', missing],
      ['scorecard', 'append', '--run-id', RUN_ID, `--state-dir=${join(missing, 'deeper')}`],
    ]) {
      const result = await run(runtime, argv);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).not.toContain(missing);
    }
    expect(existsSync(missing)).toBe(false);

    const aFile = join(stateDir, 'a-file');
    writeFileSync(aFile, 'x');
    const notDirectory = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--state-dir', aFile]);
    expect(notDirectory.code).toBe(2);
    expect(notDirectory.out).toBe('');
    expect(existsSync(join(aFile, 'scorecard'))).toBe(false);
    expect(existsSync(scorecardFile())).toBe(false);
  });
});

describe('fleet-v2 scorecard append', () => {
  it('appends a terminal run, then reports already-present, and compare classifies the row (all exit 0)', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime);

    const first = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--state-dir', stateDir]);
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({ outcome: 'appended', row: { runId: RUN_ID, workOrderId: WORK_ORDER_ID, finalState: 'stopped' } });
    expect(existsSync(scorecardFile())).toBe(true);
    const bytes = readFileSync(scorecardFile(), 'utf8');
    expect(bytes.startsWith(SCORECARD_HEADER)).toBe(true);
    expect(bytes.trim().split('\n')).toHaveLength(2);

    const again = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--now-iso', NOW]);
    expect(again.code).toBe(0);
    expect(again.json).toMatchObject({ outcome: 'already-present', row: { runId: RUN_ID } });
    expect(readFileSync(scorecardFile(), 'utf8')).toBe(bytes);

    const before = await run(runtime, ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(before.code).toBe(0);
    expect(before.json).toMatchObject({
      outcome: 'compared',
      scorecardAbsent: false,
      unknownRowCount: 0,
      before: { runCount: 1, stoppedRunCount: 1, byFirstPassModel: [{ model: null, runCount: 1, stoppedRunCount: 1 }] },
      after: { runCount: 0, byFirstPassModel: [] },
    });

    const after = await run(runtime, [
      'scorecard', 'compare', '--json', '{"split":"2026-11-01","from":"2026-10-01","to":"2026-12-01","budgetMs":"5000"}',
    ]);
    expect(after.code).toBe(0);
    expect(after.json).toMatchObject({ outcome: 'compared', unknownRowCount: 0, before: { runCount: 0 }, after: { runCount: 1 } });
  });

  it('compare on an empty state directory reports an absent scorecard with exit 0', async () => {
    const result = await run(runtimeFor(), ['scorecard', 'compare', '--split', '2026-11-15', '--state-dir', stateDir]);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ outcome: 'compared', scorecardAbsent: true, unknownRowCount: 0 });
    expect(existsSync(scorecardFile())).toBe(false);
  });

  it('returns exit code 1 with outcome refused (run-not-found) when run does not exist', async () => {
    const result = await run(runtimeFor(), ['scorecard', 'append', '--run-id', MISSING_RUN_ID]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'run-not-found' });
    expect(existsSync(scorecardFile())).toBe(false);
  });

  it('returns exit code 1 with outcome refused (run-not-terminal) when run is still running', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime, false);
    const result = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'run-not-terminal' });
    expect(existsSync(scorecardFile())).toBe(false);
  });

  it('returns exit code 1 with outcome refused (invalid-request) when nowIso is not a valid zoned ISO timestamp', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime);
    const result = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID, '--now-iso', 'yesterday']);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(existsSync(scorecardFile())).toBe(false);
  });

  it('returns exit code 1 with outcome refused (scorecard-unreadable) when scorecard.jsonl contains a malformed line', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime);
    mkdirSync(join(stateDir, 'scorecard'), { recursive: true });
    const damaged = `${SCORECARD_HEADER}{not json\n`;
    writeFileSync(scorecardFile(), damaged);
    const result = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'scorecard-unreadable' });
    expect(readFileSync(scorecardFile(), 'utf8')).toBe(damaged);
  });

  it('returns exit code 1 with outcome refused (stores-unreadable) when lane-runs.json is corrupt without quarantining', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime);
    writeFileSync(join(stateDir, 'lane-runs.json'), '{corrupt');
    const before = listStateDir();
    const result = await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });
    expect(readFileSync(join(stateDir, 'lane-runs.json'), 'utf8')).toBe('{corrupt');
    expect(listStateDir()).toEqual(before);
    expect(existsSync(scorecardFile())).toBe(false);
  });

  it('returns exit code 1 with outcome refused (duplicate-run) when existing row for runId differs from derived row', async () => {
    const base = runtimeFor();
    const stub = {
      ...base,
      execution: {
        ...base.execution,
        appendScorecard: { appendScorecard: async () => ({ outcome: 'refused', reason: 'duplicate-run' }) },
      },
    } as unknown as FleetCliRuntime;
    const result = await run(stub, ['scorecard', 'append', '--run-id', RUN_ID]);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'duplicate-run' });
    expect(existsSync(scorecardFile())).toBe(false);
  });
});

describe('fleet-v2 scorecard compare refusals and unknown states', () => {
  it('returns exit code 1 with outcome refused (invalid-request) when split is malformed or budgetMs is out of range', async () => {
    const runtime = runtimeFor();
    for (const args of [
      ['--split', 'not-a-date'],
      ['--split', '2026-13-45'],
      ['--split', '2026-11-15', '--from', 'nope'],
      ['--split', '2026-11-15', '--budget-ms', '0'],
      ['--split', '2026-11-15', '--budget-ms', '-5'],
      ['--split', '2026-11-15', '--budget-ms', '300001'],
    ]) {
      const result = await run(runtime, ['scorecard', 'compare', ...args]);
      expect(result.code).toBe(1);
      expect(result.json).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(existsSync(join(stateDir, 'scorecard'))).toBe(false);
  });

  it('returns exit code 1 with outcome refused (invalid-range) when from >= split or split > to', async () => {
    const runtime = runtimeFor();
    for (const args of [
      ['--split', '2026-11-15', '--from', '2026-11-15'],
      ['--split', '2026-11-15', '--from', '2026-11-16'],
      ['--split', '2026-11-15', '--to', '2026-11-14'],
    ]) {
      const result = await run(runtime, ['scorecard', 'compare', ...args]);
      expect(result.code).toBe(1);
      expect(result.json).toEqual({ outcome: 'refused', reason: 'invalid-range' });
    }
  });

  it('returns exit code 1 with outcome refused (scorecard-unreadable) when scorecard path is a directory', async () => {
    mkdirSync(scorecardFile(), { recursive: true });
    const result = await run(runtimeFor(), ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'scorecard-unreadable' });
  });

  it('returns exit code 1 when compare reports unknownRows (malformed line, non-object row, or missing run reference)', async () => {
    const runtime = runtimeFor();
    mkdirSync(join(stateDir, 'scorecard'), { recursive: true });

    writeFileSync(scorecardFile(), `${SCORECARD_HEADER}{not json\n`);
    const malformed = await run(runtime, ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(malformed.code).toBe(1);
    expect(malformed.json).toMatchObject({ outcome: 'compared', unknownRowCount: 1 });

    writeFileSync(scorecardFile(), `${SCORECARD_HEADER}[1,2]\n123\n`);
    const nonObject = await run(runtime, ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(nonObject.code).toBe(1);
    expect(nonObject.json).toMatchObject({ outcome: 'compared' });
    expect(nonObject.json?.unknownRowCount).toBeGreaterThan(0);

    rmSync(scorecardFile());
    await seedStoppedRun(runtime);
    expect((await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID])).code).toBe(0);
    rmSync(join(stateDir, 'lane-runs.json'));
    const missingRun = await run(runtime, ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(missingRun.code).toBe(1);
    expect(missingRun.json).toMatchObject({
      outcome: 'compared',
      unknownRowCount: 1,
      unknownRows: [{ kind: 'row', runId: RUN_ID, reason: 'run-not-found' }],
    });
  });

  it('returns exit code 1 when compare reports an unreadable store as an unknown row without quarantining', async () => {
    const runtime = runtimeFor();
    await seedStoppedRun(runtime);
    expect((await run(runtime, ['scorecard', 'append', '--run-id', RUN_ID])).code).toBe(0);
    writeFileSync(join(stateDir, 'work-orders.json'), '{corrupt');
    const before = listStateDir();
    const result = await run(runtime, ['scorecard', 'compare', '--split', '2026-11-15']);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ outcome: 'compared', unknownRowCount: 1 });
    expect(readFileSync(join(stateDir, 'work-orders.json'), 'utf8')).toBe('{corrupt');
    expect(listStateDir()).toEqual(before);
  });
});

describe('exitCodeForResult for scorecard', () => {
  const period = (unknownPullRequestCount: unknown): Record<string, unknown> => ({ ciCost: { unknownPullRequestCount } });
  const compared = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    outcome: 'compared',
    unknownRowCount: 0,
    before: period(0),
    after: period(0),
    ...overrides,
  });

  it('returns exit code 0 when append succeeds (appended and already-present) and when compare has zero unknown rows and zero unknown PR costs', () => {
    expect(exitCodeForResult({ outcome: 'appended', row: {} }, 'scorecard', 'append')).toBe(0);
    expect(exitCodeForResult({ outcome: 'already-present', row: {} }, 'scorecard', 'append')).toBe(0);
    expect(exitCodeForResult(compared(), 'scorecard', 'compare')).toBe(0);
  });

  it('returns exit code 1 for every refusal and never treats an unknown state as success', () => {
    for (const reason of [
      'invalid-request', 'run-not-found', 'run-not-terminal', 'stores-unreadable',
      'scorecard-unreadable', 'scorecard-locked', 'duplicate-run',
    ]) {
      expect(exitCodeForResult({ outcome: 'refused', reason }, 'scorecard', 'append')).toBe(1);
    }
    for (const reason of ['invalid-request', 'invalid-range', 'scorecard-unreadable', 'scorecard-too-large']) {
      expect(exitCodeForResult({ outcome: 'refused', reason }, 'scorecard', 'compare')).toBe(1);
    }
    expect(exitCodeForResult(compared({ unknownRowCount: 2 }), 'scorecard', 'compare')).toBe(1);
    expect(exitCodeForResult(compared({ before: period(1) }), 'scorecard', 'compare')).toBe(1);
    expect(exitCodeForResult(compared({ after: period(3) }), 'scorecard', 'compare')).toBe(1);
    expect(exitCodeForResult(compared({ unknownRowCount: undefined }), 'scorecard', 'compare')).toBe(1);
    expect(exitCodeForResult(compared({ after: {} }), 'scorecard', 'compare')).toBe(1);
    expect(exitCodeForResult({ outcome: 'something-new' }, 'scorecard', 'append')).toBe(1);
  });
});

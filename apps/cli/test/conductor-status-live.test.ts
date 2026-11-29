// `conductor status --live` — AB-SR1.
/**
 * The CLI's live-only status: `conductor status --live` lists only runs whose
 * journal-projected state is not terminal, the default `conductor status`
 * stdout is unchanged, and every misplaced `--live` is a usage error
 * (exit 2) with the conductor help on stderr.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  LaneRun,
  laneRunConductEntry,
  type LaneRunRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../src/composition.js';
import { CONDUCTOR_HELP } from '../src/conductor.js';
import { runCli } from '../src/index.js';
import type { CliIo } from '../src/index.js';

const NOW = '2026-10-27T10:00:00.000Z';

const BASE_RECORD = {
  version: 1,
  runId: 'run-01JB0000000000000000000000',
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

function runIdOf(index: number): string {
  return `run-01JB00000000000000000000${String(index).padStart(2, '0')}`;
}

function runRecord(index: number, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, runId: runIdOf(index), workOrderId: `wo-${index}`, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

async function runConductor(
  args: readonly string[],
  stateDir: string | undefined = undefined,
): Promise<{ code: number; stdout: string[]; stderr: string[]; runtime: FleetCliRuntime }> {
  const runtime = createFleetCliRuntime({ ...(stateDir === undefined ? {} : { stateDir }), runSubprocess: () => { throw new Error('must not dispatch'); } });
  const io = captureIo();
  const code = await runCli(
    ['conductor', ...args],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, ...(stateDir === undefined ? {} : { stateDir }) },
  );
  return { code, stdout: io.outLines, stderr: io.errLines, runtime };
}

/** Seed a mixed fixture: two terminal runs and one live run, each with its conduct entry. */
async function seedMixed(runtime: FleetCliRuntime): Promise<void> {
  const states = [
    { index: 0, state: 'stopped' as const },
    { index: 1, state: 'running' as const },
    { index: 2, state: 'merged' as const },
  ];
  for (const { index, state } of states) {
    const record = runRecord(index);
    expect(await runtime.conductor.laneRunRepository.create(record)).toMatchObject({ outcome: 'saved' });
    expect(
      await runtime.conductor.laneRunJournal.append(laneRunConductEntry(`01JB00000000000000000000${String(index).padStart(2, '0')}`, record.runId, state, NOW)),
    ).toMatchObject({ outcome: 'appended' });
  }
}

describe('conductor status --live', () => {
  it('prints only non-terminal runs and exits 0', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-v2-status-live-'));
    const { runtime } = await runConductor(['status'], stateDir);
    await seedMixed(runtime);
    const { code, stdout } = await runConductor(['status', '--live'], stateDir);
    expect(code).toBe(0);
    expect(stdout).toHaveLength(1);
    const document = JSON.parse(stdout[0]!) as { outcome: string; runs: { runId: string; state: string }[] };
    expect(document.outcome).toBe('listed');
    expect(document.runs.map((run) => run.state)).toEqual(['running']);
    expect(document.runs.map((run) => run.runId)).toEqual([runIdOf(1)]);
  });

  it('default status stdout is byte-for-byte identical on a mixed fixture', async () => {
    const first = mkdtempSync(join(tmpdir(), 'fleet-v2-status-live-a-'));
    const second = mkdtempSync(join(tmpdir(), 'fleet-v2-status-live-b-'));
    const seededA = await runConductor(['status'], first);
    await seedMixed(seededA.runtime);
    const seededB = await runConductor(['status'], second);
    await seedMixed(seededB.runtime);
    const a = await runConductor(['status'], first);
    const b = await runConductor(['status'], second);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.stdout).toEqual(b.stdout);
    // The default listing still carries the terminal runs the live view omits.
    const document = JSON.parse(a.stdout[0]!) as { runs: { runId: string; state: string }[] };
    expect(document.runs.map((run) => run.state)).toEqual(['stopped', 'running', 'merged']);
  });

  it('rejects invalid --live flag combinations with exit 2', async () => {
    for (const args of [
      ['status', '--live', runIdOf(1)],
      ['status', '--live', '--stalled'],
      ['status', '--live', '--live'],
      ['halt', '--live'],
    ]) {
      const result = await runConductor(args);
      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join('')).toContain('Usage: fleet-v2 conductor');
      expect(result.stderr.join('')).toContain(CONDUCTOR_HELP);
    }
  });

  it('status <runId> returns not-found and exits 1', async () => {
    const result = await runConductor(['status', 'run-01JB0000000000000000000009']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout[0]!)).toMatchObject({ outcome: 'not-found', runId: 'run-01JB0000000000000000000009' });
  });

  it('conductor --help mentions --live', async () => {
    const result = await runConductor(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout.join('')).toContain('--live');
  });
});

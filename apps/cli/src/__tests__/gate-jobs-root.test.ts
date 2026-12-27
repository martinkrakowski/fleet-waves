import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_RUNNER_ENV_ALLOWLIST,
  ExecutionJournalAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LocalExecutor,
  RUNNER_ENV_ALLOWLIST,
  allowListedChildEnv,
  buildAgyRunnerEnv,
  buildRunnerEnv,
} from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { CliUsageError } from '../commands/payload.js';
import { resolveGateJobsOptions } from '../gate-jobs-root.js';
import { sentinelCommand } from '../sentinel.js';

const createdDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-jobs-root-'));
  createdDirs.push(dir);
  return dir;
}

function captureIo(): { io: { stdout: (text: string) => void; stderr: (text: string) => void }; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) }, out, err };
}

function refusal(env: Record<string, unknown>, variable: string, forbidden: string): void {
  let thrown: unknown;
  try {
    resolveGateJobsOptions(env as Record<string, string | undefined>);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CliUsageError);
  const message = (thrown as Error).message;
  expect(message).toContain(variable);
  if (forbidden.length > 3) expect(message).not.toContain(forbidden);
}

describe('resolveGateJobsOptions', () => {
  it('the explicit folder wins over the state root', () => {
    expect(
      resolveGateJobsOptions({
        FLEET_GATE_JOBS_DIR: '/var/lib/fleet/explicit-gate-jobs',
        FLEET_STATE_ROOT: '/var/lib/fleet/state',
      }),
    ).toEqual({ root: '/var/lib/fleet/explicit-gate-jobs' });
    expect(
      resolveGateJobsOptions({
        FLEET_GATE_JOBS_DIR: '/srv/gates',
        FLEET_STATE_ROOT: 'relative-state-root',
      }),
    ).toEqual({ root: '/srv/gates' });
  });

  it('the state root supplies the gate jobs folder', () => {
    expect(resolveGateJobsOptions({ FLEET_STATE_ROOT: '/var/lib/fleet' })).toEqual({
      root: '/var/lib/fleet/gate-jobs',
    });
    expect(resolveGateJobsOptions({ FLEET_STATE_ROOT: '/var/lib/fleet/' })).toEqual({
      root: '/var/lib/fleet/gate-jobs',
    });
    expect(resolveGateJobsOptions({ FLEET_STATE_ROOT: '/' })).toEqual({ root: '/gate-jobs' });
  });

  it('unset variables keep the default folder', () => {
    expect(resolveGateJobsOptions({})).toBeUndefined();
    expect(resolveGateJobsOptions({ FLEET_GATE_JOBS_DIR: undefined, FLEET_STATE_ROOT: undefined })).toBeUndefined();
    const runtime = createFleetCliRuntime({ env: {} });
    const gate = runtime.execution.attemptGate as unknown as {
      deps?: { gatePredicates?: { detachedGateJobOptions?: { root?: string } } };
    };
    const sweeper = runtime.conductor.sweepGateJobs as unknown as { deps?: { gateJobs?: { root?: string } } };
    expect(gate.deps?.gatePredicates?.detachedGateJobOptions).toEqual({});
    expect(sweeper.deps?.gateJobs).toBeUndefined();
  });

  it('the gate, the sweeper and the sentinel get the same folder', async () => {
    const root = '/srv/fleet/custom-gate-jobs';
    const runtime = createFleetCliRuntime({ env: { FLEET_GATE_JOBS_DIR: root } });
    const gate = runtime.execution.attemptGate as unknown as {
      deps?: { gatePredicates?: { detachedGateJobOptions?: { root?: string } } };
    };
    const sweeper = runtime.conductor.sweepGateJobs as unknown as { deps?: { gateJobs?: { root?: string } } };
    expect(gate.deps?.gatePredicates?.detachedGateJobOptions).toEqual({ root });
    expect(sweeper.deps?.gateJobs).toEqual({ root });

    const stateDir = tempDir();
    const clone = join(tempDir(), 'clone');
    const nowMs = Date.now();
    const minutesBefore = (minutes: number): string => new Date(nowMs - minutes * 60_000).toISOString();
    const attemptId = 'attempt-same-folder';
    const runId = 'run-01ARZ3NDEKTSV4RRFFQ69G5F00';
    const workOrderId = 'wo-same-folder';
    const created = await new LaneRunRepositoryAdapter({ stateDir }).create({
      version: 1,
      runId,
      workOrderId,
      tier: 1,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: [attemptId],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'rev-1',
    } as never);
    expect(created.outcome).toBe('saved');
    const conduct = await new LaneRunJournalAdapter({ stateDir }).append({
      version: 1,
      entryId: '01ARZ3NDEKTSV4RRFFQ69G5F01',
      kind: 'conduct',
      key: null,
      runId,
      recordedAtIso: minutesBefore(10),
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: 'gating',
    } as never);
    expect(conduct.outcome).toBe('appended');
    const head = 'a'.repeat(40);
    await new ExecutionJournalAdapter({ stateDir }).appendJournalEntry({
      id: `${attemptId}:accept:${head}:0`,
      attemptId,
      workOrderId,
      action: 'accept',
      baseCommit: head,
      recordedAtIso: minutesBefore(11),
      status: 'completed',
      sessionId: null,
      detail: null,
    } as never);

    const argvs: string[][] = [];
    vi.spyOn(LocalExecutor.prototype, 'run').mockImplementation(async (argv) => {
      argvs.push([...argv]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    });
    const c = captureIo();
    const code = await sentinelCommand(['invariants'], c.io, {
      stateDir,
      now: () => new Date().toISOString(),
      env: {
        FLEET_GATE_JOBS_DIR: root,
        FLEET_SENTINEL_GATE_HOST: 'local',
        FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-driver.service',
        FLEET_SENTINEL_WORKTREE_CLONE: clone,
        FLEET_SENTINEL_WORKTREE_LIMIT: '10',
        FLEET_SENTINEL_WORKTREE_FS: clone,
      },
    });
    expect(code).toBe(1);
    const listing = argvs.find((argv) => argv[3] === 'fleet-gate-list');
    expect(listing).toBeDefined();
    expect(listing?.[4]).toBe(root);
  });

  it('an invalid gate jobs folder is refused', () => {
    const invalid = [
      'relative/gate-jobs',
      '',
      '/ok/../escape',
      '/has/\u0000/nul',
      '/has/\n/newline',
      '/has/\u007f/del',
      `/${'a'.repeat(4096)}`,
    ];
    for (const value of invalid) {
      refusal({ FLEET_GATE_JOBS_DIR: value }, 'FLEET_GATE_JOBS_DIR', value);
    }
    refusal({ FLEET_STATE_ROOT: 'relative/state' }, 'FLEET_STATE_ROOT', 'relative/state');
    refusal({ FLEET_STATE_ROOT: '/state/../escape' }, 'FLEET_STATE_ROOT', '/state/../escape');
    refusal({ FLEET_STATE_ROOT: `/${'a'.repeat(4090)}` }, 'FLEET_STATE_ROOT', `/a`);
    refusal({ FLEET_GATE_JOBS_DIR: null }, 'FLEET_GATE_JOBS_DIR', '');
    refusal({ FLEET_GATE_JOBS_DIR: 42 }, 'FLEET_GATE_JOBS_DIR', '42');
    refusal({ FLEET_GATE_JOBS_DIR: ['/srv/gates'] }, 'FLEET_GATE_JOBS_DIR', '/srv/gates');
    refusal({ FLEET_STATE_ROOT: { path: '/state' } }, 'FLEET_STATE_ROOT', '/state');

    const reserved = JSON.parse('{"__proto__":"/srv/gates"}') as Record<string, string>;
    expect(() => resolveGateJobsOptions(reserved)).toThrow(CliUsageError);

    const value = 'relative/gate-jobs';
    expect(() => createFleetCliRuntime({ env: { FLEET_GATE_JOBS_DIR: value } })).toThrow(CliUsageError);
    expect(() => createFleetCliRuntime({ env: { FLEET_STATE_ROOT: value } })).toThrow(CliUsageError);
  });

  it('refuses an invalid sentinel folder as a usage error naming the variable', async () => {
    const c = captureIo();
    const code = await sentinelCommand(['invariants'], c.io, {
      env: { FLEET_GATE_JOBS_DIR: 'SEGRET-relative', FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-driver.service' },
    });
    expect(code).toBe(2);
    const printed = c.err.join('') + c.out.join('');
    expect(printed).toContain('FLEET_GATE_JOBS_DIR');
    expect(printed).not.toContain('SEGRET-relative');
  });

  it('accepts the largest allowed path and refuses one character more', () => {
    const longest = `/${'a'.repeat(4095)}`;
    expect(resolveGateJobsOptions({ FLEET_GATE_JOBS_DIR: longest })).toEqual({ root: longest });
    refusal({ FLEET_GATE_JOBS_DIR: `/${'a'.repeat(4096)}` }, 'FLEET_GATE_JOBS_DIR', `/${'a'.repeat(4096)}`);
  });

  it('neither variable reaches a child environment', () => {
    const previousGate = process.env.FLEET_GATE_JOBS_DIR;
    const previousRoot = process.env.FLEET_STATE_ROOT;
    process.env.FLEET_GATE_JOBS_DIR = '/srv/fleet/gate-jobs';
    process.env.FLEET_STATE_ROOT = '/srv/fleet/state';
    try {
      const envs = [
        allowListedChildEnv('local'),
        allowListedChildEnv('ssh'),
        buildRunnerEnv(undefined, { transport: 'local' }),
        buildRunnerEnv(undefined, { transport: 'ssh' }),
        buildAgyRunnerEnv(undefined, { transport: 'local' }),
        buildAgyRunnerEnv(undefined, { transport: 'ssh' }),
      ];
      for (const env of envs) {
        expect(env).not.toHaveProperty('FLEET_GATE_JOBS_DIR');
        expect(env).not.toHaveProperty('FLEET_STATE_ROOT');
      }
      expect(RUNNER_ENV_ALLOWLIST).not.toContain('FLEET_GATE_JOBS_DIR');
      expect(RUNNER_ENV_ALLOWLIST).not.toContain('FLEET_STATE_ROOT');
      expect(AGY_RUNNER_ENV_ALLOWLIST).not.toContain('FLEET_GATE_JOBS_DIR');
      expect(AGY_RUNNER_ENV_ALLOWLIST).not.toContain('FLEET_STATE_ROOT');
    } finally {
      if (previousGate === undefined) delete process.env.FLEET_GATE_JOBS_DIR;
      else process.env.FLEET_GATE_JOBS_DIR = previousGate;
      if (previousRoot === undefined) delete process.env.FLEET_STATE_ROOT;
      else process.env.FLEET_STATE_ROOT = previousRoot;
    }
  });
});

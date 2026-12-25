// Conductor `start` and `run` CLI tests — K7-7.
/**
 * The two driver-side subcommands over fakes only: every test injects a
 * scripted `ConductorDriver` through `buildDriver` (or, for the live-wiring
 * tests, builds the real driver over a runtime whose `runSubprocess` spy
 * throws if called), and a `sleep` that resolves at once and records the
 * delays. No test dispatches a subprocess, touches a runner, an executor or
 * a forge, or reaches the network.
 */

import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  conductorRevision,
  resolveConductorPolicy,
  type FleetInstallation,
  type ForgeSectionV2,
} from '@fleet/installation';
import type {
  AbandonStartRequest,
  AbandonStartResult,
  AdvanceLaneRunResult,
  RunConductorPassRequest,
  RunConductorPassResult,
  StartLaneRunRequest,
  StartLaneRunResult,
} from '@fleet/work-execution';
import type { ProjectProfileView } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import type { ConductorCliOptions } from '../conductor.js';
import {
  formatAdmissionNoCapacityLog,
  nextPollDelayMs,
  PASS_CONCURRENCY_LIMIT,
  runsWaitOnForge,
  pollSleepMs,
  sanitizeAdmissionBlockersForOutput,
} from '../conductor.js';
import type { ChangeWakeReader } from '../conductor-wake.js';
import { WORKTREE_GC_STATE_FILE } from '../conductor-worktree-gc-state.js';
import { buildLiveConductorDriver, laneRunnerCandidateHosts, type ConductorDriver } from '../conductor-wiring.js';
import { RunnerTunnelAdapter, type TunnelChild } from '../runner-tunnel.js';
import { seedProfile } from './capability-grant-fixture.js';

const NOW = '2026-10-27T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const HOLDER = 'driver-example-1';
const BRIEF_FILE = 'brief-request-example-1.json';

const FORGE_NONE: ForgeSectionV2 = { mode: 'none' };

/** Minimal v2 installation (like forge-mode.test.ts) with an optional conductor policy. */
function makeInstallation(policy: { readonly conductorEnabled: boolean }): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-k7-worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    forge: FORGE_NONE,
    ...(policy.conductorEnabled
      ? { policy: { conductor: { enabled: true } } }
      : {}),
  };
}

/** A spy runner: `conductor` must never dispatch a subprocess in tests. */
function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-conductor-run-test-'));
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

/** The brief payload `brief prepare --json` takes today, as a file for `--brief-request`. */
function briefFixture(): Record<string, unknown> {
  return {
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: 'a'.repeat(40),
    policyRevision: 'policy-example-1',
    modelAssignment: {
      model: 'model-example-1',
      variant: 'default',
      fallbackModel: 'model-example-2',
      seatTool: 'opencode',
    },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    },
    independentReviewer: 'reviewer-model-example-1',
    ownedPaths: ['packages/example/src'],
    permissions: [],
    acceptanceChecks: [],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    },
    stepLimit: 40,
    timeLimitSeconds: 2700,
    resourceBounds: {},
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
    prNotes: {
      hardToUndo: 'The conductor opens the PR and merges it automatically',
      assumptions: 'The base branch is main and CI passes',
      challengeThis: 'That the merge train is safe without a reviewer on the final diff',
    },
  };
}

function writeBriefRequest(dir: string, brief: Record<string, unknown>): string {
  const path = join(dir, BRIEF_FILE);
  writeFileSync(path, JSON.stringify(brief), 'utf8');
  return path;
}

/** A scripted pass result. */
function completedPass(
  overrides: Partial<Extract<RunConductorPassResult, { outcome: 'completed' }>> = {},
): RunConductorPassResult {
  return {
    outcome: 'completed',
    halted: false,
    progressed: false,
    runs: [],
    attention: [],
    ...overrides,
  };
}

interface FakeDriver {
  readonly driver: ConductorDriver;
  readonly passCalls: RunConductorPassRequest[];
  readonly releaseCalls: RunConductorPassRequest[];
  readonly startCalls: StartLaneRunRequest[];
  readonly abandonCalls: AbandonStartRequest[];
}

/** A fake `ConductorDriver`: a scripted `pass`, a recording `start`, a policy flag. */
function makeFakeDriver(options: {
  readonly enabled: boolean;
  readonly passes?: readonly RunConductorPassResult[];
  readonly startResult?: StartLaneRunResult;
  readonly abandonResult?: AbandonStartResult;
}): FakeDriver {
  const passes = options.passes ?? [];
  const passCalls: RunConductorPassRequest[] = [];
  const releaseCalls: RunConductorPassRequest[] = [];
  const startCalls: StartLaneRunRequest[] = [];
  const abandonCalls: AbandonStartRequest[] = [];
  const driver: ConductorDriver = {
    pass: {
      runPass: async (request) => {
        passCalls.push(request);
        const scripted = passes[passCalls.length - 1];
        if (scripted === undefined) {
          throw new Error('no scripted pass left');
        }
        return scripted;
      },
      releaseLeases: async (request) => {
        releaseCalls.push(request);
        return { released: 0, releaseFailed: false };
      },
    },
    start: {
      startLaneRun: async (request) => {
        startCalls.push(request);
        return (
          options.startResult ?? {
            outcome: 'started',
            runId: request.runId,
            attemptId: request.attemptId,
            hostName: 'host-example-1',
            worktreePath: '/tmp/fleet-k7-worktrees/example',
          }
        );
      },
      abandonStart: async (request) => {
        abandonCalls.push(request);
        return options.abandonResult ?? { outcome: 'abandoned', capacity: 'released', attemptCancelled: false };
      },
    },
    policy: resolveConductorPolicy(
      options.enabled ? { conductor: { enabled: true } } : undefined,
    ),
    runPolicyRevision: 'policy:conductor@0123456789ab',
  };
  return { driver, passCalls, releaseCalls, startCalls, abandonCalls };
}

/** A completed pass whose only run is advanced with the given last step. */
function forgePass(steps: readonly AdvanceLaneRunResult[]): RunConductorPassResult {
  return completedPass({
    runs: [{ runId: RUN_ID, outcome: 'advanced', steps }],
  });
}

/** A `sleep` that resolves at once, records each delay and can abort the stop signal. */
function recorderSleep(delays: number[], abortAfter: number | null, controller: AbortController) {
  return async (ms: number): Promise<void> => {
    delays.push(ms);
    if (abortAfter !== null && delays.length >= abortAfter) {
      controller.abort();
    }
  };
}

interface RunResult {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/** One CLI invocation against one runtime with the conductor test options. */
async function runConductor(
  runtime: FleetCliRuntime,
  args: readonly string[],
  cliOptions: Omit<ConductorCliOptions, 'now'> = {},
): Promise<RunResult> {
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
    { now: () => NOW, ...cliOptions },
  );
  return { code, stdout: io.outLines, stderr: io.errLines };
}

function runtimeOf(stateDir?: string, installation?: FleetInstallation): FleetCliRuntime {
  return createFleetCliRuntime({
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(installation !== undefined ? { installation } : {}),
    runSubprocess: throwingRunSubprocess,
    // The runtime's own environment carries no OCM_HOST/OCM_REMOTE_PORT, so
    // no live test here ever opens a real tunnel from the process environment.
    env: {},
  });
}

function parseDocument(lines: readonly string[]): Record<string, unknown> {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe('conductor run usage (K7-7)', () => {
  it('no mode is a usage error', async () => {
    const result = await runConductor(runtimeOf(tempStateDir()), ['run']);
    expect(result.code).toBe(2);
  });

  it('both --live and --dry-run is a usage error', async () => {
    const result = await runConductor(runtimeOf(tempStateDir()), ['run', '--live', '--dry-run']);
    expect(result.code).toBe(2);
  });

  it('--live without a state directory is a usage error', async () => {
    const result = await runConductor(runtimeOf(), ['run', '--live']);
    expect(result.code).toBe(2);
    expect(result.stderr[0]).toContain('durable state directory');
  });

  it('--max-active-runs 0 is a usage error', async () => {
    const result = await runConductor(runtimeOf(tempStateDir()), [
      'run',
      '--live',
      '--max-active-runs',
      '0',
    ]);
    expect(result.code).toBe(2);
  });
});

describe('conductor run --max-active-runs (CL-4)', () => {
  it.each<[string, readonly string[], number]>([
    ['without the flag', [], 1],
    ['as a separate value', ['--max-active-runs', '3'], 3],
    ['glued with =', ['--max-active-runs=4'], 4],
  ])('%s passes { maxActiveRuns: %i } to the driver builder', async (_label, extra, expected) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: (
        _runtime: FleetCliRuntime,
        _mode: 'live' | 'dry-run',
        driverOptions: { readonly maxActiveRuns: number },
      ) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: expected }]]);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it.each<[string, readonly string[]]>([
    ['a value over the limit', ['--max-active-runs', '65']],
    ['a non-numeric value', ['--max-active-runs', 'x']],
    ['a negative value', ['--max-active-runs', '-1']],
    ['a missing value (flag last)', ['--max-active-runs']],
    ['a flag as the value', ['--max-active-runs', '--once']],
    ['a repeated flag', ['--max-active-runs', '2', '--max-active-runs', '2']],
  ])('$1 is a usage error', async (_label, extra) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const built: unknown[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: (..._args: unknown[]) => {
        built.push(1);
        return fake.driver;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--max-active-runs');
    expect(built).toHaveLength(0);
  });
});

describe('conductor run live loop (K7-7)', () => {
  it('refuses conductor-disabled before any pass', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: false });
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({ outcome: 'refused', reason: 'conductor-disabled' });
    expect(fake.passCalls).toHaveLength(0);
    expect(fake.releaseCalls).toHaveLength(0);
  });

  it('--once runs one pass and releases the leases', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const delays: number[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(result.code).toBe(0);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.passCalls[0]!.holderId).toMatch(/^driver-/);
    expect(fake.releaseCalls).toHaveLength(1);
    expect(delays).toHaveLength(0);
    expect(parseDocument(result.stdout)).toMatchObject({ pass: 1, outcome: 'completed' });
  });

  /** One live run whose first pass saw a run merge, with the worktree sweep's first call recorded. */
  async function runAfterMerge(extra: readonly string[]) {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const sweep = vi
      .spyOn(runtime.conductor.reapLaneWorktrees, 'reapLaneWorktrees')
      .mockResolvedValue({ outcome: 'reaped', dryRun: false, removed: [], alreadyRemoved: [], refused: [], skipped: [], journalFailed: [] });
    const controller = new AbortController();
    const result = await runConductor(runtime, ['run', '--live', ...extra], {
      stateDir: dir,
      buildDriver: () => makeFakeDriver({ enabled: true, passes: [forgePass([{ outcome: 'entered', runId: RUN_ID, state: 'merged' } as never])] }).driver,
      stopSignal: controller.signal,
      sleep: recorderSleep([], 1, controller),
    });
    return { result, sweep, scheduled: () => existsSync(join(dir, WORKTREE_GC_STATE_FILE)) };
  }

  it('--once starts no worktree sweep after a run merged, so the process ends with its pass', async () => {
    // The run has fully ended once it resolves: a pass claims the schedule before it returns.
    const { result, sweep, scheduled } = await runAfterMerge(['--once']);
    expect(result.code).toBe(0);
    expect(sweep).not.toHaveBeenCalled();
    // It does not claim the hourly schedule either: `conductor worktrees gc` finds the lease free.
    expect(scheduled()).toBe(false);
    expect(result.stderr.join('')).not.toContain('worktreeGc');
  });

  it('a looping driver still starts the worktree sweep after a run merged', async () => {
    const { result, sweep, scheduled } = await runAfterMerge([]);
    expect(result.code).toBe(0);
    // The sweep is detached from the pass, so it can begin after the run has returned.
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    expect(scheduled()).toBe(true);
  });

  it('prints one installation-untrusted attention line per pass while the file is refused as untrusted (PF4)', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass(), completedPass()] });
    const controller = new AbortController();
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      checkInstallationTrust: () => 'untrusted',
      stopSignal: controller.signal,
      sleep: recorderSleep([], 2, controller),
    });
    const lines = result.stdout.filter((line) => line.includes('installation-untrusted'));
    expect(fake.passCalls.length).toBeGreaterThanOrEqual(2);
    expect(lines).toEqual(Array(fake.passCalls.length).fill('{"attention":"installation-untrusted"}\n'));
  });

  it('prints no trust line for a trusted, unknown or throwing check (PF4)', async () => {
    for (const check of [() => 'trusted' as const, () => 'unknown' as const, () => { throw new Error('boom'); }]) {
      const dir = tempStateDir();
      const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
      const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
        checkInstallationTrust: check,
        sleep: async () => undefined,
      });
      expect(result.code).toBe(0);
      expect(result.stdout.join('')).not.toContain('installation-untrusted');
    }
  });

  describe('shadow pull observer', () => {
    async function runTwoPasses(shadowObserver: ConductorCliOptions['shadowObserver'], recordProblems?: ReadonlySet<string>) {
      const dir = tempStateDir();
      const fake = makeFakeDriver({ enabled: true, passes: [completedPass(), completedPass()] });
      const controller = new AbortController();
      const runtime = runtimeOf(dir);
      if (recordProblems !== undefined) Object.assign(runtime.execution, { shadowPullProblems: recordProblems });
      const result = await runConductor(runtime, ['run', '--live'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
        stopSignal: controller.signal,
        sleep: recorderSleep([], 2, controller),
        shadowObserver,
      });
      return { fake, result };
    }

    it('observes before each live pass and reports each problem code once', async () => {
      const passesSeen: number[] = [];
      const plain = await runTwoPasses(null);
      const observed = await runTwoPasses({
        observe: async () => {
          passesSeen.push(passesSeen.length);
          return ['status-timeout', 'ledger-malformed'];
        },
      });
      expect(passesSeen).toEqual([0, 1]);
      expect(observed.fake.passCalls).toHaveLength(2);
      expect(observed.result.code).toBe(plain.result.code);
      expect(observed.result.stdout).toEqual(plain.result.stdout);
      expect(observed.result.stderr.filter((line) => line.includes('shadowPull'))).toEqual([
        '{"shadowPull":"status-timeout"}\n',
        '{"shadowPull":"ledger-malformed"}\n',
      ]);
      expect(plain.result.stderr.join('')).not.toContain('shadowPull');
    });

    it('reports a start that was not recorded once', async () => {
      const { result } = await runTwoPasses({ observe: async () => [] }, new Set(['start-record-timeout']));
      expect(result.stderr.filter((line) => line.includes('shadowPull'))).toEqual(['{"shadowPull":"start-record-timeout"}\n']);
    });

    it('observer failure never fails the pass', async () => {
      const { fake, result } = await runTwoPasses({
        observe: async () => {
          throw new Error('observer broke');
        },
      });
      expect(fake.passCalls).toHaveLength(2);
      expect(result.code).toBe(0);
      expect(result.stderr.join('')).not.toContain('observer broke');
    });

    it('a dry run never observes', async () => {
      const dir = tempStateDir();
      const observe = vi.fn(async () => []);
      const result = await runConductor(runtimeOf(dir), ['run', '--dry-run', '--once'], {
        stateDir: dir,
        shadowObserver: { observe },
      });
      expect(result.code).toBe(0);
      expect(observe).not.toHaveBeenCalled();
    });
  });

  it('polls with back-off to the 2-minute cap and releases on the stop signal', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({
      enabled: true,
      passes: [completedPass(), completedPass(), completedPass(), completedPass()],
    });
    const controller = new AbortController();
    const delays: number[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      stopSignal: controller.signal,
      sleep: recorderSleep(delays, 4, controller),
    });
    expect(result.code).toBe(0);
    expect(delays).toEqual([30000, 60000, 120000, 120000]);
    expect(fake.passCalls).toHaveLength(4);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it('a progressed pass resets the back-off to 30 seconds', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({
      enabled: true,
      passes: [completedPass(), completedPass({ progressed: true }), completedPass()],
    });
    const controller = new AbortController();
    const delays: number[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      stopSignal: controller.signal,
      sleep: recorderSleep(delays, 3, controller),
    });
    expect(result.code).toBe(0);
    expect(delays).toEqual([30000, 30000, 60000]);
  });

  it('a refused pass exits 1 after releasing the leases', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({
      enabled: true,
      passes: [{ outcome: 'refused', reason: 'driver-lease-held' }],
    });
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      sleep: async () => undefined,
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toMatchObject({ pass: 1, outcome: 'refused' });
    expect(fake.releaseCalls).toHaveLength(1);
  });

  describe('poll floor (KS8)', () => {
    it('runsWaitOnForge is true for the forge-wait last steps', () => {
      expect(runsWaitOnForge(forgePass([{ outcome: 'waiting', reason: 'ci-pending' }]))).toBe(true);
      expect(runsWaitOnForge(forgePass([{ outcome: 'waiting', reason: 'ci-unknown' }]))).toBe(true);
      expect(runsWaitOnForge(forgePass([{ outcome: 'waiting', reason: 'merge-train' }]))).toBe(true);
      expect(runsWaitOnForge(forgePass([{ outcome: 'entered', state: 'watching-ci' }]))).toBe(true);
      expect(runsWaitOnForge(forgePass([{ outcome: 'entered', state: 'merging' }]))).toBe(true);
    });

    it('runsWaitOnForge is false for non-forge last steps, non-advanced reports and empty runs', () => {
      expect(runsWaitOnForge(forgePass([{ outcome: 'waiting', reason: 'review-pending' }]))).toBe(false);
      expect(runsWaitOnForge(forgePass([{ outcome: 'entered', state: 'gating' }]))).toBe(false);
      expect(
        runsWaitOnForge(
          forgePass([{ outcome: 'waiting', reason: 'ci-pending' }, { outcome: 'entered', state: 'merged' }]),
        ),
      ).toBe(false);
      expect(
        runsWaitOnForge(
          completedPass({ runs: [{ runId: RUN_ID, outcome: 'skipped', reason: 'lease-held' }] }),
        ),
      ).toBe(false);
      expect(runsWaitOnForge({ outcome: 'refused', reason: 'driver-lease-held' })).toBe(false);
      expect(runsWaitOnForge(completedPass())).toBe(false);
    });

    it('pollSleepMs floors the back-off to 10 s only for forge waits', () => {
      const forge = forgePass([{ outcome: 'waiting', reason: 'ci-pending' }]);
      expect(pollSleepMs(120000, forge)).toBe(10000);
      expect(pollSleepMs(30000, forge)).toBe(10000);
      expect(pollSleepMs(120000, completedPass())).toBe(120000);
    });

    it('the live loop keeps doubling the back-off track while the floor applies', async () => {
      const dir = tempStateDir();
      const forge = forgePass([{ outcome: 'waiting', reason: 'ci-pending' }]);
      const fake = makeFakeDriver({
        enabled: true,
        passes: [forge, forge, completedPass(), completedPass()],
      });
      const controller = new AbortController();
      const delays: number[] = [];
      const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
        stopSignal: controller.signal,
        sleep: recorderSleep(delays, 4, controller),
      });
      expect(result.code).toBe(0);
      expect(delays).toEqual([10000, 10000, 120000, 120000]);
      expect(fake.releaseCalls).toHaveLength(1);
    });

    it('the live loop floors a progressed pass that ends in a forge wait and resumes the back-off after', async () => {
      const dir = tempStateDir();
      const forgeRun = completedPass({
        progressed: true,
        runs: [{ runId: RUN_ID, outcome: 'advanced', steps: [{ outcome: 'entered', state: 'watching-ci' }] }],
      });
      const fake = makeFakeDriver({ enabled: true, passes: [forgeRun, completedPass()] });
      const controller = new AbortController();
      const delays: number[] = [];
      const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
        stopSignal: controller.signal,
        sleep: recorderSleep(delays, 2, controller),
      });
      expect(result.code).toBe(0);
      expect(delays).toEqual([10000, 60000]);
    });
  });

  it('prints the same run grace attention item once per process', async () => {
    const dir = tempStateDir();
    const item = { runId: RUN_ID, kind: 'stop-grace-exceeded' as const };
    const fake = makeFakeDriver({
      enabled: true,
      passes: [
        completedPass({ progressed: true, attention: [item] }),
        completedPass({ progressed: true, attention: [item] }),
      ],
    });
    const controller = new AbortController();
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      stopSignal: controller.signal,
      sleep: recorderSleep([], 2, controller),
    });
    expect(result.code).toBe(0);
    const attentionLines = result.stdout.filter((line) => line.startsWith('{"attention"'));
    expect(attentionLines).toHaveLength(1);
    expect(JSON.parse(attentionLines[0]!)).toEqual({ attention: 'stop-grace-exceeded', runId: RUN_ID });
  });
});

describe('conductor run change wake-up (K9)', () => {
  const WAKE_URL = 'http://127.0.0.1:3001';
  const WAKE_TOKEN = 'tok_' + 'a'.repeat(40);
  const WAKE_ENV_KEYS = [
    'FLEET_API_URL',
    'FLEET_API_TOKEN_FILE',
    'FLEET_CONDUCTOR_WAKE_TOKEN_FILE',
  ] as const;

  function writeWakeTokenFile(dir: string): string {
    const path = join(dir, 'wake-token');
    writeFileSync(path, `${WAKE_TOKEN}\n`, { mode: 0o600, encoding: 'utf8' });
    chmodSync(path, 0o600);
    return path;
  }

  function wakeReader(): ChangeWakeReader {
    return {
      waitForSignal: async (): Promise<boolean> => true,
      close: (): void => undefined,
    };
  }

  async function withWakeEnv(
    vars: Partial<Record<(typeof WAKE_ENV_KEYS)[number], string>>,
    run: () => Promise<void>,
  ): Promise<void> {
    const saved = new Map<string, string | undefined>();
    for (const key of WAKE_ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
    try {
      await run();
    } finally {
      for (const key of WAKE_ENV_KEYS) {
        const previous = saved.get(key);
        if (previous === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous;
        }
      }
    }
  }

  it('a change signal ends the sleep and the next pass runs at once', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({
      enabled: true,
      passes: [
        completedPass(),
        completedPass(),
        { outcome: 'refused', reason: 'driver-lease-held' },
      ],
    });
    const delays: number[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      wakeReader: wakeReader(),
      sleep: (ms, iterationSignal) =>
        new Promise<void>((resolve) => {
          delays.push(ms);
          const onAbort = (): void => resolve();
          iterationSignal.addEventListener('abort', onAbort, { once: true });
        }),
    });
    expect(result.code).toBe(1);
    expect(fake.passCalls).toHaveLength(3);
    expect(delays).toEqual([30000, 60000]);
  });

  it('does not open a reader without the wake token file (D9)', async () => {
    const dir = tempStateDir();
    const sharedTokenFile = writeWakeTokenFile(dir);
    let opened = 0;
    await withWakeEnv(
      {
        FLEET_API_URL: WAKE_URL,
        FLEET_API_TOKEN_FILE: sharedTokenFile,
      },
      async () => {
        const fake = makeFakeDriver({
          enabled: true,
          passes: [completedPass(), completedPass(), completedPass()],
        });
        const controller = new AbortController();
        const delays: number[] = [];
        const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
          stateDir: dir,
          buildDriver: () => fake.driver,
          stopSignal: controller.signal,
          openWakeReader: async () => {
            opened += 1;
            return wakeReader();
          },
          sleep: recorderSleep(delays, 3, controller),
        });
        expect(result.code).toBe(0);
        expect(opened).toBe(0);
        expect(delays).toEqual([30000, 60000, 120000]);
      },
    );
  });

  it('a configured wake opens the reader once with the base URL and token', async () => {
    const dir = tempStateDir();
    const tokenFile = writeWakeTokenFile(dir);
    const calls: Array<{ readonly baseUrl: string; readonly token: string }> = [];
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    await withWakeEnv(
      {
        FLEET_API_URL: WAKE_URL,
        FLEET_CONDUCTOR_WAKE_TOKEN_FILE: tokenFile,
      },
      async () => {
        const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
          stateDir: dir,
          buildDriver: () => fake.driver,
          openWakeReader: async (config) => {
            calls.push(config);
            return wakeReader();
          },
        });
        expect(result.code).toBe(0);
        expect(calls).toEqual([{ baseUrl: WAKE_URL, token: WAKE_TOKEN }]);
        expect(fake.passCalls).toHaveLength(1);
      },
    );
  });

  it('the reader is closed when the driver stops', async () => {
    const dir = tempStateDir();
    const tokenFile = writeWakeTokenFile(dir);
    let closed = 0;
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    await withWakeEnv(
      {
        FLEET_API_URL: WAKE_URL,
        FLEET_CONDUCTOR_WAKE_TOKEN_FILE: tokenFile,
      },
      async () => {
        const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
          stateDir: dir,
          buildDriver: () => fake.driver,
          openWakeReader: async () => ({
            waitForSignal: async (): Promise<boolean> => false,
            close: (): void => {
              closed += 1;
            },
          }),
        });
        expect(result.code).toBe(0);
        expect(closed).toBe(1);
      },
    );
  });

  it('the dry run opens no reader', async () => {
    const dir = tempStateDir();
    const tokenFile = writeWakeTokenFile(dir);
    let opened = 0;
    await withWakeEnv(
      {
        FLEET_API_URL: WAKE_URL,
        FLEET_CONDUCTOR_WAKE_TOKEN_FILE: tokenFile,
      },
      async () => {
        const result = await runConductor(runtimeOf(dir), ['run', '--dry-run', '--once'], {
          stateDir: dir,
          openWakeReader: async () => {
            opened += 1;
            return wakeReader();
          },
        });
        expect(result.code).toBe(0);
        expect(opened).toBe(0);
      },
    );
  });

  it('an interrupt during wake-reader startup stops the tunnel child', async () => {
    const dir = tempStateDir();
    const tokenFile = writeWakeTokenFile(dir);
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    let resolveExit: (value: { readonly code: number | null }) => void = () => undefined;
    const exited = new Promise<{ readonly code: number | null }>((resolve) => {
      resolveExit = resolve;
    });
    const killCalls: number[] = [];
    const child: TunnelChild = {
      exited,
      stop: () => {
        killCalls.push(1);
        resolveExit({ code: null });
      },
      release: () => undefined,
    };
    let probes = 0;
    const tunnel = new RunnerTunnelAdapter({
      sshHost: 'lane-host',
      remotePort: 46000,
      isPortListening: async () => {
        probes += 1;
        return probes > 1;
      },
      spawner: () => child,
      sleep: async () => undefined,
      waitMs: 10_000,
      pollMs: 1,
    });
    const controller = new AbortController();
    let openedOpeners = 0;
    await withWakeEnv(
      {
        FLEET_API_URL: WAKE_URL,
        FLEET_CONDUCTOR_WAKE_TOKEN_FILE: tokenFile,
      },
      async () => {
        const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
          stateDir: dir,
          buildDriver: () => fake.driver,
          stopSignal: controller.signal,
          tunnel,
          openWakeReader: async () => {
            openedOpeners += 1;
            // The interrupt arrives while the wake-reader opener is pending.
            controller.abort();
            return new Promise(() => undefined); // never settles
          },
        });
        expect(result.code).toBe(0);
        expect(openedOpeners).toBe(1);
        expect(killCalls).toHaveLength(1);
        expect(tunnel.owned).toBe(false);
        expect(fake.passCalls).toHaveLength(0);
      },
    );
  });
});

describe('conductor run --live tunnel wiring (KF-35 fix 1)', () => {
  it('a live run whose runtime environment has no OCM_HOST starts no tunnel even with OCM_HOST in the process environment', async () => {
    const savedHost = process.env.OCM_HOST;
    const savedPort = process.env.OCM_REMOTE_PORT;
    process.env.OCM_HOST = 'leak.example';
    process.env.OCM_REMOTE_PORT = '46000';
    try {
      const dir = tempStateDir();
      const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
      const runtime = runtimeOf(dir);
      const result = await runConductor(runtime, ['run', '--live', '--once'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
      });
      expect(result.code).toBe(0);
      expect(fake.passCalls).toHaveLength(1);
      expect(runtime.runnerTunnel.owned).toBe(false);
      expect(result.stderr.join('\n')).not.toContain('the runner tunnel could not be opened');
    } finally {
      if (savedHost === undefined) {
        delete process.env.OCM_HOST;
      } else {
        process.env.OCM_HOST = savedHost;
      }
      if (savedPort === undefined) {
        delete process.env.OCM_REMOTE_PORT;
      } else {
        process.env.OCM_REMOTE_PORT = savedPort;
      }
    }
  });

  it('an interrupt during the tunnel startup wait stops the tunnel child', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    let resolveExit: (value: { readonly code: number | null }) => void = () => undefined;
    const exited = new Promise<{ readonly code: number | null }>((resolve) => {
      resolveExit = resolve;
    });
    const killCalls: number[] = [];
    const child: TunnelChild = {
      exited,
      stop: () => {
        killCalls.push(1);
        resolveExit({ code: null });
      },
      release: () => undefined,
    };
    const controller = new AbortController();
    const tunnel = new RunnerTunnelAdapter({
      sshHost: 'lane-host',
      remotePort: 46000,
      isPortListening: async () => false,
      spawner: () => child,
      sleep: async () => {
        // The interrupt arrives while the tunnel is still opening.
        controller.abort();
      },
      waitMs: 10_000,
      pollMs: 1,
    });
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
      tunnel,
      stopSignal: controller.signal,
    });
    expect(result.code).toBe(0);
    expect(fake.passCalls).toHaveLength(0);
    expect(killCalls).toHaveLength(1);
    expect(tunnel.owned).toBe(false);
  });
});

describe('nextPollDelayMs (K7-7)', () => {
  it('follows the §3.1 back-off table', () => {
    expect(nextPollDelayMs(null, false)).toBe(30000);
    expect(nextPollDelayMs(30000, false)).toBe(60000);
    expect(nextPollDelayMs(120000, false)).toBe(120000);
    expect(nextPollDelayMs(120000, true)).toBe(30000);
  });
});

describe('conductor start (K7-7)', () => {
  it('starts with a fresh run and attempt id, carrying the parsed brief and the policy revision', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const revisionOfRuntime = (runtime: FleetCliRuntime): string =>
      'policy:conductor@' + conductorRevision(resolveConductorPolicy(runtime.installation?.policy));
    const result = await runConductor(
      runtimeOf(dir, makeInstallation({ conductorEnabled: true })),
      ['start', '--brief-request', briefPath, '--tier', '2'],
      {
        stateDir: dir,
        buildDriver: (runtime) => ({ ...fake.driver, runPolicyRevision: revisionOfRuntime(runtime) }),
      },
    );
    expect(result.code).toBe(0);
    expect(fake.startCalls).toHaveLength(1);
    const request = fake.startCalls[0]!;
    expect(request.runId).toMatch(/^run-[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(request.attemptId).toMatch(/^attempt-[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(request.tier).toBe(2);
    expect(request.brief).toEqual(briefFixture());
    expect(request.runPolicyRevision).toMatch(/^policy:conductor@[0-9a-f]{12}$/);
    expect(parseDocument(result.stdout)).toMatchObject({ outcome: 'started' });
  });

  it('reports an incomplete start with both ids and the retry line, exit 1', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({
      enabled: true,
      startResult: {
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'worktree',
        reason: 'worktree-git-refused',
      },
    });
    const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(1);
    const document = parseDocument(result.stdout);
    expect(document).toMatchObject({ outcome: 'incomplete', step: 'worktree', runId: RUN_ID, attemptId: ATTEMPT_ID });
    expect(document.retry).toBe(
      `conductor start --brief-request ${briefPath} --tier 2 --run-id ${RUN_ID} --attempt-id ${ATTEMPT_ID}`,
    );
  });

  it('a retry passes the given run and attempt ids unchanged', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const retryAttemptId = 'attempt-01JB0000000000000000000001';
    const result = await runConductor(
      runtimeOf(dir),
      ['start', '--brief-request', briefPath, '--tier', '2', '--run-id', RUN_ID, '--attempt-id', retryAttemptId],
      { stateDir: dir, buildDriver: () => fake.driver },
    );
    expect(result.code).toBe(0);
    expect(fake.startCalls[0]).toMatchObject({ runId: RUN_ID, attemptId: retryAttemptId });
  });

  it('--max-active-runs reaches the driver builder and the default is 1', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number }>[] = [];
    const options = {
      stateDir: dir,
      buildDriver: (_runtime: FleetCliRuntime, _mode: 'live' | 'dry-run', driverOptions: { readonly maxActiveRuns: number }) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    };
    expect(
      (
        await runConductor(
          runtimeOf(dir),
          ['start', '--brief-request', briefPath, '--tier', '2', '--max-active-runs', '2'],
          options,
        )
      ).code,
    ).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 2 }]]);
    seen.length = 0;
    expect(
      (await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], options)).code,
    ).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 1 }]]);
  });

  it('--max-active-runs 0, 65, x and a repeated flag are usage errors', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const options = { stateDir: dir, buildDriver: () => fake.driver };
    for (const value of ['0', '65', 'x']) {
      expect(
        (
          await runConductor(
            runtimeOf(dir),
            ['start', '--brief-request', briefPath, '--tier', '2', '--max-active-runs', value],
            options,
          )
        ).code,
      ).toBe(2);
    }
    expect(
      (
        await runConductor(
          runtimeOf(dir),
          [
            'start',
            '--brief-request',
            briefPath,
            '--tier',
            '2',
            '--max-active-runs',
            '2',
            '--max-active-runs',
            '2',
          ],
          options,
        )
      ).code,
    ).toBe(2);
    expect(fake.startCalls).toHaveLength(0);
  });

  it('--abandon reaches abandonStart with both ids and exits 0', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: false });
    const result = await runConductor(runtimeOf(dir), [
      'start',
      '--abandon',
      '--run-id',
      RUN_ID,
      '--attempt-id',
      ATTEMPT_ID,
    ], { stateDir: dir, buildDriver: () => fake.driver });
    expect(result.code).toBe(0);
    expect(fake.abandonCalls).toHaveLength(1);
    expect(fake.abandonCalls[0]).toMatchObject({ runId: RUN_ID, attemptId: ATTEMPT_ID });
    expect(parseDocument(result.stdout)).toMatchObject({ outcome: 'abandoned' });
  });

  it('no-capacity exits 1, naming its blockers when provided', async () => {
    const bareDir = tempStateDir();
    const barePath = writeBriefRequest(bareDir, briefFixture());
    const bare = makeFakeDriver({ enabled: true, startResult: { outcome: 'no-capacity' } });
    const bareResult = await runConductor(runtimeOf(bareDir), ['start', '--brief-request', barePath, '--tier', '2'], {
      stateDir: bareDir,
      buildDriver: () => bare.driver,
    });
    expect(bareResult.code).toBe(1);
    expect(parseDocument(bareResult.stdout)).toEqual({ outcome: 'no-capacity' });

    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({
      enabled: true,
      startResult: {
        outcome: 'no-capacity',
        blockedBy: { runIds: ['run-01JB0000000000000000000001'], attemptIds: [] },
      },
    });
    const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: ['run-01JB0000000000000000000001'], attemptIds: [] },
    });
  });

  it('a missing --tier, --run-id alone or a brief file with worktreePath are usage errors', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const options = { buildDriver: () => fake.driver };
    expect(
      (await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath], options)).code,
    ).toBe(2);
    expect(
      (
        await runConductor(
          runtimeOf(dir),
          ['start', '--brief-request', briefPath, '--tier', '2', '--run-id', RUN_ID],
          options,
        )
      ).code,
    ).toBe(2);
    const withWorktree = writeBriefRequest(dir, { ...briefFixture(), worktreePath: '/tmp/example' });
    expect(
      (await runConductor(runtimeOf(dir), ['start', '--brief-request', withWorktree, '--tier', '2'], options))
        .code,
    ).toBe(2);
    expect(fake.startCalls).toHaveLength(0);
  });

  it('a start raises one attention item for a crashed start', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const crashedAttemptId = 'attempt-01JB0000000000000000000001';
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await runtime.execution.executionJournal.saveCapacityReservation({
      id: 'reservation-crashed-1',
      attemptId: crashedAttemptId,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-host-example',
      workOrderId: 'wo-example-1',
      reservedAtIso: new Date(Date.parse(NOW) - 61 * 60 * 1000).toISOString(),
      releasedAtIso: null,
    });
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(0);
    const items = await runtime.coordination.attentionItemRepository.list({ projectId: 'project-example-1' });
    expect(items).toHaveLength(1);
    expect(items[0]!.item).toMatchObject({
      kind: 'crashed-start',
      subject: { kind: 'attempt', ref: crashedAttemptId },
    });
  });

  it('a retry of the crashed attempt raises no attention item', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const crashedAttemptId = 'attempt-01JB0000000000000000000001';
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await runtime.execution.executionJournal.saveCapacityReservation({
      id: 'reservation-crashed-1',
      attemptId: crashedAttemptId,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-host-example',
      workOrderId: 'wo-example-1',
      reservedAtIso: new Date(Date.parse(NOW) - 10 * 60 * 1000).toISOString(),
      releasedAtIso: null,
    });
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(
      runtime,
      ['start', '--brief-request', briefPath, '--tier', '2', '--run-id', RUN_ID, '--attempt-id', crashedAttemptId],
      { stateDir: dir, buildDriver: () => fake.driver },
    );
    expect(result.code).toBe(0);
    const items = await runtime.coordination.attentionItemRepository.list({ projectId: 'project-example-1' });
    expect(items).toEqual([]);
  });

  it('a usage error persists no attention item for a crashed start', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const crashedAttemptId = 'attempt-01JB0000000000000000000001';
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await runtime.execution.executionJournal.saveCapacityReservation({
      id: 'reservation-crashed-1',
      attemptId: crashedAttemptId,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-host-example',
      workOrderId: 'wo-example-1',
      reservedAtIso: new Date(Date.parse(NOW) - 10 * 60 * 1000).toISOString(),
      releasedAtIso: null,
    });
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(2);
    const items = await runtime.coordination.attentionItemRepository.list({ projectId: 'project-example-1' });
    expect(items).toEqual([]);
  });

  it('a start raises no attention item for a candidate younger than the notice age (AD-2 pre-merge)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    const crashedAttemptId = 'attempt-01JB0000000000000000000001';
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await runtime.execution.executionJournal.saveCapacityReservation({
      id: 'reservation-crashed-1',
      attemptId: crashedAttemptId,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-host-example',
      workOrderId: 'wo-example-1',
      reservedAtIso: new Date(Date.parse(NOW) - 10 * 60 * 1000).toISOString(),
      releasedAtIso: null,
    });
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(0);
    const items = await runtime.coordination.attentionItemRepository.list({ projectId: 'project-example-1' });
    expect(items).toEqual([]);
  });

  it('a start warns when the crashed-start scan is incomplete', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    vi.spyOn(runtime.execution.executionJournal, 'listActiveReservations').mockRejectedValue(
      new Error('store unavailable'),
    );
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(0);
    expect(result.stderr.join('\n')).toContain('the crashed-start scan was incomplete');
  });

  it('a start warns when the crashed-start scan fails outright (AD-2 pre-merge)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    vi.spyOn(runtime.conductor.inspectLaneRuns, 'inspectLaneRuns').mockRejectedValue(new Error('runs unreadable'));
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(0);
    expect(result.stderr.join('\n')).toContain('the crashed-start scan failed');
  });

  it('status prints crashedStarts without an extra field and warns on stderr when the scan was incomplete (AD-2 pre-merge)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    vi.spyOn(runtime.execution.executionJournal, 'listActiveReservations').mockRejectedValue(
      new Error('store unavailable'),
    );
    const result = await runConductor(runtime, ['status'], { stateDir: dir });
    const document = JSON.parse(result.stdout.join(''));
    expect(document).not.toHaveProperty('crashedStartsIncomplete');
    expect(document.crashedStarts).toEqual([]);
    expect(result.stderr.join('\n')).toContain('conductor status: the crashed-start scan was incomplete');
  });
});

describe('conductor start guards (K7-7)', () => {
  it('a disabled conductor refuses before the brief file is read and the start port is called', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: false });
    const result = await runConductor(runtimeOf(dir), [
      'start',
      '--brief-request',
      '/nonexistent-example/brief.json',
      '--tier',
      '2',
    ], { stateDir: dir, buildDriver: () => fake.driver });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({ outcome: 'refused', reason: 'conductor-disabled' });
    expect(fake.startCalls).toHaveLength(0);
  });

  it('start without a state directory is a usage error', async () => {
    const result = await runConductor(runtimeOf(), ['start', '--brief-request', '/x.json', '--tier', '2']);
    expect(result.code).toBe(2);
    expect(result.stderr[0]).toContain('durable state directory');
  });

  it('start --dry-run and start --live are usage errors', async () => {
    const dir = tempStateDir();
    expect((await runConductor(runtimeOf(dir), ['start', '--dry-run'])).code).toBe(2);
    expect((await runConductor(runtimeOf(dir), ['start', '--live'])).code).toBe(2);
  });

  it('start --abandon works while the conductor is disabled and without the enabled check', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: false });
    const result = await runConductor(runtimeOf(dir), [
      'start',
      '--abandon',
      '--run-id',
      RUN_ID,
      '--attempt-id',
      ATTEMPT_ID,
    ], { stateDir: dir, buildDriver: () => fake.driver });
    expect(result.code).toBe(0);
    expect(fake.abandonCalls).toHaveLength(1);
  });

  it('a present halt marker blocks start (KA4)', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir, makeInstallation({ conductorEnabled: true }));
    expect(await runtime.conductor.halt.set({ halted: true, nowIso: NOW })).toMatchObject({
      outcome: 'changed',
    });
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true });
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '1'], {
      stateDir: dir,
      // The refusal comes from the real live start composition (the port the
      // CLI wires in production), so the marker is consulted before any
      // write; the fake's start recorder stays unconsumed, proving no start
      // request reached a port.
      buildDriver: (liveRuntime, _mode, driverOptions) => ({
        ...fake.driver,
        start: buildLiveConductorDriver(liveRuntime, driverOptions).start,
      }),
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(fake.startCalls).toHaveLength(0);
  });
});

describe('conductor start AcceptanceSpec diagnostics (OG-3)', () => {
  /**
   * OG-3: the four `AcceptanceSpec` refusals pinned at the CLI boundary over
   * the live driver wiring. Every test spies only `profileRead`, `workspace`
   * and `attemptArtifact`, so no subprocess, clone, worktree or file
   * placement happens; the reserve, the repositories and the journals stay
   * real (in-memory), which is what makes the pinned reason the composition's
   * own answer rather than a fake's.
   */
  async function liveStartWithSpec(
    spec: Record<string, unknown>,
  ): Promise<{ readonly dir: string; readonly result: RunResult }> {
    const dir = tempStateDir();
    // CB2b: a non-platform project starts only on a host that declares it.
    const base = makeInstallation({ conductorEnabled: true });
    const localHost = base.hosts?.['local'];
    const installation = {
      ...base,
      hosts: {
        ...base.hosts,
        local: { ...localHost, runner: { ...localHost?.runner, projects: ['project-example-1'] } },
      },
    } as unknown as FleetInstallation;
    const runtime = runtimeOf(dir, installation);
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    const profile: ProjectProfileView = {
      projectId: 'project-example-1',
      status: 'active',
      repository: 'repo-example-1',
      clones: { local: { path: '/tmp/fleet-k7-clone', worktreeRoot: '/tmp/fleet-k7-worktrees' } },
      gateProcedures: [],
      revision: 1,
    };
    vi.spyOn(runtime.conductor.profileRead, 'readProjectProfile').mockResolvedValue(profile);
    vi.spyOn(runtime.execution.workspace, 'resolveBaseTip').mockResolvedValue({
      outcome: 'resolved',
      tip: 'a'.repeat(40),
    });
    vi.spyOn(runtime.execution.workspace, 'prepareLaneWorktree').mockResolvedValue({
      outcome: 'prepared',
    });
    vi.spyOn(runtime.execution.attemptArtifact, 'verifyIgnoredPaths').mockResolvedValue({
      outcome: 'ignored',
      checkedPaths: ['.lane/brief.md', '.lane/brief-manifest.json'],
    });
    vi.spyOn(runtime.execution.attemptArtifact, 'placeFrozenBrief').mockResolvedValue({
      outcome: 'placed',
      prosePath: '/tmp/fleet-k7-worktrees/example/.lane/brief.md',
      manifestPath: '/tmp/fleet-k7-worktrees/example/.lane/brief-manifest.json',
    });
    const briefPath = writeBriefRequest(dir, {
      ...briefFixture(),
      allowedPathPrefixes: ['packages/example/src'],
      proseMarkdown: '# Task\n\nExample.\n',
      acceptanceSpec: spec,
    });
    // No `buildDriver` override: `startCommand` composes the live driver,
    // which is the path the four diagnostics must be pinned against.
    const result = await runConductor(runtime, ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
    });
    return { dir, result };
  }

  it.each([
    {
      name: 'shell string',
      argv: ['yarn test'],
      reason: 'brief-acceptance-spec-shell: AcceptanceSpec command 1 looks like a shell string; give each argument its own argv entry',
    },
    {
      name: 'shell basename',
      argv: ['/bin/sh', '-c', 'yarn test'],
      reason: 'brief-acceptance-spec-shell: AcceptanceSpec command 1 must not run a shell',
    },
    {
      name: 'empty argv',
      argv: [],
      reason: 'brief-rejected: AcceptanceSpec command 1 argv must hold 1 to 64 strings',
    },
    {
      name: 'argv[0] not a program',
      argv: ['--help'],
      reason: 'brief-rejected: AcceptanceSpec command 1 argv[0] must name a program',
    },
  ] as const)('$name is an incomplete brief start, exit 1', async ({ argv, reason }) => {
    const { result } = await liveStartWithSpec({
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv }],
    });
    expect(result.code).toBe(1);
    const document = parseDocument(result.stdout);
    expect(document).toMatchObject({ outcome: 'incomplete', step: 'brief', reason });
    expect(String(document.reason)).not.toContain('redacted');
  });

  it('a valid AcceptanceSpec still starts, exit 0 (OG-3 pins no change to what is accepted)', async () => {
    const { result } = await liveStartWithSpec({
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    });
    expect(result.code).toBe(0);
    expect(parseDocument(result.stdout)).toMatchObject({ outcome: 'started' });
  });
});

describe('conductor run --pass-concurrency (KF-34b)', () => {
  it('the cap constant is 4 (owner decision 2026-10-30)', () => {
    expect(PASS_CONCURRENCY_LIMIT).toBe(4);
  });

  it('the default passes no passConcurrency to the driver builder', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number; readonly passConcurrency?: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: (_runtime, _mode, driverOptions) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 1 }]]);
  });

  it.each<[string, readonly string[]]>([
    ['as a separate value', ['--max-active-runs', '2', '--pass-concurrency', '2']],
    ['glued with =', ['--max-active-runs=2', '--pass-concurrency=2']],
  ])('%s reaches the driver builder as { maxActiveRuns: 2, passConcurrency: 2 }', async (_label, extra) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number; readonly passConcurrency?: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: (_runtime, _mode, driverOptions) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 2, passConcurrency: 2 }]]);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it.each<[string, readonly string[]]>([
    ['above --max-active-runs', ['--max-active-runs', '2', '--pass-concurrency', '3']],
    ['above PASS_CONCURRENCY_LIMIT', ['--max-active-runs', '64', '--pass-concurrency', '5']],
    ['zero', ['--max-active-runs', '2', '--pass-concurrency', '0']],
    ['a non-numeric value', ['--max-active-runs', '2', '--pass-concurrency', 'x']],
    ['a missing value (flag last)', ['--max-active-runs', '2', '--pass-concurrency']],
    ['a repeated flag', ['--max-active-runs', '2', '--pass-concurrency', '2', '--pass-concurrency', '2']],
  ])('$1 is a usage error that builds no driver', async (_label, extra) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const built: unknown[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: () => {
        built.push(1);
        return fake.driver;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--pass-concurrency');
    expect(built).toHaveLength(0);
    expect(fake.passCalls).toHaveLength(0);
  });

  it('pass-concurrency first still reaches the driver builder (flag order does not matter)', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number; readonly passConcurrency?: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), [
      'run',
      '--live',
      '--once',
      '--pass-concurrency',
      '2',
      '--max-active-runs',
      '2',
    ], {
      stateDir: dir,
      buildDriver: (_runtime, _mode, driverOptions) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 2, passConcurrency: 2 }]]);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it('pass-concurrency above max-active-runs is a usage error even when pass-concurrency comes first', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const built: unknown[] = [];
    const result = await runConductor(runtimeOf(dir), [
      'run',
      '--live',
      '--once',
      '--pass-concurrency',
      '3',
      '--max-active-runs',
      '2',
    ], {
      stateDir: dir,
      buildDriver: () => {
        built.push(1);
        return fake.driver;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--pass-concurrency');
    expect(built).toHaveLength(0);
    expect(fake.passCalls).toHaveLength(0);
  });

  it('pass-concurrency at the --max-active-runs boundary is accepted', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number; readonly passConcurrency?: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), [
      'run',
      '--live',
      '--once',
      '--max-active-runs',
      '4',
      '--pass-concurrency',
      '4',
    ], {
      stateDir: dir,
      buildDriver: (_runtime, _mode, driverOptions) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 4, passConcurrency: 4 }]]);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it.each<[string, readonly string[]]>([
    ['at the default cap', ['--pass-concurrency', '1']],
  ])('%s is accepted without --max-active-runs (default 1)', async (_label, extra) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const seen: ReadonlyArray<{ readonly maxActiveRuns: number; readonly passConcurrency?: number }>[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: (_runtime, _mode, driverOptions) => {
        seen.push([driverOptions]);
        return fake.driver;
      },
    });
    expect(result.code).toBe(0);
    expect(seen).toEqual([[{ maxActiveRuns: 1, passConcurrency: 1 }]]);
    expect(fake.passCalls).toHaveLength(1);
    expect(fake.releaseCalls).toHaveLength(1);
  });

  it('pass-concurrency above the default max-active-runs (1) is a usage error', async () => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const built: unknown[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', '--pass-concurrency', '2'], {
      stateDir: dir,
      buildDriver: () => {
        built.push(1);
        return fake.driver;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--pass-concurrency');
    expect(built).toHaveLength(0);
    expect(fake.passCalls).toHaveLength(0);
  });

  it.each<[string, readonly string[]]>([
    ['a negative value', ['--pass-concurrency', '-1']],
    ['a fractional value', ['--pass-concurrency', '1.5']],
    ['an empty glued value', ['--pass-concurrency=']],
  ])('$1 is a usage error that builds no driver', async (_label, extra) => {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [completedPass()] });
    const built: unknown[] = [];
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once', ...extra], {
      stateDir: dir,
      buildDriver: () => {
        built.push(1);
        return fake.driver;
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--pass-concurrency');
    expect(built).toHaveLength(0);
    expect(fake.passCalls).toHaveLength(0);
  });

  it('the dry-run path validates pass-concurrency the same way', async () => {
    const dir = tempStateDir();
    const result = await runConductor(runtimeOf(dir), [
      'run',
      '--dry-run',
      '--once',
      '--max-active-runs',
      '1',
      '--pass-concurrency',
      '2',
    ], { stateDir: dir });
    expect(result.code).toBe(2);
    expect(result.stderr.join('\n')).toContain('--pass-concurrency');
  });
});

describe('the live wiring reaches no host in tests (K7-7)', () => {
  it('start over a runtime with no installation refuses no-host and never dispatches', async () => {
    const dir = tempStateDir();
    const runtime = runtimeOf(dir);
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: 'a'.repeat(40),
      ownedPaths: ['packages/example/src'],
      policyRevision: 'policy-example-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    expect(
      await seedProfile(runtime, {
        projectId: 'project-example-1',
        displayName: 'Example Project',
        repository: 'repo-example-1',
        designatedDispatcherHost: 'orchestrator-example',
        policyRevision: 'policy-example-1',
        maxConcurrentLanes: 2,
        runnerCapabilities: {},
        nowIso: NOW,
      }),
    ).toMatchObject({ outcome: 'registered' });
    const driver = buildLiveDriver(runtime);
    const result = await driver.start!.startLaneRun({
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      tier: 2,
      runPolicyRevision: 'policy:conductor@0123456789ab',
      // RB4: the static pre-reserve brief check replays prepare's request-only
      // refusals, so the brief must be valid on its face for the no-host
      // refusal to be reached.
      brief: { ...briefFixture(), allowedPathPrefixes: ['packages/example/src'] } as never,
      nowIso: NOW,
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'no-host' });
  });

  it('the live wiring builds and dispatches nothing on an empty state directory', async () => {
    const runtime = runtimeOf(tempStateDir());
    const driver = buildLiveDriver(runtime, 1);
    const pass = await driver.pass.runPass({ holderId: HOLDER, nowIso: NOW });
    expect(pass).toMatchObject({ outcome: 'completed', halted: false, progressed: false, runs: [] });
    // The pass took the driver lease, so releasing releases exactly it.
    expect(await driver.pass.releaseLeases({ holderId: HOLDER, nowIso: NOW })).toEqual({ released: 1, releaseFailed: false });
    expect(driver.policy.enabled).toBe(false);
  });
});

describe('laneRunnerCandidateHosts passes runner rank and availability only when present (AB-TP3B)', () => {
  function installationWith(runner: Record<string, unknown>): FleetInstallation {
    return {
      schemaVersion: 2,
      hosts: {
        local: {
          transport: 'local',
          worktreeRoot: '/tmp/fleet-k7-worktrees',
          roles: ['lane-runner'],
          runner: runner as never,
        },
      },
      forge: FORGE_NONE,
    } as unknown as FleetInstallation;
  }

  it('passes host.runner.rank and host.runner.availability through when present', () => {
    const candidates = laneRunnerCandidateHosts(
      installationWith({ kind: 'opencode', port: 46000, rank: 7, availability: 'draining' }),
    );
    expect(candidates).toHaveLength(1);
    expect(candidates?.[0]).toMatchObject({ name: 'local', rank: 7, availability: 'draining' });
  });

  it('omits the rank and availability keys when the installation declares neither', () => {
    const candidates = laneRunnerCandidateHosts(
      installationWith({ kind: 'opencode', port: 46000 }),
    );
    expect(candidates).toHaveLength(1);
    const first = candidates?.[0] as unknown as Record<string, unknown>;
    expect(Object.hasOwn(first, 'rank')).toBe(false);
    expect(Object.hasOwn(first, 'availability')).toBe(false);
  });

  it('returns undefined for a non-v2 installation (legacy path)', () => {
    expect(
      laneRunnerCandidateHosts({ schemaVersion: 1 } as unknown as FleetInstallation),
    ).toBeUndefined();
    expect(laneRunnerCandidateHosts(undefined)).toBeUndefined();
  });
});

/** Build the real live driver (the same call the CLI makes without the test seam). */
function buildLiveDriver(runtime: FleetCliRuntime, maxActiveRuns = 1): ConductorDriver {
  return buildLiveConductorDriver(runtime, { maxActiveRuns });
}

describe('admission blockers in start and run output (AB-CB10)', () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(0x07);
  const DEL = String.fromCharCode(0x7f);
  const C1 = String.fromCharCode(0x9b);
  // Credential-shaped values are built at run time so no secret-shaped literal sits in this file.
  const tokenShaped = `gh${'p'}_${'a1B2'.repeat(8)}`;
  const assignmentShaped = `src/${'pass'}${'word'}=hunter22`;
  const RUN_A = 'run-01JB0000000000000000000001';
  const ATT_A = 'attempt-01JB000000000000000000001';
  const hasControl = (text: string): boolean =>
    Array.from(text).some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });

  async function startWith(blockedBy: unknown) {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({
      enabled: true,
      startResult: { outcome: 'no-capacity', ...(blockedBy === undefined ? {} : { blockedBy }) } as StartLaneRunResult,
    });
    return runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
  }

  async function runWith(step: AdvanceLaneRunResult) {
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [forgePass([step])] });
    return runConductor(runtimeOf(dir), ['run', '--live', '--once'], { stateDir: dir, buildDriver: () => fake.driver });
  }

  const waiting = (blockedBy?: unknown): AdvanceLaneRunResult =>
    ({ outcome: 'waiting', reason: 'admission', ...(blockedBy === undefined ? {} : { blockedBy }) }) as AdvanceLaneRunResult;

  it('IDs and a closed path code printed: start names blockers and the first overlap code on stderr, never the raw path', async () => {
    const blockedBy = {
      runIds: [RUN_A],
      attemptIds: [ATT_A],
      overlaps: [{ kind: 'run', id: RUN_A, path: 'packages/a/src' }, { kind: 'run', id: RUN_A, path: 'packages/b/src' }],
    };
    const result = await startWith(blockedBy);
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({
      outcome: 'no-capacity',
      blockedBy: { ...blockedBy, overlaps: blockedBy.overlaps.map((overlap) => ({ ...overlap, path: 'path-overlap' })) },
    });
    expect(result.stderr.join('')).toContain(`conductor start: blocked by 1 run(s) and 1 reservation(s): ${RUN_A} (path-overlap), ${ATT_A}\n`);
    expect(result.stderr.join('')).not.toContain('packages/');
    expect(result.stdout.join('')).not.toContain('packages/');
  });

  it('start emits the closed reason and pending dependency ids on stdout for a dependency-pending refusal', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({
      enabled: true,
      startResult: {
        outcome: 'no-capacity',
        reason: 'dependency-pending',
        blockedBy: { runIds: [], attemptIds: [], pendingDependencies: ['wo-prereq-1'] },
      } as StartLaneRunResult,
    });
    const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({
      outcome: 'no-capacity',
      reason: 'dependency-pending',
      blockedBy: { runIds: [], attemptIds: [], pendingDependencies: ['wo-prereq-1'] },
    });
    expect(result.stderr.join('')).toContain('pending dependencies: wo-prereq-1');
  });

  it('start names a red base branch as the reason on stdout', async () => {
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const fake = makeFakeDriver({ enabled: true, startResult: { outcome: 'no-capacity', reason: 'base-red' } });
    const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(result.code).toBe(1);
    expect(parseDocument(result.stdout)).toEqual({ outcome: 'no-capacity', reason: 'base-red' });
  });

  it('start omits an unrecognised, non-string or accessor admission reason', async () => {
    for (const reason of ['bogus', 7, null, {}]) {
      const dir = tempStateDir();
      const briefPath = writeBriefRequest(dir, briefFixture());
      const fake = makeFakeDriver({ enabled: true, startResult: { outcome: 'no-capacity', reason } as unknown as StartLaneRunResult });
      const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
        stateDir: dir,
        buildDriver: () => fake.driver,
      });
      expect(parseDocument(result.stdout), String(reason)).toEqual({ outcome: 'no-capacity' });
    }
    const dir = tempStateDir();
    const briefPath = writeBriefRequest(dir, briefFixture());
    const accessor: Record<string, unknown> = { outcome: 'no-capacity' };
    Object.defineProperty(accessor, 'reason', { enumerable: true, get: () => 'dependency-pending' });
    const fake = makeFakeDriver({ enabled: true, startResult: accessor as unknown as StartLaneRunResult });
    const result = await runConductor(runtimeOf(dir), ['start', '--brief-request', briefPath, '--tier', '2'], {
      stateDir: dir,
      buildDriver: () => fake.driver,
    });
    expect(parseDocument(result.stdout)).toEqual({ outcome: 'no-capacity' });
  });

  it('IDs and a closed path code printed: run logs the waiting admission step and carries sanitized blockedBy on stdout', async () => {
    const blockedBy = { runIds: [RUN_A], attemptIds: [], overlaps: [{ kind: 'run', id: RUN_A, path: 'packages/a/src' }] };
    const result = await runWith(waiting(blockedBy));
    expect(result.code).toBe(0);
    const line = parseDocument(result.stdout) as { runs: Array<{ steps: unknown[] }> };
    expect(line.runs[0].steps[0]).toEqual({
      outcome: 'waiting',
      reason: 'admission',
      blockedBy: { ...blockedBy, overlaps: [{ kind: 'run', id: RUN_A, path: 'path-overlap' }] },
    });
    expect(result.stderr.join('')).toContain(`conductor run: ${RUN_ID} blocked by 1 run(s) and 0 reservation(s): ${RUN_A} (path-overlap)`);
  });

  it('waiting admission without blockedBy logs nothing and completes pass', async () => {
    const result = await runWith(waiting());
    expect(result.code).toBe(0);
    expect(result.stderr.join('')).not.toContain('blocked by');
    const line = parseDocument(result.stdout) as { runs: Array<{ steps: unknown[] }> };
    expect(line.runs[0].steps[0]).toEqual({ outcome: 'waiting', reason: 'admission' });
  });

  it('a waiting admission step whose blockedBy is an own accessor never runs it and prints no blockedBy', async () => {
    let calls = 0;
    const step: Record<string, unknown> = { outcome: 'waiting', reason: 'admission' };
    Object.defineProperty(step, 'blockedBy', {
      enumerable: true,
      get: () => {
        calls += 1;
        throw new Error('getter ran');
      },
    });
    const result = await runWith(step as unknown as AdvanceLaneRunResult);
    expect(calls).toBe(0);
    expect(result.code).toBe(0);
    const line = parseDocument(result.stdout) as { runs: Array<{ steps: unknown[] }> };
    expect(line.runs[0].steps[0]).toEqual({ outcome: 'waiting', reason: 'admission' });
  });

  it('only the last step of a run is logged, and only when it waits on admission', async () => {
    const blockedBy = { runIds: [RUN_A], attemptIds: [] };
    const dir = tempStateDir();
    const fake = makeFakeDriver({ enabled: true, passes: [forgePass([waiting(blockedBy), { outcome: 'done' }])] });
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], { stateDir: dir, buildDriver: () => fake.driver });
    expect(result.stderr.join('')).not.toContain('blocked by');
  });

  it('more than 5 blockers truncated with +N more and oversized array (> 10_000) read up to cap without dropping counts', () => {
    const seven = Array.from({ length: 7 }, (_v, i) => `run-0${i}`);
    expect(formatAdmissionNoCapacityLog({ runIds: seven, attemptIds: [] })).toBe(
      'blocked by 7 run(s) and 0 reservation(s): run-00, run-01, run-02, run-03, run-04, +2 more',
    );
    const huge = Array.from({ length: 10_005 }, (_v, i) => `run-${i}`);
    const line = formatAdmissionNoCapacityLog({ runIds: huge, attemptIds: [] });
    expect(line).toContain('blocked by 10005 run(s) and 0 reservation(s)');
    expect(line).toContain('+10000 more');
    const sanitized = sanitizeAdmissionBlockersForOutput({ runIds: huge, attemptIds: [] });
    expect(sanitized?.runIds).toHaveLength(10_000);
    expect(sanitized?.runIds[9_999]).toBe('run-9999');
  });

  it('plus-N more uses full array length when non-string entries are present', () => {
    const line = formatAdmissionNoCapacityLog({ runIds: ['a', 'b', 'c', 'd', 'e', 42], attemptIds: [] });
    expect(line).toContain('6 run(s)');
    expect(line).toContain(', +1 more');
  });

  it('unreadable blocker reported separately and counted', () => {
    const line = formatAdmissionNoCapacityLog({ runIds: ['run-x'], attemptIds: [], unreadable: ['run-x'] });
    expect(line).toBe('blocked by 1 run(s) and 0 reservation(s): run-x; unreadable work order: run-x');
    const many = formatAdmissionNoCapacityLog({ runIds: [], attemptIds: [], unreadable: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    expect(many).toContain('unreadable work order: a, b, c, d, e, +2 more');
  });

  it('malformed blockedBy fields fail closed without throwing', () => {
    expect(formatAdmissionNoCapacityLog({ runIds: [1, null], attemptIds: [{}] })).toBe('blocked by 2 run(s) and 1 reservation(s)');
    expect(formatAdmissionNoCapacityLog({})).toBeNull();
    expect(formatAdmissionNoCapacityLog({ runIds: [], attemptIds: [] })).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput({ runIds: [1, 'ok'], attemptIds: 'x', overlaps: [{ kind: 'bad', id: 1, path: 2 }] })).toEqual({
      runIds: ['ok'],
      attemptIds: [],
      overlaps: [],
    });
  });

  it('non-array blockedBy fields do not throw and fail closed', () => {
    expect(formatAdmissionNoCapacityLog({ runIds: {}, attemptIds: 'x', unreadable: {}, overlaps: 'x' })).toBeNull();
    expect(formatAdmissionNoCapacityLog([RUN_A])).toBeNull();
    expect(formatAdmissionNoCapacityLog('run')).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput([RUN_A])).toBeUndefined();
    expect(sanitizeAdmissionBlockersForOutput('x')).toBeUndefined();
  });

  it('null blockedBy and null overlap entries fail closed', () => {
    expect(formatAdmissionNoCapacityLog(null)).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput(null)).toBeUndefined();
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], overlaps: [null, 3, [], { kind: 'run', id: RUN_A, path: 'p/x' }] })).toBe(
      `blocked by 1 run(s) and 0 reservation(s): ${RUN_A} (path-overlap)`,
    );
  });

  it('returns null for undefined blockedBy', () => {
    expect(formatAdmissionNoCapacityLog(undefined)).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput(undefined)).toBeUndefined();
  });

  it('throwing getter on blockedBy or overlap is never invoked and fails closed', () => {
    let calls = 0;
    const withGetter = (): Record<string, unknown> => {
      const record: Record<string, unknown> = {};
      Object.defineProperty(record, 'runIds', { enumerable: true, get: () => { calls += 1; throw new Error('getter ran'); } });
      return record;
    };
    expect(formatAdmissionNoCapacityLog(withGetter())).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput(withGetter())).toEqual({ runIds: [], attemptIds: [] });
    const overlap: Record<string, unknown> = { kind: 'run', id: RUN_A };
    Object.defineProperty(overlap, 'path', { enumerable: true, get: () => { calls += 1; throw new Error('getter ran'); } });
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], overlaps: [overlap] })).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`);
    expect(calls).toBe(0);
  });

  it('revoked Proxy as blockedBy or nested array/overlap fails closed without throwing', () => {
    const revoked = (target: object): object => {
      const { proxy, revoke } = Proxy.revocable(target, {});
      revoke();
      return proxy;
    };
    const throwingTrap = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('trap'); } });
    expect(formatAdmissionNoCapacityLog(revoked({}))).toBeNull();
    expect(formatAdmissionNoCapacityLog(throwingTrap)).toBeNull();
    expect(sanitizeAdmissionBlockersForOutput(revoked({}))).toBeUndefined();
    expect(formatAdmissionNoCapacityLog({ runIds: revoked([]), attemptIds: [ATT_A] })).toBe(`blocked by 0 run(s) and 1 reservation(s): ${ATT_A}`);
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], overlaps: revoked([]) })).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`);
    expect(formatAdmissionNoCapacityLog({ runIds: [RUN_A], attemptIds: [], overlaps: [revoked({})] })).toBe(`blocked by 1 run(s) and 0 reservation(s): ${RUN_A}`);
    expect(sanitizeAdmissionBlockersForOutput({ runIds: [RUN_A], attemptIds: revoked([]), unreadable: revoked([]) })).toEqual({ runIds: [RUN_A], attemptIds: [] });
  });

  it('credential-shaped blocker IDs and paths are redacted in both stdout JSON and stderr', async () => {
    const blockedBy = {
      runIds: [tokenShaped],
      attemptIds: [ATT_A],
      unreadable: [tokenShaped],
      overlaps: [{ kind: 'attempt', id: ATT_A, path: assignmentShaped }],
    };
    const started = await startWith(blockedBy);
    const ran = await runWith(waiting(blockedBy));
    for (const output of [started.stdout.join(''), started.stderr.join(''), ran.stdout.join(''), ran.stderr.join('')]) {
      expect(output).not.toContain(tokenShaped);
      expect(output).not.toContain('hunter22');
    }
    expect(started.stderr.join('')).toContain('[REDACTED]');
    expect(parseDocument(started.stdout)).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: ['[REDACTED]'], attemptIds: [ATT_A], unreadable: ['[REDACTED]'], overlaps: [{ kind: 'attempt', id: ATT_A, path: 'path-overlap' }] },
    });
  });

  it('ordinary paths are never echoed: the log line names the closed code instead', () => {
    const path = 'packages/task-queue-handlers/src';
    const line = formatAdmissionNoCapacityLog({ runIds: ['run-1'], attemptIds: [], overlaps: [{ kind: 'run', id: 'run-1', path }] });
    expect(line).toContain('run-1 (path-overlap)');
    expect(line).not.toContain(path);
  });

  it('ANSI escape sequences and control characters are stripped from stderr log', async () => {
    const hostile = `${ESC}[31mred${ESC}[0m-${ESC}]8;;http://x${BEL}link${ESC}]8;;${BEL}-${BEL}-${DEL}-${C1}1m-end`;
    const blockedBy = { runIds: [`run-${hostile}`], attemptIds: [], overlaps: [{ kind: 'run', id: `run-${hostile}`, path: `p/${hostile}` }] };
    const started = await startWith(blockedBy);
    const ran = await runWith(waiting(blockedBy));
    for (const stderr of [started.stderr.join(''), ran.stderr.join('')]) {
      expect(hasControl(stderr.split('\n').join(''))).toBe(false);
      expect(stderr).toContain('run-red-link');
    }
    expect(started.stderr).toHaveLength(1);
  });

  it('an oversized run id is bounded in the run log line', async () => {
    const dir = tempStateDir();
    const longId = `run-${'q'.repeat(5000)}`;
    const fake = makeFakeDriver({
      enabled: true,
      passes: [completedPass({ runs: [{ runId: longId, outcome: 'advanced', steps: [waiting({ runIds: [RUN_A], attemptIds: [] })] }] })],
    });
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], { stateDir: dir, buildDriver: () => fake.driver });
    const line = result.stderr.find((entry) => entry.startsWith('conductor run: ')) ?? '';
    expect(line).toContain(`${'q'.repeat(100)}...`);
    expect(line.length).toBeLessThan(400);
  });

  it('oversized ID and unreadable item are bounded in stderr', () => {
    const big = 'x'.repeat(3_000_000);
    const line = formatAdmissionNoCapacityLog({ runIds: [big], attemptIds: [], unreadable: [big], overlaps: [{ kind: 'run', id: big, path: 'y'.repeat(1000) }] });
    expect(line).not.toBeNull();
    expect((line ?? '').length).toBeLessThan(120 + 240 + 400);
    expect(line).toContain(`${'x'.repeat(117)}...`);
    const mid = 'z'.repeat(500);
    const midLine = formatAdmissionNoCapacityLog({ runIds: ['r'], attemptIds: [], overlaps: [{ kind: 'run', id: 'r', path: mid }] });
    expect(midLine).toContain('r (path-overlap)');
    expect(midLine).not.toContain('zzz');
    expect(sanitizeAdmissionBlockersForOutput({ runIds: [big], attemptIds: [] })?.runIds[0]).toHaveLength(4096);
  });
});


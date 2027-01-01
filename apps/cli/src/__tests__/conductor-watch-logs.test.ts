import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstallation, resolveConductorPolicy, type FleetInstallation } from '@fleet/installation';
import {
  LocalExecutor,
  type AttemptRecord,
  type LaneRunRecord,
  type ReapLaneWorktreesRequest,
  type ReapLaneWorktreesResult,
  type RunConductorPassResult,
  type SyncWatchLogsPort,
  type SyncWatchLogsRequest,
  type SyncWatchLogsResult,
} from '@fleet/work-execution';
import { describe, expect, it, vi } from 'vitest';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand } from '../conductor.js';
import type { ConductorDriver } from '../conductor-wiring.js';
import {
  composeConductorWatchLogs,
  ConductorWatchLogs,
  CoordinatedWatchLogWriter,
  watchLogsStepAllowed,
} from '../conductor-watch-logs.js';
const RUN_IDS = Array.from({ length: 5 }, (_, index) => `run-01JB${index.toString().padStart(22, '0')}`);
const ATTEMPT_ID = 'attempt-watch-log';
const SESSION_ID = 'ses_watch_log';
type CompletedPass = Extract<RunConductorPassResult, { readonly outcome: 'completed' }>;
function counters(overrides: Partial<SyncWatchLogsResult> = {}): SyncWatchLogsResult {
  return {
    overlapped: 0, synced: 0, missing: 0, skippedByCap: 0, skippedByDeadline: 0,
    unsettled: 0, overlong: 0, restarted: 0, errors: 0, cut: 0, ...overrides,
  };
}
function passOf(runIds: readonly string[], halted = false): CompletedPass {
  return {
    outcome: 'completed',
    halted,
    progressed: false,
    runs: runIds.map((runId) => ({ runId, outcome: 'advanced', steps: [] })),
    attention: [],
  };
}
function runRecord(runId: string, attemptId = ATTEMPT_ID): LaneRunRecord {
  return { runId, attemptIds: [attemptId], parked: null } as unknown as LaneRunRecord;
}
function attemptRecord(worktreePath = '/worktrees/run'): AttemptRecord {
  return {
    state: 'running', sessionId: SESSION_ID, worktreePath,
    runner: { kind: 'opencode', hostName: 'local' },
  } as unknown as AttemptRecord;
}
function reaped(
  removed: readonly string[] = [],
  alreadyRemoved: readonly string[] = [],
  dryRun = false,
): ReapLaneWorktreesResult {
  return {
    outcome: 'reaped', dryRun, refused: [], skipped: [], journalFailed: [],
    removed: removed.map((runId) => ({ runId, branchTip: dryRun ? null : 'a'.repeat(40) })),
    alreadyRemoved: alreadyRemoved.map((runId) => ({ runId })),
  };
}
function runtimeWith(options: {
  readonly installation?: FleetInstallation;
  readonly runs?: ReadonlyMap<string, LaneRunRecord>;
  readonly attempt?: AttemptRecord | null;
  readonly get?: (runId: string) => Promise<LaneRunRecord | null>;
  readonly find?: (attemptId: string) => Promise<AttemptRecord | null>;
  readonly reap?: (request: ReapLaneWorktreesRequest) => Promise<ReapLaneWorktreesResult>;
  readonly executorForHostName?: FleetCliRuntime['execution']['executorForHostName'];
} = {}): FleetCliRuntime {
  const get = options.get ?? vi.fn(async (runId: string) => options.runs?.get(runId) ?? null);
  const find = options.find ?? vi.fn(async () => options.attempt ?? attemptRecord());
  const reap = options.reap ?? vi.fn(async () => reaped());
  return {
    ...(options.installation === undefined ? {} : { installation: options.installation }),
    execution: {
      attemptRepository: { findAttemptById: find },
      executorForHostName:
        options.executorForHostName ?? vi.fn(() => ({ ok: false as const, reason: 'unresolved' })),
    },
    conductor: { laneRunRepository: { get }, reapLaneWorktrees: { reapLaneWorktrees: reap } },
  } as unknown as FleetCliRuntime;
}
function controllerWith(
  runtime: FleetCliRuntime,
  sync: Pick<SyncWatchLogsPort, 'syncWatchLogs'>,
  removeForRun: (runId: string) => Promise<{ readonly outcome: 'removed' | 'absent' | 'refused' }> = async () => ({
    outcome: 'removed',
  }),
): { readonly controller: ConductorWatchLogs; readonly lines: string[] } {
  const lines: string[] = [];
  const controller = new ConductorWatchLogs({
    runtime,
    sync,
    writer: { removeForRun },
    print: (line) => lines.push(line),
  });
  return { controller, lines };
}
function installationWith(watchLogs: boolean, worktreeRoot = '/worktrees'): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local', worktreeRoot, roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode', port: 46000, maxLanes: 2,
          capabilities: {
            networkEgressRestricted: true, cpuAndMemoryLimited: true,
            processTreeTermination: true, filesystemScope: 'scoped-worktree',
          },
        },
      },
    },
    forge: { mode: 'none' },
    policy: { conductor: { enabled: true, watchLogs: { enabled: watchLogs } } },
  };
}
describe('conductor watch logs', () => {
  it('wires nothing when the watch log key is off', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-off-'));
    const executorForHostName = vi.fn(() => ({ ok: false as const, reason: 'unresolved' }));
    const runtime = runtimeWith({ installation: installationWith(false), executorForHostName });
    const print = vi.fn();
    expect(composeConductorWatchLogs(runtime, stateDir, print)).toBeNull();
    expect(executorForHostName).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, 'watch-logs'))).toBe(false);
  });
  it('starts the step after the pass with the running runs when the key is on', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-driver-'));
    const installation = installationWith(true);
    const runtime = createFleetCliRuntime({
      stateDir,
      installation,
      runSubprocess: () => {
        throw new Error('the driver test must not start a subprocess');
      },
      env: {},
    });
    const order: string[] = [];
    const get = vi.fn(async () => {
      order.push('read');
      return runRecord(RUN_IDS[0]!);
    });
    Object.assign(runtime.conductor.laneRunRepository, { get });
    Object.assign(runtime.execution.attemptRepository, { findAttemptById: vi.fn(async () => attemptRecord()) });
    const driver: ConductorDriver = {
      pass: {
        runPass: async () => {
          order.push('pass');
          return passOf([RUN_IDS[0]!]);
        },
        releaseLeases: async () => ({ released: 0, releaseFailed: false }),
      },
      start: null,
      policy: resolveConductorPolicy(installation.policy),
      runPolicyRevision: 'policy:test',
    };
    const stop = new AbortController();
    const output: string[] = [];
    const code = await conductorCommand(
      ['run', '--live'],
      { stdout: (text) => output.push(text), stderr: (text) => output.push(text) },
      runtime,
      {
        stateDir,
        stopSignal: stop.signal,
        buildDriver: () => driver,
        sleep: async () => stop.abort(),
        shadowObserver: null,
      },
    );
    expect(code).toBe(0);
    expect(order.slice(0, 2)).toEqual(['pass', 'read']);
    expect(get).toHaveBeenCalledWith(RUN_IDS[0]);
    expect(output.some((line) => line.includes('"watchLogs"'))).toBe(true);
  });
  it('leaves the pass result unchanged when the watch log step fails', async () => {
    const runtime = runtimeWith({ runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]) });
    const sync = { syncWatchLogs: vi.fn(async () => Promise.reject(new Error('failed'))) };
    const { controller, lines } = controllerWith(runtime, sync);
    const pass = passOf([RUN_IDS[0]!]);
    const before = structuredClone(pass);
    controller.start(pass);
    await controller.whenIdle();
    expect(pass).toEqual(before);
    expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { errors: 1 } });
  });
  it('never waits for the watch log step and starts no second one beside it', async () => {
    const runtime = runtimeWith({ runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]) });
    let release: ((result: SyncWatchLogsResult) => void) | undefined;
    const pending = new Promise<SyncWatchLogsResult>((resolve) => {
      release = resolve;
    });
    const sync = { syncWatchLogs: vi.fn(async () => pending) };
    const { controller, lines } = controllerWith(runtime, sync);
    controller.start(passOf([RUN_IDS[0]!]));
    controller.start(passOf([RUN_IDS[0]!]));
    controller.start(passOf([]));
    await vi.waitFor(() => expect(sync.syncWatchLogs).toHaveBeenCalledTimes(1));
    expect(sync.syncWatchLogs).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(0);
    release?.(counters());
    await controller.whenIdle();
    expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { overlapped: 2 } });
  });
  it('starts no step for once, a dry run or a halted pass', async () => {
    expect(watchLogsStepAllowed({ mode: 'live', once: true, halted: false })).toBe(false);
    expect(watchLogsStepAllowed({ mode: 'dry-run', once: false, halted: false })).toBe(false);
    expect(watchLogsStepAllowed({ mode: 'live', once: false, halted: true })).toBe(false);
    expect(watchLogsStepAllowed({ mode: 'live', once: false, halted: false })).toBe(true);
    const runtime = runtimeWith({ runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]) });
    const sync = { syncWatchLogs: vi.fn(async () => counters()) };
    const { controller } = controllerWith(runtime, sync);
    controller.start(passOf([RUN_IDS[0]!], true));
    await controller.whenIdle();
    expect(sync.syncWatchLogs).not.toHaveBeenCalled();
  });
  it('skips the step when the run list cannot be read', async () => {
    const runtime = runtimeWith({ get: vi.fn(async () => Promise.reject(new Error('unreadable'))) });
    const sync = { syncWatchLogs: vi.fn(async () => counters()) };
    const { controller, lines } = controllerWith(runtime, sync);
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(sync.syncWatchLogs).not.toHaveBeenCalled();
    expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { errors: 1 } });
  });
  it('hands over every running run and turns the order', async () => {
    const runs = new Map(RUN_IDS.map((runId) => [runId, runRecord(runId)]));
    const runtime = runtimeWith({ runs });
    const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
    const { controller } = controllerWith(runtime, sync);
    controller.start(passOf(RUN_IDS));
    await controller.whenIdle();
    controller.start(passOf(RUN_IDS));
    await controller.whenIdle();
    const first = sync.syncWatchLogs.mock.calls[0]![0].runs.map((run) => run.runId);
    const second = sync.syncWatchLogs.mock.calls[1]![0].runs.map((run) => run.runId);
    expect(first).toEqual(RUN_IDS);
    expect(second).toEqual([RUN_IDS[4], RUN_IDS[0], RUN_IDS[1], RUN_IDS[2], RUN_IDS[3]]);
  });
  it('clears cached runs when every run filters out', async () => {
    let parked = false;
    const runtime = runtimeWith({
      get: vi.fn(async (runId: string) => {
        const record = runRecord(runId);
        return parked ? ({ ...record, parked: { reason: 'test' } } as unknown as LaneRunRecord) : record;
      }),
    });
    const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
    const { controller } = controllerWith(runtime, sync);
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    parked = true;
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(sync.syncWatchLogs.mock.calls[0]![0].runs).toHaveLength(1);
    expect(sync.syncWatchLogs.mock.calls[1]![0].runs).toEqual([]);
  });
  it('clears the cached runs when the pass reports none', async () => {
    const runtime = runtimeWith({ runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]) });
    const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
    const { controller } = controllerWith(runtime, sync);
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    controller.start(passOf([]));
    await controller.whenIdle();
    expect(sync.syncWatchLogs.mock.calls[0]![0].runs).toHaveLength(1);
    expect(sync.syncWatchLogs.mock.calls[1]![0].runs).toEqual([]);
  });
  it('removes a log again when an append settles after removal', async () => {
    let exists = false;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removeForRun = vi.fn(async () => {
      exists = false;
      return { outcome: 'removed' as const };
    });
    const writer = new CoordinatedWatchLogWriter({
      append: async () => {
        await gate;
        exists = true;
        return { outcome: 'appended', bytes: 1 };
      },
      size: async () => ({ outcome: 'absent' }),
      removeForRun,
    });
    const appending = writer.append(RUN_IDS[0]!, 'x\n');
    await writer.removeForReap(RUN_IDS[0]!);
    release?.();
    await appending;
    expect(exists).toBe(false);
    expect(removeForRun).toHaveBeenCalledTimes(2);
  });
  it('removes the watch log when the run worktree is removed', async () => {
    const result = reaped([RUN_IDS[0]!], [RUN_IDS[1]!]);
    const runtime = runtimeWith({ reap: vi.fn(async () => result) });
    const removeForRun = vi.fn(async (_runId: string) => ({ outcome: 'removed' as const }));
    const { controller } = controllerWith(runtime, { syncWatchLogs: vi.fn(async () => counters()) }, removeForRun);
    const wrapped = controller.runtimeForCleanup(runtime);
    const answer = await wrapped.conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: false });
    expect(answer).toBe(result);
    expect(removeForRun.mock.calls.map(([runId]) => runId)).toEqual([RUN_IDS[0], RUN_IDS[1]]);
  });
  it('keeps the watch log on a dry run of the clean-up', async () => {
    const runtime = runtimeWith({ reap: vi.fn(async () => reaped([RUN_IDS[0]!], [], true)) });
    const removeForRun = vi.fn(async (_runId: string) => ({ outcome: 'removed' as const }));
    const { controller } = controllerWith(runtime, { syncWatchLogs: vi.fn(async () => counters()) }, removeForRun);
    const wrapped = controller.runtimeForCleanup(runtime);
    await wrapped.conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: true });
    expect(removeForRun).not.toHaveBeenCalled();
  });
  it('counts a failed removal and never refuses the clean-up because of it', async () => {
    for (const failure of ['refused', 'throw', 'timeout'] as const) {
      const result = reaped(failure === 'timeout' ? [RUN_IDS[0]!, RUN_IDS[1]!] : [RUN_IDS[0]!]);
      const runtime = runtimeWith({
        runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]),
        reap: vi.fn(async () => result),
      });
      const removeForRun = vi.fn(async (_runId: string) => {
        if (failure === 'throw') throw new Error('failed');
        if (failure === 'timeout') return new Promise<never>(() => undefined);
        return { outcome: 'refused' as const };
      });
      const { controller, lines } = controllerWith(
        runtime,
        { syncWatchLogs: vi.fn(async () => counters()) },
        removeForRun,
      );
      const wrapped = controller.runtimeForCleanup(runtime);
      const startedAt = Date.now();
      const answer = await wrapped.conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: false });
      expect(answer).toBe(result);
      if (failure === 'timeout') {
        expect(removeForRun).toHaveBeenCalledTimes(1);
        expect(Date.now() - startedAt).toBeLessThan(1_900);
      }
      controller.start(passOf([]));
      await controller.whenIdle();
      expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { errors: 1 } });
    }
  });
  it('writes a redacted log from a real lane log through the real composition', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-real-'));
    const stateDir = join(root, 'state');
    const worktreeRoot = join(root, 'worktrees');
    const worktreePath = join(worktreeRoot, 'run');
    mkdirSync(join(worktreePath, '.lane'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const secret = `gh${'p_'}${'x'.repeat(36)}`;
    writeFileSync(join(worktreePath, '.lane', `ocm-run.${SESSION_ID}.log`), `token ${secret}\n`, { mode: 0o600 });
    const installationFile = join(root, 'fleet.json');
    writeFileSync(installationFile, JSON.stringify(installationWith(true, worktreeRoot)));
    const loaded = loadInstallation({ file: installationFile, env: {} });
    if (loaded.status !== 'loaded') throw new Error('installation fixture did not load');
    const runtime = runtimeWith({
      installation: loaded.installation,
      runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]),
      attempt: attemptRecord(worktreePath),
      executorForHostName: vi.fn(() => ({ ok: true as const, executor: new LocalExecutor() })),
    });
    const lines: string[] = [];
    const controller = composeConductorWatchLogs(runtime, stateDir, (line) => lines.push(line));
    expect(controller).not.toBeNull();
    controller?.start(passOf([RUN_IDS[0]!]));
    await controller?.whenIdle();
    const logPath = join(stateDir, 'watch-logs', `${RUN_IDS[0]}.log`);
    expect(readFileSync(logPath, 'utf8')).not.toContain(secret);
    expect(readFileSync(logPath, 'utf8')).toContain('[REDACTED:github-token]');
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { synced: 1 } });
  });
  it('copies the early lines of a resumed lane whose source log was replaced', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-resumed-'));
    const stateDir = join(root, 'state');
    const worktreeRoot = join(root, 'worktrees');
    const worktreePath = join(worktreeRoot, 'run');
    mkdirSync(join(worktreePath, '.lane'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const laneLog = join(worktreePath, '.lane', `ocm-run.${SESSION_ID}.log`);
    writeFileSync(laneLog, 'xxxxx\n', { mode: 0o600 });
    const installationFile = join(root, 'fleet.json');
    writeFileSync(installationFile, JSON.stringify(installationWith(true, worktreeRoot)));
    const loaded = loadInstallation({ file: installationFile, env: {} });
    if (loaded.status !== 'loaded') throw new Error('installation fixture did not load');
    const runtime = runtimeWith({
      installation: loaded.installation,
      runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]),
      attempt: attemptRecord(worktreePath),
      executorForHostName: vi.fn(() => ({ ok: true as const, executor: new LocalExecutor() })),
    });
    const controller = composeConductorWatchLogs(runtime, stateDir, () => undefined);
    expect(controller).not.toBeNull();
    const watchLog = join(stateDir, 'watch-logs', `${RUN_IDS[0]}.log`);
    controller?.start(passOf([RUN_IDS[0]!]));
    await controller?.whenIdle();
    expect(readFileSync(watchLog, 'utf8')).toBe('xxxxx\n');
    // The lane is resumed: its source log is a new and longer file at the same path.
    writeFileSync(laneLog, 'alpha\nbravo\ncharlie\n', { mode: 0o600 });
    controller?.start(passOf([]));
    await controller?.whenIdle();
    controller?.start(passOf([RUN_IDS[0]!]));
    await controller?.whenIdle();
    expect(readFileSync(watchLog, 'utf8')).toBe('alpha\nbravo\ncharlie\n');
  });
});

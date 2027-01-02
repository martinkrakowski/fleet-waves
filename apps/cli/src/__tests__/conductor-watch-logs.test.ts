import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstallation, resolveConductorPolicy, type FleetInstallation } from '@fleet/installation';
import {
  LocalExecutor,
  SyncWatchLogsUseCase,
  WatchLogWriterAdapter,
  type AttemptRecord,
  type LaneRunRecord,
  type ReapLaneWorktreesRequest,
  type ReapLaneWorktreesResult,
  type RunConductorPassResult,
  type SyncWatchLogsPort,
  type SyncWatchLogsRequest,
  type SyncWatchLogsResult,
  type WatchLogSourcePort,
} from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand } from '../conductor.js';
import type { ConductorDriver } from '../conductor-wiring.js';
import {
  composeConductorWatchLogs,
  ConductorWatchLogs,
  CoordinatedWatchLogWriter,
  watchLogsStepAllowed,
} from '../conductor-watch-logs.js';
import { MAX_REMEMBERED_REMOVALS, WatchLogRemovals } from '../conductor-watch-log-state.js';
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
  nowMs?: () => number,
): { readonly controller: ConductorWatchLogs; readonly lines: string[] } {
  const lines: string[] = [];
  const controller = new ConductorWatchLogs({
    runtime,
    sync,
    writer: { removeForRun },
    print: (line) => lines.push(line),
    ...(nowMs === undefined ? {} : { nowMs }),
  });
  return { controller, lines };
}
function installationWith(watchLogs: boolean | undefined, worktreeRoot = '/worktrees'): FleetInstallation {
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
    policy: {
      conductor: {
        enabled: true,
        ...(watchLogs === undefined ? {} : { watchLogs: { enabled: watchLogs } }),
      },
    },
  };
}
function writeWatchLog(stateDir: string, runId: string): string {
  mkdirSync(join(stateDir, 'watch-logs'), { mode: 0o700 });
  const logPath = join(stateDir, 'watch-logs', `${runId}.log`);
  writeFileSync(logPath, 'line\n', { mode: 0o600 });
  return logPath;
}
/** One pass of the real driver command with the key on; it stops at its first sleep. */
function driverRun(options: {
  readonly runPass: () => CompletedPass;
  readonly argv?: readonly string[];
  readonly get?: (runId: string) => Promise<LaneRunRecord | null>;
  readonly reap?: (request: ReapLaneWorktreesRequest) => Promise<ReapLaneWorktreesResult>;
  readonly reapMerged?: boolean;
  readonly watchLogs?: boolean | 'absent';
  readonly atSleep?: (lineWith: (part: string) => Promise<void>) => Promise<void>;
}): { readonly code: Promise<number>; readonly output: readonly string[]; readonly stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-driver-'));
  const installation = installationWith(options.watchLogs === 'absent' ? undefined : options.watchLogs ?? true);
  const runtime = createFleetCliRuntime({
    stateDir,
    installation,
    runSubprocess: () => {
      throw new Error('the driver test must not start a subprocess');
    },
    env: {},
  });
  Object.assign(runtime.conductor.laneRunRepository, { get: options.get ?? (async () => null) });
  Object.assign(runtime.execution.attemptRepository, { findAttemptById: async () => attemptRecord() });
  Object.assign(runtime.conductor.reapLaneWorktrees, {
    reapLaneWorktrees: options.reap ?? (async () => reaped()),
  });
  const resolved = resolveConductorPolicy(installation.policy);
  const { reaper } = resolved;
  const driver: ConductorDriver = {
    pass: {
      runPass: async () => options.runPass(),
      releaseLeases: async () => ({ released: 0, releaseFailed: false }),
    },
    start: null,
    policy: options.reapMerged === true
      ? { ...resolved, reaper: { ...reaper, enabled: true, repairs: { ...reaper.repairs, 'merged-worktree': true } } }
      : resolved,
    runPolicyRevision: 'policy:test',
  };
  const stop = new AbortController();
  const output: string[] = [];
  const waiting: { readonly part: string; readonly done: () => void }[] = [];
  const write = (text: string): void => {
    output.push(text);
    for (const { part, done } of waiting) if (text.includes(part)) done();
  };
  const lineWith = (part: string): Promise<void> =>
    new Promise((done) => {
      if (output.some((line) => line.includes(part))) done();
      else waiting.push({ part, done });
    });
  // The command starts one turn later, so the caller can prepare the state directory first.
  const code = Promise.resolve().then(() =>
    conductorCommand([...(options.argv ?? ['run', '--live'])], { stdout: write, stderr: write }, runtime, {
      stateDir,
      stopSignal: stop.signal,
      buildDriver: () => driver,
      sleep: async () => {
        await options.atSleep?.(lineWith);
        stop.abort();
      },
      shadowObserver: null,
    }),
  );
  return { code, output, stateDir };
}
/** The real composition over one local lane log; its reap answers that the run was removed. */
function realLane(prefix: string, text: string): {
  readonly controller: ConductorWatchLogs;
  readonly runtime: FleetCliRuntime;
  readonly laneLog: string;
  readonly watchLog: string;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, 'state');
  const worktreeRoot = join(root, 'worktrees');
  const worktreePath = join(worktreeRoot, 'run');
  mkdirSync(join(worktreePath, '.lane'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const laneLog = join(worktreePath, '.lane', `ocm-run.${SESSION_ID}.log`);
  writeFileSync(laneLog, text, { mode: 0o600 });
  const installationFile = join(root, 'fleet.json');
  writeFileSync(installationFile, JSON.stringify(installationWith(true, worktreeRoot)));
  const loaded = loadInstallation({ file: installationFile, env: {} });
  if (loaded.status !== 'loaded') throw new Error('installation fixture did not load');
  const runtime = runtimeWith({
    installation: loaded.installation,
    runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]),
    attempt: attemptRecord(worktreePath),
    executorForHostName: vi.fn(() => ({ ok: true as const, executor: new LocalExecutor() })),
    reap: async () => reaped([RUN_IDS[0]!]),
  });
  const controller = composeConductorWatchLogs(runtime, stateDir, () => undefined);
  if (controller === null) throw new Error('the watch log step was not composed');
  return { controller, runtime, laneLog, watchLog: join(stateDir, 'watch-logs', `${RUN_IDS[0]}.log`) };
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
  it.each([
    ['absent', {}],
    ['empty', { watchLogs: {} }],
    ['a string', { watchLogs: { enabled: 'true' } }],
    ['a number', { watchLogs: { enabled: 1 } }],
    ['null', { watchLogs: { enabled: null } }],
  ])('wires nothing when the watch log key is %s', (_name, block) => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-off-'));
    const installation = {
      ...installationWith(true), policy: { conductor: { enabled: true, ...block } },
    } as unknown as FleetInstallation;
    expect(composeConductorWatchLogs(runtimeWith({ installation }), stateDir, vi.fn())).toBeNull();
    expect(existsSync(join(stateDir, 'watch-logs'))).toBe(false);
  });
  it.each([undefined, '', '  '])('wires nothing without a state directory (%j)', (stateDir) => {
    const runtime = runtimeWith({ installation: installationWith(true) });
    expect(composeConductorWatchLogs(runtime, stateDir, vi.fn())).toBeNull();
  });
  it('starts the step after the pass with the running runs when the key is on', async () => {
    const order: string[] = [];
    const get = vi.fn(async () => {
      order.push('read');
      return runRecord(RUN_IDS[0]!);
    });
    const driven = driverRun({
      get,
      runPass: () => {
        order.push('pass');
        return passOf([RUN_IDS[0]!]);
      },
      atSleep: (lineWith) => lineWith('"watchLogs"'),
    });
    expect(await driven.code).toBe(0);
    expect(order.slice(0, 2)).toEqual(['pass', 'read']);
    expect(get).toHaveBeenCalledWith(RUN_IDS[0]);
  });
  it('reaches the sleep after a pass while the watch log step is still open', async () => {
    let release: ((record: LaneRunRecord | null) => void) | undefined;
    const held = new Promise<LaneRunRecord | null>((resolve) => {
      release = resolve;
    });
    const get = vi.fn(() => held);
    let printedAtSleep: boolean | undefined;
    const driven = driverRun({
      get,
      runPass: () => passOf([RUN_IDS[0]!]),
      atSleep: async () => {
        printedAtSleep = driven.output.some((line) => line.includes('"watchLogs"'));
        release?.(null);
      },
    });
    expect(await driven.code).toBe(0);
    expect(get).toHaveBeenCalledWith(RUN_IDS[0]);
    expect(printedAtSleep).toBe(false);
  });
  it('waits for or cancels an open watch-log step when the driver stops', async () => {
    let releaseRead: ((record: LaneRunRecord | null) => void) | undefined;
    const heldRead = new Promise<LaneRunRecord | null>((resolve) => {
      releaseRead = resolve;
    });
    const get = vi.fn(() => heldRead);
    const sync = { syncWatchLogs: vi.fn(async () => counters()) };
    const { controller } = controllerWith(runtimeWith({ get }), sync);
    controller.start(passOf([RUN_IDS[0]!]));
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
    const stopping = controller.stop(100);
    let stopSettled = false;
    void stopping.then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);
    releaseRead?.(runRecord(RUN_IDS[0]!));
    await stopping;
    expect(sync.syncWatchLogs).not.toHaveBeenCalled();
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(sync.syncWatchLogs).not.toHaveBeenCalled();

    const open = new Promise<SyncWatchLogsResult>(() => undefined);
    const openSync = { syncWatchLogs: vi.fn(() => open) };
    const openController = controllerWith(
      runtimeWith({ runs: new Map([[RUN_IDS[0]!, runRecord(RUN_IDS[0]!)]]) }),
      openSync,
    );
    openController.controller.start(passOf([RUN_IDS[0]!]));
    await vi.waitFor(() => expect(openSync.syncWatchLogs).toHaveBeenCalled());
    const startedAt = Date.now();
    await openController.controller.stop(1);
    expect(Date.now() - startedAt).toBeLessThan(100);

    let releaseDriver: ((record: LaneRunRecord | null) => void) | undefined;
    const driverRead = new Promise<LaneRunRecord | null>((resolve) => {
      releaseDriver = resolve;
    });
    const order: string[] = [];
    let stopCalled: (() => void) | undefined;
    const driverStopping = new Promise<void>((resolve) => {
      stopCalled = resolve;
    });
    const realStop = ConductorWatchLogs.prototype.stop;
    const stopSpy = vi.spyOn(ConductorWatchLogs.prototype, 'stop').mockImplementation(async function (
      this: ConductorWatchLogs,
      waitMs?: number,
    ) {
      stopCalled?.();
      await realStop.call(this, waitMs);
      order.push('step stopped');
    });
    try {
      const driven = driverRun({ get: vi.fn(() => driverRead), runPass: () => passOf([RUN_IDS[0]!]) });
      const ended = driven.code.then((code) => {
        order.push('driver ended');
        return code;
      });
      // The real driver writes its state to the disk before it stops, so the wait ends with the stop itself or,
      // without one, with the driver, and not after a fixed time.
      await Promise.race([driverStopping, ended]);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(order).toEqual([]);
      releaseDriver?.(runRecord(RUN_IDS[0]!));
      expect(await ended).toBe(0);
      expect(order).toEqual(['step stopped', 'driver ended']);
      expect(driven.output.some((line) => line.includes('"watchLogs"'))).toBe(false);
    } finally {
      stopSpy.mockRestore();
    }
  });
  it('starts no watch log step in a driver that runs once', async () => {
    const get = vi.fn(async () => runRecord(RUN_IDS[0]!));
    const driven = driverRun({ argv: ['run', '--live', '--once'], get, runPass: () => passOf([RUN_IDS[0]!]) });
    expect(await driven.code).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });
  it('starts no watch-log step in the driver during dry-run, halt, or when the key is off', async () => {
    const startSpy = vi.spyOn(ConductorWatchLogs.prototype, 'start');
    const cleanupSpy = vi.spyOn(ConductorWatchLogs.prototype, 'runtimeForCleanup');
    let sleeps = 0;
    try {
      // Without --once: the loop goes on to its sleep, so only the dry run can keep the step away.
      const dryRun = driverRun({
        argv: ['run', '--dry-run'],
        runPass: () => passOf([RUN_IDS[0]!]),
        atSleep: async () => {
          sleeps += 1;
        },
      });
      const dryRunLog = writeWatchLog(dryRun.stateDir, RUN_IDS[0]!);
      expect(await dryRun.code).toBe(0);
      expect(sleeps).toBe(1);
      expect(dryRun.output.some((line) => line.includes('"outcome":"completed"'))).toBe(true);
      expect(cleanupSpy).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect(readFileSync(dryRunLog, 'utf8')).toBe('line\n');
      expect(existsSync(join(dryRun.stateDir, 'watch-logs', `${RUN_IDS[1]!}.log`))).toBe(false);
      expect(dryRun.output.some((line) => line.includes('"watchLogs"'))).toBe(false);
    } finally {
      startSpy.mockRestore();
      cleanupSpy.mockRestore();
    }

    const haltedGet = vi.fn(async () => runRecord(RUN_IDS[0]!));
    const halted = driverRun({ get: haltedGet, runPass: () => passOf([RUN_IDS[0]!], true) });
    const haltedLog = writeWatchLog(halted.stateDir, RUN_IDS[0]!);
    expect(await halted.code).toBe(0);
    expect(haltedGet).not.toHaveBeenCalled();
    expect(existsSync(haltedLog)).toBe(true);
    expect(existsSync(join(halted.stateDir, 'watch-logs', `${RUN_IDS[1]!}.log`))).toBe(false);
    expect(halted.output.some((line) => line.includes('"watchLogs"'))).toBe(false);

    for (const setting of [false, 'absent'] as const) {
      const get = vi.fn(async () => runRecord(RUN_IDS[0]!));
      const driven = driverRun({ watchLogs: setting, get, runPass: () => passOf([RUN_IDS[0]!]) });
      const logPath = writeWatchLog(driven.stateDir, RUN_IDS[0]!);
      expect(await driven.code).toBe(0);
      expect(get).not.toHaveBeenCalled();
      expect(existsSync(logPath)).toBe(true);
      expect(existsSync(join(driven.stateDir, 'watch-logs', `${RUN_IDS[1]!}.log`))).toBe(false);
      expect(driven.output.some((line) => line.includes('"watchLogs"'))).toBe(false);
    }
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-logs-absent-'));
    expect(composeConductorWatchLogs(runtimeWith({ installation: installationWith(undefined) }), stateDir, vi.fn())).toBeNull();
  });
  it('removes the watch log when the driver cleans up a merged run', async () => {
    const reap = vi.fn(async (request: ReapLaneWorktreesRequest) => reaped(request.runIds ?? []));
    const driven = driverRun({
      argv: ['run', '--live', '--once'],
      reap,
      reapMerged: true,
      runPass: () => ({
        ...passOf([]),
        runs: [{ runId: RUN_IDS[0]!, outcome: 'advanced', steps: [{ outcome: 'entered', state: 'merged' }] }],
      }) as unknown as CompletedPass,
    });
    // A schedule of an earlier sweep, as a driver in use has one.
    writeFileSync(join(driven.stateDir, 'worktree-gc-state.json'), JSON.stringify({ nextDueMs: 1, lastRunMs: 1, runningUntilMs: 0 }));
    const logPath = writeWatchLog(driven.stateDir, RUN_IDS[0]!);
    expect(await driven.code).toBe(0);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(existsSync(logPath)).toBe(false);
  });
  it('removes the watch log when the worktree sweep of the driver removes a run', async () => {
    const reap = vi.fn(async () => reaped([RUN_IDS[0]!]));
    const driven = driverRun({
      reap,
      runPass: () => passOf([]),
      atSleep: (lineWith) => lineWith('"decision":"ran"'),
    });
    const logPath = writeWatchLog(driven.stateDir, RUN_IDS[0]!);
    expect(await driven.code).toBe(0);
    expect(reap).toHaveBeenCalledTimes(1);
    expect(existsSync(logPath)).toBe(false);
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
  it('skips the watch-log step without forgetting offsets when a run or attempt record is null', async () => {
    const offsets: number[] = [];
    const source: WatchLogSourcePort = {
      readNew: async (request) => {
        offsets.push(request.offset);
        return {
          outcome: 'ok', text: 'line\n', skipped: '', nextOffset: request.offset + 5,
          reset: false, misaligned: false, overlong: false,
        };
      },
      sizeOf: async () => ({ outcome: 'none' }),
    };
    // Real files: an offset is kept only while the log still holds what was written.
    const rootDir = join(mkdtempSync(join(tmpdir(), 'fleet-watch-logs-offsets-')), 'watch-logs');
    const writer = new WatchLogWriterAdapter({ rootDir });
    let missing = false;
    const runtime = runtimeWith({
      get: vi.fn(async () => missing ? null : runRecord(RUN_IDS[0]!)),
      attempt: attemptRecord(),
    });
    const { controller, lines } = controllerWith(runtime, new SyncWatchLogsUseCase({ source, writer }));
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    missing = true;
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    missing = false;
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(offsets).toEqual([0, 5]);
    expect(readFileSync(join(rootDir, `${RUN_IDS[0]!}.log`), 'utf8')).toBe('line\nline\n');
    expect(JSON.parse(lines[1]!)).toMatchObject({ watchLogs: { missing: 1, errors: 0 } });

    const attemptSync = { syncWatchLogs: vi.fn(async () => counters()) };
    const attemptController = controllerWith(
      runtimeWith({ get: vi.fn(async () => runRecord(RUN_IDS[0]!)), find: vi.fn(async () => null) }),
      attemptSync,
    );
    attemptController.controller.start(passOf([RUN_IDS[0]!]));
    await attemptController.controller.whenIdle();
    expect(attemptSync.syncWatchLogs).not.toHaveBeenCalled();
    expect(JSON.parse(attemptController.lines[0]!)).toMatchObject({ watchLogs: { missing: 1, errors: 0 } });

    const thresholdSync = {
      syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()),
    };
    const thresholdRuntime = runtimeWith({
      get: vi.fn(async (runId) => runId === RUN_IDS[0] ? null : runRecord(runId)),
    });
    const threshold = controllerWith(thresholdRuntime, thresholdSync);
    for (let index = 0; index < 3; index += 1) {
      threshold.controller.start(passOf([RUN_IDS[0]!]));
      await threshold.controller.whenIdle();
    }
    expect(thresholdSync.syncWatchLogs).not.toHaveBeenCalled();
    threshold.controller.start(passOf([RUN_IDS[0]!, RUN_IDS[1]!]));
    await threshold.controller.whenIdle();
    expect(thresholdSync.syncWatchLogs).toHaveBeenCalledTimes(1);
    expect(thresholdSync.syncWatchLogs.mock.calls[0]![0].runs.map((run) => run.runId)).toEqual([RUN_IDS[1]]);
    expect(JSON.parse(threshold.lines[3]!)).toMatchObject({ watchLogs: { missing: 1 } });

    // A read that finds several missing records counts once, so the threshold needs three steps.
    const manySync = {
      syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()),
    };
    const manyRuntime = runtimeWith({
      get: vi.fn(async (runId) => runId === RUN_IDS[1] || runId === RUN_IDS[2] ? null : runRecord(runId)),
    });
    const many = controllerWith(manyRuntime, manySync);
    for (let index = 0; index < 3; index += 1) {
      many.controller.start(passOf([RUN_IDS[0]!, RUN_IDS[1]!, RUN_IDS[2]!]));
      await many.controller.whenIdle();
    }
    expect(manySync.syncWatchLogs).not.toHaveBeenCalled();
    many.controller.start(passOf([RUN_IDS[0]!, RUN_IDS[1]!, RUN_IDS[2]!]));
    await many.controller.whenIdle();
    expect(manySync.syncWatchLogs).toHaveBeenCalledTimes(1);
    expect(manySync.syncWatchLogs.mock.calls[0]![0].runs.map((run) => run.runId)).toEqual([RUN_IDS[0]]);
    expect(JSON.parse(many.lines[3]!)).toMatchObject({ watchLogs: { missing: 2 } });
  });
  it('gives up a run list that does not settle and starts again on a later pass', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let release: ((record: LaneRunRecord) => void) | undefined;
      const held = new Promise<LaneRunRecord>((resolve) => {
        release = resolve;
      });
      const get = vi.fn(async (runId: string) => runRecord(runId)).mockImplementationOnce(() => held);
      const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
      const { controller, lines } = controllerWith(runtimeWith({ get }), sync);
      controller.start(passOf([RUN_IDS[0]!, RUN_IDS[1]!]));
      await vi.advanceTimersByTimeAsync(2_999);
      controller.start(passOf([RUN_IDS[2]!]));
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await controller.whenIdle();
      expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { missing: 1, skippedByDeadline: 0, overlapped: 1, errors: 0 } });
      controller.start(passOf([RUN_IDS[2]!]));
      await controller.whenIdle();
      // The late answer neither copies nor reads on.
      release?.(runRecord(RUN_IDS[0]!));
      await vi.advanceTimersByTimeAsync(0);
      expect(get.mock.calls.map(([runId]) => runId)).toEqual([RUN_IDS[0], RUN_IDS[2]]);
      expect(sync.syncWatchLogs).toHaveBeenCalledTimes(1);
      expect(sync.syncWatchLogs.mock.calls[0]![0].runs.map((run) => run.runId)).toEqual([RUN_IDS[2]]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps consecutive missing-step recovery after a timed-out read settles late', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let release: ((record: LaneRunRecord) => void) | undefined;
      const held = new Promise<LaneRunRecord>((resolve) => {
        release = resolve;
      });
      const get = vi.fn(async (runId: string): Promise<LaneRunRecord | null> =>
        runId === RUN_IDS[0] ? null : runRecord(runId),
      ).mockImplementationOnce(() => held);
      const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
      const { controller } = controllerWith(runtimeWith({ get }), sync);

      controller.start(passOf([RUN_IDS[0]!]));
      await vi.advanceTimersByTimeAsync(10_000);
      await controller.whenIdle();

      for (let index = 0; index < 2; index += 1) {
        controller.start(passOf([RUN_IDS[0]!]));
        await controller.whenIdle();
      }
      expect(sync.syncWatchLogs).not.toHaveBeenCalled();

      release?.(runRecord(RUN_IDS[0]!));
      await vi.advanceTimersByTimeAsync(0);

      controller.start(passOf([RUN_IDS[0]!, RUN_IDS[1]!]));
      await controller.whenIdle();
      expect(sync.syncWatchLogs).toHaveBeenCalledTimes(1);
      expect(sync.syncWatchLogs.mock.calls[0]![0].runs.map((run) => run.runId)).toEqual([RUN_IDS[1]]);
    } finally {
      vi.useRealTimers();
    }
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
  it('refuses an append to a reaped run until the next step and keeps no entry after it', async () => {
    const append = vi.fn(async () => ({ outcome: 'appended' as const, bytes: 1 }));
    const writer = new CoordinatedWatchLogWriter({
      append,
      size: async () => ({ outcome: 'absent' }),
      removeForRun: async () => ({ outcome: 'removed' }),
    });
    for (const runId of RUN_IDS) {
      await writer.append(runId, 'x\n');
      await writer.removeForReap(runId);
    }
    expect(append).toHaveBeenCalledTimes(RUN_IDS.length);
    expect(await writer.append(RUN_IDS[0]!, 'x\n')).toEqual({ outcome: 'refused', reason: 'io-error' });
    expect(append).toHaveBeenCalledTimes(RUN_IDS.length);
    expect(writer.tracked).toBe(RUN_IDS.length);
    const controller = new ConductorWatchLogs({
      runtime: runtimeWith(),
      sync: { syncWatchLogs: async () => counters() },
      writer,
      print: () => undefined,
      beforeStep: () => writer.forgetReaped(),
    });
    controller.start(passOf([]));
    await controller.whenIdle();
    expect(writer.tracked).toBe(0);
  });
  it('removes a log again when its append settles after the reaped runs were forgotten', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removeForRun = vi.fn(async () => ({ outcome: 'removed' as const }));
    const writer = new CoordinatedWatchLogWriter({
      append: async () => {
        await gate;
        return { outcome: 'appended', bytes: 1 };
      },
      size: async () => ({ outcome: 'absent' }),
      removeForRun,
    });
    const appending = writer.append(RUN_IDS[0]!, 'x\n');
    await writer.removeForReap(RUN_IDS[0]!);
    writer.forgetReaped();
    release?.();
    await appending;
    expect(removeForRun).toHaveBeenCalledTimes(2);
    expect(writer.tracked).toBe(0);
  });
  it('progresses watch-log cleanup past already-removed runs across budget-limited reaps', async () => {
    let now = 0;
    const calls: string[] = [];
    const removeForRun = vi.fn(async (runId: string) => {
      calls.push(runId);
      now += 400;
      return { outcome: 'removed' as const };
    });
    const result = reaped([], RUN_IDS);
    const runtime = runtimeWith({ reap: vi.fn(async () => result) });
    const { controller } = controllerWith(
      runtime,
      { syncWatchLogs: vi.fn(async () => counters()) },
      removeForRun,
      () => now,
    );
    const reap = controller.runtimeForCleanup(runtime).conductor.reapLaneWorktrees.reapLaneWorktrees;
    await reap({ dryRun: false });
    expect(calls).toEqual([RUN_IDS[0], RUN_IDS[1], RUN_IDS[2]]);
    await reap({ dryRun: false });
    expect(calls).toEqual([...RUN_IDS]);
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    await reap({ dryRun: false });
    expect(calls.at(-1)).toBe(RUN_IDS[0]);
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
    for (const failure of ['refused', 'throw'] as const) {
      const result = reaped([RUN_IDS[0]!]);
      const runtime = runtimeWith({ reap: vi.fn(async () => result) });
      const removeForRun = vi.fn(async (_runId: string) => {
        if (failure === 'throw') throw new Error('failed');
        return { outcome: 'refused' as const };
      });
      const { controller, lines } = controllerWith(
        runtime,
        { syncWatchLogs: vi.fn(async () => counters()) },
        removeForRun,
      );
      const wrapped = controller.runtimeForCleanup(runtime);
      expect(await wrapped.conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: false })).toBe(result);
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
    const { controller, laneLog, watchLog } = realLane('fleet-watch-logs-resumed-', 'xxxxx\n');
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(readFileSync(watchLog, 'utf8')).toBe('xxxxx\n');
    // The lane is resumed: its source log is a new and longer file at the same path.
    writeFileSync(laneLog, 'alpha\nbravo\ncharlie\n', { mode: 0o600 });
    controller.start(passOf([]));
    await controller.whenIdle();
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(readFileSync(watchLog, 'utf8')).toBe('alpha\nbravo\ncharlie\n');
  });
  it('copies the output of a run again when it goes on after its clean-up', async () => {
    const { controller, runtime, watchLog } = realLane('fleet-watch-logs-again-', 'alpha\n');
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    await controller.runtimeForCleanup(runtime).conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: false });
    expect(existsSync(watchLog)).toBe(false);
    controller.start(passOf([]));
    await controller.whenIdle();
    controller.start(passOf([RUN_IDS[0]!]));
    await controller.whenIdle();
    expect(readFileSync(watchLog, 'utf8')).toBe('alpha\n');
  });
});
/** One answer of a store or of the disk; a late one is given when the test says so. */
type Answer<T> = { readonly value: T } | { readonly error: true };
function answer<T>(given: Answer<T>): Promise<T> {
  return 'error' in given ? Promise.reject(new Error('failed')) : Promise.resolve(given.value);
}
function heldAnswer<T>(): { readonly promise: Promise<T>; readonly give: (given: Answer<T>) => Promise<void> } {
  let settle: ((value: Promise<T>) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return {
    promise,
    give: async (given) => {
      settle?.(answer(given));
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}
describe('conductor watch logs over several passes', () => {
  const [X, Y, Z, V, W] = RUN_IDS as [string, string, string, string, string];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** A controller whose passes answer with the runs they copied (null: no copy) and their counters. */
  function passesOver(read: (runId: string) => Promise<LaneRunRecord | null>) {
    const get = vi.fn(read);
    const sync = { syncWatchLogs: vi.fn(async (_request: SyncWatchLogsRequest) => counters()) };
    const { controller, lines } = controllerWith(runtimeWith({ get }), sync);
    const pass = async (runIds: readonly string[], waitMs = 0) => {
      sync.syncWatchLogs.mockClear();
      lines.length = 0;
      controller.start(passOf(runIds));
      await vi.advanceTimersByTimeAsync(waitMs);
      await controller.whenIdle();
      const copied = sync.syncWatchLogs.mock.calls[0]?.[0].runs.map((run) => run.runId).sort() ?? null;
      const counted = lines[0] === undefined
        ? {}
        : Object.fromEntries(Object.entries(JSON.parse(lines[0]).watchLogs).filter(([, count]) => count !== 0));
      return { copied, counted };
    };
    return { get, pass };
  }
  const ok = { value: runRecord(X) };
  it.each<{
    readonly name: string;
    readonly first: Answer<LaneRunRecord | null> | 'held';
    readonly late?: Answer<LaneRunRecord | null>;
    readonly passes: readonly { readonly copied: readonly string[] | null; readonly counted: object }[];
  }>([
    { name: 'is there', first: ok, passes: [{ copied: [X, Y], counted: {} }, { copied: [X, Y], counted: {} }, { copied: [X, Y], counted: {} }] },
    { name: 'is null', first: { value: null }, passes: [{ copied: null, counted: { missing: 1 } }, { copied: [X, Y], counted: {} }, { copied: [X, Y], counted: {} }] },
    { name: 'throws', first: { error: true }, passes: [{ copied: null, counted: { errors: 1 } }, { copied: [X, Y], counted: {} }, { copied: [X, Y], counted: {} }] },
    ...([['comes late', ok], ['is null and late', { value: null }], ['throws late', { error: true }]] as const).map(([name, late]) => ({
      name, first: 'held' as const, late,
      passes: [{ copied: null, counted: { missing: 1 } }, { copied: null, counted: { missing: 1 } }, { copied: [X, Y], counted: {} }],
    })),
    { name: 'never comes', first: 'held', passes: [{ copied: null, counted: { missing: 1 } }, { copied: null, counted: { missing: 1 } }, { copied: null, counted: { missing: 1 } }] },
  ])('reads on in the next two passes when a record $name', async ({ first, late, passes }) => {
    const held = heldAnswer<LaneRunRecord | null>();
    const { get, pass } = passesOver(async (runId) => runRecord(runId));
    get.mockImplementationOnce(() => (first === 'held' ? held.promise : answer(first)));
    expect(await pass([X, Y], 10_000)).toEqual(passes[0]);
    expect(await pass([X, Y])).toEqual(passes[1]);
    if (late !== undefined) await held.give(late);
    expect(await pass([X, Y])).toEqual(passes[2]);
  });
  it.each([
    ['is null', async (): Promise<null> => null, 0],
    ['throws', async (): Promise<null> => Promise.reject(new Error('failed')), 0],
    ['never comes', () => new Promise<null>(() => undefined), 1],
  ])('copies the other runs after three skipped steps when a record always %s', async (_name, read, timedOut) => {
    const { get, pass } = passesOver(async (runId) => (runId === X ? read() : runRecord(runId)));
    for (let index = 0; index < timedOut; index += 1) {
      expect(await pass([X, Y], 10_000)).toEqual({ copied: null, counted: { missing: 1 } });
    }
    for (let index = timedOut; index < 3; index += 1) expect((await pass([X, Y])).copied).toBeNull();
    expect((await pass([X, Y])).copied).toEqual([Y]);
    expect((await pass([Y, X])).copied).toEqual([Y]);
    if (timedOut === 1) expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(1);
  });
  it.each<[string, Answer<LaneRunRecord | null>]>([
    ['a record', ok],
    ['null', { value: null }],
    ['an error', { error: true }],
  ])('keeps the count of skipped steps when a late read ends with %s', async (_name, late) => {
    const held = heldAnswer<LaneRunRecord | null>();
    const { get, pass } = passesOver(async (runId) => (runId === X ? null : runRecord(runId)));
    get.mockImplementationOnce(() => held.promise);
    await pass([X, Y], 10_000);
    for (let index = 0; index < 1; index += 1) expect((await pass([X, Y])).copied).toBeNull();
    await held.give(late);
    // Neither set back nor counted up: this is the third skipped step, the next one copies.
    expect((await pass([X, Y])).copied).toBeNull();
    expect((await pass([X, Y])).copied).toEqual([Y]);
  });
  it('copies the other runs when every read of one run takes longer than the whole list may take', async () => {
    const { get, pass } = passesOver((runId) =>
      runId === X
        ? new Promise<LaneRunRecord | null>((resolve) => {
            setTimeout(() => resolve(runRecord(X)), 12_000);
          })
        : Promise.resolve(runRecord(runId)),
    );
    const expected = [
      { copied: null, counted: { missing: 1 } },
      { copied: null, counted: { missing: 1 } },
      { copied: null, counted: { missing: 1 } },
      { copied: [Y], counted: { missing: 1 } },
      { copied: [Y], counted: { missing: 1 } },
    ];
    for (const row of expected) expect(await pass([X, Y], 60_000)).toEqual(row);
    expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(5);
  });
  /** A store that needs so many milliseconds for each run. */
  const slowStore = (ms: number) => (runId: string) => new Promise<LaneRunRecord | null>((resolve) => {
    setTimeout(() => resolve(runRecord(runId)), ms);
  });
  /** The time between two passes, in which an open read ends. */
  const betweenPasses = () => vi.advanceTimersByTimeAsync(3_000);
  it('copies every run when the list takes longer than one step, reading each run once for a copy', async () => {
    const { get, pass } = passesOver(slowStore(2_900));
    const all = [X, Y, Z, V, W];
    for (let round = 1; round <= 2; round += 1) {
      expect(await pass(all, 10_000)).toEqual({ copied: null, counted: { skippedByDeadline: 1 } });
      await betweenPasses();
      expect(await pass(all, 10_000)).toEqual({ copied: [...all].sort(), counted: {} });
      expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(round);
    }
  });
  it('forgets the answer about a run that left the list, and reads a new one', async () => {
    const { get, pass } = passesOver(slowStore(2_900));
    await pass([X, Y, Z, V, W], 10_000);
    await betweenPasses();
    expect(await pass([V, W], 10_000)).toEqual({ copied: [V, W].sort(), counted: {} });
    await pass([X], 10_000);
    expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(2);
  });
  it('reads a run again that came back while every list was late', async () => {
    const { get, pass } = passesOver(slowStore(2_900));
    const others = Array.from({ length: 4 }, (_, index) => `run-01JB${(index + 10).toString().padStart(22, '0')}`);
    await pass([X, Y, Z, V], 10_000);
    await betweenPasses();
    expect(await pass(others, 10_000)).toEqual({ copied: null, counted: { skippedByDeadline: 1 } });
    await betweenPasses();
    expect(await pass([X], 10_000)).toEqual({ copied: [X], counted: {} });
    expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(2);
  });
  it('reads a run again that had no record while the list was late', async () => {
    const slow = slowStore(2_900);
    let recorded = false;
    const { pass } = passesOver((runId) => (runId === X && !recorded ? Promise.resolve(null) : slow(runId)));
    const all = [X, Y, Z, V, W];
    for (let skipped = 0; skipped < 3; skipped += 1) expect((await pass(all)).copied).toBeNull();
    expect(await pass(all, 10_000)).toEqual({ copied: null, counted: { skippedByDeadline: 1 } });
    await betweenPasses();
    recorded = true;
    expect(await pass(all, 10_000)).toEqual({ copied: [...all].sort(), counted: {} });
  });
  it('keeps the answers of a late list when the next step is skipped for a read that is still open', async () => {
    const { get, pass } = passesOver(slowStore(2_900));
    const all = [X, Y, Z, V, W];
    expect(await pass(all, 10_000)).toEqual({ copied: null, counted: { skippedByDeadline: 1 } });
    // The read of V is still open, so this step is skipped.
    expect(await pass(all)).toEqual({ copied: null, counted: { missing: 1 } });
    await betweenPasses();
    expect(await pass(all, 10_000)).toEqual({ copied: [...all].sort(), counted: {} });
    expect(get.mock.calls.filter(([runId]) => runId === X)).toHaveLength(1);
  });
  it('copies every run again once the slow run answers in time', async () => {
    let slow = true;
    const { pass } = passesOver((runId) =>
      slow && runId === X
        ? new Promise<LaneRunRecord | null>((resolve) => {
            setTimeout(() => resolve(runRecord(X)), 12_000);
          })
        : Promise.resolve(runRecord(runId)),
    );
    for (let index = 0; index < 4; index += 1) {
      expect(await pass([X, Y], 60_000)).toEqual({ copied: index < 3 ? null : [Y], counted: { missing: 1 } });
    }
    slow = false;
    expect(await pass([X, Y])).toEqual({ copied: [X, Y], counted: {} });
  });
  it('starts no further read while three are open and reads again when one of them ends', async () => {
    const held = heldAnswer<LaneRunRecord | null>();
    const never = new Promise<null>(() => undefined);
    const open = new Map([[X, held.promise], [Y, never], [Z, never]]);
    const { get, pass } = passesOver((runId) => open.get(runId) ?? Promise.resolve(runRecord(runId)));
    for (const runId of [X, Y, Z]) await pass([runId], 10_000);
    expect(await pass([V])).toEqual({ copied: null, counted: { skippedByDeadline: 1 } });
    expect(get).toHaveBeenCalledTimes(3);
    await held.give(ok);
    expect(await pass([V])).toEqual({ copied: [V], counted: {} });
  });
  type Removal = { readonly outcome: 'removed' | 'absent' | 'refused' };
  /** A controller whose clean-ups answer with the runs they tried, their errors and the time they took. */
  function cleanupsOver(remove: (runId: string) => Promise<Removal>, lists: () => ReapLaneWorktreesResult) {
    const removeForRun = vi.fn(remove);
    const runtime = runtimeWith({ reap: async () => lists() });
    const { controller, lines } = controllerWith(runtime, { syncWatchLogs: async () => counters() }, removeForRun);
    const reap = controller.runtimeForCleanup(runtime).conductor.reapLaneWorktrees.reapLaneWorktrees;
    const cleanup = async () => {
      removeForRun.mockClear();
      lines.length = 0;
      const startedAt = Date.now();
      let tookMs = -1;
      void reap({ dryRun: false }).then(() => {
        tookMs = Date.now() - startedAt;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      controller.start(passOf([]));
      await controller.whenIdle();
      const errors: number = lines[0] === undefined ? 0 : JSON.parse(lines[0]).watchLogs.errors;
      return { tried: removeForRun.mock.calls.map(([runId]) => runId), errors, tookMs };
    };
    return { controller, removeForRun, cleanup };
  }
  const gone: Answer<Removal> = { value: { outcome: 'removed' } };
  const quiet = { tried: [], errors: 0, tookMs: 0 };
  const retried = { tried: [X], errors: 0, tookMs: 0 };
  const late = { tried: [X], errors: 1, tookMs: 1_000 };
  const others = { tried: [Y, Z], errors: 1, tookMs: 0 };
  it.each<{
    readonly name: string;
    readonly first: Answer<Removal> | 'held';
    readonly late?: Answer<Removal>;
    readonly cleanups: readonly object[];
  }>([
    { name: 'works', first: gone, cleanups: [{ tried: [X, Y, Z], errors: 0, tookMs: 0 }, quiet, quiet] },
    { name: 'finds no log', first: { value: { outcome: 'absent' } }, cleanups: [{ tried: [X, Y, Z], errors: 0, tookMs: 0 }, quiet, quiet] },
    { name: 'is refused', first: { value: { outcome: 'refused' } }, cleanups: [{ tried: [X, Y, Z], errors: 1, tookMs: 0 }, retried, quiet] },
    { name: 'throws', first: { error: true }, cleanups: [{ tried: [X, Y, Z], errors: 1, tookMs: 0 }, retried, quiet] },
    { name: 'works late', first: 'held', late: gone, cleanups: [late, others, quiet] },
    { name: 'is refused late', first: 'held', late: { value: { outcome: 'refused' } }, cleanups: [late, others, retried] },
    { name: 'throws late', first: 'held', late: { error: true }, cleanups: [late, others, retried] },
    { name: 'never ends', first: 'held', cleanups: [late, others, { tried: [], errors: 1, tookMs: 0 }] },
  ])('cleans up the other runs in the next two clean-ups when a removal $name', async ({ first, late: given, cleanups }) => {
    const held = heldAnswer<Removal>();
    const { removeForRun, cleanup } = cleanupsOver(async () => ({ outcome: 'removed' }), () => reaped([], [X, Y, Z]));
    removeForRun.mockImplementationOnce(() => (first === 'held' ? held.promise : answer(first)));
    expect(await cleanup()).toEqual(cleanups[0]);
    expect(await cleanup()).toEqual(cleanups[1]);
    if (given !== undefined) await held.give(given);
    expect(await cleanup()).toEqual(cleanups[2]);
  });
  it('tries a run again when its late removal ends after the run went on', async () => {
    const held = heldAnswer<Removal>();
    const { controller, removeForRun, cleanup } = cleanupsOver(async () => ({ outcome: 'removed' }), () => reaped([], [X]));
    removeForRun.mockImplementationOnce(() => held.promise);
    await cleanup();
    controller.start(passOf([X]));
    await controller.whenIdle();
    await held.give(gone);
    expect((await cleanup()).tried).toEqual([X]);
    expect((await cleanup()).tried).toEqual([]);
  });
  it('removes the log of a newly removed run again although it was clean before', async () => {
    let lists = reaped([], [X, Y]);
    const { cleanup } = cleanupsOver(async () => ({ outcome: 'removed' }), () => lists);
    await cleanup();
    lists = reaped([Y], [X]);
    expect((await cleanup()).tried).toEqual([Y]);
  });
  it('reaches every run while every removal takes longer than the budget', async () => {
    const remove = (): Promise<Removal> =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ outcome: 'refused' }), 1_500);
      });
    const { cleanup } = cleanupsOver(remove, () => reaped([], RUN_IDS));
    const tried: string[] = [];
    for (let index = 0; index < 8; index += 1) tried.push(...(await cleanup()).tried);
    expect(tried).toEqual([...RUN_IDS, X, Y, Z]);
  });
  it('keeps at most three removals open and goes on when one of them ends', async () => {
    const held = heldAnswer<Removal>();
    const never = new Promise<Removal>(() => undefined);
    const open = new Map([[X, held.promise], [Y, never], [Z, never]]);
    const { cleanup } = cleanupsOver(
      (runId) => open.get(runId) ?? Promise.resolve({ outcome: 'removed' }),
      () => reaped([], RUN_IDS),
    );
    for (const runId of [X, Y, Z]) expect((await cleanup()).tried).toEqual([runId]);
    expect(await cleanup()).toEqual({ tried: [], errors: 1, tookMs: 0 });
    await held.give(gone);
    expect(await cleanup()).toEqual({ tried: [V, W], errors: 2, tookMs: 0 });
  });
  it('remembers a bounded number of removals and forgets the oldest first', async () => {
    const removals = new WatchLogRemovals();
    const ids = Array.from({ length: MAX_REMEMBERED_REMOVALS + 2 }, (_, index) => `run-${index}`);
    for (const runId of ids) await removals.remove(runId, async () => true);
    expect(removals.remembered).toBe(MAX_REMEMBERED_REMOVALS);
    expect(removals.due([], ids)).toEqual(['run-0', 'run-1']);
  });
});

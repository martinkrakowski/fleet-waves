import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstallation, resolveConductorPolicy, type FleetInstallation } from '@fleet/installation';
import {
  LocalExecutor,
  SyncWatchLogsUseCase,
  type AttemptRecord,
  type LaneRunRecord,
  type ReapLaneWorktreesRequest,
  type ReapLaneWorktreesResult,
  type RunConductorPassResult,
  type SyncWatchLogsPort,
  type SyncWatchLogsRequest,
  type SyncWatchLogsResult,
  type WatchLogSourcePort,
  type WatchLogWriterPort,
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
    let reachedSleep: (() => void) | undefined;
    const sleeping = new Promise<void>((resolve) => {
      reachedSleep = resolve;
    });
    const driven = driverRun({
      get: vi.fn(() => driverRead),
      runPass: () => passOf([RUN_IDS[0]!]),
      atSleep: async () => reachedSleep?.(),
    });
    let driverSettled = false;
    void driven.code.then(() => {
      driverSettled = true;
    });
    await sleeping;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(driverSettled).toBe(false);
    releaseDriver?.(runRecord(RUN_IDS[0]!));
    expect(await driven.code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(driven.output.some((line) => line.includes('"watchLogs"'))).toBe(false);
  });
  it('starts no watch log step in a driver that runs once', async () => {
    const get = vi.fn(async () => runRecord(RUN_IDS[0]!));
    const driven = driverRun({ argv: ['run', '--live', '--once'], get, runPass: () => passOf([RUN_IDS[0]!]) });
    expect(await driven.code).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });
  it('starts no watch-log step in the driver during dry-run, halt, or when the key is off', async () => {
    const dryRun = driverRun({
      argv: ['run', '--dry-run', '--once'],
      runPass: () => passOf([RUN_IDS[0]!]),
    });
    const dryRunLog = writeWatchLog(dryRun.stateDir, RUN_IDS[0]!);
    expect(await dryRun.code).toBe(0);
    expect(existsSync(dryRunLog)).toBe(true);
    expect(existsSync(join(dryRun.stateDir, 'watch-logs', `${RUN_IDS[1]!}.log`))).toBe(false);
    expect(dryRun.output.some((line) => line.includes('"watchLogs"'))).toBe(false);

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
    const writer: WatchLogWriterPort = {
      append: vi.fn(async () => ({ outcome: 'appended' as const, bytes: 5 })),
      size: vi.fn(async () => ({ outcome: 'absent' as const })),
      removeForRun: vi.fn(async () => ({ outcome: 'absent' as const })),
    };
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
      await vi.advanceTimersByTimeAsync(9_999);
      controller.start(passOf([RUN_IDS[2]!]));
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await controller.whenIdle();
      expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { skippedByDeadline: 1, overlapped: 1, errors: 0 } });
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

      for (let index = 0; index < 3; index += 1) {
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
        const secondStartedAt = Date.now();
        await wrapped.conductor.reapLaneWorktrees.reapLaneWorktrees({ dryRun: false });
        expect(removeForRun).toHaveBeenCalledTimes(1);
        expect(Date.now() - secondStartedAt).toBeLessThan(100);
      }
      controller.start(passOf([]));
      await controller.whenIdle();
      expect(JSON.parse(lines[0]!)).toMatchObject({ watchLogs: { errors: failure === 'timeout' ? 2 : 1 } });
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

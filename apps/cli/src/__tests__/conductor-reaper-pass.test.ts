// The driver's record-only reaper repairs pass. Every timing and hostile
// input case is pinned over a real temporary state directory and a fake runtime.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation, ResolvedConductorReaperPolicy } from '@fleet/installation';
import type {
  ReapZombiesRequest,
  ReapZombiesResult,
  RunConductorPassResult,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { maybeRunReaperRepairs, type ReaperPassInput } from '../conductor-reaper-pass.js';
import { WORKTREE_GC_CALL_TIMEOUT_MS, WorktreeGcGate, reaperPolicyForSweep } from '../conductor-worktree-gc.js';
import { WORKTREE_GC_STATE_FILE, fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';
import { withFileLock, writeJsonAtomically } from '../file-store.js';
import { runCli, type CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

vi.mock('../file-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../file-store.js')>();
  return { ...actual, writeJsonAtomically: vi.fn(actual.writeJsonAtomically) };
});

const NOW_ISO = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const MINUTE_MS = 60_000;

const COMPLETED_PASS: RunConductorPassResult = {
  outcome: 'completed',
  halted: false,
  progressed: true,
  runs: [],
  attention: [],
};

const HALTED_PASS: RunConductorPassResult = { ...COMPLETED_PASS, halted: true };

const BASE_REAPER: ResolvedConductorReaperPolicy = {
  enabled: true,
  intervalMinutes: 10,
  graceMinutes: 5,
  staleStopMinutes: 30,
  repairs: {
    'dead-attempt': false,
    'leaked-slot': false,
    'stale-stop': false,
    'stale-attention': false,
    'merged-worktree': false,
    'park-release': false,
    'orphan-session': false,
  },
  worktrees: {
    retentionHours: 168,
    maxRemovalsPerPass: 10,
    passBudgetSeconds: 120,
    gateJobRetentionDays: 3,
  },
  disk: { minFreePercent: 15, clearFreePercent: 20 },
  archive: { destination: null, retentionDays: 30, excludeProjects: [] },
};

type RepairFlags = Partial<Record<keyof ResolvedConductorReaperPolicy['repairs'], boolean>>;

function reaperOf(changes: {
  readonly enabled?: boolean;
  readonly intervalMinutes?: number;
  readonly repairs?: RepairFlags;
  readonly passBudgetSeconds?: number;
} = {}): ResolvedConductorReaperPolicy {
  return {
    ...BASE_REAPER,
    ...(changes.enabled === undefined ? {} : { enabled: changes.enabled }),
    ...(changes.intervalMinutes === undefined ? {} : { intervalMinutes: changes.intervalMinutes }),
    repairs: { ...BASE_REAPER.repairs, ...(changes.repairs ?? {}) },
    worktrees: {
      ...BASE_REAPER.worktrees,
      ...(changes.passBudgetSeconds === undefined ? {} : { passBudgetSeconds: changes.passBudgetSeconds }),
    },
  };
}

function completedResult(overrides: Partial<ReapZombiesResult> = {}): ReapZombiesResult {
  return {
    outcome: 'completed',
    findings: [],
    attention: [],
    repairs: [],
    worktrees: [],
    unknown: [],
    ...overrides,
  };
}

interface RuntimeOptions {
  readonly projects?: readonly { readonly projectId: string }[];
  readonly list?: () => Promise<unknown>;
  readonly reap?: (request: ReapZombiesRequest) => Promise<ReapZombiesResult>;
}

interface RuntimeHarness {
  readonly runtime: FleetCliRuntime;
  readonly requests: ReapZombiesRequest[];
  readonly list: ReturnType<typeof vi.fn>;
  readonly reap: ReturnType<typeof vi.fn>;
}

function runtimeOf(options: RuntimeOptions = {}): RuntimeHarness {
  const requests: ReapZombiesRequest[] = [];
  const projects = options.projects ?? [{ projectId: 'p1' }, { projectId: 'p2' }];
  const list = vi.fn(async () =>
    options.list === undefined ? { outcome: 'listed', profiles: projects } : await options.list(),
  );
  const reap = vi.fn(async (request: ReapZombiesRequest): Promise<ReapZombiesResult> => {
    requests.push(request);
    return options.reap === undefined ? completedResult() : await options.reap(request);
  });
  const runtime = {
    coordination: { listProjectProfiles: { listProjectProfiles: list } },
    conductor: { reapZombies: { reapZombies: reap } },
  } as unknown as FleetCliRuntime;
  return { runtime, requests, list, reap };
}

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reaper-pass-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.mocked(writeJsonAtomically).mockClear();
});

async function runPass(
  runtime: FleetCliRuntime,
  stateDir: string | undefined,
  overrides: Partial<Omit<ReaperPassInput, 'io' | 'runtime' | 'stateDir'>> = {},
): Promise<{ readonly outcome: Awaited<ReturnType<typeof maybeRunReaperRepairs>>; readonly lines: string[] }> {
  const lines: string[] = [];
  const io = {
    stdout: () => undefined,
    stderr: (text: string) => {
      lines.push(text);
    },
  } as unknown as CliIo;
  const outcome = await maybeRunReaperRepairs({
    io,
    runtime,
    reaper: overrides.reaper ?? reaperOf({ repairs: { 'dead-attempt': true } }),
    stateDir,
    gateBusy: overrides.gateBusy ?? (() => false),
    mode: overrides.mode ?? 'live',
    nowIso: overrides.nowIso ?? NOW_ISO,
    result: overrides.result ?? COMPLETED_PASS,
  });
  return { outcome, lines };
}

function countsOf(lines: readonly string[]): { projects: number; repaired: number; unknown: number } {
  expect(lines).toHaveLength(1);
  const parsed = JSON.parse(lines[0] as string) as {
    reaperRepairs: { projects: number; repaired: number; unknown: number };
  };
  return parsed.reaperRepairs;
}

async function expectSkippedTimeFile(text: string): Promise<void> {
  const dir = tempDir();
  const file = join(dir, 'reaper-pass.json');
  writeFileSync(file, text);
  const harness = runtimeOf();
  const call = await runPass(harness.runtime, dir, {
    reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
  });
  expect(call.outcome).toBe('skipped');
  expect(call.lines).toHaveLength(1);
  expect(call.lines[0]).toContain('skipped');
  expect(harness.list).not.toHaveBeenCalled();
  expect(harness.requests).toEqual([]);
  expect(readFileSync(file, 'utf8')).toBe(text);
}

describe('record-only reaper repairs', () => {
  it('does nothing without a configured repair, while halted, or in a dry run', async () => {
    const cases = [
      { reaper: reaperOf({ repairs: {} }) },
      { reaper: reaperOf({ enabled: false, repairs: { 'dead-attempt': true } }) },
      { reaper: reaperOf({ repairs: { 'dead-attempt': true } }), result: HALTED_PASS },
      { reaper: reaperOf({ repairs: { 'dead-attempt': true } }), result: { outcome: 'refused', reason: 'invalid-request' } as const },
      { reaper: reaperOf({ repairs: { 'dead-attempt': true } }), mode: 'dry-run' as const },
    ];
    for (const testCase of cases) {
      const dir = tempDir();
      const harness = runtimeOf();
      const gateBusy = vi.fn(() => false);
      const call = await runPass(harness.runtime, dir, { ...testCase, gateBusy });
      expect(gateBusy).not.toHaveBeenCalled();
      expect(call.outcome).toBe('skipped');
      expect(call.lines).toEqual([]);
      expect(harness.list).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(existsSync(join(dir, 'reaper-pass.json'))).toBe(false);
      expect(existsSync(join(dir, 'reaper-pass.json.lock'))).toBe(false);
    }
    const control = runtimeOf();
    const controlCall = await runPass(control.runtime, tempDir());
    expect(controlCall.outcome).toEqual({ projects: 2, repaired: 0, unknown: 0 });
    expect(control.requests).toHaveLength(2);
  });

  it('does nothing without a state directory', async () => {
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, undefined, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).toBe('skipped');
    expect(call.lines).toEqual([]);
    expect(harness.list).not.toHaveBeenCalled();
    const control = await runPass(harness.runtime, tempDir());
    expect(control.outcome).toEqual({ projects: 2, repaired: 0, unknown: 0 });
    expect(harness.requests).toHaveLength(2);
  });

  it('passes only the configured record-only repairs', async () => {
    const result = completedResult({
      repairs: [
        { key: 'k1', kind: 'dead-attempt', subject: 's', outcome: 'completed' },
        { key: 'k2', kind: 'merged-worktree', subject: 's', outcome: 'completed' },
        { key: 'k3', kind: 'leaked-slot', subject: 's', outcome: 'refused' },
      ],
      unknown: [{ subject: 's', reason: 'unreadable' }],
    });
    const allOn = reaperOf({
      repairs: {
        'dead-attempt': true,
        'leaked-slot': true,
        'stale-stop': true,
        'stale-attention': true,
        'merged-worktree': true,
        'park-release': true,
        'orphan-session': true,
      },
    });
    const allHarness = runtimeOf({
      projects: [{ projectId: 'p1' }],
      reap: async () => result,
    });
    const allDir = tempDir();
    const allCall = await runPass(allHarness.runtime, allDir, { reaper: allOn });
    expect(allCall.outcome).toEqual({ projects: 1, repaired: 1, unknown: 1 });
    expect(allHarness.requests).toHaveLength(1);
    expect(allHarness.requests[0]?.projectId).toBe('p1');
    expect(allHarness.requests[0]?.nowIso).toBe(NOW_ISO);
    expect(allHarness.requests[0]?.policy).toEqual({
      ...reaperPolicyForSweep(allOn, false),
      repairs: {
        'dead-attempt': true,
        'leaked-slot': true,
        'stale-stop': true,
        'stale-attention': true,
      },
    });
    expect(countsOf(allCall.lines)).toEqual({ projects: 1, repaired: 1, unknown: 1 });

    const subset = reaperOf({
      repairs: {
        'leaked-slot': true,
        'stale-stop': true,
        'merged-worktree': true,
        'park-release': true,
        'orphan-session': true,
      },
    });
    const subsetHarness = runtimeOf({
      projects: [{ projectId: 'p1' }],
      reap: async () => result,
    });
    const subsetCall = await runPass(subsetHarness.runtime, tempDir(), { reaper: subset });
    expect(subsetCall.outcome).toEqual({ projects: 1, repaired: 0, unknown: 1 });
    expect(subsetHarness.requests[0]?.policy).toEqual({
      ...reaperPolicyForSweep(subset, false),
      repairs: { 'leaked-slot': true, 'stale-stop': true },
    });
  });

  it('runs one project after the other', async () => {
    let running = 0;
    let maxRunning = 0;
    const order: string[] = [];
    const harness = runtimeOf({
      projects: [{ projectId: 'p1' }, { projectId: 'p2' }, { projectId: 'p3' }],
      reap: async (request) => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        order.push(request.projectId);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running -= 1;
        return completedResult();
      },
    });
    const call = await runPass(harness.runtime, tempDir());
    expect(call.outcome).toEqual({ projects: 3, repaired: 0, unknown: 0 });
    expect(order).toEqual(['p1', 'p2', 'p3']);
    expect(maxRunning).toBe(1);
  });

  it('waits for the configured interval across processes', async () => {
    const dir = tempDir();
    const reaper = reaperOf({ intervalMinutes: 10, repairs: { 'dead-attempt': true } });
    const first = runtimeOf();
    const firstCall = await runPass(first.runtime, dir, { reaper });
    expect(firstCall.outcome).not.toBe('skipped');
    expect(first.requests).toHaveLength(2);
    const file = join(dir, 'reaper-pass.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lastRunMs: NOW_MS });

    const early = runtimeOf();
    const earlyCall = await runPass(early.runtime, dir, {
      reaper,
      nowIso: new Date(NOW_MS + 10 * MINUTE_MS - 1).toISOString(),
    });
    expect(earlyCall.outcome).toBe('skipped');
    expect(early.requests).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lastRunMs: NOW_MS });

    const due = runtimeOf();
    const dueCall = await runPass(due.runtime, dir, {
      reaper,
      nowIso: new Date(NOW_MS + 10 * MINUTE_MS).toISOString(),
    });
    expect(dueCall.outcome).not.toBe('skipped');
    expect(due.requests).toHaveLength(2);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lastRunMs: NOW_MS + 10 * MINUTE_MS });
  });

  it('treats a stored time later than the clock as due and overwrites it', async () => {
    const dir = tempDir();
    const file = join(dir, 'reaper-pass.json');
    writeFileSync(file, JSON.stringify({ lastRunMs: NOW_MS + MINUTE_MS }));
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, dir, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).not.toBe('skipped');
    expect(harness.requests).toHaveLength(2);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lastRunMs: NOW_MS });
  });

  it('skips the pass when the time file is unreadable', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'reaper-pass.json'));
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, dir, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).toBe('skipped');
    expect(call.lines).toHaveLength(1);
    expect(call.lines[0]).toContain('unreadable');
    expect(harness.list).not.toHaveBeenCalled();
    expect(harness.requests).toEqual([]);
  });

  it('skips the pass when the time cannot be recorded', async () => {
    vi.mocked(writeJsonAtomically).mockRejectedValueOnce(new Error('disk full'));
    const dir = tempDir();
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, dir, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).toBe('skipped');
    expect(call.lines).toHaveLength(1);
    expect(call.lines[0]).toContain('write-failed');
    expect(harness.list).not.toHaveBeenCalled();
    expect(harness.requests).toEqual([]);
    expect(existsSync(join(dir, 'reaper-pass.json'))).toBe(false);
  });

  it('skips the pass when the time lock is held', async () => {
    const dir = tempDir();
    const file = join(dir, 'reaper-pass.json');
    let release: (() => void) | undefined;
    let acquired: (() => void) | undefined;
    const gotLock = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holder = withFileLock(
      `${file}.lock`,
      async () => {
        acquired?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeoutMs: 1_000 },
    );
    await gotLock;
    try {
      const harness = runtimeOf();
      const startedAt = Date.now();
      const call = await runPass(harness.runtime, dir, {
        reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
      });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900);
      expect(call.outcome).toBe('skipped');
      expect(call.lines).toHaveLength(1);
      expect(call.lines[0]).toContain('lock');
      expect(harness.list).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(existsSync(file)).toBe(false);
    } finally {
      release?.();
      await holder;
    }
  });

  it('leaves the pass to a running worktree sweep', async () => {
    let release: (() => void) | undefined;
    let acquired: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const gate = new WorktreeGcGate();
    const running = gate.runExclusive(NOW_MS, 60_000, async () => {
      acquired?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await entered;
    try {
      expect(gate.isBusy(NOW_MS)).toBe(true);
      const harness = runtimeOf();
      const dir = tempDir();
      const call = await runPass(harness.runtime, dir, {
        reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
        gateBusy: () => gate.isBusy(NOW_MS),
      });
      expect(call.outcome).toBe('skipped');
      expect(call.lines).toEqual([]);
      expect(harness.list).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(existsSync(join(dir, 'reaper-pass.json'))).toBe(false);
      expect(existsSync(join(dir, 'reaper-pass.json.lock'))).toBe(false);
    } finally {
      release?.();
      await running;
    }
    expect(gate.isBusy(NOW_MS)).toBe(false);

    const sharedDir = tempDir();
    const store = fileWorktreeGcScheduleStore(sharedDir);
    const driverGate = new WorktreeGcGate(undefined, undefined, undefined, store);
    const otherGate = new WorktreeGcGate(undefined, undefined, undefined, store);
    expect(await otherGate.claim(NOW_MS, false, 60_000, true)).toBeNull();
    try {
      expect(driverGate.isBusy(NOW_MS)).toBe(true);
      expect(driverGate.isBusy(NOW_MS + 60_000)).toBe(false);
      const harness = runtimeOf();
      const call = await runPass(harness.runtime, sharedDir, {
        reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
        gateBusy: () => driverGate.isBusy(NOW_MS),
      });
      expect(call.outcome).toBe('skipped');
      expect(call.lines).toEqual([]);
      expect(harness.list).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(existsSync(join(sharedDir, 'reaper-pass.json'))).toBe(false);
      expect(existsSync(join(sharedDir, 'reaper-pass.json.lock'))).toBe(false);
    } finally {
      await otherGate.release();
    }
    expect(driverGate.isBusy(NOW_MS)).toBe(false);
    const control = runtimeOf();
    const controlCall = await runPass(control.runtime, sharedDir, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
      gateBusy: () => driverGate.isBusy(NOW_MS),
    });
    expect(controlCall.outcome).toEqual({ projects: 2, repaired: 0, unknown: 0 });
    expect(control.requests).toHaveLength(2);
  });

  it('leaves the pass out when the sweep schedule cannot be read', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), 'not a schedule');
    const opened = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
    expect(opened.isBusy(NOW_MS)).toBe(true);
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, dir, { gateBusy: () => opened.isBusy(NOW_MS) });
    expect(call.outcome).toBe('skipped');
    expect(harness.list).not.toHaveBeenCalled();
    expect(harness.requests).toEqual([]);
    expect(existsSync(join(dir, 'reaper-pass.json'))).toBe(false);

    // Readable when the gate was made, unreadable now.
    const later = tempDir();
    const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(later));
    expect(gate.isBusy(NOW_MS)).toBe(false);
    writeFileSync(join(later, WORKTREE_GC_STATE_FILE), 'not a schedule');
    expect(gate.isBusy(NOW_MS)).toBe(true);
    rmSync(join(later, WORKTREE_GC_STATE_FILE));
    expect(gate.isBusy(NOW_MS)).toBe(false);
  });

  it('counts a failing project and carries on', async () => {
    const harness = runtimeOf({
      projects: [{ projectId: 'p1' }, { projectId: 'p2' }, { projectId: 'p3' }],
      reap: async (request) => {
        if (request.projectId === 'p1') {
          throw new Error('boom');
        }
        if (request.projectId === 'p2') {
          return { ...completedResult(), outcome: 'refused', reason: 'store-unreadable' };
        }
        return completedResult({
          repairs: [{ key: 'k1', kind: 'dead-attempt', subject: 's', outcome: 'completed' }],
          unknown: [{ subject: 's', reason: 'unreadable' }],
        });
      },
    });
    const call = await runPass(harness.runtime, tempDir(), {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).toEqual({ projects: 3, repaired: 1, unknown: 3 });
    expect(harness.requests.map((request) => request.projectId)).toEqual(['p1', 'p2', 'p3']);
    expect(countsOf(call.lines)).toEqual({ projects: 3, repaired: 1, unknown: 3 });
  });

  it('counts a failed project list without throwing', async () => {
    for (const list of [
      async () => {
        throw new Error('down');
      },
      async () => ({ outcome: 'unavailable', reason: 'unreadable' }),
    ]) {
      const harness = runtimeOf({ list });
      const call = await runPass(harness.runtime, tempDir(), {
        reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
      });
      expect(call.outcome).toEqual({ projects: 0, repaired: 0, unknown: 1 });
      expect(harness.requests).toEqual([]);
      expect(countsOf(call.lines)).toEqual({ projects: 0, repaired: 0, unknown: 1 });
    }
  });

  it('starts no project after the pass budget is spent', async () => {
    let fakeNow = 1_000_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const harness = runtimeOf({
        projects: [{ projectId: 'p1' }, { projectId: 'p2' }],
        reap: async () => {
          fakeNow += 61_000;
          return completedResult();
        },
      });
      const call = await runPass(harness.runtime, tempDir(), {
        reaper: reaperOf({ repairs: { 'dead-attempt': true }, passBudgetSeconds: 60 }),
      });
      expect(call.outcome).toEqual({ projects: 1, repaired: 0, unknown: 0 });
      expect(harness.requests.map((request) => request.projectId)).toEqual(['p1']);
      expect(countsOf(call.lines)).toEqual({ projects: 1, repaired: 0, unknown: 0 });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('time limits of the repairs', () => {
  /**
   * Wait in real time until the call that never answers was made (the step's own file work is real), then move the
   * clock second by second. Answers the result and how long the step waited, or null when it still waits at the end.
   */
  async function waitedFor<T>(work: Promise<T>, called: () => boolean): Promise<{ readonly value: T; readonly ms: number } | null> {
    let settled: { readonly value: T } | null = null;
    void work.then((value) => {
      settled = { value };
    });
    await expect.poll(called, { timeout: 5_000 }).toBe(true);
    const startedAtMs = Date.now();
    while (settled === null && Date.now() - startedAtMs < 300_000) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return settled === null ? null : { value: (settled as { readonly value: T }).value, ms: Date.now() - startedAtMs };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW_MS });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops waiting for a repair that never answers when the budget is spent', async () => {
    const harness = runtimeOf({ reap: () => new Promise(() => undefined) });
    const call = await waitedFor(
      runPass(harness.runtime, tempDir(), {
        reaper: reaperOf({ repairs: { 'dead-attempt': true }, passBudgetSeconds: 60 }),
      }),
      () => harness.requests.length === 1,
    );
    expect(call).toMatchObject({ value: { outcome: { projects: 1, repaired: 0, unknown: 1 } }, ms: 60_000 });
  });

  it('stops waiting for a project list that never answers', async () => {
    const harness = runtimeOf({ list: () => new Promise(() => undefined) });
    const call = await waitedFor(runPass(harness.runtime, tempDir()), () => harness.list.mock.calls.length === 1);
    expect(call).toMatchObject({
      value: { outcome: { projects: 0, repaired: 0, unknown: 1 } },
      ms: WORKTREE_GC_CALL_TIMEOUT_MS,
    });
    expect(harness.requests).toEqual([]);
  });

  it('tells a repair not to go on once it is no longer waited for', async () => {
    const whileCalled: (boolean | undefined)[] = [];
    const harness = runtimeOf({
      reap: async (request) => {
        whileCalled.push(request.keepGoing?.());
        return request.projectId === 'p1' ? completedResult() : await new Promise(() => undefined);
      },
    });
    const work = runPass(harness.runtime, tempDir());
    const call = await waitedFor(work, () => {
      const second = harness.requests[1];
      return second !== undefined && second.keepGoing?.() === true;
    });
    expect(call).toMatchObject({ value: { outcome: { projects: 2, repaired: 0, unknown: 1 } } });
    expect(whileCalled).toEqual([true, true]);
    expect(harness.requests[1]?.keepGoing?.()).toBe(false);
  });

  it('gives each project only what is left of the one budget', async () => {
    const harness = runtimeOf({
      projects: [{ projectId: 'p1' }, { projectId: 'p2' }, { projectId: 'p3' }, { projectId: 'p4' }],
      reap: async (request) => {
        vi.setSystemTime(Date.now() + (request.projectId === 'p2' ? 29_500 : 20_000));
        return completedResult();
      },
    });
    const call = await runPass(harness.runtime, tempDir(), {
      reaper: reaperOf({ repairs: { 'dead-attempt': true }, passBudgetSeconds: 60 }),
    });
    expect(call.outcome).toEqual({ projects: 3, repaired: 0, unknown: 0 });
    // 60 s, then 40 s, then 10.5 s rounded up; the fourth project starts after the end and is left out.
    expect(harness.requests.map((request) => request.policy?.passBudgetSeconds)).toEqual([60, 40, 11]);
    for (const request of harness.requests) {
      expect(request.policy?.repairs).toEqual({ 'dead-attempt': true });
    }
  });
});

describe('the repairs in the driver step', () => {
  type ReaperSetting = Pick<ResolvedConductorReaperPolicy, 'enabled'> & { readonly repairs: RepairFlags };

  function installationWith(reaper: ReaperSetting): FleetInstallation {
    return {
      schemaVersion: 2,
      hosts: {
        local: {
          transport: 'local',
          worktreeRoot: '/tmp/fleet-reaper-pass-worktrees',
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
      forge: { mode: 'none' },
      policy: { conductor: { enabled: true, reaper } },
    };
  }

  async function drive(
    reaper: ReaperSetting,
    mode: '--live' | '--dry-run',
    reap: (runtime: FleetCliRuntime, request: ReapZombiesRequest) => Promise<ReapZombiesResult> = async () => completedResult(),
  ): Promise<{ readonly dir: string; readonly requests: ReapZombiesRequest[]; readonly stderr: string[]; readonly busyReads: number }> {
    const dir = tempDir();
    const runtime = createFleetCliRuntime({
      stateDir: dir,
      installation: installationWith(reaper),
      runSubprocess: () => {
        throw new Error('no subprocess in this test');
      },
      env: {},
    });
    await seedProfile(runtime, {
      projectId: 'project-example-1',
      displayName: 'Example Project',
      repository: 'repo-example-1',
      designatedDispatcherHost: 'local',
      policyRevision: 'policy-example-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: {},
      nowIso: NOW_ISO,
    });
    const requests: ReapZombiesRequest[] = [];
    vi.spyOn(runtime.conductor.reapZombies, 'reapZombies').mockImplementation(async (request) => {
      requests.push(request);
      return await reap(runtime, request);
    });
    const busy = vi.spyOn(WorktreeGcGate.prototype, 'isBusy');
    const stderr: string[] = [];
    try {
      const code = await runCli(
        ['conductor', 'run', mode, '--once'],
        { stdout: () => undefined, stderr: (text: string) => { stderr.push(text); } } as CliIo,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          now: () => NOW_ISO,
          stateDir: dir,
          tunnel: { ensureTunnel: async () => 'not-applicable', stop: async () => {}, release: async () => {} },
        },
      );
      expect(code).toBe(0);
      return { dir, requests, stderr, busyReads: busy.mock.calls.length };
    } finally {
      busy.mockRestore();
    }
  }

  it('runs the configured repairs once per due live pass, with the time of the pass', async () => {
    const on = await drive({ enabled: true, repairs: { 'dead-attempt': true, 'merged-worktree': true } }, '--live');
    expect(on.requests).toHaveLength(1);
    expect(on.requests[0]).toMatchObject({ projectId: 'project-example-1', nowIso: NOW_ISO });
    expect(on.requests[0]?.policy?.repairs).toEqual({ 'dead-attempt': true });
    expect(on.busyReads).toBe(1);
    expect(on.stderr.filter((line) => line.includes('reaperRepairs'))).toEqual([
      '{"reaperRepairs":{"projects":1,"repaired":0,"unknown":0}}\n',
    ]);
    expect(JSON.parse(readFileSync(join(on.dir, 'reaper-pass.json'), 'utf8'))).toEqual({ lastRunMs: NOW_MS });
  });

  it('reads no sweep schedule and runs nothing without a configured repair or in a dry run', async () => {
    for (const [reaper, mode] of [
      [{ enabled: true, repairs: { 'merged-worktree': true } }, '--live'],
      [{ enabled: false, repairs: { 'dead-attempt': true } }, '--live'],
      [{ enabled: true, repairs: { 'dead-attempt': true } }, '--dry-run'],
    ] as const) {
      const off = await drive(reaper, mode);
      expect(off.requests).toEqual([]);
      expect(off.busyReads).toBe(0);
      expect(off.stderr.join('')).not.toContain('reaperRepairs');
      expect(existsSync(join(off.dir, 'reaper-pass.json'))).toBe(false);
    }
  });

  it('keeps the orchestrator session renewed while the repairs run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      let renewals = 0;
      const on = await drive({ enabled: true, repairs: { 'dead-attempt': true } }, '--live', async (runtime) => {
        const save = vi.spyOn(runtime.coordination.orchestratorSessionRepository, 'save');
        await vi.advanceTimersByTimeAsync(60_000);
        try {
          // The renewal reads its store for real: wait in real time until it saves, however slow the host is.
          await expect.poll(() => save.mock.calls.length, { timeout: 10_000 }).toBeGreaterThan(0);
        } finally {
          renewals = save.mock.calls.length;
          save.mockRestore();
        }
        return completedResult();
      });
      expect(on.requests).toHaveLength(1);
      expect(renewals).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});

describe('hostile reaper-pass.json input', () => {
  it('refuses a file over 1024 bytes before it is parsed', async () => {
    const base = JSON.stringify({ lastRunMs: 0 });
    const text = `${base}${' '.repeat(1025 - base.length)}`;
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(1024);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      await expectSkippedTimeFile(text);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('accepts a file of exactly 1024 bytes', async () => {
    const base = JSON.stringify({ lastRunMs: 0 });
    const text = `${base}${' '.repeat(1024 - base.length)}`;
    expect(Buffer.byteLength(text, 'utf8')).toBe(1024);
    const dir = tempDir();
    writeFileSync(join(dir, 'reaper-pass.json'), text);
    const harness = runtimeOf({ projects: [{ projectId: 'p1' }] });
    const call = await runPass(harness.runtime, dir, {
      reaper: reaperOf({ repairs: { 'dead-attempt': true } }),
    });
    expect(call.outcome).toEqual({ projects: 1, repaired: 0, unknown: 0 });
    expect(harness.requests).toHaveLength(1);
  });

  it('refuses text that does not parse, a missing field, null, or a wrong type', async () => {
    for (const text of [
      '{',
      '{}',
      '{"other":0}',
      '{"lastRunMs":null}',
      '{"lastRunMs":"0"}',
      '{"lastRunMs":1.5}',
      '{"lastRunMs":-1}',
      '{"lastRunMs":9007199254740992}',
    ]) {
      await expectSkippedTimeFile(text);
    }
  });

  it('refuses an unknown key', async () => {
    for (const text of [
      '{"lastRunMs":0,"extra":true}',
      '{"lastRunMs":0,"Extra":0}',
    ]) {
      await expectSkippedTimeFile(text);
    }
  });

  it('refuses a reserved key', async () => {
    for (const text of [
      '{"lastRunMs":0,"__proto__":{"x":1}}',
      '{"lastRunMs":0,"constructor":{}}',
      '{"lastRunMs":0,"prototype":{}}',
    ]) {
      await expectSkippedTimeFile(text);
    }
  });

  it('refuses an array or array-like object at the top level', async () => {
    for (const text of [
      '[]',
      '[0]',
      '{"0":0,"length":1}',
      '{"length":0}',
    ]) {
      await expectSkippedTimeFile(text);
    }
  });

  it('refuses invalid JSON without echoing the input in the stderr line', async () => {
    const dir = tempDir();
    const file = join(dir, 'reaper-pass.json');
    const secret = 'do-not-echo-this-input';
    writeFileSync(file, `{"lastRunMs":${secret}}`);
    const harness = runtimeOf();
    const call = await runPass(harness.runtime, dir);
    expect(call.outcome).toBe('skipped');
    expect(call.lines).toHaveLength(1);
    expect(call.lines[0]).not.toContain(secret);
    expect(harness.requests).toEqual([]);
  });
});

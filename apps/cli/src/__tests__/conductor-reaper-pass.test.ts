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
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';
import type {
  ReapZombiesRequest,
  ReapZombiesResult,
  RunConductorPassResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { maybeRunReaperRepairs, type ReaperPassInput } from '../conductor-reaper-pass.js';
import { WorktreeGcGate, reaperPolicyForSweep } from '../conductor-worktree-gc.js';
import { fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';
import { withFileLock, writeJsonAtomically } from '../file-store.js';
import type { CliIo } from '../index.js';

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
    gateBusy: overrides.gateBusy ?? false,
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
      const call = await runPass(harness.runtime, dir, testCase);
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
        gateBusy: gate.isBusy(NOW_MS),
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
        gateBusy: driverGate.isBusy(NOW_MS),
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
      gateBusy: driverGate.isBusy(NOW_MS),
    });
    expect(controlCall.outcome).toEqual({ projects: 2, repaired: 0, unknown: 0 });
    expect(control.requests).toHaveLength(2);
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

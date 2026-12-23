import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdvisoryStoreAdapter,
  DiagnoseInvariantFailureUseCase,
  ExecutionJournalAdapter,
  FindingsLogJsonlAdapter,
  HeldWorkOrderRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  TelemetryDispositionAdapter,
  WorkOrderRepositoryAdapter,
  computeRegisterWorkOrderRequestDigest,
  gateJobKeyHash,
  laneRunPremergeKey,
  latestGateJobKey,
  overlapPathCode,
  type CommandExecutorPort,
  type DiagnoseInvariantFailureRequest,
  type DiagnoseInvariantFailureResult,
  type InvariantResult,
  type RunInvariantChecksRequest,
  type RunInvariantChecksResult,
  type SpanDisposition,
} from '@fleet/work-execution';

import { runCli } from '../index.js';
import { SENTINEL_DEADLINE_MS, driverUnitEnv, gateSlotSettings, readActiveRunsBacklog, readPendingRuns, requirePlainJournal, sentinelCommand, sentinelHelpRequested, sentinelThresholds } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const PROBE_ENV = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' } as const;
const IDS = ['INV1', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9', 'INV10', 'INV11', 'INV12', 'INV13', 'INV14', 'INV15', 'INV16', 'INV17', 'INV19', 'INV23'] as const;

function results(verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}): readonly InvariantResult[] {
  return IDS.map((id) => ({ id, verdict: verdicts[id] ?? 'ok', evidence: [`code=${id}`], observedAt: NOW }));
}
const okRun = (verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}) => async (): Promise<RunInvariantChecksResult> => ({
  outcome: 'ok',
  exitCode: Object.values(verdicts).every((v) => v === 'ok') ? 0 : 1,
  results: results(verdicts),
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

let entrySeq = 0;
let runSeq = 0;

/** Waits until the process's own command line names the path the gate job's liveness probe looks for. */
async function waitForCmdline(pid: number, needle: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(needle)) return;
    } catch {
      // The process is not there yet; try again.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the gate job process did not start');
}

/** One conduct entry in a run's own journal: the run's state at a given time. */
async function appendConduct(dir: string, runId: string, state: string, at: string): Promise<void> {
  entrySeq += 1;
  const appended = await new LaneRunJournalAdapter({ stateDir: dir }).append({
    version: 1,
    entryId: `01ARZ3NDEKTSV4RRFFQ69G5F${String(entrySeq).padStart(2, '0')}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: at,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  } as never);
  expect(appended.outcome).toBe('appended');
}

/** A stored run with its conduct entries; `attemptIds` names the attempts it has dispatched. */
async function seedRun(
  dir: string,
  workOrderId: string,
  conducts: readonly { state: string; at: string }[],
  options: { tier?: number; parked?: unknown; attemptIds?: readonly string[] } = {},
): Promise<string> {
  runSeq += 1;
  const runId = `run-01ARZ3NDEKTSV4RRFFQ69GR${String(runSeq).padStart(3, '0')}`;
  const created = await new LaneRunRepositoryAdapter({ stateDir: dir }).create({
    version: 1,
    runId,
    workOrderId,
    tier: options.tier ?? 1,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [...(options.attemptIds ?? [])],
    prNumber: null,
    parked: options.parked ?? null,
    parkCount: options.parked === undefined ? 0 : 1,
    lease: null,
    revision: 1,
    runPolicyRevision: 'rev-1',
  } as never);
  expect(created.outcome).toBe('saved');
  for (const conduct of conducts) await appendConduct(dir, runId, conduct.state, conduct.at);
  return runId;
}

describe('fleet-v2 sentinel invariants', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('cli-sentinel-exit-0-all-ok: prints one line per check and exits 0', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, { now: () => NOW, run: okRun() });
    expect(code).toBe(0);
    const lines = c.out.join('').trimEnd().split('\n');
    expect(lines).toHaveLength(IDS.length);
    expect(lines[0]).toBe('INV1 ok code=INV1');
    expect(lines[8]).toBe('INV9 ok code=INV9');
    expect(lines[9]).toBe('INV10 ok code=INV10');
    expect(lines[10]).toBe('INV11 ok code=INV11');
    expect(c.err).toEqual([]);
  });

  it('cli-sentinel-exit-1-on-fail-or-unknown', async () => {
    const cases: Record<string, 'ok' | 'fail' | 'unknown'>[] = [{ INV3: 'fail' }, { INV8: 'unknown' }];
    for (const verdicts of cases) {
      const c = capture();
      expect(await sentinelCommand(['invariants'], c.io, { now: () => NOW, run: okRun(verdicts) })).toBe(1);
    }
  });

  it('prints one JSON object with --json', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { now: () => NOW, run: okRun() });
    expect(code).toBe(0);
    const parsed = JSON.parse(c.out.join(''));
    expect(parsed).toMatchObject({ outcome: 'ok', exitCode: 0, observedAt: NOW });
    expect(parsed.results).toHaveLength(IDS.length);
    expect(c.out).toHaveLength(1);
  });

  it('exits 1 and shows the reason code when the pass is refused, with any results it has', async () => {
    const c = capture();
    const run = async (): Promise<RunInvariantChecksResult> => ({ outcome: 'refused', exitCode: 1, reason: 'journal-unwritable', results: results() });
    expect(await sentinelCommand(['invariants'], c.io, { now: () => NOW, run })).toBe(1);
    expect(c.out.join('')).toContain('refused journal-unwritable');
    const j = capture();
    await sentinelCommand(['invariants', '--json'], j.io, { now: () => NOW, run });
    expect(JSON.parse(j.out.join(''))).toMatchObject({ outcome: 'refused', reason: 'journal-unwritable' });
  });

  it('runs with the 60 s overall deadline and the injected clock', async () => {
    let seen: RunInvariantChecksRequest | null = null;
    const c = capture();
    await sentinelCommand(['invariants'], c.io, {
      now: () => NOW,
      run: async (request) => {
        seen = request;
        return { outcome: 'ok', exitCode: 0, results: results() };
      },
    });
    expect(seen).toMatchObject({ nowIso: NOW, deadlineMs: 60_000 });
    expect(SENTINEL_DEADLINE_MS).toBe(60_000);
  });

  it('passes the policy defaults as thresholds when the installation is invalid or absent', async () => {
    const t = sentinelThresholds({ loadInstallation: () => ({ status: 'invalid' }) as never, env: {} });
    expect(t).toEqual({
      gatingStallMinutes: 30,
      gatingStallMinCount: 5,
      worktreeMargin: 2,
      minFreeDiskGiB: {},
      creditMinUsd: 5,
      seatErrorRateMax: 0.5,
      driverRestartWindow: { windowMinutes: 60, maxRestarts: 3 },
      driverLeaseLapseMinutes: 15,
      seatMinSample: 10,
      missingJobGraceMinutes: 2,
      phantomRunGraceMinutes: 15,
      slowPassP50Seconds: 120,
      slowPassMaxSeconds: 900,
      slowPassWindow: 10,
    });
    expect(sentinelThresholds({ loadInstallation: () => { throw new Error('boom'); }, env: {} })).toEqual(t);
  });

  it('INV10 uses the conductor policy grace window, so the sentinel and the conductor agree', () => {
    const loaded = { status: 'loaded', installation: { policy: { conductor: { enabled: true, phantomRunGraceMinutes: 40 } } } };
    expect(sentinelThresholds({ loadInstallation: () => loaded as never }).phantomRunGraceMinutes).toBe(40);
  });

  it('passes the configured policy.sentinel.invariants thresholds to the pass', async () => {
    const loaded = {
      status: 'loaded',
      installation: { policy: { sentinel: { invariants: { creditMinUsd: 9, driverRestartWindow: 15, minFreeDiskGiB: { '/pool': 40 } } } } },
    };
    let seen: RunInvariantChecksRequest | null = null;
    await sentinelCommand(['invariants'], capture().io, {
      now: () => NOW,
      loadInstallation: () => loaded as never,
      run: async (request) => {
        seen = request;
        return { outcome: 'ok', exitCode: 0, results: results() };
      },
    });
    expect((seen as unknown as RunInvariantChecksRequest).thresholds).toMatchObject({
      creditMinUsd: 9,
      minFreeDiskGiB: { '/pool': 40 },
      driverRestartWindow: { windowMinutes: 15, maxRestarts: 3 },
    });
  });

  it('cli-sentinel-60s-deadline: a pass that never answers is the use case budget, not a hang in the command', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, {
      now: () => NOW,
      run: async () => ({ outcome: 'refused', exitCode: 1, reason: 'snapshot-timeout', results: null }),
    });
    expect(code).toBe(1);
    expect(c.out.join('')).toContain('refused snapshot-timeout');
  });

  it('cli-sentinel-usage-error-exit-2: rejects unknown subcommands, flags and positionals without running probes and without echoing them', async () => {
    let ran = 0;
    const run = async (): Promise<RunInvariantChecksResult> => {
      ran += 1;
      return { outcome: 'ok', exitCode: 0, results: results() };
    };
    for (const argv of [[], ['nope'], ['invariants', '--nope-SECRETFLAG'], ['invariants', 'positional-SECRET'], ['invariants', '--json', '--json'], ['invariants', '--json', 'extra']]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { now: () => NOW, run })).toBe(2);
      expect(c.err.join('')).toContain('Invalid sentinel arguments');
      expect(c.err.join('') + c.out.join('')).not.toContain('SECRET');
    }
    expect(ran).toBe(0);
  });

  it('answers help for sentinel, sentinel --help and sentinel invariants --help with exit 0 and runs nothing', async () => {
    for (const argv of [['--help'], ['help'], ['invariants', '--help'], ['invariants', '-h']]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { run: okRun() })).toBe(0);
      expect(c.out.join('')).toContain('sentinel invariants');
    }
    expect(sentinelHelpRequested(['invariants', '--help', '--json'])).toBe(false);
  });

  it('survives a hostile argv: holes, non-strings and an enormous array', async () => {
    const holey: string[] = ['invariants'];
    holey[3] = '--json';
    for (const argv of [holey, [7 as never], new Array(100).fill('invariants'), null as never]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { run: okRun() })).toBe(2);
    }
  });

  it('exits 1 without throwing when the pass itself throws or the clock does', async () => {
    const c = capture();
    expect(
      await sentinelCommand(['invariants'], c.io, {
        run: async () => {
          throw new Error('boom-SECRET');
        },
      }),
    ).toBe(1);
    expect(c.err.join('')).not.toContain('SECRET');
    const d = capture();
    expect(await sentinelCommand(['invariants'], d.io, { now: () => { throw new Error('clock'); }, run: okRun() })).toBe(1);
  });

  it('is registered in runCli with help text and passes the state dir through', async () => {
    const c = capture();
    expect(await runCli(['sentinel', '--help'], c.io)).toBe(0);
    expect(c.out.join('')).toContain('sentinel invariants');
    const d = capture();
    expect(await runCli(['sentinel', 'bogus'], d.io)).toBe(2);
  });

  it('cli-sentinel-never-takes-conductor-lock: a real composed pass over an empty state dir leaves no lease or lock file and exits 1 on unknown probes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-cli-'));
    dirs.push(dir);
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, {
      stateDir: dir,
      now: () => NOW,
      env: {},
    });
    expect(code).toBe(1);
    const files = readdirSync(dir);
    expect(files.filter((f) => /lease|lock/i.test(f))).toEqual([]);
    expect(c.out.join('') + c.err.join('')).toMatch(/refused|unknown/);
  });

  it('cli-sentinel-INV1S-evidence: the composed pass reports the slot-wait count on the real path', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-cli-inv1s-'));
    const probeDir = mkdtempSync(join(tmpdir(), 'sentinel-cli-inv1s-probe-'));
    dirs.push(stateDir, probeDir);
    const clone = join(probeDir, 'clone');
    mkdirSync(clone);
    const c = capture();
    const code = await sentinelCommand(['invariants'], c.io, {
      stateDir,
      now: () => NOW,
      env: {
        FLEET_SENTINEL_GATE_HOST: 'local',
        FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-driver.service',
        FLEET_SENTINEL_WORKTREE_CLONE: clone,
        FLEET_SENTINEL_WORKTREE_LIMIT: '10',
        FLEET_SENTINEL_WORKTREE_FS: probeDir,
      },
    });
    expect(code).toBe(1);
    expect(c.out.join('').split('\n')[0]).toMatch(/^INV1 (ok|fail) .*waitingForSlot=0/);
  });

  it('cli-sentinel-INV1S2-evidence: the composed pass reports the exempt count on the real path', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-cli-inv1s2-'));
    const probeDir = mkdtempSync(join(tmpdir(), 'sentinel-cli-inv1s2-probe-'));
    const home = mkdtempSync(join(tmpdir(), 'sentinel-cli-inv1s2-home-'));
    dirs.push(stateDir, probeDir, home);
    const clone = join(probeDir, 'clone');
    mkdirSync(clone);
    // The pass reads the wall clock here: the gate job's own times come from the same host clock.
    const nowMs = Date.now();
    const minutesBefore = (m: number): string => new Date(nowMs - m * 60_000).toISOString();
    // A run that has been gating for an hour, on the attempt whose gate job is still running.
    const attemptId = 'attempt-inv1s2';
    await seedRun(stateDir, 'wo-inv1s2', [{ state: 'gating', at: minutesBefore(60) }], { attemptIds: [attemptId] });
    const head = 'a'.repeat(40);
    const acceptEntry = {
      id: `${attemptId}:accept:${head}:0`,
      attemptId,
      workOrderId: 'wo-inv1s2',
      action: 'accept' as const,
      baseCommit: head,
      recordedAtIso: minutesBefore(61),
      status: 'completed' as const,
      sessionId: null,
      detail: null,
    };
    await new ExecutionJournalAdapter({ stateDir }).appendJournalEntry(acceptEntry as never);
    // The gate job's own directory, named from the hash of its key, with a live process inside it.
    const key = latestGateJobKey([acceptEntry], attemptId);
    expect(typeof key).toBe('string');
    const jobDir = join(home, '.local', 'state', 'fleet-v2', 'gate-jobs', `${gateJobKeyHash(key as string)}-c0`);
    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const startedAt = Math.floor(nowMs / 1000) - 60;
    writeFileSync(join(jobDir, 'meta'), `${startedAt} ${startedAt + 3600} -\n`);
    // The status probe proves the job alive by its own command line, which names its directory.
    const child = spawn('sh', ['-c', 'while true; do sleep 1; done', jobDir], { stdio: 'ignore' });
    const pid = child.pid;
    if (pid === undefined) throw new Error('the gate job process did not start');
    writeFileSync(join(jobDir, 'pid'), `${pid}\n`);
    // The gate-job listing reads `$HOME/.local/state/fleet-v2/gate-jobs`: point it at this one, never the real one.
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_STATE_HOME', '');
    try {
      await waitForCmdline(pid, jobDir);
      const c = capture();
      const code = await sentinelCommand(['invariants'], c.io, {
        stateDir,
        now: () => new Date().toISOString(),
        env: {
          FLEET_SENTINEL_GATE_HOST: 'local',
          FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-driver.service',
          FLEET_SENTINEL_WORKTREE_CLONE: clone,
          FLEET_SENTINEL_WORKTREE_LIMIT: '10',
          FLEET_SENTINEL_WORKTREE_FS: probeDir,
        },
      });
      expect(code).toBe(1);
      const line = c.out.join('').split('\n')[0] ?? '';
      // The row is an hour old, so without the exemption it would be a stall; its job is running.
      expect(line).toMatch(/^INV1 ok /);
      expect(line).toMatch(/stalled=0 min=5 noJob=0 oldestMin=0 waitingForSlot=0 exempt=1/);
    } finally {
      child.kill();
      vi.unstubAllEnvs();
    }
  });
});

describe('sentinel driver-unit probe environment', () => {
  it('carries XDG_RUNTIME_DIR for the user manager and no credential-shaped variable', () => {
    const env = driverUnitEnv({ PATH: '/bin', HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000', GH_TOKEN: 'secret', SSH_AUTH_SOCK: '/s' });
    expect(env.XDG_RUNTIME_DIR).toBe('/run/user/1000');
    expect(Object.keys(env)).not.toContain('GH_TOKEN');
    expect(Object.keys(env)).not.toContain('SSH_AUTH_SOCK');
  });
});

describe('sentinel INV14 to INV16 over real read-only stores', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const newDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-inv14-'));
    dirs.push(dir);
    return dir;
  };
  const minutesAgo = (m: number): string => new Date(Date.parse(NOW) - m * 60_000).toISOString();

  const workOrder = (id: string, state: 'approved' | 'merged' = 'approved') => ({
    id,
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/fleet',
    baseCommit: '1111111111111111111111111111111111111111',
    ownedPaths: ['packages/a/src'],
    policyRevision: 'rev-1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: '2026-12-01T00:00:00.000Z',
    updatedAtIso: '2026-12-01T00:00:00.000Z',
  });

  async function seedPremergeSuccess(dir: string, runId: string, at: string): Promise<void> {
    const key = (laneRunPremergeKey(runId, 0, 'abc123abc123') as { key: string }).key;
    const journal = new LaneRunJournalAdapter({ stateDir: dir });
    const base = { version: 1, key, runId, mode: null, expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, detail: null, grantId: null, state: null };
    entrySeq += 1;
    const intent = await journal.append({
      ...base,
      entryId: `01ARZ3NDEKTSV4RRFFQ69G5F${String(entrySeq).padStart(2, '0')}`,
      kind: 'intent',
      recordedAtIso: new Date(Date.parse(at) - 60_000).toISOString(),
    } as never);
    expect(intent.outcome).toBe('appended');
    entrySeq += 1;
    const result = await journal.append({
      ...base,
      entryId: `01ARZ3NDEKTSV4RRFFQ69G5F${String(entrySeq).padStart(2, '0')}`,
      kind: 'result',
      outcome: 'completed',
      reasonCode: 'premerge-success',
      recordedAtIso: at,
    } as never);
    expect(result.outcome).toBe('appended');
  }

  async function seedHeld(dir: string, workOrderId: string): Promise<void> {
    const repo = new HeldWorkOrderRepositoryAdapter({ stateDir: dir });
    const request = {
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'acme/fleet',
      baseCommit: '1111111111111111111111111111111111111111',
      ownedPaths: ['packages/a/src'],
      policyRevision: 'rev-1',
      risk: 'high' as const,
      baseBranch: 'main',
      prerequisiteWorkOrderIds: [],
    };
    const requestDigest = computeRegisterWorkOrderRequestDigest(workOrderId, request, null);
    const intentId = `hold-${requestDigest.slice(0, 24)}`;
    const recorded = await repo.recordHoldIntent({
      version: 1,
      stage: 'intent',
      intentId,
      workOrderId,
      requestDigest,
      briefRequestRef: null,
      blockerKind: 'open-pr',
      blockerId: '42',
      pathCode: overlapPathCode('packages/a/src'),
      heldAtIso: '2026-12-02T08:00:00.000Z',
    });
    expect(recorded.outcome).toBe('recorded');
    expect((await repo.completeHoldIntent({ intentId, workOrderId, requestDigest })).outcome).toBe('held');
  }

  async function inv14(dir: string, env: Record<string, string> = {}): Promise<{ code: number; verdict: string; evidence: string[]; all: { id: string; verdict: string; evidence: string[] }[] }> {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { stateDir: dir, now: () => NOW, env: { ...PROBE_ENV, ...env } });
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    const row = parsed.results.find((r) => r.id === 'INV14');
    expect(row).toBeDefined();
    return { code, verdict: row!.verdict, evidence: row!.evidence, all: parsed.results };
  }

  describe('INV1S gate-slot settings of the composed pass', () => {
    const slotLine = (c: ReturnType<typeof capture>): string => c.out.join('').split('\n')[0];

    /** The lock table's own spelling of a file: hex `MAJ:MIN:INODE`, the device split as the kernel does. */
    function tableKey(file: string): { readonly key: string; readonly ino: number } {
      const { dev, ino } = statSync(file);
      const big = BigInt(dev);
      const major = ((big >> 8n) & 0xfffn) | ((big >> 32n) & ~0xfffn);
      const minor = (big & 0xffn) | ((big >> 12n) & ~0xffn);
      return { key: `${major.toString(16).padStart(2, '0')}:${minor.toString(16).padStart(2, '0')}:${ino}`, ino };
    }

    /** The lock table lists the file under another device number than `stat` gives (btrfs, overlay, a bind mount). */
    class SlotDeviceMismatch extends Error {}

    /**
     * Holds the slot lock files `fleet-v2-gate-slot.<i>` with real flocks until the returned stop is called.
     * Fails unless the lock table shows every wanted lock held; a table that lists the files only under another
     * device number is a `SlotDeviceMismatch`, so the caller can skip instead of asserting on a state it cannot see.
     */
    async function holdSlots(lockDir: string, indexes: readonly number[]): Promise<() => void> {
      const files = indexes.map((index) => join(lockDir, `fleet-v2-gate-slot.${index}`));
      for (const file of files) writeFileSync(file, '', { flag: 'a' });
      const children = files.map((file) => spawn('flock', ['-n', file, 'sleep', '120'], { stdio: 'ignore' }));
      const stop = (): void => children.forEach((child) => child.kill());
      const keys = files.map(tableKey);
      let table = '';
      let held = 0;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        table = readFileSync('/proc/locks', 'utf8');
        held = keys.filter(({ key }) => table.includes(` ${key} `)).length;
        if (held === keys.length) return stop;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      stop();
      if (keys.filter(({ ino }) => new RegExp(`:${ino} `).test(table)).length > held) {
        throw new SlotDeviceMismatch('the lock table names the lock files under another device');
      }
      throw new Error(`only ${held} of ${keys.length} slot locks are held`);
    }

    async function pass(env: Record<string, string>, runAge = 10): Promise<ReturnType<typeof capture>> {
      const stateDir = newDir();
      const probeDir = newDir();
      const clone = join(probeDir, 'clone');
      mkdirSync(clone);
      await seedRun(stateDir, 'wo-gating-slot', [{ state: 'gating', at: minutesAgo(runAge) }]);
      const c = capture();
      // The gate-job listing reads `$HOME/.local/state/fleet-v2/gate-jobs`: point it at an empty one, never the real one.
      const home = newDir();
      mkdirSync(join(home, '.local', 'state', 'fleet-v2', 'gate-jobs'), { recursive: true, mode: 0o700 });
      vi.stubEnv('HOME', home);
      vi.stubEnv('XDG_STATE_HOME', '');
      try {
        await sentinelCommand(['invariants'], c.io, {
          stateDir,
          now: () => NOW,
          env: {
            FLEET_SENTINEL_GATE_HOST: 'local',
            FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-driver.service',
            FLEET_SENTINEL_WORKTREE_CLONE: clone,
            FLEET_SENTINEL_WORKTREE_LIMIT: '10',
            FLEET_SENTINEL_WORKTREE_FS: probeDir,
            ...env,
          },
        });
      } finally {
        vi.unstubAllEnvs();
      }
      return c;
    }

    it.skipIf(!existsSync('/proc/locks'))(
      'reads the slot count and lock directory from the gate-slot variables: 16 slots, a custom directory, a non-empty state',
      async (context) => {
        const lockDir = newDir();
        // All sixteen slots are held: the run without a job is queued for a slot, not stalled.
        const stopAll = await holdSlots(lockDir, Array.from({ length: 16 }, (_, index) => index + 1)).catch(
          (error: unknown) => {
            if (error instanceof SlotDeviceMismatch) return context.skip(error.message);
            throw error;
          },
        );
        try {
          const queued = await pass({ FLEET_V2_GATE_SLOTS: '16', FLEET_V2_GATE_LOCK_DIR: lockDir });
          expect(slotLine(queued)).toMatch(/^INV1 \w+ .*stalled=0 .*waitingForSlot=1/);
        } finally {
          stopAll();
        }
        // Only eight of sixteen are held: a slot is free, so the same run is a stall and is counted as one.
        const lockDirB = newDir();
        const stopHalf = await holdSlots(lockDirB, [1, 2, 3, 4, 5, 6, 7, 8]);
        try {
          const free = await pass({ FLEET_V2_GATE_SLOTS: '16', FLEET_V2_GATE_LOCK_DIR: lockDirB });
          expect(slotLine(free)).toMatch(/^INV1 \w+ .*stalled=1 .*waitingForSlot=0/);
        } finally {
          stopHalf();
        }
      },
      60_000,
    );

    it('reads an invalid slot count or lock directory as unknown, never ok', async () => {
      const lockDir = newDir();
      for (const env of [
        { FLEET_V2_GATE_SLOTS: '0', FLEET_V2_GATE_LOCK_DIR: lockDir },
        { FLEET_V2_GATE_SLOTS: '08', FLEET_V2_GATE_LOCK_DIR: lockDir },
        { FLEET_V2_GATE_SLOTS: 'many', FLEET_V2_GATE_LOCK_DIR: lockDir },
        { FLEET_V2_GATE_SLOTS: '-3', FLEET_V2_GATE_LOCK_DIR: lockDir },
        { FLEET_V2_GATE_SLOTS: '65', FLEET_V2_GATE_LOCK_DIR: lockDir },
        { FLEET_V2_GATE_SLOTS: '8', FLEET_V2_GATE_LOCK_DIR: 'relative/dir' },
        { FLEET_V2_GATE_SLOTS: '8', FLEET_V2_GATE_LOCK_DIR: `${lockDir}/../x` },
      ]) {
        const c = await pass(env);
        expect(slotLine(c), JSON.stringify(env)).toMatch(/^INV1 unknown/);
        // Only INV1 is unknown: the rest of the pass still runs.
        expect(c.out.join('')).not.toMatch(/refused/);
      }
    });

    it('resolves the settings as bin/gate-slot does: the same names and defaults, an empty value is the default', () => {
      expect(gateSlotSettings({})).toEqual({ gateSlotCount: 8, gateSlotLockDir: '/tmp' });
      expect(gateSlotSettings({ FLEET_V2_GATE_SLOTS: '', FLEET_V2_GATE_LOCK_DIR: '' })).toEqual({
        gateSlotCount: 8,
        gateSlotLockDir: '/tmp',
      });
      expect(gateSlotSettings({ FLEET_V2_GATE_SLOTS: '16', FLEET_V2_GATE_LOCK_DIR: '/run/gates' })).toEqual({
        gateSlotCount: 16,
        gateSlotLockDir: '/run/gates',
      });
      for (const bad of ['0', '08', '-1', '1.5', 'x', ' 4', '4 ', '65']) {
        expect(gateSlotSettings({ FLEET_V2_GATE_SLOTS: bad }), bad).toBeNull();
      }
      for (const bad of ['relative/dir', '/a/../b', '/with space', `/${'a'.repeat(300)}`]) {
        expect(gateSlotSettings({ FLEET_V2_GATE_LOCK_DIR: bad }), bad).toBeNull();
      }
    });
  });


  it('fails with category=held and idleMin=90 when the only run finished 90 minutes ago and one work order is held', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-1', [{ state: 'stopped', at: minutesAgo(90) }]);
    await seedHeld(dir, 'wo-held-1');
    const r = await inv14(dir);
    expect(r.code).toBe(1);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toEqual([
      'check=active-runs-nonzero-while-backlog',
      'category=held',
      'idleMin=90',
      'threshold=60',
      'parked=0',
      'held=1',
      'queued=0',
    ]);
  });

  it('fails with category=parked-awaiting-rescue when the only live run is journaled as parked 90 minutes ago', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-parked-1', [
      { state: 'running', at: minutesAgo(120) },
      { state: 'parked', at: minutesAgo(90) },
    ]);
    const r = await inv14(dir);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toContain('category=parked-awaiting-rescue');
    expect(r.evidence).toContain('parked=1');
    expect(r.evidence).toContain('idleMin=90');
  });

  it('fails with category=queued-not-dispatched when a live work order has no run and the last run finished 90 minutes ago', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-2', [{ state: 'merged', at: minutesAgo(90) }]);
    await new WorkOrderRepositoryAdapter({ stateDir: dir }).saveWorkOrder(workOrder('wo-waiting-1'));
    await new WorkOrderRepositoryAdapter({ stateDir: dir }).saveWorkOrder(workOrder('wo-done-2', 'merged'));
    const r = await inv14(dir);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toContain('category=queued-not-dispatched');
    expect(r.evidence).toContain('queued=1');
  });

  it('counts a run with no conduct entry (ready, not yet dispatched) as queued, not active', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-6', [{ state: 'stopped', at: minutesAgo(90) }]);
    await seedRun(dir, 'wo-ready-6', []);
    const r = await inv14(dir);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toContain('category=queued-not-dispatched');
    expect(r.evidence).toContain('queued=1');
  });

  it('counts a held work order that is also a live work order with no run in both held and queued, and it still fails the stall check', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-8', [{ state: 'stopped', at: minutesAgo(90) }]);
    await seedHeld(dir, 'wo-held-8');
    await new WorkOrderRepositoryAdapter({ stateDir: dir }).saveWorkOrder(workOrder('wo-held-8'));
    const r = await inv14(dir);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toEqual([
      'check=active-runs-nonzero-while-backlog',
      'category=held',
      'idleMin=90',
      'threshold=60',
      'parked=0',
      'held=1',
      'queued=1',
    ]);
  });

  it('does not count a live work order that already has a run as queued', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-owned-7', [{ state: 'stopped', at: minutesAgo(90) }]);
    await new WorkOrderRepositoryAdapter({ stateDir: dir }).saveWorkOrder(workOrder('wo-owned-7'));
    const r = await inv14(dir);
    expect(r.verdict).toBe('ok');
    expect(r.evidence).toEqual(['activeRuns=0', 'backlog=0']);
  });

  it('is ok while a run is active, even with a held work order and an old journal', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-live-1', [{ state: 'running', at: minutesAgo(300) }]);
    await seedHeld(dir, 'wo-held-2');
    const r = await inv14(dir);
    expect(r.verdict).toBe('ok');
    expect(r.evidence).toEqual(['activeRuns=1', 'parked=0', 'held=1', 'queued=0']);
  });

  it('is ok with backlog=0 on an empty state directory', async () => {
    const r = await inv14(newDir());
    expect(r.verdict).toBe('ok');
    expect(r.evidence).toEqual(['activeRuns=0', 'backlog=0']);
  });

  it('is unknown with no-run-journal-timestamp when work is held but no run was ever journaled', async () => {
    const dir = newDir();
    await seedHeld(dir, 'wo-held-3');
    const r = await inv14(dir);
    expect(r.verdict).toBe('unknown');
    expect(r.evidence[0]).toBe('refusal:no-run-journal-timestamp');
  });

  async function seedOrphanJournalEntry(dir: string, at: string, options: { tailAppend?: boolean } = {}): Promise<void> {
    entrySeq += 1;
    const appended = await new LaneRunJournalAdapter({ stateDir: dir, ...options }).append({
      version: 1,
      entryId: `01ARZ3NDEKTSV4RRFFQ69G5F${String(entrySeq).padStart(2, '0')}`,
      kind: 'conduct',
      key: null,
      runId: 'run-01ARZ3NDEKTSV4RRFFQ69GR999',
      recordedAtIso: at,
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: 'stopped',
    } as never);
    expect(appended.outcome).toBe('appended');
  }

  it('fails with category=held and idleMin=90 with zero runs, a held backlog and a journal whose only entry is 90 minutes old', async () => {
    const dir = newDir();
    await seedOrphanJournalEntry(dir, minutesAgo(90));
    await seedHeld(dir, 'wo-held-9');
    const r = await inv14(dir);
    expect(r.verdict).toBe('fail');
    expect(r.evidence).toEqual([
      'check=active-runs-nonzero-while-backlog',
      'category=held',
      'idleMin=90',
      'threshold=60',
      'parked=0',
      'held=1',
      'queued=0',
    ]);
  });

  it('is ok with idleMin=10 with zero runs, a held backlog and a journal whose latest entry is 10 minutes old', async () => {
    const dir = newDir();
    await seedOrphanJournalEntry(dir, minutesAgo(300));
    await seedOrphanJournalEntry(dir, minutesAgo(10));
    await seedHeld(dir, 'wo-held-10');
    const r = await inv14(dir);
    expect(r.verdict).toBe('ok');
    expect(r.evidence).toEqual(['activeRuns=0', 'idleMin=10', 'threshold=60']);
  });

  it('counts an entry that is still in the pending tail of the run journal', async () => {
    const dir = newDir();
    await seedOrphanJournalEntry(dir, minutesAgo(300));
    await seedOrphanJournalEntry(dir, minutesAgo(10), { tailAppend: true });
    expect(existsSync(join(dir, 'run-journal.json.tail'))).toBe(true);
    await seedHeld(dir, 'wo-held-tail');
    expect((await inv14(dir)).evidence).toEqual(['activeRuns=0', 'idleMin=10', 'threshold=60']);
  });

  it('is unknown when run-journal.json is a link to a readable journal', async () => {
    const dir = newDir();
    await seedOrphanJournalEntry(dir, minutesAgo(10));
    await seedHeld(dir, 'wo-held-link');
    renameSync(join(dir, 'run-journal.json'), join(dir, 'elsewhere.json'));
    symlinkSync(join(dir, 'elsewhere.json'), join(dir, 'run-journal.json'));
    expect(await inv14(dir)).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
  });

  it('refuses a run journal over 256 MB before reading it, and accepts one at the bound or absent', async () => {
    const dir = newDir();
    await expect(requirePlainJournal(dir)).resolves.toBeUndefined();
    writeFileSync(join(dir, 'run-journal.json'), '');
    truncateSync(join(dir, 'run-journal.json'), 256 * 1024 * 1024);
    await expect(requirePlainJournal(dir)).resolves.toBeUndefined();
    truncateSync(join(dir, 'run-journal.json'), 256 * 1024 * 1024 + 1);
    await expect(requirePlainJournal(dir)).rejects.toThrow('run journal too large');
  });

  it('is unknown when the pending tail does not extend the snapshot', async () => {
    const dir = newDir();
    await seedOrphanJournalEntry(dir, minutesAgo(300));
    await seedOrphanJournalEntry(dir, minutesAgo(10), { tailAppend: true });
    await seedHeld(dir, 'wo-held-mismatch');
    writeFileSync(join(dir, 'run-journal.json'), '[]');
    expect(await inv14(dir)).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
  });

  it('reads the journal once for INV14, INV15 and INV16', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-one-read', [{ state: 'stopped', at: minutesAgo(10) }]);
    await seedHeld(dir, 'wo-held-one-read');
    const listAll = vi.spyOn(LaneRunJournalAdapter.prototype, 'listAll');
    try {
      const { all } = await inv14(dir);
      expect(all.filter((row) => ['INV14', 'INV15', 'INV16'].includes(row.id)).map((row) => row.verdict)).toEqual(['ok', 'ok', 'ok']);
      expect(listAll).toHaveBeenCalledTimes(1);
    } finally {
      listAll.mockRestore();
    }
  });

  it.each([1, 100_000, 100_001])('finds the newest time anywhere in a run journal of %i entries', async (count) => {
    const read = (entries: readonly unknown[]) =>
      readActiveRunsBacklog({
        loadRuns: async () => ({ listing: { runIds: [], runInfo: [], orderIdsWithRun: new Set() }, journals: new Map() }),
        readJournalEntries: async () => entries,
        workOrderRepo: { listWorkOrdersByProject: async () => [] },
        heldOrderRepo: { listHeldWorkOrders: async () => ({ outcome: 'ok', records: [] }) },
      });
    for (const newestAt of new Set([0, count - 1])) {
      const entries: unknown[] = new Array(count).fill({ recordedAtIso: minutesAgo(300) });
      entries[newestAt] = { recordedAtIso: minutesAgo(10) };
      expect(await read(entries)).toMatchObject({ lastActiveRunAtIso: minutesAgo(10) });
    }
    // A malformed entry among them still makes the reading unavailable.
    const malformed: unknown[] = new Array(count).fill({ recordedAtIso: minutesAgo(300) });
    malformed[0] = { recordedAtIso: 'yesterday' };
    expect(await read(malformed)).toBeNull();
  }, 30_000);

  it('is unknown with refusal:probe-unavailable when run-journal.json cannot be read as a file, with zero runs and a held backlog', async () => {
    const dir = newDir();
    await seedHeld(dir, 'wo-held-11');
    mkdirSync(join(dir, 'run-journal.json'));
    const r = await inv14(dir);
    expect(r.verdict).toBe('unknown');
    expect(r.evidence).toEqual(['refusal:probe-unavailable']);
  });

  it('is unknown with refusal:probe-unavailable when held-work-orders.json is unreadable, and leaves it untouched', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-3', [{ state: 'stopped', at: minutesAgo(90) }]);
    writeFileSync(join(dir, 'held-work-orders.json'), '{ not json');
    const r = await inv14(dir);
    expect(r.verdict).toBe('unknown');
    expect(r.evidence).toEqual(['refusal:probe-unavailable']);
    expect(readFileSync(join(dir, 'held-work-orders.json'), 'utf8')).toBe('{ not json');
  });

  it('is unknown with refusal:probe-unavailable when run-journal.json is corrupt but no run exists, and leaves it untouched', async () => {
    const dir = newDir();
    await seedHeld(dir, 'wo-held-6');
    writeFileSync(join(dir, 'run-journal.json'), '{ not json');
    const r = await inv14(dir);
    expect(r.verdict).toBe('unknown');
    expect(r.evidence).toEqual(['refusal:probe-unavailable']);
    expect(readFileSync(join(dir, 'run-journal.json'), 'utf8')).toBe('{ not json');
  });

  it('is unknown with refusal:probe-unavailable when no state directory is configured', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { now: () => NOW, env: { ...PROBE_ENV } });
    const rows = (JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] }).results;
    expect(code).toBe(1);
    expect(rows.find((x) => x.id === 'INV14')).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    expect(rows.find((x) => x.id === 'INV15')).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    expect(rows.find((x) => x.id === 'INV16')).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
  });

  async function invRow(dir: string, id: string, env: Record<string, string> = {}): Promise<{ code: number; verdict: string; evidence: string[] }> {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { stateDir: dir, now: () => NOW, env: { ...PROBE_ENV, ...env } });
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    const row = parsed.results.find((r) => r.id === id);
    expect(row).toBeDefined();
    return { code, verdict: row!.verdict, evidence: row!.evidence };
  }

  async function invRows(dir: string): Promise<Map<string, { verdict: string; evidence: string[] }>> {
    const c = capture();
    await sentinelCommand(['invariants', '--json'], c.io, { stateDir: dir, now: () => NOW, env: { ...PROBE_ENV } });
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    return new Map(parsed.results.map((r) => [r.id, r]));
  }

  it('INV9 fails when the fence-mark file of the run journal is three quarters full, and is unknown when it is not a plain file', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-marks-1', [{ state: 'running', at: minutesAgo(5) }]);
    expect(await invRow(dir, 'INV9')).toMatchObject({ verdict: 'ok', evidence: ['corrupt=0', 'fenceMarksPercent=0'] });
    const marks = join(dir, 'run-journal.json.fence.json');
    writeFileSync(marks, ' '.repeat(49_152));
    expect(await invRow(dir, 'INV9')).toMatchObject({
      code: 1,
      verdict: 'fail',
      evidence: ['corrupt=0', 'check=fence-marks-near-limit', 'fenceMarksPercent=75'],
    });
    rmSync(marks);
    mkdirSync(marks);
    expect(await invRow(dir, 'INV9')).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
  });

  it('INV15 fails for a Tier 2 run awaiting pre-merge longer than 30 minutes', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-premerge-1', [{ state: 'awaiting-premerge', at: minutesAgo(45) }], { tier: 2 });
    const r = await invRow(dir, 'INV15');
    expect(r.code).toBe(1);
    expect(r).toMatchObject({
      verdict: 'fail',
      evidence: ['check=premerge-pending-stall', 'stalled=1', 'thresholdMin=30', 'oldestMin=45'],
    });
  });

  it('INV15 fails for a Tier 2 run in merging with no premerge-success result after that entry', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-premerge-2', [{ state: 'merging', at: minutesAgo(45) }], { tier: 2 });
    expect(await invRow(dir, 'INV15')).toMatchObject({
      verdict: 'fail',
      evidence: ['check=premerge-pending-stall', 'stalled=1', 'thresholdMin=30', 'oldestMin=45'],
    });
  });

  it('INV15 is ok when a premerge-success result is journalled after the merging entry', async () => {
    const dir = newDir();
    const runId = await seedRun(dir, 'wo-premerge-3', [{ state: 'merging', at: minutesAgo(45) }], { tier: 2 });
    await seedPremergeSuccess(dir, runId, minutesAgo(40));
    expect(await invRow(dir, 'INV15')).toMatchObject({ verdict: 'ok', evidence: ['premergePending=0', 'thresholdMin=30'] });
  });

  it('INV15 ignores a Tier 1 run in awaiting-premerge and a Tier 2 run that is only running', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-premerge-4', [{ state: 'awaiting-premerge', at: minutesAgo(45) }], { tier: 1 });
    await seedRun(dir, 'wo-premerge-5', [{ state: 'running', at: minutesAgo(45) }], { tier: 2 });
    expect(await invRow(dir, 'INV15')).toMatchObject({ verdict: 'ok', evidence: ['premergePending=0', 'thresholdMin=30'] });
  });

  it('INV15 is ok for a run that posted success, parked for an owner merge and resumed into merging', async () => {
    const dir = newDir();
    const runId = await seedRun(dir, 'wo-premerge-6', [{ state: 'awaiting-premerge', at: minutesAgo(80) }], { tier: 2 });
    await appendConduct(dir, runId, 'merging', minutesAgo(70));
    await seedPremergeSuccess(dir, runId, minutesAgo(65));
    await appendConduct(dir, runId, 'parked', minutesAgo(60));
    await appendConduct(dir, runId, 'merging', minutesAgo(50));
    expect(await invRow(dir, 'INV15')).toMatchObject({ verdict: 'ok', evidence: ['premergePending=0', 'thresholdMin=30'] });
  });

  it('INV15 fails when the only premerge-success predates a later run-state entry (a stale head)', async () => {
    const dir = newDir();
    const runId = await seedRun(dir, 'wo-premerge-7', [{ state: 'merging', at: minutesAgo(90) }], { tier: 2 });
    await seedPremergeSuccess(dir, runId, minutesAgo(85));
    await appendConduct(dir, runId, 'running', minutesAgo(80));
    await appendConduct(dir, runId, 'merging', minutesAgo(45));
    expect(await invRow(dir, 'INV15')).toMatchObject({ verdict: 'fail', evidence: expect.arrayContaining(['stalled=1', 'oldestMin=45']) });
  });

  it('INV15 is ok and INV16 counts a Tier 2 run parked from merging', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-premerge-8', [{ state: 'merging', at: minutesAgo(50) }, { state: 'parked', at: minutesAgo(45) }], { tier: 2 });
    const rows = await invRows(dir);
    expect(rows.get('INV15')).toMatchObject({ verdict: 'ok', evidence: ['premergePending=0', 'thresholdMin=30'] });
    expect(rows.get('INV16')).toMatchObject({ verdict: 'ok', evidence: ['parked=1', 'maxCount=3', 'thresholdMin=30'] });
  });

  describe('readPendingRuns over lax injected stores', () => {
    const runRow = (n: number, tier = 2) => ({ runId: `run-${n}`, workOrderId: `wo-${n}`, tier, parked: null });
    const stores = (runs: unknown[], journals: Record<string, unknown[]>) => ({
      runRepo: { list: async () => runs } as never,
      runJournal: {
        listForRun: async (id: string) => journals[id] ?? [],
        listForRuns: async (ids: readonly string[]) => new Map(ids.map((id) => [id, journals[id] ?? []])),
      } as never,
    });
    const conduct = (state: string, recordedAtIso: unknown) => ({ kind: 'conduct', state, recordedAtIso });

    it('reports unknown (null), never skips, a run whose journal entry is malformed or has a non-ISO time', async () => {
      const bad: Record<string, unknown[]> = {
        'non-iso': [conduct('merging', 'yesterday')],
        'no-kind': [{ state: 'merging', recordedAtIso: minutesAgo(45) }],
        'null-entry': [null],
      };
      for (const [name, entries] of Object.entries(bad)) {
        expect(await readPendingRuns(stores([runRow(1)], { 'run-1': entries })), name).toBeNull();
        expect(await readPendingRuns(stores([runRow(1), runRow(2)], { 'run-1': [conduct('stopped', minutesAgo(5))], 'run-2': entries })), name).toBeNull();
      }
      // A terminal run with a malformed entry is unknown too, not skipped.
      expect(await readPendingRuns(stores([runRow(1)], { 'run-1': [conduct('stopped', minutesAgo(5)), { kind: 'conduct' }] }))).toBeNull();
    });

    it('reports unknown (null) for a run with a non-integer tier', async () => {
      expect(await readPendingRuns(stores([runRow(1, 2.5)], { 'run-1': [conduct('merging', minutesAgo(45))] }))).toBeNull();
    });

    it('caps each list at 256 rows, oldest first', async () => {
      const runs = Array.from({ length: 300 }, (_, i) => runRow(i));
      const journals: Record<string, unknown[]> = {};
      runs.forEach((run, i) => {
        // Descending age by index order reversed so the input is not already sorted.
        journals[run.runId] = [conduct('merging', minutesAgo(40 + ((i * 7) % 300)))];
      });
      const parkedRuns = runs.map((run, i) => ({ ...run, runId: `p-${i}`, parked: { reason: 'owner-merge' } }));
      parkedRuns.forEach((run, i) => {
        journals[run.runId] = [conduct('parked', minutesAgo(40 + ((i * 11) % 300)))];
      });
      const pending = await readPendingRuns(stores([...runs, ...parkedRuns], journals));
      expect(pending).not.toBeNull();
      for (const rows of [pending!.premergePending.map((r) => r.sinceIso), pending!.parked.map((r) => r.parkedSinceIso)]) {
        expect(rows).toHaveLength(256);
        const times = rows.map((iso) => Date.parse(iso));
        expect([...times].sort((a, b) => a - b)).toEqual(times);
        expect(times[0]).toBe(Date.parse(minutesAgo(339)));
      }
    });
  });

  it('INV16 is ok with three runs parked 40 minutes ago', async () => {
    const dir = newDir();
    for (const wo of ['wo-parked-a', 'wo-parked-b', 'wo-parked-c']) {
      await seedRun(dir, wo, [{ state: 'parked', at: minutesAgo(40) }]);
    }
    expect(await invRow(dir, 'INV16')).toMatchObject({ verdict: 'ok', evidence: ['parked=3', 'maxCount=3', 'thresholdMin=30'] });
  });

  it('INV16 fails with four runs parked longer than the threshold, naming the oldest', async () => {
    const dir = newDir();
    for (const [wo, age] of [['wo-parked-d', 40], ['wo-parked-e', 40], ['wo-parked-f', 40], ['wo-parked-g', 50]] as const) {
      await seedRun(dir, wo, [{ state: 'parked', at: minutesAgo(age) }]);
    }
    expect(await invRow(dir, 'INV16')).toMatchObject({
      verdict: 'fail',
      evidence: ['check=parked-runs-threshold', 'parked=4', 'maxCount=3', 'thresholdMin=30', 'oldestMin=50'],
    });
  });

  it('is unknown with refusal:probe-unavailable when a parked run has no journaled conduct timestamp', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-parked-h', [], { parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null } });
    for (const id of ['INV15', 'INV16']) {
      expect(await invRow(dir, id), id).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    }
  });

  it('is unknown with refusal:probe-unavailable when run-journal.json or lane-runs.json is corrupt', async () => {
    const journalDir = newDir();
    await seedRun(journalDir, 'wo-corrupt-1', [{ state: 'parked', at: minutesAgo(40) }]);
    writeFileSync(join(journalDir, 'run-journal.json'), '{ not json');
    const runsDir = newDir();
    await seedRun(runsDir, 'wo-corrupt-2', [{ state: 'parked', at: minutesAgo(40) }]);
    writeFileSync(join(runsDir, 'lane-runs.json'), '{ not json');
    for (const dir of [journalDir, runsDir]) {
      const rows = await invRows(dir);
      for (const id of ['INV15', 'INV16']) {
        expect(rows.get(id), `${id} ${dir}`).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
      }
    }
  });

  it('reads FLEET_SENTINEL_STALL_MINUTES: 120 keeps a 90-minute idle ok, 30 fails it, and the threshold is echoed', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-4', [{ state: 'stopped', at: minutesAgo(90) }]);
    await seedHeld(dir, 'wo-held-4');
    const relaxed = await inv14(dir, { FLEET_SENTINEL_STALL_MINUTES: '120' });
    expect(relaxed.verdict).toBe('ok');
    expect(relaxed.evidence).toEqual(['activeRuns=0', 'idleMin=90', 'threshold=120']);
    const strict = await inv14(dir, { FLEET_SENTINEL_STALL_MINUTES: '30' });
    expect(strict.verdict).toBe('fail');
    expect(strict.evidence).toContain('threshold=30');
  });

  it('refuses every check as unknown with refusal:invalid-thresholds and exits 1 for a set-but-invalid FLEET_SENTINEL_STALL_MINUTES', async () => {
    const dir = newDir();
    for (const bad of ['', '0', '-5', '-1', 'abc', '1.5', '10081', '60min', ' 60']) {
      const r = await inv14(dir, { FLEET_SENTINEL_STALL_MINUTES: bad });
      expect(r.code, bad).toBe(1);
      expect(r.all, bad).toHaveLength(IDS.length);
      expect(r.all.every((x) => x.verdict === 'unknown' && x.evidence[0] === 'refusal:invalid-thresholds'), bad).toBe(true);
    }
  });

  it('sentinelThresholds omits the stall minutes only when unset, passes a valid integer, and passes 0 for an empty or invalid one', () => {
    const base = { loadInstallation: () => ({ status: 'invalid' }) as never };
    expect(sentinelThresholds({ ...base, env: {} })).not.toHaveProperty('activeRunsStallMinutes');
    expect(sentinelThresholds({ ...base, env: { FLEET_SENTINEL_STALL_MINUTES: '1' } }).activeRunsStallMinutes).toBe(1);
    expect(sentinelThresholds({ ...base, env: { FLEET_SENTINEL_STALL_MINUTES: '120' } }).activeRunsStallMinutes).toBe(120);
    expect(sentinelThresholds({ ...base, env: { FLEET_SENTINEL_STALL_MINUTES: '10080' } }).activeRunsStallMinutes).toBe(10_080);
    for (const bad of ['', '0', '-5', 'abc', '10081', '1e2', '0x10']) {
      expect(sentinelThresholds({ ...base, env: { FLEET_SENTINEL_STALL_MINUTES: bad } }).activeRunsStallMinutes, bad).toBe(0);
    }
  });

  it('never writes the stores it reads: the run, journal, work order and held files are byte-identical after a pass', async () => {
    const dir = newDir();
    await seedRun(dir, 'wo-done-5', [{ state: 'stopped', at: minutesAgo(90) }]);
    await seedHeld(dir, 'wo-held-5');
    const watched = ['lane-runs.json', 'run-journal.json', 'held-work-orders.json'];
    const before = watched.map((f) => readFileSync(join(dir, f), 'utf8'));
    await inv14(dir);
    expect(watched.map((f) => readFileSync(join(dir, f), 'utf8'))).toEqual(before);
    expect(readdirSync(dir).filter((f) => /lease|\.lock$/i.test(f))).toEqual([]);
  });
});

describe('fleet-v2 sentinel invariants --doctor gate-host census', () => {
  const processLines = Array.from({ length: 767 }, (_, i) => `${100 + i} ssh -N -L 12345:127.0.0.1:54321 secret-host.internal`);
  const CENSUS_STDOUT = `${processLines.join('\n')}\n\n---LOADAVG---\n0.52 0.58 0.59 1/1234 5678\n`;
  const OK_CENSUS = { exitCode: 0, signal: null, stdout: CENSUS_STDOUT, stderr: '' };
  const doctorStub = (seen: DiagnoseInvariantFailureRequest[]) => async (request: DiagnoseInvariantFailureRequest) => {
    seen.push(request);
    return { outcome: 'completed', exitCode: 0, diagnosed: 1, debounced: 0, escalated: 0, unknownCount: 0, attentionFailures: 0, findingsFailures: 0, notifyFailures: 0, findingsLogUnavailable: false } as DiagnoseInvariantFailureResult;
  };
  const probe = (reply: () => Promise<unknown>) => {
    const calls: { argv: readonly string[]; options: unknown }[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        calls.push({ argv, options });
        return reply() as ReturnType<CommandExecutorPort['run']>;
      },
    };
    return { executor, calls };
  };

  it('collects the gate-host census into excerptsByInvariant for a failing INV1 or INV11', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const { executor, calls } = probe(async () => OK_CENSUS);
    const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: okRun({ INV1: 'fail', INV11: 'fail' }),
      doctor: doctorStub(seen),
      env: { FLEET_SENTINEL_GATE_HOST: 'local' },
      gateHostExecutor: executor,
    });
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual(['sh', '-c', "ps -eo etimes=,args= && printf '\\n---LOADAVG---\\n' && cat /proc/loadavg"]);
    expect(calls[0].options).toEqual({ timeoutMs: 10_000, maxBufferBytes: 512 * 1024 });
    const line = 'census sshTunnels=767 vitest=0 node=0 gateSlot=0 OldestMin=14 load1=0.52 load5=0.58 load15=0.59';
    expect(seen[0].excerptsByInvariant?.INV1).toEqual(['cofail=INV11', line]);
    expect(seen[0].excerptsByInvariant?.INV11).toEqual(['cofail=INV1', line]);
    expect(JSON.stringify(seen[0])).not.toMatch(/secret-host|12345|54321|127\.0\.0\.1/);
  });

  it('sets census=unknown in excerptsByInvariant when FLEET_SENTINEL_GATE_HOST is unset', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const { calls } = probe(async () => OK_CENSUS);
    const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: okRun({ INV1: 'fail' }),
      doctor: doctorStub(seen),
      env: {},
    });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(seen[0].excerptsByInvariant).toEqual({ INV1: ['census=unknown'] });
  });

  it('sets census=unknown on failed or timed-out gate-host census command', async () => {
    const failures: (() => Promise<unknown>)[] = [
      async () => ({ exitCode: 1, signal: null, stdout: CENSUS_STDOUT, stderr: '' }),
      async () => ({ exitCode: null, signal: 'SIGKILL', stdout: CENSUS_STDOUT, stderr: '' }),
      async () => ({ exitCode: 0, signal: 'SIGTERM', stdout: CENSUS_STDOUT, stderr: '' }),
      async () => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' }),
      async () => ({ exitCode: 0, signal: null, stdout: '1 ssh -N -L x\n0.1 0.2 0.3\n', stderr: '' }),
      async () => {
        throw new Error('ssh host unreachable');
      },
    ];
    for (const reply of failures) {
      const seen: DiagnoseInvariantFailureRequest[] = [];
      const { executor } = probe(reply);
      const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
        now: () => NOW,
        run: okRun({ INV11: 'fail' }),
        doctor: doctorStub(seen),
        env: {},
        gateHostExecutor: executor,
      });
      expect(code).toBe(1);
      expect(seen[0].excerptsByInvariant).toEqual({ INV11: ['census=unknown'] });
    }
  });

  it('does not run gate-host census when neither INV1 nor INV11 fails', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const { executor, calls } = probe(async () => OK_CENSUS);
    const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: okRun({ INV3: 'fail' }),
      doctor: doctorStub(seen),
      env: { FLEET_SENTINEL_GATE_HOST: 'local' },
      gateHostExecutor: executor,
    });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(seen[0].excerptsByInvariant ?? {})).not.toMatch(/census/);
  });

  it('sends failing INV15 and INV16 results to the doctor request with their verdicts', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: okRun({ INV15: 'fail', INV16: 'fail' }),
      doctor: doctorStub(seen),
      env: {},
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(1);
    // The doctor request carries the failed and unknown checks (failures first), not the passes.
    expect(seen[0].results.map((r) => r.id)).toEqual(['INV15', 'INV16']);
    expect(seen[0].results.find((r) => r.id === 'INV15')).toMatchObject({ verdict: 'fail', evidence: ['code=INV15'] });
    expect(seen[0].results.find((r) => r.id === 'INV16')).toMatchObject({ verdict: 'fail', evidence: ['code=INV16'] });
  });

  it('a pass with every check failing sends each result but INV23, which has its own items, to the doctor request', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const every = Object.fromEntries(IDS.map((id) => [id, 'fail'])) as Record<string, 'fail'>;
    const code = await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: okRun(every),
      doctor: doctorStub(seen),
      env: {},
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].results.map((r) => r.id)).toEqual(IDS.filter((id) => id !== 'INV23'));
    expect(seen[0].results.find((r) => r.id === 'INV19')).toMatchObject({ verdict: 'fail' });
  });
});

describe('sentinel INV19 run telemetry export', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const SALT = '0123456789abcdef'.repeat(4);
  const LAST_EXPORT = '2026-01-01T00:00:00.000Z';

  /** A state directory whose store holds one exported span and `pending` pending ones. */
  async function stateWith(pending: number): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-inv19-'));
    dirs.push(dir);
    const span = (index: number, disposition: SpanDisposition) => ({
      traceId: 'a'.repeat(32),
      spanId: String(index).padStart(16, '0'),
      disposition,
    });
    const written = await new TelemetryDispositionAdapter({ stateDir: dir }).write({
      saltFingerprint: '0123abcd',
      updates: [
        span(1, { state: 'exported', route: 'collector' }),
        ...Array.from({ length: pending }, (_, index) => span(index + 2, { state: 'pending' })),
      ],
      exportedAt: true,
      nowIso: LAST_EXPORT,
    });
    expect(written.outcome).toBe('written');
    return dir;
  }

  async function inv19(stateDir: string, now: string, installation: unknown) {
    const c = capture();
    await sentinelCommand(['invariants', '--json'], c.io, {
      now: () => now,
      env: { ...PROBE_ENV },
      stateDir,
      loadInstallation: () => installation,
    } as never);
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    return parsed.results.find((r) => r.id === 'INV19')!;
  }
  const installationWith = (telemetry?: unknown) => ({
    status: 'loaded',
    installation: { policy: telemetry === undefined ? {} : { telemetry } },
    model: { policy: {} },
  });
  const ON = installationWith({ enabled: true, salt: SALT });

  it('tells failing, sending, nothing to send and not configured apart', async () => {
    const dir = await stateWith(3);
    expect(await inv19(dir, '2026-01-01T01:00:00.000Z', ON)).toMatchObject({
      verdict: 'fail',
      evidence: ['state=failing', 'pending=3', 'lastExportMin=60', 'thresholdMin=60'],
    });
    expect(await inv19(dir, '2026-01-01T00:59:00.000Z', ON)).toMatchObject({
      verdict: 'ok',
      evidence: ['state=sending', 'pending=3', 'lastExportMin=59', 'thresholdMin=60'],
    });
    expect(await inv19(await stateWith(0), '2026-01-02T00:00:00.000Z', ON)).toMatchObject({
      verdict: 'ok',
      evidence: ['state=nothing-to-send'],
    });
    for (const off of [installationWith(), installationWith({ enabled: false })]) {
      expect(await inv19(dir, '2026-01-02T00:00:00.000Z', off)).toMatchObject({
        verdict: 'ok',
        evidence: ['state=not-configured'],
      });
    }
  });

  it('is unknown on an unreadable store, which it leaves as it is, and on an invalid installation', async () => {
    const dir = await stateWith(1);
    writeFileSync(join(dir, 'telemetry-dispositions.json'), '{broken');
    expect(await inv19(dir, '2026-01-01T00:01:00.000Z', ON)).toMatchObject({ verdict: 'unknown' });
    expect(readFileSync(join(dir, 'telemetry-dispositions.json'), 'utf8')).toBe('{broken');
    expect(readdirSync(dir).filter((name) => name.includes('quarantine'))).toEqual([]);
    expect(await inv19(await stateWith(1), '2026-01-01T00:01:00.000Z', { status: 'invalid', errors: [] })).toMatchObject({
      verdict: 'unknown',
    });
  });
});

describe('sentinel INV17 default-branch required CI', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const HEAD = '0123456789abcdef0123456789abcdef01234567';
  const POLICY = { merge: { repos: { 'acme/fleet': { projectId: 'proj-1', requiredContexts: ['gate', 'premerge'] } } } };
  const GITHUB = {
    status: 'loaded',
    installation: { forge: { mode: 'github', owner: 'acme', repo: 'fleet' }, policy: POLICY },
    model: { policy: { ...POLICY, conductor: { reaper: { enabled: true } } } },
  };
  const forgeReturning = (answer: unknown, seen: unknown[] = []) =>
    ({
      readBaseBranchCiState: async (request: unknown) => {
        seen.push(request);
        return answer;
      },
    }) as never;

  async function inv17(options: Record<string, unknown>): Promise<{ code: number; row: { verdict: string; evidence: string[] } | undefined; text: string }> {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--json'], c.io, { now: () => NOW, env: { ...PROBE_ENV }, ...options } as never);
    const text = c.out.join('') + c.err.join('');
    const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string; evidence: string[] }[] };
    const row = parsed.results.find((r) => r.id === 'INV17');
    expect(row).toBeDefined();
    return { code, row, text };
  }

  it('cli-sentinel-inv17-ok-and-fail-on-green-and-red: reads the default branch under the installation required checks', async () => {
    const seen: unknown[] = [];
    const green = await inv17({
      loadInstallation: () => GITHUB,
      forgeRead: forgeReturning({ outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'green' }, seen),
    });
    expect(green.row).toEqual({ id: 'INV17', verdict: 'ok', evidence: ['branch=main', 'head=0123456789ab', 'state=green'], observedAt: NOW });
    expect(seen[0]).toEqual({ baseBranch: 'main', requiredChecks: ['gate', 'premerge'], repository: { owner: 'acme', repo: 'fleet' }, timeoutMs: expect.any(Number) });
    const red = await inv17({
      loadInstallation: () => GITHUB,
      forgeRead: forgeReturning({ outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'red' }),
    });
    expect(red.code).toBe(1);
    expect(red.row).toMatchObject({
      verdict: 'fail',
      evidence: ['check=default-branch-required-ci', 'branch=main', 'head=0123456789ab', 'state=red'],
    });
  });

  it('cli-sentinel-inv17-unknown-unconfigured: an absent or invalid installation, a non-GitHub forge or no required checks is unknown and never reads the forge', async () => {
    const seen: unknown[] = [];
    const configs: unknown[] = [
      { status: 'absent', installation: GITHUB.installation },
      { status: 'invalid' },
      { status: 'loaded', installation: { forge: { mode: 'none' } } },
      { status: 'loaded', installation: { forge: { mode: 'github', owner: 'acme', repo: 'fleet' }, policy: {} } },
    ];
    for (const config of configs) {
      const r = await inv17({
        loadInstallation: () => config,
        forgeRead: forgeReturning({ outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'green' }, seen),
      });
      expect(r.code, JSON.stringify(config)).toBe(1);
      expect(r.row, JSON.stringify(config)).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    }
    expect(seen).toEqual([]);
  });

  it('cli-sentinel-inv17-unwritten-required-checks: a policy repo entry with a projectId but no written requiredContexts is unknown and never reads the forge', async () => {
    const seen: unknown[] = [];
    const r = await inv17({
      loadInstallation: () => ({ status: 'loaded', installation: { forge: { mode: 'github', owner: 'acme', repo: 'fleet' }, policy: { merge: { repos: { 'acme/fleet': { projectId: 'proj-1' } } } } } }),
      forgeRead: forgeReturning({ outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'green' }, seen),
    });
    expect(r.row).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    expect(seen).toEqual([]);
  });

  it('cli-sentinel-inv17-v1-forge: a v1 {owner, repo} forge is read as github, an unsupported mode is unknown and never reads the forge', async () => {
    const answer = { outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'green' };
    const seen: unknown[] = [];
    const v1 = await inv17({
      loadInstallation: () => ({ status: 'loaded', installation: { forge: { owner: 'acme', repo: 'fleet' }, policy: POLICY } }),
      forgeRead: forgeReturning(answer, seen),
    });
    expect(v1.row).toMatchObject({ verdict: 'ok' });
    expect(seen).toHaveLength(1);
    const refusedSeen: unknown[] = [];
    const bad = await inv17({
      loadInstallation: () => ({ status: 'loaded', installation: { forge: { mode: 'gitlab', owner: 'acme', repo: 'fleet' }, policy: POLICY } }),
      forgeRead: forgeReturning(answer, refusedSeen),
    });
    expect(bad.row).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    expect(refusedSeen).toEqual([]);
  });

  it('cli-sentinel-inv17-unknown-forge-unavailable: a refused, not-found or mismatched forge answer is unknown with probe-unavailable and the pass exits 1', async () => {
    const answers: unknown[] = [
      { outcome: 'unavailable', reason: 'ci-timed-out' },
      { outcome: 'unavailable', reason: 'ci-failed' },
      { outcome: 'not-found' },
      { outcome: 'found', baseBranch: 'release/x', headSha: HEAD, state: 'red' },
      { outcome: 'found', baseBranch: 'main', headSha: 'not-a-sha', state: 'red' },
    ];
    for (const answer of answers) {
      const r = await inv17({ loadInstallation: () => GITHUB, forgeRead: forgeReturning(answer) });
      expect(r.code, JSON.stringify(answer)).toBe(1);
      expect(r.row, JSON.stringify(answer)).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    }
  });

  it('cli-sentinel-inv17-unknown-timeout-or-missing-method: a missing forge method or a rejected read is unknown, and the deadline path is pinned in the adapter test', async () => {
    const missing = await inv17({ loadInstallation: () => GITHUB, forgeRead: {} });
    expect(missing.row).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    const rejected = await inv17({
      loadInstallation: () => GITHUB,
      forgeRead: { readBaseBranchCiState: () => Promise.reject(new Error('boom-SECRET')) },
    });
    expect(rejected.row).toMatchObject({ verdict: 'unknown', evidence: ['refusal:probe-unavailable'] });
    expect(rejected.text).not.toContain('SECRET');
  });

  it('cli-sentinel-inv17-fail-and-doctor-debounce: a red required check fails INV17, and --doctor opens after 3 failures, raises one attention item and one notice, then gates the repeat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-inv17-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'sentinel'), { recursive: true });
    const attention: unknown[] = [];
    const notices: unknown[] = [];
    const useCase = new DiagnoseInvariantFailureUseCase({
      now: () => NOW,
      isProxy: types.isProxy,
      diagnosis: {
        diagnose: async () => ({
          outcome: 'answered' as const,
          answer: { category: 'default-branch-ci', confidence: 0.7, action: 'none', nextCheck: 'none', summary: 'Required check red on the default branch.' },
        }),
      },
      attention: {
        recordAttention: async (body) => {
          attention.push(body);
          return { outcome: 'raised' as const };
        },
      },
      findingsLog: new FindingsLogJsonlAdapter({ stateDir: dir, retainMinutes: 30 }),
      advisoryStore: new AdvisoryStoreAdapter({ stateDir: dir }),
      notifier: {
        notify: async (notification) => {
          notices.push(notification);
          return { outcome: 'sent' as const };
        },
      },
    });
    const pass = async () => {
      const c = capture();
      const code = await sentinelCommand(['invariants', '--json', '--doctor'], c.io, {
        stateDir: dir,
        now: () => NOW,
        env: { ...PROBE_ENV },
        loadInstallation: () => GITHUB as never,
        forgeRead: forgeReturning({ outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'red' }),
        doctor: (request) => useCase.diagnoseInvariantFailures(request),
      });
      return { code, parsed: JSON.parse(c.out.join('')) as { results: { id: string; verdict: string }[]; doctor: { status: string; counts?: Record<string, unknown> } } };
    };
    const first = await pass();
    const second = await pass();
    expect(first.code).toBe(1);
    expect(first.parsed.results.find((r) => r.id === 'INV17')).toMatchObject({ verdict: 'fail' });
    expect(first.parsed.results.filter((r) => r.verdict === 'fail').map((r) => r.id)).toEqual(['INV17']);
    expect(first.parsed.doctor).toMatchObject({ status: 'ran', counts: { diagnosed: 0, debounced: 1 } });
    expect(second.parsed.doctor).toMatchObject({ status: 'ran', counts: { diagnosed: 0, debounced: 1 } });
    expect(attention).toHaveLength(0);
    expect(notices).toHaveLength(0);

    const third = await pass();
    expect(third.code).toBe(1);
    expect(third.parsed.doctor).toMatchObject({ status: 'ran', counts: { diagnosed: 1, debounced: 0 } });
    expect(attention).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ invariantId: 'INV17' });
    const again = await pass();
    expect(again.code).toBe(1);
    expect(again.parsed.doctor).toMatchObject({ status: 'ran', counts: { diagnosed: 0, debounced: 1 } });
    expect(attention).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });
});

describe('sentinel INV23 scheduled jobs', () => {
  let dir: string;
  const JOB = { host: 'host-a', unit: 'fleet-none.timer', expected: 'on' };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sentinel-inv23-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const memory = (findings: Record<string, unknown>) => {
    mkdirSync(join(dir, 'sentinel'), { recursive: true });
    writeFileSync(join(dir, 'sentinel/scheduled-jobs.json'), JSON.stringify({ version: 1, jobs: {}, findings }));
  };
  const items = () => readdirSync(dir).filter((name) => name.includes('attention')).map((name) => readFileSync(join(dir, name), 'utf8')).join('');

  it('without the list, or with an invalid one, the check is unknown', async () => {
    const list = join(dir, 'list.json');
    writeFileSync(list, JSON.stringify({ version: 1, hosts: [{ name: 'host-a', reach: 'local' }], jobs: [{ ...JOB, typo: true }] }));
    for (const env of [{ ...PROBE_ENV }, { ...PROBE_ENV, FLEET_SENTINEL_JOBS_FILE: list }, { ...PROBE_ENV, FLEET_SENTINEL_JOBS_FILE: join(dir, 'none.json') }]) {
      const c = capture();
      await sentinelCommand(['invariants', '--json'], c.io, { now: () => NOW, env, stateDir: dir });
      const parsed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string }[] };
      expect(parsed.results.find((r) => r.id === 'INV23')?.verdict).toBe('unknown');
    }
  });

  it('stays unknown for a host that is only listed, without asking the doctor about it; an unread host goes to the doctor', async () => {
    const pass = async (evidence: readonly string[]) => {
      const seen: DiagnoseInvariantFailureRequest[] = [];
      const c = capture();
      const row: InvariantResult = { id: 'INV23', verdict: 'unknown', evidence, observedAt: NOW };
      const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
        now: () => NOW,
        run: async () => ({ outcome: 'ok', exitCode: 1, results: [...results().filter((r) => r.id !== 'INV23'), row], blind: [{ id: 'INV23', consecutive: 9 }] }),
        doctor: async (request) => {
          seen.push(request);
          return { outcome: 'refused', exitCode: 1, reasonCode: 'doctor-busy' };
        },
        env: {},
        stateDir: dir,
      });
      return { code, text: c.out.join(''), asked: seen.length };
    };
    const listed = await pass(['hostsUnread=0', 'hostsNotChecked=1 host-b']);
    expect(listed).toMatchObject({ code: 1, asked: 0 });
    expect(listed.text).toContain('INV23 unknown hostsUnread=0 hostsNotChecked=1 host-b');
    expect((await pass(['hostsUnread=1', 'hostsNotChecked=1 host-b'])).asked).toBe(1);
    expect((await pass(['refusal:probe-unavailable'])).asked).toBe(1);
  });

  it('records one attention item for each finding, once, and only with --doctor', async () => {
    const long = '2026-12-02T11:00:00.000Z';
    memory({
      'failing host-a/worker@1.timer': { sinceIso: long, raised: false },
      'not-listed host-a/fleet-x.service': { sinceIso: long, raised: false },
      'listed-on-but-off host-a/new.timer': { sinceIso: NOW, raised: false },
    });
    const pass = async (...flags: string[]) => {
      const c = capture();
      await sentinelCommand(['invariants', ...flags], c.io, { now: () => NOW, run: okRun({ INV23: 'fail' }), env: {}, stateDir: dir });
      return c.out.join('');
    };
    expect(await pass()).not.toContain('job-items');
    expect(items()).toBe('');
    expect(await pass('--doctor')).toContain('job-items raised=2 failed=0');
    const recorded = items();
    expect(recorded).toContain('failing host-a/worker@1.timer');
    expect(recorded).toContain('not-listed host-a/fleet-x.service');
    expect(recorded).not.toContain('new.timer');
    expect(await pass('--doctor')).toContain('job-items raised=0 failed=0');
    expect(items()).toBe(recorded);
  });
});

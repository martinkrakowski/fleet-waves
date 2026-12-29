import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { InvariantSnapshotAdapter, type InvariantSnapshotAdapterOptions } from '../InvariantSnapshotAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

/** A chmod 0000 directory is still searchable by root, so the unsearchable-directory regression test runs as non-root only. */
const itNonRoot = process.getuid?.() === 0 ? it.skip : it;

const RUN_ID = 'c'.repeat(64);
const NOW_MS = Date.parse('2026-12-02T12:00:00.000Z');

type Script = (argv: readonly string[]) => Partial<CommandRunResult> | Promise<Partial<CommandRunResult>> | null | never;
const ok = (stdout: string): Partial<CommandRunResult> => ({ exitCode: 0, signal: null, stdout, stderr: '' });

class FakeExecutor implements CommandExecutorPort {
  calls: (readonly string[])[] = [];
  options: unknown[] = [];
  constructor(private readonly script: Script) {}
  async run(argv: readonly string[], options?: unknown): Promise<CommandRunResult> {
    this.calls.push(argv);
    this.options.push(options);
    return (await this.script(argv)) as CommandRunResult;
  }
}

const DF = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 104857600 4194304 100663296 4% /pool\n';
const WORKTREES = 'worktree /clone\nHEAD abc\n\nworktree /clone/wt1\nHEAD def\n\nworktree /clone/wt2\nHEAD ghi\n\n';

function driverScript(overrides: { df?: string; worktrees?: string; show?: string; journal?: string } = {}): Script {
  return (argv) => {
    if (argv[0] === 'df') return ok(overrides.df ?? DF);
    if (argv[0] === 'git') return ok(overrides.worktrees ?? WORKTREES);
    if (argv[0] === 'systemctl') return ok(overrides.show ?? 'ActiveState=active\nNRestarts=0\n');
    if (argv[0] === 'journalctl') return ok(overrides.journal ?? '');
    return null;
  };
}

function gateScript(lines: string, held = 0): Script {
  return (argv) => {
    if (argv[3] === 'fleet-gate-slots') return ok(`held=${held}`);
    if (argv[3] === 'fleet-gate-list') return ok(lines);
    return null;
  };
}

function build(over: Partial<InvariantSnapshotAdapterOptions> = {}, driver: Script = driverScript()) {
  const executor = new FakeExecutor(driver);
  const options: InvariantSnapshotAdapterOptions = {
    executor,
    driverUnitName: 'fleet-v2-driver.service',
    worktreeClonePath: '/clone',
    worktreeLimit: 10,
    worktreeFilesystemPath: '/pool',
    nowMs: () => NOW_MS,
    ...over,
  };
  return { adapter: new InvariantSnapshotAdapter(options), executor };
}

async function read(adapter: InvariantSnapshotAdapter, deadlineMs = 30_000): Promise<Record<string, unknown>> {
  const r = await adapter.read(deadlineMs);
  expect(r.ok).toBe(true);
  return (r as unknown as { snapshot: Record<string, unknown> }).snapshot;
}

const UNAVAILABLE = { unavailable: true };
const gating = (n: number, host = 'gate-1') =>
  Array.from({ length: n }, (_, i) => ({
    runId: `run-${i}`,
    gatingSinceIso: '2026-12-02T11:00:00.000Z',
    gateHost: host,
    gateRunId: RUN_ID,
  }));

describe('InvariantSnapshotAdapter probes', () => {
  it('reads worktree capacity, disk free and an empty restart history on a healthy host', async () => {
    const snap = await read(build().adapter);
    expect(snap.worktreeCapacity).toEqual({ available: 10, active: 2 });
    expect(snap.diskFreeGiB).toEqual([{ root: '/pool', freeGiB: 96 }]);
    expect(snap.driverRestarts).toEqual([]);
  });

  it('records zero jobs for thirteen gating runs when the gate host answers an empty listing', async () => {
    const gate = new FakeExecutor(gateScript(''));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(13) },
    });
    const snap = await read(adapter);
    const stalls = snap.gatingStalls as { jobPresent: boolean }[];
    expect(Array.isArray(stalls)).toBe(true);
    expect(stalls).toHaveLength(13);
    expect(stalls.every((s) => s.jobPresent === false)).toBe(true);
  });

  it('marks a gating run whose job is running on the gate host as present', async () => {
    const gate = new FakeExecutor(gateScript(`JOB ref-0 running 1 2 ${RUN_ID}\n`));
    const { adapter } = build({ hostExecutors: { 'gate-1': gate }, readers: { gatingRuns: async () => gating(1) } });
    expect(((await read(adapter)).gatingStalls as { jobPresent: boolean }[])[0]?.jobPresent).toBe(true);
  });

  it('is unavailable, not zero, when the gate host is unreachable or has no executor', async () => {
    const dead = new FakeExecutor(() => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'ssh', errorCode: 'spawn-error' }));
    const a = build({ hostExecutors: { 'gate-1': dead }, readers: { gatingRuns: async () => gating(13) } });
    expect((await read(a.adapter)).gatingStalls).toEqual(UNAVAILABLE);
    const b = build({ readers: { gatingRuns: async () => gating(13) } });
    expect((await read(b.adapter)).gatingStalls).toEqual(UNAVAILABLE);
  });

  it('never falls back to another host executor for a gate host', async () => {
    const other = new FakeExecutor(gateScript(''));
    const { adapter } = build({ hostExecutors: { 'gate-2': other }, readers: { gatingRuns: async () => gating(2, 'gate-1') } });
    expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
    expect(other.calls).toHaveLength(0);
  });

  it('reports no gating stalls as an empty list when there are no gating runs, without any gate command', async () => {
    const gate = new FakeExecutor(gateScript(''));
    const { adapter } = build({ hostExecutors: { 'gate-1': gate }, readers: { gatingRuns: async () => [] } });
    expect((await read(adapter)).gatingStalls).toEqual([]);
    expect(gate.calls).toHaveLength(0);
  });

  it('INV1S: marks a run without a job as waiting for a gate slot when the host has no free slot', async () => {
    const gate = new FakeExecutor(gateScript('', 8));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
      gateSlotCount: 8,
    });
    const rows = (await read(adapter)).gatingStalls as { jobPresent: boolean; waitingForSlot: boolean }[];
    expect(rows[0]?.jobPresent).toBe(false);
    expect(rows[0]?.waitingForSlot).toBe(true);
  });

  it('INV1S: does not mark a run without a job as waiting while a gate slot is free', async () => {
    const gate = new FakeExecutor(gateScript('', 3));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
      gateSlotCount: 8,
    });
    const rows = (await read(adapter)).gatingStalls as { jobPresent: boolean; waitingForSlot: boolean }[];
    expect(rows[0]?.jobPresent).toBe(false);
    expect(rows[0]?.waitingForSlot).toBe(false);
  });

  it('INV1S: an unreadable gate-slot state makes the gating reading unavailable, never an empty list', async () => {
    const gate = new FakeExecutor((argv) => argv[3] === 'fleet-gate-list' ? ok('') : ok('held=weird'));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
    });
    expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
  });

  it('INV1S: the gate-slot probe runs one argv command and no git, no ssh and no network tool', async () => {
    const gate = new FakeExecutor(gateScript(''));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
      gateSlotLockDir: '/tmp/fleet-gate-locks',
    });
    await read(adapter);
    const probes = gate.calls.filter((argv) => argv[3] === 'fleet-gate-slots');
    expect(probes).toHaveLength(1);
    expect(probes[0]).toEqual(['sh', '-c', expect.any(String), 'fleet-gate-slots', '/tmp/fleet-gate-locks', '8']);
    expect(gate.calls.some((argv) => ['git', 'ssh', 'curl', 'wget'].includes(argv[0] ?? ''))).toBe(false);
  });

  it('INV1S: the slot probe receives only the budget left after the gate-job listing', async () => {
    let clock = NOW_MS;
    const gate = new FakeExecutor((argv) => {
      clock += 60;
      return argv[3] === 'fleet-gate-slots' ? ok('held=0') : ok('');
    });
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
      perProbeTimeoutMs: 1_000,
      nowMs: () => clock,
    });
    await read(adapter, 100);
    expect(gate.calls).toHaveLength(2);
    const slotCall = gate.calls.findIndex((argv) => argv[3] === 'fleet-gate-slots');
    const timeout = (gate.options[slotCall] as { timeoutMs: number }).timeoutMs;
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(40);
  });

  it('INV1S: the probe is not run when the host has no gating runs', async () => {
    const gate = new FakeExecutor(gateScript(''));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => [] },
    });
    expect((await read(adapter)).gatingStalls).toEqual([]);
    expect(gate.calls).toHaveLength(0);
  });

  itNonRoot('INV1S: a lock directory that exists but cannot be searched is unavailable, never held=0', async () => {
    const base = mkdtempSync(join(tmpdir(), 'inv1s-lock-dir-'));
    const lockDir = join(base, 'locks');
    mkdirSync(lockDir, { mode: 0o700 });
    // A held slot whose state cannot be read: the lock directory exists but its entries cannot be searched.
    writeFileSync(join(lockDir, 'fleet-v2-gate-slot.1'), '');
    chmodSync(lockDir, 0o000);
    try {
      // Only the slot probe runs for real (through the production local executor); the listing stays empty.
      const slots = new LocalExecutor();
      const gate = new FakeExecutor((argv) => {
        if (argv[3] === 'fleet-gate-slots') return slots.run(argv, { timeoutMs: 5_000, maxBufferBytes: 64 * 1024 });
        if (argv[3] === 'fleet-gate-list') return ok('');
        return null;
      });
      const { adapter } = build({
        hostExecutors: { 'gate-1': gate },
        readers: { gatingRuns: async () => gating(1) },
        gateSlotLockDir: lockDir,
      });
      expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
    } finally {
      chmodSync(lockDir, 0o700);
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('is unavailable, never ok, when runs without a gate run id meet an unrelated job on their host', async () => {
    const gate = new FakeExecutor(gateScript('JOB ref-0 running 1 2 -\n'));
    const runs = Array.from({ length: 5 }, (_, i) => ({
      runId: `r${i}`,
      gatingSinceIso: '2026-12-02T11:55:00.000Z',
      gateHost: 'gate-1',
    }));
    const { adapter } = build({ hostExecutors: { 'gate-1': gate }, readers: { gatingRuns: async () => runs } });
    expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
  });

  it('marks runs without a gate run id as without a job when their host lists no job at all', async () => {
    const gate = new FakeExecutor(gateScript(''));
    const runs = [{ runId: 'r0', gatingSinceIso: '2026-12-02T11:55:00.000Z', gateHost: 'gate-1' }];
    const { adapter } = build({ hostExecutors: { 'gate-1': gate }, readers: { gatingRuns: async () => runs } });
    expect(((await read(adapter)).gatingStalls as { jobPresent: boolean }[])[0]?.jobPresent).toBe(false);
  });

  it('is unavailable for a truncated or malformed worktree listing', async () => {
    for (const worktrees of ['worktree /clone\nHEAD abc', 'worktree /clone\n', 'worktree /clone\nHEAD abc\n\nworktree /clone/wt1\n', 'worktree /clone\nHEAD abc\nsurprise line\n']) {
      const snap = await read(build({}, driverScript({ worktrees })).adapter);
      expect(snap.worktreeCapacity).toEqual(UNAVAILABLE);
    }
    const complete = await read(build({}, driverScript({ worktrees: 'worktree /clone\nHEAD abc\nbranch refs/heads/main\n\n' })).adapter);
    expect(complete.worktreeCapacity).toEqual({ available: 10, active: 0 });
  });

  it('treats a listing without its closing blank line, or one cut by the output cap, as unavailable and never as a smaller pool', async () => {
    const withoutClose = 'worktree /clone\nHEAD abc\n\nworktree /clone/wt1\nHEAD def\n';
    const snap = await read(build({}, driverScript({ worktrees: withoutClose })).adapter);
    expect(snap.worktreeCapacity).toEqual(UNAVAILABLE);
    const capped: Script = (argv) =>
      argv[0] === 'git'
        ? { exitCode: 0, signal: null, stdout: 'worktree /clone\nHEAD abc\n\n', stderr: '', errorCode: 'max-buffer' }
        : driverScript()(argv);
    expect((await read(build({}, capped).adapter)).worktreeCapacity).toEqual(UNAVAILABLE);
  });

  it('queries the journal over the configured restart window, not a fixed hour', async () => {
    const { adapter, executor } = build(
      { restartWindowMinutes: 120 },
      driverScript({ show: 'ActiveState=active\nNRestarts=4\n', journal: '' }),
    );
    await read(adapter);
    const call = executor.calls.find((c) => c[0] === 'journalctl');
    expect(call).toBeDefined();
    expect(call?.[call.indexOf('--since') + 1]).toBe(`@${Math.floor((NOW_MS - 120 * 60_000) / 1000)}`);
  });

  it('is unavailable without a gating-run reader', async () => {
    expect((await read(build().adapter)).gatingStalls).toEqual(UNAVAILABLE);
  });

  it('reads restart timestamps from the journal when the unit has restarted', async () => {
    const journal =
      '2026-12-02T11:30:00-0500 host systemd[1]: fleet-v2-driver.service: Scheduled restart job, restart counter is at 1.\n' +
      '2026-12-02T11:31:00-0500 host driver[1]: ordinary log line that is never kept\n' +
      '2026-12-02T11:40:00+0000 host systemd[1]: fleet-v2-driver.service: Scheduled restart job, restart counter is at 2.\n';
    const { adapter } = build({}, driverScript({ show: 'ActiveState=active\nNRestarts=2\n', journal }));
    const snap = await read(adapter);
    expect(snap.driverRestarts).toEqual(['2026-12-02T11:30:00-05:00', '2026-12-02T11:40:00+00:00']);
    expect(JSON.stringify(snap)).not.toContain('ordinary log line');
  });

  it('reads a journal offset written with a colon (-05:00), as current journalctl prints it', async () => {
    const journal = '2026-12-02T15:34:00-05:00 host systemd[1]: fleet-v2-driver.service: Scheduled restart job, restart counter is at 1.\n';
    const { adapter } = build({}, driverScript({ show: 'ActiveState=active\nNRestarts=1\n', journal }));
    expect((await read(adapter)).driverRestarts).toEqual(['2026-12-02T15:34:00-05:00']);
  });

  it('uses injected readers for lease, halt, journal, credit and seats and passes the remaining budget', async () => {
    const seen: number[] = [];
    const reader = (value: unknown) => async (ms: number) => {
      seen.push(ms);
      return value;
    };
    const { adapter } = build({
      readers: {
        driverLease: reader({ present: true, lapsed: false, activeRuns: 1 }),
        haltMarker: reader({ state: 'clear' }),
        journalIntegrity: reader({ corruptCount: 0 }),
        creditBalance: reader({ usd: 12 }),
        seatStats: reader([]),
        passTimings: reader([{ durationMs: 1000, slowestPhase: 'collect', slowestPhaseCalls: 1 }]),
        seatChains: reader([{ role: 'fix', steps: 1, usable: 1, unavailable: [] }]),
        worktreeGc: reader({ state: 'enabled' }),
        activeRunsBacklog: reader({ activeRuns: 0, lastActiveRunAtIso: '2026-12-02T10:00:00.000Z', parked: 1, held: 0, queued: 2 }),
      },
    });
    const snap = await read(adapter, 5000);
    expect(snap.activeRunsBacklog).toEqual({ activeRuns: 0, lastActiveRunAtIso: '2026-12-02T10:00:00.000Z', parked: 1, held: 0, queued: 2 });
    expect(snap.passTimings).toEqual([{ durationMs: 1000, slowestPhase: 'collect', slowestPhaseCalls: 1 }]);
    expect(snap.creditBalance).toEqual({ usd: 12 });
    expect(snap.haltMarker).toEqual({ state: 'clear' });
    expect(snap.seatChains).toEqual([{ role: 'fix', steps: 1, usable: 1, unavailable: [] }]);
    expect(snap.worktreeGc).toEqual({ state: 'enabled' });
    expect(seen).toHaveLength(9);
    expect(seen.every((ms) => ms > 0 && ms <= 5000)).toBe(true);
  });

  it('is unavailable for a reader that throws, rejects or hangs past the budget', async () => {
    const { adapter } = build({
      readers: {
        creditBalance: () => {
          throw new Error('boom');
        },
        seatStats: () => Promise.reject(new Error('boom')),
        haltMarker: () => new Promise(() => undefined),
      },
    });
    const snap = await read(adapter, 30);
    expect(snap.creditBalance).toEqual(UNAVAILABLE);
    expect(snap.seatStats).toEqual(UNAVAILABLE);
    expect(snap.haltMarker).toEqual(UNAVAILABLE);
  });

  it('forwards the activeRunsBacklog reader answer under its own key with the remaining budget', async () => {
    const seen: number[] = [];
    const answer = { activeRuns: 3, lastActiveRunAtIso: null, parked: 0, held: 1, queued: 0 };
    const { adapter } = build({
      readers: {
        activeRunsBacklog: async (ms) => {
          seen.push(ms);
          return answer;
        },
      },
    });
    const snap = await read(adapter, 4000);
    expect(snap.activeRunsBacklog).toEqual(answer);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThanOrEqual(4000);
  });

  it('is { unavailable: true } for activeRunsBacklog when no reader is configured', async () => {
    const snap = await read(build({ readers: { haltMarker: async () => ({ state: 'clear' }) } }).adapter);
    expect(snap.activeRunsBacklog).toEqual(UNAVAILABLE);
    expect(snap.haltMarker).toEqual({ state: 'clear' });
  });

  it('forwards the strandedWorkOrders reader answer under its own key with the remaining budget', async () => {
    const seen: number[] = [];
    const answer = [{ workOrderId: 'wo-1', code: 'never-started', sinceIso: '2026-12-02T10:00:00.000Z' }];
    const { adapter } = build({
      readers: {
        strandedWorkOrders: async (ms) => {
          seen.push(ms);
          return answer;
        },
      },
    });
    const snap = await read(adapter, 4000);
    expect(snap.strandedWorkOrders).toEqual(answer);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThanOrEqual(4000);
  });

  it('is unavailable without a stranded work order reader', async () => {
    expect((await read(build().adapter)).strandedWorkOrders).toEqual(UNAVAILABLE);
  });

  it('forwards the gateRepeatFailures reader answer under its own key with the remaining budget', async () => {
    const seen: number[] = [];
    const answer = [{ signature: 'command-1:0123abcd:a.test.ts', runId: 'run-1', failedAtIso: '2026-12-02T11:30:00.000Z' }];
    const { adapter } = build({
      readers: {
        gateRepeatFailures: async (ms) => {
          seen.push(ms);
          return answer;
        },
      },
    });
    const snap = await read(adapter, 4000);
    expect((snap as unknown as Record<string, unknown>).gateRepeatFailures).toEqual(answer);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThanOrEqual(4000);
  });

  it('reports gateRepeatFailures unavailable when its reader is absent or throws', async () => {
    const throwing = build({
      readers: {
        gateRepeatFailures: async () => {
          throw new Error('unreadable');
        },
        haltMarker: async () => ({ state: 'clear' }),
      },
    });
    for (const adapter of [build().adapter, throwing.adapter]) {
      expect(((await read(adapter)) as unknown as Record<string, unknown>).gateRepeatFailures).toEqual(UNAVAILABLE);
    }
    expect((await read(throwing.adapter)).haltMarker).toEqual({ state: 'clear' });
  });

  it('forwards the premergePendingRuns and parkedRuns reader answers under their own keys', async () => {
    const pendingAnswer = [{ sinceIso: '2026-12-02T11:00:00.000Z' }];
    const parkedAnswer = [{ parkedSinceIso: '2026-12-02T10:00:00.000Z' }, { parkedSinceIso: '2026-12-02T10:30:00.000Z' }];
    const { adapter } = build({
      readers: {
        premergePendingRuns: async () => pendingAnswer,
        parkedRuns: async () => parkedAnswer,
      },
    });
    const snap = await read(adapter, 4000);
    expect(snap.premergePendingRuns).toEqual(pendingAnswer);
    expect(snap.parkedRuns).toEqual(parkedAnswer);
  });

  it('forwards the scheduledJobs reader answer, and is unavailable without one', async () => {
    const answer = { jobs: 1, findings: [] };
    expect((await read(build({ readers: { scheduledJobs: async () => answer } }).adapter)).scheduledJobs).toEqual(answer);
    expect((await read(build().adapter)).scheduledJobs).toEqual(UNAVAILABLE);
  });

  it('the snapshot carries the state and times of the stored advisories', async () => {
    const rows = [
      { state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: null },
      { state: 'acting', openedAtIso: '2026-12-02T09:00:00.000Z', actingAtIso: '2026-12-02T11:00:00.000Z' },
    ];
    const { adapter } = build({ readers: { advisoryAge: async () => rows } });
    expect((await read(adapter)).advisoryAge).toEqual(rows);
  });

  it('advisoryAge is unavailable when its reader is absent, throws, or answers another shape', async () => {
    expect((await read(build().adapter)).advisoryAge).toEqual(UNAVAILABLE);
    const throwing = build({
      readers: {
        advisoryAge: async () => {
          throw new Error('unreadable');
        },
      },
    });
    expect((await read(throwing.adapter)).advisoryAge).toEqual(UNAVAILABLE);
    const malformed = build({ readers: { advisoryAge: async () => ({ rows: [] }) } });
    expect((await read(malformed.adapter)).advisoryAge).toEqual(UNAVAILABLE);
    for (const rows of [
      [{ state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z' }],
      [{ state: 'other', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: null }],
      [{ state: 'open', openedAtIso: 'not-a-time', actingAtIso: null }],
      [{ state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: 'not-a-time' }],
      [{ state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: null, text: 'private' }],
    ]) {
      const invalid = build({ readers: { advisoryAge: async () => rows } });
      expect((await read(invalid.adapter)).advisoryAge).toEqual(UNAVAILABLE);
    }
  });

  it('reviewerSilence is unavailable when its reader is absent or throws and returns summaries when good', async () => {
    expect((await read(build().adapter)).reviewerSilence).toEqual(UNAVAILABLE);
    const throwing = build({
      readers: {
        reviewerSilence: async () => {
          throw new Error('unreadable');
        },
      },
    });
    expect((await read(throwing.adapter)).reviewerSilence).toEqual(UNAVAILABLE);
    const summaries = [{ seat: 'rev-1', noAnswer: 6, spanMinutes: 30, runs: 2 }];
    const good = build({ readers: { reviewerSilence: async () => summaries } });
    expect((await read(good.adapter)).reviewerSilence).toEqual(summaries);
  });

  it('accepts 512 advisory rows and refuses more', async () => {
    const row = { state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: null };
    const accepted = build({ readers: { advisoryAge: async () => Array.from({ length: 512 }, () => row) } });
    expect((await read(accepted.adapter)).advisoryAge).toHaveLength(512);
    const refused = build({ readers: { advisoryAge: async () => Array.from({ length: 513 }, () => row) } });
    expect((await read(refused.adapter)).advisoryAge).toEqual(UNAVAILABLE);
  });

  it('does not invoke an accessor in a malformed advisory reading', async () => {
    let reads = 0;
    const row = { state: 'open', openedAtIso: '2026-12-02T10:00:00.000Z', actingAtIso: null };
    Object.defineProperty(row, 'actingAtIso', {
      enumerable: true,
      get: () => {
        reads += 1;
        return null;
      },
    });
    const { adapter } = build({ readers: { advisoryAge: async () => [row] } });
    expect((await read(adapter)).advisoryAge).toEqual(UNAVAILABLE);
    expect(reads).toBe(0);
  });

  it('forwards the defaultBranchCi reader answer under its own key', async () => {
    const answer = { baseBranch: 'main', headSha: '0123456789abcdef0123456789abcdef01234567', state: 'red' };
    const snap = await read(build({ readers: { defaultBranchCi: async () => answer } }).adapter);
    expect(snap.defaultBranchCi).toEqual(answer);
  });

  it('defaultBranchCi is { unavailable: true } when its reader is missing, hangs past the deadline, throws or rejects', async () => {
    expect((await read(build().adapter)).defaultBranchCi).toEqual(UNAVAILABLE);
    const hang = build({ readers: { defaultBranchCi: () => new Promise(() => undefined) } });
    expect((await read(hang.adapter, 30)).defaultBranchCi).toEqual(UNAVAILABLE);
    const throws = build({
      readers: {
        defaultBranchCi: () => {
          throw new Error('boom');
        },
      },
    });
    expect((await read(throws.adapter)).defaultBranchCi).toEqual(UNAVAILABLE);
    const rejects = build({ readers: { defaultBranchCi: () => Promise.reject(new Error('boom')) } });
    expect((await read(rejects.adapter)).defaultBranchCi).toEqual(UNAVAILABLE);
  });

  it('premergePendingRuns and parkedRuns are unavailable when their reader is absent', async () => {
    const snap = await read(build({ readers: { haltMarker: async () => ({ state: 'clear' }) } }).adapter);
    expect(snap.premergePendingRuns).toEqual(UNAVAILABLE);
    expect(snap.parkedRuns).toEqual(UNAVAILABLE);
    expect(snap.haltMarker).toEqual({ state: 'clear' });
  });

  it('is { unavailable: true } for activeRunsBacklog when its reader hangs past the deadline, throws or rejects', async () => {
    const hang = build({ readers: { activeRunsBacklog: () => new Promise(() => undefined) } });
    expect((await read(hang.adapter, 30)).activeRunsBacklog).toEqual(UNAVAILABLE);
    const throws = build({
      readers: {
        activeRunsBacklog: () => {
          throw new Error('boom');
        },
      },
    });
    expect((await read(throws.adapter)).activeRunsBacklog).toEqual(UNAVAILABLE);
    const rejects = build({ readers: { activeRunsBacklog: () => Promise.reject(new Error('boom')) } });
    expect((await read(rejects.adapter)).activeRunsBacklog).toEqual(UNAVAILABLE);
  });

  it('rejects a non-function activeRunsBacklog reader as an unavailable adapter', async () => {
    const { adapter } = build({ readers: { activeRunsBacklog: 'x' as never } });
    expect(await adapter.read(1000)).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('InvariantSnapshotAdapter refusals', () => {
  it('returns unavailable on non-zero exit, null exit code, signal, spawn error or empty stdout', async () => {
    const bads: Partial<CommandRunResult>[] = [
      { exitCode: 1, signal: null, stdout: 'x', stderr: '' },
      { exitCode: null, signal: null, stdout: '', stderr: '' },
      { exitCode: 0, signal: 'SIGTERM', stdout: 'x', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'x', stderr: '', error: 'spawn' },
      ok(''),
    ];
    for (const bad of bads) {
      const snap = await read(build({}, () => bad).adapter);
      expect(snap.worktreeCapacity).toEqual(UNAVAILABLE);
      expect(snap.diskFreeGiB).toEqual(UNAVAILABLE);
      expect(snap.driverRestarts).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on malformed df, systemd or worktree output', async () => {
    const cases = [
      { df: 'Filesystem\n/dev/x notanumber 1 2 3 /pool\n' },
      { df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 100 1 200 1% /pool\n' },
      { df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 0 0 0 0% /pool\n' },
      { df: 'only one line' },
      { worktrees: 'garbage\n' },
      { show: 'ActiveState=active\nNRestarts=abc\n' },
      { show: 'NRestarts=0\n' },
      { show: 'ActiveState=active\nNRestarts=2\n', journal: 'not an iso line: Scheduled restart job\n' },
    ];
    for (const c of cases) {
      const snap = await read(build({}, driverScript(c)).adapter);
      const unavailable = [snap.worktreeCapacity, snap.diskFreeGiB, snap.driverRestarts].filter(
        (v) => (v as { unavailable?: boolean })?.unavailable === true,
      );
      expect(unavailable).toHaveLength(1);
    }
  });

  it('returns unavailable when the executor times out or rejects', async () => {
    const timeout = await read(
      build({}, () => ({ exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' })).adapter,
    );
    expect(timeout.diskFreeGiB).toEqual(UNAVAILABLE);
    const rejecting = await read(
      build({}, () => {
        throw new Error('boom');
      }).adapter,
    );
    expect(rejecting.worktreeCapacity).toEqual(UNAVAILABLE);
  });

  it('returns unavailable on null inputs or a null executor result', async () => {
    const snap = await read(build({}, () => null).adapter);
    expect(snap.worktreeCapacity).toEqual(UNAVAILABLE);
    const nullOptions = new InvariantSnapshotAdapter(null as never);
    expect(await nullOptions.read(1000)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('returns unavailable without spawning when array inputs are non-arrays', async () => {
    const executor = new FakeExecutor(driverScript());
    for (const bad of ['x', {}, 7]) {
      const adapter = new InvariantSnapshotAdapter({
        executor,
        driverUnitName: 'u.service',
        worktreeClonePath: '/clone',
        worktreeLimit: 1,
        worktreeFilesystemPath: '/pool',
        laneHostRoots: bad as never,
      });
      expect(await adapter.read(1000)).toEqual({ ok: false, reason: 'unavailable' });
    }
    const adapter = build({ readers: { gatingRuns: async () => 'not an array' } }).adapter;
    expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
    expect(executor.calls).toHaveLength(0);
  });

  it('refuses throwing getter and Proxy inputs without invoking getters or spawning', async () => {
    const executor = new FakeExecutor(driverScript());
    let runs = 0;
    const hostile = {
      executor,
      worktreeClonePath: '/clone',
      worktreeLimit: 1,
      worktreeFilesystemPath: '/pool',
      get driverUnitName(): string {
        runs += 1;
        throw new Error('boom');
      },
    };
    expect(await new InvariantSnapshotAdapter(hostile as never).read(1000)).toEqual({ ok: false, reason: 'unavailable' });
    const proxy = new Proxy({}, { get: () => { runs += 1; return undefined; }, ownKeys: () => { runs += 1; return []; } });
    expect(await new InvariantSnapshotAdapter(proxy as never).read(1000)).toEqual({ ok: false, reason: 'unavailable' });
    expect(runs).toBe(0);
    expect(executor.calls).toHaveLength(0);
  });

  it('refuses unsafe unit names, relative paths and parent traversal', async () => {
    const base = { executor: new FakeExecutor(driverScript()), worktreeLimit: 1 };
    for (const bad of [
      { driverUnitName: 'bad name.service', worktreeClonePath: '/c', worktreeFilesystemPath: '/p' },
      { driverUnitName: 'u.service', worktreeClonePath: 'relative', worktreeFilesystemPath: '/p' },
      { driverUnitName: 'u.service', worktreeClonePath: '/c/../etc', worktreeFilesystemPath: '/p' },
      { driverUnitName: 'u.service', worktreeClonePath: '/c', worktreeFilesystemPath: '/p;rm' },
    ]) {
      expect(await new InvariantSnapshotAdapter({ ...base, ...bad }).read(1000)).toEqual({ ok: false, reason: 'unavailable' });
    }
  });

  it('INV1S: refuses an unsafe gate-slot directory or an invalid slot count before spawning', async () => {
    const executor = new FakeExecutor(driverScript());
    const base = {
      executor,
      driverUnitName: 'fleet-v2-driver.service',
      worktreeClonePath: '/clone',
      worktreeLimit: 1,
      worktreeFilesystemPath: '/pool',
    };
    for (const bad of [
      { gateSlotLockDir: 'relative' },
      { gateSlotLockDir: '/tmp/../etc' },
      { gateSlotLockDir: '/tmp/foo..bar' },
      { gateSlotCount: 0 },
      { gateSlotCount: 65 },
      { gateSlotCount: 1.5 },
    ]) {
      const adapter = new InvariantSnapshotAdapter({ ...base, ...bad });
      expect(await adapter.read(1_000)).toEqual({ ok: false, reason: 'unavailable' });
    }
    expect(executor.calls).toHaveLength(0);
  });

  it('returns unavailable without spawning when the deadline budget is exhausted', async () => {
    for (const deadline of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '5' as never]) {
      const { adapter, executor } = build();
      const snap = await read(adapter, deadline);
      for (const value of Object.values(snap)) expect(value).toEqual(UNAVAILABLE);
      expect(snap.activeRunsBacklog).toEqual(UNAVAILABLE);
      expect(Object.keys(snap)).toHaveLength(23);
      expect(executor.calls).toHaveLength(0);
    }
  });

  it('skips probes whose budget ran out before they started', async () => {
    let clock = NOW_MS;
    const executor = new FakeExecutor(() => {
      clock += 100;
      return ok(DF);
    });
    const { adapter } = build({ executor, nowMs: () => clock });
    // The shared clock jumps 100 ms per command, so with a 50 ms budget no probe may start after the first.
    const snap = await read(adapter, 50);
    expect(executor.calls.length).toBeLessThanOrEqual(4);
    expect(Object.values(snap).filter((v) => (v as { unavailable?: boolean }).unavailable === true).length).toBeGreaterThanOrEqual(5);
  });

  it('bounds every command by the remaining budget and the output cap', async () => {
    const { adapter, executor } = build({ perProbeTimeoutMs: 9_000, maxBufferBytes: 2048 });
    await read(adapter, 4000);
    expect(executor.options.length).toBeGreaterThan(0);
    for (const o of executor.options as { timeoutMs: number; maxBufferBytes: number }[]) {
      expect(o.timeoutMs).toBeLessThanOrEqual(4000);
      expect(o.maxBufferBytes).toBe(2048);
    }
  });

  it('never returns raw command output', async () => {
    const secret = 'sk-TESTSECRETVALUE';
    const snap = await read(build({}, () => ({ exitCode: 1, signal: null, stdout: secret, stderr: secret })).adapter);
    expect(JSON.stringify(snap)).not.toContain(secret);
  });

  it('handles a missing optional reader without throwing', async () => {
    const { adapter } = build({ readers: {} });
    const snap = await read(adapter);
    expect(snap.driverLease).toEqual(UNAVAILABLE);
    expect(snap.journalIntegrity).toEqual(UNAVAILABLE);
    expect(snap.passTimings).toEqual(UNAVAILABLE);
    expect(snap.seatChains).toEqual(UNAVAILABLE);
    expect(snap.worktreeGc).toEqual(UNAVAILABLE);
  });

  it('measures every configured lane-host root on that host and never another', async () => {
    const lane = new FakeExecutor(driverScript());
    const { adapter, executor } = build({
      hostExecutors: { lane1: lane },
      laneHostRoots: [{ hostName: 'lane1', path: '/lane/root' }, { hostName: 'missing', path: '/other' }],
    });
    expect((await read(adapter)).diskFreeGiB).toEqual(UNAVAILABLE);
    expect(lane.calls.filter((c) => c[0] === 'df' && c.at(-1) === '/lane/root')).toHaveLength(1);
    expect(executor.calls.some((c) => c.at(-1) === '/other')).toBe(false);
  });
});

describe('InvariantSnapshotAdapter worktree host and driver-unit environment', () => {
  it('runs the worktree listing and the filesystem root on the configured host executor', async () => {
    const remote = new FakeExecutor(driverScript());
    const { adapter, executor } = build({ worktreeHostName: 'sol', hostExecutors: { sol: remote } });
    const snap = await read(adapter);
    expect(snap.worktreeCapacity).toEqual({ available: 10, active: 2 });
    expect(snap.diskFreeGiB).toEqual([{ root: '/pool', freeGiB: 96 }]);
    expect(remote.calls.map((c) => c[0]).sort()).toEqual(['df', 'git']);
    expect(executor.calls.map((c) => c[0])).not.toContain('git');
    expect(executor.calls.map((c) => c[0])).not.toContain('df');
  });

  it('is unavailable, never the driver host, when the worktree host has no executor', async () => {
    const { adapter, executor } = build({ worktreeHostName: 'sol' });
    const snap = await read(adapter);
    expect(snap.worktreeCapacity).toEqual(UNAVAILABLE);
    expect(snap.diskFreeGiB).toEqual(UNAVAILABLE);
    expect(executor.calls.map((c) => c[0])).not.toContain('git');
  });

  it('passes the driver-unit environment to systemctl and journalctl only', async () => {
    const show = 'ActiveState=active\nNRestarts=1\n';
    const { adapter, executor } = build(
      { driverUnitEnv: { PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1000' } },
      driverScript({ show }),
    );
    await read(adapter);
    const envs = executor.calls.map((c, i) => [c[0], (executor.options[i] as { env?: unknown }).env] as const);
    for (const [cmd, env] of envs) {
      if (cmd === 'systemctl' || cmd === 'journalctl') expect(env).toEqual({ PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1000' });
      else expect(env).toBeUndefined();
    }
    expect(envs.map(([c]) => c)).toContain('journalctl');
  });

  it('refuses a malformed driver-unit environment', async () => {
    const { adapter } = build({ driverUnitEnv: { 'bad key': 'x' } as never });
    expect((await adapter.read(30_000)).ok).toBe(false);
  });
});

describe('InvariantSnapshotAdapter gate jobs located by key hash', () => {
  const hashOf = (i: number) => i.toString(16).padStart(24, '0');
  const keyed = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      runId: `run-${i}`,
      gatingSinceIso: '2026-12-02T11:00:00.000Z',
      gateHost: 'gate-1',
      gateKeyHash: hashOf(i + 1),
    }));
  const stallsOf = async (gate: FakeExecutor, runs: unknown) =>
    (await read(build({ hostExecutors: { 'gate-1': gate }, readers: { gatingRuns: async () => runs } }).adapter))
      .gatingStalls;

  it('evaluates eleven gating runs, listing only their own job directories', async () => {
    const gate = new FakeExecutor((argv) =>
      argv[3] === 'fleet-gate-slots'
        ? ok('held=0')
        : ok(argv.slice(5).map((hash) => `JOB ${hash}-c0 running 1 2 -\n`).join('')),
    );
    const stalls = (await stallsOf(gate, keyed(11))) as { jobPresent: boolean }[];
    expect(stalls).toHaveLength(11);
    expect(stalls.every((s) => s.jobPresent)).toBe(true);
    // The listing, the batched status read and the slot probe: three commands for one gate host.
    expect(gate.calls).toHaveLength(3);
    expect(gate.calls[0]?.slice(5)).toEqual(keyed(11).map((r) => r.gateKeyHash));
    expect(gate.calls[1]?.[3]).toBe('fleet-gate-status');
    expect(gate.calls[2]?.[3]).toBe('fleet-gate-slots');
  });

  it('marks a run whose own job directory is missing as without a job', async () => {
    const gate = new FakeExecutor((argv) => argv[3] === 'fleet-gate-slots' ? ok('held=0') : ok(`JOB ${hashOf(1)}-c0 finished 1 2 -\nJOB ${hashOf(99)}-c0 running 1 2 -\n`));
    const stalls = (await stallsOf(gate, keyed(2))) as { jobPresent: boolean }[];
    expect(stalls.map((s) => s.jobPresent)).toEqual([true, false]);
  });

  it('does not count a died or timed-out job as present', async () => {
    const gate = new FakeExecutor((argv) => argv[3] === 'fleet-gate-slots' ? ok('held=0') : ok(`JOB ${hashOf(1)}-c0 died 1 2 -\n`));
    expect(((await stallsOf(gate, keyed(1))) as { jobPresent: boolean }[])[0]?.jobPresent).toBe(false);
  });

  it('treats a run that stored no gate key as without a job, and lists nothing for it', async () => {
    const gate = new FakeExecutor(() => ok('held=0'));
    const runs = [{ runId: 'r0', gatingSinceIso: '2026-12-02T11:55:00.000Z', gateHost: 'gate-1', gateKeyHash: null }];
    expect(((await stallsOf(gate, runs)) as { jobPresent: boolean }[])[0]?.jobPresent).toBe(false);
    expect(gate.calls).toHaveLength(1);
    expect(gate.calls[0]?.[3]).toBe('fleet-gate-slots');
  });

  it('is unavailable when the listing is refused (a truncated or failed listing)', async () => {
    const gate = new FakeExecutor(() => ok(Array.from({ length: 513 }, (_, i) => `JOB ${hashOf(i + 1)}-c0 running 1 2 -\n`).join('')));
    expect(await stallsOf(gate, keyed(2))).toEqual(UNAVAILABLE);
  });

  it('is unavailable for a malformed key hash', async () => {
    const gate = new FakeExecutor(() => ok(''));
    expect(await stallsOf(gate, [{ ...keyed(1)[0], gateKeyHash: 'xyz' }])).toEqual(UNAVAILABLE);
  });
});

describe('INV1S2 gate progress fields from the read-only job statuses', () => {
  const HASH = 'a1b2c3d4e5f60718293a4b5c';
  const MAC = 'f'.repeat(64);
  /** The job started a minute before the pass and is due an hour later. */
  const START = Math.floor((NOW_MS - 60_000) / 1000);
  const DEADLINE = START + 3600;
  /** The job ended half a minute before the pass. */
  const ENDED = START + 30;
  const keyedRun = (hash: string | null = HASH) => ({
    runId: 'run-0',
    gatingSinceIso: '2026-12-02T11:00:00.000Z',
    gateHost: 'gate-1',
    ...(hash === null ? { gateKeyHash: null } : { gateKeyHash: hash }),
  });

  /** The gate host answers the listing, the batched status read and the slot probe. */
  function gateExecutor(statusLines: string): FakeExecutor {
    return new FakeExecutor((argv) => {
      if (argv[3] === 'fleet-gate-slots') return ok('held=0');
      if (argv[3] === 'fleet-gate-list') return ok(`JOB ${HASH}-c0 running ${START} ${DEADLINE} -\n`);
      if (argv[3] === 'fleet-gate-status') return ok(statusLines);
      return null;
    });
  }

  async function rowsOf(
    gate: FakeExecutor,
    runs: unknown,
  ): Promise<Record<string, unknown>[]> {
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => runs },
    });
    const rows = (await read(adapter)).gatingStalls;
    expect(Array.isArray(rows)).toBe(true);
    return rows as Record<string, unknown>[];
  }

  it('INV1S2: the batched job-status read is bounded by the per-probe timeout and the overall deadline', async () => {
    const runWith = async (deadlineMs: number, perProbeTimeoutMs: number, elapsedMs: number): Promise<void> => {
      let clock = NOW_MS;
      const gate = new FakeExecutor((argv) => {
        if (argv[3] === 'fleet-gate-list') {
          clock += elapsedMs;
          return ok(`JOB ${HASH}-c0 running ${START} ${DEADLINE} -\n`);
        }
        if (argv[3] === 'fleet-gate-status') {
          return ok(`J ${HASH}-c0 RUNNING ${START} ${DEADLINE}\nEND 1\n`);
        }
        if (argv[3] === 'fleet-gate-slots') return ok('held=0');
        return null;
      });
      const { adapter } = build({
        hostExecutors: { 'gate-1': gate },
        readers: { gatingRuns: async () => [keyedRun()] },
        perProbeTimeoutMs,
        nowMs: () => clock,
      });

      await read(adapter, deadlineMs);

      const statusCall = gate.calls.findIndex((argv) => argv[3] === 'fleet-gate-status');
      expect(statusCall).toBeGreaterThanOrEqual(0);
      const timeout = (gate.options[statusCall] as { timeoutMs: number }).timeoutMs;
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(Math.min(perProbeTimeoutMs, deadlineMs - elapsedMs));
    };

    await runWith(100, 500, 40);
    await runWith(100, 25, 0);
  });

  it('INV1S2: the adapter reads only a live job as running, and leaves a row plain without a key hash or when the batch is unreadable', async () => {
    const running = await rowsOf(
      gateExecutor(`J ${HASH}-c0 RUNNING ${START} ${DEADLINE}\nEND 1\n`),
      [keyedRun()],
    );
    expect(running[0]).toEqual({
      runId: 'run-0',
      gatingSinceIso: '2026-12-02T11:00:00.000Z',
      jobPresent: true,
      waitingForSlot: false,
      newestJobState: 'running',
      newestJobStartedAtIso: new Date(START * 1000).toISOString(),
    });

    // Every state other than a live process is `other`: a finished job whatever its exit code, a dead one
    // and a timed-out one.
    for (const line of [
      `J ${HASH}-c0 FINISHED ${START} ${DEADLINE} 0 ${ENDED} ${MAC}`,
      `J ${HASH}-c0 FINISHED ${START} ${DEADLINE} 1 ${ENDED} ${MAC}`,
      `J ${HASH}-c0 DIED ${START} ${DEADLINE}`,
      `J ${HASH}-c0 TIMEDOUT ${START} ${DEADLINE}`,
    ]) {
      const rows = await rowsOf(gateExecutor(`${line}\nEND 1\n`), [keyedRun()]);
      expect(rows[0], line).toMatchObject({
        newestJobState: 'other',
        newestJobStartedAtIso: new Date(START * 1000).toISOString(),
      });
    }

    // A run without a key hash has no job to read: the row stays plain.
    const withoutHash = await rowsOf(
      gateExecutor(`J ${HASH}-c0 RUNNING ${START} ${DEADLINE}\nEND 1\n`),
      [keyedRun(null)],
    );
    expect(withoutHash[0]).toEqual({
      runId: 'run-0',
      gatingSinceIso: '2026-12-02T11:00:00.000Z',
      jobPresent: false,
      waitingForSlot: false,
    });

    // A refused batch (a malformed answer) leaves every row of that host plain.
    const refused = await rowsOf(gateExecutor('not a status line\n'), [keyedRun()]);
    expect(refused[0]).toEqual({
      runId: 'run-0',
      gatingSinceIso: '2026-12-02T11:00:00.000Z',
      jobPresent: true,
      waitingForSlot: false,
    });
  });

  it('INV1S2: the newest job of the row wins, also when it is not the running one, and the batch is read once per host', async () => {
    const gate = gateExecutor(
      `J ${HASH}-c0 RUNNING ${START - 600} ${DEADLINE - 600}\nJ ${HASH}-c1 RUNNING ${START} ${DEADLINE}\nEND 2\n`,
    );
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => [keyedRun()] },
    });
    const rows = (await read(adapter)).gatingStalls as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      newestJobState: 'running',
      newestJobStartedAtIso: new Date(START * 1000).toISOString(),
    });
    const statusCalls = gate.calls.filter((argv) => argv[3] === 'fleet-gate-status');
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]?.slice(5)).toEqual([HASH]);

    const newestFinished = await rowsOf(
      gateExecutor(
        `J ${HASH}-c0 RUNNING ${START - 600} ${DEADLINE}\nJ ${HASH}-c1 FINISHED ${START} ${DEADLINE} 0 ${ENDED} ${MAC}\nEND 2\n`,
      ),
      [keyedRun()],
    );
    expect(newestFinished[0]).toMatchObject({ newestJobState: 'other' });
  });

  it.each([
    ['the clean job is listed first', 0, 1],
    ['the failed job is listed first', 1, 0],
  ])('INV1S2: two jobs that started in the same second leave the row plain (%s)', async (_name, first, second) => {
    const line = (index: number, exit: number) => `J ${HASH}-c${index} FINISHED ${START} ${DEADLINE} ${exit} ${ENDED} ${MAC}\n`;
    const { adapter } = build({
      hostExecutors: { 'gate-1': gateExecutor(`${line(first, first)}${line(second, second)}END 2\n`) },
      readers: { gatingRuns: async () => [keyedRun()] },
    });
    const rows = (await read(adapter)).gatingStalls as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('newestJobState');
  });
});

describe('INV1S gate-slot probe script: a lock counts as held by device and inode', () => {
  /** The probe's own script text, taken from the argv the adapter sends. */
  async function probeScript(): Promise<string> {
    const gate = new FakeExecutor(gateScript(''));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
    });
    await read(adapter);
    const probe = gate.calls.find((argv) => argv[3] === 'fleet-gate-slots');
    expect(probe).toBeDefined();
    return (probe as readonly string[])[2] as string;
  }

  /** The kernel's major and minor of a `stat` device number, in the table's hex spelling. */
  function deviceKey(dev: number): { major: string; minor: string } {
    const big = BigInt(dev);
    const major = ((big >> 8n) & 0xfffn) | ((big >> 32n) & ~0xfffn);
    const minor = (big & 0xffn) | ((big >> 12n) & ~0xffn);
    return { major: major.toString(16).padStart(2, '0'), minor: minor.toString(16).padStart(2, '0') };
  }

  function runProbe(script: string, lockDir: string, slots: number, table: string): string {
    const tableFile = join(lockDir, 'locks.fixture');
    writeFileSync(tableFile, table);
    return execFileSync('sh', ['-c', script, 'fleet-gate-slots', lockDir, String(slots), tableFile], { encoding: 'utf8' }).trim();
  }

  const row = (device: string, ino: number): string => `1: FLOCK  ADVISORY  WRITE 4242 ${device}:${ino} 0 EOF\n`;
  const otherKind = (kind: string, device: string, ino: number): string => `2: ${kind} ${device}:${ino} 0 EOF\n`;

  it('counts a row of the file\'s own device and inode as held, and a row of another inode as not held', async () => {
    const script = await probeScript();
    const lockDir = mkdtempSync(join(tmpdir(), 'inv1s-probe-'));
    try {
      const file = join(lockDir, 'fleet-v2-gate-slot.1');
      writeFileSync(file, '');
      const { dev, ino } = statSync(file);
      const { major, minor } = deviceKey(dev);
      expect(runProbe(script, lockDir, 1, row(`${major}:${minor}`, ino))).toBe('held=1');
      expect(runProbe(script, lockDir, 1, row(`${major}:${minor}`, ino + 1))).toBe('held=0');
      expect(runProbe(script, lockDir, 1, '')).toBe('held=0');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it('answers unknown, never held, for a row of the same inode on another device', async () => {
    const script = await probeScript();
    const lockDir = mkdtempSync(join(tmpdir(), 'inv1s-probe-'));
    try {
      const file = join(lockDir, 'fleet-v2-gate-slot.1');
      writeFileSync(file, '');
      const { dev, ino } = statSync(file);
      const { major, minor } = deviceKey(dev);
      const foreign = `${(Number.parseInt(major, 16) + 1).toString(16).padStart(2, '0')}:${minor}`;
      // A foreign file with the same inode must not count as a held slot, and cannot be ruled out as the same file.
      expect(runProbe(script, lockDir, 1, row(foreign, ino))).toBe('held=unknown');
      // The file's own row still wins over a foreign row of the same inode.
      expect(runProbe(script, lockDir, 1, row(foreign, ino) + row(`${major}:${minor}`, ino))).toBe('held=1');
      // A foreign device row of an inode that is not the file's is no evidence of anything.
      expect(runProbe(script, lockDir, 1, row(foreign, ino + 1))).toBe('held=0');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it('counts only exclusive flock holders: a POSIX record lock, a shared flock and a waiting row are not held slots', async () => {
    const script = await probeScript();
    const lockDir = mkdtempSync(join(tmpdir(), 'inv1s-probe-'));
    try {
      const file = join(lockDir, 'fleet-v2-gate-slot.1');
      writeFileSync(file, '');
      const { dev, ino } = statSync(file);
      const { major, minor } = deviceKey(dev);
      const own = `${major}:${minor}`;
      // A POSIX lock of the same device and inode does not conflict with `flock`: the slot is free.
      expect(runProbe(script, lockDir, 1, `1: POSIX  ADVISORY  WRITE 4242 ${own}:${ino} 0 EOF\n`)).toBe('held=0');
      // A shared flock is a read lock, not what the gate takes.
      expect(runProbe(script, lockDir, 1, `1: FLOCK  ADVISORY  READ  4242 ${own}:${ino} 0 EOF\n`)).toBe('held=0');
      // A waiting row (`->`) is a waiter, never a holder.
      expect(runProbe(script, lockDir, 1, `1: -> FLOCK  ADVISORY  WRITE 4242 ${own}:${ino} 0 EOF\n`)).toBe('held=0');
      // A POSIX row of a foreign device with the same inode says nothing either.
      expect(runProbe(script, lockDir, 1, otherKind('POSIX  ADVISORY  WRITE 4242', `${(Number.parseInt(major, 16) + 1).toString(16).padStart(2, '0')}:${minor}`, ino))).toBe('held=0');
      // The exclusive flock row is the only kind that counts, next to the others.
      expect(
        runProbe(script, lockDir, 1, `1: POSIX  ADVISORY  WRITE 1 ${own}:${ino} 0 EOF\n` + row(own, ino) + `3: -> FLOCK  ADVISORY  WRITE 9 ${own}:${ino} 0 EOF\n`),
      ).toBe('held=1');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it('keeps the whole-pass meaning: the adapter reads held=unknown as an unavailable gating reading', async () => {
    const gate = new FakeExecutor((argv) => (argv[3] === 'fleet-gate-slots' ? ok('held=unknown') : ok('')));
    const { adapter } = build({
      hostExecutors: { 'gate-1': gate },
      readers: { gatingRuns: async () => gating(1) },
    });
    expect((await read(adapter)).gatingStalls).toEqual(UNAVAILABLE);
  });
});

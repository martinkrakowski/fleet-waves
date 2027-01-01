// H18: the worktree sweep and its driver time gate. The removal guards
// (clean, unlocked, branch kept, parked/active runs skipped) are the reap use
// case's and are pinned in conductor-reap.test.ts; here the sweep's wiring,
// bounds, dry run, idempotence and the gate are pinned over fake ports.
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';

import type { FleetCliRuntime } from '../composition.js';
import type { ExtraRootHost } from '../conductor-extra-root-gc.js';
import { types } from 'node:util';

import { readSweepHaltStatus } from '@fleet/work-execution';

import { conductorCommand, printWorktreeSummary, maybeCleanUpMerged, maybeSweepWorktrees } from '../conductor.js';
import { FileLockTimeoutError, lockHostTag, withFileLock } from '../file-store.js';
import {
  ORPHAN_SWEEP_HOST_NAMES,
  WORKTREE_GC_ALERT_AGE_MS,
  WORKTREE_GC_REFUSED_HISTORY_PRUNE_MS,
  WORKTREE_GC_INTERVAL_MS,
  WORKTREE_GC_REFUSED_MEMO_MS,
  WorktreeGcGate,
  clampRefusedMemo,
  decisionOfSummary,
  sweepErrorCode,
  sweepInBatches,
  passReachedTerminal,
  worktreeSweepIsNotable,
  reaperPolicyForSweep,
  sweepWorktrees,
  MERGED_CLEANUP_MAX_WAIT_MS,
  mergedRunIdsOf,
} from '../conductor-worktree-gc.js';
import { RELEASE_LEASE_MS } from '../conductor-lease-heartbeat.js';
import { WORKTREE_GC_MAX_MEMO_ENTRIES, WORKTREE_GC_STATE_FILE, fileWorktreeGcScheduleStore, WorktreeGcStateUnreadableError } from '../conductor-worktree-gc-state.js';

const NOW = '2026-12-01T00:00:00.000Z';

const REAPER: ResolvedConductorReaperPolicy = {
  enabled: true,
  intervalMinutes: 5,
  graceMinutes: 5,
  staleStopMinutes: 30,
  repairs: {
    'dead-attempt': false,
    'leaked-slot': false,
    'stale-stop': false,
    'stale-attention': false,
    'merged-worktree': true,
    'park-release': false,
    'orphan-session': false,
  },
  worktrees: { retentionHours: 168, maxRemovalsPerPass: 10, passBudgetSeconds: 120, gateJobRetentionDays: 3 },
  disk: { minFreePercent: 15, clearFreePercent: 20 },
  archive: { destination: null, retentionDays: 30, excludeProjects: [] },
};

function reaped(removed: string[], refused: string[] = []) {
  return {
    outcome: 'reaped' as const,
    dryRun: false,
    removed: removed.map((runId) => ({ runId, branchTip: 'a'.repeat(40) })),
    alreadyRemoved: [],
    refused: refused.map((runId) => ({ runId, reason: 'dirty' })),
    skipped: [{ runId: 'run-parked', reason: 'run-not-terminal' }],
    journalFailed: [],
  };
}

function swept(over: Record<string, unknown> = {}) {
  return {
    outcome: 'swept' as const, dryRun: false, hosts: 1, hostsFailed: 0, cursorUnsaved: 0, examined: 0, removed: 0,
    keptLive: 0, keptYoung: 0, keptNoExit: 0, refused: 0, capped: false, ...over,
  };
}

function fakeRuntime(opts: {
  reap?: ReturnType<typeof vi.fn>;
  zombies?: ReturnType<typeof vi.fn>;
  gateSweep?: ReturnType<typeof vi.fn>;
  release?: ReturnType<typeof vi.fn>;
  requestStop?: ReturnType<typeof vi.fn>;
  halt?: unknown;
  killallHalt?: unknown;
}): FleetCliRuntime {
  return {
    conductor: {
      halt: 'halt' in opts ? opts.halt : { read: vi.fn(async () => ({ state: 'clear', record: null })) },
      killallHalt: 'killallHalt' in opts ? opts.killallHalt : { read: vi.fn(async () => ({ state: 'clear' })) },
      reapLaneWorktrees: { reapLaneWorktrees: opts.reap ?? vi.fn(async () => reaped([])) },
      sweepGateJobs: { sweep: opts.gateSweep ?? vi.fn(async () => swept()) },
      ...(opts.release === undefined ? {} : { releaseParkedWorktrees: { releaseParkedWorktrees: opts.release, requestStop: opts.requestStop ?? vi.fn() } }),
      reapZombies: {
        reapZombies:
          opts.zombies ??
          vi.fn(async () => ({
            outcome: 'completed',
            findings: [],
            attention: [],
            repairs: [{ key: 'k', kind: 'merged-worktree', subject: 's', outcome: 'completed' }],
            worktrees: [{ subject: 's', report: 'merged-worktree', evidence: 'merged-pr', sizeBytes: 1 }],
            unknown: [],
          })),
      },
    },
    coordination: {
      listProjectProfiles: {
        listProjectProfiles: vi.fn(async () => ({
          outcome: 'listed',
          profiles: [{ projectId: 'p1' }, { projectId: 'p2' }],
        })),
      },
    },
  } as unknown as FleetCliRuntime;
}

const RELEASE_ON = { ...REAPER, repairs: { ...REAPER.repairs, 'park-release': true } } as ResolvedConductorReaperPolicy;

function released(over: Record<string, unknown> = {}) {
  return { outcome: 'completed' as const, dryRun: false, released: [], refused: [], skipped: [], ...over };
}

describe('sweepWorktrees parked-run release (GCPARK1d)', () => {
  it('does nothing when the park-release repair is off: the whole summary equals the one of a runtime without the use case', async () => {
    const release = vi.fn(async () => released());
    const withUseCase = await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: REAPER, nowIso: NOW, dryRun: false, renewFor: async () => true });
    const without = await sweepWorktrees({ runtime: fakeRuntime({}), reaper: REAPER, nowIso: NOW, dryRun: false, renewFor: async () => true });
    expect(release).not.toHaveBeenCalled();
    expect(withUseCase).toEqual(without);
  });

  it('claims the long lease first and never releases without it', async () => {
    const order: string[] = [];
    const release = vi.fn(async () => {
      order.push('release');
      return released();
    });
    const renewFor = vi.fn(async (ms: number) => {
      order.push('renew:' + String(ms));
      return true;
    });
    await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor });
    expect(order).toEqual(['renew:' + String(RELEASE_LEASE_MS), 'release']);
    for (const lease of [undefined, async () => false]) {
      const blocked = vi.fn(async () => released());
      const summary = await sweepWorktrees({
        runtime: fakeRuntime({ release: blocked }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false,
        ...(lease === undefined ? {} : { renewFor: lease }),
      });
      expect(blocked).not.toHaveBeenCalled();
      expect(summary.parkedRelease).toEqual({ outcome: 'unknown', reason: 'lease-unavailable' });
      expect(summary.retrySoon).toBe(true);
    }
  });

  it('renews the lease on a heartbeat while a slow release runs, and stops renewing once it has settled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const release = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(released()), 400)));
      const renewFor = vi.fn(async (_leaseMs: number) => true);
      const sweep = sweepWorktrees({
        runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor, releaseHeartbeatMs: 80,
      });
      await vi.advanceTimersByTimeAsync(400);
      await sweep;
      // Renewals fire at 80, 160, 240, 320 and 400 ms of fake time, the last tick before the release settles.
      expect(renewFor.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(renewFor.mock.calls.every((call) => call[0] === RELEASE_LEASE_MS)).toBe(true);
      const settled = renewFor.mock.calls.length;
      await vi.advanceTimersByTimeAsync(250);
      expect(renewFor.mock.calls.length).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks the use case to stop when a renewal fails mid-run, and still reports the run it let finish', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const requestStop = vi.fn();
      const release = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(released({ stopped: true })), 400)));
      let calls = 0;
      const renewFor = vi.fn(async (_leaseMs: number) => {
        calls += 1;
        return calls === 1;
      });
      const sweep = sweepWorktrees({
        runtime: fakeRuntime({ release, requestStop }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor, releaseHeartbeatMs: 80,
      });
      await vi.advanceTimersByTimeAsync(400);
      const summary = await sweep;
      expect(requestStop).toHaveBeenCalledTimes(1);
      expect(renewFor).toHaveBeenCalledTimes(2);
      expect(summary.parkedRelease).toMatchObject({ outcome: 'completed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a dry run needs no lease extension', async () => {
    const release = vi.fn(async () => released({ dryRun: true }));
    const renewFor = vi.fn(async () => true);
    await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: true, renewFor });
    expect(release).toHaveBeenCalledTimes(1);
    expect(renewFor).not.toHaveBeenCalled();
  });

  it('does nothing when the reaper itself is off, even with the repair flag on', async () => {
    const release = vi.fn(async () => released());
    await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: { ...RELEASE_ON, enabled: false }, nowIso: NOW, dryRun: false, renewFor: async () => true });
    expect(release).not.toHaveBeenCalled();
  });

  it('releases under the sweep bound and reports counts only when the repair is on', async () => {
    const release = vi.fn(async () =>
      released({
        released: [{ runId: 'run-a' }],
        refused: [{ runId: 'run-b', reason: 'busy' }],
        skipped: [{ runId: 'run-c', reason: 'within-grace' }, { runId: 'run-d', reason: 'within-grace' }],
      }),
    );
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor: async () => true });
    expect(release).toHaveBeenCalledWith({
      dryRun: false,
      nowIso: NOW,
      maxReleases: 1,
      maxExamined: 16,
      deadlineAtMs: expect.any(Number),
    });
    expect(summary.parkedRelease).toEqual({ outcome: 'completed', released: 1, refused: 1, skipped: 2, journalFailed: 0, journalFailedRuns: [], refusedByCode: { busy: 1 } });
    expect(summary.retrySoon).toBe(false);
  });

  it('with the lane archive on: the policy sets the wait, the hourly job releases more, and the size is reported', async () => {
    const reaper = { ...RELEASE_ON, archive: { ...RELEASE_ON.archive, lanes: { root: '/srv/lane-archive', parkedMinutes: 120 } } };
    const release = vi.fn(async () => released());
    const runtime = fakeRuntime({ release });
    (runtime.conductor as unknown as Record<string, unknown>)['laneArchiveUsage'] = async () => [
      { outcome: 'measured', archives: 2, bytes: 300 }, { outcome: 'unknown' }, { outcome: 'measured', archives: 1, bytes: 50 },
    ];
    const summary = await sweepWorktrees({ runtime, reaper, nowIso: NOW, dryRun: false, renewFor: async () => true });
    expect(release).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, maxReleases: 8, maxExamined: 256, graceMinutes: 120, deadlineAtMs: expect.any(Number) });
    expect(summary.laneArchives).toEqual({ archives: 3, bytes: 350, hostsUnknown: 1 });
    // The driver's own sweep leaves parked lanes to the hourly job.
    const inPass = await sweepWorktrees({ runtime, reaper, nowIso: NOW, dryRun: false, renewFor: async () => true, leaveParked: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(inPass).not.toHaveProperty('laneArchives');
  });

  it('a dry run asks for a dry run, so nothing is released', async () => {
    const release = vi.fn(async () => released({ dryRun: true }));
    await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: true });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
  });

  it('lists a journal-failed release with its branch and patch path and asks for an early retry', async () => {
    const release = vi.fn(async () =>
      released({ refused: [{ runId: 'run-a', reason: 'journal-failed', branchName: 'fleet/run-a', patchPath: '/srv/wt/a.park.patch' }] }),
    );
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor: async () => true });
    expect(summary.parkedRelease).toMatchObject({
      outcome: 'completed',
      journalFailed: 1,
      journalFailedRuns: [{ runId: 'run-a', branchName: 'fleet/run-a', patchPath: '/srv/wt/a.park.patch' }],
    });
    expect(summary.retrySoon).toBe(true);
  });

  it('reports an unknown outcome and a throw as codes, never a message, and asks for a retry', async () => {
    const unknown = await sweepWorktrees({
      runtime: fakeRuntime({ release: vi.fn(async () => ({ outcome: 'unknown' as const, reason: 'store-unreadable' })) }),
      reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor: async () => true,
    });
    expect(unknown.parkedRelease).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(unknown.retrySoon).toBe(true);
    const threw = await sweepWorktrees({
      runtime: fakeRuntime({ release: vi.fn(async () => { throw new Error('secret /srv/path'); }) }),
      reaper: RELEASE_ON, nowIso: NOW, dryRun: false, renewFor: async () => true,
    });
    expect(JSON.stringify(threw.parkedRelease)).not.toContain('secret');
    expect(threw.parkedRelease).toMatchObject({ outcome: 'unknown' });
  });

  it('does not start a release once the sweep deadline has passed', async () => {
    const release = vi.fn(async () => released());
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ release }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false, deadlineAtMs: Date.now() - 1,
    });
    expect(release).not.toHaveBeenCalled();
    expect(summary.parkedRelease).toEqual({ outcome: 'skipped', reason: 'deadline' });
  });
});

describe('sweepWorktrees leaves the parked-worktree release alone while the repair is off', () => {
  it('leaves the release use case untouched on a live sweep and on a dry run, and adds nothing to the summary', async () => {
    for (const dryRun of [false, true]) {
      const release = vi.fn(async () => ({ outcome: 'completed', dryRun, released: [], refused: [], skipped: [] }));
      const summary = await sweepWorktrees({ runtime: fakeRuntime({ release }), reaper: REAPER, nowIso: NOW, dryRun });
      expect(release).not.toHaveBeenCalled();
      expect(summary).not.toHaveProperty('parkedRelease');
    }
  });
});

describe('sweepWorktrees gate-job directories', () => {
  it('asks for the policy retention and the driver bound, and reports the counts', async () => {
    const gateSweep = vi.fn(async () => swept({ removed: 7, keptLive: 2, keptYoung: 5 }));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ gateSweep }), reaper: { ...REAPER, worktrees: { ...REAPER.worktrees, gateJobRetentionDays: 9 } },
      nowIso: NOW, dryRun: false, maxRemovals: 20,
    });
    expect(gateSweep).toHaveBeenCalledWith({ retentionDays: 9, maxRemovals: 200, dryRun: false, timeoutMs: 15_000 });
    expect(summary.gateJobs).toMatchObject({ outcome: 'swept', removed: 7, keptLive: 2, keptYoung: 5 });
    expect(decisionOfSummary(summary)).toMatchObject({ gateJobs: { removed: 7, keptLive: 2 } });
  });

  /** A reap that uses up the whole sweep: the clock ends past the deadline. */
  const slowReap = (answer = reaped([])) => vi.fn(async () => {
    vi.setSystemTime(Date.now() + 10 * 60_000);
    return answer;
  });

  it('a skipped pass names its reason instead of a bare null, in the driver order', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const gateSweep = vi.fn(async () => swept());
      const summary = await sweepWorktrees({
        runtime: fakeRuntime({ reap: slowReap(), gateSweep }), reaper: RELEASE_ON, nowIso: NOW, dryRun: false,
        maxRemovals: 20, deadlineAtMs: Date.now() + 60_000,
      });
      const skipped = { outcome: 'skipped', reason: 'deadline' };
      expect(gateSweep).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ gateJobs: skipped, orphanWorktrees: skipped, parkedRelease: skipped });
      expect(decisionOfSummary(summary)).toMatchObject({ gateJobs: { skipped: 'deadline' }, orphans: { skipped: 'deadline' } });
      expect(summary.retrySoon).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the gc command sweeps the gate jobs although the earlier passes use up the time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gategc-slow-'));
    try {
      const reap = slowReap();
      const gateSweep = vi.fn(async () => swept({ removed: 3 }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap, gateSweep }), reaper: REAPER, nowIso: () => NOW, gate });
      expect(gateSweep).toHaveBeenCalledTimes(1);
      expect(gateSweep.mock.invocationCallOrder[0]).toBeLessThan(reap.mock.invocationCallOrder[0]!);
      expect(summary.gateJobs).toMatchObject({ outcome: 'swept', removed: 3 });
      expect(summary.orphanWorktrees).toEqual({ outcome: 'skipped', reason: 'deadline' });
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a pass left without a removal bound says so', async () => {
    const summary = await sweepWorktrees({
      runtime: runtimeWithOrphans(vi.fn(async () => orphanResult()), vi.fn(async () => reaped(['a', 'b']))),
      reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 2,
    });
    expect(summary.idleWorktrees).toEqual({ outcome: 'skipped', reason: 'bound' });
    expect(summary.orphanWorktrees).toEqual({ outcome: 'skipped', reason: 'bound' });
    expect(decisionOfSummary(summary)).toMatchObject({ idle: { skipped: 'bound' }, orphans: { skipped: 'bound' } });
  });

  it('a later batch with no time left keeps what an earlier batch did', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gategc-merge-'));
    try {
      let page = 0;
      const reap = vi.fn(async () => {
        if (page++ === 0) return { ...reaped([]), nextCursor: 'more' };
        vi.setSystemTime(Date.now() + 10 * 60_000);
        return { ...reaped([]), nextCursor: null };
      });
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: runtimeWithOrphans(vi.fn(async () => orphanResult()), reap), reaper: REAPER, nowIso: () => NOW, gate });
      expect(reap).toHaveBeenCalledTimes(2);
      expect(summary.orphanWorktrees).toMatchObject({ outcome: 'completed' });
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a dry run passes dryRun through, so nothing is removed', async () => {
    const gateSweep = vi.fn(async () => swept({ dryRun: true, removed: 4 }));
    await sweepWorktrees({ runtime: fakeRuntime({ gateSweep }), reaper: REAPER, nowIso: NOW, dryRun: true });
    expect(gateSweep).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, maxRemovals: 1000 }));
  });

  it('a cap asks for an early retry; an unknown live set is reported, not retried hot', async () => {
    const capped = await sweepWorktrees({ runtime: fakeRuntime({ gateSweep: vi.fn(async () => swept({ capped: true })) }), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(capped.retrySoon).toBe(true);
    const unknown = await sweepWorktrees({
      runtime: fakeRuntime({ gateSweep: vi.fn(async () => ({ outcome: 'unknown', reason: 'live-set-unreadable' })) }),
      reaper: REAPER, nowIso: NOW, dryRun: false,
    });
    expect(unknown.gateJobs).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
    expect(unknown.retrySoon).toBe(false);
    expect(decisionOfSummary(unknown)).toMatchObject({ gateJobs: { unknown: 'live-set-unreadable' } });
    expect(worktreeSweepIsNotable(unknown)).toBe(true);
  });

  it('a throwing gate-job sweep never breaks the worktree sweep', async () => {
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ gateSweep: vi.fn(async () => { throw new TypeError('boom /secret/path'); }) }),
      reaper: REAPER, nowIso: NOW, dryRun: false,
    });
    expect(summary.runWorktrees).toMatchObject({ outcome: 'reaped' });
    expect(summary.gateJobs).toEqual({ outcome: 'unknown', reason: 'sweep-threw:TypeError' });
  });

  it('a host that failed or kept no resume record is carried into the decision and is never clean', async () => {
    const quiet = await sweepWorktrees({ runtime: fakeRuntime({}), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(worktreeSweepIsNotable({ ...quiet, idleWorktrees: null, retrySoon: false, orphanWorktrees: null })).toBe(false);
    for (const over of [{ hostsFailed: 2 }, { cursorUnsaved: 1 }]) {
      const summary = await sweepWorktrees({ runtime: fakeRuntime({ gateSweep: vi.fn(async () => swept(over)) }), reaper: REAPER, nowIso: NOW, dryRun: false });
      expect(decisionOfSummary(summary)).toMatchObject({ gateJobs: { removed: 0, capped: false, ...over } });
      expect(worktreeSweepIsNotable({ ...summary, idleWorktrees: null, retrySoon: false, orphanWorktrees: null })).toBe(true);
      const io = { stdout: vi.fn(), stderr: vi.fn() };
      expect(printWorktreeSummary({ ...quiet, idleWorktrees: null }, io as never)).toBe(0);
      expect(printWorktreeSummary({ ...summary, idleWorktrees: null }, io as never)).toBe(1);
    }
  });

  it('hands the lease check to the gate-job sweep, so it can stop before it removes', async () => {
    const gateSweep = vi.fn(async () => swept());
    const renew = vi.fn(async () => true);
    await sweepWorktrees({ runtime: fakeRuntime({ gateSweep }), reaper: REAPER, nowIso: NOW, dryRun: false, renew });
    expect(gateSweep).toHaveBeenCalledWith(expect.objectContaining({ keepGoing: renew }));
  });

  it('makes no gate-job call while the reaper is disabled', async () => {
    const gateSweep = vi.fn(async () => swept());
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ gateSweep }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(gateSweep).not.toHaveBeenCalled();
    expect(summary.gateJobs).toBeNull();
  });

  it('no gate-job sweep starts once the lease is gone', async () => {
    const gateSweep = vi.fn(async () => swept());
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ gateSweep }), reaper: REAPER, nowIso: NOW, dryRun: false, renew: async () => false });
    expect(gateSweep).not.toHaveBeenCalled();
    expect(summary.gateJobs).toBeNull();
  });
});

describe('sweepWorktrees', () => {
  it('releases terminal runs through the reap use case and never asks for a parked one', async () => {
    const reap = vi.fn(async () => reaped(['run-a', 'run-b'], ['run-c']));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
    });
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, archiveUncollected: true });
    expect(summary.runWorktrees).toMatchObject({ outcome: 'reaped', removed: 2, refused: 1, skipped: 1, capped: false });
    // A refused (dirty) worktree is kept and reported; it waits for the next hourly sweep.
    expect(summary.retrySoon).toBe(false);
  });

  it('bounds one sweep and reports the cap so the gate retries soon', async () => {
    const reap = vi.fn(async () => reaped(['r1', 'r2']));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
      maxRemovals: 2,
    });
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, archiveUncollected: true, maxRemovals: 2 });
    expect(summary.runWorktrees).toMatchObject({ capped: true });
    expect(summary.retrySoon).toBe(true);
  });

  it('a dry run turns every reaper repair off and removes nothing', async () => {
    const zombies = vi.fn(async () => ({
      outcome: 'completed',
      findings: [],
      attention: [],
      repairs: [],
      worktrees: [{ subject: 's', report: 'merged-worktree', evidence: 'merged-pr', sizeBytes: null }],
      unknown: [],
    }));
    const reap = vi.fn(async () => ({ ...reaped(['run-a']), dryRun: true }));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap, zombies }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: true,
    });
    expect(reap).toHaveBeenCalledWith({ dryRun: true, nowIso: NOW, archiveUncollected: true });
    for (const call of zombies.mock.calls as unknown as [{ policy: { repairs: object } }][]) {
      expect(call[0].policy.repairs).toEqual({});
    }
    expect(summary.idleWorktrees).toEqual({ projects: 2, reported: 2, repaired: 0, unknown: 0 });
  });

  it('skips the idle-worktree pass when the reaper is off', async () => {
    const zombies = vi.fn();
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ zombies }),
      reaper: { ...REAPER, enabled: false },
      nowIso: NOW,
      dryRun: false,
    });
    expect(zombies).not.toHaveBeenCalled();
    expect(summary.idleWorktrees).toBeNull();
  });

  it('is idempotent: a second sweep over already-released runs removes nothing', async () => {
    const reap = vi
      .fn()
      .mockResolvedValueOnce(reaped(['run-a']))
      .mockResolvedValueOnce({ ...reaped([]), alreadyRemoved: [{ runId: 'run-a' }] });
    const runtime = fakeRuntime({ reap });
    const first = await sweepWorktrees({ runtime, reaper: REAPER, nowIso: NOW, dryRun: false });
    const second = await sweepWorktrees({ runtime, reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(first.runWorktrees).toMatchObject({ removed: 1 });
    expect(second.runWorktrees).toMatchObject({ removed: 0, alreadyRemoved: 1 });
  });

  it('a throwing store is a summary, never a throw, and is retried soon', async () => {
    const reap = vi.fn(async () => {
      throw new Error('boom');
    });
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
    });
    expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: expect.stringMatching(/^sweep-threw:/) });
    expect(summary.retrySoon).toBe(true);
  });
});

describe('the idle-worktree pass counts its unknowns by reason code', () => {
  it('counts idle-worktree unknowns by reason code in summary and decision', async () => {
    let call = 0;
    const zombies = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return {
          outcome: 'completed',
          findings: [],
          attention: [],
          repairs: [],
          worktrees: [],
          unknown: [
            { subject: 'w1', reason: 'git-failed' },
            { subject: 'w2', reason: 'stat-failed' },
            { subject: 'w3', reason: 'git-failed' },
          ],
        };
      }
      throw new Error('boom');
    });
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ zombies }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
    });
    const idle = summary.idleWorktrees;
    if (idle === null || 'outcome' in idle) {
      throw new Error('expected the idle pass to have run');
    }
    expect(idle.unknown).toBe(4);
    expect(idle.unknownByCode).toEqual({ 'git-failed': 2, 'stat-failed': 1, 'reap-threw:Error': 1 });
    expect(Object.values(idle.unknownByCode ?? {}).reduce((sum, count) => sum + count, 0)).toBe(idle.unknown);
    const decision = decisionOfSummary(summary);
    if (decision.decision !== 'ran') {
      throw new Error(`expected a ran decision, got ${decision.decision}`);
    }
    expect(decision.idle).toEqual({ repaired: 0, unknown: 4, unknownByCode: { 'git-failed': 2, 'stat-failed': 1, 'reap-threw:Error': 1 } });
  });

  it('omits unknownByCode when idle-worktree sweep records zero unknowns', async () => {
    const zombies = vi.fn(async () => ({
      outcome: 'completed', findings: [], attention: [], repairs: [], worktrees: [], unknown: [],
    }));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ zombies }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
    });
    const idle = summary.idleWorktrees;
    if (idle === null || 'outcome' in idle) {
      throw new Error('expected the idle pass to have run');
    }
    expect(idle.unknown).toBe(0);
    expect(idle.unknownByCode).toBeUndefined();
    expect(summary.idleWorktrees).toStrictEqual({ projects: 2, reported: 0, repaired: 0, unknown: 0 });
    const decision = decisionOfSummary(summary);
    if (decision.decision !== 'ran') {
      throw new Error(`expected a ran decision, got ${decision.decision}`);
    }
    expect(decision.idle).toStrictEqual({ repaired: 0, unknown: 0 });
  });
});

describe('global bound and terminal detection', () => {
  it('the idle pass gets only what the terminal pass left of the cap, and is skipped at zero', async () => {
    const zombies = vi.fn(async () => ({
      outcome: 'completed', findings: [], attention: [], repairs: [], worktrees: [], unknown: [],
    }));
    const reap = vi.fn(async () => reaped(['a', 'b', 'c']));
    const s1 = await sweepWorktrees({ runtime: fakeRuntime({ reap, zombies }), reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 5 });
    const given = (zombies.mock.calls as unknown as [{ policy: { maxRemovalsPerPass: number } }][]).map((c) => c[0].policy.maxRemovalsPerPass);
    expect(given).toEqual([2, 2]);
    expect(s1.retrySoon).toBe(false);
    zombies.mockClear();
    const s2 = await sweepWorktrees({ runtime: fakeRuntime({ reap, zombies }), reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 3 });
    expect(zombies).not.toHaveBeenCalled();
    expect(s2.retrySoon).toBe(true);
  });

  it('repairs in one project reduce what the next project may remove', async () => {
    const zombies = vi.fn(async () => ({
      outcome: 'completed', findings: [], attention: [],
      repairs: [{ key: 'k', kind: 'merged-worktree', subject: 's', outcome: 'completed' }, { key: 'k2', kind: 'merged-worktree', subject: 't', outcome: 'completed' }],
      worktrees: [], unknown: [],
    }));
    const reap = vi.fn(async () => reaped([]));
    await sweepWorktrees({ runtime: fakeRuntime({ reap, zombies }), reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 2 });
    expect(zombies).toHaveBeenCalledTimes(1);
  });

  it('hands the deadline to the terminal-run reap too', async () => {
    const reap = vi.fn(async () => reaped([]));
    await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: NOW, dryRun: false, deadlineAtMs: 123 });
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, archiveUncollected: true, deadlineAtMs: 123 });
  });

  it('a sweep that ran into its deadline asks for an early retry', async () => {
    const s = await sweepWorktrees({ runtime: fakeRuntime({}), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false, deadlineAtMs: Date.now() - 1 });
    expect(s.retrySoon).toBe(true);
  });

  it('starts no project after the deadline', async () => {
    const zombies = vi.fn();
    const s = await sweepWorktrees({ runtime: fakeRuntime({ zombies }), reaper: REAPER, nowIso: NOW, dryRun: false, deadlineAtMs: Date.now() - 1 });
    expect(zombies).not.toHaveBeenCalled();
    expect(s.retrySoon).toBe(true);
  });

  it('every terminal lane-run state schedules a sweep; non-terminal states do not', async () => {
    const { LANE_RUN_TERMINAL_STATES } = await import('@fleet/work-execution');
    for (const state of LANE_RUN_TERMINAL_STATES) {
      for (const outcome of ['entered', 'repaired']) {
        expect(passReachedTerminal([{ outcome: 'advanced', steps: [{ outcome, state }] }])).toBe(true);
      }
    }
    expect(passReachedTerminal([{ outcome: 'advanced', steps: [{ outcome: 'entered', state: 'watching-ci' }] }])).toBe(false);
    expect(passReachedTerminal([{ outcome: 'skipped' }])).toBe(false);
  });
});

describe('detached start, repairs scope, call timeout, refused memo', () => {
  const done = (refusedRunIds: string[] = []) =>
    ({ dryRun: false, runWorktrees: { outcome: 'unknown', reason: 'x' }, idleWorktrees: null, retrySoon: false, refusedRunIds }) as never;

  it('start returns at once while the sweep is still running, and keeps one in flight', async () => {
    const gate = new WorktreeGcGate();
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onDone = vi.fn();
    const sweep = vi.fn(async () => {
      await slow;
      return done(['run-x']);
    });
    gate.start(0, 120_000, sweep, onDone);
    expect(onDone).not.toHaveBeenCalled();
    expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(false);
    gate.start(1, 120_000, sweep, onDone);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
    finish();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(true);
  });

  it('the next sweep is told to skip what the last one refused', async () => {
    const gate = new WorktreeGcGate();
    const seen: (readonly string[])[] = [];
    const sweep = async (_d: number, skip: readonly string[]) => {
      seen.push(skip);
      return done(['run-dirty']);
    };
    const runAndWait = (nowMs: number, work: typeof sweep): Promise<void> =>
      new Promise((resolve) => {
        gate.start(nowMs, 1_000, work, () => resolve());
      });
    await runAndWait(0, sweep);
    await runAndWait(WORKTREE_GC_INTERVAL_MS, sweep);
    await runAndWait(2 * WORKTREE_GC_INTERVAL_MS, async (_d, skip) => {
      seen.push(skip);
      return done([]);
    });
    expect(seen).toEqual([[], ['run-dirty'], ['run-dirty']]);
  });

  it('passes only the merged-worktree repair, never the other kinds', () => {
    const all = { ...REAPER, repairs: { ...REAPER.repairs, 'dead-attempt': true, 'stale-attention': true, 'orphan-session': true } };
    expect(reaperPolicyForSweep(all, false).repairs).toEqual({ 'merged-worktree': true });
    expect(reaperPolicyForSweep({ ...all, repairs: { ...all.repairs, 'merged-worktree': false } }, false).repairs).toEqual({});
  });

  it('a hanging profile list times out into unknown instead of hanging the sweep', async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime({});
      (runtime.coordination as unknown as { listProjectProfiles: unknown }).listProjectProfiles = {
        listProjectProfiles: () => new Promise(() => undefined),
      };
      const pending = sweepWorktrees({ runtime, reaper: REAPER, nowIso: NOW, dryRun: false });
      await vi.advanceTimersByTimeAsync(16_000);
      const summary = await pending;
      expect(summary.idleWorktrees).toMatchObject({ projects: 0, unknown: 1 });
      expect(summary.retrySoon).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hanging terminal-run reap times out instead of holding the sweep', async () => {
    vi.useFakeTimers();
    try {
      const reap = vi.fn(() => new Promise(() => undefined));
      const pending = sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: NOW, dryRun: false, deadlineAtMs: Date.now() + 1_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      const s = await pending;
      expect(s.runWorktrees).toEqual({ outcome: 'unknown', reason: expect.stringMatching(/^sweep-threw:/) });
      expect(s.idleWorktrees).toEqual({ outcome: 'skipped', reason: 'reap-unfinished' }); // no idle pass beside a reap that may still run
    } finally {
      vi.useRealTimers();
    }
  });

  it('a bounded dry run counts reported candidates against the global bound', async () => {
    const zombies = vi.fn(async () => ({
      outcome: 'completed', findings: [], attention: [], repairs: [], unknown: [],
      worktrees: [{ subject: 's', report: 'merged-worktree', evidence: 'merged-pr', sizeBytes: null }, { subject: 't', report: 'merged-worktree', evidence: 'merged-pr', sizeBytes: null }],
    }));
    await sweepWorktrees({ runtime: fakeRuntime({ reap: vi.fn(async () => ({ ...reaped([]), dryRun: true })), zombies }), reaper: REAPER, nowIso: NOW, dryRun: true, maxRemovals: 2 });
    expect(zombies).toHaveBeenCalledTimes(1);
  });

  it('a hung reap that timed out keeps the gate in flight until it settles', async () => {
    vi.useFakeTimers();
    try {
      let settle: () => void = () => undefined;
      const hung = new Promise((resolve) => {
        settle = () => resolve(reaped([]));
      });
      const reap = vi.fn(() => hung);
      const runtime = fakeRuntime({ reap });
      const gate = new WorktreeGcGate();
      const onDone = vi.fn();
      const sweep = (deadlineAtMs: number, _skip: readonly string[], hold: (p: Promise<unknown>) => void) =>
        sweepWorktrees({ runtime, reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false, deadlineAtMs, hold });
      gate.start(0, 1_000, sweep, onDone);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onDone).toHaveBeenCalled(); // the sweep gave up waiting
      expect(gate.due(WORKTREE_GC_INTERVAL_MS * 5, false)).toBe(false); // but the reap still runs
      gate.start(WORKTREE_GC_INTERVAL_MS * 5, 1_000, sweep, onDone);
      expect(reap).toHaveBeenCalledTimes(1); // no second sweep overlapped it
      settle();
      await vi.advanceTimersByTimeAsync(10);
      expect(gate.due(WORKTREE_GC_INTERVAL_MS * 5, false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards skipRunIds to the terminal-run reap and reports its refusals', async () => {
    const reap = vi.fn(async () => reaped([], ['run-dirty']));
    const s = await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false, skipRunIds: ['run-old'] });
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, archiveUncollected: true, skipRunIds: ['run-old'] });
    expect(s.refusedRunIds).toEqual(['run-dirty']);
  });
});

describe('driver log line', () => {
  it('stays quiet for an idle sweep and speaks for work or trouble', async () => {
    const quiet = await sweepWorktrees({ runtime: fakeRuntime({}), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(worktreeSweepIsNotable(quiet)).toBe(false);
    const worked = await sweepWorktrees({ runtime: fakeRuntime({ reap: vi.fn(async () => reaped(['a'])) }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(worktreeSweepIsNotable(worked)).toBe(true);
  });
});

describe('maybeSweepWorktrees driver mode', () => {
  const completed = { outcome: 'completed', halted: false, progressed: true, runs: [{ runId: 'r', outcome: 'advanced', steps: [{ outcome: 'entered', state: 'merged' }] }], attention: [] } as never;
  const io = { stdout: () => undefined, stderr: () => undefined };

  it('a dry-run driver never schedules a sweep, so no worktree is removed', async () => {
    const reap = vi.fn(async () => reaped(['run-a']));
    const zombies = vi.fn();
    const gate = new WorktreeGcGate();
    await maybeSweepWorktrees('dry-run', io, fakeRuntime({ reap, zombies }), {} as never, REAPER, gate, completed);
    expect(reap).not.toHaveBeenCalled();
    expect(zombies).not.toHaveBeenCalled();
    expect(gate.due(0, false)).toBe(true); // the gate was never started
    await Promise.resolve();
    expect(reap).not.toHaveBeenCalled();
    expect(zombies).not.toHaveBeenCalled();
    expect(gate.due(0, false)).toBe(true);
  });

  it('a live driver starts the sweep detached after a terminal transition', async () => {
    const reap = vi.fn(async () => reaped([]));
    await maybeSweepWorktrees('live', io, fakeRuntime({ reap }), {} as never, { ...REAPER, enabled: false }, new WorktreeGcGate(), completed);
    await vi.waitFor(() => expect(reap).toHaveBeenCalledTimes(1), { timeout: 4_000 });
  });
});

describe('automatic sweep halt gate', () => {
  const completed = { outcome: 'completed', halted: false, progressed: true, runs: [{ runId: 'r', outcome: 'advanced', steps: [{ outcome: 'entered', state: 'merged' }] }], attention: [] } as never;
  const clearHalt = { read: async () => ({ state: 'clear', record: null }) };
  const clearKillall = { read: async () => ({ state: 'clear' }) };

  async function liveSweep(runtime: FleetCliRuntime): Promise<string[]> {
    const lines: string[] = [];
    const io = { stdout: () => undefined, stderr: (text: string) => { lines.push(text); } };
    const gate = new WorktreeGcGate();
    await maybeSweepWorktrees('live', io, runtime, {} as never, REAPER, gate, completed);
    await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0), { timeout: 4_000 });
    return lines;
  }

  it('removes nothing and logs halted under a conductor halt', async () => {
    const reap = vi.fn(async () => reaped(['run-a']));
    const zombies = vi.fn();
    const gateSweep = vi.fn(async () => swept());
    const lines = await liveSweep(fakeRuntime({ reap, zombies, gateSweep, halt: { read: async () => ({ state: 'halted', record: null }) } }));
    expect(reap).not.toHaveBeenCalled();
    expect(zombies).not.toHaveBeenCalled();
    expect(gateSweep).not.toHaveBeenCalled();
    expect(lines.map((line) => JSON.parse(line))).toContainEqual({ worktreeGc: { decision: 'skipped', reason: 'halted' } });
  });

  it('removes nothing and reports halted under a kill-all halt', async () => {
    const reap = vi.fn(async () => reaped(['run-a']));
    const runtime = fakeRuntime({ reap, halt: clearHalt, killallHalt: { read: async () => ({ state: 'halted' }) } });
    const summary = await sweepWorktrees({
      runtime, reaper: REAPER, nowIso: NOW, dryRun: false,
      checkHalt: () => readSweepHaltStatus(runtime.conductor.halt, runtime.conductor.killallHalt, types.isProxy),
    });
    expect(reap).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ runWorktrees: { outcome: 'refused', reason: 'halted' }, idleWorktrees: null, orphanWorktrees: null, gateJobs: null, retrySoon: false });
  });

  it.each([
    ['a throwing conductor read', { read: async () => { throw new Error('x'); } }, clearKillall],
    ['an unreadable conductor state', { read: async () => ({ state: 'unreadable' }) }, clearKillall],
    ['an unreadable kill-all state', clearHalt, { read: async () => ({ state: 'unreadable' }) }],
    ['an absent conductor port', undefined, clearKillall],
    ['an absent kill-all port', clearHalt, undefined],
  ])('removes nothing and logs halt-unreadable for %s', async (_name, halt, killallHalt) => {
    const reap = vi.fn(async () => reaped(['run-a']));
    const zombies = vi.fn();
    const lines = await liveSweep(fakeRuntime({ reap, zombies, halt, killallHalt }));
    expect(reap).not.toHaveBeenCalled();
    expect(zombies).not.toHaveBeenCalled();
    expect(lines.map((line) => JSON.parse(line))).toContainEqual({ worktreeGc: { decision: 'skipped', reason: 'halt-unreadable' } });
    const runtime = fakeRuntime({ reap, halt, killallHalt });
    const summary = await sweepWorktrees({
      runtime, reaper: REAPER, nowIso: NOW, dryRun: false,
      checkHalt: () => readSweepHaltStatus(runtime.conductor.halt, runtime.conductor.killallHalt, types.isProxy),
    });
    expect(summary).toMatchObject({ runWorktrees: { outcome: 'unknown', reason: 'halt-unreadable' }, retrySoon: true });
  });

  it('maps a throwing halt check to halt-unreadable', async () => {
    const reap = vi.fn(async () => reaped(['run-a']));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: NOW, dryRun: false,
      checkHalt: async () => { throw new Error('boom'); },
    });
    expect(reap).not.toHaveBeenCalled();
    expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: 'halt-unreadable' });
  });

  it('removes nothing when the halt is set after the pass started', async () => {
    const reap = vi.fn(async () => reaped(['run-a']));
    let halted = false;
    const halt = { read: async () => (halted ? { state: 'halted', record: null } : { state: 'clear', record: null }) };
    const runtime = fakeRuntime({ reap, halt });
    const lines: string[] = [];
    const io = { stdout: () => undefined, stderr: (text: string) => { lines.push(text); } };
    const gate = new WorktreeGcGate();
    const maybe = maybeSweepWorktrees('live', io, runtime, {} as never, REAPER, gate, completed);
    halted = true; // set between scheduling and the sweep's own halt read
    await maybe;
    await vi.waitFor(
      () => expect(lines.map((line) => JSON.parse(line))).toContainEqual({ worktreeGc: { decision: 'skipped', reason: 'halted' } }),
      { timeout: 4_000 },
    );
    expect(reap).not.toHaveBeenCalled();
  });

  it('sweeps as before when both halts are clear', async () => {
    const reap = vi.fn(async () => reaped([]));
    const lines = await liveSweep(fakeRuntime({ reap }));
    expect(reap).toHaveBeenCalledTimes(1);
    expect(lines.join('')).not.toContain('halt');
  });
});

describe('reaperPolicyForSweep', () => {
  it('carries the retention and bounds and drops repairs on a dry run', () => {
    expect(reaperPolicyForSweep(REAPER, false).repairs).toEqual({ 'merged-worktree': true });
    expect(reaperPolicyForSweep(REAPER, true).repairs).toEqual({});
    expect(reaperPolicyForSweep(REAPER, false)).toMatchObject({ retentionHours: 168, maxRemovalsPerPass: 10 });
  });
});

describe('WorktreeGcGate', () => {
  const summary = (retrySoon: boolean) =>
    ({ dryRun: false, runWorktrees: { outcome: 'unknown', reason: 'x' }, idleWorktrees: null, retrySoon, refusedRunIds: [] }) as never;

  it('runs at most once an hour', async () => {
    const gate = new WorktreeGcGate();
    expect(gate.due(1_000, false)).toBe(true);
    await gate.run(1_000, 1_000, async () => summary(false));
    expect(gate.due(1_000 + WORKTREE_GC_INTERVAL_MS - 1, false)).toBe(false);
    expect(gate.due(1_000 + WORKTREE_GC_INTERVAL_MS, false)).toBe(true);
  });

  it('a terminal transition shortens the wait to the spacing, not to zero', async () => {
    const gate = new WorktreeGcGate();
    await gate.run(0, 1_000, async () => summary(false));
    expect(gate.due(60_000, true)).toBe(false);
    expect(gate.due(10 * 60_000, true)).toBe(true);
  });

  it('a capped or failed sweep is retried after ten minutes', async () => {
    const gate = new WorktreeGcGate();
    await gate.run(0, 1_000, async () => summary(true));
    expect(gate.due(9 * 60_000, false)).toBe(false);
    expect(gate.due(10 * 60_000, false)).toBe(true);
  });

  it('never overlaps and never blocks past the deadline', async () => {
    const gate = new WorktreeGcGate();
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = await gate.run(0, 5, async () => {
      await slow;
      return summary(false);
    });
    expect(result).toBeNull();
    expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(false); // still in flight
    expect(await gate.run(1, 5, async () => summary(false))).toBeNull();
    release();
    await vi.waitFor(() => expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(true));
  });

  it('a synchronously throwing sweep callback frees the gate', async () => {
    const gate = new WorktreeGcGate();
    await expect(gate.run(0, 1_000, (() => { throw new Error('sync'); }) as never)).resolves.toBeNull();
    expect(gate.due(10 * 60_000, false)).toBe(true);
  });

  it('a throwing sweep does not throw out of the gate', async () => {
    const gate = new WorktreeGcGate();
    await expect(
      gate.run(0, 1_000, async () => {
        throw new Error('boom');
      }),
    ).resolves.toBeNull();
    expect(gate.due(10 * 60_000, false)).toBe(true);
  });
});

describe('GC1: the cause of a throw is surfaced', () => {
  it('names a timeout and an error class, never the message', async () => {
    const boom = await sweepWorktrees({ runtime: fakeRuntime({ reap: vi.fn(async () => { throw new TypeError('/secret/path'); }) }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(boom.runWorktrees).toEqual({ outcome: 'unknown', reason: 'sweep-threw:TypeError' });
    expect(sweepErrorCode(new Error('worktree gc call timed out'))).toBe('timeout');
    expect(sweepErrorCode('x')).toBe('non-error');
  });
  it('honours the removal cap', async () => {
    const reap = vi.fn(async () => reaped(['a', 'b']));
    await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false, maxRemovals: 20 });
    expect(reap).toHaveBeenCalledWith(expect.objectContaining({ maxRemovals: 20 }));
  });
});

describe('GC1: schedule persistence and one log line per decision', () => {
  const completed = { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never;
  const memoryStore = () => {
    type Sched = { nextDueMs: number; lastRunMs: number; runningUntilMs: number; ownerToken: string };
    let saved: Sched | null = null;
    let chain: Promise<unknown> = Promise.resolve();
    return {
      load: () => saved,
      save: (s: Sched) => { saved = s; },
      // serialised, like the file lock
      update: <T,>(decide: (c: Sched | null) => { next: Sched | null; result: T }) => {
        const run = chain.then(() => { const d = decide(saved); if (d.next !== null) { saved = d.next; } return d.result; });
        chain = run.catch(() => undefined);
        return run;
      },
    };
  };
  const lines = (): { io: { stdout: () => void; stderr: (t: string) => void }; out: string[] } => {
    const out: string[] = [];
    return { io: { stdout: () => undefined, stderr: (t: string) => { out.push(t.trim()); } }, out };
  };
  const options = (iso: string) => ({ now: () => iso }) as never;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('a fresh process (new gate, same store) honours the hour already waited', async () => {
    const store = memoryStore();
    const reap = vi.fn(async () => reaped(['a']));
    const first = lines();
    await maybeSweepWorktrees('live', first.io, fakeRuntime({ reap }), options('2026-12-02T00:00:00.000Z'), { ...REAPER, enabled: false }, new WorktreeGcGate(undefined, undefined, undefined, store), completed);
    await settle();
    expect(reap).toHaveBeenCalledTimes(1);
    const second = lines();
    await maybeSweepWorktrees('live', second.io, fakeRuntime({ reap }), options('2026-12-02T00:00:00.000Z'), { ...REAPER, enabled: false }, new WorktreeGcGate(undefined, undefined, undefined, store), completed);
    await settle();
    expect(reap).toHaveBeenCalledTimes(1);
    expect(second.out).toEqual([JSON.stringify({ worktreeGc: { decision: 'skipped', reason: 'not-due' } })]);
  });

  it('logs the counts of a sweep that ran', async () => {
    const { io, out } = lines();
    await maybeSweepWorktrees('live', io, fakeRuntime({ reap: vi.fn(async () => reaped(['a', 'b'], ['c'])) }), options('2026-12-02T00:00:00.000Z'), { ...REAPER, enabled: false }, new WorktreeGcGate(), completed);
    await settle();
    expect(out).toEqual([
      JSON.stringify({ worktreeGc: { decision: 'ran', removed: 2, alreadyRemoved: 0, skipped: 1, refused: 1, capped: false, idle: 'disabled', refusedByCode: { dirty: 1 }, skippedByReason: { 'run-not-terminal': 1 }, memoSkipped: 0, gateJobs: 'not-run' } }),
    ]);
  });

  it('the driver gc log line carries alreadyRemoved 670 when removed is 0, and still carries refusedByCode and skippedByReason', async () => {
    const { io, out } = lines();
    const result = {
      ...reaped([]),
      removed: [],
      refused: [],
      skipped: [{ runId: 'run-parked', reason: 'attempt-uncollected' }],
      alreadyRemoved: Array.from({ length: 670 }, (_, i) => ({ runId: `run-${i}` })),
    };
    await maybeSweepWorktrees('live', io, fakeRuntime({ reap: vi.fn(async () => result) }), options('2026-12-02T00:00:00.000Z'), { ...REAPER, enabled: false }, new WorktreeGcGate(), completed);
    await settle();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0] as string)).toEqual({
      worktreeGc: { decision: 'ran', removed: 0, alreadyRemoved: 670, skipped: 1, refused: 0, capped: false, idle: 'disabled', refusedByCode: {}, skippedByReason: { 'attempt-uncollected': 1 }, memoSkipped: 0, gateJobs: 'not-run' },
    });
  });

  it('logs a dry-run skip, an in-flight skip and a deadline', async () => {
    const dry = lines();
    await maybeSweepWorktrees('dry-run', dry.io, fakeRuntime({}), options('2026-12-02T00:00:00.000Z'), REAPER, new WorktreeGcGate(), completed);
    expect(dry.out).toEqual([JSON.stringify({ worktreeGc: { decision: 'skipped', reason: 'dry-run' } })]);

    const gate = new WorktreeGcGate(0, 0, 0);
    gate.start(0, 1_000, () => new Promise(() => undefined), () => undefined);
    expect(gate.notDueReason(1, false)).toBe('lock');

    const deadlineGate = new WorktreeGcGate();
    expect(await deadlineGate.run(0, 20, () => new Promise(() => undefined))).toBeNull();
    expect(decisionOfSummary(null)).toEqual({ decision: 'deadline' });
  });

  it('decisionOfSummary says deadline for no summary and the reason for a refused reap', () => {
    expect(decisionOfSummary(null)).toEqual({ decision: 'deadline' });
    expect(
      decisionOfSummary({ dryRun: false, runWorktrees: { outcome: 'unknown', reason: 'store-unreadable' }, idleWorktrees: null, gateJobs: null, retrySoon: true, refusedRunIds: [] }),
    ).toMatchObject({ decision: 'ran', problem: 'store-unreadable' });
  });

  it('decisionOfSummary omits alreadyRemoved for a null summary and for a reap that did not run', () => {
    const deadline = decisionOfSummary(null);
    expect(deadline).toEqual({ decision: 'deadline' });
    expect(Object.hasOwn(deadline, 'alreadyRemoved')).toBe(false);
    const decision = decisionOfSummary({ dryRun: false, runWorktrees: { outcome: 'unknown', reason: 'store-unreadable' }, idleWorktrees: null, gateJobs: null, retrySoon: true, refusedRunIds: [] });
    expect(decision).toMatchObject({ decision: 'ran', problem: 'store-unreadable', removed: 0 });
    expect(Object.hasOwn(decision, 'alreadyRemoved')).toBe(false);
  });

  it('a sweep that hit its deadline is retried at the retry spacing, saved for the next process', async () => {
    const store = memoryStore();
    const gate = new WorktreeGcGate(60_000, 10_000, 5_000, store);
    expect(await gate.run(1_000, 20, () => new Promise(() => undefined))).toBeNull();
    expect(store.load()).toEqual({ nextDueMs: 6_000, lastRunMs: 1_000, runningUntilMs: 0, ownerToken: '' });
    expect(new WorktreeGcGate(60_000, 10_000, 5_000, store).due(6_000, false)).toBe(true);
    expect(new WorktreeGcGate(60_000, 10_000, 5_000, store).due(5_999, false)).toBe(false);
  });

  it('the file store round-trips and treats a missing file as never swept and a corrupt one as unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      expect(store.load()).toBeNull();
      store.save({ nextDueMs: 5, lastRunMs: 3, runningUntilMs: 9, ownerToken: 'o' });
      expect(fileWorktreeGcScheduleStore(dir).load()).toEqual({ nextDueMs: 5, lastRunMs: 3, runningUntilMs: 9, ownerToken: 'o' });
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), '{nope');
      expect(() => store.load()).toThrow(WorktreeGcStateUnreadableError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GC1: one claim across concurrent processes', () => {
  it('two real processes racing for one due sweep: exactly one wins, the other sees the lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-race-'));
    try {
      const a = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      const b = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      const answers = await Promise.all([a.claim(1_000, false, 60_000), b.claim(1_000, false, 60_000)]);
      expect(answers.filter((answer) => answer === null)).toHaveLength(1);
      expect(answers.filter((answer) => answer === 'lock')).toHaveLength(1);
      // after the lease ends and the interval passes, the schedule is claimable again
      await a.release();
      await b.release();
      expect(await new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir)).claim(1_000 + WORKTREE_GC_INTERVAL_MS, false, 1)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a manual (forced) claim ignores the hour but never a live lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-force-'));
    try {
      const driver = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      const manual = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await driver.claim(1_000, false, 5_000)).toBeNull();
      expect(await manual.claim(2_000, false, 5_000, true)).toBe('lock');
      await driver.release();
      expect(await manual.claim(2_000, false, 5_000, true)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a pass with nothing due spends no sweep time and logs not-due', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-idle-'));
    try {
      const completed = { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never;
      const reap = vi.fn(async () => reaped([]));
      const store = fileWorktreeGcScheduleStore(dir);
      await new WorktreeGcGate(undefined, undefined, undefined, store).claim(Date.parse('2026-12-02T00:00:00.000Z') - 1_000, false, 1_000);
      const out: string[] = [];
      await maybeSweepWorktrees('live', { stdout: () => undefined, stderr: (t: string) => { out.push(t.trim()); } }, fakeRuntime({ reap }), { now: () => '2026-12-02T00:00:00.000Z' } as never, REAPER, new WorktreeGcGate(undefined, undefined, undefined, store), completed);
      expect(reap).not.toHaveBeenCalled();
      expect(out).toEqual([JSON.stringify({ worktreeGc: { decision: 'skipped', reason: 'not-due' } })]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says not-run, not disabled, when an enabled reaper left the idle pass out', () => {
    const summary = { dryRun: false, runWorktrees: { outcome: 'reaped', removed: 20, alreadyRemoved: 0, refused: 0, skipped: 0, journalFailed: 0, capped: true }, idleWorktrees: null, retrySoon: true, refusedRunIds: [] } as never;
    expect(decisionOfSummary(summary, true)).toMatchObject({ idle: 'not-run' });
    expect(decisionOfSummary(summary, false)).toMatchObject({ idle: 'disabled' });
  });

  it('a late release by an old owner never erases a newer lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-cas-'));
    try {
      const old = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      const next = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await old.claim(1_000, false, 100)).toBeNull();
      expect(await next.claim(5_000, false, 60_000, true)).toBeNull(); // the old lease expired
      await old.release();
      const stored = fileWorktreeGcScheduleStore(dir).load();
      expect(stored?.runningUntilMs).toBe(65_000);
      expect(await old.renew(6_000, 1_000)).toBe(false);
      expect(await next.renew(6_000, 1_000)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a sweep whose lease is gone removes nothing', async () => {
    const reap = vi.fn(async () => reaped(['a']));
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: NOW, dryRun: false, renew: async () => false });
    expect(reap).not.toHaveBeenCalled();
    expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: 'lease-lost' });
  });

  it('an unwritable schedule fails the claim: no sweep, and the log says state-unwritable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-ro-'));
    try {
      chmodSync(dir, 0o500); // readable and empty (never swept), but nothing can be created in it
      const store = fileWorktreeGcScheduleStore(dir);
      const reap = vi.fn(async () => reaped([]));
      const out: string[] = [];
      await maybeSweepWorktrees('live', { stdout: () => undefined, stderr: (t: string) => { out.push(t.trim()); } }, fakeRuntime({ reap }), { now: () => NOW } as never, REAPER, new WorktreeGcGate(undefined, undefined, undefined, store), { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never);
      expect(reap).not.toHaveBeenCalled();
      expect(out[0]).toContain('state-unwritable');
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Needs the built output (children cannot load .ts); the gate builds first.
  it.skipIf(!existsSync(fileURLToPath(new URL('../../dist/conductor-worktree-gc.js', import.meta.url))))('two node child processes racing on one state file: exactly one claim wins', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-proc-'));
    try {
      const { execFile } = await import('node:child_process');
      const here = fileURLToPath(new URL('../../dist/conductor-worktree-gc.js', import.meta.url));
      const code = `const {WorktreeGcGate}=await import(${JSON.stringify(here)});const {fileWorktreeGcScheduleStore}=await import(${JSON.stringify(here.replace('conductor-worktree-gc.js', 'conductor-worktree-gc-state.js'))});const g=new WorktreeGcGate(undefined,undefined,undefined,fileWorktreeGcScheduleStore(${JSON.stringify(dir)}));console.log(String(await g.claim(1000,false,60000)));`;
      const child = () => new Promise<string>((resolve, reject) => {
        execFile(process.execPath, ['--input-type=module', '-e', code], (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
      });
      const answers = await Promise.all([child(), child()]);
      expect(answers.sort()).toEqual(['lock', 'null']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('a corrupt or unreadable schedule sweeps nothing and says state-unreadable (fail closed)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-corrupt-'));
    try {
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), '{"runningUntilMs": "live"');
      const reap = vi.fn(async () => reaped([]));
      const out: string[] = [];
      await maybeSweepWorktrees('live', { stdout: () => undefined, stderr: (t: string) => { out.push(t.trim()); } }, fakeRuntime({ reap }), { now: () => NOW } as never, REAPER, new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir)), { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never);
      expect(reap).not.toHaveBeenCalled();
      expect(out[0]).toContain('state-unreadable');
      rmSync(join(dir, WORKTREE_GC_STATE_FILE));
      expect(await new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir)).claim(1, false, 1)).toBeNull(); // ENOENT = never swept
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a manual sweep renews its lease before every batch and stops when the lease is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-batches-'));
    try {
      const reap = vi.fn(async () => ({ ...reaped(new Array(20).fill(0).map((_, i) => `r${i}`)), nextCursor: 'more' }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      const t = Date.parse(NOW);
      expect(await gate.claim(t, false, 135_000, true)).toBeNull();
      const renew = vi.spyOn(gate, 'renew');
      // the second renewal fails: the lease is gone, so only one batch runs
      renew.mockResolvedValueOnce(true).mockResolvedValue(false);
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: () => NOW, gate });
      expect(renew).toHaveBeenCalledTimes(2);
      expect(reap).toHaveBeenCalledTimes(1);
      expect(summary.runWorktrees).toMatchObject({ outcome: 'reaped', removed: 20 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a manual sweep keeps the release pass of its first batch, including a journal-failed run, across the batches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcpark1d-batches-'));
    try {
      let page = 0;
      const reap = vi.fn(async () => ({ ...reaped([]), nextCursor: page++ === 0 ? 'more' : null }));
      const release = vi.fn(async () =>
        released({ refused: [{ runId: 'run-a', reason: 'journal-failed', branchName: 'fleet/run-a', patchPath: '/srv/wt/a.park.patch' }] }),
      );
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap, release }), reaper: RELEASE_ON, nowIso: () => NOW, gate });
      expect(reap).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledTimes(1);
      expect(summary.parkedRelease).toMatchObject({
        outcome: 'completed',
        journalFailed: 1,
        journalFailedRuns: [{ runId: 'run-a', branchName: 'fleet/run-a', patchPath: '/srv/wt/a.park.patch' }],
      });
      expect(summary.retrySoon).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a manual sweep of several batches sweeps the gate-job directories once, and keeps its capped flag', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gategc-batches-'));
    try {
      let page = 0;
      const reap = vi.fn(async () => ({ ...reaped([]), nextCursor: page++ === 0 ? 'more' : null }));
      const gateSweep = vi.fn(async () => swept({ removed: 200, capped: true }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap, gateSweep }), reaper: REAPER, nowIso: () => NOW, gate });
      expect(reap).toHaveBeenCalledTimes(2);
      expect(gateSweep).toHaveBeenCalledTimes(1);
      // The command removes far more than a driver pass (200), so a backlog larger than a day's new folders clears.
      expect(gateSweep).toHaveBeenCalledWith(expect.objectContaining({ maxRemovals: 5_000, dryRun: false }));
      expect(summary.gateJobs).toMatchObject({ outcome: 'swept', removed: 200, capped: true });
      expect(summary.retrySoon).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a stale gate that no longer owns the schedule writes nothing, even over an empty owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-stale-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const old = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await old.claim(1_000, false, 10)).toBeNull();
      await old.release();
      const newer = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await newer.claim(9_000_000, false, 10)).toBeNull();
      await newer.release();
      const before = store.load();
      expect(await old.run(5_000, 5, () => new Promise(() => undefined))).toBeNull(); // a late run by the old gate
      expect(store.load()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The shared lock reads the boot id from /proc; the dead-holder paths are judged only on Linux.
  const linuxOnly = process.platform !== 'linux';
  const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

  /** The pid of a child that has already exited and been reaped (retried once on reuse). */
  function reapedPid(): number {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pid = spawnSync(process.execPath, ['-e', '']).pid;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as { code?: string }).code === 'ESRCH') {
          return pid;
        }
      }
    }
    throw new Error('no reaped pid available');
  }

  /** A well-formed token of the current format. */
  function jsonToken(opts: { pid: number; host?: string; bootId?: string; time?: number }): string {
    return JSON.stringify({
      pid: opts.pid,
      nonce: randomBytes(8).toString('hex'),
      time: opts.time ?? Date.now(),
      host: opts.host ?? lockHostTag(),
      bootId: opts.bootId ?? (existsSync(BOOT_ID_FILE) ? readFileSync(BOOT_ID_FILE, 'utf8').trim() : 'x'),
    });
  }

  /** A token of the previous cli version: `<pid>-<16 hex>-<epoch ms>[-<host>]`. */
  function legacyToken(pid: number, host?: string): string {
    return `${pid}-${randomBytes(8).toString('hex')}-${Date.now()}${host !== undefined ? `-${host}` : ''}`;
  }

  function newStore(prefix: string) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const store = fileWorktreeGcScheduleStore(dir);
    const lock = join(dir, `${WORKTREE_GC_STATE_FILE}.lock`);
    return { dir, store, lock };
  }

  const decideRun = () => ({ next: { nextDueMs: 5, lastRunMs: 5, runningUntilMs: 0, ownerToken: '' }, result: 'ran' as const });

  async function refusedWith(store: ReturnType<typeof newStore>['store']) {
    return await store.update(decideRun).then(
      () => null,
      (error: unknown) => error,
    );
  }

  /** The lock keeps its bytes, and no guard or takeover record appears. */
  function expectUntouched(lock: string, bytes: string) {
    expect(readFileSync(lock, 'utf8')).toBe(bytes);
    expect(existsSync(`${lock}.takeover`)).toBe(false);
    expect(existsSync(`${lock}.takeovers.jsonl`)).toBe(false);
  }

  it.skipIf(linuxOnly)('writes through an exclusive temp name and takes over a lock whose holder is dead', async () => {
    const { dir, store, lock } = newStore('gc1-lock-');
    try {
      store.save({ nextDueMs: 1, lastRunMs: 1, runningUntilMs: 0, ownerToken: '' });
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]); // renamed away, none left behind
      writeFileSync(lock, jsonToken({ pid: reapedPid() }));
      expect(await store.update(decideRun)).toBe('ran');
      expect(store.load()?.nextDueMs).toBe(5);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(`${lock}.takeover`)).toBe(false);
      const records = readFileSync(`${lock}.takeovers.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { reason: string; format: string });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ reason: 'dead-pid', format: 'json' });
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(await new WorktreeGcGate(undefined, undefined, undefined, newStore('gc1-lock2-').store).claim(10, false, 1, true)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(linuxOnly)('takes over a dead holder written by the previous version with this host tag', async () => {
    const { dir, store, lock } = newStore('gc1-legacy-');
    try {
      writeFileSync(lock, legacyToken(reapedPid(), lockHostTag()));
      expect(await store.update(decideRun)).toBe('ran');
      expect(existsSync(lock)).toBe(false);
      const record = JSON.parse(readFileSync(`${lock}.takeovers.jsonl`, 'utf8').trim()) as { format: string };
      expect(record.format).toBe('legacy-host');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(linuxOnly)('takes over a lock from an earlier boot even when its pid is alive', async () => {
    const { dir, store, lock } = newStore('gc1-boot-');
    try {
      writeFileSync(lock, jsonToken({ pid: process.pid, bootId: 'a-different-boot' }));
      expect(await store.update(decideRun)).toBe('ran');
      const record = JSON.parse(readFileSync(`${lock}.takeovers.jsonl`, 'utf8').trim()) as { reason: string };
      expect(record.reason).toBe('earlier-boot');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(linuxOnly)('refuses a live holder, another host, and unattributed, empty or junk locks, leaving the bytes alone', async () => {
    const rows: Array<[string, string, string]> = [
      ['live holder', jsonToken({ pid: process.pid }), 'live-holder'],
      ['another host', jsonToken({ pid: reapedPid(), host: 'some.other.host' }), 'other-host'],
      ['no host part', legacyToken(reapedPid()), 'unattributed-legacy'],
      ['empty', '', 'empty-lock'],
      ['junk', 'not-a-token', 'malformed-lock'],
      ['a megabyte of junk', 'x'.repeat(1024 * 1024), 'malformed-lock'],
    ];
    for (const [label, bytes, reason] of rows) {
      const { dir, store, lock } = newStore('gc1-refuse-');
      try {
        writeFileSync(lock, bytes);
        const error = await refusedWith(store);
        expect(error, label).toBeInstanceOf(FileLockTimeoutError);
        expect((error as FileLockTimeoutError).reason, label).toBe(reason);
        expectUntouched(lock, bytes);
        expect(store.load(), label).toBeNull(); // fn never ran
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it.skipIf(linuxOnly)('a token written now is JSON naming this process, this host and this boot, and is gone after the call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc1-host-'));
    try {
      const lock = join(dir, 'x.lock');
      let seen = '';
      await withFileLock(lock, () => { seen = readFileSync(lock, 'utf8'); });
      const token = JSON.parse(seen) as { pid: number; host: string; nonce: string; time: unknown; bootId: unknown };
      expect(token.pid).toBe(process.pid);
      expect(token.host).toBe(lockHostTag());
      expect(token.nonce).toMatch(/^[0-9a-f]{16}$/);
      expect(typeof token.time).toBe('number');
      expect(typeof token.bootId === 'string' && token.bootId.length > 0).toBe(true);
      expect(existsSync(lock)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Inverts the earlier guard test: a crashed contender's guard used to be cleared by the next
  // contender; the shared lock reports an old guard and leaves it for the operator.
  it.skipIf(linuxOnly)('a young takeover guard blocks a takeover and is never removed by the contender', async () => {
    const { dir, store, lock } = newStore('gc1-young-');
    try {
      const bytes = jsonToken({ pid: reapedPid() });
      const guard = `${lock}.takeover`;
      writeFileSync(lock, bytes);
      writeFileSync(guard, `${process.pid}-live`);
      const error = await refusedWith(store);
      expect(error).toBeInstanceOf(FileLockTimeoutError);
      expect((error as FileLockTimeoutError).reason).toBeUndefined(); // a young guard is no refusal
      expect(readFileSync(lock, 'utf8')).toBe(bytes);
      expect(readFileSync(guard, 'utf8')).toBe(`${process.pid}-live`);
      expect(existsSync(`${lock}.takeovers.jsonl`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(linuxOnly)('a stale takeover guard makes claim answer lock and leaves both files', async () => {
    const { dir, store, lock } = newStore('gc1-stale-');
    try {
      const bytes = jsonToken({ pid: reapedPid() });
      const guard = `${lock}.takeover`;
      const guardBytes = `${reapedPid()}-${randomBytes(8).toString('hex')}`;
      writeFileSync(lock, bytes);
      writeFileSync(guard, guardBytes);
      const old = new Date(Date.now() - 60_000);
      utimesSync(guard, old, old);
      const error = await refusedWith(store);
      expect(error).toBeInstanceOf(FileLockTimeoutError);
      expect((error as FileLockTimeoutError).reason).toBe('stale-takeover-guard');
      expect(await new WorktreeGcGate(undefined, undefined, undefined, store).claim(10, false, 1, true)).toBe('lock');
      expect(readFileSync(lock, 'utf8')).toBe(bytes);
      expect(readFileSync(guard, 'utf8')).toBe(guardBytes);
      expect(existsSync(`${lock}.takeovers.jsonl`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(linuxOnly)('a stale guard that the operator removed lets the next claim take the lock', async () => {
    const { dir, store, lock } = newStore('gc1-stale-lock-');
    try {
      writeFileSync(lock, jsonToken({ pid: reapedPid() }));
      writeFileSync(`${lock}.takeover`, `${reapedPid()}-old`);
      const old = new Date(Date.now() - 60_000);
      utimesSync(`${lock}.takeover`, old, old);
      expect(((await refusedWith(store)) as FileLockTimeoutError).reason).toBe('stale-takeover-guard');
      rmSync(`${lock}.takeover`); // the documented manual step, after confirming the guard's pid is gone
      expect(await store.update(decideRun)).toBe('ran');
      expect(existsSync(lock)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(linuxOnly)('two contenders on one dead lock both complete and leave exactly one takeover record', async () => {
    const { dir, store, lock } = newStore('gc1-contend-');
    try {
      writeFileSync(lock, jsonToken({ pid: reapedPid() }));
      const run = () => store.update((current) => ({ next: current ?? { nextDueMs: 1, lastRunMs: 1, runningUntilMs: 0, ownerToken: '' }, result: 'ran' as const }));
      expect(await Promise.all([run(), run()])).toEqual(['ran', 'ran']);
      expect(readFileSync(`${lock}.takeovers.jsonl`, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(`${lock}.takeover`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// GCU1: the scan resumes where it stopped, the idle pass keeps its own share of the budget,
// and refusals are counted by code.
describe('GCU1: cursor, budget split and refusal counts', () => {
  const page = (opts: { alreadyRemoved?: number; removed?: number; refused?: string[]; nextCursor?: string | null }) => ({
    ...reaped(Array.from({ length: opts.removed ?? 0 }, (_, i) => `r${i}`), opts.refused ?? []),
    alreadyRemoved: Array.from({ length: opts.alreadyRemoved ?? 0 }, (_, i) => ({ runId: `g${i}` })),
    ...(opts.nextCursor !== undefined ? { nextCursor: opts.nextCursor } : {}),
  });
  const tmp = (): string => mkdtempSync(join(tmpdir(), 'gcu1-'));

  it('a manual sweep walks past hundreds of already-gone runs (batches with removed: 0) to reach the present ones', async () => {
    const dir = tmp();
    try {
      // 700 gone runs in 5 pages of 140, then the 50 present runs removed in one last page.
      const pages = [
        ...[1, 2, 3, 4, 5].map((n) => page({ alreadyRemoved: 140, nextCursor: `c${n}` })),
        page({ removed: 20, alreadyRemoved: 0, nextCursor: 'c6' }),
        page({ removed: 20, nextCursor: 'c7' }),
        page({ removed: 10, nextCursor: null }),
      ];
      const reap = vi.fn(async () => pages.shift() ?? page({ nextCursor: null }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: () => NOW, gate });
      expect(reap).toHaveBeenCalledTimes(8);
      expect(reap.mock.calls.map((c) => (c as unknown as [{ cursor?: string }])[0].cursor)).toEqual([undefined, 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
      expect(summary.runWorktrees).toMatchObject({ outcome: 'reaped', removed: 50, alreadyRemoved: 700, nextCursor: null });
      expect(gate.currentCursor()).toBeNull(); // the scan reached the end: the next sweep starts over
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops on an absent or repeated cursor instead of looping', async () => {
    for (const next of [undefined, 'same']) {
      const dir = tmp();
      try {
        const reap = vi.fn(async (r: { cursor?: string }) => page({ removed: 20, ...(next === undefined ? {} : { nextCursor: r.cursor === 'same' ? 'same' : 'same' }) }));
        const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
        expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
        await sweepInBatches({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: () => NOW, gate, maxBatches: 50 });
        expect(reap.mock.calls.length).toBe(next === undefined ? 1 : 2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('the cursor and the refused memo survive a fresh gate on the same file, and expired memo entries are dropped', async () => {
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const t = Date.parse(NOW);
      const first = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await first.claim(t, false, 135_000, true)).toBeNull();
      await first.recordProgress(t, 'run-c', ['run-x', 'run-y']);
      await first.release();
      const second = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(second.currentCursor()).toBe('run-c');
      expect([...second.skipList(t + 1)].sort()).toEqual(['run-x', 'run-y']);
      expect(second.skipList(t + 6 * 60 * 60 * 1000 + 1)).toEqual([]); // memo expiry
      expect(store.load()).toMatchObject({ cursor: 'run-c', refusedMemo: { 'run-x': t + 6 * 60 * 60 * 1000 } });
      // A gate that does not hold the lease records nothing.
      const stranger = new WorktreeGcGate(undefined, undefined, undefined, store);
      await stranger.recordProgress(t, 'run-z', ['run-q']);
      expect(new WorktreeGcGate(undefined, undefined, undefined, store).currentCursor()).toBe('run-c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a driver sweep resumes from the saved cursor and saves the one it stopped at', async () => {
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const seen: (string | undefined)[] = [];
      const reap = vi.fn(async (r: { cursor?: string }) => {
        seen.push(r.cursor);
        return page({ alreadyRemoved: 5, nextCursor: r.cursor === undefined ? 'c1' : null });
      });
      const completed = { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never;
      const lines: string[] = [];
      const log = { stdout: () => undefined, stderr: (line: string) => void lines.push(line) };
      // A sweep is detached; it ends in exactly one non-skipped decision line, so wait for that, bounded.
      const finished = (): number => lines.filter((line) => !line.includes('"decision":"skipped"') && line.includes('"decision"')).length;
      let ended = 0;
      for (const iso of ['2026-12-02T00:00:00.000Z', '2026-12-02T00:20:00.000Z']) {
        await maybeSweepWorktrees('live', log, fakeRuntime({ reap }), { now: () => iso } as never, { ...REAPER, enabled: false }, new WorktreeGcGate(undefined, undefined, undefined, store), completed);
        ended += 1;
        for (let waited = 0; finished() < ended && waited < 5_000; waited += 5) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(finished()).toBe(ended);
      }
      expect(seen).toEqual([undefined, 'c1']); // an early stop retries at the retry spacing, from the cursor
      expect(store.load()?.cursor).toBeUndefined(); // the second sweep reached the end
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the idle pass still runs when the run pass spends its whole share of the budget', async () => {
    const t0 = Date.now();
    const deadlineAtMs = t0 + 1_000;
    let reapDeadline = 0;
    const reap = vi.fn(async (r: { deadlineAtMs?: number }) => {
      reapDeadline = r.deadlineAtMs ?? 0;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, reapDeadline - Date.now())));
      return page({ alreadyRemoved: 1, nextCursor: 'c1' });
    });
    const zombies = vi.fn(async () => ({ outcome: 'completed', findings: [], attention: [], repairs: [], worktrees: [], unknown: [] }));
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ reap, zombies }), reaper: REAPER, nowIso: NOW, dryRun: false, deadlineAtMs });
    expect(reapDeadline).toBeLessThan(deadlineAtMs - 200); // about 30% held back
    expect(zombies).toHaveBeenCalled();
    expect(summary.idleWorktrees).not.toBeNull();
    expect(summary.retrySoon).toBe(true); // more runs wait after the cursor
    expect(summary.runWorktrees).toMatchObject({ outcome: 'reaped', nextCursor: 'c1' });
  });

  it('counts refusals by code across a sweep, the merged batches and the decision record', async () => {
    const reap = vi.fn(async () => ({
      ...reaped([]),
      refused: [{ runId: 'a', reason: 'dirty' }, { runId: 'b', reason: 'dirty' }, { runId: 'c', reason: 'locked' }, { runId: 'd', reason: 'a/path/not-a-code' }, { runId: 'e', reason: 'constructor' }, { runId: 'f', reason: '__proto__' }],
    }));
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(summary.runWorktrees).toMatchObject({ refused: 6, refusedByCode: { dirty: 2, locked: 1, other: 1, constructor: 1 } });
    expect(Object.getOwnPropertyDescriptor(summary.runWorktrees.outcome === 'reaped' ? summary.runWorktrees.refusedByCode : {}, '__proto__')?.value).toBe(1);
    expect(decisionOfSummary(summary, false)).toMatchObject({ refusedByCode: { dirty: 2, locked: 1, other: 1 } });
    const dir = tmp();
    try {
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const merged = await sweepInBatches({ runtime: fakeRuntime({ reap: vi.fn(async () => ({ ...page({ removed: 1, nextCursor: null }), refused: [{ runId: 'a', reason: 'dirty' }] })) }), reaper: { ...REAPER, enabled: false }, nowIso: () => NOW, gate });
      expect(merged.runWorktrees).toMatchObject({ refusedByCode: { dirty: 1 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a malformed cursor or refused memo in the state file is unreadable state, never ignored', () => {
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const base = { nextDueMs: 1, lastRunMs: 1, runningUntilMs: 0, ownerToken: '' };
      for (const extra of [{ cursor: 5 }, { cursor: '' }, { cursor: 'x'.repeat(300) }, { refusedMemo: [] }, { refusedMemo: 'x' }, { refusedMemo: null }]) {
        writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify({ ...base, ...extra }));
        expect(() => store.load()).toThrow(WorktreeGcStateUnreadableError);
      }
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify({ ...base, cursor: null, refusedMemo: { ok: 9, bad: 'x', '': 1 } }));
      expect(store.load()).toEqual({ ...base, cursor: null, refusedMemo: { ok: 9 } });
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify(base));
      expect(store.load()).toEqual(base); // the old shape is unchanged
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const HUNDRED_YEARS_MS = 100 * 365 * 24 * 60 * 60 * 1000;
  const MEMO_BASE = { nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '' };

  it('clamps persisted refusedMemo expiry to nowMs + WORKTREE_GC_REFUSED_MEMO_MS without lengthening shorter expiries', async () => {
    const t = Date.parse(NOW);
    const ceiling = t + WORKTREE_GC_REFUSED_MEMO_MS;
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify({ ...MEMO_BASE, refusedMemo: { far: t + HUNDRED_YEARS_MS, near: t + 1000 } }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await gate.claim(t, false, 135_000, true)).toBeNull();
      expect(store.load()?.refusedMemo).toEqual({ far: ceiling, near: t + 1000 });
      expect(gate.skipList(t + WORKTREE_GC_REFUSED_MEMO_MS + 1)).toEqual([]); // the far entry no longer outlives one window

      // applyProgress clamps what it keeps, too, even when the in-memory memo was set without a claim.
      (gate as unknown as { refusedMemo: Record<string, number> }).refusedMemo = { far: t + HUNDRED_YEARS_MS, near: t + 1000 };
      await gate.recordProgress(t, null, []);
      expect(store.load()?.refusedMemo).toEqual({ far: ceiling, near: t + 1000 });

      // Without a store the claim clamps the in-memory memo.
      const memoryGate = new WorktreeGcGate();
      (memoryGate as unknown as { refusedMemo: Record<string, number> }).refusedMemo = { far: t + HUNDRED_YEARS_MS, near: t + 1000 };
      expect(await memoryGate.claim(t, false, 135_000, true)).toBeNull();
      expect((memoryGate as unknown as { refusedMemo: Record<string, number> }).refusedMemo).toEqual({ far: ceiling, near: t + 1000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops expired refusedMemo entries at the next applyProgress while keeping normal expiries untouched', async () => {
    const t = Date.parse(NOW);
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify({ ...MEMO_BASE, refusedMemo: { past: t - 1, edge: t, ok: t + 1000 } }));
      const gate = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await gate.claim(t, false, 135_000, true)).toBeNull();
      await gate.recordProgress(t, null, []);
      expect(store.load()?.refusedMemo).toEqual({ ok: t + 1000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops __proto__ and non-safe-integer or negative refusedMemo entries on load', () => {
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const memo =
        '{"ok":9,"zero":0,"__proto__":5,"constructor":5,"prototype":5,"neg":-1,"nul":null,"inf":1e999,"frac":1.5,"huge":1e300,"text":"7","flag":true,"obj":{}}';
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), `{"nextDueMs":1,"lastRunMs":1,"runningUntilMs":0,"ownerToken":"","refusedMemo":${memo}}`);
      const loaded = store.load();
      expect(loaded?.refusedMemo).toEqual({ ok: 9, zero: 0 });
      expect(Object.getPrototypeOf(loaded?.refusedMemo)).toBe(Object.prototype);
      expect(Object.keys(loaded?.refusedMemo ?? {}).sort()).toEqual(['ok', 'zero']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps refusedMemo at WORKTREE_GC_MAX_MEMO_ENTRIES on load', () => {
    const dir = tmp();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const refusedMemo = Object.fromEntries(Array.from({ length: WORKTREE_GC_MAX_MEMO_ENTRIES + 904 }, (_, i) => [`run-${i}`, 1000 + i]));
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify({ ...MEMO_BASE, refusedMemo }));
      expect(WORKTREE_GC_MAX_MEMO_ENTRIES).toBe(4096);
      expect(Object.keys(store.load()?.refusedMemo ?? {})).toHaveLength(4096);
      expect(Object.keys(clampRefusedMemo(refusedMemo, 0))).toHaveLength(4096);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// GCU4: the orphan pass runs inside the sweep, and the summary says why runs were skipped.
function orphanResult(over: Record<string, unknown> = {}) {
  return {
    outcome: 'completed' as const,
    dryRun: false,
    capped: false,
    counts: { clones: 1, registered: 9, helperPrefixed: 0, unregisteredDirs: 0, nonDirFiles: 0, liveReferenced: 3, detachedHead: 0, dirtyOrBusy: 0, recentOrActive: 0, prunable: 0, eligible: 4, removed: 4, refused: 0, unknown: 0 },
    wouldRemove: [],
    removedPaths: ['/never/in/summary'],
    ...over,
  };
}

function runtimeWithOrphans(reapOrphans: ReturnType<typeof vi.fn>, reap?: ReturnType<typeof vi.fn>): FleetCliRuntime {
  const base = fakeRuntime(reap === undefined ? {} : { reap });
  return {
    ...base,
    conductor: { ...base.conductor, reapOrphanWorktrees: { reapOrphanWorktrees: reapOrphans } },
  } as unknown as FleetCliRuntime;
}

describe('GCU4: the sweep runs the orphan pass', () => {
  it('calls the orphan pass with the remaining bound, the deadline and the lease check, and reports counts only', async () => {
    const reapOrphans = vi.fn(async () => orphanResult());
    const renew = vi.fn(async () => true);
    const deadlineAtMs = Date.now() + 60_000;
    const summary = await sweepWorktrees({
      runtime: runtimeWithOrphans(reapOrphans), reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 20, deadlineAtMs, renew,
    });
    expect(reapOrphans).toHaveBeenCalledTimes(1);
    expect(reapOrphans).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false, maxRemovals: 18, deadlineAtMs, renew }));
    expect(summary.orphanWorktrees).toEqual({ outcome: 'completed', registered: 9, liveReferenced: 3, eligible: 4, removed: 4, refused: 0, unknown: 0, capped: false });
    expect(JSON.stringify(summary)).not.toContain('/never/in/summary');
    expect(decisionOfSummary(summary)).toMatchObject({ orphans: { removed: 4, eligible: 4 } });
    expect(worktreeSweepIsNotable(summary)).toBe(true);
  });

  it('scans only the lane host clones, never the retired midnight one', async () => {
    const reapOrphans = vi.fn(async () => orphanResult());
    await sweepWorktrees({ runtime: runtimeWithOrphans(reapOrphans), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(reapOrphans).toHaveBeenCalledWith(expect.objectContaining({ hostNames: ['solstice'] }));
    expect(ORPHAN_SWEEP_HOST_NAMES).not.toContain('midnight');
  });

  it('a dry run is passed through, and the bound the earlier passes spent is not given again', async () => {
    const dry = vi.fn(async () => orphanResult({ dryRun: true }));
    await sweepWorktrees({ runtime: runtimeWithOrphans(dry), reaper: REAPER, nowIso: NOW, dryRun: true });
    expect(dry).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));

    const spent = vi.fn(async () => orphanResult());
    const reap = vi.fn(async () => reaped(Array.from({ length: 20 }, (_, i) => `run-${i}`)));
    const summary = await sweepWorktrees({ runtime: runtimeWithOrphans(spent, reap), reaper: REAPER, nowIso: NOW, dryRun: false, maxRemovals: 20 });
    expect(spent).not.toHaveBeenCalled();
    expect(summary.retrySoon).toBe(true);
  });

  it('is not run while the reaper is off, and a throwing or unknown orphan pass never breaks the sweep', async () => {
    const off = vi.fn(async () => orphanResult());
    await sweepWorktrees({ runtime: runtimeWithOrphans(off), reaper: { ...REAPER, enabled: false }, nowIso: NOW, dryRun: false });
    expect(off).not.toHaveBeenCalled();

    const boom = vi.fn(async () => { throw new Error('/secret/path exploded'); });
    const summary = await sweepWorktrees({ runtime: runtimeWithOrphans(boom), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(summary.orphanWorktrees).toEqual({ outcome: 'unknown', reason: 'sweep-threw:Error' });
    expect(summary.runWorktrees.outcome).toBe('reaped');
    expect(summary.retrySoon).toBe(true);
  });

  it('a runtime with no orphan port simply skips the pass', async () => {
    const summary = await sweepWorktrees({ runtime: fakeRuntime({}), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(summary.orphanWorktrees).toBeNull();
  });
});

describe('GCU4: skip reasons in the summary', () => {
  it('counts skipped runs by reason and memo skips separately', async () => {
    const reap = vi.fn(async () => ({
      ...reaped([]),
      skipped: [
        { runId: 'a', reason: 'run-not-terminal' }, { runId: 'b', reason: 'run-not-terminal' },
        { runId: 'c', reason: 'no-clone' }, { runId: 'd', reason: '/not/a/code path' },
      ],
      memoSkipped: 7,
    }));
    const summary = await sweepWorktrees({ runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(summary.runWorktrees).toMatchObject({
      outcome: 'reaped', skipped: 4,
      skippedByReason: { 'run-not-terminal': 2, 'no-clone': 1, other: 1 },
      memoSkipped: 7,
    });
    expect(decisionOfSummary(summary)).toMatchObject({ skippedByReason: { 'run-not-terminal': 2 }, memoSkipped: 7 });
  });
});

describe('GCU4: the log keeps the orphan counts when the run pass failed', () => {
  it('a refused terminal-run reap still reports what the orphan pass did', async () => {
    const reap = vi.fn(async () => ({ outcome: 'refused' as const, reason: 'invalid-request' }));
    const summary = await sweepWorktrees({ runtime: runtimeWithOrphans(vi.fn(async () => orphanResult()), reap), reaper: REAPER, nowIso: NOW, dryRun: false });
    expect(decisionOfSummary(summary)).toMatchObject({ problem: 'invalid-request', orphans: { removed: 4, eligible: 4 } });
  });
});

describe('GCW4: the gc lease is released on SIGTERM and SIGINT', () => {
  const tmpDir = (): string => mkdtempSync(join(tmpdir(), 'gcw4-'));
  const OTHER = { nextDueMs: 1, lastRunMs: 1, runningUntilMs: Date.parse(NOW) + 10 * 24 * 3600 * 1000, ownerToken: 'other-holder' };
  const sink = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) } };
  };
  function deferredReap() {
    let resolve: (value: unknown) => void = () => undefined;
    const pending = new Promise((r) => {
      resolve = r;
    });
    const reap = vi.fn(() => pending);
    return { reap, finish: () => resolve({ ...reaped([]), nextCursor: 'c1' }) };
  }
  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !check(); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(check()).toBe(true);
  }
  // Lets every continuation of an already-settled promise chain run (no wall-clock wait).
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 50; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  const run = (dir: string, emitter: EventEmitter, reap: ReturnType<typeof vi.fn>, args: string[] = ['worktrees', 'gc']) => {
    const s = sink();
    const result = conductorCommand(args, s.io as never, fakeRuntime({ reap }), {
      stateDir: dir,
      now: () => NOW,
      signalSource: emitter as never,
      signalGraceMs: 0,
    });
    return { ...s, result };
  };

  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
    it(
      signal === 'SIGTERM'
        ? 'SIGTERM mid-sweep releases the lease exactly once, starts no further candidate, and exits 143'
        : 'SIGINT exits 130 and releases the lease',
      async () => {
        const dir = tmpDir();
        const releaseSpy = vi.spyOn(WorktreeGcGate.prototype, 'release');
        try {
          const store = fileWorktreeGcScheduleStore(dir);
          const emitter = new EventEmitter();
          const { reap, finish } = deferredReap();
          const r = run(dir, emitter, reap);
          await until(() => reap.mock.calls.length === 1);
          const held = store.load();
          expect(held?.runningUntilMs ?? 0).toBeGreaterThan(0);
          expect(held?.ownerToken ?? '').not.toBe('');
          emitter.emit(signal);
          expect(await r.result).toBe(code);
          const after = store.load();
          expect(after?.runningUntilMs).toBe(0);
          expect(after?.ownerToken).toBe('');
          expect(r.out).toEqual([]);
          expect(r.err.join('')).toContain(`interrupted by ${signal}; the lease was released`);
          finish();
          await flush();
          expect(reap).toHaveBeenCalledTimes(1);
          expect(releaseSpy).toHaveBeenCalledTimes(1);
        } finally {
          releaseSpy.mockRestore();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }

  it('a signalled sweep starts no second batch even while the lease is still held', async () => {
    const dir = tmpDir();
    const releaseSpy = vi.spyOn(WorktreeGcGate.prototype, 'release').mockResolvedValue(undefined);
    try {
      const emitter = new EventEmitter();
      const { reap, finish } = deferredReap();
      const r = run(dir, emitter, reap);
      await until(() => reap.mock.calls.length === 1);
      emitter.emit('SIGTERM');
      expect(await r.result).toBe(143);
      expect(fileWorktreeGcScheduleStore(dir).load()?.runningUntilMs).toBeGreaterThan(0);
      finish();
      await flush();
      expect(reap).toHaveBeenCalledTimes(1);
    } finally {
      releaseSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SIGTERM during an in-flight reap starts no idle or orphan candidates after it settles, and no second gate-job sweep', async () => {
    const dir = tmpDir();
    try {
      // The lease stays held (nothing releases it), so only the stop flag can prevent later work.
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const { reap, finish } = deferredReap();
      const zombies = vi.fn(async () => ({ outcome: 'completed', findings: [], attention: [], repairs: [], worktrees: [], unknown: [] }));
      const gateSweep = vi.fn(async () => swept());
      const reapOrphans = vi.fn(async () => orphanResult());
      const base = fakeRuntime({ reap, zombies, gateSweep });
      const runtime = {
        ...base,
        conductor: { ...base.conductor, reapOrphanWorktrees: { reapOrphanWorktrees: reapOrphans } },
      } as unknown as FleetCliRuntime;
      let stop = false;
      const sweep = sweepInBatches({ runtime, reaper: REAPER, nowIso: () => NOW, gate, shouldStop: () => stop });
      await until(() => reap.mock.calls.length === 1);
      stop = true; // the signal arrives while the reap is in flight
      finish();
      const summary = await sweep; // the sweep's own promise: nothing after the reap can still be pending
      expect(zombies).not.toHaveBeenCalled();
      expect(reapOrphans).not.toHaveBeenCalled();
      // The command sweeps the gate jobs first, so that one call was made before the signal.
      expect(gateSweep).toHaveBeenCalledTimes(1);
      expect(reap).toHaveBeenCalledTimes(1);
      expect(summary.retrySoon).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SIGTERM during the gate-job sweep starts no worktree removal', async () => {
    const dir = tmpDir();
    try {
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      let stop = false;
      const reap = vi.fn(async () => reaped([]));
      const gateSweep = vi.fn(async () => {
        stop = true;
        return swept({ removed: 2 });
      });
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap, gateSweep }), reaper: REAPER, nowIso: () => NOW, gate, shouldStop: () => stop });
      expect(reap).not.toHaveBeenCalled();
      expect(summary.gateJobs).toMatchObject({ outcome: 'swept', removed: 2 });
      expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: 'lease-lost' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a second signal after the first is a no-op: the release still ran once and the exit code is the first signal\'s', async () => {
    const dir = tmpDir();
    const releaseSpy = vi.spyOn(WorktreeGcGate.prototype, 'release');
    try {
      const emitter = new EventEmitter();
      const { reap, finish } = deferredReap();
      const r = run(dir, emitter, reap);
      await until(() => reap.mock.calls.length === 1);
      emitter.emit('SIGTERM');
      emitter.emit('SIGINT');
      expect(await r.result).toBe(143);
      finish();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(fileWorktreeGcScheduleStore(dir).load()?.runningUntilMs).toBe(0);
    } finally {
      releaseSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lease now held by another holder is never released or overwritten on a signal', async () => {
    const dir = tmpDir();
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const emitter = new EventEmitter();
      const { reap, finish } = deferredReap();
      const r = run(dir, emitter, reap);
      await until(() => reap.mock.calls.length === 1);
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify(OTHER));
      emitter.emit('SIGTERM');
      expect(await r.result).toBe(143);
      expect(store.load()).toEqual(OTHER);
      finish();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the signal listeners are removed when the sweep ends normally, and the lease is released', async () => {
    const dir = tmpDir();
    try {
      const emitter = new EventEmitter();
      const reap = vi.fn(async () => ({ ...reaped([]), nextCursor: null }));
      const r = run(dir, emitter, reap);
      await until(() => reap.mock.calls.length === 1);
      expect(await r.result).toBe(0);
      expect(emitter.listenerCount('SIGTERM')).toBe(0);
      expect(emitter.listenerCount('SIGINT')).toBe(0);
      const after = fileWorktreeGcScheduleStore(dir).load();
      expect(after?.runningUntilMs).toBe(0);
      expect(after?.ownerToken).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a dry run and a refused claim install no signal listener', async () => {
    const dir = tmpDir();
    try {
      const emitter = new EventEmitter();
      const seen: number[] = [];
      const on = emitter.on.bind(emitter);
      emitter.on = ((event: string, fn: (...a: unknown[]) => void) => {
        seen.push(1);
        return on(event, fn);
      }) as never;
      const reap = vi.fn(async () => ({ ...reaped([]), nextCursor: null }));
      const dry = run(dir, emitter, reap, ['worktrees', 'gc', '--dry-run']);
      await dry.result;
      expect(seen).toEqual([]);
      expect(emitter.listenerCount('SIGTERM') + emitter.listenerCount('SIGINT')).toBe(0);
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), JSON.stringify(OTHER));
      const refused = run(dir, emitter, reap);
      expect(await refused.result).toBe(1);
      expect(seen).toEqual([]);
      expect(emitter.listenerCount('SIGTERM') + emitter.listenerCount('SIGINT')).toBe(0);
      expect(fileWorktreeGcScheduleStore(dir).load()).toEqual(OTHER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a signal before the first batch returns an interrupted unknown summary with retrySoon, never null', async () => {
    const dir = tmpDir();
    try {
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
      const reap = vi.fn(async () => reaped([]));
      const summary = await sweepInBatches({ runtime: fakeRuntime({ reap }), reaper: REAPER, nowIso: () => NOW, gate, shouldStop: () => true });
      expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: 'interrupted' });
      expect(summary.retrySoon).toBe(true);
      expect(reap).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a release that rejects still returns the interrupted exit code', async () => {
    const dir = tmpDir();
    const releaseSpy = vi.spyOn(WorktreeGcGate.prototype, 'release').mockRejectedValue(new Error('x'));
    try {
      const emitter = new EventEmitter();
      const { reap, finish } = deferredReap();
      const r = run(dir, emitter, reap);
      await until(() => reap.mock.calls.length === 1);
      emitter.emit('SIGTERM');
      expect(await r.result).toBe(143);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      finish();
    } finally {
      releaseSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GCW6: owner attention for a worktree gc keeps refusing', () => {
  const NOW_G = '2026-12-11T00:00:00.000Z';
  const NOW_MS = Date.parse(NOW_G);
  const DAY = 24 * 60 * 60 * 1000;
  const completedPass = { outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] } as never;
  const OFF = { ...REAPER, enabled: false };

  type Refusal = { runId: string; reason: string };
  type Hist = Record<string, { firstRefusedAtMs: number; lastRefusedAtMs: number; reason: string; alertedReason?: string | null }>;

  function withDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'gcw6-'));
    return body(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  function seed(dir: string, refusedHistory?: unknown): void {
    writeFileSync(
      join(dir, WORKTREE_GC_STATE_FILE),
      JSON.stringify({ nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '', ...(refusedHistory !== undefined ? { refusedHistory } : {}) }),
    );
  }

  const old = (firstDays: number, reason = 'dirty', lastMsAgo = 60 * 60 * 1000): Hist[string] => ({
    firstRefusedAtMs: NOW_MS - firstDays * DAY,
    lastRefusedAtMs: NOW_MS - lastMsAgo,
    reason,
    alertedReason: null,
  });

  function reapOf(refused: Refusal[], extra: Record<string, unknown> = {}) {
    return vi.fn(async () => ({
      outcome: 'reaped' as const,
      dryRun: false,
      removed: [],
      alreadyRemoved: [],
      refused,
      skipped: [],
      journalFailed: [],
      ...extra,
    }));
  }

  function alertRuntime(opts: {
    reap: ReturnType<typeof vi.fn>;
    record?: ReturnType<typeof vi.fn> | null;
    workOrder?: unknown;
    get?: ReturnType<typeof vi.fn>;
    attempt?: unknown;
    noAttemptPort?: boolean;
    gateSweep?: ReturnType<typeof vi.fn>;
  }) {
    const record = opts.record === undefined ? vi.fn(async () => ({ outcome: 'raised' })) : opts.record;
    const runtime = fakeRuntime({ reap: opts.reap, gateSweep: opts.gateSweep }) as unknown as {
      conductor: Record<string, unknown>;
      coordination: Record<string, unknown>;
      execution?: unknown;
    };
    runtime.conductor.laneRunRepository = {
      get: opts.get ?? vi.fn(async () => ({ workOrderId: 'wo-old', attemptIds: ['attempt-first', 'attempt-old'] })),
    };
    runtime.execution = {
      workOrderRepository: {
        findWorkOrderById: vi.fn(async () => ('workOrder' in opts ? opts.workOrder : { projectId: 'project-old' })),
      },
      ...(opts.noAttemptPort === true
        ? {}
        : {
            attemptRepository: {
              findAttemptById: vi.fn(async () => ('attempt' in opts ? opts.attempt : { worktreePath: '/wt/run-old' })),
            },
          }),
    };
    if (record !== null) {
      runtime.coordination.recordAttentionItem = { recordAttentionItem: record };
    }
    return runtime as unknown as FleetCliRuntime;
  }

  async function sweepOnce(
    gate: WorktreeGcGate,
    runtime: FleetCliRuntime,
    over: { dryRun?: boolean; nowIso?: string } = {},
  ) {
    const nowIso = over.nowIso ?? NOW_G;
    expect(await gate.claim(Date.parse(nowIso), false, 60_000, true)).toBeNull();
    return await gate.run(Date.parse(nowIso), 60_000, (deadlineAtMs, hold) =>
      sweepWorktrees({
        runtime,
        reaper: OFF,
        nowIso,
        dryRun: over.dryRun ?? false,
        maxRemovals: 20,
        deadlineAtMs,
        hold,
        refusedHistory: gate.currentRefusedHistory(),
      }),
    );
  }

  const gateFor = (dir: string) => new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
  const stored = (dir: string): Hist => (fileWorktreeGcScheduleStore(dir).load()?.refusedHistory ?? {}) as Hist;

  it('a run refused dirty for 8 days raises one attention item naming the run id, dirty, the latest attempt worktree path, and owner review after cleaning', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const reap = reapOf([{ runId: 'run-old', reason: 'dirty' }]);
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const summary = await sweepOnce(gateFor(dir), alertRuntime({ reap, record }));
      expect(record).toHaveBeenCalledTimes(1);
      const [body, actor] = record.mock.calls[0] as unknown as [Record<string, unknown>, string];
      expect(actor).toBe('conductor');
      expect(body).toMatchObject({
        projectId: 'project-old',
        kind: 'worktree-gc-refused',
        subject: { kind: 'run', ref: 'run-old' },
        workOrderId: 'wo-old',
      });
      const text = body.summary as string;
      for (const part of ['run-old', 'dirty', '/wt/run-old', 'owner review; after cleaning:', 'conductor reap --worktrees --force-unsealed']) {
        expect(text).toContain(part);
      }
      expect(text).not.toContain('will remove');
      expect(text).not.toMatch(/[\n\r]/);
      expect([...text].length).toBeLessThanOrEqual(1024);
      expect(summary?.alertedRefusals).toEqual([{ runId: 'run-old', reason: 'dirty' }]);
      expect(stored(dir)['run-old']?.alertedReason).toBe('dirty');
      expect(reap).toHaveBeenCalledTimes(1);
      expect((reap.mock.calls[0] as unknown as [unknown])[0]).toMatchObject({ archiveUncollected: true });
      expect((reap.mock.calls[0] as unknown as [unknown])[0]).not.toHaveProperty('forceUnsealed');
    });
  });

  it('the next sweep for the same run and refusal code raises none', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const reap = reapOf([{ runId: 'run-old', reason: 'dirty' }]);
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const runtime = alertRuntime({ reap, record });
      await sweepOnce(gateFor(dir), runtime);
      await sweepOnce(gateFor(dir), runtime);
      expect(record).toHaveBeenCalledTimes(1);
    });
  });

  it('a run refused dirty for 6 days raises none', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(6) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }));
      expect(record).not.toHaveBeenCalled();
    });
  });

  it('a run refused dirty for exactly 7 days raises none', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': { ...old(0), firstRefusedAtMs: NOW_MS - WORKTREE_GC_ALERT_AGE_MS } });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }));
      expect(record).not.toHaveBeenCalled();
    });
  });

  it('a changed refusal code re-raises with the new code', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const record = vi.fn().mockResolvedValueOnce({ outcome: 'raised' }).mockResolvedValueOnce({ outcome: 'refreshed' });
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }));
      const second = await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'branch-mismatch' }]), record }));
      expect(record).toHaveBeenCalledTimes(2);
      const [body] = record.mock.calls[1] as unknown as [Record<string, unknown>];
      expect(body.summary).toContain('branch-mismatch');
      expect(body).toMatchObject({ kind: 'worktree-gc-refused', subject: { kind: 'run', ref: 'run-old' } });
      expect(second?.alertedRefusals).toEqual([{ runId: 'run-old', reason: 'branch-mismatch' }]);
      expect(stored(dir)['run-old']?.alertedReason).toBe('branch-mismatch');
    });
  });

  it('a run not re-refused for 48 hours is pruned and its next refusal does not raise', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(10, 'dirty', WORKTREE_GC_REFUSED_HISTORY_PRUNE_MS) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([]), record }));
      expect(stored(dir)['run-old']).toBeUndefined();
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }));
      expect(record).not.toHaveBeenCalled();
      expect(stored(dir)['run-old']?.firstRefusedAtMs).toBe(NOW_MS);
    });
  });

  it('a still-refused run is recorded before the prune, so downtime does not reset its clock', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8, 'dirty', 72 * 60 * 60 * 1000) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }));
      expect(record).toHaveBeenCalledTimes(1);
      expect(stored(dir)['run-old']).toMatchObject({ firstRefusedAtMs: NOW_MS - 8 * DAY, lastRefusedAtMs: NOW_MS, alertedReason: 'dirty' });
    });
  });

  it("a cursor-resumed scan ending with nextCursor null keeps a still-refused run's firstRefusedAtMs", async () => {
    await withDir(async (dir) => {
      seed(dir);
      const runtime1 = alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }], { nextCursor: 'run-m' }) });
      await sweepOnce(gateFor(dir), runtime1, { nowIso: new Date(NOW_MS - 3 * DAY).toISOString() });
      const first = stored(dir)['run-old']?.firstRefusedAtMs;
      expect(first).toBe(NOW_MS - 3 * DAY);
      const runtime2 = alertRuntime({ reap: reapOf([], { nextCursor: null }) });
      await sweepOnce(gateFor(dir), runtime2, { nowIso: new Date(NOW_MS - 2 * DAY).toISOString() });
      expect(stored(dir)['run-old']?.firstRefusedAtMs).toBe(first);
    });
  });

  it('the per-sweep bound of 20 holds when more than 20 qualifying runs exist', async () => {
    await withDir(async (dir) => {
      const ids = Array.from({ length: 21 }, (_, i) => `run-${String(i).padStart(2, '0')}`);
      seed(dir, Object.fromEntries(ids.map((id) => [id, old(8)])));
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf(ids.map((runId) => ({ runId, reason: 'dirty' }))), record }));
      expect(record).toHaveBeenCalledTimes(20);
      const refs = record.mock.calls.map((c) => ((c as unknown as [{ subject: { ref: string } }])[0]).subject.ref);
      expect(refs).not.toContain('run-20');
      expect(stored(dir)['run-20']?.alertedReason ?? null).toBeNull();
      expect(stored(dir)['run-19']?.alertedReason).toBe('dirty');
    });
  });

  it('raising items calls reapLaneWorktrees once and raises nothing for a skipped run-not-terminal run', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8), 'run-parked': old(8) });
      const reap = reapOf([{ runId: 'run-old', reason: 'dirty' }], { skipped: [{ runId: 'run-parked', reason: 'run-not-terminal' }] });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap, record }));
      expect(reap).toHaveBeenCalledTimes(1);
      expect((reap.mock.calls[0] as unknown as [unknown])[0]).toMatchObject({ archiveUncollected: true });
      expect((reap.mock.calls[0] as unknown as [unknown])[0]).not.toHaveProperty('forceUnsealed');
      expect(record).toHaveBeenCalledTimes(1);
      expect((record.mock.calls[0] as unknown as [{ subject: { ref: string } }])[0].subject.ref).toBe('run-old');
    });
  });

  it('a run refused locked for 8 days raises none', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8, 'locked') });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'locked' }]), record }));
      expect(record).not.toHaveBeenCalled();
    });
  });

  it('a missing recordAttentionItem port raises nothing and records no alertedReason', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const summary = await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record: null }));
      expect(summary?.runWorktrees.outcome).toBe('reaped');
      expect(summary?.alertedRefusals).toEqual([]);
      expect(stored(dir)['run-old']?.alertedReason ?? null).toBeNull();
    });
  });

  it('a missing work order raises nothing and records no alertedReason', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const summary = await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record, workOrder: null }));
      expect(record).not.toHaveBeenCalled();
      expect(summary?.alertedRefusals).toEqual([]);
      expect(stored(dir)['run-old']?.alertedReason ?? null).toBeNull();
    });
  });

  it('a missing attempt still raises and the summary says the path is unknown', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record, attempt: null }));
      expect(record).toHaveBeenCalledTimes(1);
      expect(((record.mock.calls[0] as unknown as [{ summary: string }])[0]).summary).toContain('path unknown');
    });
  });

  it('a missing findAttemptById port raises nothing, leaves alertedRefusals empty and records no alertedReason', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const summary = await sweepOnce(gateFor(dir), alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record, noAttemptPort: true }));
      expect(record).not.toHaveBeenCalled();
      expect(summary?.alertedRefusals).toEqual([]);
      expect(stored(dir)['run-old']?.alertedReason ?? null).toBeNull();
    });
  });

  it('an invalid nowIso leaves both outcome arrays empty, raises nothing and writes nothing to refusedHistory', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8, 'dirty', 72 * 60 * 60 * 1000) });
      const before = stored(dir);
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const reap = reapOf([{ runId: 'run-old', reason: 'dirty' }, { runId: 'run-new', reason: 'dirty' }]);
      const runtime = alertRuntime({ reap, record });
      const summary = await sweepWorktrees({ runtime, reaper: OFF, nowIso: 'not-a-date', dryRun: false, refusedHistory: before });
      expect(summary.refusedOutcomes).toEqual([]);
      expect(summary.alertedRefusals).toEqual([]);
      expect(record).not.toHaveBeenCalled();
      const gate = gateFor(dir);
      expect(await gate.claim(NOW_MS, false, 60_000, true)).toBeNull();
      await gate.run(NOW_MS, 60_000, async () => summary);
      expect(stored(dir)).toEqual(before);
      expect(JSON.stringify(stored(dir))).toBe(JSON.stringify(before));
    });
  });

  it('raises attention items only after the gate-jobs pass completes', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const order: string[] = [];
      const gateSweep = vi.fn(async () => {
        order.push('gate-jobs');
        return swept();
      });
      const record = vi.fn(async () => {
        order.push('raise-attention');
        return { outcome: 'raised' };
      });
      const runtime = alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record, gateSweep });
      const gate = gateFor(dir);
      expect(await gate.claim(NOW_MS, false, 60_000, true)).toBeNull();
      const summary = await gate.run(NOW_MS, 60_000, (deadlineAtMs, hold) =>
        sweepWorktrees({
          runtime,
          reaper: REAPER,
          nowIso: NOW_G,
          dryRun: false,
          maxRemovals: 20,
          deadlineAtMs,
          hold,
          refusedHistory: gate.currentRefusedHistory(),
        }),
      );
      expect(order).toEqual(['gate-jobs', 'raise-attention']);
      expect(summary?.alertedRefusals).toEqual([{ runId: 'run-old', reason: 'dirty' }]);
    });
  });

  it('a throwing attention port does not mark alertedReason and a later qualifying run still raises', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-a': old(8), 'run-b': old(8) });
      const record = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ outcome: 'raised' });
      const summary = await sweepOnce(
        gateFor(dir),
        alertRuntime({ reap: reapOf([{ runId: 'run-a', reason: 'dirty' }, { runId: 'run-b', reason: 'dirty' }]), record }),
      );
      expect(record).toHaveBeenCalledTimes(2);
      expect(summary?.runWorktrees.outcome).toBe('reaped');
      expect(stored(dir)['run-a']?.alertedReason ?? null).toBeNull();
      expect(stored(dir)['run-b']?.alertedReason).toBe('dirty');
    });
  });

  it('outcome refused does not mark alertedReason', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-a': old(8), 'run-b': old(8) });
      const record = vi.fn().mockResolvedValueOnce({ outcome: 'refused', code: 'request', reason: 'x' }).mockResolvedValueOnce(undefined);
      const summary = await sweepOnce(
        gateFor(dir),
        alertRuntime({ reap: reapOf([{ runId: 'run-a', reason: 'dirty' }, { runId: 'run-b', reason: 'dirty' }]), record }),
      );
      expect(record).toHaveBeenCalledTimes(2);
      expect(summary?.alertedRefusals).toEqual([]);
      expect(stored(dir)['run-a']?.alertedReason ?? null).toBeNull();
      expect(stored(dir)['run-b']?.alertedReason ?? null).toBeNull();
    });
  });

  it('an array refusedHistory makes claim return state-unreadable and runs no sweep', async () => {
    await withDir(async (dir) => {
      seed(dir, []);
      const reap = reapOf([]);
      const gate = gateFor(dir);
      expect(await gate.claim(NOW_MS, false, 60_000, true)).toBe('state-unreadable');
      expect(reap).not.toHaveBeenCalled();
      expect(() => fileWorktreeGcScheduleStore(dir).load()).toThrow(WorktreeGcStateUnreadableError);
    });
  });

  it('hostile refusedHistory keys and bad timestamps are dropped on load', async () => {
    await withDir(async (dir) => {
      const good = { firstRefusedAtMs: 1, lastRefusedAtMs: 2, reason: 'dirty', alertedReason: null };
      const text = `{"nextDueMs":0,"lastRunMs":0,"runningUntilMs":0,"ownerToken":"","refusedHistory":{"__proto__":${JSON.stringify(good)},"constructor":${JSON.stringify(good)},"prototype":${JSON.stringify(good)},"bad-nan":{"firstRefusedAtMs":"x","lastRefusedAtMs":2,"reason":"dirty"},"bad-neg":{"firstRefusedAtMs":-1,"lastRefusedAtMs":2,"reason":"dirty"},"bad-order":{"firstRefusedAtMs":5,"lastRefusedAtMs":2,"reason":"dirty"},"bad-reason":{"firstRefusedAtMs":1,"lastRefusedAtMs":2,"reason":7},"bad-alert":{"firstRefusedAtMs":1,"lastRefusedAtMs":2,"reason":"dirty","alertedReason":5},"run-ok":${JSON.stringify(good)}}}`;
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), text);
      const history = fileWorktreeGcScheduleStore(dir).load()?.refusedHistory as Hist;
      expect(Object.keys(history)).toEqual(['run-ok']);
      expect(Object.getPrototypeOf(history)).toBe(Object.prototype);
    });
  });

  it('a dry run raises zero attention items and mutates no refusedHistory', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const before = stored(dir);
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const reap = vi.fn(async () => ({ ...(await reapOf([{ runId: 'run-old', reason: 'dirty' }])()), dryRun: true }));
      const summary = await sweepOnce(gateFor(dir), alertRuntime({ reap, record }), { dryRun: true });
      expect(record).not.toHaveBeenCalled();
      expect(summary?.refusedOutcomes).toBeUndefined();
      expect(stored(dir)).toEqual(before);
    });
  });

  it('a sweep that returns unknown leaves refusedHistory unchanged', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8, 'dirty', 72 * 60 * 60 * 1000) });
      const before = stored(dir);
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const reap = vi.fn(async () => ({ outcome: 'unknown' as const, reason: 'store-down' }));
      await sweepOnce(gateFor(dir), alertRuntime({ reap, record }));
      expect(record).not.toHaveBeenCalled();
      expect(stored(dir)).toEqual(before);
    });
  });

  it('a past deadline raises nothing further', async () => {
    const reap = reapOf([{ runId: 'run-old', reason: 'dirty' }]);
    const record = vi.fn(async () => ({ outcome: 'raised' }));
    const summary = await sweepWorktrees({
      runtime: alertRuntime({ reap, record }),
      reaper: OFF,
      nowIso: NOW_G,
      dryRun: false,
      deadlineAtMs: Date.now() - 1,
      refusedHistory: { 'run-old': old(8) },
    });
    expect(summary.runWorktrees.outcome).toBe('reaped');
    expect(record).not.toHaveBeenCalled();
    expect(summary.alertedRefusals).toEqual([]);
  });

  it('the live driver raises one attention item for an 8-day dirty refusal', async () => {
    await withDir(async (dir) => {
      seed(dir, { 'run-old': old(8) });
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      const out: string[] = [];
      await maybeSweepWorktrees(
        'live',
        { stdout: () => undefined, stderr: (t: string) => { out.push(t.trim()); } },
        alertRuntime({ reap: reapOf([{ runId: 'run-old', reason: 'dirty' }]), record }),
        { now: () => NOW_G } as never,
        OFF,
        gateFor(dir),
        completedPass,
      );
      for (let i = 0; i < 200 && out.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(record).toHaveBeenCalledTimes(1);
      expect(stored(dir)['run-old']?.alertedReason).toBe('dirty');
      expect(out.join('\n')).not.toContain('/wt/run-old');
    });
  });
});

describe('finished runs whose folder is overdue', () => {
  const HOUR = 60 * 60 * 1000;
  const OFF = { ...REAPER, enabled: false };
  const overdueRun = (runId: string, reason: string, projectId = 'p1') => ({ runId, reason, projectId });
  const page = (over: Record<string, unknown>) => ({ ...reaped([]), skipped: [], ...over });

  async function hourlyJob(pages: Record<string, unknown>[], record: ReturnType<typeof vi.fn>, opts: { dir?: string; nowIso?: string; stop?: boolean } = {}) {
    const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'gc-overdue-'));
    try {
      const nowIso = opts.nowIso ?? NOW;
      const reap = vi.fn();
      for (const answer of pages) reap.mockResolvedValueOnce(answer);
      const runtime = fakeRuntime({ reap }) as unknown as { coordination: Record<string, unknown> };
      runtime.coordination.recordAttentionItem = { recordAttentionItem: record };
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(Date.parse(nowIso), false, 60_000, true)).toBeNull();
      const summary = await sweepInBatches({
        runtime: runtime as unknown as FleetCliRuntime, reaper: OFF, nowIso: () => nowIso, gate,
        ...(opts.stop === true ? { shouldStop: () => reap.mock.calls.length > 0 } : {}),
      });
      await gate.release();
      return { summary, reap };
    } finally {
      if (opts.dir === undefined) rmSync(dir, { recursive: true, force: true });
    }
  }

  it('raises one item per project over all batches, never one per run, naming the counts by reason and no path', async () => {
    const record = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised' }));
    const { summary } = await hourlyJob([
      page({ nextCursor: 'b', overdue: [overdueRun('a', 'dirty'), overdueRun('b', 'bundle-failed:timeout')] }),
      page({ overdue: [overdueRun('c', 'bundle-failed:timeout'), overdueRun('d', 'dirty', 'p2')] }),
    ], record);
    expect(summary.overdue).toHaveLength(4);
    expect(record.mock.calls.map(([body, actor]) => [body, actor])).toEqual([
      [{
        projectId: 'p1', kind: 'worktree-gc-overdue', subject: { kind: 'project', ref: 'p1' }, workOrderId: null,
        summary: '3 finished runs still have a worktree folder more than 24 hours after they ended (bundle-failed:timeout 2, dirty 1); list them with: conductor worktrees gc --dry-run',
      }, 'conductor'],
      [expect.objectContaining({ projectId: 'p2', summary: expect.stringContaining('1 finished runs') }), 'conductor'],
    ]);
    expect(decisionOfSummary(summary)).toMatchObject({ overdueByReason: { dirty: 2, 'bundle-failed:timeout': 2 } });
  });

  it('counts a run an earlier job refused, with the reason that job recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc-overdue-'));
    try {
      const record = vi.fn(async () => ({ outcome: 'raised' }));
      await hourlyJob([page({ refused: [{ runId: 'a', reason: 'bundle-failed:not-verified' }], overdue: [overdueRun('a', 'bundle-failed:not-verified')] })], record, { dir });
      const later = await hourlyJob(
        [page({ memoSkipped: 2, overdue: [overdueRun('a', 'remembered-refusal'), overdueRun('z', 'remembered-refusal')] })],
        record, { dir, nowIso: new Date(Date.parse(NOW) + HOUR).toISOString() },
      );
      expect((later.reap.mock.calls[0] as unknown as [{ skipRunIds?: string[] }])[0].skipRunIds).toEqual(['a']);
      expect(later.summary.overdue).toEqual([overdueRun('a', 'bundle-failed:not-verified'), overdueRun('z', 'remembered-refusal')]);
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('raises nothing when no folder is overdue, or when the job was interrupted before the counts were complete', async () => {
    const record = vi.fn(async () => ({ outcome: 'raised' }));
    const { summary } = await hourlyJob([page({})], record);
    expect(summary).not.toHaveProperty('overdue');
    expect(decisionOfSummary(summary)).not.toHaveProperty('overdueByReason');
    await hourlyJob([page({ nextCursor: 'a', overdue: [overdueRun('a', 'dirty')] })], record, { stop: true });
    expect(record).not.toHaveBeenCalled();
  });

  it('a failing attention store never fails the job, and a dry run reports the runs but raises nothing', async () => {
    const failing = vi.fn(async () => { throw new Error('store down'); });
    const answer = page({ overdue: [overdueRun('a', 'dirty')] });
    expect((await hourlyJob([answer], failing)).summary.runWorktrees.outcome).toBe('reaped');
    expect(failing).toHaveBeenCalledTimes(1);
    const record = vi.fn(async () => ({ outcome: 'raised' }));
    const runtime = fakeRuntime({ reap: vi.fn(async () => answer) }) as unknown as { coordination: Record<string, unknown> };
    runtime.coordination.recordAttentionItem = { recordAttentionItem: record };
    const dry = await sweepWorktrees({ runtime: runtime as unknown as FleetCliRuntime, reaper: OFF, nowIso: NOW, dryRun: true });
    expect(dry.overdue).toEqual([overdueRun('a', 'dirty')]);
    expect(record).not.toHaveBeenCalled();
  });
});

describe('lane repositories without a record', () => {
  const HOUR = 60 * 60 * 1000;
  const folder = (projectId: string, state: string) => ({ projectId, path: `/wt/${state}`, state });
  const own = {
    folders: [folder('p1', 'no-record'), folder('p1', 'no-base'), folder('p1', 'ended'), folder('p2', 'owned'), folder('p2', 'unread')],
    basesReleased: 2, staleReceives: 3, problems: ['lane-holds-other-work'],
    basesKept: [{ projectId: 'p1', branchName: 'b', reason: 'no-record' }, { projectId: 'p2', branchName: 'c', reason: 'lane-still-there' }],
  };
  /** One hourly job against an attention store that keeps one item per project, as the real one does. */
  async function hourlyJob(items: Record<string, unknown>[], nowMs: number, found: object | undefined, list?: () => Promise<never>) {
    const dir = mkdtempSync(join(tmpdir(), 'gc-own-'));
    try {
      const record = vi.fn(async (body: { projectId: string }) => {
        items.splice(0, items.length, ...items.filter((item) => item['projectId'] !== body.projectId), { ...body, lastRaisedAtIso: new Date(nowMs).toISOString() });
        return { outcome: 'raised' };
      });
      const orphans = { outcome: 'completed', dryRun: false, capped: false, wouldRemove: [], removedPaths: [], ...(found === undefined ? {} : { own: found }), counts: { registered: 0, liveReferenced: 0, eligible: 0, removed: 0, refused: 0, unknown: 0 } };
      const runtime = fakeRuntime({ reap: vi.fn(async () => ({ ...reaped([]), skipped: [] })) }) as unknown as { coordination: Record<string, unknown>; conductor: Record<string, unknown> };
      runtime.conductor.reapOrphanWorktrees = { reapOrphanWorktrees: async () => orphans };
      runtime.coordination.recordAttentionItem = { recordAttentionItem: record };
      runtime.coordination.listAttentionItems = {
        listAttentionItems: list ?? (async ({ projectId, kind }: { projectId: string; kind: string }) => ({ items: items.filter((item) => item['projectId'] === projectId && item['kind'] === kind).map((item) => ({ item, revision: 1 })) })),
      };
      const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
      expect(await gate.claim(nowMs, false, 60_000, true)).toBeNull();
      const summary = await sweepInBatches({ runtime: runtime as unknown as FleetCliRuntime, reaper: REAPER, nowIso: () => new Date(nowMs).toISOString(), gate });
      await gate.release();
      return { summary, record };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('raises one item per project that has any, once a day and not with every job', async () => {
    const items: Record<string, unknown>[] = [];
    const start = Date.parse(NOW);
    const first = await hourlyJob(items, start, own);
    expect(first.summary.orphanWorktrees).toMatchObject({
      own: { folders: 5, basesReleased: 2, staleReceives: 3, unrecorded: { p1: 3 }, problems: { 'lane-holds-other-work': 1, 'lane-still-there': 1 } },
    });
    expect(first.record.mock.calls).toEqual([[{
      projectId: 'p1', kind: 'worktree-gc-unrecorded', subject: { kind: 'project', ref: 'p1' }, workOrderId: null,
      summary: '3 lane repositories or their base commits have no record that matches, so nothing removes them; list them with: conductor worktrees orphans',
    }, 'conductor']]);
    expect((await hourlyJob(items, start + 23 * HOUR, own)).record).not.toHaveBeenCalled();
    expect((await hourlyJob(items, start + 24 * HOUR, own)).record).toHaveBeenCalledTimes(1);
  });

  it('raises nothing when there is none, and does not fail when the items cannot be read', async () => {
    const none = await hourlyJob([], Date.parse(NOW), undefined);
    expect(none.record).not.toHaveBeenCalled();
    expect(none.summary.orphanWorktrees).not.toHaveProperty('own');
    const unread = await hourlyJob([], Date.parse(NOW), own, () => Promise.reject(new Error('down')));
    expect(unread.record).not.toHaveBeenCalled();
    expect(unread.summary.orphanWorktrees).toMatchObject({ outcome: 'completed' });
  });
});

describe('the final clean-up of the runs a pass saw merge', () => {
  const RUN_A = 'run-01JB000000000000000000000A';
  const RUN_B = 'run-01JB000000000000000000000B';
  const passOf = (...runs: [string, string][]) =>
    ({ outcome: 'completed', halted: false, progressed: true, attention: [], runs: runs.map(([runId, state]) => ({ runId, outcome: 'advanced', steps: [{ outcome: 'entered', state }] })) }) as never;
  const phase = async (runtime: FleetCliRuntime, pass: never, gate = new WorktreeGcGate(), reaper: ResolvedConductorReaperPolicy = REAPER) => {
    const lines: string[] = [];
    await maybeCleanUpMerged({ stdout: () => undefined, stderr: (text) => { lines.push(text); } }, runtime, { now: () => NOW } as never, reaper, gate, pass);
    return lines.map((line) => (JSON.parse(line) as { mergedCleanup: unknown }).mergedCleanup);
  };

  it('names only the runs that entered merged', () => {
    const runs = (passOf([RUN_A, 'merged'], [RUN_B, 'stopped']) as { runs: Parameters<typeof mergedRunIdsOf>[0] }).runs;
    expect(mergedRunIdsOf([...runs, { runId: 'x', outcome: 'advanced', steps: [{ outcome: 'entered', state: 'merged' }] }])).toEqual([RUN_A]);
  });

  it('a pass without a merge, or without the merged-worktree repair, asks nothing and prints nothing', async () => {
    const reap = vi.fn(async () => reaped([]));
    const update = vi.fn();
    const gate = new WorktreeGcGate(undefined, undefined, undefined, { load: () => null, update } as never);
    expect(await phase(fakeRuntime({ reap }), passOf([RUN_A, 'stopped']), gate)).toEqual([]);
    expect(await phase(fakeRuntime({ reap }), passOf([RUN_A, 'merged']), gate, { ...REAPER, repairs: { ...REAPER.repairs, 'merged-worktree': false } })).toEqual([]);
    expect(await phase(fakeRuntime({ reap }), passOf([RUN_A, 'merged']), gate, { ...REAPER, enabled: false })).toEqual([]);
    expect(reap).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('cleans up one run at a time through the hourly reap, records the phase, and leaves the hourly schedule alone', async () => {
    let running = 0;
    const reap = vi.fn(async (request: { runIds: string[] }) => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
      return request.runIds[0] === RUN_A ? { ...reaped([RUN_A]), skipped: [] } : { ...reaped([], [RUN_B]), skipped: [] };
    });
    const dir = mkdtempSync(join(tmpdir(), 'merged-cleanup-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const gate = new WorktreeGcGate(undefined, undefined, undefined, store);
      const at = Date.parse(NOW);
      expect(await gate.claim(at - 60_000, false, 1_000)).toBeNull();
      await gate.release();
      const due = store.load()?.nextDueMs;
      expect(await phase(fakeRuntime({ reap: reap as never }), passOf([RUN_A, 'merged'], [RUN_B, 'merged']), gate)).toEqual([
        { merged: 2, removed: 1, left: 1, refusedByCode: { dirty: 1 } },
      ]);
      expect(reap.mock.calls.map(([request]) => request)).toEqual(
        [RUN_A, RUN_B].map((runId) => ({ dryRun: false, nowIso: NOW, archiveUncollected: true, recordCleanup: true, runIds: [runId] })),
      );
      expect(store.load()).toMatchObject({ nextDueMs: due, runningUntilMs: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does nothing while another sweep holds the lease', async () => {
    const reap = vi.fn(async () => reaped([RUN_A]));
    const dir = mkdtempSync(join(tmpdir(), 'merged-cleanup-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      expect(await new WorktreeGcGate(undefined, undefined, undefined, store).claim(Date.parse(NOW), false, 60_000)).toBeNull();
      expect(await phase(fakeRuntime({ reap }), passOf([RUN_A, 'merged']), new WorktreeGcGate(undefined, undefined, undefined, store))).toEqual([
        { merged: 1, removed: 0, left: 1, stopped: 'lease' },
      ]);
      expect(reap).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes nothing under a halt', async () => {
    const reap = vi.fn(async () => reaped([RUN_A]));
    const halt = { read: vi.fn(async () => ({ state: 'halted', record: null })) };
    expect(await phase(fakeRuntime({ reap, halt }), passOf([RUN_A, 'merged']))).toEqual([{ merged: 1, removed: 0, left: 1, stopped: 'halted' }]);
    expect(reap).not.toHaveBeenCalled();
  });

  it('a host that never answers holds the pass for 30 seconds at most, and a slow one starts no further run after 10', async () => {
    vi.useFakeTimers();
    try {
      let ended = false;
      const hung = phase(fakeRuntime({ reap: vi.fn(() => new Promise(() => undefined)) }), passOf([RUN_A, 'merged'])).then((lines) => { ended = true; return lines; });
      await vi.advanceTimersByTimeAsync(MERGED_CLEANUP_MAX_WAIT_MS - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await hung).toEqual([{ merged: 1, removed: 0, left: 1, stopped: 'timeout' }]);
      const reap = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 11_000));
        return { ...reaped([RUN_A]), skipped: [] };
      });
      const slow = phase(fakeRuntime({ reap: reap as never }), passOf([RUN_A, 'merged'], [RUN_B, 'merged']));
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await slow).toEqual([{ merged: 2, removed: 1, left: 1, stopped: 'window' }]);
      expect(reap).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a throwing reap is one code, never a message', async () => {
    const lines = await phase(fakeRuntime({ reap: vi.fn(async () => { throw new Error('secret /srv/path'); }) }), passOf([RUN_A, 'merged']));
    expect(lines).toEqual([{ merged: 1, removed: 0, left: 1, refusedByCode: { 'threw:Error': 1 } }]);
  });
});

describe('the final extra-roots batch of a manual sweep', () => {
  const SHA = 'a'.repeat(40);
  const EXTRA_ROOTS = {
    ...REAPER,
    worktrees: { ...REAPER.worktrees, extraRoots: [{ path: '/srv/wt/app', repository: '/srv/app' }] },
  } as unknown as ResolvedConductorReaperPolicy;

  /** A host that lists one registered extra root entry; every guard answers clean, merged, idle and free. */
  function extraHost(): ExtraRootHost & { listed: number; removed: string[] } {
    const host = {
      listed: 0,
      removed: [] as string[],
      async listWorktrees() {
        host.listed += 1;
        return [
          { path: '/srv/app', head: SHA, branch: 'main', locked: false, prunable: false },
          { path: '/srv/wt/app/one', head: SHA, branch: 'helper/one', locked: false, prunable: false },
        ];
      },
      async isTrackedClean() { return true; },
      async isAncestorOfOriginMain() { return true; },
      async isInRemoteBranch() { return true; },
      async anyModifiedSince() { return false; },
      async isCwdOfLiveProcess() { return 'free' as const; },
      async realPath(path: string) { return path; },
      async readHead() { return SHA; },
      async nestedCommits() { return 'none' as const; },
      async removeWorktree(_repository: string, path: string) { host.removed.push(path); return true; },
    };
    return host as ExtraRootHost & { listed: number; removed: string[] };
  }

  /** A runtime whose conductor records are readable, so the extra-root sweep sees an empty record set. */
  function runtimeWithRecords(reap: ReturnType<typeof vi.fn>, over: { halt?: unknown } = {}): FleetCliRuntime {
    const runtime = fakeRuntime(over.halt === undefined ? { reap } : { reap, halt: over.halt }) as unknown as {
      conductor: Record<string, unknown>;
      execution?: Record<string, unknown>;
    };
    runtime.conductor.laneRunRepository = { list: vi.fn(async () => []) };
    runtime.execution = {
      attemptRepository: { listAllAttempts: vi.fn(async () => []) },
      executionJournal: { listActiveReservations: vi.fn(async () => []) },
    };
    return runtime as unknown as FleetCliRuntime;
  }

  async function claimedGate(dir: string): Promise<WorktreeGcGate> {
    const gate = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
    expect(await gate.claim(Date.parse(NOW), false, 135_000, true)).toBeNull();
    return gate;
  }

  it('runs extraRoots in a final batch with a fresh deadline even when earlier batches spend their budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gc-extra-final-'));
    try {
      const host = extraHost();
      // The main batch uses up the whole batch budget: its deadline is long past when the main loop ends.
      const reap = vi.fn(async () => {
        vi.setSystemTime(Date.now() + 10 * 60_000);
        return reaped([]);
      });
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW,
        gate: await claimedGate(dir), extraRootHost: host,
      });
      expect(reap).toHaveBeenCalledTimes(1);
      expect(host.listed).toBe(1);
      expect(host.removed).toEqual(['/srv/wt/app/one']);
      expect(summary.extraRoots).toMatchObject({ outcome: 'completed', registered: 1, candidates: 1, removed: 1, capped: false });
      expect(summary.extraRoots).not.toMatchObject({ outcome: 'skipped', reason: 'deadline' });
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips the final extraRoots batch without removing folders when lease renewal fails or stop was requested', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // (0) the same setup with a successful renewal and an uncapped extra pass leaves retrySoon unset,
    // so the flag can only come from the skipped pass
    const okDir = mkdtempSync(join(tmpdir(), 'gc-extra-ok-'));
    try {
      const host = extraHost();
      const reap = vi.fn(async () => reaped([]));
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW,
        gate: await claimedGate(okDir), extraRootHost: host,
      });
      expect(reap).toHaveBeenCalledTimes(1);
      expect(summary.extraRoots).toMatchObject({ outcome: 'completed', capped: false });
      expect(summary.retrySoon).not.toBe(true);
      expect(host.removed).toEqual(['/srv/wt/app/one']);
    } finally {
      rmSync(okDir, { recursive: true, force: true });
    }
    // (a) the gate refuses the renewal made right before the final pass
    const leaseDir = mkdtempSync(join(tmpdir(), 'gc-extra-lease-'));
    try {
      const host = extraHost();
      const reap = vi.fn(async () => reaped([]));
      const gate = await claimedGate(leaseDir);
      let mainDone = false;
      const realRenew = WorktreeGcGate.prototype.renew;
      const realRecord = WorktreeGcGate.prototype.recordProgress;
      vi.spyOn(gate, 'recordProgress').mockImplementation(async (nowMs, nextCursor, refusedRunIds, outcomes) => {
        await realRecord.call(gate, nowMs, nextCursor, refusedRunIds, outcomes);
        mainDone = true;
      });
      vi.spyOn(gate, 'renew').mockImplementation(async (nowMs, leaseMs) => (mainDone ? false : realRenew.call(gate, nowMs, leaseMs)));
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW, gate, extraRootHost: host,
      });
      expect(reap).toHaveBeenCalledTimes(1);
      expect(summary.extraRoots).toEqual({ outcome: 'skipped', reason: 'lease-lost' });
      expect(summary.retrySoon).toBe(true);
      expect(host.listed).toBe(0);
      expect(host.removed).toEqual([]);
    } finally {
      vi.useRealTimers();
      rmSync(leaseDir, { recursive: true, force: true });
    }
    // (b) the command was signalled after the main batch: the final pass never starts
    const stopDir = mkdtempSync(join(tmpdir(), 'gc-extra-stop-'));
    try {
      const host = extraHost();
      const reap = vi.fn(async () => reaped([]));
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW,
        gate: await claimedGate(stopDir), extraRootHost: host,
        shouldStop: () => reap.mock.calls.length > 0,
      });
      expect(reap).toHaveBeenCalledTimes(1);
      expect(summary.extraRoots).toBeUndefined();
      expect(host.listed).toBe(0);
      expect(host.removed).toEqual([]);
    } finally {
      vi.useRealTimers();
      rmSync(stopDir, { recursive: true, force: true });
    }
  });

  it('skips the final extra-root pass and asks for a retry when the last batch did not finish', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gc-extra-unfinished-'));
    try {
      const host = extraHost();
      // The first batch finishes with a next cursor; the second one throws, so its removals may still be running
      // while the merged total keeps the first batch's `reaped`.
      const reap = vi.fn()
        .mockResolvedValueOnce({ ...reaped([]), nextCursor: 'cursor-1' })
        .mockImplementationOnce(() => Promise.reject(new Error('call timed out')));
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW,
        gate: await claimedGate(dir), extraRootHost: host,
      });
      expect(reap).toHaveBeenCalledTimes(2);
      expect(summary.runWorktrees.outcome).toBe('reaped');
      expect(summary.extraRoots).toEqual({ outcome: 'skipped', reason: 'reap-unfinished' });
      expect(summary.retrySoon).toBe(true);
      expect(host.listed).toBe(0);
      expect(host.removed).toEqual([]);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still runs the final extra-root pass when every batch finished', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gc-extra-two-batches-'));
    try {
      const host = extraHost();
      const reap = vi.fn()
        .mockResolvedValueOnce({ ...reaped([]), nextCursor: 'cursor-1' })
        .mockResolvedValueOnce(reaped([]));
      const summary = await sweepInBatches({
        runtime: runtimeWithRecords(reap), reaper: EXTRA_ROOTS, nowIso: () => NOW,
        gate: await claimedGate(dir), extraRootHost: host,
      });
      expect(reap).toHaveBeenCalledTimes(2);
      expect(summary.runWorktrees.outcome).toBe('reaped');
      expect(summary.extraRoots).toMatchObject({ outcome: 'completed', registered: 1, candidates: 1, removed: 1, capped: false });
      expect(summary.retrySoon).not.toBe(true);
      expect(host.listed).toBe(1);
      expect(host.removed).toEqual(['/srv/wt/app/one']);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// H18: the worktree sweep and its driver time gate. The removal guards
// (clean, unlocked, branch kept, parked/active runs skipped) are the reap use
// case's and are pinned in conductor-reap.test.ts; here the sweep's wiring,
// bounds, dry run, idempotence and the gate are pinned over fake ports.
import { describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';

import type { FleetCliRuntime } from '../composition.js';
import { maybeSweepWorktrees } from '../conductor.js';
import {
  WORKTREE_GC_INTERVAL_MS,
  WorktreeGcGate,
  passReachedTerminal,
  worktreeSweepIsNotable,
  reaperPolicyForSweep,
  sweepWorktrees,
} from '../conductor-worktree-gc.js';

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
    'orphan-session': false,
  },
  worktrees: { retentionHours: 168, maxRemovalsPerPass: 10, passBudgetSeconds: 120 },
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

function fakeRuntime(opts: {
  reap?: ReturnType<typeof vi.fn>;
  zombies?: ReturnType<typeof vi.fn>;
}): FleetCliRuntime {
  return {
    conductor: {
      reapLaneWorktrees: { reapLaneWorktrees: opts.reap ?? vi.fn(async () => reaped([])) },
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

describe('sweepWorktrees', () => {
  it('releases terminal runs through the reap use case and never asks for a parked one', async () => {
    const reap = vi.fn(async () => reaped(['run-a', 'run-b'], ['run-c']));
    const summary = await sweepWorktrees({
      runtime: fakeRuntime({ reap }),
      reaper: REAPER,
      nowIso: NOW,
      dryRun: false,
    });
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW });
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
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, maxRemovals: 2 });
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
    expect(reap).toHaveBeenCalledWith({ dryRun: true, nowIso: NOW });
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
    expect(summary.runWorktrees).toEqual({ outcome: 'unknown', reason: 'sweep-threw' });
    expect(summary.retrySoon).toBe(true);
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
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, deadlineAtMs: 123 });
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
    await Promise.resolve();
    expect(sweep).toHaveBeenCalledTimes(1);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(true);
  });

  it('the next sweep is told to skip what the last one refused', async () => {
    const gate = new WorktreeGcGate();
    const seen: (readonly string[])[] = [];
    const sweep = async (_d: number, skip: readonly string[]) => {
      seen.push(skip);
      return done(['run-dirty']);
    };
    gate.start(0, 1_000, sweep, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    gate.start(WORKTREE_GC_INTERVAL_MS, 1_000, sweep, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    gate.start(2 * WORKTREE_GC_INTERVAL_MS, 1_000, async (_d, skip) => {
      seen.push(skip);
      return done([]);
    }, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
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
      expect(s.runWorktrees).toEqual({ outcome: 'unknown', reason: 'sweep-threw' });
      expect(s.idleWorktrees).toBeNull(); // no idle pass beside a reap that may still run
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
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: NOW, skipRunIds: ['run-old'] });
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
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reap).not.toHaveBeenCalled();
    expect(zombies).not.toHaveBeenCalled();
    expect(gate.due(0, false)).toBe(true); // the gate was never started
  });

  it('a live driver starts the sweep detached after a terminal transition', async () => {
    const reap = vi.fn(async () => reaped([]));
    await maybeSweepWorktrees('live', io, fakeRuntime({ reap }), {} as never, { ...REAPER, enabled: false }, new WorktreeGcGate(), completed);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reap).toHaveBeenCalledTimes(1);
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
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(gate.due(WORKTREE_GC_INTERVAL_MS * 2, false)).toBe(true);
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

// The first clean-up on a state folder without a schedule (and one a previous
// build left with a `lastRunMs` of null): the schedule file must stay readable
// for the sweeps that come after it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';
import type { FleetCliRuntime } from '../composition.js';

import { maybeCleanUpMerged } from '../conductor.js';
import { WorktreeGcGate } from '../conductor-worktree-gc.js';
import {
  WORKTREE_GC_STATE_FILE,
  fileWorktreeGcScheduleStore,
  WorktreeGcStateUnreadableError,
  WorktreeGcStateUnwritableError,
} from '../conductor-worktree-gc-state.js';

const NOW = '2026-12-01T00:00:00.000Z';
const RUN_A = 'run-01JB000000000000000000000A';

const REAPER: ResolvedConductorReaperPolicy = {
  enabled: true,
  intervalMinutes: 5,
  graceMinutes: 5,
  staleStopMinutes: 30,
  repairs: {
    'dead-attempt': false, 'leaked-slot': false, 'stale-stop': false, 'stale-attention': false,
    'merged-worktree': true, 'park-release': false, 'orphan-session': false,
  },
  worktrees: { retentionHours: 168, maxRemovalsPerPass: 10, passBudgetSeconds: 120, gateJobRetentionDays: 3 },
  disk: { minFreePercent: 15, clearFreePercent: 20 },
  archive: { destination: null, retentionDays: 30, excludeProjects: [] },
};

function reaped(removed: string[]) {
  return {
    outcome: 'reaped' as const,
    dryRun: false,
    removed: removed.map((runId) => ({ runId, branchTip: 'a'.repeat(40) })),
    alreadyRemoved: [],
    refused: [],
    skipped: [],
    journalFailed: [],
  };
}

function fakeRuntime(reap: (request: { runIds: string[] }) => Promise<unknown>): FleetCliRuntime {
  return {
    conductor: {
      halt: { read: vi.fn(async () => ({ state: 'clear', record: null })) },
      killallHalt: { read: vi.fn(async () => ({ state: 'clear' })) },
      reapLaneWorktrees: { reapLaneWorktrees: vi.fn(reap) },
    },
  } as never;
}

const pass = {
  outcome: 'completed',
  halted: false,
  progressed: true,
  attention: [],
  runs: [{ runId: RUN_A, outcome: 'advanced', steps: [{ outcome: 'entered', state: 'merged' }] }],
} as never;

function phase(runtime: FleetCliRuntime, gate: WorktreeGcGate): Promise<unknown[]> {
  const lines: string[] = [];
  return maybeCleanUpMerged(
    { stdout: () => undefined, stderr: (text: string) => { lines.push(text); } } as never,
    runtime,
    { now: () => NOW } as never,
    REAPER,
    gate,
    pass,
  ).then(() => lines.map((line) => (JSON.parse(line) as { mergedCleanup: unknown }).mergedCleanup));
}

function readSchedule(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, WORKTREE_GC_STATE_FILE), 'utf8')) as Record<string, unknown>;
}

describe('the first clean-up on a state folder without a schedule', () => {
  let dir: string;

  function store() {
    return fileWorktreeGcScheduleStore(dir);
  }

  function newGate(): WorktreeGcGate {
    return new WorktreeGcGate(undefined, undefined, undefined, store());
  }

  it('cleans up after the first merge on a state folder without a schedule', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      const reap = vi.fn(async () => reaped([RUN_A]));
      expect(await phase(fakeRuntime(reap as never), newGate())).toEqual([{ merged: 1, removed: 1, left: 0 }]);
      expect(readSchedule(dir)).toEqual({ nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the first sweep is due after a clean-up that came before it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      await phase(fakeRuntime(vi.fn(async () => reaped([RUN_A]))), newGate());
      const at = Date.parse(NOW) + 1;
      // A lease taken without rescheduling: the schedule stays as the clean-up left it.
      expect(await newGate().claim(at, false, 1_000, false, false)).not.toBe('state-unreadable');
      expect(newGate().due(at, false)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a last run stored as null as never ran and writes a number back', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      // The exact form an earlier build wrote: its initial negative infinity serialised as null.
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), `${JSON.stringify({ nextDueMs: 0, lastRunMs: null, runningUntilMs: 0, ownerToken: '' })}\n`);
      const reap = vi.fn(async () => reaped([RUN_A]));
      expect(await phase(fakeRuntime(reap as never), newGate())).toEqual([{ merged: 1, removed: 1, left: 0 }]);
      const schedule = readSchedule(dir);
      expect(typeof schedule.lastRunMs).toBe('number');
      expect(schedule).toMatchObject({ nextDueMs: 0, runningUntilMs: 0, ownerToken: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the schedule file store refuses what it cannot read or write', () => {
  let dir: string;

  function stored(over: Record<string, unknown>): void {
    writeFileSync(
      join(dir, WORKTREE_GC_STATE_FILE),
      `${JSON.stringify({ nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '', ...over })}\n`,
    );
  }

  it('refuses every other malformed time and leaves the file unchanged', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const before = [
        { lastRunMs: '2026-12-01' },
        { lastRunMs: true },
        { lastRunMs: {} },
        { lastRunMs: [] },
        { nextDueMs: null },
        { runningUntilMs: null },
      ];
      for (const over of before) {
        mkdirSync(dir, { recursive: true });
        stored(over);
        expect(() => store.load()).toThrow(WorktreeGcStateUnreadableError);
        expect(await new WorktreeGcGate(undefined, undefined, undefined, store).claim(1, false, 1)).toBe('state-unreadable');
        expect(readFileSync(join(dir, WORKTREE_GC_STATE_FILE), 'utf8')).toBe(
          `${JSON.stringify({ nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '', ...over })}\n`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a schedule with an unknown field and leaves the file unchanged', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      stored({ schemaVersion: 2 });
      const before = readFileSync(join(dir, WORKTREE_GC_STATE_FILE), 'utf8');
      expect(() => store.load()).toThrow(WorktreeGcStateUnreadableError);
      expect(await new WorktreeGcGate(undefined, undefined, undefined, store).claim(1, false, 1)).toBe('state-unreadable');
      expect(readFileSync(join(dir, WORKTREE_GC_STATE_FILE), 'utf8')).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not store a schedule whose time is not finite', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      for (const schedule of [
        { nextDueMs: Number.POSITIVE_INFINITY, lastRunMs: 0, runningUntilMs: 0, ownerToken: '' },
        { nextDueMs: 0, lastRunMs: Number.NEGATIVE_INFINITY, runningUntilMs: 0, ownerToken: '' },
        { nextDueMs: 0, lastRunMs: 0, runningUntilMs: Number.POSITIVE_INFINITY, ownerToken: '' },
      ]) {
        await expect(store.update(() => ({ next: schedule, result: 'written' as const })))
          .rejects.toThrow(WorktreeGcStateUnwritableError);
      }
      expect(store.load()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a lease that does not end and leaves the schedule readable', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
    try {
      const store = fileWorktreeGcScheduleStore(dir);
      const endless = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await endless.claim(1, false, Number.POSITIVE_INFINITY)).toBe('state-unwritable');
      // Nothing was written, so the schedule is still readable and the next pass may sweep.
      expect(store.load()).toBeNull();

      const gate = new WorktreeGcGate(undefined, undefined, undefined, store);
      expect(await gate.claim(1, false, 1_000)).toBeNull();
      expect(await gate.renew(2, Number.POSITIVE_INFINITY)).toBe(false);
      expect(store.load()).toMatchObject({ lastRunMs: 1, runningUntilMs: 1_001 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

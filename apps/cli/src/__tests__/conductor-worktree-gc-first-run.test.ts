// The first clean-up on a state folder without a schedule (and one a previous
// build left with a `lastRunMs` of null): the schedule file must stay readable
// for the sweeps that come after it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';
import type { FleetCliRuntime } from '../composition.js';

import { maybeCleanUpMerged } from '../conductor.js';
import { WORKTREE_GC_INTERVAL_MS, WORKTREE_GC_MAX_LEASE_MS, WorktreeGcGate } from '../conductor-worktree-gc.js';
import {
  WORKTREE_GC_STATE_FILE,
  fileWorktreeGcScheduleStore,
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

const AT = Date.parse(NOW);
const FREE = { nextDueMs: 0, lastRunMs: 0, runningUntilMs: 0, ownerToken: '' };
const MERGE_CLEANED = [{ merged: 1, removed: 1, left: 0 }];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gc-first-run-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, WORKTREE_GC_STATE_FILE);
const stored = (): string => readFileSync(file(), 'utf8');
const put = (schedule: unknown): void => writeFileSync(file(), typeof schedule === 'string' ? schedule : JSON.stringify(schedule));
/** A gate as a new process opens it. */
const newGate = (): WorktreeGcGate => new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(dir));
const sweepAt = (nowMs: number) => newGate().claim(nowMs, false, 60_000);

async function cleanUpAfterMerge(): Promise<unknown[]> {
  return phase(fakeRuntime(vi.fn(async () => reaped([RUN_A]))), newGate());
}

async function expectUnreadableAndUnchanged(text: string): Promise<void> {
  put(text);
  expect(await sweepAt(AT), text).toBe('state-unreadable');
  expect(newGate().isBusy(AT), text).toBe(true);
  expect(stored()).toBe(text);
}

/** The lease may be live: nobody sweeps for the longest time a lease can last, then a sweep runs. */
async function expectBoundedWait(schedule: unknown): Promise<void> {
  put(schedule);
  const label = stored();
  const end = AT + WORKTREE_GC_MAX_LEASE_MS;
  expect(newGate().isBusy(AT), label).toBe(true);
  expect(await sweepAt(AT), label).toBe('lock');
  expect(readSchedule(dir).runningUntilMs, label).toBe(end);
  // Asking again does not move the end.
  expect(await sweepAt(end - 1), label).toBe('lock');
  expect(await sweepAt(end), label).toBeNull();
  expect(readSchedule(dir), label).toMatchObject({ lastRunMs: end, runningUntilMs: end + 60_000 });
}

describe('the first clean-up on a state folder without a schedule', () => {
  it('cleans up after the first merge on a state folder without a schedule', async () => {
    expect(await cleanUpAfterMerge()).toEqual(MERGE_CLEANED);
    expect(readSchedule(dir)).toEqual(FREE);
  });

  it('the first sweep is due after a clean-up that came before it', async () => {
    await cleanUpAfterMerge();
    expect(await sweepAt(AT + 1)).toBeNull();
    expect(readSchedule(dir)).toMatchObject({
      nextDueMs: AT + 1 + WORKTREE_GC_INTERVAL_MS, lastRunMs: AT + 1, runningUntilMs: AT + 60_001,
    });
  });

  it('reads a last run stored as null as never ran and writes a number back', async () => {
    // The exact form an earlier build wrote: its initial negative infinity serialised as null.
    put({ ...FREE, lastRunMs: null });
    expect(await cleanUpAfterMerge()).toEqual(MERGE_CLEANED);
    expect(readSchedule(dir)).toEqual(FREE);
  });

  it('a last run stored as null does not end a live lease', async () => {
    put({ ...FREE, lastRunMs: null, runningUntilMs: AT + 1_000, ownerToken: 'other' });
    expect(await sweepAt(AT + 999)).toBe('lock');
    expect(await sweepAt(AT + 1_000)).toBeNull();
  });
});

describe('a stored lease without a usable end', () => {
  it('waits one longest lease when the lease end is missing, then sweeps', async () => {
    await expectBoundedWait({ nextDueMs: 0, lastRunMs: 0, ownerToken: 'other' });
    await expectBoundedWait({ nextDueMs: 0, lastRunMs: 0 });
  });

  it('waits one longest lease when the lease end is null, then sweeps', async () => {
    await expectBoundedWait({ ...FREE, runningUntilMs: null, ownerToken: 'other' });
  });

  it('waits one longest lease when the lease end is not a finite number, then sweeps', async () => {
    await expectBoundedWait('{"nextDueMs":0,"lastRunMs":0,"runningUntilMs":1e999,"ownerToken":"other"}');
    await expectBoundedWait({ ...FREE, runningUntilMs: 'later' });
  });

  it('waits one longest lease when the lease end is too far in the future, then sweeps', async () => {
    await expectBoundedWait({ ...FREE, runningUntilMs: AT + 365 * 24 * WORKTREE_GC_INTERVAL_MS, ownerToken: 'other' });
  });

  it('leaves the lease with its owner while another process waits for its end', async () => {
    const owner = newGate();
    expect(await owner.claim(AT, false, 60_000)).toBeNull();
    put({ ...readSchedule(dir), runningUntilMs: undefined }); // the field is not written at all
    expect(await sweepAt(AT + 1)).toBe('lock');
    expect(await owner.renew(AT + 2, 60_000)).toBe(true);
    await owner.release();
    expect(readSchedule(dir)).toMatchObject({ runningUntilMs: 0, ownerToken: '' });
  });
});

describe('finite times and the lease', () => {
  it('a negative time is in the past: the lease has ended and the sweep is due', async () => {
    put({ ...FREE, nextDueMs: -1, lastRunMs: -1, runningUntilMs: -1 });
    expect(await sweepAt(AT)).toBeNull();
  });

  it('sweeps now when the next sweep is planned further ahead than one interval', async () => {
    put({ ...FREE, nextDueMs: AT + WORKTREE_GC_INTERVAL_MS });
    expect(await sweepAt(AT)).toBe('not-due');
    put({ ...FREE, nextDueMs: AT + WORKTREE_GC_INTERVAL_MS + 1, lastRunMs: AT });
    expect(await sweepAt(AT)).toBeNull();
    expect(readSchedule(dir).nextDueMs).toBe(AT + WORKTREE_GC_INTERVAL_MS);
  });

  it('gives a lease without an end to one of two claims at once after the wait', async () => {
    put({ ...FREE, runningUntilMs: null });
    expect(await Promise.all([sweepAt(AT), sweepAt(AT)])).toEqual(['lock', 'lock']);
    const end = AT + WORKTREE_GC_MAX_LEASE_MS;
    const answers = await Promise.all([sweepAt(end), sweepAt(end)]);
    expect(answers.filter((answer) => answer === null)).toHaveLength(1);
    expect(answers).toContain('lock');
  });

  it('a clean-up that died before its release holds the lease only until its end', async () => {
    expect(await newGate().claim(AT, false, 1_000, true, false)).toBeNull(); // never released
    expect(await sweepAt(AT + 999)).toBe('lock');
    expect(await sweepAt(AT + 1_000)).toBeNull();
  });
});

describe('the schedule file store refuses what it cannot read or write', () => {
  it('refuses a schedule without a last run and leaves the file unchanged', async () => {
    await expectUnreadableAndUnchanged('{"nextDueMs":0,"runningUntilMs":0,"ownerToken":""}');
  });

  it('refuses every other malformed time and leaves the file unchanged', async () => {
    for (const over of [{ lastRunMs: '2026-12-01' }, { lastRunMs: true }, { lastRunMs: {} }, { lastRunMs: [] }, { nextDueMs: null }]) {
      await expectUnreadableAndUnchanged(JSON.stringify({ ...FREE, ...over }));
    }
  });

  it('refuses a damaged or cut-off file and leaves it unchanged', async () => {
    for (const text of ['', '{"nextDueMs":0,"lastRunMs":0,"runn', '[]', 'null']) {
      await expectUnreadableAndUnchanged(text);
    }
  });

  it('an unfinished write beside the schedule does not change what is read', async () => {
    writeFileSync(`${file()}.0011.tmp`, '{"nextDueMs":0,"lastR');
    expect(await sweepAt(AT)).toBeNull();
  });

  it('sweeps nothing while the file cannot be read and sweeps once it can', async () => {
    mkdirSync(file()); // reading a folder fails with an error that is not "absent"
    const gate = newGate();
    expect(await gate.claim(AT, false, 60_000)).toBe('state-unreadable');
    rmSync(file(), { recursive: true });
    put(FREE);
    expect(await gate.claim(AT, false, 60_000)).toBeNull();
  });

  it('sweeps with an unknown field in the file and keeps the lease of its writer', async () => {
    put({ ...FREE, runningUntilMs: AT + 1_000, ownerToken: 'newer', addedLater: 2 });
    expect(await sweepAt(AT)).toBe('lock');
    expect(await sweepAt(AT + 1_000)).toBeNull();
    expect(readSchedule(dir)).not.toHaveProperty('addedLater');
  });

  it('does not store a schedule whose time is not finite', async () => {
    const store = fileWorktreeGcScheduleStore(dir);
    for (const over of [
      { nextDueMs: Number.POSITIVE_INFINITY }, { lastRunMs: Number.NEGATIVE_INFINITY }, { runningUntilMs: Number.POSITIVE_INFINITY },
    ]) {
      await expect(store.update(() => ({ next: { ...FREE, ...over }, result: 'written' as const })))
        .rejects.toThrow(WorktreeGcStateUnwritableError);
    }
    expect(store.load()).toBeNull();
  });

  it('takes and renews no lease that a later claim would not honour to its end', async () => {
    const gate = newGate();
    for (const leaseMs of [Number.POSITIVE_INFINITY, Number.NaN, WORKTREE_GC_MAX_LEASE_MS + 1]) {
      expect(await gate.claim(AT, false, leaseMs)).toBe('state-unwritable');
    }
    expect(await gate.claim(Number.NaN, false, 1_000, true)).toBe('state-unwritable');
    expect(existsSync(file())).toBe(false);
    expect(await gate.claim(AT, false, WORKTREE_GC_MAX_LEASE_MS)).toBeNull();
    const before = stored();
    expect(await gate.renew(AT + 1, Number.POSITIVE_INFINITY)).toBe(false);
    expect(stored()).toBe(before);
  });
});

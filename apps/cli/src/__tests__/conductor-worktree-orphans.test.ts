// GCU3: `conductor worktrees orphans [--apply]` — the operator-opt-in sweep of
// registered worktrees no run owns. The use case itself is covered by its own
// unit tests; here the flags, the dry-run default, the schedule lease and the
// exit codes are pinned with the use case stubbed.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';

import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ReapOrphanWorktreesRequest, ReapOrphanWorktreesResult } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import { WORKTREE_GC_CALL_TIMEOUT_MS, WORKTREE_GC_MANUAL_BATCH_MS, WorktreeGcGate } from '../conductor-worktree-gc.js';
import { fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';

const NOW = '2026-11-30T00:00:00.000Z';
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-v2-worktree-orphans-'));
  tempDirs.push(dir);
  return dir;
}

const COUNTS = {
  clones: 1, registered: 3, helperPrefixed: 1, unregisteredDirs: 1, nonDirFiles: 1, liveReferenced: 0,
  detachedHead: 0, dirtyOrBusy: 0, recentOrActive: 0, prunable: 0, eligible: 1, removed: 0, refused: 0, unknown: 0,
};

function completedResult(overrides: Partial<typeof COUNTS> = {}, extra: object = {}): ReapOrphanWorktreesResult {
  return {
    outcome: 'completed',
    dryRun: true,
    capped: false,
    counts: { ...COUNTS, ...overrides },
    wouldRemove: ['/srv/worktrees/old-one'],
    removedPaths: [],
    ...extra,
  } as ReapOrphanWorktreesResult;
}

async function run(
  runtime: FleetCliRuntime,
  args: readonly string[],
  stateDir: string | null,
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ['conductor', 'worktrees', ...args],
    { stdout: (t: string) => void stdout.push(t), stderr: (t: string) => void stderr.push(t) },
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    stateDir === null ? { now: () => NOW } : { now: () => NOW, stateDir },
  );
  return { code, stdout, stderr };
}

function stubbed(stateDir: string | undefined, result: ReapOrphanWorktreesResult | (() => Promise<ReapOrphanWorktreesResult>)) {
  const runtime = createFleetCliRuntime(stateDir === undefined ? undefined : { stateDir });
  const spy = vi
    .spyOn(runtime.conductor.reapOrphanWorktrees, 'reapOrphanWorktrees')
    .mockImplementation(async () => (typeof result === 'function' ? result() : result));
  return { runtime, spy };
}

describe('conductor worktrees orphans (GCU3)', () => {
  it('exits 2 on an unknown flag, a repeated --apply or a positional, and calls nothing', async () => {
    const stateDir = tempStateDir();
    for (const args of [
      ['orphans', '--force'],
      ['orphans', '--dry-run'],
      ['orphans', '--apply', '--apply'],
      ['orphans', 'run-01JB000000000000000000000A'],
      ['orphans', '--apply', '--yes'],
    ]) {
      const { runtime, spy } = stubbed(stateDir, completedResult());
      const result = await run(runtime, args, stateDir);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('exits 2 without a durable state directory', async () => {
    const { runtime, spy } = stubbed(undefined, completedResult());
    const result = await run(runtime, ['orphans'], null);
    expect(result.code).toBe(2);
    expect(result.stderr.join('')).toContain('needs a durable state directory');
    expect(spy).not.toHaveBeenCalled();
    const apply = await run(runtime, ['orphans', '--apply'], null);
    expect(apply.code).toBe(2);
    expect(spy).not.toHaveBeenCalled();
  });

  it('defaults to a dry run: exits 0 with counts and wouldRemove paths only, and takes no lease', async () => {
    const stateDir = tempStateDir();
    const { runtime, spy } = stubbed(stateDir, completedResult());
    const result = await run(runtime, ['orphans'], stateDir);
    expect(result.code).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    const request = spy.mock.calls[0]![0] as ReapOrphanWorktreesRequest;
    expect(request.dryRun).toBe(true);
    expect(request.renew).toBeUndefined();
    expect(request.deadlineAtMs).toBeGreaterThan(Date.now());
    const doc = JSON.parse(result.stdout.join('')) as { counts: Record<string, number>; wouldRemove: string[] };
    expect(doc.counts).toMatchObject({ helperPrefixed: 1, unregisteredDirs: 1, nonDirFiles: 1 });
    expect(doc.wouldRemove).toEqual(['/srv/worktrees/old-one']);
    // No lease was written, so a later claim by anyone succeeds at once.
    const later = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await later.claim(Date.parse(NOW), false, 1000, true)).toBeNull();
  });

  it('--apply claims the schedule lease, renews it for the sweep and releases it afterwards', async () => {
    const stateDir = tempStateDir();
    let renewed: boolean | null = null;
    let heldDuring: string | null = null;
    const { runtime, spy } = stubbed(stateDir, async () => {
      const probe = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
      heldDuring = await probe.claim(Date.parse(NOW), false, 1000, true);
      const request = spy.mock.calls[0]![0] as ReapOrphanWorktreesRequest;
      renewed = (await request.renew?.()) ?? null;
      return completedResult({ removed: 1 }, { dryRun: false, wouldRemove: [], removedPaths: ['/srv/worktrees/old-one'] });
    });
    const result = await run(runtime, ['orphans', '--apply'], stateDir);
    expect(result.code).toBe(0);
    expect(heldDuring).toBe('lock');
    expect(renewed).toBe(true);
    expect((spy.mock.calls[0]![0] as ReapOrphanWorktreesRequest).dryRun).toBe(false);
    const after = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await after.claim(Date.parse(NOW), false, 1000, true)).toBeNull();
  });

  it('--apply keeps its lease when a removal did not answer, since git may still be running', async () => {
    const stateDir = tempStateDir();
    const { runtime } = stubbed(stateDir, { outcome: 'unknown', reason: 'removal-timeout', removedPaths: [] });
    const result = await run(runtime, ['orphans', '--apply'], stateDir);
    expect(result.code).toBe(1);
    const other = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await other.claim(Date.parse(NOW), false, 1000, true)).toBe('lock');
  });

  it('--apply exits 1 and removes nothing when the lease is held', async () => {
    const stateDir = tempStateDir();
    const holder = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await holder.claim(Date.parse(NOW), false, WORKTREE_GC_MANUAL_BATCH_MS + WORKTREE_GC_CALL_TIMEOUT_MS, true)).toBeNull();
    const { runtime, spy } = stubbed(stateDir, completedResult());
    const result = await run(runtime, ['orphans', '--apply'], stateDir);
    expect(result.code).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join('')).toContain('held or unusable');
    expect(spy).not.toHaveBeenCalled();
  });

  it('--apply exits 1 and removes nothing when the schedule state is unreadable', async () => {
    const stateDir = tempStateDir();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, 'worktree-gc-state.json'), '{ not json', 'utf8');
    const { runtime, spy } = stubbed(stateDir, completedResult());
    const result = await run(runtime, ['orphans', '--apply'], stateDir);
    expect(result.code).toBe(1);
    expect(result.stderr.join('')).toContain('state-unreadable');
    expect(spy).not.toHaveBeenCalled();
  });

  it('exits 1 when any worktree could not be decided, or the pass did not complete', async () => {
    const stateDir = tempStateDir();
    const cases: ReapOrphanWorktreesResult[] = [
      completedResult({ unknown: 1 }),
      { outcome: 'unknown', reason: 'listing-unreadable', removedPaths: [] },
      { outcome: 'unknown', reason: 'lease-lost', removedPaths: [] },
      { outcome: 'refused', reason: 'invalid-request' },
    ];
    for (const result of cases) {
      const { runtime } = stubbed(stateDir, result);
      const out = await run(runtime, ['orphans'], stateDir);
      expect(out.code).toBe(1);
      expect(out.stdout).toHaveLength(1);
    }
  });
});

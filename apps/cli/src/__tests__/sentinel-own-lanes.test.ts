// The worktree count of `sentinel invariants` with a lane that is a git repository of its own.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AttemptRepositoryAdapter, InvariantSnapshotAdapter, type AttemptRecord } from '@fleet/work-execution';
import { afterEach, expect, it, vi } from 'vitest';

import { composeSentinelRun } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const root = mkdtempSync(join(tmpdir(), 'sentinel-own-lanes-'));
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('counts the lane that an attempt record in the state directory names', async () => {
  const clone = join(root, 'clone');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', clone);
  git('-C', clone, 'commit', '-q', '--allow-empty', '-m', 'base');
  const baseCommit = git('-C', clone, 'rev-parse', 'HEAD');
  const worktreePath = join(root, 'lanes', 'lane-1');
  git('-C', clone, 'update-ref', `refs/fleet/lane-base/fleet/run-1/${createHash('sha256').update(worktreePath).digest('hex').slice(0, 32)}`, baseCommit);
  const stateDir = join(root, 'state');
  const attempt = {
    id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath, baseCommit, state: 'running',
    outcome: null, briefDigest: 'b'.repeat(64), briefPackagePath: '.lane/brief.md', sessionId: null, completionReceipt: null, artifacts: null,
    runner: null, createdAtIso: NOW, updatedAtIso: NOW,
  } as AttemptRecord;
  const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
  const env = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: clone, FLEET_SENTINEL_WORKTREE_LIMIT: '10' };
  const capacity = async (record: AttemptRecord) => {
    await new AttemptRepositoryAdapter({ stateDir }).saveAttempt(record);
    await composeSentinelRun({ stateDir, now: () => NOW, env })({ nowIso: NOW, deadlineMs: 20_000 });
    return ((await read.mock.results.at(-1)?.value) as { snapshot: Record<string, unknown> }).snapshot.worktreeCapacity;
  };
  expect(await capacity(attempt)).toEqual({ available: 10, active: 0 });
  expect(await capacity({ ...attempt, id: 'attempt-2', laneFolder: { form: 'own', baseCommit, receivedHead: null } })).toEqual({ available: 10, active: 1 });
}, 60_000);

/** The receive step of a run whose lane folder is a git repository of its own: real git, in-memory records. */
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { performReceive } from '../../../application/use-cases/advance-lane-run/receive.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { heldPrefix } from '../LaneRepositoryCreate.helper.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { RUN, ownLane, storesFor, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

/** A collected lane with one commit; `received` is whether the clone has it, which the attempt's record never says. */
async function collectedLane(received: boolean) {
  const env = await ownLane();
  const head = commitFile(env.lane, 'work', 'work');
  if (received) {
    expect(await adapter().receiveLaneCommit({ ...env.target, commit: head })).toEqual({ outcome: 'received' });
  }
  return { env, head };
}

/** One receive step over the records of `env`. */
async function receiveStep(env: OwnLaneEnv, head: string) {
  const { attempt, run, reaper, workspace } = storesFor(env, { state: 'parked' });
  const latest = {
    ...attempt, artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'missing' },
  } as AttemptRecord;
  const attemptRepo = new AttemptRepositoryAdapter();
  await attemptRepo.saveAttempt(latest);
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  let entry = 0;
  const deps = {
    attemptRepo, runJournal, workOrderRepo: reaper.workOrderRepo, profileRead: reaper.profileRead,
    worktreeInspect: workspace, laneRepository: adapter(), artifactPort: { readChangedPaths: async () => ['work'] },
    attemptDiffFacts: { readAttemptDiffFacts: async () => ({ outcome: 'read', changedLines: 1, files: ['work'], patchBytes: 1, generatedPatchBytes: 0 }) },
    newUlid: () => `01JB0000000000000000000${String((entry += 1)).padStart(3, '0')}`,
  };
  const key = `${RUN}/r0/receive/0/a1@${head.slice(0, 12)}`;
  const result = await performReceive(
    { deps } as never, run, { latestAttempt: latest, attemptRecords: [latest], facts: { state: 'collecting' } } as never,
    { kind: 'act', step: 'receive', key } as never,
    { runId: RUN, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: '2026-12-30T10:00:00.000Z' },
  );
  const detail = (await runJournal.listForRun(RUN)).find(({ kind }) => kind === 'result')?.detail ?? null;
  return { result, detail, folder: (await attemptRepo.findAttemptById(latest.id))?.laneFolder };
}

describe('the receive step with a lane repository', () => {
  it('records a commit the clone already has when the lane folder is gone', async () => {
    const { env, head } = await collectedLane(true);
    rmSync(env.lane, { recursive: true });
    const { result, folder } = await receiveStep(env, head);
    expect(result).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'lane-received' });
    expect(folder).toEqual({ form: 'own', baseCommit: env.base, receivedHead: head });
    expect(env.inClone()).toBe(head);
  });

  it('gives no answer when the lane folder is gone and the clone does not have the commit', async () => {
    const { env, head } = await collectedLane(false);
    rmSync(env.lane, { recursive: true });
    const { result, folder } = await receiveStep(env, head);
    expect(result).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'receive-unknown' });
    expect(folder).toMatchObject({ receivedHead: null });
    expect(env.inClone()).toBeNull();
  });

  it.each<[string, (env: OwnLaneEnv) => void]>([
    ['a folder without a repository is at the path', (env) => { rmSync(env.lane, { recursive: true }); mkdirSync(env.lane); }],
    ['the folder is set aside next to its path', (env) => renameSync(env.lane, path.join(path.dirname(env.lane), `${heldPrefix(env.lane)}a`))],
  ])('gives no answer when %s, also for a commit the clone has', async (_name, change) => {
    const { env, head } = await collectedLane(true);
    change(env);
    const { result, detail, folder } = await receiveStep(env, head);
    expect(result).toMatchObject({ reasonCode: 'receive-unknown' });
    expect(detail).toBe('head-unreadable');
    expect(folder).toMatchObject({ receivedHead: null });
  });

  it('refuses a lane that went on after its commit was collected, also when the clone has that commit', async () => {
    const { env, head } = await collectedLane(true);
    const later = commitFile(env.lane, 'later', 'later');
    const { result, detail } = await receiveStep(env, head);
    expect(result).toMatchObject({ result: 'refused', reasonCode: 'receive-refused' });
    expect(detail).toBe('lane-head-moved');
    expect(git(env.lane, 'rev-parse', 'HEAD')).toBe(later);
  });
});

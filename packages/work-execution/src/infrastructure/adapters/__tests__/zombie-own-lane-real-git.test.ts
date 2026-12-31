/** The zombie pass with a lane repository whose work is on the default branch: real git, in-memory stores. */
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { ReapZombiesResult } from '../../../application/ports/in/ReapZombiesPort.in-port.js';
import { ReapZombiesUseCase, type ReapZombiesDependencies } from '../../../application/use-cases/ReapZombiesUseCase.use-case.js';
import { InMemoryReaperFindingRepositoryAdapter } from '../InMemoryReaperFindingRepositoryAdapter.adapter.js';
import { laneKey } from '../LaneRepositoryGit.helper.js';
import { adapter, commitFile, git, receive } from './lane-repository-fixture.js';
import { OWN_BRANCH, inHours, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

let ids = 0;
const newId = () => `01JB${String((ids += 1)).padStart(22, '0')}`;

/** A lane whose commit was received and merged. */
async function mergedLane() {
  const env = await ownLane();
  const head = commitFile(env.lane, 'work', 'work');
  await receive(env, head);
  git(env.clone, 'update-ref', 'refs/remotes/origin/main', head);
  return { ...env, head };
}

function zombies(env: OwnLaneEnv & { readonly head: string }, options: { readonly deps?: Partial<ReapZombiesDependencies>; readonly laneFolder?: null } = {}) {
  const watch = watching();
  const { attempt, profile, workspace } = storesFor(env, { executor: watch.executor, ...options });
  const journal: LaneRunJournalEntryRecord[] = [];
  const pullRequest = { number: 1, state: 'merged', headSha: env.head, headRef: OWN_BRANCH, isCrossRepository: false, baseRef: 'main', mergedAtIso: inHours(0), mergeCommitSha: env.head };
  const useCase = new ReapZombiesUseCase({
    attemptRepo: { listAllAttempts: async () => [attempt], findAttemptById: async () => attempt },
    executionJournal: {
      listActiveReservations: async () => [], listJournalEntriesForAttempt: async () => [],
      reserveCapacityAtomically: async () => ({ outcome: 'reserved' }), releaseCapacityReservation: async () => ({ outcome: 'released' }),
    },
    runJournal: {
      append: async (entry: LaneRunJournalEntryRecord) => { journal.push(entry); return { outcome: 'appended' }; },
      listForKey: async (key: string) => journal.filter((entry) => entry.key === key), listForRun: async () => [],
    },
    runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }) },
    attention: { recordAttentionItem: async () => ({ outcome: 'raised' }), listAttentionItems: async () => ({ items: [] }), clearAttentionItem: async () => ({ outcome: 'cleared' }) },
    reaperFindings: new InMemoryReaperFindingRepositoryAdapter(),
    newId,
    workspace,
    laneRepository: adapter(watch.executor),
    profiles: { listProjectProfiles: async () => ({ outcome: 'listed', profiles: [{ ...profile, defaultBranch: 'main' }] }) },
    forgeRead: { isConfigured: () => true, readPullRequest: async () => ({ outcome: 'found', pullRequest }) },
    computeDigest: (text: string) => laneKey(text).slice(0, 12),
    storeCallTimeoutMs: 60_000,
    ...options.deps,
  } as unknown as ReapZombiesDependencies);
  /** Two passes: the first reports what it found, the second may act on it. */
  const twice = async (between: () => void = () => undefined): Promise<ReapZombiesResult> => {
    const request = { projectId: 'project-a', policy: { graceMinutes: 5, repairs: { 'merged-worktree': true }, passBudgetSeconds: 600 } };
    await useCase.reapZombies({ ...request, nowIso: inHours(30) });
    between();
    return useCase.reapZombies({ ...request, nowIso: inHours(31) });
  };
  return { twice, journal, commands: watch.commands };
}
const found = (result: ReapZombiesResult) => result.findings.filter(({ kind }) => kind === 'merged-worktree');
const repaired = (result: ReapZombiesResult) => result.repairs.filter(({ kind }) => kind === 'merged-worktree');

describe('the zombie pass with a lane repository', () => {
  it('reports it, then removes it and releases its base', async () => {
    const env = await mergedLane();
    const { twice } = zombies(env);
    const result = await twice(() => expect(existsSync(env.lane)).toBe(true));
    expect(repaired(result)).toMatchObject([{ outcome: 'completed' }]);
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
    expect(env.keptBases()).toBe('');
    expect(env.inClone()).toBe(env.head);
  });

  it.each([
    ['a new file', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, 'new'), ''), 'recheck-ineligible'],
    ['a stash', (env: OwnLaneEnv) => { writeFileSync(path.join(env.lane, 'one'), 'x'); git(env.lane, 'stash', '-q'); }, 'lane-holds-other-work'],
  ])('keeps it when %s came between the two passes', async (_name, change, reason) => {
    const env = await mergedLane();
    const { twice, journal } = zombies(env);
    const result = await twice(() => change(env));
    expect(existsSync(env.lane)).toBe(true);
    expect(env.keptBases()).not.toBe('');
    // Nothing was begun, so a later pass can still remove it.
    expect(journal).toEqual([]);
    expect(repaired(result).map(({ reasonCode }) => reasonCode)).toEqual(reason === 'recheck-ineligible' ? [] : [reason]);
  });

  it('does not find a lane whose last commit is not on the default branch', async () => {
    const env = await mergedLane();
    commitFile(env.lane, 'more', 'more');
    expect(found(await zombies(env).twice())).toEqual([]);
    expect(existsSync(env.lane)).toBe(true);
  });

  it('claims nothing about a folder that is gone or set aside', async () => {
    const env = await mergedLane();
    renameSync(env.lane, path.join(env.target.worktreeRoot, `.fleet-held-${laneKey(env.lane)}-01234567-89ab-cdef-0123-456789abcdef`));
    expect(found(await zombies(env).twice())).toEqual([]);
    expect(readdirSync(env.target.worktreeRoot)).toHaveLength(1);
    rmSync(env.target.worktreeRoot, { recursive: true });
    expect(found(await zombies(env).twice())).toEqual([]);
    expect(env.keptBases()).not.toBe('');
  });

  it('says so when it cannot read what the clone keeps', async () => {
    const env = await mergedLane();
    git(env.clone, 'update-ref', 'refs/fleet/lane-base/odd', env.base);
    const result = await zombies(env).twice();
    expect(found(result)).toEqual([]);
    expect(result.unknown).toContainEqual({ subject: '', reason: 'lane-bases-unreadable' });
  });

  it('runs the same commands for worktrees while no record names a lane repository', async () => {
    const seen = [];
    for (const deps of [{ laneRepository: undefined }, {}]) {
      const env = await mergedLane();
      rmSync(env.lane, { recursive: true });
      git(env.clone, 'worktree', 'add', '-q', env.lane, OWN_BRANCH);
      const { twice, commands } = zombies(env, { deps, laneFolder: null });
      expect(repaired(await twice())).toMatchObject([{ outcome: 'completed' }]);
      expect(existsSync(env.lane)).toBe(false);
      const neutral = (arg: string) => arg.replaceAll(env.root, '<root>').replaceAll(env.head, '<head>').replaceAll(env.base, '<base>');
      // One read per process of the host, which come and go.
      seen.push(commands.filter((argv) => !argv.some((arg) => arg.startsWith('/proc/'))).map((argv) => argv.map(neutral)));
    }
    expect(seen[1]).toEqual(seen[0]);
  });
});

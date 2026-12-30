/** The parked release with a folder that is a git repository of its own: real git, in-memory stores. */
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  ReleaseParkedWorktreesUseCase, type ReleaseParkedWorktreesDependencies,
} from '../../../application/use-cases/ReleaseParkedWorktreesUseCase.use-case.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { WorktreeRecreateAdapter } from '../WorktreeRecreateAdapter.adapter.js';
import { laneKey } from '../LaneRepositoryGit.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { commitFile, git } from './lane-repository-fixture.js';
import { OWN_BRANCH, RUN, inHours, ownLane, storesFor, watching, type LaneFolder, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

interface Options {
  readonly archiving?: boolean;
  readonly laneFolder?: LaneFolder | null;
  readonly executor?: CommandExecutorPort;
  readonly deps?: Partial<ReleaseParkedWorktreesDependencies>;
}
function parked(env: OwnLaneEnv, options: Options = {}) {
  const { executor = new LocalExecutor(), laneFolder } = options;
  const stores = storesFor(env, { state: 'parked', executor, ...(laneFolder === undefined ? {} : { laneFolder }) });
  const run = {
    ...stores.run, parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'gating', questionId: null }, parkCount: 1,
  } as unknown as LaneRunRecord;
  const { workOrderRepo, attemptRepo, runJournal, executionJournal, profileRead, laneRepository } = stores.reaper;
  const executorForRecordedHost = () => ({ ok: true as const, executor });
  const deps = {
    runRepo: { list: async () => [run], get: async () => run },
    runJournal, attemptRepo, workOrderRepo, executionJournal, profileRead, laneRepository,
    workspace: stores.workspace,
    // The clone pushes the branch, as the real adapter does.
    remote: {
      pushBranch: async ({ repositoryRoot, headSha, branchName }: { repositoryRoot: string; headSha: string; branchName: string }) => {
        git(repositoryRoot, 'push', '-q', path.join(env.root, 'origin'), `${headSha}:refs/heads/${branchName}`);
        return { outcome: 'pushed' };
      },
      readRemoteBranchHead: async () => ({ outcome: 'read', headSha: git(path.join(env.root, 'origin'), 'rev-parse', OWN_BRANCH) }),
    },
    laneArchive: options.archiving === true ? stores.laneArchive : null,
    savedEdits: new WorktreeRecreateAdapter({ executorForRecordedHost }),
    isProxy: types.isProxy,
    storeCallTimeoutMs: 30_000,
    ...options.deps,
  } as unknown as ReleaseParkedWorktreesDependencies;
  const release = async (dryRun = false) => {
    const result = await new ReleaseParkedWorktreesUseCase(deps).releaseParkedWorktrees({ dryRun, nowIso: inHours(3), graceMinutes: 60 });
    if (result.outcome !== 'completed') throw new Error(JSON.stringify(result));
    const { released, refused, skipped } = result;
    return { released, refused, skipped };
  };
  return { release, deps, entries: stores.entries };
}
const refusedAs = (reason: string) => ({ released: [], refused: [{ runId: RUN, reason }], skipped: [] });
const skippedAs = (reason: string) => ({ released: [], refused: [], skipped: [{ runId: RUN, reason }] });

describe('the parked release with a repository of its own', () => {
  it('receives the last commit, pushes it, removes the folder and releases the base; later sweeps have nothing to do', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    const { release, entries } = parked(env);
    expect(await release()).toMatchObject({ released: [{ runId: RUN, headSha: head, branchName: OWN_BRANCH, patchPath: null }], refused: [], skipped: [] });
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
    expect(env.inClone()).toBe(head);
    expect(git(path.join(env.root, 'origin'), 'rev-parse', OWN_BRANCH)).toBe(head);
    expect(env.keptBases()).toBe('');
    const written = entries.length;
    expect(await release()).toEqual(skippedAs('already-gone'));
    expect(entries).toHaveLength(written);
  });

  it('with a lane archive, saves uncommitted and untracked files to a patch before the folder goes', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    writeFileSync(path.join(env.lane, 'new'), 'untracked');
    const { release } = parked(env, { archiving: true });
    const patchPath = `${env.lane}.attempt-1.park.patch`;
    expect(await release()).toMatchObject({ released: [{ headSha: head, patchPath }], refused: [] });
    const patch = readFileSync(patchPath, 'utf8');
    expect(patch).toContain('+edited');
    expect(patch).toContain('+untracked');
    expect(existsSync(env.lane)).toBe(false);
    expect(readdirSync(path.join(env.root, 'archive', RUN))).toHaveLength(1);
  });

  it.each([
    ['untracked files and no archive', 'patch-failed', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, 'new'), 'new')],
    ['another branch', 'branch-mismatch', (env: OwnLaneEnv) => { git(env.lane, 'checkout', '-q', '-b', 'other'); }],
    ['a stash', 'lane-repository:lane-holds-other-work', (env: OwnLaneEnv) => { writeFileSync(path.join(env.lane, 'one'), 'x'); git(env.lane, 'stash', '-q'); }],
    ['a half-made repository', 'lane-repository:not-a-lane-repository', (env: OwnLaneEnv) => rmSync(path.join(env.lane, '.git', 'HEAD'))],
    ['an unreadable head', 'lane-repository:unknown:lane-head-failed', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, '.git', 'HEAD'), 'ref: refs/heads/none\n')],
  ])('keeps a folder with %s, names why, and writes nothing', async (_name, reason, change) => {
    const env = await ownLane();
    change(env);
    const { release, entries } = parked(env);
    expect(await release()).toEqual(refusedAs(reason));
    expect(existsSync(path.join(env.lane, 'one'))).toBe(true);
    expect(entries).toEqual([]);
    expect(env.keptBases()).not.toBe('');
  });

  it('keeps the folder while a replacement of it is unfinished, or when nothing can work on a lane repository', async () => {
    const env = await ownLane();
    const replacing = { replacedCommit: env.base, commit: env.base, newBaseCommit: env.base };
    const unfinished = parked(env, { laneFolder: { form: 'own', baseCommit: env.base, receivedHead: env.base, replacing } });
    expect(await unfinished.release()).toEqual(refusedAs('lane-repository:replace-unfinished'));
    expect(await unfinished.release(true)).toEqual(refusedAs('lane-repository:replace-unfinished'));
    expect(await parked(env, { deps: { laneRepository: undefined } }).release()).toEqual(refusedAs('not-configured'));
    expect(existsSync(env.lane)).toBe(true);
  });

  it('a dry run changes neither folder nor clone, whether the folder is there or gone', async () => {
    const env = await ownLane();
    commitFile(env.lane, 'work', 'work');
    const refs = git(env.clone, 'for-each-ref');
    const { release, entries } = parked(env);
    expect(await release(true)).toEqual(skippedAs('dry-run'));
    rmSync(env.lane, { recursive: true });
    expect(await release(true)).toEqual(skippedAs('already-gone'));
    expect(git(env.clone, 'for-each-ref')).toBe(refs);
    expect(entries).toEqual([]);
  });

  it('a base that was not released with the folder is released by the next sweep', async () => {
    const env = await ownLane();
    const stores = parked(env);
    const port = stores.deps.laneRepository!;
    const failing = { secureLaneWork: port.secureLaneWork.bind(port), releaseLaneBase: async () => ({ outcome: 'unknown', reason: 'release-failed' }) as const };
    expect(await parked(env, { deps: { laneRepository: failing } }).release()).toMatchObject({ released: [{ runId: RUN }] });
    expect(existsSync(env.lane)).toBe(false);
    expect(env.keptBases()).not.toBe('');
    expect(await parked(env, { deps: { laneRepository: failing } }).release()).toEqual(refusedAs('lane-repository:unknown:release-failed'));
    expect(await stores.release()).toEqual(skippedAs('already-gone'));
    expect(env.keptBases()).toBe('');
  });

  it('puts a folder back that a stopped removal set aside, and releases it in the sweep after', async () => {
    const env = await ownLane();
    const name = `.fleet-held-${laneKey(env.lane)}-x`;
    renameSync(env.lane, path.join(env.target.worktreeRoot, name));
    const { release, entries } = parked(env);
    expect(await release(true)).toEqual(refusedAs('lane-repository:lane-set-aside'));
    expect(readdirSync(env.target.worktreeRoot)).toEqual([name]);
    expect(await release()).toEqual(refusedAs('lane-repository:lane-still-there'));
    expect(readdirSync(env.target.worktreeRoot)).toEqual(['lane-1']);
    expect(entries).toEqual([]);
    expect(await release()).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
  });

  it('puts the edits back when the removal is refused', async () => {
    const env = await ownLane();
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    const refusing = new Proxy(parked(env).deps.workspace!, {
      get: (target, key) => {
        if (key === 'removeWorktree') return async () => ({ outcome: 'refused', reason: 'busy' });
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(await parked(env, { archiving: true, deps: { workspace: refusing } }).release()).toEqual(refusedAs('remove-refused'));
    expect(readFileSync(path.join(env.lane, 'one'), 'utf8')).toBe('edited');
  });
});

describe('the parked release with a worktree', () => {
  it('runs the same git commands whether or not something can work on a lane repository, and calls that never', async () => {
    const env = await ownLane();
    const asked = vi.fn();
    const passes = [];
    for (const laneRepository of [undefined, { secureLaneWork: asked, releaseLaneBase: asked }]) {
      const worktree = { ...env, lane: path.join(env.target.worktreeRoot, 'linked') };
      git(env.clone, 'worktree', 'add', '-q', '-B', OWN_BRANCH, worktree.lane, env.base);
      const { executor, commands } = watching();
      const { release } = parked(worktree, { laneFolder: null, executor, deps: { laneRepository } });
      expect(await release()).toMatchObject({ released: [{ runId: RUN }], refused: [] });
      passes.push(commands.filter((argv) => argv.includes('git')));
    }
    expect(passes[1]).toEqual(passes[0]);
    expect(asked).not.toHaveBeenCalled();
  });
});

/** A lane repository whose `.git` is empty or damaged, below a folder that is a repository itself. With real git. */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { hasOwnGitFolder } from '../GitClonePinning.helper.js';
import { LaneDiffCheckAdapter } from '../LaneDiffCheckAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { LANE_HOST, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const DAMAGE: Record<string, (gitFolder: string) => void> = {
  empty: (at) => { rmSync(at, { recursive: true }); mkdirSync(at); },
  'without a readable HEAD': (at) => { writeFileSync(path.join(at, 'HEAD'), ''); },
};
const local = new LocalExecutor();
type Lane = OwnLaneEnv & { readonly outer: string; readonly outerHead: string; readonly laneHead: string };

/** The folder that holds the lanes is a repository of the same origin, with the lane's file committed and changed. */
async function laneBelowRepository(damage?: string): Promise<Lane> {
  const env = await ownLane();
  const outer = env.target.worktreeRoot;
  const laneHead = commitFile(env.lane, 'work', 'work');
  git(outer, 'init', '-q', '-b', 'main');
  git(outer, 'remote', 'add', 'origin', env.target.repositoryAddress);
  // The objects are those of the lane, from a copy that the damage does not reach.
  cpSync(path.join(env.lane, '.git/objects'), path.join(env.root, 'copy'), { recursive: true });
  writeFileSync(path.join(outer, '.git/objects/info/alternates'), `${path.join(env.root, 'copy')}\n`);
  git(outer, 'update-index', '--add', '--cacheinfo', `100644,${git(env.lane, 'rev-parse', 'HEAD:work')},lane-1/work`);
  git(outer, 'commit', '-q', '-m', 'outer');
  if (damage !== undefined) DAMAGE[damage]!(path.join(env.lane, '.git'));
  writeFileSync(path.join(env.lane, 'work'), 'changed');
  writeFileSync(path.join(env.lane, 'new'), 'new');
  return { ...env, outer, outerHead: git(outer, 'rev-parse', 'HEAD'), laneHead };
}
const workspaceOf = (lane: Lane) => new WorkspaceAdapter({
  executorForRecordedHost: () => ({ ok: true, executor: local }),
  laneRecords: { listAttemptsByWorktreePath: async () => [storesFor(lane).attempt] },
});
const place = (lane: Lane) => ({ worktreePath: lane.lane, recordedHost: LANE_HOST });
const edits = (lane: Lane) => [readFileSync(path.join(lane.lane, 'work'), 'utf8'), existsSync(path.join(lane.lane, 'new'))];

describe.each(Object.keys(DAMAGE))('a lane repository with a git folder that is %s', (damage) => {
  it('is one where git itself goes on in the folder above', async () => {
    const lane = await laneBelowRepository(damage);
    expect(git(lane.lane, 'rev-parse', 'HEAD')).toBe(lane.outerHead);
    expect(await hasOwnGitFolder(local, lane.lane, 30_000)).toBe(false);
  });

  it('is not inspected, reset, cleaned or committed', async () => {
    const lane = await laneBelowRepository(damage);
    const workspace = workspaceOf(lane);
    const index = git(lane.outer, 'ls-files', '-s');
    await expect(workspace.inspectWorktree({ ...place(lane), baseCommit: lane.base, expectedArtifactPaths: [] })).rejects.toThrow('no git folder of its own');
    expect(await workspace.resetWorktreeToHead(place(lane))).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(edits(lane)).toEqual(['changed', true]);
    expect(await workspace.removeUntrackedFiles(place(lane))).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(edits(lane)).toEqual(['changed', true]);
    expect(await workspace.commitLaneOutput({
      ...place(lane), attemptId: 'attempt-1', implementerModel: 'model', expectedHead: lane.outerHead, allowedPathPrefixes: ['lane-1'],
    })).toEqual({ outcome: 'error', reason: 'the lane has no git folder of its own' });
    expect(git(lane.outer, 'rev-parse', 'HEAD')).toBe(lane.outerHead);
    expect(git(lane.outer, 'ls-files', '-s')).toBe(index);
  });

  it('is not compared with a published head', async () => {
    const lane = await laneBelowRepository(damage);
    const request = { ...place(lane), publishedHead: lane.outerHead, attemptId: 'attempt-1', rebuildOnBranch: null };
    expect(await workspaceOf(lane).keepPublishedHead(request)).toEqual({ outcome: 'error', reason: 'the lane has no git folder of its own' });
  });

  it('gives no answer whether one commit descends from another', async () => {
    const lane = await laneBelowRepository(damage);
    git(lane.outer, 'commit', '-q', '--allow-empty', '-m', 'next');
    const request = { ...place(lane), ancestorCommit: lane.outerHead, descendantCommit: git(lane.outer, 'rev-parse', 'HEAD') };
    expect(await workspaceOf(lane).isStrictDescendant(request)).toEqual({ outcome: 'unknown', reason: 'the lane has no git folder of its own' });
  });

  it('is not refreshed from main', async () => {
    const lane = await laneBelowRepository(damage);
    writeFileSync(path.join(lane.outer, '.git/info/exclude'), '*\n');
    git(lane.outer, 'checkout', '-q', '--', 'lane-1/work');
    git(lane.outer, 'update-ref', 'refs/remotes/origin/main', lane.base);
    const { executor, commands } = watching();
    const workspace = new WorkspaceAdapter({ executor, laneRecords: { listAttemptsByWorktreePath: async () => [storesFor(lane).attempt] } });
    const request = { ...place(lane), oldBaseCommit: lane.outerHead, headCommit: lane.outerHead };
    expect(await workspace.refreshFromMain(request)).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(commands.filter((argv) => argv.includes('fetch'))).toEqual([]);
    expect(git(lane.outer, 'rev-parse', 'HEAD')).toBe(lane.outerHead);
  });

  it('has no saved patch that matches it', async () => {
    const lane = await laneBelowRepository();
    const workspace = workspaceOf(lane);
    const request = { ...place(lane), patchPath: path.join(lane.root, 'patch') };
    expect(await workspace.preserveWorktreeEdits(request)).toMatchObject({ outcome: 'preserved' });
    expect(await workspace.verifySavedPatch(request)).toBe(true);
    expect(await workspace.verifySavedPatchExact(request)).toBe(true);
    const saved = readFileSync(request.patchPath, 'utf8');
    DAMAGE[damage]!(path.join(lane.lane, '.git'));
    const { executor, commands } = watching();
    const damaged = new WorkspaceAdapter({
      executor, laneRecords: { listAttemptsByWorktreePath: async () => [storesFor(lane).attempt] },
    });
    expect(await damaged.verifySavedPatch(request)).toBe(false);
    expect(await damaged.verifySavedPatchExact(request)).toBe(false);
    expect(readFileSync(request.patchPath, 'utf8')).toBe(saved);
    expect(commands.some((argv) => argv.includes('apply') || argv.includes('cmp'))).toBe(false);
  });

  it('gives no answer for its patch, its diff check and its folder', async () => {
    const lane = await laneBelowRepository(damage);
    expect(await workspaceOf(lane).preserveWorktreeEdits({ ...place(lane), patchPath: path.join(lane.root, 'patch') })).toEqual({ outcome: 'refused', reason: 'git-refused' });
    // As the repository above has it committed: read there, the folder would be clean.
    git(lane.outer, 'checkout', '-q', '--', 'lane-1/work');
    writeFileSync(path.join(lane.outer, '.git/info/exclude'), '*\n');
    expect(git(lane.lane, 'status', '--porcelain')).toBe('');
    const request = { worktreePath: lane.lane, laneFolder: 'own' as const, baseCommit: lane.outerHead, allowedPathPrefixes: ['lane-1'] };
    expect(await new LaneDiffCheckAdapter(local).checkLaneDiff(request)).toMatchObject({ outcome: 'error' });
    expect(await new LaneDiffCheckAdapter(local).checkLaneDiff({ ...request, laneFolder: 'worktree' })).toMatchObject({ outcome: 'clean' });
    expect(await new LaneDiffCheckAdapter(local).checkLaneDiffCommitRange({ ...request, headCommit: lane.outerHead })).toMatchObject({ outcome: 'error' });
    expect(await adapter().readLaneFolder(lane.target)).toEqual({ outcome: 'refused', reason: 'not-a-lane-repository' });
    expect(await adapter().secureLaneWork({ ...lane.target, commit: lane.outerHead })).toEqual({ outcome: 'refused', reason: 'not-a-lane-repository' });
  });
});

describe('a lane repository below another repository', () => {
  it('is read, cleaned and reset by its own git folder when that is whole', async () => {
    const lane = await laneBelowRepository();
    const workspace = workspaceOf(lane);
    expect(await workspace.inspectWorktree({ ...place(lane), baseCommit: lane.base, expectedArtifactPaths: [] })).toMatchObject({ checkedOutCommit: lane.laneHead });
    expect(await adapter().readLaneFolder(lane.target)).toMatchObject({ outcome: 'present', head: lane.laneHead });
    expect(await workspace.isStrictDescendant({ ...place(lane), ancestorCommit: lane.base, descendantCommit: lane.laneHead })).toEqual({ outcome: 'strict-descendant' });
    expect(await workspace.keepPublishedHead({ ...place(lane), publishedHead: lane.base, attemptId: 'attempt-1', rebuildOnBranch: null })).toEqual({ outcome: 'contained' });
    expect(await workspace.removeUntrackedFiles(place(lane))).toEqual({ outcome: 'removed' });
    expect(await workspace.resetWorktreeToHead(place(lane))).toEqual({ outcome: 'reset', headCommit: lane.laneHead });
    // The clone holds the received commits, so the branch of such a lane is never rebuilt on main.
    expect(await workspace.refreshFromMain({ ...place(lane), oldBaseCommit: lane.base, headCommit: lane.laneHead })).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(git(lane.lane, 'rev-parse', 'HEAD')).toBe(lane.laneHead);
    expect(edits(lane)).toEqual(['work', false]);
  });

  it('runs the same commands in a linked worktree with its record as without one', async () => {
    const lane = await laneBelowRepository();
    const linked = path.join(lane.root, 'linked');
    git(lane.clone, 'config', 'user.name', 't');
    git(lane.clone, 'config', 'user.email', 't@example.invalid');
    git(lane.clone, 'worktree', 'add', '-q', '-b', 'linked', linked, lane.base);
    const run = async (records: readonly unknown[] | null) => {
      const { executor, commands } = watching();
      const workspace = new WorkspaceAdapter({
        executor, ...(records === null ? {} : { laneRecords: { listAttemptsByWorktreePath: async () => records as never } }),
      });
      const at = { worktreePath: linked, recordedHost: LANE_HOST };
      writeFileSync(path.join(linked, 'one'), 'ONE');
      writeFileSync(path.join(linked, 'new'), 'new');
      const answers = [
        await workspace.inspectWorktree({ ...at, baseCommit: lane.base, expectedArtifactPaths: [] }),
        await workspace.isStrictDescendant({ ...at, ancestorCommit: lane.outerHead, descendantCommit: lane.base }),
        await workspace.keepPublishedHead({ ...at, publishedHead: lane.base, attemptId: 'attempt-1', rebuildOnBranch: null }),
        await workspace.removeUntrackedFiles(at),
        await workspace.resetWorktreeToHead(at),
        await workspace.refreshFromMain({ ...at, oldBaseCommit: lane.base, headCommit: lane.base }),
        await workspace.commitLaneOutput({ ...at, attemptId: 'attempt-1', implementerModel: 'model', expectedHead: lane.base, allowedPathPrefixes: ['one'] }),
      ];
      return { answers, commands };
    };
    const before = await run(null);
    expect(before.answers).toMatchObject([{ checkedOutCommit: lane.base }, { outcome: 'unknown' }, { outcome: 'contained' }, { outcome: 'removed' }, { outcome: 'reset' }, { outcome: 'refreshed', newHeadCommit: lane.base }, { outcome: 'nothing-to-commit' }]);
    expect(await run([{ ...storesFor(lane, { laneFolder: null }).attempt, worktreePath: linked }])).toEqual(before);
  });
});

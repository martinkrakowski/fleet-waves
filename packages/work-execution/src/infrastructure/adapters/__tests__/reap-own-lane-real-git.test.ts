/** The lane reaper with a folder that is a git repository of its own: real git, in-memory stores. */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { ReapLaneWorktreesUseCase, type ReapLaneWorktreesDependencies } from '../../../application/use-cases/ReapLaneWorktreesUseCase.use-case.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { OWN_BRANCH, RUN, inHours, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

type StoreOptions = Parameters<typeof storesFor>[1];
async function reap(
  env: OwnLaneEnv,
  options: StoreOptions & { readonly dryRun?: boolean; readonly nowIso?: string; readonly deps?: Partial<ReapLaneWorktreesDependencies>; readonly request?: object } = {},
  stores = storesFor(env, options),
) {
  const report = await new ReapLaneWorktreesUseCase({ ...stores.reaper, ...options.deps }).reapLaneWorktrees({
    dryRun: options.dryRun ?? false, nowIso: options.nowIso ?? inHours(0), ...options.request,
  });
  if (report.outcome !== 'reaped') throw new Error(JSON.stringify(report));
  return report;
}
const refusedAs = (reason: string) => ({ removed: [], alreadyRemoved: [], refused: [{ runId: RUN, reason }] });
const GONE = { removed: [], alreadyRemoved: [{ runId: RUN }], refused: [] };

describe('the lane reaper with a repository of its own', () => {
  it('receives the last commit, removes the folder, releases the base, and then finds nothing left to do', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    expect(env.inClone()).toBeNull();
    const stores = storesFor(env);
    expect(await reap(env, {}, stores)).toMatchObject({ removed: [{ runId: RUN }], refused: [], alreadyRemoved: [] });
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
    expect(env.inClone()).toBe(head);
    expect(git(env.clone, 'show', `${OWN_BRANCH}:work`)).toBe('work');
    expect(env.keptBases()).toBe('');
    const written = stores.entries.length;
    expect(await reap(env, {}, stores)).toMatchObject(GONE);
    expect(stores.entries).toHaveLength(written);
  });

  it('is not taken for gone when the clone lists other folders next to it and not this one', async () => {
    const env = await ownLane();
    git(env.clone, 'worktree', 'add', '-q', '-b', 'neighbour', path.join(env.target.worktreeRoot, 'neighbour'));
    writeFileSync(path.join(env.lane, 'new'), 'new');
    const stores = storesFor(env);
    expect(await reap(env, {}, stores)).toMatchObject(refusedAs('dirty'));
    expect(stores.entries).toEqual([]);
  });

  it('removes the folder of a lane that never committed', async () => {
    const env = await ownLane();
    expect(await reap(env)).toMatchObject({ removed: [{ runId: RUN }], refused: [] });
    expect(existsSync(env.lane)).toBe(false);
  });

  it.each([
    ['an uncommitted change', 'dirty', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, 'one'), 'changed')],
    ['an untracked file', 'dirty', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, 'new'), 'new')],
    ['a stash', 'lane-holds-other-work', (env: OwnLaneEnv) => { writeFileSync(path.join(env.lane, 'one'), 'x'); git(env.lane, 'stash', '-q'); }],
    ['a history the clone cannot join', 'not-a-fast-forward', (env: OwnLaneEnv) => {
      const tree = git(env.lane, 'rev-parse', 'HEAD^{tree}');
      git(env.clone, 'update-ref', `refs/heads/${OWN_BRANCH}`, git(env.clone, 'commit-tree', tree, '-p', env.base, '-m', 'other'));
      commitFile(env.lane, 'work', 'work');
    }],
    ['a half-made repository', 'not-a-lane-repository', (env: OwnLaneEnv) => rmSync(path.join(env.lane, '.git', 'HEAD'))],
    ['settings of its own', 'lane-config-untrusted', (env: OwnLaneEnv) => { git(env.lane, 'config', 'core.fsmonitor', '/bin/false'); }],
    ['an unreadable head', 'unknown:inspect-unknown', (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, '.git', 'HEAD'), 'ref: refs/heads/none\n')],
    ['a base ref of another commit', 'base-differs', (env: OwnLaneEnv) => { git(env.clone, 'update-ref', env.keptBases(), `${env.base}~1`); }],
  ])('keeps a folder with %s, and writes nothing', async (_name, reason, change) => {
    const env = await ownLane();
    change(env);
    const stores = storesFor(env);
    const result = await reap(env, {}, stores);
    expect(result).toMatchObject({ removed: [], alreadyRemoved: [] });
    expect(result.refused).toEqual([{ runId: RUN, reason: expect.stringMatching(reason.startsWith('unknown:') ? /^unknown:/ : new RegExp(`^${reason}$`)) }]);
    expect(existsSync(path.join(env.lane, 'one'))).toBe(true);
    expect(env.keptBases()).not.toBe('');
    expect(stores.entries).toEqual([]);
  });

  it('keeps the folder while a replacement of it is unfinished', async () => {
    const env = await ownLane();
    const replacing = { replacedCommit: env.base, commit: env.base, newBaseCommit: env.base };
    const laneFolder = { form: 'own', baseCommit: env.base, receivedHead: null, replacing } as const;
    expect(await reap(env, { laneFolder })).toMatchObject(refusedAs('replace-unfinished'));
    expect(await reap(env, { laneFolder, dryRun: true })).toMatchObject(refusedAs('replace-unfinished'));
    expect(existsSync(env.lane)).toBe(true);
  });

  it('keeps the folder when nothing can work on a lane repository, or the project has no address', async () => {
    const env = await ownLane();
    expect(await reap(env, { deps: { laneRepository: undefined } })).toMatchObject(refusedAs('not-configured'));
    const { profile } = storesFor(env);
    const profileRead = { readProjectProfile: async () => ({ ...profile, repository: null }) } as never;
    expect(await reap(env, { deps: { profileRead } })).toMatchObject(refusedAs('record-malformed'));
    expect(existsSync(env.lane)).toBe(true);
  });

  it('a dry run tells what a pass would do, and changes neither folder nor clone', async () => {
    const env = await ownLane();
    const refs = git(env.clone, 'for-each-ref');
    expect(await reap(env, { dryRun: true })).toMatchObject({ removed: [{ runId: RUN }], refused: [] });
    commitFile(env.lane, 'work', 'work');
    expect(await reap(env, { dryRun: true })).toMatchObject(refusedAs('lane-not-received'));
    expect(git(env.clone, 'for-each-ref')).toBe(refs);
    expect(existsSync(env.lane)).toBe(true);
    rmSync(env.lane, { recursive: true });
    const stores = storesFor(env);
    expect(await reap(env, { dryRun: true }, stores)).toMatchObject(GONE);
    expect(git(env.clone, 'for-each-ref')).toBe(refs);
    expect(stores.entries).toEqual([]);
  });

  it('ends a folder that is already gone by releasing what the record names, and records it once', async () => {
    const env = await ownLane();
    const other = { ...env.target, worktreePath: `${env.lane}-2`, branchName: 'fleet/run-2' };
    await adapter().createLaneRepository(other);
    rmSync(env.lane, { recursive: true });
    const stores = storesFor(env);
    expect(await reap(env, {}, stores)).toMatchObject(GONE);
    expect(env.keptBases()).toContain('fleet/run-2');
    expect(env.keptBases()).not.toContain(OWN_BRANCH);
    expect(existsSync(other.worktreePath)).toBe(true);
    expect(stores.entries).toHaveLength(1);
  });

  it('releases the next base when a replacement stopped after the clone already kept that one', async () => {
    const env = await ownLane();
    rmSync(env.lane, { recursive: true });
    const replacing = { replacedCommit: env.base, commit: env.base, newBaseCommit: env.base };
    const laneFolder = { form: 'own', baseCommit: git(env.clone, 'rev-parse', `${env.base}~1`), receivedHead: null, replacing } as const;
    expect(await reap(env, { laneFolder })).toMatchObject(GONE);
    expect(env.keptBases()).toBe('');
  });

  it('records no removal until the base is released, and the next pass finishes it', async () => {
    const env = await ownLane();
    const stores = storesFor(env);
    const laneRepository = { ...bound(stores), releaseLaneBase: async () => ({ outcome: 'unknown', reason: 'release-failed' }) as const };
    expect(await reap(env, { deps: { laneRepository } }, stores)).toMatchObject(refusedAs('unknown:release-failed'));
    expect(existsSync(env.lane)).toBe(false);
    expect(stores.entries).toEqual([]);
    expect(await reap(env, { deps: { laneRepository } }, stores)).toMatchObject(refusedAs('unknown:release-failed'));
    expect(stores.entries).toEqual([]);
    expect(await reap(env, {}, stores)).toMatchObject(GONE);
    expect(env.keptBases()).toBe('');
    expect(stores.entries).toHaveLength(1);
  });

  it.each([['throws', async () => { throw new Error('x'); }], ['never answers', () => new Promise<never>(() => undefined)]])(
    'keeps the folder when the call that secures its work %s', async (_name, secureLaneWork) => {
      const env = await ownLane();
      const stores = storesFor(env);
      // The deadline of every call is long enough for the reads of this one lane.
      const deps = { laneRepository: { ...bound(stores), secureLaneWork }, storeCallTimeoutMs: 5_000 };
      expect(await reap(env, { deps }, stores)).toMatchObject(refusedAs('unknown:lane-secure'));
      expect(existsSync(env.lane)).toBe(true);
    });

  it('keeps the folder, and names why, when it holds more work by the time it would be removed', async () => {
    const env = await ownLane();
    const stores = storesFor(env);
    const port = bound(stores);
    const secureLaneWork: typeof port.secureLaneWork = async (request) => {
      const answer = await port.secureLaneWork(request);
      const late = git(env.lane, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'late');
      git(env.lane, 'update-ref', 'refs/heads/late', late);
      return answer;
    };
    expect(await reap(env, { deps: { laneRepository: { ...port, secureLaneWork } } }, stores)).toMatchObject(refusedAs('lane-holds-other-work'));
    expect(existsSync(env.lane)).toBe(true);
  });

  it('a removal that stopped after it set the folder aside is settled by the next pass and finished by the one after', async () => {
    const env = await ownLane();
    commitFile(env.lane, 'work', 'work');
    const lost: CommandExecutorPort = {
      run: async (argv, options) => {
        if (stopped || argv.includes('fleet-put-back')) throw new Error('stopped');
        const result = await new LocalExecutor().run(argv, options);
        stopped = argv.includes('fleet-set-aside');
        return result;
      },
    };
    let stopped = false;
    const { refused } = await reap(env, {}, storesFor(env, { executor: lost }));
    const [name] = readdirSync(env.target.worktreeRoot);
    expect(refused).toEqual([{ runId: RUN, reason: expect.stringMatching(/^unknown:lane-set-aside:/) }]);
    expect(name).toMatch(/^\.fleet-held-/);
    expect(refused).toEqual([{ runId: RUN, reason: `unknown:lane-set-aside:${name}` }]);
    const stores = storesFor(env);
    expect(await reap(env, { dryRun: true }, stores)).toMatchObject(refusedAs('lane-set-aside'));
    expect(readdirSync(env.target.worktreeRoot)).toEqual([name]);
    expect(await reap(env, {}, stores)).toMatchObject(refusedAs('lane-still-there'));
    expect(stores.entries).toEqual([]);
    expect(readFileSync(path.join(env.lane, 'work'), 'utf8')).toBe('work');
    expect(await reap(env, {}, stores)).toMatchObject({ removed: [{ runId: RUN }], refused: [] });
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
  });

  it('a run that was stopped is archived in full from its own repository before the folder goes', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    // The default branch went on after the lane began; the lane does not know it.
    git(env.clone, 'fetch', '-q', '--unshallow');
    git(env.clone, 'update-ref', 'refs/remotes/origin/main', commitFile(env.clone, 'later', 'later'));
    const stores = storesFor(env, { state: 'stopped' });
    const deps = {
      laneArchive: stores.laneArchive,
      graceReap: { graceMs: 72 * 3_600_000, bundleDir: path.join(env.root, 'bundles') },
      forgeRead: { listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }) } as never,
    };
    const { profile } = stores;
    const recent = { deps, nowIso: inHours(0.5) };
    expect(profile.repository).toBe(env.target.repositoryAddress);
    expect(await reap(env, recent, stores)).toMatchObject(refusedAs('unpublished-work-recent'));
    expect(existsSync(env.lane)).toBe(true);
    // The forge's repository is not a folder, so this step is asked for a run that has been idle for a week.
    expect(await reap(env, { deps, nowIso: inHours(24 * 8) }, stores)).toMatchObject({ removed: [{ runId: RUN }], refused: [] });
    const [version] = readdirSync(path.join(env.root, 'archive', RUN));
    const saved = readdirSync(path.join(env.root, 'archive', RUN, version!));
    expect(saved).toContain(`${RUN}.${head.slice(0, 12)}.bundle`);
    expect(existsSync(env.lane)).toBe(false);
  });

  it('saves the uncommitted files of a merged run to a patch next to the folder before it is removed, as for a worktree', async () => {
    const env = await ownLane();
    writeFileSync(path.join(env.lane, 'new'), 'left over');
    const result = await reap(env, { nowIso: inHours(30), request: { archiveUncollected: true } });
    expect(result).toMatchObject({ removed: [{ runId: RUN, patchPath: `${env.lane}.attempt-1.patch` }], refused: [] });
    expect(existsSync(env.lane)).toBe(false);
    expect(readFileSync(`${env.lane}.attempt-1.patch`, 'utf8')).toContain('+left over');
  });

  it('names an overdue folder that stays, and none that is gone', async () => {
    const env = await ownLane();
    writeFileSync(path.join(env.lane, 'new'), 'new');
    const request = { archiveUncollected: true };
    const kept = await reap(env, { nowIso: inHours(30), request, state: 'stopped' });
    expect(kept).toMatchObject(refusedAs('dirty'));
    expect(kept.overdue).toEqual([{ runId: RUN, projectId: 'project-a', reason: 'dirty' }]);
    rmSync(env.lane, { recursive: true });
    const remembered = { archiveUncollected: true, skipRunIds: [RUN] };
    expect(await reap(env, { nowIso: inHours(30), request: remembered, state: 'stopped' })).not.toHaveProperty('overdue');
  });
});

describe('the lane reaper with a worktree', () => {
  it('runs the same commands whether or not something can work on a lane repository, and calls that never', async () => {
    const env = await ownLane();
    const asked = vi.fn();
    const laneRepository = { secureLaneWork: asked, releaseLaneBase: asked };
    const passes = [];
    for (const deps of [{ laneRepository: undefined }, { laneRepository }]) {
      const worktree = { ...env, lane: path.join(env.target.worktreeRoot, 'linked') };
      git(env.clone, 'worktree', 'add', '-q', '-B', OWN_BRANCH, worktree.lane, env.base);
      const { executor, commands } = watching();
      const stores = storesFor(worktree, { laneFolder: null, executor });
      expect(await reap(worktree, { deps }, stores)).toMatchObject({ removed: [{ runId: RUN }], refused: [] });
      // Which processes are asked for their folder depends on what else runs on this host.
      passes.push(commands.filter((argv) => argv.includes('git')));
    }
    expect(passes[1]).toEqual(passes[0]);
    expect(passes[0]!.filter((argv) => argv.includes('worktree') && argv.includes('remove'))).toHaveLength(1);
    expect(asked).not.toHaveBeenCalled();
  });
});

/** The port's two calls of the stores, so that one of them can be replaced. */
function bound({ reaper }: ReturnType<typeof storesFor>) {
  const port = reaper.laneRepository!;
  return {
    secureLaneWork: port.secureLaneWork.bind(port) as typeof port.secureLaneWork,
    releaseLaneBase: port.releaseLaneBase.bind(port) as typeof port.releaseLaneBase,
  };
}

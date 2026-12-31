/** The readers that count lanes, with a lane repository among them: real git, in-memory stores. */
import { mkdirSync, rmSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { InventoryRelaunchUseCase, type InventoryRelaunchDependencies } from '../../../application/use-cases/InventoryRelaunchUseCase.use-case.js';
import { InvariantSnapshotAdapter } from '../InvariantSnapshotAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { laneKey } from '../LaneRepositoryGit.helper.js';
import { adapter, git } from './lane-repository-fixture.js';
import { LANE_HOST, OWN_BRANCH, RUN, inHours, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const WORKTREE = { laneFolder: null } as const;

describe('the worktree count of the invariants', () => {
  async function capacity(env: OwnLaneEnv, ownLanePaths?: () => Promise<unknown>, executor: CommandExecutorPort = new LocalExecutor(), deadlineMs = 30_000) {
    const read = await new InvariantSnapshotAdapter({
      executor, driverUnitName: 'driver.service', worktreeClonePath: env.clone, worktreeLimit: 10, worktreeFilesystemPath: env.root,
      ...(ownLanePaths === undefined ? {} : { readers: { ownLanePaths } }),
    }).read(deadlineMs);
    return (read as unknown as { snapshot: { worktreeCapacity: unknown } }).snapshot.worktreeCapacity;
  }

  it('adds the lanes that a record names and the clone keeps a base for, once each', async () => {
    const env = await ownLane();
    git(env.clone, 'worktree', 'add', '-q', '-b', 'other', `${env.lane}-worktree`);
    mkdirSync(`${env.lane}-unknown`);
    expect(await capacity(env)).toEqual({ available: 10, active: 1 });
    expect(await capacity(env, async () => [env.lane, env.lane, `${env.lane}-removed`])).toEqual({ available: 10, active: 2 });
    // Not what lies on the disk: the folder is gone, and the run still has its lane.
    rmSync(env.lane, { recursive: true });
    expect(await capacity(env, async () => [env.lane])).toEqual({ available: 10, active: 2 });
    await adapter().releaseLaneBase(env.target);
    expect(await capacity(env, async () => [env.lane])).toEqual({ available: 10, active: 1 });
  });

  it('is unavailable when the records or the clone cannot be read', async () => {
    const env = await ownLane();
    expect(await capacity(env, () => Promise.reject(new Error('unreadable')))).toEqual({ unavailable: true });
    expect(await capacity(env, async () => ({ unavailable: true }))).toEqual({ unavailable: true });
    const real = new LocalExecutor();
    const failing: CommandExecutorPort = {
      run: (argv, options) => (argv.includes('for-each-ref') ? Promise.reject(new Error('lost')) : real.run(argv, options)),
    };
    expect(await capacity(env, async () => [env.lane], failing)).toEqual({ unavailable: true });
  });

  it('is unavailable when the records are not read within the time limit', async () => {
    const env = await ownLane();
    const never = vi.fn(() => new Promise<unknown>(() => undefined));
    expect(await capacity(env, never, undefined, 3_000)).toEqual({ unavailable: true });
    expect(never).toHaveBeenCalledOnce();
  });

  it('runs the same commands while no record names a lane repository', async () => {
    const env = await ownLane();
    const [before, after] = [watching(), watching()];
    await capacity(env, undefined, before.executor);
    await capacity(env, async () => [], after.executor);
    expect(after.commands).toEqual(before.commands);
  });
});

describe('the relaunch inventory', () => {
  async function inventory(env: OwnLaneEnv, options: { readonly stores?: Parameters<typeof storesFor>[1]; readonly runs?: readonly unknown[]; readonly deps?: Partial<InventoryRelaunchDependencies> } = {}) {
    const watch = watching();
    const { attempt, run, workspace } = storesFor(env, { ...options.stores, executor: watch.executor });
    const result = await new InventoryRelaunchUseCase({
      runRepo: { list: async () => options.runs ?? [run] },
      attemptRepo: { listAllAttempts: async () => [attempt] },
      workspace,
      halt: { read: async () => ({ state: 'clear' }) },
      driverLease: { read: async () => null },
      runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }) },
      laneRepository: adapter(watch.executor),
      repositoryAddressOf: async () => env.target.repositoryAddress,
      computeDigest: laneKey,
      ...options.deps,
    } as unknown as InventoryRelaunchDependencies).inventoryRelaunch({
      nowIso: inHours(0), hostName: null,
      clones: [{ projectId: 'project-a', hostName: 'lane-host', clonePath: env.clone, worktreeRoot: env.target.worktreeRoot, recordedHost: LANE_HOST }],
    });
    if (result.outcome !== 'inventoried') throw new Error(JSON.stringify(result));
    return { host: result.hosts[0]!, commands: watch.commands };
  }
  const flags = ({ riskFlags }: { riskFlags: readonly { code: string; count: number }[] }) => Object.fromEntries(riskFlags.map(({ code, count }) => [code, count]));

  it('lists a lane repository like a worktree, with its run or its attempt', async () => {
    const env = await ownLane();
    const { host } = await inventory(env);
    expect(host.lanes).toMatchObject([{ population: 'conducted', worktreePath: env.lane, runId: RUN, ownership: 'proven', runnerState: 'idle' }]);
    expect(flags(host)).toEqual({});
    expect((await inventory(env, { runs: [] })).host.lanes).toMatchObject([{ population: 'attempt-recorded', attemptId: 'attempt-1' }]);
  });

  it('leaves out a lane whose folder is gone, and counts one it cannot read as unknown', async () => {
    const env = await ownLane();
    git(env.lane, 'config', 'core.fsmonitor', '/bin/false');
    const refused = await inventory(env);
    expect(refused.host.lanes).toEqual([]);
    expect(flags(refused.host)).toEqual({ 'unknown-worktree-read': 1 });
    rmSync(env.lane, { recursive: true });
    const gone = await inventory(env);
    expect(gone.host.lanes).toEqual([]);
    expect(flags(gone.host)).toEqual({});
  });

  it.each([
    ['nothing can read lane repositories', { laneRepository: undefined }],
    ['the project has no address', { repositoryAddressOf: async () => null }],
    ['the project cannot be read', { repositoryAddressOf: () => Promise.reject(new Error('unreadable')) }],
  ])('counts a record of one as unknown when %s', async (_name, deps) => {
    const { host } = await inventory(await ownLane(), { deps });
    expect(host.lanes).toEqual([]);
    expect(flags(host)).toEqual({ 'unknown-worktree-read': 1 });
  });

  it('runs the same commands for worktrees while no record names a lane repository', async () => {
    const env = await ownLane();
    rmSync(env.lane, { recursive: true });
    git(env.clone, 'worktree', 'add', '-q', '-b', OWN_BRANCH, env.lane);
    const before = await inventory(env, { stores: WORKTREE, deps: { laneRepository: undefined } });
    const after = await inventory(env, { stores: WORKTREE });
    expect(after.commands).toEqual(before.commands);
    expect(after.host).toEqual(before.host);
    expect(after.host.lanes).toHaveLength(1);
  });
});

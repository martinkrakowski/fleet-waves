/** What a clone keeps for lane repositories, with real git: the kept base commits, and what stopped receives left. */
import { existsSync, lutimesSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { laneKey } from '../LaneRepositoryGit.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { BRANCH, StoppingExecutor, adapter, cloneState, commitFile, git, setup, withLane, type Env } from './lane-repository-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const cloneOf = ({ target }: Env) => ({ clonePath: target.clonePath, repositoryAddress: target.repositoryAddress, recordedHost: null as never });
const incoming = (env: Env) => path.join(env.clone, '.git', 'fleet-incoming');
const ID = '01234567-89ab-cdef-0123-456789abcdef';

describe('listing the base commits a clone keeps', () => {
  it('names the lane folder for each requested path, and none for a folder nobody asked about', async () => {
    const env = await withLane();
    const second = { ...env.target, worktreePath: `${env.lane}-2`, branchName: 'fleet/run-2' };
    await adapter().createLaneRepository(second);
    const before = cloneState(env.clone);
    const worktreePaths = [env.lane, `${env.lane}-3`];
    expect(await adapter().listLaneBases({ ...cloneOf(env), worktreePaths })).toEqual({
      outcome: 'listed',
      bases: [
        { branchName: BRANCH, baseCommit: env.base, worktreePath: env.lane },
        { branchName: 'fleet/run-2', baseCommit: env.base, worktreePath: null },
      ],
    });
    expect(cloneState(env.clone)).toEqual(before);
  });

  it('answers from the clone alone: the same when the lane folder is gone, and nothing once its base is released', async () => {
    const env = await withLane();
    rmSync(env.lane, { recursive: true });
    const ask = () => adapter().listLaneBases({ ...cloneOf(env), worktreePaths: [env.lane] });
    expect(await ask()).toMatchObject({ outcome: 'listed', bases: [{ worktreePath: env.lane }] });
    await adapter().releaseLaneBase(env.target);
    expect(await ask()).toEqual({ outcome: 'listed', bases: [] });
  });

  it('does not leave out a ref it cannot place or read', async () => {
    const env = await withLane();
    const ask = () => adapter().listLaneBases({ ...cloneOf(env), worktreePaths: [] });
    git(env.clone, 'update-ref', 'refs/fleet/lane-base/odd', env.base);
    expect(await ask()).toEqual({ outcome: 'unknown', reason: 'lane-bases-failed' });
    git(env.clone, 'update-ref', '-d', 'refs/fleet/lane-base/odd');
    writeFileSync(path.join(env.clone, '.git/refs/fleet/lane-base/broken'), 'x\n');
    expect(await ask()).toEqual({ outcome: 'unknown', reason: 'lane-bases-failed' });
  });
});

describe('removing what stopped receives left', () => {
  const folder = (env: Env, name: string, minutesOld: number): void => {
    const at = path.join(incoming(env), name);
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, 'file'), '');
    const when = new Date(Date.now() - minutesOld * 60_000);
    utimesSync(at, when, when);
  };

  it('removes a folder two hours after the last entry in it, whichever lane it was for, and nothing younger or other', async () => {
    const env = setup();
    folder(env, `${laneKey('/gone')}-${ID}`, 125);
    folder(env, `${laneKey(env.lane)}-${ID}`, 115);
    folder(env, 'something-else', 500);
    const outside = path.join(env.root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'kept'), '');
    const link = path.join(incoming(env), `${laneKey('/link')}-${ID}`);
    symlinkSync(outside, link);
    const old = new Date(Date.now() - 125 * 60_000);
    lutimesSync(link, old, old);
    const before = readdirSync(incoming(env));
    expect(await adapter().removeStaleReceives({ ...cloneOf(env), dryRun: true })).toEqual({ outcome: 'removed', count: 1 });
    expect(readdirSync(incoming(env))).toEqual(before);
    expect(await adapter().removeStaleReceives({ ...cloneOf(env), dryRun: false })).toEqual({ outcome: 'removed', count: 1 });
    expect(readdirSync(incoming(env))).toEqual(before.filter((name) => name !== `${laneKey('/gone')}-${ID}`));
    expect(existsSync(path.join(outside, 'kept'))).toBe(true);
  });

  it('knows the folder a real receive leaves when it is stopped', async () => {
    const env = await withLane();
    const commit = commitFile(env.lane, 'work', 'work');
    for (let stopAt = 1; !existsSync(incoming(env)) || readdirSync(incoming(env)).length === 0; stopAt += 1) {
      await adapter(new StoppingExecutor(stopAt)).receiveLaneCommit({ ...env.target, commit });
    }
    const [left] = readdirSync(incoming(env));
    expect(await adapter().removeStaleReceives({ ...cloneOf(env), dryRun: false })).toEqual({ outcome: 'removed', count: 0 });
    const old = new Date(Date.now() - 125 * 60_000);
    utimesSync(path.join(incoming(env), left!), old, old);
    expect(await adapter().removeStaleReceives({ ...cloneOf(env), dryRun: false })).toEqual({ outcome: 'removed', count: 1 });
    expect(readdirSync(incoming(env))).toEqual([]);
  });

  it('answers nothing removed for a clone that never received', async () => {
    const env = setup();
    expect(await adapter().removeStaleReceives({ ...cloneOf(env), dryRun: false })).toEqual({ outcome: 'removed', count: 0 });
  });
});

it('both refuse a clone of another repository and an address or path that cannot be used', async () => {
  const env = await withLane();
  const calls = [
    (clone: object) => adapter().listLaneBases({ ...cloneOf(env), ...clone, worktreePaths: [] }),
    (clone: object) => adapter().removeStaleReceives({ ...cloneOf(env), ...clone, dryRun: false }),
  ];
  for (const call of calls) {
    expect(await call({ repositoryAddress: path.join(env.root, 'elsewhere') })).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted' });
    expect(await call({ repositoryAddress: 'https://user:word@example.invalid/a/b' })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await call({ clonePath: 'clone' })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  }
  const lost = { run: () => Promise.reject(new Error('lost')) } satisfies Pick<LocalExecutor, 'run'>;
  expect(await adapter(lost).listLaneBases({ ...cloneOf(env), worktreePaths: [] })).toMatchObject({ outcome: 'unknown' });
});

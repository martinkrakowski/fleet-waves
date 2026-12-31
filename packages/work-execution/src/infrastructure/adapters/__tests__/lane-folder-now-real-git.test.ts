/** What is at a lane's path, and the local ignore list a lane repository gets when it is made: real git repositories. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { laneKey } from '../LaneRepositoryGit.helper.js';
import { watching } from './own-lane-cleanup-fixture.js';
import { BRANCH, StoppingExecutor, adapter, cloneState, commitFile, git, setup, withLane, type Env } from './lane-repository-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const listOf = (repository: string) => path.join(repository, '.git/info/exclude');
function writeList(repository: string, content: string): void {
  mkdirSync(path.dirname(listOf(repository)), { recursive: true });
  writeFileSync(listOf(repository), content);
}
const read = (env: Env) => adapter().readLaneFolder(env.target);
const present = (env: Env, facts: object = {}) => ({ outcome: 'present', head: env.base, branch: BRANCH, clean: true, ...facts });

/** A lane made while the clone's list holds `content`. */
async function laneWithList(content: string): Promise<Env> {
  const env = setup();
  writeList(env.clone, content);
  expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
  return env;
}

describe('the local ignore list of a lane repository', () => {
  it('is the one the clone has when the lane is made, so the notes of a lane are not a change', async () => {
    const env = await laneWithList('# local\n.lane/\n');
    expect(readFileSync(listOf(env.lane), 'utf8')).toBe('# local\n.lane/\n');
    mkdirSync(path.join(env.lane, '.lane'));
    writeFileSync(path.join(env.lane, '.lane/brief.md'), 'brief');
    expect(await read(env)).toEqual(present(env));
    writeFileSync(path.join(env.lane, 'new'), 'new');
    expect(await read(env)).toEqual(present(env, { clean: false }));
  });

  it('is not made for a clone that has none', async () => {
    const env = setup();
    rmSync(listOf(env.clone), { force: true });
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
    expect(existsSync(listOf(env.lane))).toBe(false);
    expect(await read(env)).toEqual(present(env));
  });

  it('that cannot be read stops the making, and nothing is left at the path', async () => {
    const env = setup();
    rmSync(listOf(env.clone), { force: true });
    mkdirSync(listOf(env.clone), { recursive: true });
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'unknown', reason: 'ignore-list-failed' });
    expect(await read(env)).toEqual({ outcome: 'missing' });
  });

  it.each([
    ['gets more lines, in any order', 'later\n*.log\n# note\n.lane/\n', null],
    ['loses a line', '.lane/\n', 'lane-config-untrusted'],
    ['has another line in place of one', '.lane/\n*.logs\n', 'lane-config-untrusted'],
    ['has a line that matches one only as a pattern', '.lane/\n.*\n', 'lane-config-untrusted'],
    ['is emptied', '', 'lane-config-untrusted'],
    ['takes files out again', '.lane/\n*.log\n!kept.log\n', 'lane-config-untrusted'],
  ])('a lane made earlier, when the list of the clone %s', async (_name, later, refusal) => {
    const env = await laneWithList('.lane/\n*.log\n');
    writeList(env.clone, later);
    expect(await read(env)).toEqual(refusal === null ? present(env) : { outcome: 'refused', reason: refusal });
    expect(readFileSync(listOf(env.lane), 'utf8')).toBe('.lane/\n*.log\n');
  });

  it('with a line that takes files out again is known only while both lists are the same', async () => {
    const env = await laneWithList('*.log\n!kept.log\n');
    expect(await read(env)).toEqual(present(env));
    writeList(env.clone, '*.log\n!kept.log\nlater\n');
    expect(await read(env)).toEqual({ outcome: 'refused', reason: 'lane-config-untrusted' });
  });
});

describe('what is at the path of a lane', () => {
  it('is nothing before the lane is made and after its folder is gone', async () => {
    const env = setup();
    expect(await read(env)).toEqual({ outcome: 'missing' });
    await adapter().createLaneRepository(env.target);
    rmSync(env.lane, { recursive: true });
    expect(await read(env)).toEqual({ outcome: 'missing' });
  });

  it('is the lane when its folder is put back while the read looks for it', async () => {
    const env = await withLane();
    const held = path.join(env.target.worktreeRoot, `.fleet-held-${laneKey(env.lane)}-x`);
    renameSync(env.lane, held);
    const watch = watching(
      (argv) => argv[0] === 'find' && argv.some((part) => part.startsWith('.fleet-held-')),
      () => renameSync(held, env.lane),
    );
    expect(await adapter(watch.executor).readLaneFolder(env.target)).toEqual(present(env));
  });

  it('is the lane with its head and branch, and the read changes nothing in the clone', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const before = cloneState(env.clone);
    expect(await read(env)).toEqual(present(env, { head }));
    git(env.lane, 'checkout', '-q', '--detach');
    expect(await read(env)).toEqual(present(env, { head, branch: null }));
    expect(cloneState(env.clone)).toEqual(before);
  });

  it.each([
    ['a changed file', (env: Env) => writeFileSync(path.join(env.lane, 'one'), 'changed')],
    ['a staged file', (env: Env) => { writeFileSync(path.join(env.lane, 'new'), 'new'); git(env.lane, 'add', 'new'); }],
    ['another repository inside', (env: Env) => { git(env.lane, 'init', '-q', 'inner'); commitFile(path.join(env.lane, 'inner'), 'a', 'a'); }],
  ])('is not clean with %s', async (_name, change) => {
    const env = await withLane();
    change(env);
    expect(await read(env)).toEqual(present(env, { clean: false }));
  });

  it('is not clean with another repository that is part of the commit', async () => {
    const env = await withLane();
    git(env.lane, 'init', '-q', 'inner');
    commitFile(path.join(env.lane, 'inner'), 'a', 'a');
    git(env.lane, 'add', 'inner');
    git(env.lane, 'commit', '-q', '-m', 'inner');
    expect(git(env.lane, 'status', '--porcelain')).toBe('');
    expect(await read(env)).toEqual(present(env, { head: git(env.lane, 'rev-parse', 'HEAD'), clean: false }));
  });

  it.each([
    ['a plain folder', 'not-a-lane-repository', (env: Env) => { rmSync(env.lane, { recursive: true }); mkdirSync(env.lane); }],
    ['a worktree of the clone', 'not-a-lane-repository', (env: Env) => { rmSync(env.lane, { recursive: true }); git(env.clone, 'worktree', 'add', '-q', '--detach', env.lane); }],
    ['a link', 'not-a-lane-repository', (env: Env) => { renameSync(env.lane, `${env.lane}-real`); symlinkSync(`${env.lane}-real`, env.lane); }],
    ['settings that name a helper', 'lane-config-untrusted', (env: Env) => { git(env.lane, 'config', 'core.fsmonitor', '/bin/false'); }],
  ])('is refused for %s', async (_name, reason, change) => {
    const env = await withLane();
    change(env);
    expect(await read(env)).toEqual({ outcome: 'refused', reason });
  });

  it('is refused for a lane made on another base', async () => {
    const env = await withLane();
    const other = git(env.clone, 'rev-parse', `${env.base}~1`);
    expect(await adapter().readLaneFolder({ ...env.target, baseCommit: other })).toEqual({ outcome: 'refused', reason: 'base-differs' });
  });

  it('is unknown, and never missing, when any one of the reads gets no answer', async () => {
    const env = await withLane();
    const all = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await adapter(all).readLaneFolder(env.target)).toEqual(present(env));
    for (let stopAt = 1; stopAt <= all.calls; stopAt += 1) {
      expect(await adapter(new StoppingExecutor(stopAt)).readLaneFolder(env.target), String(stopAt)).toMatchObject({ outcome: 'unknown' });
    }
  });

  it('is unknown, and never missing, when a read of an absent lane gets no answer', async () => {
    const env = setup();
    const all = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await adapter(all).readLaneFolder(env.target)).toEqual({ outcome: 'missing' });
    for (let stopAt = 1; stopAt <= all.calls; stopAt += 1) {
      expect(await adapter(new StoppingExecutor(stopAt)).readLaneFolder(env.target), String(stopAt)).toMatchObject({ outcome: 'unknown' });
    }
  });
});

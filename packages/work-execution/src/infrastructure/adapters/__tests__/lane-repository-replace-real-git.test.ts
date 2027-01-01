/** Making a lane repository at a head, and receiving a rebuilt branch in place of the last result, against real git. */
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import {
  BRANCH, StoppingExecutor, adapter, cloneState, commitFile, forge, git, hashObject, looseObject, received, receive, setup, withLane,
  type Env,
} from './lane-repository-fixture.js';

// Each test makes a clone and a lane and starts some forty git processes: 1 to 3 s on a free host, 11 s when the disk is busy.
vi.setConfig({ testTimeout: 60_000 });

const RUN = 'run-1';
const BRANCH_REF = `refs/heads/${BRANCH}`;
const refused = (reason: string) => ({ outcome: 'refused', reason });
const archiveRefOf = (commit: string) => `refs/archive/${RUN}.${commit.slice(0, 12)}`;
/** The commit a ref of the clone names, or null. */
function refOf(env: Env, ref: string): string | null {
  return git(env.clone, 'for-each-ref', '--format=%(objectname)', ref) || null;
}
/** The base commit the clone keeps for its lanes. */
const keptBase = (env: Env) => git(env.clone, 'for-each-ref', '--format=%(objectname)', 'refs/fleet/lane-base');
const refsOf = (env: Env) => git(env.clone, 'for-each-ref').split('\n');

/** A commit in the clone on `parent` that no ref names. */
function cloneCommit(env: Env, parent: string, message: string, tree = `${parent}^{tree}`): string {
  return git(env.clone, 'commit-tree', tree, '-p', parent, '-m', message);
}
/** A commit in the clone with a new file, on the base, that no ref names. */
function savedWork(env: Env): string {
  const work = path.join(env.root, 'work');
  git(env.clone, 'worktree', 'add', '-q', '--detach', work, env.base);
  const head = commitFile(work, 'saved', 'saved');
  git(env.clone, 'worktree', 'remove', '--force', work);
  return head;
}

describe('a lane repository made at a head', () => {
  it('starts the branch there, puts the same branch in the clone, and goes on from there', async () => {
    const env = setup();
    const head = savedWork(env);
    const before = refsOf(env);
    const target = { ...env.target, headCommit: head };
    expect(await adapter().createLaneRepository(target)).toEqual({ outcome: 'created' });
    expect(git(env.lane, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n')).toEqual([
      `${BRANCH_REF} ${head}`, `refs/remotes/origin/main ${env.base}`,
    ]);
    expect(readFileSync(path.join(env.lane, 'saved'), 'utf8')).toBe('saved');
    expect(git(env.lane, 'status', '--porcelain')).toBe('');
    expect(refsOf(env).filter((line) => !before.includes(line))).toHaveLength(2);
    expect([received(env), keptBase(env)]).toEqual([head, env.base]);
    expect(await adapter().createLaneRepository(target)).toEqual({ outcome: 'already-created' });
    const next = commitFile(env.lane, 'more', 'more');
    expect(await adapter().createLaneRepository(target)).toEqual(refused('path-exists-other'));
    expect(await receive(env, next)).toEqual({ outcome: 'received' });
    expect(received(env)).toBe(next);
  });

  it('is made again when its folder is lost, at the last received commit', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    await receive(env, head);
    rmSync(env.lane, { recursive: true });
    const refs = refsOf(env);
    expect(await adapter().createLaneRepository({ ...env.target, headCommit: head })).toEqual({ outcome: 'created' });
    expect(git(env.lane, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(path.join(env.lane, 'work'), 'utf8')).toBe('work');
    expect(refsOf(env)).toEqual(refs);
  });

  const refusals: ReadonlyArray<readonly [string, string, (env: Env) => string]> = [
    ['a commit the clone does not have', 'head-missing', () => '1'.repeat(40)],
    ['a tree', 'not-a-commit', ({ clone }) => git(clone, 'rev-parse', 'HEAD^{tree}')],
    ['a commit that does not contain the base', 'not-on-base', ({ clone }) => git(clone, 'rev-parse', 'HEAD~1')],
    ['a commit whose file is gone', 'incomplete', (env) => {
      const head = savedWork(env);
      rmSync(looseObject(env.clone, git(env.clone, 'rev-parse', `${head}:saved`)));
      return head;
    }],
    ['a commit the branch in the clone is behind', 'branch-moved', (env) => {
      git(env.clone, 'branch', BRANCH, env.base);
      return cloneCommit(env, env.base, 'ahead');
    }],
    ['a short id', 'invalid-request', ({ base }) => base.slice(0, 12)],
  ];
  it.each(refusals)('is refused for %s, with nothing written', async (_, reason, prepare) => {
    const env = setup();
    const headCommit = prepare(env);
    const before = refsOf(env);
    expect(await adapter().createLaneRepository({ ...env.target, headCommit })).toEqual(refused(reason));
    expect(existsSync(env.lane)).toBe(false);
    expect(refsOf(env)).toEqual(before);
  });

  it('is complete or absent wherever a call stops, and the next call finishes it', async () => {
    const env = setup();
    const headCommit = savedWork(env);
    const targetOf = (name: string) => ({
      ...env.target, headCommit, worktreePath: path.join(env.root, 'lanes', name), branchName: `fleet/${name}`,
    });
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await adapter(counter).createLaneRepository(targetOf('all'))).toEqual({ outcome: 'created' });
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      const target = targetOf(`stop-${stopAt}`);
      const where = `call ${stopAt}`;
      expect((await adapter(new StoppingExecutor(stopAt)).createLaneRepository(target)).outcome, where).toBe('unknown');
      const complete = existsSync(target.worktreePath);
      expect(await adapter().createLaneRepository(target), where).toEqual({ outcome: complete ? 'already-created' : 'created' });
      expect(git(target.worktreePath, 'rev-parse', 'HEAD'), where).toBe(headCommit);
      expect(git(env.clone, 'rev-parse', `refs/heads/${target.branchName}`), where).toBe(headCommit);
    }
  }, 120_000);
});

interface Rebuilt extends Env {
  /** The last received commit. */
  readonly old: string;
  readonly newBase: string;
  /** The rebuilt commit in the lane, on the new base. */
  readonly head: string;
}
/** A lane with one received commit whose branch was rebuilt on a newer base; the clone's own branch is at that base. */
async function rebuilt(): Promise<Rebuilt> {
  const env = await withLane();
  const old = commitFile(env.lane, 'work', 'work');
  expect(await receive(env, old)).toEqual({ outcome: 'received' });
  const newBase = commitFile(env.clone, 'four', 'four');
  git(env.lane, 'reset', '-q', '--hard', newBase);
  return { ...env, old, newBase, head: commitFile(env.lane, 'work', 'work again') };
}
function requestOf(env: Rebuilt) {
  return { ...env.target, runId: RUN, replacedCommit: env.old, commit: env.head, newBaseCommit: env.newBase };
}
const replace = (env: Rebuilt, change: Partial<ReturnType<typeof requestOf>> = {}, executor?: CommandExecutorPort) =>
  adapter(executor).replaceLaneCommit({ ...requestOf(env), ...change });
const replacedBy = (env: Rebuilt, outcome = 'replaced') => ({ outcome, archiveRef: archiveRefOf(env.old) });
/** Branch, kept base and archive ref: all as before the call. */
function expectUntouched(env: Rebuilt): void {
  expect([received(env), keptBase(env), refOf(env, 'refs/archive')]).toEqual([env.old, env.base, null]);
}
function expectReplaced(env: Rebuilt, where?: string): void {
  expect([received(env), keptBase(env), refOf(env, archiveRefOf(env.old))], where).toEqual([env.head, env.newBase, env.old]);
}

describe('replacing the last received commit', () => {
  it('keeps the old commit, moves the branch and the base, and the next result is received from there', async () => {
    const env = await rebuilt();
    const others = refsOf(env).filter((line) => !line.includes(BRANCH));
    expect(await replace(env)).toEqual(replacedBy(env));
    expectReplaced(env);
    expect(refsOf(env).filter((line) => !line.includes(BRANCH) && !line.includes('refs/archive/'))).toEqual(others);
    expect(await replace(env)).toEqual(replacedBy(env, 'already-replaced'));
    const next = commitFile(env.lane, 'more', 'more');
    expect(await receive(env, next)).toEqual(refused('base-differs'));
    const moved = { ...env, target: { ...env.target, baseCommit: env.newBase } };
    expect(await receive(moved, next)).toEqual({ outcome: 'received' });
    rmSync(env.lane, { recursive: true });
    git(env.clone, 'gc', '-q', '--prune=now');
    expect(git(env.clone, 'fsck', '--connectivity-only', '--no-dangling')).toBe('');
    expect(git(env.clone, 'show', `${archiveRefOf(env.old)}:work`)).toBe('work');
    expect(git(env.clone, 'show', `${BRANCH}:work`)).toBe('work again');
    expect(await adapter().releaseLaneBase(moved.target)).toEqual({ outcome: 'released' });
  });

  it('works on the same base, for a commit that was written again', async () => {
    const env = await rebuilt();
    git(env.lane, 'reset', '-q', '--hard', env.base);
    const again = { ...env, newBase: env.base, head: commitFile(env.lane, 'work', 'other') };
    expect(await replace(again)).toEqual(replacedBy(again));
    expectReplaced(again);
  });

  it('works for a second rebuild, which keeps its own replaced commit', async () => {
    const env = await rebuilt();
    await replace(env);
    git(env.lane, 'reset', '-q', '--hard', env.newBase);
    const second = {
      ...env, target: { ...env.target, baseCommit: env.newBase }, old: env.head, head: commitFile(env.lane, 'work', 'third'),
    };
    expect(await replace(second)).toEqual(replacedBy(second));
    expectReplaced(second);
    expect(refOf(env, archiveRefOf(env.old))).toBe(env.old);
  });

  const refusals: ReadonlyArray<readonly [string, string, (env: Rebuilt) => Partial<ReturnType<typeof requestOf>>]> = [
    ['a replaced commit the branch is not at', 'branch-moved', ({ base }) => ({ replacedCommit: base })],
    ['a new base the clone does not have', 'base-missing', () => ({ newBaseCommit: '1'.repeat(40) })],
    ['a new base that only the lane has', 'base-missing', (env) => {
      const own = commitFile(env.lane, 'own', 'own');
      return { newBaseCommit: own, commit: commitFile(env.lane, 'top', 'top') };
    }],
    ['a new base that is a tree', 'not-a-commit', ({ clone }) => ({ newBaseCommit: git(clone, 'rev-parse', 'HEAD^{tree}') })],
    ['a commit that is not on the new base', 'not-on-base', (env) => ({ newBaseCommit: cloneCommit(env, env.newBase, 'beside') })],
    ['the new base itself as the commit', 'no-new-commit', ({ newBase }) => ({ commit: newBase })],
    ['the replaced commit as the new one', 'invalid-request', ({ old }) => ({ commit: old })],
    ['a run id that is no ref name', 'invalid-request', () => ({ runId: 'a..b' })],
    ['a run id with a slash', 'invalid-request', () => ({ runId: 'a/b' })],
    ['another former base', 'base-differs', ({ clone }) => ({ baseCommit: git(clone, 'rev-parse', 'HEAD~2') })],
    ['a commit the lane does not have', 'commit-missing', () => ({ commit: '1'.repeat(40) })],
    ['a commit that only the clone has', 'commit-missing', (env) => ({ commit: cloneCommit(env, env.newBase, 'of another lane') })],
    ['a commit whose file is gone', 'incomplete', ({ lane }) => {
      rmSync(looseObject(lane, git(lane, 'rev-parse', 'HEAD:work')));
      return {};
    }],
    ['a commit whose file holds other content', 'incomplete', ({ lane }) => {
      const file = looseObject(lane, git(lane, 'rev-parse', 'HEAD:work'));
      const other = readFileSync(looseObject(lane, hashObject(lane, 'blob', 'other')));
      chmodSync(file, 0o644);
      writeFileSync(file, other);
      return {};
    }],
  ];
  it.each(refusals)('is refused for %s, with nothing moved or kept', async (_, reason, change) => {
    const env = await rebuilt();
    expect(await replace(env, change(env))).toEqual(refused(reason));
    expectUntouched(env);
    expect(readdirSync(path.join(env.clone, '.git', 'fleet-incoming'))).toEqual([]);
  });

  it('is refused twice for a malformed commit, whose objects stay out and whose branch stays', async () => {
    const env = await rebuilt();
    const tree = git(env.lane, 'rev-parse', 'HEAD^{tree}');
    const commit = hashObject(env.lane, 'commit', `tree ${tree}\nparent ${env.newBase}\nauthor a <a@b> 1 +0000\ncommitter broken\n\nm\n`);
    for (let round = 0; round < 2; round += 1) {
      expect(await replace(env, { commit })).toEqual(refused('objects-refused'));
      expect([received(env), keptBase(env)]).toEqual([env.old, env.base]);
    }
    expect(() => git(env.clone, 'cat-file', '-e', commit)).toThrow();
    // The archive ref a refused call may leave does not stand in the way of a good one.
    expect(await replace(env)).toEqual(replacedBy(env));
  });

  it('is not misled by an object file of the lane that is named after a commit of the clone', async () => {
    const env = await rebuilt();
    const tree = git(env.clone, 'rev-parse', `${env.base}^{tree}`);
    const beside = git(env.clone, 'commit-tree', tree, '-p', env.base, '-m', 'beside');
    const people = 'author a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000';
    forge(env, beside, `tree ${tree}\nparent ${env.newBase}\n${people}\n\nforged\n`);
    const commit = hashObject(env.lane, 'commit', `tree ${tree}\nparent ${beside}\n${people}\n\nm\n`);
    expect(await replace(env, { commit })).toEqual(refused('not-on-base'));
    expectUntouched(env);
  });

  it('does not read the refs of the lane', async () => {
    const env = await rebuilt();
    git(env.lane, 'update-ref', BRANCH_REF, env.base);
    git(env.lane, 'update-ref', archiveRefOf(env.old), env.base);
    git(env.lane, 'replace', env.head, env.base);
    writeFileSync(path.join(env.lane, '.git', 'packed-refs'), 'not a ref list\n');
    expect(await replace(env)).toEqual(replacedBy(env));
    expectReplaced(env);
  });

  it('is refused for a folder the clone made no lane repository for', async () => {
    const env = await rebuilt();
    const worktreePath = path.join(env.root, 'lanes', 'lane-2');
    expect(await replace(env, { worktreePath })).toEqual(refused('lane-not-known'));
    expectUntouched(env);
  });

  const occupied: ReadonlyArray<readonly [string, (env: Rebuilt, ref: string) => void]> = [
    ['another commit', (env, ref) => { git(env.clone, 'update-ref', ref, env.base); }],
    ['the same commit through another ref', (env, ref) => { git(env.clone, 'symbolic-ref', ref, BRANCH_REF); }],
  ];
  it.each(occupied)('leaves an archive ref that names %s as it is and refuses', async (_, occupy) => {
    const env = await rebuilt();
    occupy(env, archiveRefOf(env.old));
    const before = cloneState(env.clone);
    expect(await replace(env)).toEqual(refused('archive-ref-taken'));
    expect(cloneState(env.clone)).toEqual(before);
  });

  it('is refused when the branch is at the new commit and no earlier call kept the replaced one', async () => {
    const env = await rebuilt();
    git(env.clone, 'fetch', '-q', env.lane, `+${env.head}:${BRANCH_REF}`);
    expect(await replace(env)).toEqual(refused('branch-moved'));
    expect(keptBase(env)).toBe(env.base);
  });
});

describe('a replace that is disturbed', () => {
  /** Runs `act` once, just before the refs move. */
  function beforeMove(act: () => unknown): CommandExecutorPort {
    let done = false;
    return {
      run: async (argv, options) => {
        if (!done && argv.includes('push')) {
          done = true;
          await act();
        }
        return new LocalExecutor().run(argv, options);
      },
    };
  }

  it('moves neither ref when the branch was moved in the meantime', async () => {
    const env = await rebuilt();
    const answer = await replace(env, {}, beforeMove(() => git(env.clone, 'update-ref', BRANCH_REF, env.base)));
    expect(answer).toEqual(refused('branch-not-updated'));
    expect([received(env), keptBase(env)]).toEqual([env.base, env.base]);
  });

  it('moves neither ref when the kept base was moved in the meantime', async () => {
    const env = await rebuilt();
    const keepRef = git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
    const answer = await replace(env, {}, beforeMove(() => git(env.clone, 'update-ref', keepRef, env.old)));
    expect(answer).toEqual(refused('branch-not-updated'));
    expect([received(env), keptBase(env)]).toEqual([env.old, env.old]);
  });

  it('moves neither ref when the branch is checked out in the clone', async () => {
    const env = await rebuilt();
    git(env.clone, 'checkout', '-q', BRANCH);
    expect(await replace(env)).toEqual(refused('branch-not-updated'));
    expect([received(env), keptBase(env)]).toEqual([env.old, env.base]);
  });

  it('ends in the same state when a second call for the same commit finishes first', async () => {
    const env = await rebuilt();
    let second: unknown;
    const first = await replace(env, {}, beforeMove(async () => { second = await replace(env); }));
    expect([first, second]).toEqual([replacedBy(env), replacedBy(env)]);
    expectReplaced(env);
  });

  it('is refused when a second call for another commit finishes first', async () => {
    const env = await rebuilt();
    const other = commitFile(env.lane, 'other', 'other');
    let second: unknown;
    const first = await replace(env, {}, beforeMove(async () => { second = await replace(env, { commit: other }); }));
    expect([first, second]).toEqual([refused('branch-not-updated'), replacedBy(env)]);
    expectReplaced({ ...env, head: other });
  });

  it('is finished by the next call when only one of the two refs had moved', async () => {
    for (const moved of ['branch', 'base'] as const) {
      const env = await rebuilt();
      git(env.clone, 'fetch', '-q', env.lane, env.head);
      git(env.clone, 'update-ref', archiveRefOf(env.old), env.old);
      const keepRef = git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
      git(env.clone, 'update-ref', ...(moved === 'branch' ? [BRANCH_REF, env.head] : [keepRef, env.newBase]));
      expect(await replace(env), moved).toEqual(replacedBy(env));
      expectReplaced(env, moved);
    }
  });

  /** The clone as a call leaves it that stopped after the branch moved and before the kept base did. */
  async function halfMoved(): Promise<Rebuilt> {
    const env = await rebuilt();
    git(env.clone, 'fetch', '-q', env.lane, env.head);
    git(env.clone, 'update-ref', archiveRefOf(env.old), env.old);
    git(env.clone, 'update-ref', BRANCH_REF, env.head);
    return env;
  }
  const lanes: ReadonlyArray<readonly [string, (env: Rebuilt) => void]> = [
    ['is gone', ({ lane }) => { rmSync(lane, { recursive: true }); }],
    ['does not have the new commit any more', ({ lane, head }) => { rmSync(looseObject(lane, head)); }],
    ['is no repository any more', ({ lane }) => { rmSync(path.join(lane, '.git'), { recursive: true }); }],
  ];
  it.each(lanes)('is finished from the clone alone when its branch has moved and the lane folder %s', async (_, change) => {
    const env = await halfMoved();
    change(env);
    expect(await replace(env)).toEqual(replacedBy(env));
    expectReplaced(env);
    expect(await replace(env)).toEqual(replacedBy(env, 'already-replaced'));
  });

  it('is not finished without the lane folder while the branch is still at the old commit', async () => {
    const env = await rebuilt();
    git(env.clone, 'fetch', '-q', env.lane, env.head);
    git(env.clone, 'update-ref', archiveRefOf(env.old), env.old);
    rmSync(env.lane, { recursive: true });
    expect((await replace(env)).outcome).toBe('unknown');
    expect([received(env), keptBase(env)]).toEqual([env.old, env.base]);
  });

  const halfRefusals: ReadonlyArray<readonly [string, string, (env: Rebuilt) => Partial<ReturnType<typeof requestOf>>]> = [
    ['the new base is not part of the commit', 'not-on-base', (env) => ({ newBaseCommit: cloneCommit(env, env.newBase, 'beside') })],
    ['the clone does not have the new base', 'base-missing', () => ({ newBaseCommit: '1'.repeat(40) })],
    ['a file of the commit is gone from the clone', 'incomplete', ({ clone, head }) => {
      rmSync(looseObject(clone, git(clone, 'rev-parse', `${head}:work`)));
      return {};
    }],
    ['the old commit was not kept', 'branch-moved', ({ clone, old }) => { git(clone, 'update-ref', '-d', archiveRefOf(old)); return {}; }],
    ['the clone is configured to run something', 'clone-config-untrusted', ({ clone }) => { git(clone, 'config', 'core.pager', 'cat'); return {}; }],
  ];
  it.each(halfRefusals)('is not finished from the clone when %s', async (_, reason, change) => {
    const env = await halfMoved();
    expect(await replace(env, change(env))).toEqual(refused(reason));
    expect([received(env), keptBase(env)]).toEqual([env.head, env.base]);
  });

  /** Runs `act` just before the kept base moves in the clone. */
  const beforeKeep = (act: () => unknown): CommandExecutorPort => ({
    run: async (argv, options) => {
      if (argv.includes('update-ref')) act();
      return new LocalExecutor().run(argv, options);
    },
  });

  it('does not move the kept base in the clone when a ref it relies on moves in the meantime', async () => {
    for (const [ref, to] of [[BRANCH_REF, 'base'], ['archive', 'base'], ['keep', 'old']] as const) {
      const env = await halfMoved();
      const keepRef = git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
      const name = { archive: archiveRefOf(env.old), keep: keepRef, [BRANCH_REF]: BRANCH_REF }[ref]!;
      const answer = await replace(env, {}, beforeKeep(() => git(env.clone, 'update-ref', name, env[to])));
      expect(answer, ref).toEqual({ outcome: 'unknown', reason: 'branch-not-confirmed' });
      expect(keptBase(env), ref).toBe(ref === 'keep' ? env.old : env.base);
    }
  });

  it('gives the same answer when another call moves the kept base first, and after each stop', async () => {
    const env = await halfMoved();
    const keepRef = git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
    expect(await replace(env, {}, beforeKeep(() => git(env.clone, 'update-ref', keepRef, env.newBase)))).toEqual(replacedBy(env));
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    git(env.clone, 'update-ref', keepRef, env.base);
    rmSync(env.lane, { recursive: true });
    await replace(env, {}, counter);
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      git(env.clone, 'update-ref', keepRef, env.base);
      expect((await replace(env, {}, new StoppingExecutor(stopAt))).outcome, `call ${stopAt}`).toBe('unknown');
      expect((await replace(env)).outcome, `call ${stopAt}`).toMatch(/replaced$/);
      expectReplaced(env, `call ${stopAt}`);
    }
  }, 60_000);

  it('keeps the old commit before anything moves, wherever a call stops, and the next call finishes it', async () => {
    const env = await rebuilt();
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await replace(env, {}, counter)).toEqual(replacedBy(env));
    const seen = new Set<string>();
    let last: Rebuilt = env;
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      const where = `call ${stopAt}`;
      // Every round rebuilds the branch on one more commit of the clone.
      const newBase = commitFile(env.clone, 'four', `four ${stopAt}`);
      git(env.lane, 'reset', '-q', '--hard', newBase);
      const next: Rebuilt = {
        ...last, target: { ...env.target, baseCommit: last.newBase }, old: last.head, newBase, head: commitFile(env.lane, 'work', where),
      };
      expect((await replace(next, {}, new StoppingExecutor(stopAt))).outcome, where).toBe('unknown');
      const archived = refOf(next, archiveRefOf(next.old)) === next.old;
      const moved = received(next) === next.head;
      expect([received(next), keptBase(next)], where).toEqual(moved ? [next.head, newBase] : [next.old, last.newBase]);
      if (moved) expect(archived, where).toBe(true);
      seen.add(`${archived} ${moved}`);
      expect(await replace(next), where).toEqual(replacedBy(next, moved ? 'already-replaced' : 'replaced'));
      expectReplaced(next, where);
      last = next;
    }
    expect([...seen]).toEqual(['false false', 'true false', 'true true']);
  }, 120_000);

  it('runs no hook of the clone', async () => {
    const env = await rebuilt();
    const marker = path.join(env.root, 'ran');
    for (const hook of ['reference-transaction', 'pre-receive', 'update', 'post-receive', 'post-update']) {
      const file = path.join(env.clone, '.git', 'hooks', hook);
      writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(file, 0o755);
    }
    expect(await replace(env)).toEqual(replacedBy(env));
    expect(existsSync(marker)).toBe(false);
  });
});

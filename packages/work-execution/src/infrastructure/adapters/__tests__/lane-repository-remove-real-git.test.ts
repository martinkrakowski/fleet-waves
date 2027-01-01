/** Ending a lane repository, with real git: securing its work in the clone, removing the folder, releasing the base. */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { RemoveWorktreeRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { laneKey } from '../LaneRepositoryGit.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { BRANCH, StoppingExecutor, adapter, commitFile, git, received, withLane, type Env } from './lane-repository-fixture.js';
import { watching } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const HOST: AttemptRunnerRecord = {
  kind: 'opencode', remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null,
};
const FORCED = { kind: 'force-unsealed', attemptId: 'attempt-1', approvalReference: 'archive-ref' } as const;

const workspace = (executor: CommandExecutorPort = new LocalExecutor()) =>
  new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
const targetFor = (env: Env) => ({ ...env.target, recordedHost: HOST });
const headOf = (env: Env) => git(env.lane, 'rev-parse', 'HEAD');
const secure = (env: Env, commit = headOf(env)) => adapter().secureLaneWork({ ...targetFor(env), commit });
const inspect = (env: Env, executor?: CommandExecutorPort) =>
  workspace(executor).inspectWorktreeForRemoval({
    repositoryRoot: env.clone, worktreePath: env.lane, defaultRef: 'origin/main', recordedHost: HOST, laneRepository: targetFor(env),
  });
const activity = async (env: Env): Promise<string | null> => {
  const read = await inspect(env);
  return read.outcome === 'inspected' ? read.facts.lastActivity.iso : null;
};
function removal(env: Env, expectedHead: string, expectedLastActivityIso: string | null) {
  return {
    repositoryRoot: env.clone, worktreeRoot: env.target.worktreeRoot, worktreePath: env.lane, expectedHead, expectedBranch: BRANCH,
    expectedLastActivityIso, recordedHost: HOST, manifest: FORCED, laneRepository: targetFor(env),
  };
}
async function remove(env: Env, executor?: CommandExecutorPort) {
  const head = headOf(env);
  return workspace(executor).removeWorktree(removal(env, head, await activity(env)));
}
/** The same request with one field left out. */
function without(request: RemoveWorktreeRequest, field: 'manifest' | 'laneRepository'): RemoveWorktreeRequest {
  const rest = { ...request };
  Reflect.deleteProperty(rest, field);
  return rest;
}
/** Refs of the clone that keep a lane's base commit. */
const keptBases = (env: Env) => git(env.clone, 'for-each-ref', '--format=%(refname)', 'refs/fleet/lane-base');
const besides = (env: Env) => readdirSync(env.target.worktreeRoot);
const listed = (folder: string) => readdirSync(folder).sort((a, b) => a.localeCompare(b));
/** A lane with one commit that the clone has. */
async function securedLane(): Promise<Env & { readonly head: string }> {
  const env = await withLane();
  const head = commitFile(env.lane, 'work', 'work');
  expect(await secure(env)).toEqual({ outcome: 'secured' });
  return { ...env, head };
}

describe('securing the work of a lane repository', () => {
  it('receives a head the clone lacks, and answers the same when it is asked again', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    expect(received(env)).toBeNull();
    expect(await secure(env)).toEqual({ outcome: 'secured' });
    expect(received(env)).toBe(head);
    expect(await secure(env)).toEqual({ outcome: 'secured' });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('keeps the branch of a lane without a commit, at its base', async () => {
    const env = await withLane();
    expect(await secure(env)).toEqual({ outcome: 'secured' });
    expect(received(env)).toBe(env.base);
  });

  it('refuses a head the lane is no longer at, and receives nothing', async () => {
    const env = await withLane();
    const named = commitFile(env.lane, 'work', 'work');
    commitFile(env.lane, 'later', 'later');
    expect(await secure(env, named)).toEqual({ outcome: 'refused', reason: 'lane-head-moved' });
    expect(received(env)).toBeNull();
  });

  it('refuses a head behind the last received commit, and leaves the branch where it is', async () => {
    const env = await securedLane();
    commitFile(env.lane, 'second', 'second');
    await secure(env);
    const tip = received(env);
    git(env.lane, 'reset', '-q', '--hard', env.head);
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'not-a-fast-forward' });
    git(env.lane, 'reset', '-q', '--hard', env.base);
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-not-received' });
    expect(received(env)).toBe(tip);
  });

  it.each([
    ['another branch', (env: Env) => { git(env.lane, 'checkout', '-q', '-b', 'aside'); commitFile(env.lane, 'aside', 'aside'); git(env.lane, 'checkout', '-q', BRANCH); }],
    ['a stash', (env: Env) => { writeFileSync(path.join(env.lane, 'one'), 'changed'); git(env.lane, 'stash', '-q'); }],
    ['a tag on a file', (env: Env) => { git(env.lane, 'tag', 'file', git(env.lane, 'hash-object', '-w', '--stdin', '--path', 'x')); }],
  ])('refuses while the lane keeps work under %s that the clone lacks', async (_name, make) => {
    const env = await withLane();
    make(env);
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
  });

  it('accepts another branch whose commits are part of what the clone received', async () => {
    const env = await withLane();
    commitFile(env.lane, 'work', 'work');
    git(env.lane, 'branch', 'backup');
    git(env.lane, 'branch', 'start', env.base);
    commitFile(env.lane, 'more', 'more');
    expect(await secure(env)).toEqual({ outcome: 'secured' });
  });

  it('counts what the lane fetched from elsewhere: a commit the clone lacks holds the folder until the clone has it', async () => {
    const env = await withLane();
    const later = commitFile(path.join(env.root, 'origin'), 'later', 'later');
    git(env.lane, 'fetch', '-q', 'origin');
    expect(git(env.lane, 'rev-parse', 'refs/remotes/origin/main')).toBe(later);
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
    git(env.clone, 'fetch', '-q', 'origin');
    expect(await secure(env)).toEqual({ outcome: 'secured' });
  });

  it('accepts more names than one command line lists, once the clone has all of them, and refuses for the one it lacks', async () => {
    const env = await withLane();
    const commits = Array.from({ length: 300 }, (_, index) => git(env.clone, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', `${index}`));
    const input = commits.map((id, index) => `create refs/remotes/origin/b${index} ${id}\n`).join('');
    execFileSync('git', ['-C', env.clone, 'update-ref', '--stdin'], { input });
    execFileSync('git', ['-C', env.lane, 'update-ref', '--stdin'], { input });
    expect(await secure(env)).toEqual({ outcome: 'secured' });
    git(env.clone, 'update-ref', '-d', 'refs/remotes/origin/b299');
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
  });

  it('refuses for an older entry of the stash when the clone has only the newest', async () => {
    const env = await withLane();
    for (const content of ['first', 'second']) {
      writeFileSync(path.join(env.lane, 'one'), content);
      git(env.lane, 'stash', '-q');
    }
    git(env.clone, 'fetch', '-q', env.lane, 'refs/stash:refs/heads/kept-stash');
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
    git(env.lane, 'stash', 'drop', '-q', 'stash@{1}');
    expect(await secure(env)).toEqual({ outcome: 'secured' });
  });

  it('refuses a commit that the clone holds only under a ref it keeps for a lane', async () => {
    const env = await withLane();
    git(env.lane, 'checkout', '-q', '-b', 'aside');
    const aside = commitFile(env.lane, 'aside', 'aside');
    git(env.lane, 'checkout', '-q', BRANCH);
    git(env.clone, 'fetch', '-q', env.lane, `${aside}:refs/fleet/lane-base/other`);
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
  });

  it('refuses a commit that only an object without a ref of the clone holds', async () => {
    const env = await withLane();
    git(env.lane, 'checkout', '-q', '-b', 'aside');
    const aside = commitFile(env.lane, 'aside', 'aside');
    git(env.lane, 'checkout', '-q', BRANCH);
    git(env.clone, 'fetch', '-q', '--no-write-fetch-head', env.lane, aside);
    expect(git(env.clone, 'cat-file', '-t', aside)).toBe('commit');
    expect(await secure(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
  });
});

describe('inspecting a lane repository for its removal', () => {
  it('answers the facts of the folder, and the same settings and files are there afterwards', async () => {
    const env = await securedLane();
    writeFileSync(path.join(env.lane, 'new'), 'new');
    writeFileSync(path.join(env.lane, 'one'), 'changed');
    const config = readFileSync(path.join(env.lane, '.git', 'config'), 'utf8');
    const read = await inspect(env);
    expect(read).toMatchObject({
      outcome: 'inspected',
      facts: {
        path: env.lane, head: env.head, branch: BRANCH, detached: false, headOnDefault: false, locked: false,
        status: { tracked: 1, untracked: 1, unmerged: 0 }, inProgressOperations: [], processInside: false, lastActivity: { unknown: false },
      },
    });
    expect(readFileSync(path.join(env.lane, '.git', 'config'), 'utf8')).toBe(config);
  });

  it('accepts a local list that hides only what the same list of the clone hides', async () => {
    const env = await withLane();
    const list = (repository: string, content: string) => {
      mkdirSync(path.join(repository, '.git/info'), { recursive: true });
      writeFileSync(path.join(repository, '.git/info/exclude'), content);
    };
    writeFileSync(path.join(env.lane, 'notes'), '');
    list(env.clone, '# the clone\nnotes\n');
    list(env.lane, '\nnotes\n');
    expect(await inspect(env)).toMatchObject({ outcome: 'inspected', facts: { status: { untracked: 0 } } });
    list(env.lane, 'notes\nmore\n');
    expect(await inspect(env)).toEqual({ outcome: 'refused', reason: 'lane-config-untrusted' });
  });

  it('judges whether the head is on the default branch by the branch the clone has now', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const onDefault = async () => {
      const read = await inspect(env);
      return read.outcome === 'inspected' ? read.facts.headOnDefault : read;
    };
    // The clone does not have the commit yet, so it cannot tell.
    expect(await onDefault()).toBeNull();
    await secure(env);
    expect(await onDefault()).toBe(false);
    git(env.clone, 'update-ref', 'refs/remotes/origin/main', head);
    expect(await onDefault()).toBe(true);
  });

  it('answers a detached head as no branch', async () => {
    const env = await securedLane();
    git(env.lane, 'checkout', '-q', '--detach');
    expect(await inspect(env)).toMatchObject({ outcome: 'inspected', facts: { branch: null, detached: true, head: env.head } });
  });

  it('answers a folder that is not there as missing', async () => {
    const env = await withLane();
    rmSync(env.lane, { recursive: true });
    expect(await inspect(env)).toEqual({ outcome: 'refused', reason: 'lane-folder-missing' });
  });

  it.each([
    ['a plain folder', 'not-a-lane-repository', (env: Env) => { rmSync(env.lane, { recursive: true }); mkdirSync(env.lane); writeFileSync(path.join(env.lane, 'kept'), ''); }],
    ['a half-made repository', 'not-a-lane-repository', (env: Env) => rmSync(path.join(env.lane, '.git', 'HEAD'))],
    ['a repository that borrows from elsewhere', 'not-a-lane-repository', (env: Env) => writeFileSync(path.join(env.lane, '.git/objects/info/alternates'), `${env.root}/origin/.git/objects\n`)],
    ['a link to the lane folder', 'not-a-lane-repository', (env: Env) => { renameSync(env.lane, `${env.lane}-real`); symlinkSync(`${env.lane}-real`, env.lane); }],
    ['settings that name a helper', 'lane-config-untrusted', (env: Env) => { git(env.lane, 'config', 'core.fsmonitor', '/bin/false'); }],
    ['settings that hide new files', 'lane-config-untrusted', (env: Env) => { git(env.lane, 'config', 'core.excludesFile', '/dev/null'); }],
    ['a local list that hides new files', 'lane-config-untrusted', (env: Env) => { mkdirSync(path.join(env.lane, '.git/info'), { recursive: true }); writeFileSync(path.join(env.lane, '.git/info/exclude'), '# note\n*.txt\n'); }],
    ['a further working folder', 'lane-holds-other-work', (env: Env) => { git(env.lane, 'worktree', 'add', '-q', '-b', 'second', path.join(env.root, 'second')); }],
    ['a base commit the clone keeps differently', 'base-differs', (env: Env) => { git(env.clone, 'update-ref', keptBases(env), `${env.base}~1`); }],
    ['no base commit kept in the clone', 'lane-not-known', (env: Env) => { git(env.clone, 'update-ref', '-d', keptBases(env)); }],
  ])('refuses %s and leaves it as it is', async (_name, reason, change) => {
    const env = await withLane();
    change(env);
    const before = readdirSync(env.lane).sort((a, b) => a.localeCompare(b));
    expect(await inspect(env)).toEqual({ outcome: 'refused', reason });
    expect(await workspace().removeWorktree(removal(env, env.base, '2026-12-30T00:00:00.000Z'))).toEqual({ outcome: 'refused', reason });
    expect(readdirSync(env.lane).sort((a, b) => a.localeCompare(b))).toEqual(before);
  });

  it('refuses a lane path that is reached through a link', async () => {
    const env = await withLane();
    symlinkSync(env.target.worktreeRoot, path.join(env.root, 'alias'));
    const aliased = { ...env, lane: path.join(env.root, 'alias', 'lane-1') };
    const target = { ...env.target, worktreeRoot: path.join(env.root, 'alias'), worktreePath: aliased.lane };
    expect(await inspect({ ...aliased, target })).toEqual({ outcome: 'refused', reason: 'outside-worktree-root' });
  });

  it('answers unknown for a head that cannot be read', async () => {
    const env = await withLane();
    writeFileSync(path.join(env.lane, '.git', 'HEAD'), 'ref: refs/heads/none\n');
    expect(await inspect(env)).toEqual({ outcome: 'unknown', reason: 'lane-head-failed' });
  });
});

describe('removing a lane repository', () => {
  it('removes a clean folder whose work the clone holds, and nothing else', async () => {
    const env = await securedLane();
    mkdirSync(path.join(env.target.worktreeRoot, 'neighbour'));
    expect(await remove(env)).toEqual({ outcome: 'removed', branchTip: env.head });
    expect(besides(env)).toEqual(['neighbour']);
    expect(received(env)).toBe(env.head);
    expect(git(env.clone, 'show', `${BRANCH}:work`)).toBe('work');
    expect(keptBases(env)).not.toBe('');
  });

  it('deletes a link inside the folder and not what it points to', async () => {
    const env = await withLane();
    const outside = path.join(env.root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'kept'), 'kept');
    symlinkSync(outside, path.join(env.lane, 'link'));
    git(env.lane, 'add', 'link');
    git(env.lane, 'commit', '-q', '-m', 'link');
    await secure(env);
    expect(await remove(env)).toMatchObject({ outcome: 'removed' });
    expect(readFileSync(path.join(outside, 'kept'), 'utf8')).toBe('kept');
  });

  it('refuses while the clone lacks the last commit', async () => {
    const env = await securedLane();
    commitFile(env.lane, 'later', 'later');
    expect(await remove(env)).toEqual({ outcome: 'refused', reason: 'lane-not-received' });
    expect(existsSync(path.join(env.lane, 'later'))).toBe(true);
  });

  it('refuses while a stash holds work the clone lacks', async () => {
    const env = await securedLane();
    writeFileSync(path.join(env.lane, 'one'), 'changed');
    git(env.lane, 'stash', '-q');
    expect(await remove(env)).toEqual({ outcome: 'refused', reason: 'lane-holds-other-work' });
  });

  it.each([
    ['an uncommitted change', 'dirty', (env: Env) => writeFileSync(path.join(env.lane, 'one'), 'changed')],
    ['an untracked file', 'dirty', (env: Env) => writeFileSync(path.join(env.lane, 'new'), 'new')],
    ['an operation in progress', 'busy', (env: Env) => writeFileSync(path.join(env.lane, '.git', 'MERGE_HEAD'), `${env.base}\n`)],
    ['another branch checked out', 'branch-mismatch', (env: Env) => { git(env.lane, 'checkout', '-q', '-b', 'other'); }],
    ['no branch checked out', 'detached', (env: Env) => { git(env.lane, 'checkout', '-q', '--detach'); }],
  ])('refuses %s as it does for a worktree', async (_name, reason, change) => {
    const env = await securedLane();
    change(env);
    expect(await remove(env)).toEqual({ outcome: 'refused', reason });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('refuses a file git ignores that was written after the caller read the folder', async () => {
    const env = await withLane();
    commitFile(env.lane, '.gitignore', 'ignored\n');
    await secure(env);
    const read = await activity(env);
    writeFileSync(path.join(env.lane, 'ignored'), 'late');
    const later = new Date(Date.parse(read!) + 5_000.5);
    utimesSync(path.join(env.lane, 'ignored'), later, later);
    expect(await workspace().removeWorktree(removal(env, headOf(env), read))).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('keeps a lane folder that holds a repository with unpublished commits', async () => {
    const env = await withLane();
    commitFile(env.lane, '.gitignore', 'held\n');
    await secure(env);
    const nested = path.join(env.lane, 'held', 'clone');
    mkdirSync(path.join(env.lane, 'held'));
    execFileSync('git', ['clone', '-q', env.clone, nested]);
    git(nested, 'commit', '-q', '--allow-empty', '-m', 'own');
    expect(await remove(env)).toEqual({ outcome: 'refused', reason: 'busy' });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('refuses while a process works inside the folder', async () => {
    const env = await securedLane();
    const child = spawn('sleep', ['60'], { cwd: env.lane, stdio: 'ignore' });
    const ended = once(child, 'exit');
    try {
      await once(child, 'spawn');
      expect(await remove(env)).toEqual({ outcome: 'refused', reason: 'busy' });
    } finally {
      child.kill();
      await ended;
    }
    expect(await remove(env)).toMatchObject({ outcome: 'removed' });
  });

  it('still asks for the collected artifacts', async () => {
    const env = await securedLane();
    const request = { ...removal(env, env.head, await activity(env)), manifest: { kind: 'uncollected' } as const };
    expect(await workspace().removeWorktree(request)).toEqual({ outcome: 'refused', reason: 'artifacts not collected' });
    expect(existsSync(env.lane)).toBe(true);
  });

  it.each([
    ['a plain folder', (at: string) => mkdirSync(at)],
    ['another repository', (at: string, env: Env) => { git(env.root, 'clone', '-q', '--shared', env.clone, at); writeFileSync(path.join(at, '.git/objects/info/alternates'), '/elsewhere\n'); }],
  ])('leaves %s that took the place of the lane between the checks and the removal', async (_name, replace) => {
    const env = await securedLane();
    const real = new LocalExecutor();
    const swapping: CommandExecutorPort = {
      run: (argv, options) => {
        if (argv.includes('fleet-set-aside')) {
          renameSync(env.lane, path.join(env.root, 'moved'));
          replace(env.lane, env);
          writeFileSync(path.join(env.lane, 'kept'), 'kept');
        }
        return real.run(argv, options);
      },
    };
    expect(await remove(env, swapping)).toEqual({ outcome: 'refused', reason: 'not-a-lane-repository' });
    expect(readFileSync(path.join(env.lane, 'kept'), 'utf8')).toBe('kept');
  });

  it('stopped after any one of its commands, loses no work and can be repeated to the same end', async () => {
    const whole = await securedLane();
    const counting = new StoppingExecutor(Number.POSITIVE_INFINITY);
    const read = await activity(whole);
    expect(await workspace(counting).removeWorktree(removal(whole, whole.head, read))).toMatchObject({ outcome: 'removed' });
    expect(counting.calls).toBeGreaterThan(10);
    const env = await securedLane();
    const seen = await activity(env);
    let setAside = 0;
    for (let stopAt = 1; stopAt <= counting.calls; stopAt += 1) {
      const answer = await workspace(new StoppingExecutor(stopAt)).removeWorktree(removal(env, env.head, seen));
      expect(received(env)).toBe(env.head);
      if (besides(env).some((name) => name.startsWith('.fleet-held-'))) {
        expect(answer.outcome).not.toBe('removed');
        setAside += 1;
        expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
        expect(besides(env)).toEqual(['lane-1']);
      }
      if (existsSync(env.lane)) {
        expect(answer.outcome).not.toBe('removed');
        // Without the lock git writes nothing into the folder, so it stays as quiet as it was.
        expect(git(env.lane, '--no-optional-locks', 'status', '--porcelain')).toBe('');
        expect(headOf(env)).toBe(env.head);
      }
    }
    expect(setAside).toBeGreaterThan(5);
    expect(existsSync(env.lane)).toBe(false);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
    expect(besides(env)).toEqual([]);
  }, 180_000);

  it('answers partial when some of the folder cannot be deleted, and the release finishes it', async () => {
    const env = await withLane();
    commitFile(env.lane, '.gitignore', 'held\n');
    await secure(env);
    mkdirSync(path.join(env.lane, 'held'));
    writeFileSync(path.join(env.lane, 'held', 'file'), '');
    chmodSync(path.join(env.lane, 'held'), 0o555);
    const answer = await remove(env);
    const left = besides(env);
    const held = path.join(env.target.worktreeRoot, left[0]!, 'held');
    try {
      expect(answer).toEqual({ outcome: 'partial', detail: 'directory-present' });
      expect(left).toEqual([expect.stringMatching(new RegExp(`^\\.fleet-gone-${laneKey(env.lane)}-`))]);
      expect(await inspect(env)).toEqual({ outcome: 'refused', reason: 'lane-folder-missing' });
      expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'unknown', reason: 'leftovers-failed' });
      expect(keptBases(env)).not.toBe('');
    } finally {
      chmodSync(held, 0o755);
    }
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
    expect(besides(env)).toEqual([]);
  });

  it('refuses a request whose lane repository names another folder, clone, root or branch, with no command run', async () => {
    const env = await securedLane();
    const run = vi.fn();
    const good = removal(env, env.head, '2026-12-30T00:00:00.000Z');
    for (const other of [
      { worktreePath: `${env.lane}-2` }, { clonePath: env.root }, { worktreeRoot: env.root }, { branchName: 'fleet/run-2' }, { baseCommit: 'main' },
    ]) {
      const laneRepository = { ...good.laneRepository, ...other };
      expect(await workspace({ run }).removeWorktree({ ...good, laneRepository })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(await workspace({ run }).removeWorktree({ ...good, laneRepository: null as never })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await workspace({ run }).removeOrphanWorktree(without(good, 'manifest'))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(run).not.toHaveBeenCalled();
  });

  it('is never removed by a request that does not name the lane repository', async () => {
    const env = await securedLane();
    const asWorktree = without(removal(env, env.head, await activity(env)), 'laneRepository');
    expect(await workspace().removeWorktree(asWorktree)).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(await workspace().removeOrphanWorktree(without(asWorktree, 'manifest'))).toEqual({ outcome: 'refused', reason: 'not-a-linked-worktree' });
    expect(existsSync(env.lane)).toBe(true);
  });
});

describe('the second look at a lane repository that is being removed', () => {
  const HELD = new RegExp(`^\\.fleet-held-[0-9a-f]{32}-[0-9a-f-]{36}$`);
  const heldIn = (env: Env) => besides(env).find((name) => HELD.test(name));
  /** Runs `act` once the folder is set aside, before anything reads it there. */
  const afterSetAside = (act: (held: string) => void, env: Env): CommandExecutorPort => {
    const real = new LocalExecutor();
    return {
      run: async (argv, options) => {
        const result = await real.run(argv, options);
        if (argv.includes('fleet-set-aside')) act(path.join(env.target.worktreeRoot, heldIn(env)!));
        return result;
      },
    };
  };

  it.each([
    ['a later commit', { outcome: 'refused', reason: 'lane-head-moved' }, (at: string) => { commitFile(at, 'late', 'late'); }],
    ['a commit under another name', { outcome: 'refused', reason: 'lane-holds-other-work' }, (at: string) => {
      git(at, 'update-ref', 'refs/heads/late', git(at, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'late'));
    }],
    ['a stash', { outcome: 'refused', reason: 'lane-holds-other-work' }, (at: string) => { writeFileSync(path.join(at, 'one'), 'late'); git(at, 'stash', '-q'); }],
    ['another name for the same commit', { outcome: 'refused', reason: 'lane-changed' }, (at: string) => { git(at, 'branch', 'late'); }],
    ['another branch checked out', { outcome: 'refused', reason: 'lane-changed' }, (at: string) => { git(at, 'checkout', '-q', '--detach'); }],
    ['a changed file', { outcome: 'refused', reason: 'lane-changed' }, (at: string) => writeFileSync(path.join(at, 'one'), 'late')],
    ['a new file', { outcome: 'refused', reason: 'lane-changed' }, (at: string) => writeFileSync(path.join(at, 'late'), 'late')],
    ['settings that name a helper', { outcome: 'refused', reason: 'lane-config-untrusted' }, (at: string) => { git(at, 'config', 'core.fsmonitor', '/bin/false'); }],
    ['a ref that cannot be read', { outcome: 'unknown', reason: 'lane-refs-failed' }, (at: string) => writeFileSync(path.join(at, '.git/refs/heads/broken'), 'x\n')],
    ['an index that cannot be read', { outcome: 'unknown', reason: 'lane-index-unread' }, (at: string) => writeFileSync(path.join(at, '.git/index'), 'x')],
  ])('finds %s, deletes nothing and puts the folder back', async (_name, answer, change) => {
    const env = await securedLane();
    let files: string[] = [];
    const late = (held: string) => { change(held); files = readdirSync(held).sort((a, b) => a.localeCompare(b)); };
    expect(await remove(env, afterSetAside(late, env))).toEqual(answer);
    expect(besides(env)).toEqual(['lane-1']);
    expect(readdirSync(env.lane).sort((a, b) => a.localeCompare(b))).toEqual(files);
    expect(files).toContain('work');
  });

  it.each([
    ['a commit', (at: string) => { commitFile(at, 'late', 'late'); }],
    ['a stash', (at: string) => { writeFileSync(path.join(at, 'one'), 'late'); git(at, 'stash', '-q'); }],
    ['a changed file', (at: string) => writeFileSync(path.join(at, 'one'), 'late')],
    ['a file git ignores', (at: string) => writeFileSync(path.join(at, 'ignored'), 'late')],
  ])('puts the folder back when %s is made after everything in it was read', async (_name, change) => {
    const env = await withLane();
    commitFile(env.lane, '.gitignore', 'ignored\n');
    await secure(env);
    let files: string[] = [];
    const late = watching((argv) => argv.includes('fleet-delete'), () => {
      const held = path.join(env.target.worktreeRoot, heldIn(env)!);
      change(held);
      files = listed(held);
    });
    expect(await remove(env, late.executor)).toEqual({ outcome: 'refused', reason: 'lane-changed' });
    expect(besides(env)).toEqual(['lane-1']);
    expect(listed(env.lane)).toEqual(files);
    expect(files).toContain('.gitignore');
  });

  it('puts the folder back when a commit is made while the folder is read, after its head', async () => {
    const env = await securedLane();
    let late = '';
    const during = watching(
      (argv) => argv.includes('status') && argv.some((part) => part.includes('.fleet-held-')),
      () => { late = commitFile(path.join(env.target.worktreeRoot, heldIn(env)!), 'late', 'late'); },
    );
    expect(await remove(env, during.executor)).toEqual({ outcome: 'refused', reason: 'lane-changed' });
    expect(headOf(env)).toBe(late);
  });

  it('names where the folder is when something took its place, and deletes neither', async () => {
    const env = await securedLane();
    const taken = (held: string) => { writeFileSync(path.join(held, 'late'), 'late'); mkdirSync(env.lane); };
    const answer = await remove(env, afterSetAside(taken, env));
    const held = heldIn(env)!;
    expect(answer).toEqual({ outcome: 'unknown', reason: `lane-set-aside:${held}` });
    expect(readFileSync(path.join(env.target.worktreeRoot, held, 'late'), 'utf8')).toBe('late');
    expect(readdirSync(env.lane)).toEqual([]);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    rmSync(env.lane, { recursive: true });
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    expect(readFileSync(path.join(env.lane, 'late'), 'utf8')).toBe('late');
    expect(keptBases(env)).not.toBe('');
  });

  it('a folder that a stopped removal set aside is neither missing nor made again, until the release puts it back', async () => {
    const env = await securedLane();
    const name = `.fleet-held-${laneKey(env.lane)}-x`;
    renameSync(env.lane, path.join(env.target.worktreeRoot, name));
    const aside = { outcome: 'refused', reason: 'lane-set-aside' };
    expect(await inspect(env)).toEqual(aside);
    expect(await adapter().readLaneFolder(targetFor(env))).toEqual(aside);
    expect(await adapter().createLaneRepository({ ...targetFor(env), headCommit: env.head })).toEqual(aside);
    expect(besides(env)).toEqual([name]);
    const unmovable: CommandExecutorPort = {
      run: (argv, options) => (argv.includes('fleet-put-back') ? Promise.reject(new Error('lost')) : new LocalExecutor().run(argv, options)),
    };
    expect(await adapter(unmovable).releaseLaneBase(targetFor(env))).toEqual({ outcome: 'unknown', reason: `lane-set-aside:${name}` });
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    expect(await remove(env)).toMatchObject({ outcome: 'removed' });
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
    expect(besides(env)).toEqual([]);
  });
});

describe('releasing the base of a lane repository', () => {
  /** Real commands; `act` runs once, ahead of the first command that `when` accepts. */
  const beforeCommand = (when: (argv: readonly string[]) => boolean, act: () => Promise<unknown>): CommandExecutorPort => {
    const real = new LocalExecutor();
    let done = false;
    return {
      run: async (argv, options) => {
        if (!done && when(argv)) {
          done = true;
          await act();
        }
        return real.run(argv, options);
      },
    };
  };

  /** The command that removes the ref of a kept base. */
  const removesTheRef = (argv: readonly string[]) => argv.join(' ').includes('update-ref -d');

  it('keeps the base of a folder that is made again, also when the release ends with the command that removes the ref', async () => {
    const env = await withLane();
    const kept = keptBases(env);
    rmSync(env.lane, { recursive: true });
    const real = new LocalExecutor();
    const stopping: CommandExecutorPort = {
      run: async (argv, options) => {
        if (!removesTheRef(argv)) return real.run(argv, options);
        expect(await adapter().createLaneRepository(targetFor(env))).toEqual({ outcome: 'created' });
        await real.run(argv, options);
        // Nothing runs after it: the answer is lost, and so is the caller.
        stopping.run = async () => { throw new Error('stopped'); };
        throw new Error('stopped');
      },
    };
    expect(await adapter(stopping).releaseLaneBase(targetFor(env))).toMatchObject({ outcome: 'unknown' });
    expect(keptBases(env)).toBe(kept);
    const head = commitFile(env.lane, 'work', 'work');
    expect(await secure(env)).toEqual({ outcome: 'secured' });
    expect(received(env)).toBe(head);
  });

  it('keeps the base when the lane path cannot be looked at after the ref was removed', async () => {
    const env = await withLane();
    const kept = keptBases(env);
    rmSync(env.lane, { recursive: true });
    const bin = path.join(env.root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'find'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(bin, 'find'), 0o755);
    const real = new LocalExecutor();
    const blind: CommandExecutorPort = {
      run: (argv, options) => real.run(removesTheRef(argv) ? ['env', `PATH=${bin}:${process.env['PATH']}`, ...argv] : argv, options),
    };
    expect(await adapter(blind).releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    expect(keptBases(env)).toBe(kept);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
  });

  it('keeps the base of a folder that is made again while it is being released', async () => {
    const env = await withLane();
    const kept = keptBases(env);
    rmSync(env.lane, { recursive: true });
    const again = beforeCommand(
      removesTheRef,
      async () => expect(await adapter().createLaneRepository(targetFor(env))).toEqual({ outcome: 'created' }),
    );
    expect(await adapter(again).releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    expect(keptBases(env)).toBe(kept);
    expect(await adapter().readLaneFolder(targetFor(env))).toMatchObject({ outcome: 'present', head: env.base, clean: true });
  });

  it('keeps the base of a folder whose making had started when the release ended', async () => {
    const env = await withLane();
    const kept = keptBases(env);
    rmSync(env.lane, { recursive: true });
    const released = beforeCommand(
      (argv) => argv.includes('init'),
      async () => expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' }),
    );
    expect(await adapter(released).createLaneRepository(targetFor(env))).toEqual({ outcome: 'created' });
    expect(keptBases(env)).toBe(kept);
    expect(await adapter().readLaneFolder(targetFor(env))).toMatchObject({ outcome: 'present', head: env.base, clean: true });
  });

  const leftover = (env: Env, kind: 'new' | 'gone', minutesOld: number, key = laneKey(env.lane)): string => {
    const folder = path.join(env.target.worktreeRoot, `.fleet-${kind}-${key}-x`);
    mkdirSync(folder);
    writeFileSync(path.join(folder, 'file'), '');
    const at = new Date(Date.now() - minutesOld * 60_000);
    utimesSync(folder, at, at);
    return folder;
  };

  it('releases only the ref of the recorded lane, and answers the same when it is asked again', async () => {
    const env = await withLane();
    const second = { ...targetFor(env), worktreePath: path.join(env.target.worktreeRoot, 'lane-2'), branchName: 'fleet/run-2' };
    expect(await adapter().createLaneRepository(second)).toEqual({ outcome: 'created' });
    rmSync(env.lane, { recursive: true });
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
    expect(keptBases(env)).toBe(`refs/fleet/lane-base/fleet/run-2/${laneKey(second.worktreePath)}`);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'already-released' });
    expect(lstatSync(second.worktreePath).isDirectory()).toBe(true);
  });

  it('deletes what stopped calls for this lane left, and nothing of another lane', async () => {
    const env = await withLane();
    rmSync(env.lane, { recursive: true });
    const other = leftover(env, 'gone', 500, laneKey('/another/lane'));
    leftover(env, 'gone', 0);
    leftover(env, 'new', 500);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'released' });
    expect(besides(env)).toEqual([path.basename(other)]);
  });

  it('keeps the ref while a folder for the lane may still be in the making', async () => {
    const env = await withLane();
    rmSync(env.lane, { recursive: true });
    const young = leftover(env, 'new', 1);
    expect(await adapter().releaseLaneBase(targetFor(env))).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    expect(existsSync(young)).toBe(true);
    expect(keptBases(env)).not.toBe('');
  });
});

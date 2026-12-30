/** Making a lane repository and receiving one commit from it, against real git in temporary folders. No network. */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LaneRepositoryAdapter } from '../LaneRepositoryAdapter.adapter.js';
import type { LaneReceiveLimits } from '../LaneRepositoryReceive.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function hashObject(cwd: string, type: string, content: string): string {
  return execFileSync('git', ['-C', cwd, 'hash-object', '-t', type, '-w', '--literally', '--stdin'], { encoding: 'utf8', input: content }).trim();
}
function commitFile(cwd: string, name: string, content: string | Buffer): string {
  writeFileSync(path.join(cwd, name), content);
  git(cwd, 'add', '-f', '--', name);
  git(cwd, 'commit', '-q', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}
const looseObject = (repository: string, id: string) => path.join(repository, '.git', 'objects', id.slice(0, 2), id.slice(2));

const BRANCH = 'fleet/run-1';
interface Env {
  readonly root: string;
  readonly clone: string;
  readonly lane: string;
  readonly base: string;
  readonly target: ReturnType<typeof targetOf>;
}
function targetOf(root: string, clone: string, lane: string, base: string) {
  return {
    clonePath: clone, worktreeRoot: path.join(root, 'lanes'), worktreePath: lane, branchName: BRANCH, baseCommit: base,
    repositoryAddress: path.join(root, 'origin'), recordedHost: null as never,
  };
}

/** A shallow clone (its oldest commit has a parent it does not hold) with a free path for a lane next to it. */
function setup(): Env {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lane-repository-')));
  roots.push(root);
  const origin = path.join(root, 'origin');
  mkdirSync(origin);
  mkdirSync(path.join(root, 'lanes'));
  git(origin, 'init', '-q', '-b', 'main');
  for (const name of ['one', 'two', 'three']) commitFile(origin, name, name);
  const clone = path.join(root, 'clone');
  git(root, 'clone', '-q', '--depth', '2', `file://${origin}`, clone);
  const base = git(clone, 'rev-parse', 'HEAD');
  const lane = path.join(root, 'lanes', 'lane-1');
  return { root, clone, lane, base, target: targetOf(root, clone, lane, base) };
}
function adapter(executor: CommandExecutorPort = new LocalExecutor(), receiveLimits?: LaneReceiveLimits) {
  return new LaneRepositoryAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }), ...(receiveLimits === undefined ? {} : { receiveLimits }),
  });
}
async function withLane(): Promise<Env> {
  const env = setup();
  expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
  return env;
}
const receive = (env: Env, commit: string, limits?: LaneReceiveLimits) =>
  adapter(new LocalExecutor(), limits).receiveLaneCommit({ ...env.target, commit });

function files(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort((a, b) => a.localeCompare(b));
}
function cloneState(clone: string) {
  return {
    refs: git(clone, 'for-each-ref').split('\n'),
    config: readFileSync(path.join(clone, '.git', 'config'), 'utf8'),
    files: files(path.join(clone, '.git')).filter((name) => !name.startsWith(path.join('refs', 'fleet'))),
    index: readFileSync(path.join(clone, '.git', 'index')),
  };
}
/** The branch in the clone, or null while nothing was received. */
function received(env: Env): string | null {
  const line = git(env.clone, 'for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}`);
  return line === '' ? null : line;
}

/** Runs real commands until the call with the given number: that one runs and its answer is lost, and none runs after it. */
class StoppingExecutor implements CommandExecutorPort {
  calls = 0;
  private readonly real = new LocalExecutor();
  constructor(private readonly stopAt: number) {}

  async run(...args: Parameters<CommandExecutorPort['run']>) {
    this.calls += 1;
    if (this.calls > this.stopAt) throw new Error('stopped');
    const result = await this.real.run(...args);
    if (this.calls === this.stopAt) throw new Error('stopped');
    return result;
  }
}

describe('a new lane repository', () => {
  it('has its own git folder, the branch at the base, the configured origin and a readable history', async () => {
    const env = await withLane();
    expect(statSync(path.join(env.lane, '.git')).isDirectory()).toBe(true);
    expect(git(env.lane, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n')).toEqual([
      `refs/heads/${BRANCH} ${env.base}`, `refs/remotes/origin/main ${env.base}`,
    ]);
    expect(git(env.lane, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`);
    expect(git(env.lane, 'remote', 'get-url', 'origin')).toBe(env.target.repositoryAddress);
    expect(readFileSync(path.join(env.lane, 'three'), 'utf8')).toBe('three');
    expect(git(env.lane, 'status', '--porcelain')).toBe('');
    expect(git(env.lane, 'log', '--format=%s').split('\n')).toEqual(['three', 'two']);
    expect(files(path.join(env.root, 'lanes')).filter((name) => name.startsWith('.fleet-new'))).toEqual([]);
  });

  it('takes over the committer settings of the clone', async () => {
    const env = setup();
    git(env.clone, 'config', 'user.name', 'Lane Writer');
    git(env.clone, 'config', 'committer.email', 'lane@example.invalid');
    await adapter().createLaneRepository(env.target);
    expect(git(env.lane, 'config', '--local', '--get-regexp', '^(user|committer)').split('\n')).toEqual([
      'user.name Lane Writer', 'committer.email lane@example.invalid',
    ]);
  });

  it('changes nothing in the clone except one ref that keeps the base commit, also when the lane commits', async () => {
    const env = setup();
    const before = cloneState(env.clone);
    await adapter().createLaneRepository(env.target);
    commitFile(env.lane, 'work', 'work');
    const after = cloneState(env.clone);
    const added = after.refs.filter((line) => !before.refs.includes(line));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(new RegExp(`^${env.base} commit\trefs/fleet/lane-base/${BRANCH}/[0-9a-f]{32}$`));
    expect({ ...after, refs: before.refs }).toEqual(before);
  });

  it('keeps the base commit in the clone through a cleanup, until the lane folder is gone and the base is released', async () => {
    const env = setup();
    const base = git(env.clone, 'commit-tree', `${env.base}^{tree}`, '-p', env.base, '-m', 'only here');
    const target = { ...env.target, baseCommit: base };
    await adapter().createLaneRepository(target);
    git(env.clone, 'gc', '-q', '--prune=now');
    expect(git(env.lane, 'cat-file', '-t', base)).toBe('commit');
    expect(await adapter().releaseLaneBase(target)).toEqual({ outcome: 'refused', reason: 'lane-still-there' });
    rmSync(env.lane, { recursive: true });
    expect(await adapter().releaseLaneBase(target)).toEqual({ outcome: 'released' });
    expect(await adapter().releaseLaneBase(target)).toEqual({ outcome: 'already-released' });
    git(env.clone, 'gc', '-q', '--prune=now');
    expect(() => git(env.clone, 'cat-file', '-e', base)).toThrow();
  });

  it('is found again by a second call, and refused once the lane has committed, with its work left in place', async () => {
    const env = await withLane();
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'already-created' });
    const head = commitFile(env.lane, 'work', 'work');
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
    expect(git(env.lane, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('is complete or absent wherever a call stops, and the next call finishes it', async () => {
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await adapter(counter).createLaneRepository(setup().target)).toEqual({ outcome: 'created' });
    expect(counter.calls).toBeGreaterThan(20);
    const template = setup();
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      const lane = path.join(template.root, 'lanes', `stop-${stopAt}`);
      const target = { ...template.target, worktreePath: lane, branchName: `fleet/stop-${stopAt}` };
      const where = `call ${stopAt}`;
      expect((await adapter(new StoppingExecutor(stopAt)).createLaneRepository(target)).outcome, where).toBe('unknown');
      const complete = existsSync(lane);
      if (complete) expect(git(lane, 'status', '--porcelain', '--branch'), where).toBe(`## ${target.branchName}`);
      expect(await adapter().createLaneRepository(target), where).toEqual({ outcome: complete ? 'already-created' : 'created' });
      expect(git(lane, 'log', '-1', '--format=%s'), where).toBe('three');
    }
  }, 120_000);

  it('removes the old leftover of a stopped call for the same lane, and no other folder', async () => {
    const env = setup();
    await adapter(new StoppingExecutor(20)).createLaneRepository(env.target);
    const lanes = path.join(env.root, 'lanes');
    const [leftover] = readdirSync(lanes);
    expect(leftover).toMatch(/^\.fleet-new-/);
    const other = path.join(lanes, `.fleet-new-${'0'.repeat(32)}-other`);
    mkdirSync(other);
    const old = new Date(Date.now() - 24 * 3600 * 1000);
    for (const folder of [path.join(lanes, leftover!), other]) utimesSync(folder, old, old);
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
    expect(readdirSync(lanes).sort((a, b) => a.localeCompare(b))).toEqual([path.basename(other), 'lane-1']);
  });
});

const occupants: ReadonlyArray<readonly [string, (env: Env) => void]> = [
  ['a folder with a file', ({ lane }) => { mkdirSync(lane); writeFileSync(path.join(lane, 'keep'), 'keep'); }],
  ['a file', ({ lane }) => writeFileSync(lane, 'keep')],
  ['a link that points at nothing', ({ lane, root }) => symlinkSync(path.join(root, 'nothing'), lane)],
  ['a git worktree of the clone', ({ lane, clone }) => { git(clone, 'worktree', 'add', '-q', '-b', 'other', lane); }],
];
describe('a lane path that is taken', () => {
  it.each(occupants)('by %s is refused and left as it is', async (_, occupy) => {
    const env = setup();
    occupy(env);
    const before = files(path.join(env.root, 'lanes'));
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
    expect(files(path.join(env.root, 'lanes'))).toEqual(before);
  });

  const changes: ReadonlyArray<readonly [string, (env: Env) => void]> = [
    ['another file', ({ lane }) => writeFileSync(path.join(lane, 'extra'), '')],
    ['another ref', ({ lane, base }) => { git(lane, 'update-ref', 'refs/tags/x', base); }],
    ['a hook setting', ({ lane }) => { git(lane, 'config', 'core.hooksPath', '/elsewhere'); }],
    ['another origin', ({ lane }) => { git(lane, 'remote', 'set-url', 'origin', '/elsewhere'); }],
    ['more borrowed objects', ({ lane }) => appendFileSync(path.join(lane, '.git', 'objects', 'info', 'alternates'), '/elsewhere\n')],
    ['another checked out branch', ({ lane }) => { git(lane, 'symbolic-ref', 'HEAD', 'refs/remotes/origin/main'); }],
    ['a git folder behind a link', ({ lane, root }) => {
      renameSync(path.join(lane, '.git'), path.join(root, 'moved'));
      symlinkSync(path.join(root, 'moved'), path.join(lane, '.git'));
    }],
  ];
  it.each(changes)('by a lane repository with %s is not taken for a new one', async (_, change) => {
    const env = await withLane();
    change(env);
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'refused', reason: 'path-exists-other' });
  });
});

describe('a request that does not fit the clone', () => {
  const refusals: ReadonlyArray<readonly [string, string, (env: Env) => Partial<Env['target']>]> = [
    ['a branch the clone has', 'branch-exists', ({ clone }) => { git(clone, 'branch', BRANCH); return {}; }],
    ['a base commit the clone does not have', 'base-missing', () => ({ baseCommit: '1'.repeat(40) })],
    ['a base that is a tree', 'not-a-commit', ({ clone }) => ({ baseCommit: git(clone, 'rev-parse', 'HEAD^{tree}') })],
    ['another repository address', 'clone-config-untrusted', () => ({ repositoryAddress: 'https://example.invalid/a/b' })],
    ['an address with a password', 'invalid-request', () => ({ repositoryAddress: 'https://u:p@example.invalid/a/b' })],
    ['a protected branch', 'invalid-request', () => ({ branchName: 'main' })],
    ['a path outside the root', 'invalid-request', ({ root }) => ({ worktreePath: path.join(root, 'elsewhere') })],
    ['a parent that is a link out of the root', 'outside-worktree-root', ({ root }) => {
      mkdirSync(path.join(root, 'out'));
      symlinkSync(path.join(root, 'out'), path.join(root, 'lanes', 'in'));
      return { worktreePath: path.join(root, 'lanes', 'in', 'lane-1') };
    }],
  ];
  it.each(refusals)('is refused for %s', async (_, reason, change) => {
    const env = setup();
    const target = { ...env.target, ...change(env) };
    expect(await adapter().createLaneRepository(target)).toEqual({ outcome: 'refused', reason });
    expect(existsSync(target.worktreePath)).toBe(false);
  });

  it('is refused for a branch that another lane folder uses, and for another base commit at the same path', async () => {
    const env = await withLane();
    const second = { ...env.target, worktreePath: path.join(env.root, 'lanes', 'lane-2') };
    expect(await adapter().createLaneRepository(second)).toEqual({ outcome: 'refused', reason: 'branch-in-use' });
    rmSync(env.lane, { recursive: true });
    const moved = { ...env.target, baseCommit: git(env.clone, 'rev-parse', 'HEAD~1') };
    expect(await adapter().createLaneRepository(moved)).toEqual({ outcome: 'refused', reason: 'base-differs' });
  });
});

describe('receiving a lane commit', () => {
  it('puts exactly that commit on the branch, complete without the lane folder, and then the next one', async () => {
    const env = await withLane();
    const first = commitFile(env.lane, 'work', 'work');
    git(env.lane, 'tag', '-a', '-m', 'tag', 'v1');
    const later = commitFile(env.lane, 'later', 'later');
    const refs = git(env.clone, 'for-each-ref').split('\n');
    expect(await receive(env, first)).toEqual({ outcome: 'received' });
    expect(git(env.clone, 'for-each-ref').split('\n').filter((line) => !refs.includes(line))).toEqual([`${first} commit\trefs/heads/${BRANCH}`]);
    expect(() => git(env.clone, 'cat-file', '-e', later)).toThrow();
    expect(await receive(env, first)).toEqual({ outcome: 'already-received' });
    expect(await receive(env, later)).toEqual({ outcome: 'received' });
    rmSync(env.lane, { recursive: true });
    expect(git(env.clone, 'fsck', '--connectivity-only', '--no-dangling')).toBe('');
    expect(git(env.clone, 'show', `${BRANCH}:work`)).toBe('work');
    expect(readdirSync(path.join(env.clone, '.git', 'fleet-incoming'))).toEqual([]);
  });

  it('receives a commit from a lane that packed its objects', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    git(env.lane, 'gc', '-q');
    expect(await receive(env, head)).toEqual({ outcome: 'received' });
  });

  const refusals: ReadonlyArray<readonly [string, string, (env: Env) => string]> = [
    ['the base commit itself', 'no-new-commit', ({ base }) => base],
    ['a commit the lane does not have', 'commit-missing', () => '1'.repeat(40)],
    ['a commit that only the clone has', 'commit-missing', ({ clone, base }) =>
      git(clone, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'of another lane')],
    ['a tree', 'not-a-commit', ({ lane }) => { commitFile(lane, 'work', 'work'); return git(lane, 'rev-parse', 'HEAD^{tree}'); }],
    ['a commit beside the base', 'not-on-base', ({ lane, base }) => git(lane, 'commit-tree', `${base}^{tree}`, '-m', 'no parent')],
    ['a commit on an older commit than the base', 'not-on-base', ({ lane }) => git(lane, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD~1', '-m', 'm')],
    ['a commit whose file is gone', 'incomplete', ({ lane }) => {
      const head = commitFile(lane, 'work', 'work');
      rmSync(looseObject(lane, git(lane, 'rev-parse', 'HEAD:work')));
      return head;
    }],
    ['a malformed commit', 'objects-refused', ({ lane, base }) =>
      hashObject(lane, 'commit', `tree ${git(lane, 'rev-parse', 'HEAD^{tree}')}\nparent ${base}\nauthor a <a@b> 1 +0000\ncommitter broken\n\nm\n`)],
    ['a tree that names a .git folder', 'objects-refused', ({ lane, base }) => {
      const file = hashObject(lane, 'blob', 'x');
      const inner = execFileSync('git', ['-C', lane, 'mktree'], { encoding: 'utf8', input: `100644 blob ${file}\tconfig\n` }).trim();
      const tree = execFileSync('git', ['-C', lane, 'mktree'], { encoding: 'utf8', input: `040000 tree ${inner}\t.git\n` }).trim();
      return git(lane, 'commit-tree', tree, '-p', base, '-m', 'm');
    }],
  ];
  it.each(refusals)('refuses %s and leaves no object of it in the clone', async (_, reason, prepare) => {
    const env = await withLane();
    const commit = prepare(env);
    const before = cloneState(env.clone);
    // Twice: a refused object must not be let in by a second try.
    for (let round = 0; round < 2; round += 1) {
      expect(await receive(env, commit)).toEqual({ outcome: 'refused', reason });
    }
    expect({ ...cloneState(env.clone), files: [] }).toEqual({ ...before, files: [] });
    expect(cloneState(env.clone).files.filter((name) => name !== 'fleet-incoming')).toEqual(before.files);
  });

  it('refuses a commit that leaves out an earlier result', async () => {
    const env = await withLane();
    const first = commitFile(env.lane, 'work', 'work');
    await receive(env, first);
    git(env.lane, 'reset', '-q', '--hard', env.base);
    expect(await receive(env, commitFile(env.lane, 'other', 'other'))).toEqual({ outcome: 'refused', reason: 'not-a-fast-forward' });
    expect(received(env)).toBe(first);
  });

  it('does not move a branch that something else moved in the meantime', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const executor: CommandExecutorPort = {
      run: (argv, options) => {
        if (argv.includes('push')) git(env.clone, 'update-ref', `refs/heads/${BRANCH}`, env.base);
        return new LocalExecutor().run(argv, options);
      },
    };
    const answer = await adapter(executor).receiveLaneCommit({ ...env.target, commit: head });
    expect(answer).toEqual({ outcome: 'refused', reason: 'branch-not-updated' });
    expect(received(env)).toBe(env.base);
  });

  it('refuses a branch that is checked out in the clone', async () => {
    const env = await withLane();
    const first = commitFile(env.lane, 'work', 'work');
    await receive(env, first);
    git(env.clone, 'checkout', '-q', BRANCH);
    expect(await receive(env, commitFile(env.lane, 'more', 'more'))).toEqual({ outcome: 'refused', reason: 'branch-not-updated' });
    expect(received(env)).toBe(first);
  });

  it('refuses a folder this clone made no lane repository for', async () => {
    const env = setup();
    expect(await receive(env, '1'.repeat(40))).toEqual({ outcome: 'refused', reason: 'lane-not-known' });
  });

  it('refuses a clone whose settings change the checks of what it receives', async () => {
    const env = await withLane();
    git(env.clone, 'config', 'receive.fsck.missingEmail', 'ignore');
    expect(await receive(env, commitFile(env.lane, 'work', 'work'))).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted' });
  });

  it('answers unknown when the lane folder cannot be read', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    rmSync(env.lane, { recursive: true });
    expect(await receive(env, head)).toEqual({ outcome: 'unknown', reason: 'copy-failed' });
  });

  it.skipIf(process.getuid?.() === 0)('answers unknown, not that the commit is missing, when one object file cannot be read', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    chmodSync(looseObject(env.lane, head), 0o000);
    expect(await receive(env, head)).toEqual({ outcome: 'unknown', reason: 'copy-failed' });
  });

  it('answers unknown wherever a call stops, and the next call finishes it', async () => {
    const env = await withLane();
    let head = commitFile(env.lane, 'work', 'work');
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    expect(await adapter(counter).receiveLaneCommit({ ...env.target, commit: head })).toEqual({ outcome: 'received' });
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      const last = head;
      head = commitFile(env.lane, 'work', `work ${stopAt}`);
      const stopped = await adapter(new StoppingExecutor(stopAt)).receiveLaneCommit({ ...env.target, commit: head });
      // Only the removal of the temporary folder may stop without a consequence, and the last read follows it.
      expect(stopped.outcome, `call ${stopAt}`).toBe('unknown');
      expect([last, head]).toContain(received(env));
      expect((await receive(env, head)).outcome, `after call ${stopAt}`).toMatch(/^(already-)?received$/);
      expect(received(env)).toBe(head);
    }
  }, 60_000);
});

describe('the limits of a receive', () => {
  const limits = { maxBytes: 100_000, stepSeconds: 60 };

  it('stops reading a lane store above the size limit', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const big = path.join(env.lane, '.git', 'objects', 'pack', 'pack-big.pack');
    writeFileSync(big, '');
    // One terabyte that takes no space: only a stream that is cut off ends in time.
    truncateSync(big, 1024 ** 4);
    expect(await receive(env, head, limits)).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(received(env)).toBeNull();
  });

  it('ends a step that takes longer than the time limit on the host', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const big = path.join(env.lane, '.git', 'objects', 'pack', 'pack-big.pack');
    writeFileSync(big, '');
    truncateSync(big, 1024 ** 4);
    // The sparse file feeds the copy without end; nothing is written to disk because the count is asked to drop it.
    const executor: CommandExecutorPort = {
      run: (argv, options) => new LocalExecutor().run(argv.map((arg) => arg.replace('> "$2/lane.tar"', '> /dev/null')), options),
    };
    const answer = await adapter(executor, { maxBytes: 1024 ** 5, stepSeconds: 1 }).receiveLaneCommit({ ...env.target, commit: head });
    expect(answer).toEqual({ outcome: 'unknown', reason: 'copy-timed-out' });
  });
});

/** Each item changes the lane's git folder after its commit; `marker` exists once anything of it has run. */
const hostile: ReadonlyArray<readonly [string, 'received' | 'not-a-lane-repository' | 'commit-missing', (env: Env, marker: string, head: string) => void]> = [
  ['settings that name programs', 'received', ({ lane }, marker) => {
    const program = path.join(lane, 'program');
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexec "$@"\n`);
    chmodSync(program, 0o755);
    for (const key of ['uploadpack.packObjectsHook', 'core.fsmonitor', 'core.sshCommand', 'core.alternateRefsCommand', 'gc.recentObjectsHook', 'core.pager']) {
      git(lane, '-c', 'core.fsmonitor=false', 'config', key, program);
    }
  }],
  ['settings git cannot read', 'received', ({ lane }) => writeFileSync(path.join(lane, '.git', 'config'), '[broken')],
  ['hooks', 'received', ({ lane }, marker) => {
    mkdirSync(path.join(lane, '.git', 'hooks'));
    for (const hook of ['pre-push', 'reference-transaction', 'post-update', 'pre-receive', 'update', 'post-receive']) {
      const file = path.join(lane, '.git', 'hooks', hook);
      writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(file, 0o755);
    }
  }],
  ['replace refs', 'received', ({ lane, base }, _marker, head) => {
    git(lane, 'replace', head, git(lane, 'commit-tree', `${base}^{tree}`, '-m', 'swapped'));
  }],
  ['a grafts file and a shallow list that cut the history', 'received', ({ lane }, _marker, head) => {
    mkdirSync(path.join(lane, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(lane, '.git', 'info', 'grafts'), `${head}\n`);
    writeFileSync(path.join(lane, '.git', 'shallow'), `${head}\n`);
  }],
  ['refs that point elsewhere', 'received', ({ lane, base }) => {
    git(lane, 'update-ref', `refs/heads/${BRANCH}`, base);
    writeFileSync(path.join(lane, '.git', 'packed-refs'), 'not a ref list\n');
  }],
  ['an objects folder behind a link', 'not-a-lane-repository', ({ lane, root }) => {
    renameSync(path.join(lane, '.git', 'objects'), path.join(root, 'moved'));
    symlinkSync(path.join(root, 'moved'), path.join(lane, '.git', 'objects'));
  }],
  ['a git folder behind a link', 'not-a-lane-repository', ({ lane, root }) => {
    renameSync(path.join(lane, '.git'), path.join(root, 'moved'));
    symlinkSync(path.join(root, 'moved'), path.join(lane, '.git'));
  }],
  ['a .git file that names another repository', 'not-a-lane-repository', ({ lane, root }) => {
    renameSync(path.join(lane, '.git'), path.join(root, 'moved'));
    writeFileSync(path.join(lane, '.git'), `gitdir: ${path.join(root, 'moved')}\n`);
  }],
  ['its commit in an object file behind a link', 'not-a-lane-repository', ({ lane, root }, _marker, head) => {
    renameSync(looseObject(lane, head), path.join(root, 'moved'));
    symlinkSync(path.join(root, 'moved'), looseObject(lane, head));
  }],
  ['a pipe in place of an object file', 'not-a-lane-repository', ({ lane }, _marker, head) => {
    rmSync(looseObject(lane, head));
    execFileSync('mkfifo', [looseObject(lane, head)]);
  }],
  ['its commit in another folder it borrows from', 'commit-missing', ({ lane, root }) => {
    const objects = path.join(lane, '.git', 'objects');
    cpSync(objects, path.join(root, 'secret'), { recursive: true });
    for (const name of readdirSync(objects)) if (name.length === 2) rmSync(path.join(objects, name), { recursive: true });
    appendFileSync(path.join(objects, 'info', 'alternates'), `${path.join(root, 'secret')}\n`);
  }],
];
describe('a lane git folder', () => {
  it.each(hostile)('with %s runs nothing and answers %s', async (_, expected, change) => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const marker = path.join(env.root, 'ran');
    const config = readFileSync(path.join(env.clone, '.git', 'config'), 'utf8');
    change(env, marker, head);
    rmSync(marker, { force: true });
    const answer = await receive(env, head);
    expect(answer).toEqual(expected === 'received' ? { outcome: 'received' } : { outcome: 'refused', reason: expected });
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(path.join(env.clone, '.git', 'config'), 'utf8')).toBe(config);
    expect(received(env)).toBe(expected === 'received' ? head : null);
    if (expected === 'received') {
      expect(git(env.clone, 'log', '--format=%H', `${env.base}..${BRANCH}`)).toBe(head);
      expect(git(env.clone, 'show', `${BRANCH}:work`)).toBe('work');
    }
  });

  it('with an object file that holds other content does not get that content in', async () => {
    const env = await withLane();
    const head = commitFile(env.lane, 'work', 'work');
    const file = looseObject(env.lane, git(env.lane, 'rev-parse', 'HEAD:work'));
    const other = looseObject(env.lane, hashObject(env.lane, 'blob', 'evil'));
    rmSync(file);
    cpSync(other, file);
    expect(await receive(env, head)).toEqual({ outcome: 'refused', reason: 'incomplete' });
    expect(received(env)).toBeNull();
  });
});

/** Puts the content of one object into the file of another name, as a lane could. */
function forge(env: Env, name: string, content: string): void {
  const from = looseObject(env.lane, hashObject(env.lane, 'commit', content));
  mkdirSync(path.dirname(looseObject(env.lane, name)), { recursive: true });
  cpSync(from, looseObject(env.lane, name));
}
describe('an object file named after a commit of the clone', () => {
  it.each(['base', 'last result'] as const)('does not make a commit look as if it were on the %s', async (missing) => {
    const env = await withLane();
    let last = env.base;
    if (missing === 'last result') {
      last = commitFile(env.lane, 'work', 'work');
      expect(await receive(env, last)).toEqual({ outcome: 'received' });
    }
    const parent = missing === 'base' ? [] : ['-p', env.base];
    const tree = git(env.clone, 'rev-parse', `${env.base}^{tree}`);
    const beside = git(env.clone, 'commit-tree', tree, ...parent, '-m', 'beside');
    forge(env, beside, `tree ${tree}\nparent ${last}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n\nforged\n`);
    const head = hashObject(
      env.lane, 'commit', `tree ${tree}\nparent ${beside}\nauthor a <a@b> 2 +0000\ncommitter a <a@b> 2 +0000\n\nm\n`,
    );
    expect(await receive(env, head)).toEqual({ outcome: 'refused', reason: missing === 'base' ? 'not-on-base' : 'not-a-fast-forward' });
    expect(received(env)).toBe(missing === 'base' ? null : last);
  });
});

describe('the hooks of the clone', () => {
  it('do not run when a lane is made or a commit is received', async () => {
    const env = setup();
    const marker = path.join(env.root, 'ran');
    for (const hook of ['reference-transaction', 'post-checkout', 'pre-receive', 'update', 'post-receive', 'post-update']) {
      const file = path.join(env.clone, '.git', 'hooks', hook);
      writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(file, 0o755);
    }
    await adapter().createLaneRepository(env.target);
    expect(await receive(env, commitFile(env.lane, 'work', 'work'))).toEqual({ outcome: 'received' });
    expect(existsSync(marker)).toBe(false);
  });
});

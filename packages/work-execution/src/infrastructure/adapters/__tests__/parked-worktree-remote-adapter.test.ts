/**
 * GCPARK1d: ParkedWorktreeRemoteAdapter against real git and a local bare
 * remote, plus a recording executor for argv and refuse-before-run assertions.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { ParkedWorktreeRemoteAdapter } from '../ParkedWorktreeRemoteAdapter.adapter.js';

const HOST = { hostName: 'h' } as unknown as AttemptRunnerRecord;
const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

let recordedClone = '';
let recordedRemote = '';

function setup(): { base: string; clone: string; remote: string; head: string } {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gcpark1d-remote-')));
  roots.push(base);
  const remote = path.join(base, 'remote.git');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  mkdirSync(clone);
  execFileSync('git', ['init', '-q', '-b', 'main', clone]);
  git(clone, 'remote', 'add', 'origin', remote);
  writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'init');
  recordedClone = clone;
  recordedRemote = remote;
  return { base, clone, remote, head: git(clone, 'rev-parse', 'HEAD') };
}

class Recording implements CommandExecutorPort {
  readonly calls: string[][] = [];
  constructor(private readonly override?: (argv: readonly string[]) => CommandRunResult | null) {}
  private readonly inner = new LocalExecutor();
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push([...argv]);
    return this.override?.(argv) ?? this.inner.run(argv, options);
  }
}
// The project's recorded clone for the recorded host is the one the latest setup() made.
const profileRead = { readProjectProfile: async () => ({ repository: recordedRemote, clones: { h: { path: recordedClone } } }) as never };
const over = (executor: CommandExecutorPort) =>
  new ParkedWorktreeRemoteAdapter({ executorForRecordedHost: () => ({ ok: true, executor }), profileRead });
const ok = (stdout: string, exitCode = 0): CommandRunResult => ({ exitCode, signal: null, stdout, stderr: '' });
const req = (env: { clone: string; head: string }, over2: Record<string, unknown> = {}) => ({
  repositoryRoot: env.clone, worktreePath: env.clone + '-wt', headSha: env.head, branchName: BRANCH, projectId: 'p1', recordedHost: HOST, ...over2,
});

describe('pushBranch', () => {
  it('pushes the commit to the run branch and the remote then shows it', async () => {
    const env = setup();
    const rec = new Recording();
    const adapter = over(rec);
    expect(await adapter.pushBranch(req(env))).toEqual({ outcome: 'pushed' });
    expect(git(env.remote, 'rev-parse', 'refs/heads/' + BRANCH)).toBe(env.head);
    expect(await adapter.readRemoteBranchHead({ repositoryRoot: env.clone, branchName: BRANCH, projectId: 'p1', recordedHost: HOST })).toEqual({ outcome: 'read', headSha: env.head });
  });
  it('uses one pinned push with the literal origin and one plain refspec: no force, no plus, no hooks', async () => {
    const env = setup();
    const rec = new Recording();
    await over(rec).pushBranch(req(env));
    const push = rec.calls.find((argv) => argv.includes('push'))!;
    const tail = push.slice(push.indexOf('push'));
    expect(tail).toEqual(['push', '--receive-pack=git-receive-pack', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', '--no-signed', 'origin', env.head + ':refs/heads/' + BRANCH]);
    expect(push.some((a) => a === '--force' || a === '-f' || a.startsWith('+') || a.startsWith('--force'))).toBe(false);
    expect(push).toContain('core.hooksPath=/dev/null');
  });
  it('refuses a non-fast-forward update and leaves the remote branch where it was', async () => {
    const env = setup();
    const adapter = over(new Recording());
    await adapter.pushBranch(req(env));
    git(env.clone, 'checkout', '-q', '--orphan', 'other');
    writeFileSync(path.join(env.clone, 'b.txt'), 'x\n');
    git(env.clone, 'add', 'b.txt');
    git(env.clone, 'commit', '-q', '-m', 'unrelated');
    const other = git(env.clone, 'rev-parse', 'HEAD');
    expect(await adapter.pushBranch(req(env, { headSha: other }))).toEqual({ outcome: 'refused', reason: 'push-rejected' });
    expect(git(env.remote, 'rev-parse', 'refs/heads/' + BRANCH)).toBe(env.head);
  });
  it('refuses protected, release and default branches before any command runs', async () => {
    const env = setup();
    for (const [branchName, defaultBranch] of [['main', undefined], ['master', undefined], ['release/2', undefined], ['releases/x', undefined], ['trunk', undefined], ['fleet/custom', 'fleet/custom']] as const) {
      const rec = new Recording();
      const answer = await over(rec).pushBranch(req(env, { branchName, ...(defaultBranch === undefined ? {} : { defaultBranch }) }));
      expect(answer, branchName).toEqual({ outcome: 'refused', reason: 'protected-branch' });
      expect(rec.calls, branchName).toHaveLength(0);
    }
  });
  it('refuses an unsafe branch, a bad sha and a relative repository with no command run', async () => {
    const env = setup();
    for (const bad of [{ branchName: '-x' }, { branchName: 'a..b' }, { headSha: 'abc' }, { headSha: '--force' }, { repositoryRoot: 'rel' }]) {
      const rec = new Recording();
      expect((await over(rec).pushBranch(req(env, bad))).outcome, JSON.stringify(bad)).toBe('refused');
      expect(rec.calls).toHaveLength(0);
    }
  });
  it('refuses a clone that carries a push target, refspec, mirror or push option, and never pushes', async () => {
    for (const [key, value] of [['remote.origin.pushurl', '/tmp/elsewhere'], ['remote.origin.push', 'refs/heads/*:refs/heads/*'], ['remote.origin.mirror', 'true'], ['push.pushOption', 'x']] as const) {
      const env = setup();
      git(env.clone, 'config', key, value);
      const rec = new Recording();
      expect(await over(rec).pushBranch(req(env)), key).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted' });
      expect(rec.calls.some((argv) => argv.includes('push')), key).toBe(false);
    }
  });
  it('answers unknown when the host does not resolve or git does not answer', async () => {
    const env = setup();
    const none = new ParkedWorktreeRemoteAdapter({ executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never, profileRead });
    expect((await none.pushBranch(req(env))).outcome).toBe('unknown');
    const dead = over(new Recording((argv) => (argv.includes('push') ? { exitCode: null, signal: null, stdout: '', stderr: '', error: 'x' } : null)));
    expect((await dead.pushBranch(req(env))).outcome).toBe('unknown');
  });
});

describe('the recorded clone binding', () => {
  it('refuses a push or a read addressed to another trusted clone, and runs no command', async () => {
    const mine = setup();
    const other = setup();
    recordedClone = mine.clone;
    recordedRemote = mine.remote;
    const rec = new Recording();
    const adapter = over(rec);
    expect(await adapter.pushBranch(req(other))).toEqual({ outcome: 'refused', reason: 'not-the-recorded-clone' });
    expect(await adapter.readRemoteBranchHead({ repositoryRoot: other.clone, branchName: BRANCH, projectId: 'p1', recordedHost: HOST })).toEqual({
      outcome: 'unknown',
      reason: 'not-the-recorded-clone',
    });
    expect(rec.calls).toHaveLength(0);
    expect(await adapter.pushBranch(req(mine))).toEqual({ outcome: 'pushed' });
  });
  it('refuses when the project has no clone for the recorded host, an unreadable profile or no project id', async () => {
    const env = setup();
    const noClone = new ParkedWorktreeRemoteAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new Recording() }),
      profileRead: { readProjectProfile: async () => ({ repository: env.remote, clones: { other: { path: env.clone } } }) as never },
    });
    expect(await noClone.pushBranch(req(env))).toEqual({ outcome: 'refused', reason: 'not-the-recorded-clone' });
    const broken = new ParkedWorktreeRemoteAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new Recording() }),
      profileRead: { readProjectProfile: async () => { throw new Error('x'); } },
    });
    expect((await broken.pushBranch(req(env))).outcome).toBe('unknown');
    expect(await over(new Recording()).pushBranch(req(env, { projectId: '' }))).toEqual({ outcome: 'refused', reason: 'not-the-recorded-clone' });
  });
});

describe('the profile default branch', () => {
  it('refuses a push to the profile default branch even when the caller omits or misstates it, with no command run', async () => {
    const env = setup();
    for (const defaultBranch of ['stable', 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV']) {
      const rec = new Recording();
      const adapter = new ParkedWorktreeRemoteAdapter({
        executorForRecordedHost: () => ({ ok: true, executor: rec }),
        profileRead: { readProjectProfile: async () => ({ repository: env.remote, defaultBranch, clones: { h: { path: env.clone } } }) as never },
      });
      const branchName = defaultBranch;
      const omitted = await adapter.pushBranch(req(env, { branchName }));
      const misstated = await adapter.pushBranch(req(env, { branchName, defaultBranch: 'something-else' }));
      expect(omitted, defaultBranch).toEqual({ outcome: 'refused', reason: 'protected-branch' });
      expect(misstated, defaultBranch).toEqual({ outcome: 'refused', reason: 'protected-branch' });
      expect(rec.calls, defaultBranch).toHaveLength(0);
    }
  });
  it('refuses when the profile default branch is present but not a string', async () => {
    const env = setup();
    for (const defaultBranch of [7, true, {}, ['main']]) {
      const rec = new Recording();
      const adapter = new ParkedWorktreeRemoteAdapter({
        executorForRecordedHost: () => ({ ok: true, executor: rec }),
        profileRead: { readProjectProfile: async () => ({ repository: env.remote, defaultBranch, clones: { h: { path: env.clone } } }) as never },
      });
      expect(await adapter.pushBranch(req(env)), JSON.stringify(defaultBranch)).toEqual({ outcome: 'refused', reason: 'not-the-recorded-clone' });
      expect(rec.calls).toHaveLength(0);
    }
  });
  it('still pushes the run branch when the profile default branch is another branch', async () => {
    const env = setup();
    const adapter = new ParkedWorktreeRemoteAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: new Recording() }),
      profileRead: { readProjectProfile: async () => ({ repository: env.remote, defaultBranch: 'stable', clones: { h: { path: env.clone } } }) as never },
    });
    expect(await adapter.pushBranch(req(env))).toEqual({ outcome: 'pushed' });
  });
});

describe('readRemoteBranchHead', () => {
  const read = (adapter: ParkedWorktreeRemoteAdapter, env: { clone: string }) =>
    adapter.readRemoteBranchHead({ repositoryRoot: env.clone, branchName: BRANCH, projectId: 'p1', recordedHost: HOST });
  it('answers a null head for a branch the remote does not have', async () => {
    const env = setup();
    expect(await read(over(new Recording()), env)).toEqual({ outcome: 'read', headSha: null });
  });
  it('accepts exactly one line for exactly this ref', async () => {
    const env = setup();
    const sha = 'a'.repeat(40);
    const lsRemote = (stdout: string) => over(new Recording((argv) => (argv.includes('ls-remote') && !argv.includes('--get-url') ? ok(stdout) : null)));
    expect(await read(lsRemote(sha + '\trefs/heads/' + BRANCH + '\n'), env)).toEqual({ outcome: 'read', headSha: sha });
    for (const bad of [
      '',
      sha + '\trefs/heads/other\n',
      sha + '\trefs/heads/' + BRANCH + '\n' + sha + '\trefs/heads/' + BRANCH + '2\n',
      'abc\trefs/heads/' + BRANCH + '\n',
      sha + ' refs/heads/' + BRANCH + '\n',
    ]) {
      expect((await read(lsRemote(bad), env)).outcome, JSON.stringify(bad)).toBe('unknown');
    }
  });
  it('treats exit 2 as absent and any other failure as unknown', async () => {
    const env = setup();
    const withExit = (code: number | null) =>
      over(new Recording((argv) => (argv.includes('ls-remote') && !argv.includes('--get-url') ? (code === null ? { exitCode: null, signal: null, stdout: '', stderr: '', error: 'x' } : ok('', code)) : null)));
    expect(await read(withExit(2), env)).toEqual({ outcome: 'read', headSha: null });
    expect((await read(withExit(128), env)).outcome).toBe('unknown');
    expect((await read(withExit(null), env)).outcome).toBe('unknown');
  });
});

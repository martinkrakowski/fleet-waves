/**
 * GCPARK1c: WorktreeRecreateAdapter against real git in a temp directory
 * (local executor), plus a recording executor for argv and refusal-before-run
 * assertions.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import {
  WORKTREE_INSTALL_TIMEOUT_MS,
  WORKTREE_RECREATE_CALL_TIMEOUT_MS,
  WorktreeRecreateAdapter,
  isCleanAbsolutePath,
} from '../WorktreeRecreateAdapter.adapter.js';

const HOST = { hostName: 'h' } as unknown as AttemptRunnerRecord;
const BRANCH = 'fleet/run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
}

interface Env {
  readonly base: string;
  readonly clone: string;
  readonly root: string;
  readonly worktree: string;
  readonly head: string;
}

function setup(): Env {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gcpark1c-')));
  roots.push(base);
  const clone = path.join(base, 'clone');
  const root = path.join(base, 'wt');
  mkdirSync(clone);
  mkdirSync(root);
  execFileSync('git', ['init', '-q', '-b', 'main', clone]);
  writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'init');
  git(clone, 'branch', BRANCH);
  return { base, clone, root, worktree: path.join(root, 'attempt-1'), head: git(clone, 'rev-parse', BRANCH) };
}

class Recording implements CommandExecutorPort {
  readonly calls: string[][] = [];
  constructor(private readonly inner: CommandExecutorPort, private readonly override?: (argv: readonly string[]) => CommandRunResult | null) {}
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push([...argv]);
    return this.override?.(argv) ?? this.inner.run(argv, options);
  }
}

function workspaceOver(executor: CommandExecutorPort): WorktreeRecreateAdapter {
  return new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
}
const local = (): Recording => new Recording(new LocalExecutor());
const failed: CommandRunResult = { exitCode: null, signal: null, stdout: '', stderr: '', error: 'x' };

describe('readRefHead', () => {
  it('reads the commit a present branch points at', async () => {
    const env = setup();
    const answer = await workspaceOver(local()).readRefHead({ clonePath: env.clone, branchName: BRANCH, recordedHost: HOST });
    expect(answer).toEqual({ outcome: 'read', headSha: env.head });
  });
  it('answers a null head for an absent branch', async () => {
    const env = setup();
    const answer = await workspaceOver(local()).readRefHead({ clonePath: env.clone, branchName: 'fleet/run-gone', recordedHost: HOST });
    expect(answer).toEqual({ outcome: 'read', headSha: null });
  });
  it('answers unknown, not absent, when git does not answer', async () => {
    const env = setup();
    const ws = workspaceOver(new Recording(new LocalExecutor(), (argv) => (argv.includes('rev-parse') ? failed : null)));
    expect((await ws.readRefHead({ clonePath: env.clone, branchName: BRANCH, recordedHost: HOST })).outcome).toBe('unknown');
  });
  it('refuses an unsafe branch or relative clone with no command run', async () => {
    const rec = local();
    const ws = workspaceOver(rec);
    expect((await ws.readRefHead({ clonePath: '/x', branchName: '-x', recordedHost: HOST })).outcome).toBe('unknown');
    expect((await ws.readRefHead({ clonePath: 'rel', branchName: BRANCH, recordedHost: HOST })).outcome).toBe('unknown');
    expect(rec.calls).toHaveLength(0);
  });
});

describe('createWorktreeFromRef', () => {
  const request = (env: Env, over: Record<string, unknown> = {}) => ({
    clonePath: env.clone,
    worktreeRoot: env.root,
    worktreePath: env.worktree,
    branchName: BRANCH,
    expectedHead: env.head,
    recordedHost: HOST,
    ...over,
  });

  it('creates the worktree on the existing branch at the expected head, with no new branch and no force', async () => {
    const env = setup();
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env))).toEqual({ outcome: 'recreated' });
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + BRANCH);
    const add = rec.calls.find((argv) => argv.includes('worktree'));
    expect(add).toBeDefined();
    expect(add!.slice(add!.indexOf('worktree'))).toEqual(['worktree', 'add', '--', env.worktree, BRANCH]);
    expect(add).not.toContain('-b');
    expect(add).not.toContain('--force');
  });
  it('refuses head-mismatch when the ref moved, and never adds', async () => {
    const env = setup();
    const rec = local();
    const other = 'f'.repeat(40);
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env, { expectedHead: other }))).toEqual({ outcome: 'refused', reason: 'head-mismatch' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
    expect(existsSync(env.worktree)).toBe(false);
  });
  it('refuses a path that already exists, and never adds', async () => {
    const env = setup();
    mkdirSync(env.worktree);
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env))).toEqual({ outcome: 'refused', reason: 'path-exists' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });
  it('refuses a symlink leaf even when it dangles', async () => {
    const env = setup();
    symlinkSync(path.join(env.base, 'nowhere'), env.worktree);
    expect((await workspaceOver(local()).createWorktreeFromRef(request(env))).outcome).toBe('refused');
  });
  it('refuses when a symlinked parent escapes the worktree root, and never adds', async () => {
    const env = setup();
    const outside = path.join(env.base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, path.join(env.root, 'link'));
    const rec = local();
    const answer = await workspaceOver(rec).createWorktreeFromRef(request(env, { worktreePath: path.join(env.root, 'link', 'wt') }));
    expect(answer).toEqual({ outcome: 'refused', reason: 'outside-worktree-root' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });
  it('refuses with no git add when the physical path of the root or parent cannot be read', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) => (argv.includes('pwd -P') || argv.some((a) => a.includes('pwd -P')) ? failed : null));
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env))).toEqual({ outcome: 'refused', reason: 'outside-worktree-root' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });
  it('refuses a worktree path inside the clone', async () => {
    const env = setup();
    const rec = local();
    const answer = await workspaceOver(rec).createWorktreeFromRef(
      request(env, { worktreeRoot: env.clone, worktreePath: path.join(env.clone, 'inside') }),
    );
    expect(answer).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(rec.calls).toHaveLength(0);
  });
  it('refuses lexically invalid requests with no command run', async () => {
    const env = setup();
    const rec = local();
    const ws = workspaceOver(rec);
    for (const over of [
      { worktreePath: env.root + '/../x' },
      { worktreePath: 'relative' },
      { worktreePath: env.root + '/a\nb' },
      { worktreePath: env.base + '/elsewhere' },
      { branchName: '-evil' },
      { expectedHead: 'abc' },
    ]) {
      expect((await ws.createWorktreeFromRef(request(env, over))).outcome).toBe('refused');
    }
    expect(rec.calls).toHaveLength(0);
  });
  it('passes hostile characters only as discrete argv elements, never inside a script', async () => {
    const env = setup();
    const odd = path.join(env.root, 'a b;$(touch pwned)');
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env, { worktreePath: odd }))).toEqual({ outcome: 'recreated' });
    expect(existsSync(path.join(env.root, 'pwned'))).toBe(false);
    expect(existsSync(odd)).toBe(true);
    for (const argv of rec.calls.filter((a) => a[0] === 'sh')) {
      expect(argv[2]).not.toContain('pwned');
    }
  });
});

describe('applySavedPatch', () => {
  async function recreated(): Promise<{ env: Env; patch: string }> {
    const env = setup();
    await workspaceOver(local()).createWorktreeFromRef({
      clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST,
    });
    writeFileSync(path.join(env.worktree, 'a.txt'), 'one\ntwo\n');
    const diff = git(env.worktree, 'diff', 'HEAD', '--binary') + '\n';
    git(env.worktree, 'checkout', '--', 'a.txt');
    const patch = env.worktree + '.attempt-1' + '.park.patch';
    writeFileSync(patch, diff);
    return { env, patch };
  }

  it('applies the saved edits to the working tree only', async () => {
    const { env, patch } = await recreated();
    expect(await workspaceOver(local()).applySavedPatch({ worktreePath: env.worktree, patchPath: patch, recordedHost: HOST })).toEqual({ outcome: 'applied' });
    expect(readFileSync(path.join(env.worktree, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(git(env.worktree, 'diff', '--cached', '--name-only')).toBe('');
    expect(existsSync(patch)).toBe(true);
  });
  it('refuses a patch that does not apply and leaves the tree untouched', async () => {
    const { env, patch } = await recreated();
    writeFileSync(path.join(env.worktree, 'a.txt'), 'changed\n');
    const rec = local();
    expect(await workspaceOver(rec).applySavedPatch({ worktreePath: env.worktree, patchPath: patch, recordedHost: HOST })).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(readFileSync(path.join(env.worktree, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(rec.calls.filter((argv) => argv.includes('apply') && !argv.includes('--check'))).toHaveLength(0);
  });
  it('refuses a patch path in the wrong place or of the wrong shape with no command run', async () => {
    const { env, patch } = await recreated();
    for (const bad of [
      path.join(env.worktree, 'in.park.patch'),
      path.join(env.base, 'other.park.patch'),
      env.worktree + '.attempt-1.txt',
      path.join(env.root, 'x', '..', 'y.park.patch'),
    ]) {
      const rec = local();
      expect((await workspaceOver(rec).applySavedPatch({ worktreePath: env.worktree, patchPath: bad, recordedHost: HOST })).outcome).toBe('refused');
      expect(rec.calls).toHaveLength(0);
    }
    expect(patch).toContain('.park.patch');
  });
  it('refuses a symlinked patch file', async () => {
    const { env, patch } = await recreated();
    const real = path.join(env.base, 'real.txt');
    writeFileSync(real, readFileSync(patch));
    rmSync(patch);
    symlinkSync(real, patch);
    expect(await workspaceOver(local()).applySavedPatch({ worktreePath: env.worktree, patchPath: patch, recordedHost: HOST })).toEqual({ outcome: 'refused', reason: 'patch-not-a-regular-file' });
  });
  it('refuses a directory that is not the toplevel of a worktree', async () => {
    const { env, patch } = await recreated();
    mkdirSync(path.join(env.worktree, 'sub'));
    const sub = path.join(env.worktree, 'sub');
    const subPatch = sub + '.attempt-1.park.patch';
    writeFileSync(subPatch, readFileSync(patch));
    const answer = await workspaceOver(local()).applySavedPatch({ worktreePath: sub, patchPath: subPatch, recordedHost: HOST });
    expect(answer).toEqual({ outcome: 'refused', reason: 'not-a-worktree-toplevel' });
  });
});

describe('installWorktreeDependencies', () => {
  it('runs one immutable yarn install in the worktree, the path as a parameter', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('yarn') ? { exitCode: 0, signal: null, stdout: 'secret-output', stderr: '' } : null,
    );
    const ws = workspaceOver(rec);
    await ws.createWorktreeFromRef({ clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST });
    expect(await ws.installWorktreeDependencies({ worktreePath: env.worktree, recordedHost: HOST })).toEqual({ outcome: 'installed' });
    const install = rec.calls.find((argv) => argv.includes('yarn'))!;
    expect(install.slice(install.indexOf('yarn'))).toEqual(['yarn', 'install', '--immutable']);
    expect(install[4]).toBe(env.worktree);
    expect(install[2]).not.toContain(env.worktree);
  });
  it('refuses a non-zero install with a fixed reason and no output text', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('yarn') ? { exitCode: 1, signal: null, stdout: 'token-abc', stderr: 'token-abc' } : null,
    );
    const ws = workspaceOver(rec);
    await ws.createWorktreeFromRef({ clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST });
    const answer = await ws.installWorktreeDependencies({ worktreePath: env.worktree, recordedHost: HOST });
    expect(answer).toEqual({ outcome: 'refused', reason: 'install-failed' });
  });
  it('answers unknown when the install does not report an exit', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) => (argv.includes('yarn') ? failed : null));
    const ws = workspaceOver(rec);
    await ws.createWorktreeFromRef({ clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST });
    expect((await ws.installWorktreeDependencies({ worktreePath: env.worktree, recordedHost: HOST })).outcome).toBe('unknown');
  });
  it('refuses a directory that is not a worktree toplevel before any install', async () => {
    const env = setup();
    const rec = local();
    const answer = await workspaceOver(rec).installWorktreeDependencies({ worktreePath: env.root, recordedHost: HOST });
    expect(answer.outcome).not.toBe('installed');
    expect(rec.calls.some((argv) => argv.includes('yarn'))).toBe(false);
  });
});

describe('resolveContainedPath', () => {
  it('contains a path below the root, existing or not', async () => {
    const env = setup();
    const ws = workspaceOver(local());
    expect(await ws.resolveContainedPath({ root: env.root, path: path.join(env.root, 'new', 'deeper'), recordedHost: HOST })).toEqual({ outcome: 'contained' });
  });
  it('flags a symlinked ancestor and a symlink leaf as escaped', async () => {
    const env = setup();
    const outside = path.join(env.base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, path.join(env.root, 'link'));
    const ws = workspaceOver(local());
    expect(await ws.resolveContainedPath({ root: env.root, path: path.join(env.root, 'link', 'x'), recordedHost: HOST })).toEqual({ outcome: 'escaped' });
    expect(await ws.resolveContainedPath({ root: env.root, path: path.join(env.root, 'link'), recordedHost: HOST })).toEqual({ outcome: 'escaped' });
  });
  it('answers unknown when the root cannot be resolved', async () => {
    const env = setup();
    const ws = workspaceOver(new Recording(new LocalExecutor(), () => failed));
    expect((await ws.resolveContainedPath({ root: env.root, path: env.worktree, recordedHost: HOST })).outcome).toBe('unknown');
  });
});

describe('resolveContainedPath on files', () => {
  it('contains an existing patch file directly under the root, keeping its own name', async () => {
    const env = setup();
    const patch = path.join(env.root, 'attempt-1.attempt-1.park.patch');
    writeFileSync(patch, 'x\n');
    expect(await workspaceOver(local()).resolveContainedPath({ root: env.root, path: patch, recordedHost: HOST })).toEqual({ outcome: 'contained' });
  });
  it('flags the same file reached through a symlinked directory as escaped', async () => {
    const env = setup();
    const outside = path.join(env.base, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'p.park.patch'), 'x\n');
    symlinkSync(outside, path.join(env.root, 'link'));
    expect(await workspaceOver(local()).resolveContainedPath({ root: env.root, path: path.join(env.root, 'link', 'p.park.patch'), recordedHost: HOST })).toEqual({ outcome: 'escaped' });
  });
  it('flags an existing file outside the root as escaped, not contained', async () => {
    const env = setup();
    const file = path.join(env.base, 'elsewhere.park.patch');
    writeFileSync(file, 'x\n');
    expect(await workspaceOver(local()).resolveContainedPath({ root: env.root, path: file, recordedHost: HOST })).toEqual({ outcome: 'escaped' });
  });
  it('treats a root that is itself a symlink as its physical directory in both walks', async () => {
    const env = setup();
    const linkRoot = path.join(env.base, 'rootlink');
    symlinkSync(env.root, linkRoot);
    const ws = workspaceOver(local());
    expect(await ws.resolveContainedPath({ root: linkRoot, path: path.join(linkRoot, 'attempt-1'), recordedHost: HOST })).toEqual({ outcome: 'contained' });
    const created = await ws.createWorktreeFromRef({
      clonePath: env.clone, worktreeRoot: linkRoot, worktreePath: path.join(linkRoot, 'attempt-1'), branchName: BRANCH, expectedHead: env.head, recordedHost: HOST,
    });
    expect(created).toEqual({ outcome: 'recreated' });
  });
});

describe('host, config and post-add verification', () => {
  const req = (env: Env) => ({
    clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST,
  });
  it('answers unknown with no command run when the host does not resolve or the resolver throws', async () => {
    const env = setup();
    const none = new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: false, reason: 'no host' }) as never });
    const boom = new WorktreeRecreateAdapter({ executorForRecordedHost: () => { throw new Error('x'); } });
    for (const ws of [none, boom]) {
      expect((await ws.readRefHead({ clonePath: env.clone, branchName: BRANCH, recordedHost: HOST })).outcome).toBe('unknown');
      expect((await ws.createWorktreeFromRef(req(env))).outcome).toBe('unknown');
      expect((await ws.resolveContainedPath({ root: env.root, path: env.worktree, recordedHost: HOST })).outcome).toBe('unknown');
      expect((await ws.installWorktreeDependencies({ worktreePath: env.worktree, recordedHost: HOST })).outcome).toBe('unknown');
    }
    expect(existsSync(env.worktree)).toBe(false);
  });
  it('refuses to create from a clone whose configuration carries an untrusted key, and never adds', async () => {
    const env = setup();
    git(env.clone, 'config', 'http.proxy', 'x');
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(req(env))).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
    expect((await workspaceOver(local()).readRefHead({ clonePath: env.clone, branchName: BRANCH, recordedHost: HOST })).outcome).toBe('unknown');
  });
  const okRun = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
  it('refuses head-mismatch when git reports the add done but the new worktree HEAD differs', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) => {
      if (argv.includes('add')) return okRun('');
      if (argv.includes('--verify') && argv.includes('HEAD')) return okRun('e'.repeat(40) + '\n');
      if (argv.includes('symbolic-ref')) return okRun('refs/heads/' + BRANCH + '\n');
      return null;
    });
    expect(await workspaceOver(rec).createWorktreeFromRef(req(env))).toEqual({ outcome: 'refused', reason: 'head-mismatch' });
  });
  it('refuses branch-mismatch when the new worktree sits on another branch', async () => {
    const env = setup();
    const rec = new Recording(new LocalExecutor(), (argv) => {
      if (argv.includes('add')) return okRun('');
      if (argv.includes('--verify') && argv.includes('HEAD')) return okRun(env.head + '\n');
      if (argv.includes('symbolic-ref')) return okRun('refs/heads/other\n');
      return null;
    });
    expect(await workspaceOver(rec).createWorktreeFromRef(req(env))).toEqual({ outcome: 'refused', reason: 'branch-mismatch' });
  });
});

describe('budget and path shape', () => {
  it('keeps the per-call deadline above the install budget', () => {
    // install pre-checks (30 s + 60 s + 60 s) plus the install itself, with margin.
    expect(WORKTREE_RECREATE_CALL_TIMEOUT_MS).toBeGreaterThan(30_000 + 60_000 + 60_000 + WORKTREE_INSTALL_TIMEOUT_MS);
  });
  it('accepts only clean absolute paths', () => {
    expect(isCleanAbsolutePath('/a/b')).toBe(true);
    for (const bad of ['/', '', 'a', '/a//b', '/a/./b', '/a/../b', '/a\0b', '/a/', 7, null]) {
      expect(isCleanAbsolutePath(bad)).toBe(false);
    }
  });
});

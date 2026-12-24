/**
 * GCPARK1c: WorktreeRecreateAdapter against real git in a temp directory
 * (local executor), plus a recording executor for argv and refusal-before-run
 * assertions.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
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
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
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

describe('registerForcedFiles', () => {
  const patchOf = (env: Env, name = 'saved') => `${env.worktree}.${name}.park.patch`;
  const request = (env: Env, name?: string) => ({ worktreePath: env.worktree, patchPath: patchOf(env, name), recordedHost: HOST });

  /** A worktree of a commit that ignores `*.log`, with the files a lane edits and forces in it. */
  function ignoring(committed: Record<string, string> = {}): Env {
    const env = setup();
    writeFileSync(path.join(env.clone, '.gitignore'), '*.log\n');
    for (const [name, content] of Object.entries(committed)) {
      mkdirSync(path.dirname(path.join(env.clone, name)), { recursive: true });
      writeFileSync(path.join(env.clone, name), content);
    }
    git(env.clone, 'add', '-f', '.');
    git(env.clone, 'commit', '-q', '-m', 'ignore');
    git(env.clone, 'branch', '-f', BRANCH);
    git(env.clone, 'worktree', 'add', '-q', env.worktree, BRANCH);
    return env;
  }
  const force = (env: Env, name: string, content = `${name}\n`) => {
    writeFileSync(path.join(env.worktree, name), content);
    git(env.worktree, '--literal-pathspecs', 'add', '-f', '--', name);
  };
  const save = async (env: Env, name = 'saved') =>
    (await new WorkspaceAdapter({ executor: new LocalExecutor() }).preserveWorktreeEdits({ worktreePath: env.worktree, patchPath: patchOf(env, name) })).outcome;
  /** Save, clear the worktree as a release does, and apply the patch again. */
  async function savedAndApplied(env: Env): Promise<void> {
    expect(await save(env)).toBe('preserved');
    git(env.worktree, 'reset', '-q', '--hard');
    git(env.worktree, 'clean', '-qfd');
    expect(await workspaceOver(local()).applySavedPatch(request(env))).toEqual({ outcome: 'applied' });
  }
  const indexed = (env: Env) => git(env.worktree, 'ls-files', '-z').split('\0').filter((name) => name !== '');
  const register = (env: Env, executor: CommandExecutorPort = local()) => workspaceOver(executor).registerForcedFiles(request(env));

  it('registers the ignored files of an applied patch, so a second patch is identical', async () => {
    const env = ignoring();
    writeFileSync(path.join(env.worktree, 'a.txt'), 'two\n');
    force(env, 'forced.log');
    force(env, 'empty.log', '');
    await savedAndApplied(env);
    expect(indexed(env)).not.toContain('forced.log');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toEqual(expect.arrayContaining(['forced.log', 'empty.log']));
    expect(await save(env, 'again')).toBe('preserved');
    expect(readFileSync(patchOf(env, 'again'), 'utf8')).toBe(readFileSync(patchOf(env), 'utf8'));
  });

  it('registers nothing twice and leaves other index entries as they are', async () => {
    const env = ignoring();
    force(env, 'forced.log');
    await savedAndApplied(env);
    writeFileSync(path.join(env.worktree, 'staged.txt'), 'staged\n');
    git(env.worktree, 'add', 'staged.txt');
    writeFileSync(path.join(env.worktree, 'local.log'), 'never added\n');
    const others = () => git(env.worktree, 'ls-files', '-s', '--', 'a.txt', 'staged.txt', '.gitignore');
    const before = others();
    expect(await register(env)).toEqual({ outcome: 'registered' });
    const once = git(env.worktree, 'ls-files', '-s');
    const rec = local();
    expect(await register(env, rec)).toEqual({ outcome: 'registered' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
    expect(git(env.worktree, 'ls-files', '-s')).toBe(once);
    expect(others()).toBe(before);
    expect(indexed(env)).not.toContain('local.log');
  });

  it('registers a forced file whose name starts with a colon', async () => {
    const env = ignoring({ 'n1.log': 'committed\n' });
    const names = [':colon.log', ':!bang.log', 'n[1].log', 'line\nfeed.log'];
    for (const name of names) {
      force(env, name);
    }
    await savedAndApplied(env);
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toEqual(expect.arrayContaining(names));
  });

  it('registers the new name of a renamed file that git ignores', async () => {
    const env = ignoring({ 'before.txt': 'one\ntwo\nthree\nfour\n' });
    git(env.worktree, 'mv', 'before.txt', 'after.log');
    await savedAndApplied(env);
    expect(readFileSync(patchOf(env), 'utf8')).toContain('rename to after.log');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toContain('after.log');
  });

  it('puts back a deleted file that git ignores', async () => {
    const env = ignoring({ 'tracked.log': 'committed\n' });
    git(env.worktree, 'rm', '-q', 'tracked.log');
    force(env, 'forced.log');
    expect(await save(env)).toBe('preserved');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toContain('forced.log');
    expect(indexed(env)).not.toContain('tracked.log');
  });

  it('adds nothing below a path of the patch that has become a folder', async () => {
    const env = ignoring();
    force(env, 'forced.log');
    expect(await save(env)).toBe('preserved');
    git(env.worktree, 'rm', '-qf', 'forced.log');
    mkdirSync(path.join(env.worktree, 'forced.log'));
    writeFileSync(path.join(env.worktree, 'forced.log', 'inside.log'), 'never added\n');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).not.toContain('forced.log/inside.log');
  });

  it('leaves a committed file out of the index that the lane removed from it', async () => {
    const env = ignoring({ 'env.log': 'committed\n' });
    git(env.worktree, 'rm', '-q', '--cached', 'env.log');
    writeFileSync(path.join(env.worktree, 'env.log'), 'changed\n');
    writeFileSync(path.join(env.worktree, 'a.txt'), 'two\n');
    expect(await save(env)).toBe('preserved');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).not.toContain('env.log');
  });

  it('puts back a folder that was replaced by a link', async () => {
    const env = ignoring({ 'd/x.txt': 'd\n', 'e/x.txt': 'e\n' });
    rmSync(path.join(env.worktree, 'd'), { recursive: true });
    symlinkSync('e', path.join(env.worktree, 'd'));
    git(env.worktree, 'add', '-A');
    expect(await save(env)).toBe('preserved');
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(readlinkSync(path.join(env.worktree, 'd'))).toBe('e');
  });

  it('registers a forced link', async () => {
    const env = ignoring();
    symlinkSync('a.txt', path.join(env.worktree, 'link.log'));
    git(env.worktree, 'add', '-f', 'link.log');
    await savedAndApplied(env);
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toContain('link.log');
  });

  it('registers without content, and only the files that git ignores', async () => {
    const env = ignoring();
    force(env, 'forced.log');
    writeFileSync(path.join(env.worktree, 'new.txt'), 'new\n');
    await savedAndApplied(env);
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).not.toContain('new.txt');
    // The id of the empty blob: the entry names no content.
    expect(git(env.worktree, 'ls-files', '-s', 'forced.log')).toContain('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  });

  it('registers the other files when one of the patch is not on disk', async () => {
    const env = ignoring();
    force(env, 'forced.log');
    force(env, 'gone.log');
    await savedAndApplied(env);
    rmSync(path.join(env.worktree, 'gone.log'));
    expect(await register(env)).toEqual({ outcome: 'registered' });
    expect(indexed(env)).toContain('forced.log');
    expect(indexed(env)).not.toContain('gone.log');
  });

  const answered = (exitCode: number, stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr: '' });

  it.each([
    ['git refuses the add', 'add', answered(1), 'refused'],
    ['the paths of the patch cannot be read', '--numstat', answered(1), 'refused'],
    ['a record of the patch is not one', '--numstat', answered(0, 'garbage\0'), 'refused'],
    ['the files on disk cannot be read', 'fleet-present', answered(1), 'unknown'],
    ['the committed paths cannot be read', 'ls-tree', answered(128), 'unknown'],
  ])('does not answer registered when %s', async (_label, word, result, outcome) => {
    const env = ignoring();
    force(env, 'forced.log');
    await savedAndApplied(env);
    const executor = new Recording(new LocalExecutor(), (argv) => (argv.includes(word) ? result : null));
    expect((await register(env, executor)).outcome).toBe(outcome);
    expect(indexed(env)).not.toContain('forced.log');
  });

  it.each([
    ['the committed paths', (argv: readonly string[]) => argv.includes('ls-tree')],
    ['the paths of the patch', (argv: readonly string[]) => argv.includes('--numstat')],
    ['the index', (argv: readonly string[]) => argv.includes('ls-files')],
    ['the files on disk', (argv: readonly string[]) => argv.includes('fleet-present')],
    ['the ignore rules', (argv: readonly string[]) => argv.includes('check-ignore')],
    ['the add', (argv: readonly string[]) => argv.includes('add')],
  ])('answers unknown when a step of registering is not answered: %s', async (_label, chosen) => {
    const env = ignoring();
    force(env, 'forced.log');
    await savedAndApplied(env);
    let hit = 0;
    const executor = new Recording(new LocalExecutor(), (argv) => (chosen(argv) && ++hit > 0 ? failed : null));
    expect((await register(env, executor)).outcome).toBe('unknown');
    expect(hit).toBe(1);
    expect(indexed(env)).not.toContain('forced.log');
  });

  it('answers unknown when the ignore rules cannot be read', async () => {
    const env = ignoring();
    force(env, 'forced.log');
    await savedAndApplied(env);
    const fatal: CommandRunResult = { exitCode: 128, signal: null, stdout: '', stderr: '' };
    const executor = new Recording(new LocalExecutor(), (argv) => (argv.includes('check-ignore') ? fatal : null));
    expect((await register(env, executor)).outcome).toBe('unknown');
  });

  it('refuses a patch path of the wrong shape with no command run', async () => {
    const env = ignoring();
    const rec = local();
    const answer = await workspaceOver(rec).registerForcedFiles({ worktreePath: env.worktree, patchPath: '/tmp/other.park.patch', recordedHost: HOST });
    expect(answer).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(rec.calls).toHaveLength(0);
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

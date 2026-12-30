/**
 * GCPARK1c: WorktreeRecreateAdapter against real git in a temp directory
 * (local executor), plus a recording executor for argv and refusal-before-run
 * assertions.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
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
  const refFile = (env: Env): string => path.join(env.clone, '.git', 'refs', 'heads', BRANCH);
  const damages: ReadonlyArray<readonly [string, (env: Env) => void]> = [
    ['is empty', (env) => writeFileSync(refFile(env), '')],
    ['holds no commit id', (env) => writeFileSync(refFile(env), 'garbage\n')],
    ['cannot be read', (env) => chmodSync(refFile(env), 0o000)],
    ['names a commit the clone does not have', (env) => writeFileSync(refFile(env), '1'.repeat(40) + '\n')],
  ];
  it.each(damages)('answers unknown, not absent, for a branch whose file %s', async (_, damage) => {
    const env = setup();
    damage(env);
    const ws = workspaceOver(local());
    expect(await ws.readRefHead({ clonePath: env.clone, branchName: BRANCH, recordedHost: HOST })).toEqual({ outcome: 'unknown', reason: 'ref-unreadable' });
    const recreated = await ws.createWorktreeFromRef({
      clonePath: env.clone, worktreeRoot: env.root, worktreePath: env.worktree, branchName: BRANCH, expectedHead: env.head, recordedHost: HOST,
    });
    expect(recreated).toEqual({ outcome: 'unknown', reason: 'ref-unreadable' });
    expect(existsSync(env.worktree)).toBe(false);
  });
  it.each([
    ['still calls a branch absent when git is too old to tell', { ...failed, exitCode: 129, error: undefined }, { outcome: 'read', headSha: null }],
    ['answers unknown when the second question gets no answer', failed, { outcome: 'unknown', reason: 'read-failed' }],
  ])('%s', async (_, second, expected) => {
    const env = setup();
    const ws = workspaceOver(new Recording(new LocalExecutor(), (argv) => (argv.includes('show-ref') ? second : null)));
    expect(await ws.readRefHead({ clonePath: env.clone, branchName: 'fleet/run-gone', recordedHost: HOST })).toEqual(expected);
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

describe('createWorktreeOnNewBranch', () => {
  const NEW_BRANCH = 'fleet/run-new-01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const FULL_HOST: AttemptRunnerRecord = { kind: 'opencode', remotePort: null, host: null, hostName: 'h', agent: null, model: null, variant: null };
  const ABSENT = 'f'.repeat(40);
  const request = (env: Env, over: Record<string, unknown> = {}) => ({
    clonePath: env.clone,
    worktreeRoot: env.root,
    worktreePath: env.worktree,
    branchName: NEW_BRANCH,
    startCommit: env.head,
    recordedHost: FULL_HOST,
    ...over,
  });

  it('creates a worktree on a new branch at the named commit', async () => {
    const env = setup();
    writeFileSync(path.join(env.clone, 'a.txt'), 'two\n');
    git(env.clone, 'commit', '-q', '-am', 'second');
    const other = path.join(env.base, 'other');
    git(env.clone, 'worktree', 'add', '-q', other, BRANCH);
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeOnNewBranch(request(env))).toEqual({ outcome: 'created' });
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + NEW_BRANCH);
    expect(git(env.clone, 'rev-parse', 'refs/heads/' + NEW_BRANCH)).toBe(env.head);
    expect(git(env.clone, 'rev-parse', 'refs/heads/' + BRANCH)).toBe(env.head);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(other, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + BRANCH);
    const add = rec.calls.find((argv) => argv.includes('worktree'));
    expect(add).toBeDefined();
    expect(add!.slice(add!.indexOf('worktree'))).toEqual(['worktree', 'add', '-b', NEW_BRANCH, '--', env.worktree, env.head]);
    expect(add).not.toContain('--force');
    expect(add).not.toContain('-f');
  });

  it('refuses a branch that exists and leaves it where it was', async () => {
    const env = setup();
    writeFileSync(path.join(env.clone, 'a.txt'), 'two\n');
    git(env.clone, 'commit', '-q', '-am', 'second');
    const newer = git(env.clone, 'rev-parse', 'main');
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { branchName: BRANCH, startCommit: newer }))).toEqual({
      outcome: 'refused',
      reason: 'branch-exists',
    });
    expect(git(env.clone, 'rev-parse', 'refs/heads/' + BRANCH)).toBe(env.head);
    expect(existsSync(env.worktree)).toBe(false);
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });

  it('refuses a commit the clone does not hold and adds nothing', async () => {
    const env = setup();
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { startCommit: 'f'.repeat(40) }))).toEqual({
      outcome: 'refused',
      reason: 'commit-missing',
    });
    expect(existsSync(env.worktree)).toBe(false);
    expect(git(env.clone, 'branch', '--list', NEW_BRANCH)).toBe('');
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });

  it('refuses a path outside the worktree root, inside the clone or already in use', async () => {
    const env = setup();
    const rec = local();
    const ws = workspaceOver(rec);
    expect(await ws.createWorktreeOnNewBranch(request(env, { worktreePath: path.join(env.base, 'elsewhere') }))).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(
      await ws.createWorktreeOnNewBranch(request(env, { worktreeRoot: env.clone, worktreePath: path.join(env.clone, 'inside') })),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    mkdirSync(env.worktree);
    expect(await ws.createWorktreeOnNewBranch(request(env))).toEqual({ outcome: 'refused', reason: 'path-exists' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);

    const escaping = setup();
    const outside = path.join(escaping.base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, path.join(escaping.root, 'link'));
    const escapeRec = local();
    expect(
      await workspaceOver(escapeRec).createWorktreeOnNewBranch(
        request(escaping, { worktreePath: path.join(escaping.root, 'link', 'wt') }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'outside-worktree-root' });
    expect(escapeRec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });

  it('refuses a protected or malformed branch name with no command run', async () => {
    const env = setup();
    const rec = local();
    const ws = workspaceOver(rec);
    for (const branch of ['main', 'master', 'HEAD', 'trunk', 'release', 'release/x', 'releases/x', 'refs/heads/x']) {
      expect(await ws.createWorktreeOnNewBranch(request(env, { branchName: branch }))).toEqual({
        outcome: 'refused',
        reason: 'protected-branch',
      });
    }
    for (const branch of ['-evil', 'a..b', 'bad name', 'x.lock', '']) {
      expect(await ws.createWorktreeOnNewBranch(request(env, { branchName: branch }))).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(rec.calls).toHaveLength(0);
  });

  it('answers unknown when git does not answer', async () => {
    const cases: readonly ((argv: readonly string[]) => boolean)[] = [
      (argv) => argv.includes('--quiet'),
      (argv) => argv.includes('cat-file'),
      (argv) => argv.includes('add'),
      (argv) => argv.includes('--verify') && argv.includes('HEAD'),
      (argv) => argv.includes('symbolic-ref'),
    ];
    for (const chosen of cases) {
      const env = setup();
      const rec = new Recording(new LocalExecutor(), (argv) => (chosen(argv) ? failed : null));
      const answer = await workspaceOver(rec).createWorktreeOnNewBranch(request(env));
      expect(answer.outcome).toBe('unknown');
    }
  });

  it('refuses missing, null, malformed or wrongly typed request fields with invalid-request', async () => {
    const env = setup();
    const rec = local();
    const ws = workspaceOver(rec);
    const base = request(env);
    const without = (key: keyof typeof base): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...base };
      delete copy[key];
      return copy;
    };
    const bads: unknown[] = [
      null,
      [],
      without('clonePath'),
      without('worktreeRoot'),
      without('worktreePath'),
      without('branchName'),
      without('startCommit'),
      without('recordedHost'),
      { ...base, clonePath: null },
      { ...base, worktreeRoot: null },
      { ...base, worktreePath: null },
      { ...base, branchName: null },
      { ...base, startCommit: null },
      { ...base, recordedHost: null },
      { ...base, clonePath: 7 },
      { ...base, worktreeRoot: 7 },
      { ...base, worktreePath: 7 },
      { ...base, branchName: 7 },
      { ...base, startCommit: 7 },
      { ...base, recordedHost: 'host' },
      { ...base, clonePath: 'relative' },
      { ...base, worktreePath: 'relative' },
      { ...base, startCommit: 'abc' },
      { ...base, startCommit: 'F'.repeat(40) },
    ];
    for (const bad of bads) {
      expect(await ws.createWorktreeOnNewBranch(bad as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(rec.calls).toHaveLength(0);
  });

  it('refuses a malformed recorded host before host resolution, so no host runs a command in its place', async () => {
    const env = setup();
    const rec = local();
    let resolutions = 0;
    const ws = new WorktreeRecreateAdapter({
      executorForRecordedHost: () => {
        resolutions += 1;
        return { ok: true, executor: rec };
      },
    });
    const malformed: unknown[] = [
      { length: 1, 0: 'x' },
      ['x'],
      {},
      { hostName: 7 },
      { ...FULL_HOST, hostName: 7 },
      { ...FULL_HOST, hostName: ['h'] },
      { ...FULL_HOST, hostName: '' },
      { ...FULL_HOST, host: 7 },
      { ...FULL_HOST, length: 1 },
    ];
    for (const recordedHost of malformed) {
      expect(await ws.createWorktreeOnNewBranch(request(env, { recordedHost }))).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(resolutions).toBe(0);
    expect(rec.calls).toHaveLength(0);
    expect(existsSync(env.worktree)).toBe(false);
  });

  /** Moves every object of the clone into one pack and returns the pack's path without its extension. */
  function packed(env: Env): string {
    git(env.clone, 'repack', '-adq');
    const folder = path.join(env.clone, '.git', 'objects', 'pack');
    const index = readdirSync(folder).find((name) => name.endsWith('.idx'));
    return path.join(folder, path.basename(index!, '.idx'));
  }

  it('refuses commit-missing for a clone whose objects are packed and readable', async () => {
    const env = setup();
    packed(env);
    expect(await workspaceOver(local()).createWorktreeOnNewBranch(request(env, { startCommit: ABSENT }))).toEqual({
      outcome: 'refused',
      reason: 'commit-missing',
    });
  });

  it('answers unknown, not commit-missing, when the clone cannot be read in full', async () => {
    const loose = (env: Env): string => path.join(env.clone, '.git', 'objects', env.head.slice(0, 2), env.head.slice(2));
    const damages: Record<string, (env: Env) => void> = {
      'an empty object file': (env) => {
        chmodSync(loose(env), 0o644);
        writeFileSync(loose(env), '');
      },
      'a damaged object file': (env) => {
        chmodSync(loose(env), 0o644);
        writeFileSync(loose(env), 'junk');
      },
      'a pack without its index': (env) => rmSync(packed(env) + '.idx'),
      'an index without its pack': (env) => rmSync(packed(env) + '.pack'),
      'a damaged pack index': (env) => {
        const index = packed(env) + '.idx';
        chmodSync(index, 0o644);
        writeFileSync(index, 'junk');
      },
      'objects borrowed from a folder that is gone': (env) =>
        writeFileSync(path.join(env.clone, '.git', 'objects', 'info', 'alternates'), path.join(env.base, 'gone') + '\n'),
    };
    for (const [name, damage] of Object.entries(damages)) {
      const env = setup();
      damage(env);
      const rec = local();
      const startCommit = name.startsWith('objects borrowed') ? ABSENT : env.head;
      expect(await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { startCommit })), name).toEqual({
        outcome: 'unknown',
        reason: 'commit-unread',
      });
      expect(rec.calls.some((argv) => argv.includes('add')), name).toBe(false);
    }
  });

  it.skipIf(process.getuid?.() === 0)('answers unknown, not commit-missing, for a pack it has no permission to read', async () => {
    for (const extension of ['.idx', '.pack']) {
      const env = setup();
      chmodSync(packed(env) + extension, 0o000);
      expect(await workspaceOver(local()).createWorktreeOnNewBranch(request(env)), extension).toEqual({
        outcome: 'unknown',
        reason: 'commit-unread',
      });
    }
  });

  it('answers unknown when the commit read fails with any exit code or an answer it cannot read', async () => {
    const ran = (exitCode: number, stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr: '' });
    const answers = [
      ran(1),
      ran(127),
      ran(128),
      ran(255),
      ran(255, `${ABSENT} missing\n`),
      ran(0),
      ran(0, 'missing\n'),
      ran(0, `${'e'.repeat(40)} missing\n`),
      ran(0, `${ABSENT} ambiguous\n`),
    ];
    for (const answer of answers) {
      const env = setup();
      const rec = new Recording(new LocalExecutor(), (argv) => (argv.includes('cat-file') ? answer : null));
      const got = await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { startCommit: ABSENT }));
      expect(got.outcome, JSON.stringify(answer)).toBe('unknown');
      expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
    }
  });

  it('refuses an object that is not itself a commit and adds nothing', async () => {
    const env = setup();
    git(env.clone, 'tag', '-a', 'v1', '-m', 'v1');
    for (const name of ['HEAD:a.txt', 'HEAD^{tree}', 'refs/tags/v1']) {
      const startCommit = git(env.clone, 'rev-parse', name);
      expect(await workspaceOver(local()).createWorktreeOnNewBranch(request(env, { startCommit })), name).toEqual({
        outcome: 'refused',
        reason: 'not-a-commit',
      });
    }
    expect(existsSync(env.worktree)).toBe(false);
    expect(git(env.clone, 'branch', '--list', NEW_BRANCH)).toBe('');
  });

  it('answers unknown when git fails after it made the branch, and refuses when it made nothing', async () => {
    const half = setup();
    // The commit is there but its tree is not: git makes the branch and then cannot fill the folder.
    const tree = git(half.clone, 'rev-parse', 'HEAD^{tree}');
    rmSync(path.join(half.clone, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    expect(await workspaceOver(local()).createWorktreeOnNewBranch(request(half))).toEqual({
      outcome: 'unknown',
      reason: 'worktree-add-incomplete',
    });
    expect(git(half.clone, 'rev-parse', 'refs/heads/' + NEW_BRANCH)).toBe(half.head);

    const none = setup();
    const refusing = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('add') ? { exitCode: 128, signal: null, stdout: '', stderr: '' } : null,
    );
    expect(await workspaceOver(refusing).createWorktreeOnNewBranch(request(none))).toEqual({
      outcome: 'refused',
      reason: 'git-refused',
    });
  });

  it('answers unknown when the connection is lost at any command after the physical paths are read', async () => {
    const lost: CommandRunResult = { exitCode: 255, signal: null, stdout: '', stderr: '' };
    const steps: readonly ((argv: readonly string[]) => boolean)[] = [
      (argv) => argv.includes('fleet-free'),
      (argv) => argv.includes('cat-file'),
      (argv) => argv.includes('--quiet'),
      (argv) => argv.includes('add'),
      (argv) => argv.includes('--verify') && argv.includes('HEAD'),
      (argv) => argv.includes('symbolic-ref'),
    ];
    for (const [index, step] of steps.entries()) {
      const rec = new Recording(new LocalExecutor(), (argv) => (step(argv) ? lost : null));
      const answer = await workspaceOver(rec).createWorktreeOnNewBranch(request(setup()));
      expect(answer.outcome, String(index)).toBe('unknown');
    }
  });

  it('refuses array and array-like values in request fields with invalid-request', async () => {
    const env = setup();
    const rec = local();
    const ws = workspaceOver(rec);
    const arrayLike = { length: 1, 0: 'x' };
    for (const key of ['clonePath', 'worktreeRoot', 'worktreePath', 'branchName', 'startCommit'] as const) {
      for (const value of [['x'], arrayLike]) {
        expect(await ws.createWorktreeOnNewBranch(request(env, { [key]: value }))).toEqual({
          outcome: 'refused',
          reason: 'invalid-request',
        });
      }
    }
    for (const recordedHost of [[], arrayLike]) {
      expect(await ws.createWorktreeOnNewBranch(request(env, { recordedHost }))).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    }
    expect(rec.calls).toHaveLength(0);
  });

  it('ignores an unknown request key and creates the worktree from the named fields', async () => {
    const env = setup();
    const rec = local();
    expect(
      await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { unexpectedKey: 'ignored', another: null })),
    ).toEqual({ outcome: 'created' });
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + NEW_BRANCH);
  });

  it('checks reserved branch names like any other name and never uses them as keys', async () => {
    for (const branch of ['__proto__', 'constructor', 'prototype']) {
      const env = setup();
      const rec = local();
      const answer = await workspaceOver(rec).createWorktreeOnNewBranch(request(env, { branchName: branch }));
      if (branch === '__proto__') {
        expect(answer).toEqual({ outcome: 'refused', reason: 'invalid-request' });
        expect(rec.calls).toHaveLength(0);
      } else {
        expect(answer).toEqual({ outcome: 'created' });
        expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + branch);
        expect(git(env.clone, 'rev-parse', 'refs/heads/' + branch)).toBe(env.head);
      }
    }
  });

  it('keeps the existing config read cap and adds no buffer cap to its other git commands', async () => {
    class Capturing implements CommandExecutorPort {
      readonly calls: { readonly argv: readonly string[]; readonly options?: CommandRunOptions }[] = [];
      constructor(private readonly inner: CommandExecutorPort) {}
      async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
        this.calls.push({ argv: [...argv], ...(options === undefined ? {} : { options }) });
        return this.inner.run(argv, options);
      }
    }
    const env = setup();
    const capturing = new Capturing(new LocalExecutor());
    expect(await workspaceOver(capturing).createWorktreeOnNewBranch(request(env))).toEqual({ outcome: 'created' });
    const gitRuns = capturing.calls.filter((call) => call.argv.includes('git'));
    expect(gitRuns.length).toBeGreaterThan(0);
    for (const call of gitRuns) {
      expect(call.options?.timeoutMs).toBeGreaterThan(0);
      if (call.argv.includes('config') && call.argv.includes('--name-only')) {
        expect(call.options?.maxBufferBytes).toBe(1_048_576);
      } else {
        expect(call.options?.maxBufferBytes).toBeUndefined();
      }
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
  it('answers unknown when the add exits 0 but the new worktree head or branch does not match', async () => {
    const NEW_BRANCH = 'fleet/run-new-01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const cases: ReadonlyArray<{ readonly stub: readonly string[]; readonly stdout: string; readonly reason: string }> = [
      { stub: ['--verify', 'HEAD'], stdout: 'e'.repeat(40) + '\n', reason: 'head-mismatch' },
      { stub: ['symbolic-ref'], stdout: 'refs/heads/other\n', reason: 'branch-mismatch' },
    ];
    for (const mismatch of cases) {
      const fromRefEnv = setup();
      const fromRef = new Recording(new LocalExecutor(), (argv) => {
        if (argv.includes('add')) return okRun('');
        if (mismatch.stub.every((part) => argv.includes(part))) return okRun(mismatch.stdout);
        if (argv.includes('--verify') && argv.includes('HEAD')) return okRun(fromRefEnv.head + '\n');
        if (argv.includes('symbolic-ref')) return okRun('refs/heads/' + BRANCH + '\n');
        return null;
      });
      expect(await workspaceOver(fromRef).createWorktreeFromRef(req(fromRefEnv))).toEqual({
        outcome: 'unknown',
        reason: mismatch.reason,
      });
      const newBranchEnv = setup();
      const onNewBranch = new Recording(new LocalExecutor(), (argv) => {
        if (argv.includes('add')) return okRun('');
        if (mismatch.stub.every((part) => argv.includes(part))) return okRun(mismatch.stdout);
        if (argv.includes('--verify') && argv.includes('HEAD')) return okRun(newBranchEnv.head + '\n');
        if (argv.includes('symbolic-ref')) return okRun('refs/heads/' + NEW_BRANCH + '\n');
        return null;
      });
      expect(
        await workspaceOver(onNewBranch).createWorktreeOnNewBranch({
          clonePath: newBranchEnv.clone,
          worktreeRoot: newBranchEnv.root,
          worktreePath: newBranchEnv.worktree,
          branchName: NEW_BRANCH,
          startCommit: newBranchEnv.head,
          recordedHost: { kind: 'opencode', remotePort: null, host: null, hostName: 'h', agent: null, model: null, variant: null },
        }),
      ).toEqual({ outcome: 'unknown', reason: mismatch.reason });
    }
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

/** A worktree of a commit that ignores `*.log`, with the files given committed. */
function committing(files: Record<string, string | Buffer> = {}): Env {
  const env = setup();
  writeFileSync(path.join(env.clone, '.gitignore'), '*.log\n');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(env.clone, name)), { recursive: true });
    writeFileSync(path.join(env.clone, name), content);
  }
  git(env.clone, 'add', '-f', '.');
  git(env.clone, 'commit', '-q', '-m', 'files');
  git(env.clone, 'branch', '-f', BRANCH);
  git(env.clone, 'worktree', 'add', '-q', env.worktree, BRANCH);
  return env;
}
const put = (env: Env, name: string, content: string | Buffer) => {
  mkdirSync(path.dirname(path.join(env.worktree, name)), { recursive: true });
  writeFileSync(path.join(env.worktree, name), content);
};
const drop = (env: Env, name: string) => rmSync(path.join(env.worktree, name), { recursive: true, force: true });
/** Every file, link and folder of the worktree with its mode and content, and the index. */
function everything(env: Env): Record<string, string> {
  const out: Record<string, string> = { index: git(env.worktree, 'ls-files', '-s') };
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const full = path.join(folder, name);
      if (full === path.join(env.worktree, '.git')) continue;
      const stat = lstatSync(full);
      const key = path.relative(env.worktree, full);
      if (stat.isDirectory()) {
        out[key] = 'folder';
        walk(full);
      } else {
        out[key] = stat.isSymbolicLink() ? `link ${readlinkSync(full)}` : `${String(stat.mode & 0o777)} ${readFileSync(full).toString('hex')}`;
      }
    }
  };
  walk(env.worktree);
  return out;
}
const savedRequest = (env: Env) => ({ worktreePath: env.worktree, patchPath: `${env.worktree}.saved.park.patch`, recordedHost: HOST });
const savePatchOf = async (env: Env) =>
  expect((await new WorkspaceAdapter({ executor: new LocalExecutor() }).preserveWorktreeEdits(savedRequest(env))).outcome).toBe('preserved');
const difference = (env: Env, executor: CommandExecutorPort = local()) =>
  workspaceOver(executor).readStagedDifference({ worktreePath: env.worktree, recordedHost: HOST });

describe('readStagedDifference', () => {
  it.each<[string, (env: Env) => void]>([
    ['changed again after it was staged', (env) => { put(env, 'a.txt', 'staged\n'); git(env.worktree, 'add', 'a.txt'); put(env, 'a.txt', 'later\n'); }],
    ['changed back after it was staged', (env) => { put(env, 'a.txt', 'staged\n'); git(env.worktree, 'add', 'a.txt'); put(env, 'a.txt', 'one\n'); }],
    ['new, staged and changed again', (env) => { put(env, 'n.txt', 'staged\n'); git(env.worktree, 'add', 'n.txt'); put(env, 'n.txt', 'later\n'); }],
    ['staged and then deleted', (env) => { put(env, 'a.txt', 'staged\n'); git(env.worktree, 'add', 'a.txt'); drop(env, 'a.txt'); }],
    ['new, staged and then deleted', (env) => { put(env, 'n.txt', 'staged\n'); git(env.worktree, 'add', 'n.txt'); drop(env, 'n.txt'); }],
  ])('reports staged content that differs from the file: %s', async (_label, edit) => {
    const env = committing();
    edit(env);
    expect(await difference(env)).toEqual({ outcome: 'present' });
  });

  it.each<[string, (env: Env) => void]>([
    ['a file', (env) => git(env.worktree, 'rm', '-q', '--cached', 'a.txt')],
    ['an ignored file', (env) => git(env.worktree, 'rm', '-q', '--cached', 'k.log')],
    ['a link', (env) => { git(env.worktree, 'rm', '-q', '--cached', 'a.txt'); drop(env, 'a.txt'); symlinkSync('nowhere', path.join(env.worktree, 'a.txt')); }],
    ['a file added again with intent to add', (env) => { git(env.worktree, 'rm', '-q', '--cached', 'a.txt'); git(env.worktree, 'add', '-N', 'a.txt'); }],
  ])('reports a staged removal of a path where there is still %s', async (_label, edit) => {
    const env = committing({ 'k.log': 'committed\n' });
    edit(env);
    expect(await difference(env)).toEqual({ outcome: 'present' });
  });

  it.each<[string, (env: Env) => void]>([
    ['a clean tree', () => undefined],
    ['a staged deletion of an ignored file', (env) => git(env.worktree, 'rm', '-q', 'k.log')],
    ['a staged rename', (env) => git(env.worktree, 'mv', 'a.txt', 'renamed.txt')],
    ['a staged change that matches the file', (env) => { put(env, 'a.txt', 'staged\n'); git(env.worktree, 'add', 'a.txt'); }],
    ['an edit that is not staged', (env) => put(env, 'a.txt', 'later\n')],
    ['a staged deletion', (env) => git(env.worktree, 'rm', '-q', 'a.txt')],
    ['an entry with intent to add', (env) => { put(env, 'n.txt', 'new\n'); git(env.worktree, 'add', '-N', 'n.txt'); }],
    ['a forced file with intent to add', (env) => { put(env, 'n.log', 'new\n'); git(env.worktree, 'add', '-f', '-N', 'n.log'); }],
  ])('reports nothing for %s', async (_label, edit) => {
    const env = committing({ 'k.log': 'committed\n' });
    edit(env);
    expect(await difference(env)).toEqual({ outcome: 'none' });
  });

  it.each<[string, (env: Env) => void]>([
    ['new files only', (env) => put(env, 'kept.txt/new.txt', 'new\n')],
    ['an ignored file', (env) => put(env, 'kept.txt/in.log', 'in\n')],
    ['an ignored folder', (env) => put(env, 'kept.txt/dir.log/x', 'x\n')],
    ['an ignored file and a new one', (env) => { put(env, 'kept.txt/in.log', 'in\n'); put(env, 'kept.txt/new.txt', 'new\n'); }],
    ['nothing', (env) => mkdirSync(path.join(env.worktree, 'kept.txt'))],
    ['only an empty folder', (env) => mkdirSync(path.join(env.worktree, 'kept.txt', 'empty'), { recursive: true })],
    ['a nested repository', (env) => { execFileSync('git', ['init', '-q', path.join(env.worktree, 'kept.txt')]); }],
  ])('reports a committed file that is now a folder with %s, also one assumed unchanged', async (_label, fill) => {
    for (const assumed of [false, true]) {
      const env = committing({ 'kept.txt': 'kept\n' });
      if (assumed) git(env.worktree, 'update-index', '--assume-unchanged', 'kept.txt');
      drop(env, 'kept.txt');
      fill(env);
      expect(await difference(env)).toEqual({ outcome: 'present' });
    }
  });

  it.each<[string, (env: Env) => void]>([
    ['an ignored file', (env) => put(env, 'dir.log', 'file\n')],
    ['a new file', (env) => put(env, 'dir.log', 'file\n')],
    ['a link to nothing', (env) => symlinkSync('nowhere', path.join(env.worktree, 'dir.log'))],
    ['a link to a folder without the file', (env) => { mkdirSync(path.join(env.base, 'other')); symlinkSync(path.join(env.base, 'other'), path.join(env.worktree, 'dir.log')); }],
  ])('reports a committed file below a path that is now %s', async (_label, replace) => {
    const env = committing({ 'dir.log/deep/kept.txt': 'kept\n' });
    drop(env, 'dir.log');
    replace(env);
    expect(await difference(env)).toEqual({ outcome: 'present' });
  });

  it('reports nothing for a deleted file, a deleted folder, a link in place of a file and a submodule', async () => {
    const env = committing({ 'gone.txt': 'gone\n', 'dir/deep/kept.txt': 'kept\n', 'linked.txt': 'linked\n' });
    const other = path.join(env.base, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(env.worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', other, 'sub');
    git(env.worktree, 'commit', '-q', '-m', 'sub');
    drop(env, 'gone.txt');
    drop(env, 'dir');
    drop(env, 'linked.txt');
    symlinkSync('.', path.join(env.worktree, 'linked.txt'));
    put(env, 'sub/inside.txt', 'inside\n');
    expect(await difference(env)).toEqual({ outcome: 'none' });
  });

  it('gives the removed paths to the probe as data, never inside the script or in an answer', async () => {
    const env = committing({ 'a b;$(touch pwned).txt': 'x\n', 'line\nfeed.txt': 'x\n', '-dash': 'x\n', 'a\tb.txt': 'x\n' });
    const rec = local();
    expect(await difference(env, rec)).toEqual({ outcome: 'none' });
    git(env.worktree, 'rm', '-q', '--cached', '--', 'a b;$(touch pwned).txt');
    expect(await difference(env, rec)).toEqual({ outcome: 'present' });
    expect(rec.calls.filter((argv) => argv[0] === 'sh').every((argv) => !argv.join(' ').includes('pwned'))).toBe(true);
    expect(existsSync(path.join(env.worktree, 'pwned'))).toBe(false);
  });

  it.each(['line\nfeed.txt', 'a\tb.txt', '-dash', ' leading space'])('reads the whole of a removed path: %j', async (name) => {
    const env = committing({ [name]: 'x\n' });
    git(env.worktree, 'rm', '-q', '--cached', '--', name);
    expect(await difference(env)).toEqual({ outcome: 'present' });
  });

  it.each<[string, (env: Env) => void]>([
    ['with a repository of its own', (env) => { execFileSync('git', ['init', '-q', path.join(env.worktree, 'dir.log')]); }],
    ['replaced by a link to a folder with the same names', (env) => { drop(env, 'dir.log'); symlinkSync('twin', path.join(env.worktree, 'dir.log')); }],
  ])('reports a committed folder %s', async (_label, change) => {
    const env = committing({ 'dir.log/kept.txt': 'kept\n', 'twin/kept.txt': 'kept\n' });
    change(env);
    expect(await difference(env)).toEqual({ outcome: 'present' });
  });

  it('leaves the index byte for byte as it was, also when the times of files have changed', async () => {
    const env = committing();
    git(env.worktree, 'config', 'diff.autoRefreshIndex', 'false');
    put(env, 'a.txt', 'staged\n');
    git(env.worktree, 'add', 'a.txt');
    const later = new Date(Date.now() + 100_000);
    for (const name of ['a.txt', '.gitignore']) utimesSync(path.join(env.worktree, name), later, later);
    const index = path.resolve(env.worktree, git(env.worktree, 'rev-parse', '--git-path', 'index'));
    const before = readFileSync(index);
    expect(await difference(env)).toEqual({ outcome: 'none' });
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it('answers unknown for a worktree whose configuration is not trusted', async () => {
    const env = committing();
    git(env.clone, 'config', 'http.proxy', 'x');
    expect((await difference(env)).outcome).toBe('unknown');
  });

  it('answers unknown for a folder that is not the top of a worktree', async () => {
    const env = committing({ 'dir/kept.txt': 'kept\n' });
    const answer = await workspaceOver(local()).readStagedDifference({ worktreePath: path.join(env.worktree, 'dir'), recordedHost: HOST });
    expect(answer.outcome).toBe('unknown');
  });

  it('answers unknown with no command run when the host does not resolve', async () => {
    const env = committing();
    const none = new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: false, reason: 'no host' }) as never });
    expect((await none.readStagedDifference({ worktreePath: env.worktree, recordedHost: HOST })).outcome).toBe('unknown');
  });

  it.each(['--show-toplevel', 'status'])('answers unknown when running a command throws: %s', async (word) => {
    const env = committing();
    const executor = new Recording(new LocalExecutor(), (argv) => {
      if (argv.includes(word)) throw new Error('boom');
      return null;
    });
    expect((await difference(env, executor)).outcome).toBe('unknown');
  });

  const unanswered: [string, (argv: readonly string[]) => boolean][] = [
    ['the status', (argv) => argv.includes('status')],
    ['the files at removed paths', (argv) => argv.includes('fleet-present')],
    ['the committed paths', (argv) => argv.includes('ls-tree')],
    ['the index paths', (argv) => argv.includes('ls-files')],
    ['the probe of the committed paths', (argv) => argv.includes('fleet-covered')],
  ];

  /** A staged deletion, so that every read of the question runs. */
  const withDeletion = (): Env => {
    const env = committing({ 'gone.txt': 'gone\n' });
    git(env.worktree, 'rm', '-q', 'gone.txt');
    return env;
  };

  it.each(unanswered)('answers unknown when a read is not answered or fails: %s', async (_label, chosen) => {
    const env = withDeletion();
    for (const result of [failed, { exitCode: 1, signal: null, stdout: '', stderr: '' }]) {
      const executor = new Recording(new LocalExecutor(), (argv) => (chosen(argv) ? result : null));
      expect((await difference(env, executor)).outcome).toBe('unknown');
    }
  });

  it.each(unanswered)('changes nothing when the question before the reverse patch is not answered: %s', async (_label, chosen) => {
    const env = withDeletion();
    put(env, 'a.txt', 'two\n');
    await savePatchOf(env);
    const before = everything(env);
    const executor = new Recording(new LocalExecutor(), (argv) => (chosen(argv) ? failed : null));
    expect(await workspaceOver(executor).revertSavedPatch(savedRequest(env))).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(everything(env)).toEqual(before);
  });

  it('answers unknown with no command run for a relative path', async () => {
    const rec = local();
    expect((await workspaceOver(rec).readStagedDifference({ worktreePath: 'rel', recordedHost: HOST })).outcome).toBe('unknown');
    expect(rec.calls).toHaveLength(0);
  });
});

describe('revertSavedPatch', () => {
  const lines = (changed: Record<number, string> = {}) =>
    Array.from({ length: 12 }, (_, at) => `${changed[at] ?? `line ${String(at)}`}\n`).join('');
  const committed = { 'long.txt': lines(), 'other.txt': 'other\n', 'mode.sh': 'run\n' };
  const revert = (env: Env) => workspaceOver(local()).revertSavedPatch(savedRequest(env));
  const status = (env: Env) => git(env.worktree, 'status', '--porcelain');
  const read = (env: Env, name: string) => readFileSync(path.join(env.worktree, name), 'utf8');

  it.each<[string, (env: Env) => void]>([
    ['trailing spaces', (env) => put(env, 'other.txt', 'spaces   \n')],
    ['carriage returns', (env) => put(env, 'other.txt', 'a\r\nb\r\n')],
    ['a mode alone', (env) => chmodSync(path.join(env.worktree, 'mode.sh'), 0o755)],
    ['trailing spaces with whitespace fixing set', (env) => { git(env.clone, 'config', 'apply.whitespace', 'fix'); put(env, 'other.txt', 'spaces   \n'); }],
    ['an ignored file added by force', (env) => { put(env, 'forced.log', 'on purpose\n'); git(env.worktree, 'add', '-f', 'forced.log'); }],
    ['a deleted file', (env) => drop(env, 'other.txt')],
    ['a link', (env) => symlinkSync('a.txt', path.join(env.worktree, 'link'))],
    ['a binary file', (env) => put(env, 'image.bin', Buffer.from([0, 1, 255, 0]))],
  ])('takes out only what the patch holds, leaving a clean tree: %s', async (_label, edit) => {
    const env = committing(committed);
    const before = everything(env);
    edit(env);
    await savePatchOf(env);
    expect(await revert(env)).toEqual({ outcome: 'applied' });
    expect(status(env)).toBe('');
    expect(everything(env)).toEqual(before);
  });

  it('takes out only what the patch holds: an edit of the same line stops it, with nothing changed', async () => {
    const env = committing(committed);
    put(env, 'long.txt', lines({ 1: 'saved' }));
    put(env, 'other.txt', 'saved\n');
    await savePatchOf(env);
    put(env, 'long.txt', lines({ 1: 'later' }));
    const before = everything(env);
    expect(await revert(env)).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(everything(env)).toEqual(before);
  });

  it.each<[string, (env: Env) => void, string, string, string]>([
    ['another line of the same file', (env) => put(env, 'long.txt', lines({ 1: 'saved', 10: 'later' })), 'long.txt', lines({ 10: 'later' }), 'M long.txt'],
    ['another file', (env) => put(env, 'other.txt', 'later\n'), 'other.txt', 'later\n', 'M other.txt'],
  ])('takes out only what the patch holds and keeps a later edit of %s', async (_label, later, name, kept, shown) => {
    const env = committing(committed);
    put(env, 'long.txt', lines({ 1: 'saved' }));
    await savePatchOf(env);
    later(env);
    expect(await revert(env)).toEqual({ outcome: 'applied' });
    expect(read(env, name)).toBe(kept);
    expect(status(env)).toBe(shown);
  });

  it('takes out only what the patch holds and keeps a later edit of a file whose saved change is its mode', async () => {
    const env = committing(committed);
    chmodSync(path.join(env.worktree, 'mode.sh'), 0o755);
    await savePatchOf(env);
    put(env, 'mode.sh', 'later\n');
    expect(await revert(env)).toEqual({ outcome: 'applied' });
    expect(read(env, 'mode.sh')).toBe('later\n');
    expect(lstatSync(path.join(env.worktree, 'mode.sh')).mode & 0o111).toBe(0);
    expect(status(env)).toBe('M mode.sh');
  });

  it('refuses when the reverse patch does not check out as taken out, and leaves the index alone', async () => {
    const env = committing(committed);
    put(env, 'other.txt', 'saved\n');
    await savePatchOf(env);
    git(env.worktree, 'add', 'other.txt');
    const rec = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('--check') && !argv.includes('-R') ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : null,
    );
    expect(await workspaceOver(rec).revertSavedPatch(savedRequest(env))).toEqual({ outcome: 'refused', reason: 'patch-not-applied' });
    expect(rec.calls.some((argv) => argv.includes('reset'))).toBe(false);
  });

  it('changes nothing when running the question before it throws', async () => {
    const env = committing(committed);
    put(env, 'other.txt', 'saved\n');
    await savePatchOf(env);
    const before = everything(env);
    const executor = new Recording(new LocalExecutor(), (argv) => {
      if (argv.includes('status')) throw new Error('boom');
      return null;
    });
    expect(await workspaceOver(executor).revertSavedPatch(savedRequest(env))).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(everything(env)).toEqual(before);
  });

  it('changes nothing when staged content differs from its file', async () => {
    const env = committing(committed);
    put(env, 'other.txt', 'saved\n');
    await savePatchOf(env);
    put(env, 'long.txt', 'staged\n');
    git(env.worktree, 'add', 'long.txt');
    put(env, 'long.txt', lines());
    const before = everything(env);
    expect(await revert(env)).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(everything(env)).toEqual(before);
  });

  it.each<[string, (env: Env) => void]>([
    ['an ignored file in the folder', (env) => put(env, 'kept.txt/in.log', 'in\n')],
    ['an empty folder in the folder', (env) => mkdirSync(path.join(env.worktree, 'kept.txt', 'empty'), { recursive: true })],
  ])('changes no file when a folder stands where the patch would put a file back: %s', async (_label, fill) => {
    const env = committing({ 'kept.txt': 'kept\n', 'other.txt': 'other\n' });
    drop(env, 'kept.txt');
    put(env, 'other.txt', 'edited\n');
    await savePatchOf(env);
    fill(env);
    const before = everything(env);
    expect(await revert(env)).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
    expect(everything(env)).toEqual(before);
  });
});

describe('readStagedDifference and filter drivers', () => {
  /** Run with a user configuration that defines the driver `big`, which changes no content. */
  async function withDriver<T>(run: () => Promise<T>, driver = 'big'): Promise<T> {
    const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'filter-home-')));
    roots.push(home);
    writeFileSync(path.join(home, '.gitconfig'), `[filter "${driver}"]\n\tclean = cat\n\tsmudge = cat\n`);
    const before = process.env['HOME'];
    process.env['HOME'] = home;
    try {
      return await run();
    } finally {
      process.env['HOME'] = before;
    }
  }
  const filtered = (): Env => {
    const env = committing({ '.gitattributes': '*.big filter=big\n*.other filter=missing\n', 'x.big': 'x\n', 'x.other': 'x\n' });
    put(env, 'a.txt', 'two\n');
    return env;
  };

  it('reports a changed file that goes through a configured driver, and changes nothing on a reverse patch', async () => {
    await withDriver(async () => {
      const env = filtered();
      put(env, 'x.big', 'later\n');
      expect(await difference(env)).toEqual({ outcome: 'present' });
      await savePatchOf(env);
      const before = everything(env);
      expect(await workspaceOver(local()).revertSavedPatch(savedRequest(env))).toEqual({ outcome: 'refused', reason: 'patch-does-not-apply' });
      expect(everything(env)).toEqual(before);
    });
  });

  it.each(['set', 'unset'])('reports a changed file that goes through a configured driver named %s', async (driver) => {
    await withDriver(async () => {
      const env = committing({ '.gitattributes': `*.big filter=${driver}\n`, 'x.big': 'x\n' });
      put(env, 'x.big', 'later\n');
      expect(await difference(env)).toEqual({ outcome: 'present' });
    }, driver);
  });

  it('reports a new file that goes through a configured driver', async () => {
    await withDriver(async () => {
      const env = filtered();
      put(env, 'new.big', 'new\n');
      expect(await difference(env)).toEqual({ outcome: 'present' });
    });
  });

  it('reports nothing for changed files outside a configured driver', async () => {
    await withDriver(async () => {
      const env = filtered();
      put(env, 'x.other', 'later\n');
      expect(await difference(env)).toEqual({ outcome: 'none' });
    });
  });

  it.each([
    ['the attributes', (argv: readonly string[]) => argv.includes('check-attr')],
    ['the configured drivers', (argv: readonly string[]) => argv.includes('--get-regexp') && argv.some((word) => word.startsWith('^filter'))],
  ])('answers unknown when a read is not answered or fails: %s', async (_label, chosen) => {
    await withDriver(async () => {
      const env = filtered();
      put(env, 'x.big', 'later\n');
      for (const result of [failed, { exitCode: 128, signal: null, stdout: '', stderr: '' }]) {
        const executor = new Recording(new LocalExecutor(), (argv) => (chosen(argv) ? result : null));
        expect((await difference(env, executor)).outcome).toBe('unknown');
      }
    });
  });
});

interface AdoptRequest {
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly expectedHead: string;
  readonly recordedHost: AttemptRunnerRecord;
  readonly adoptExisting: true;
}

describe('adopting a worktree that is already at the path', () => {
  const request = (env: Env, over: Partial<AdoptRequest> = {}): AdoptRequest => ({
    clonePath: env.clone,
    worktreeRoot: env.root,
    worktreePath: env.worktree,
    branchName: BRANCH,
    expectedHead: env.head,
    recordedHost: HOST,
    adoptExisting: true,
    ...over,
  });
  /** The clone's own worktree at the recorded head, on the run branch. */
  const own = (env: Env): Env => {
    git(env.clone, 'worktree', 'add', '-q', env.worktree, BRANCH);
    return env;
  };

  it('accepts its own worktree at the recorded head, and no other folder, branch or commit', async () => {
    const env = own(setup());
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env))).toEqual({ outcome: 'recreated', clean: true });
    // The worktree was taken as it was: nothing was added and its head did not move.
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + BRANCH);

    // A folder that is not a worktree at all.
    const folder = setup();
    mkdirSync(folder.worktree);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(folder))).toEqual({
      outcome: 'refused',
      reason: 'not-this-clones-worktree',
    });

    // Another clone itself, not a linked worktree: git prints its shared folder as a relative path.
    const plain = setup();
    execFileSync('git', ['clone', '-q', '-b', BRANCH, plain.clone, plain.worktree]);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(plain))).toEqual({
      outcome: 'refused',
      reason: 'not-this-clones-worktree',
    });

    // A file where the worktree should be.
    const file = setup();
    writeFileSync(file.worktree, 'x\n');
    expect(await workspaceOver(local()).createWorktreeFromRef(request(file))).toEqual({
      outcome: 'refused',
      reason: 'path-not-physical',
    });

    // The worktree of another clone.
    const foreign = setup();
    const foreignClone = path.join(foreign.base, 'foreign');
    execFileSync('git', ['init', '-q', '-b', 'main', foreignClone]);
    writeFileSync(path.join(foreignClone, 'a.txt'), 'one\n');
    git(foreignClone, 'add', '.');
    git(foreignClone, 'commit', '-q', '-m', 'init');
    git(foreignClone, 'branch', BRANCH);
    git(foreignClone, 'worktree', 'add', '-q', foreign.worktree, BRANCH);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(foreign))).toEqual({
      outcome: 'refused',
      reason: 'not-this-clones-worktree',
    });
    expect(git(foreign.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + BRANCH);

    // The worktree of this clone on another branch.
    const branch = setup();
    git(branch.clone, 'branch', 'fleet/run-other');
    git(branch.clone, 'worktree', 'add', '-q', branch.worktree, 'fleet/run-other');
    expect(await workspaceOver(local()).createWorktreeFromRef(request(branch))).toEqual({
      outcome: 'refused',
      reason: 'branch-mismatch',
    });
    expect(git(branch.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/fleet/run-other');

    // The worktree of this clone at another commit.
    const moved = setup();
    writeFileSync(path.join(moved.clone, 'a.txt'), 'two\n');
    git(moved.clone, 'commit', '-q', '-am', 'second');
    git(moved.clone, 'branch', '-f', BRANCH);
    git(moved.clone, 'worktree', 'add', '-q', moved.worktree, BRANCH);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(moved))).toEqual({
      outcome: 'refused',
      reason: 'head-mismatch',
    });
    expect(git(moved.worktree, 'rev-parse', 'HEAD')).not.toBe(moved.head);
  });

  it('creates the worktree as today when the path is free, and says the tree is clean', async () => {
    const env = setup();
    const rec = local();
    expect(await workspaceOver(rec).createWorktreeFromRef(request(env))).toEqual({ outcome: 'recreated', clean: true });
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
    expect(git(env.worktree, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + BRANCH);
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(true);
  });

  it('adopts a worktree with edits of its own, says the tree is not clean and changes nothing', async () => {
    const env = own(setup());
    put(env, 'a.txt', 'edited\n');
    const before = everything(env);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(env))).toEqual({ outcome: 'recreated', clean: false });
    expect(everything(env)).toEqual(before);
  });

  it('refuses a path that is already there, and answers as before, without the flag', async () => {
    const env = own(setup());
    const rec = local();
    expect(
      await workspaceOver(rec).createWorktreeFromRef({
        clonePath: env.clone,
        worktreeRoot: env.root,
        worktreePath: env.worktree,
        branchName: BRANCH,
        expectedHead: env.head,
        recordedHost: HOST,
      }),
    ).toEqual({ outcome: 'refused', reason: 'path-exists' });
    expect(rec.calls.some((argv) => argv.includes('add'))).toBe(false);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'reads a file named %s as an ordinary path and says the tree is not clean',
    async (name) => {
      const env = own(setup());
      put(env, name, 'x\n');
      expect(await workspaceOver(local()).createWorktreeFromRef(request(env))).toEqual({ outcome: 'recreated', clean: false });
      expect(readFileSync(path.join(env.worktree, name), 'utf8')).toBe('x\n');
    },
  );

  it('refuses a path that is reached through a link, and adopts nothing', async () => {
    const env = own(setup());
    const link = path.join(env.root, 'link');
    symlinkSync(env.worktree, link);
    expect(await workspaceOver(local()).createWorktreeFromRef(request(env, { worktreePath: link }))).toEqual({
      outcome: 'refused',
      reason: 'path-not-physical',
    });
    expect(git(env.worktree, 'rev-parse', 'HEAD')).toBe(env.head);
  });

  it('refuses a malformed request and never adopts, with no command run', async () => {
    const env = own(setup());
    const rec = local();
    const ws = workspaceOver(rec);
    for (const over of [
      { clonePath: 'relative' },
      { worktreeRoot: 'relative' },
      { worktreePath: 'relative' },
      { worktreePath: env.root + '/../x' },
      { expectedHead: 'abc' },
      { expectedHead: 'F'.repeat(40) },
      { branchName: '-evil' },
    ]) {
      expect(await ws.createWorktreeFromRef(request(env, over))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(rec.calls).toHaveLength(0);
  });

  it('never adopts a worktree whose git answers something else', async () => {
    const env = own(setup());
    const answered = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    const wrongTop = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('--show-toplevel') ? answered('/somewhere/else\n') : null,
    );
    expect(await workspaceOver(wrongTop).createWorktreeFromRef(request(env))).toEqual({
      outcome: 'refused',
      reason: 'not-a-worktree-toplevel',
    });

    const emptyTop = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('--show-toplevel') ? answered('') : null,
    );
    expect(await workspaceOver(emptyTop).createWorktreeFromRef(request(env))).toEqual({
      outcome: 'refused',
      reason: 'not-a-worktree-toplevel',
    });

    const relativeCommon = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('--git-common-dir') ? answered(path.relative(env.worktree, path.join(env.clone, '.git')) + '\n') : null,
    );
    expect(await workspaceOver(relativeCommon).createWorktreeFromRef(request(env))).toEqual({
      outcome: 'refused',
      reason: 'not-this-clones-worktree',
    });

    const noExit = new Recording(new LocalExecutor(), (argv) =>
      argv.includes('--git-common-dir') ? { exitCode: null, signal: null, stdout: '', stderr: '' } : null,
    );
    expect(await workspaceOver(noExit).createWorktreeFromRef(request(env))).toEqual({
      outcome: 'unknown',
      reason: 'common-dir-unanswered',
    });
  });
});

describe('ensureSavedPatch', () => {
  const read = (env: Env, name: string) => readFileSync(path.join(env.worktree, name), 'utf8');
  /** A worktree with a saved patch of an edit that is not in the tree any more. */
  const saved = async (env: Env): Promise<Env> => {
    put(env, 'a.txt', 'one\ntwo\n');
    await savePatchOf(env);
    git(env.worktree, 'checkout', '--', 'a.txt');
    return env;
  };

  it('applies a patch once, also when its lines would fit twice', async () => {
    const env = await saved(committing());
    const ws = workspaceOver(local());
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    expect(read(env, 'a.txt')).toBe('one\ntwo\n');
    // The tree holds the patch now: a second call must not write the lines a second time.
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    expect(read(env, 'a.txt')).toBe('one\ntwo\n');
  });

  it('keeps the edits beside the patch and answers applied when the tree holds the patch', async () => {
    const env = await saved(committing());
    const ws = workspaceOver(local());
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    // The tree holds the patch and an edit of its own.
    put(env, 'other.txt', 'mine\n');
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    expect(read(env, 'a.txt')).toBe('one\ntwo\n');
    expect(read(env, 'other.txt')).toBe('mine\n');
  });

  it('changes nothing in a tree that holds neither the commit alone nor the whole patch', async () => {
    const env = committing({ 'other.txt': 'kept\n' });
    put(env, 'a.txt', 'one\ntwo\n');
    await savePatchOf(env);
    git(env.worktree, 'checkout', '--', 'a.txt');
    // The tree holds an edit of its own and not the patch: the patch would fit, and must not be written.
    put(env, 'other.txt', 'edited\n');
    const before = everything(env);
    const rec = local();
    expect(await workspaceOver(rec).ensureSavedPatch(savedRequest(env))).toEqual({
      outcome: 'refused',
      reason: 'patch-does-not-apply',
    });
    expect(everything(env)).toEqual(before);
    expect(read(env, 'a.txt')).toBe('one\n');
    // The forward patch is never tried on a tree that is not clean: the proof takes the patch out
    // of a temporary index, never into the worktree.
    expect(rec.calls.some((argv) => argv.includes('apply') && argv[argv.indexOf('apply') + 1] === '--')).toBe(false);
  });

  it('applies a patch once, also when it renames, adds, deletes and changes the mode of files', async () => {
    const long = Array.from({ length: 20 }, (_, at) => `line ${String(at)}\n`).join('');
    const env = committing({ 'old.txt': long, 'gone.txt': 'gone\n', 'mode.sh': 'x\n' });
    drop(env, 'old.txt');
    put(env, 'new.txt', long);
    drop(env, 'gone.txt');
    put(env, 'added.bin', Buffer.from([0, 1, 2, 255]));
    // The mode git itself writes for an executable file.
    chmodSync(path.join(env.worktree, 'mode.sh'), 0o777 & ~process.umask());
    await savePatchOf(env);
    expect(readFileSync(savedRequest(env).patchPath, 'utf8')).toContain('rename from old.txt');
    const wanted = everything(env);
    git(env.worktree, 'reset', '-q', '--hard');
    git(env.worktree, 'clean', '-fdq');
    const ws = workspaceOver(local());
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    expect(everything(env)).toEqual(wanted);
    expect(await ws.ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    expect(everything(env)).toEqual(wanted);
    // The folder of the proof is gone again.
    expect(readdirSync(env.root).sort()).toEqual(['attempt-1', 'attempt-1.saved.park.patch']);
  });

  it('answers unknown and removes nothing when a command names a file of somebody else', async () => {
    const env = await saved(committing());
    expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    const valuable = path.join(env.base, 'valuable.txt');
    writeFileSync(valuable, 'keep me\n');
    const forged = new Recording(new LocalExecutor(), (argv) =>
      argv[0] === 'mktemp' || argv[0] === 'mkdir' ? { exitCode: 0, signal: null, stdout: valuable + '\n', stderr: '' } : null,
    );
    const answer = await workspaceOver(forged).ensureSavedPatch(savedRequest(env));
    expect(existsSync(valuable)).toBe(true);
    expect(answer).toEqual({ outcome: 'unknown', reason: 'patch-state-unread' });
    expect(read(env, 'a.txt')).toBe('one\ntwo\n');
  });

  it('answers unknown and keeps the folder when the name for the proof is taken', async () => {
    const env = await saved(committing());
    expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    const taken: string[] = [];
    const rec = new Recording(new LocalExecutor(), (argv) => {
      if (argv[0] === 'mkdir') {
        const folder = argv.at(-1)!;
        mkdirSync(folder);
        writeFileSync(path.join(folder, 'theirs'), 'x');
        taken.push(folder);
      }
      return null;
    });
    expect(await workspaceOver(rec).ensureSavedPatch(savedRequest(env))).toEqual({
      outcome: 'unknown',
      reason: 'patch-state-unread',
    });
    expect(taken).toHaveLength(1);
    expect(readFileSync(path.join(taken[0]!, 'theirs'), 'utf8')).toBe('x');
  });

  it.each(['--numstat', 'read-tree', 'update-index', '--cached', 'diff'])(
    'answers unknown when the %s step of the proof gives no answer, and leaves no folder behind',
    async (step) => {
      const env = await saved(committing());
      expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
      const before = everything(env);
      const rec = new Recording(new LocalExecutor(), (argv) => (argv.includes(step) ? failed : null));
      expect(await workspaceOver(rec).ensureSavedPatch(savedRequest(env))).toEqual({
        outcome: 'unknown',
        reason: 'patch-state-unread',
      });
      expect(everything(env)).toEqual(before);
      expect(readdirSync(env.root).sort()).toEqual(['attempt-1', 'attempt-1.saved.park.patch']);
    },
  );

  it('finds a patch of an ignored file, which the status does not list', async () => {
    const env = committing();
    put(env, 'kept.log', 'x\n');
    git(env.worktree, 'add', '-f', 'kept.log');
    writeFileSync(savedRequest(env).patchPath, git(env.worktree, 'diff', '--cached', '--binary', 'HEAD') + '\n');
    git(env.worktree, 'reset', '-q');
    expect(git(env.worktree, 'status', '--porcelain')).toBe('');
    expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({ outcome: 'applied' });
    put(env, 'kept.log', 'other\n');
    expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({
      outcome: 'refused',
      reason: 'patch-does-not-apply',
    });
    expect(read(env, 'kept.log')).toBe('other\n');
  });

  it('does not take an unrelated edit for the patch', async () => {
    const env = committing({ 'keep.txt': 'keep\nold1\nold2\nkeep\n' });
    // The patch takes the two old lines out of the file.
    put(env, 'keep.txt', 'keep\nkeep\n');
    await savePatchOf(env);
    // The tree holds the same two lines next to each other and an edit of its own below them: a
    // reverse check is satisfied by that, but the tree does not hold the patch.
    put(env, 'keep.txt', 'keep\nkeep\nmine\n');
    expect(git(env.worktree, 'apply', '--check', '-R', savedRequest(env).patchPath)).toBe('');
    const before = everything(env);
    expect(await workspaceOver(local()).ensureSavedPatch(savedRequest(env))).toEqual({
      outcome: 'refused',
      reason: 'patch-does-not-apply',
    });
    expect(everything(env)).toEqual(before);
  });

  it('answers unknown when the status output is not a list of records', async () => {
    const env = await saved(committing());
    const answering = (stdout: string) =>
      new Recording(new LocalExecutor(), (argv) =>
        argv.includes('status') ? { exitCode: 0, signal: null, stdout, stderr: '' } : null,
      );
    for (const stdout of ['\0', '\n', ' M a.txt', ' M a.txt\0\0', 'xx a.txt\0', ' M \0', ' Ma.txt\0']) {
      expect(await workspaceOver(answering(stdout)).ensureSavedPatch(savedRequest(env)), JSON.stringify(stdout)).toEqual({
        outcome: 'unknown',
        reason: 'status-unanswered',
      });
    }
    const malformed = answering('\0');
    expect(read(env, 'a.txt')).toBe('one\n');

    // The status of a worktree that is adopted is read the same way.
    const own = setup();
    git(own.clone, 'worktree', 'add', '-q', own.worktree, BRANCH);
    expect(
      await workspaceOver(malformed).createWorktreeFromRef({
        clonePath: own.clone,
        worktreeRoot: own.root,
        worktreePath: own.worktree,
        branchName: BRANCH,
        expectedHead: own.head,
        recordedHost: HOST,
        adoptExisting: true,
      }),
    ).toEqual({ outcome: 'unknown', reason: 'status-unanswered' });
  });

  it('refuses a patch path of the wrong shape with no command run', async () => {
    const env = await saved(committing());
    const rec = local();
    const ws = workspaceOver(rec);
    expect(
      await ws.ensureSavedPatch({ worktreePath: env.worktree, patchPath: '/tmp/other.park.patch', recordedHost: HOST }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(
      await ws.ensureSavedPatch({ worktreePath: 'relative', patchPath: 'relative.park.patch', recordedHost: HOST }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(rec.calls).toHaveLength(0);
  });
});

describe('the two repeatable steps', () => {
  it('answers unknown when the status or the check gives no answer', async () => {
    // The status of a worktree that is adopted, read as an overrun of the executor's limit.
    const env = setup();
    git(env.clone, 'worktree', 'add', '-q', env.worktree, BRANCH);
    const overrun: CommandRunResult = {
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: 'output exceeded maxBufferBytes',
      errorCode: 'max-buffer',
    };
    const overran = new Recording(new LocalExecutor(), (argv) => (argv.includes('status') ? overrun : null));
    expect(
      await workspaceOver(overran).createWorktreeFromRef({
        clonePath: env.clone,
        worktreeRoot: env.root,
        worktreePath: env.worktree,
        branchName: BRANCH,
        expectedHead: env.head,
        recordedHost: HOST,
        adoptExisting: true,
      }),
    ).toEqual({ outcome: 'unknown', reason: 'status-unanswered' });

    // The status of a worktree that is adopted, without an exit code at all.
    const noStatus = new Recording(new LocalExecutor(), (argv) => (argv.includes('status') ? failed : null));
    expect(
      await workspaceOver(noStatus).createWorktreeFromRef({
        clonePath: env.clone,
        worktreeRoot: env.root,
        worktreePath: env.worktree,
        branchName: BRANCH,
        expectedHead: env.head,
        recordedHost: HOST,
        adoptExisting: true,
      }),
    ).toEqual({ outcome: 'unknown', reason: 'status-unanswered' });

    // The status of a worktree whose patch is ensured.
    const patched = committing();
    put(patched, 'a.txt', 'one\ntwo\n');
    await savePatchOf(patched);
    git(patched.worktree, 'checkout', '--', 'a.txt');
    const noStatusOfPatch = new Recording(new LocalExecutor(), (argv) => (argv.includes('status') ? failed : null));
    expect(await workspaceOver(noStatusOfPatch).ensureSavedPatch(savedRequest(patched))).toEqual({
      outcome: 'unknown',
      reason: 'status-unanswered',
    });
    expect(readFileSync(path.join(patched.worktree, 'a.txt'), 'utf8')).toBe('one\n');

    // The check of the patch.
    const noCheck = new Recording(new LocalExecutor(), (argv) => (argv.includes('--check') ? failed : null));
    expect(await workspaceOver(noCheck).ensureSavedPatch(savedRequest(patched))).toEqual({
      outcome: 'unknown',
      reason: 'apply-check-unanswered',
    });
    expect(readFileSync(path.join(patched.worktree, 'a.txt'), 'utf8')).toBe('one\n');
  });
});

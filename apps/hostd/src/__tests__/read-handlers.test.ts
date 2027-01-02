import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { JsonObject } from '@fleet/hostd-protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, type ConfigLoadResult } from '../config.js';
import { createGateListHandler, createGatePollHandler } from '../handlers/gate-read.js';
import type { ProcessReader } from '../handlers/process-presence.js';
import { createWorktreeInspectHandler } from '../handlers/worktree-inspect.js';
import { probeWorktreePath, resolveConfinedWorktree } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';

const created: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `hostd-read-${prefix}`));
  created.push(dir);
  return dir;
}

function initRepo(dir: string, fileName: string): string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', ...args]).toString();
  git('init', '--initial-branch=main', '-q');
  writeFileSync(path.join(dir, fileName), 'content\n');
  git('add', fileName);
  git('commit', '-q', '-m', 'init');
  return git('rev-parse', 'HEAD').trim();
}

function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-uall']).toString();
}

function configFor(roots: readonly string[], gateStateDir: string): ConfigLoadResult {
  return { ok: true, config: { worktreeRoots: [...roots], auditLogPath: '/state/audit.jsonl', gateStateDir } };
}

function fail(outcome: VerbHandlerOutcome): asserts outcome is { ok: true; result: JsonObject } {
  if (!outcome.ok) throw new Error(`expected ok, got ${outcome.code}`);
}

const FUTURE = Math.floor(Date.now() / 1000) + 3600;

function pollArgs(jobRef: string): JsonObject {
  return { jobRef };
}

const HEX = 'abcdef0123456789abcdef0123456789abcdef01'.slice(0, 24);

afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worktree.inspect handler', () => {
  it('returns head, raw porcelain status bytes and exists[] of a real temporary repository', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    const head = initRepo(repo, 'tracked.txt');
    writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({ worktree: repo, existsPaths: ['tracked.txt', 'untracked.txt', 'missing.txt'] });
    fail(outcome);
    expect(outcome.result['head']).toBe(head);
    const status = outcome.result['status'] as { bytes: number; b64: string };
    const raw = Buffer.from(porcelain(repo), 'utf8');
    expect(status.bytes).toBe(raw.byteLength);
    expect(status.b64).toBe(raw.toString('base64'));
    expect(outcome.result['exists']).toEqual([true, true, false]);
  });

  it('worktree.inspect reads the asked worktree whatever the environment names', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    const head = initRepo(repo, 'tracked.txt');
    const other = path.join(tempDir('wt-other-'), 'repo');
    expect(initRepo(other, 'elsewhere.txt')).not.toBe(head);
    const tools = tempDir('tools-');
    writeFileSync(path.join(tools, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const saved = { GIT_DIR: process.env['GIT_DIR'], PATH: process.env['PATH'] };
    let outcome: VerbHandlerOutcome;
    try {
      process.env['GIT_DIR'] = path.join(other, '.git');
      process.env['PATH'] = tools;
      outcome = await handler.handle({ worktree: repo, existsPaths: [] });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    fail(outcome);
    expect(outcome.result['head']).toBe(head);
    expect((outcome.result['status'] as { bytes: number }).bytes).toBe(0);
  });

  it('refuses a worktree outside every configured root with path-refused', async () => {
    const root = tempDir('wt-root-');
    const elsewhere = tempDir('wt-other-');
    const repo = path.join(elsewhere, 'repo');
    initRepo(repo, 'tracked.txt');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({ worktree: repo, existsPaths: [] });
    expect(outcome).toEqual({ ok: false, code: 'path-refused' });
  });

  it('refuses a worktree that is a symlink out of its root', async () => {
    const root = tempDir('wt-root-');
    const elsewhere = tempDir('wt-other-');
    const repo = path.join(elsewhere, 'repo');
    initRepo(repo, 'tracked.txt');
    symlinkSync(repo, path.join(root, 'linked'));
    expect(resolveConfinedWorktree(path.join(root, 'linked'), [root])).toEqual({ ok: false, code: 'path-refused' });
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({ worktree: path.join(root, 'linked'), existsPaths: [] });
    expect(outcome).toEqual({ ok: false, code: 'path-refused' });
  });

  it('an existsPaths entry that resolves outside the worktree through a symlink reads false and is never followed', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    initRepo(repo, 'tracked.txt');
    const outside = tempDir('wt-outside-');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(outside, path.join(repo, 'leak'));
    symlinkSync(path.join(outside, 'dangling-target'), path.join(repo, 'dangle'));
    symlinkSync('inner', path.join(repo, 'inside-link'));
    mkdirSync(path.join(repo, 'inner'));
    writeFileSync(path.join(repo, 'inner', 'file.txt'), 'x\n');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({
      worktree: repo,
      existsPaths: ['leak', 'leak/secret.txt', 'dangle', 'inside-link/file.txt', '../outside'],
    });
    expect(outcome).toEqual({ ok: false, code: 'invalid-args' });
    const contained = await handler.handle({ worktree: repo, existsPaths: ['leak', 'leak/secret.txt', 'dangle', 'inside-link/file.txt'] });
    fail(contained);
    expect(contained.result['exists']).toEqual([false, false, false, true]);
  });

  it('a failed git execution in a non-repository directory is refused internal', async () => {
    const root = tempDir('wt-root-');
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({ worktree: plain, existsPaths: [] });
    expect(outcome).toEqual({ ok: false, code: 'internal' });
  });

  it('malformed args are refused invalid-args', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    initRepo(repo, 'tracked.txt');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    expect(await handler.handle(null)).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle('nope')).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({ worktree: repo, existsPaths: 'tracked.txt' })).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({ worktree: repo, existsPaths: ['ok', 7] })).toEqual({ ok: false, code: 'invalid-args' });
    const sparse: string[] = new Array(2);
    sparse[1] = 'x';
    expect(await handler.handle({ worktree: repo, existsPaths: sparse })).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({ existsPaths: [] })).toEqual({ ok: false, code: 'invalid-args' });
  });

  it('refuses throwing getters, proxies, prototype keys and accessor elements as invalid-args without running them', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    initRepo(repo, 'tracked.txt');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const throwing: Record<string, unknown> = { existsPaths: [] };
    Object.defineProperty(throwing, 'worktree', {
      enumerable: true,
      get: () => {
        throw new Error('getter ran');
      },
    });
    expect(await handler.handle(throwing)).toEqual({ ok: false, code: 'invalid-args' });
    const trap = (): never => {
      throw new Error('trap ran');
    };
    const proxied = new Proxy({ worktree: repo, existsPaths: [] }, { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap });
    expect(await handler.handle(proxied)).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle(JSON.parse('{"worktree":"/x","existsPaths":[],"__proto__":{"a":1}}'))).toEqual({ ok: false, code: 'invalid-args' });
    const accessorElements: string[] = [];
    Object.defineProperty(accessorElements, 0, {
      enumerable: true,
      get: () => {
        throw new Error('element getter ran');
      },
    });
    expect(await handler.handle({ worktree: repo, existsPaths: accessorElements })).toEqual({ ok: false, code: 'invalid-args' });
  });

  it('returns the raw porcelain bytes when a filename is not UTF-8', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    initRepo(repo, 'tracked.txt');
    execFileSync('git', ['-C', repo, 'config', 'core.quotePath', 'false']);
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74])]), 'x\n');
    const handler = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')) });
    const outcome = await handler.handle({ worktree: repo, existsPaths: [] });
    fail(outcome);
    const raw = execFileSync('git', ['-C', repo, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-uall']);
    expect(raw.includes(0xe9)).toBe(true);
    const status = outcome.result['status'] as { bytes: number; b64: string };
    expect(Buffer.from(status.b64, 'base64').equals(raw)).toBe(true);
    expect(status.bytes).toBe(raw.byteLength);
  });

  it('refuses a status larger than the bound', async () => {
    const root = tempDir('wt-root-');
    const repo = path.join(root, 'repo');
    initRepo(repo, 'tracked.txt');
    const longName = `${'untracked-'.repeat(12)}.txt`;
    writeFileSync(path.join(repo, longName), 'x\n');
    const tight = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')), statusMaxBufferBytes: 32 });
    expect(await tight.handle({ worktree: repo, existsPaths: [] })).toEqual({ ok: false, code: 'internal' });
    const generous = createWorktreeInspectHandler({ config: configFor([root], path.join(root, 'gate-jobs')), statusMaxBufferBytes: 1024 * 1024 });
    const allowed = await generous.handle({ worktree: repo, existsPaths: [] });
    fail(allowed);
    const status = allowed.result['status'] as { bytes: number };
    expect(status.bytes).toBeGreaterThan(32);
  });
});

describe('path confinement', () => {
  it('refuses the filesystem root however it is spelled, even when it is a configured root', () => {
    expect(resolveConfinedWorktree('/', ['/'])).toEqual({ ok: false, code: 'path-refused' });
    expect(resolveConfinedWorktree('////', ['/'])).toEqual({ ok: false, code: 'path-refused' });
    expect(resolveConfinedWorktree('/tmp/..', ['/'])).toEqual({ ok: false, code: 'path-refused' });
  });

  it('reads absent for a probe path whose symlink target is absolute and outside the root', () => {
    const root = tempDir('probe-root-');
    const outside = tempDir('probe-outside-');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    expect(probeWorktreePath(root, 'link.txt')).toEqual({ ok: true, exists: false });
    expect(probeWorktreePath(root, path.join(root, 'link.txt'))).toEqual({ ok: true, exists: false });
    expect(probeWorktreePath(root, 'link.txt/../../x')).toEqual({ ok: false, code: 'path-refused' });
  });
});

describe('gate.poll handler', () => {
  let stateRoot = '';
  let handler: ReturnType<typeof createGatePollHandler>;
  const jobRef = `${HEX}-c1`;
  let jobDir = '';

  beforeAll(() => {
    stateRoot = tempDir('gate-state-');
    handler = createGatePollHandler({ config: configFor([], stateRoot) });
    jobDir = path.join(stateRoot, jobRef);
  });

  it('reads LOST when the job directory does not exist', async () => {
    const outcome = await handler.handle(pollArgs(`${HEX}-c9`));
    expect(outcome).toEqual({
      ok: true,
      result: { state: 'LOST', start: null, deadline: null, code: null, ended: null, mac: null },
    });
  });

  it('reads RUNNING with a missing pid file', async () => {
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, 'meta'), `1000 ${FUTURE} run-1\n`);
    const outcome = await handler.handle(pollArgs(jobRef));
    fail(outcome);
    expect(outcome.result).toEqual({ state: 'RUNNING', start: 1000, deadline: FUTURE, code: null, ended: null, mac: null });
  });

  it('reads RUNNING for a spawned child whose argv contains the job dir', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', jobDir], { stdio: 'ignore' });
    try {
      writeFileSync(path.join(jobDir, 'pid'), `${child.pid}\n`);
      const outcome = await handler.handle(pollArgs(jobRef));
      fail(outcome);
      expect(outcome.result['state']).toBe('RUNNING');
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('reads DIED for a pid that is gone, re-checking exit first', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
    await new Promise<void>((resolve) => child.on('exit', () => resolve()));
    writeFileSync(path.join(jobDir, 'pid'), `${child.pid}\n`);
    const outcome = await handler.handle(pollArgs(jobRef));
    fail(outcome);
    expect(outcome.result).toEqual({ state: 'DIED', start: 1000, deadline: FUTURE, code: null, ended: null, mac: null });
  });

  it('reads FINISHED with the stored mac unchanged and never reads a key', async () => {
    writeFileSync(path.join(jobDir, 'exit'), '3 1234 cafecafe\n');
    const outcome = await handler.handle(pollArgs(jobRef));
    fail(outcome);
    expect(outcome.result).toEqual({ state: 'FINISHED', start: 1000, deadline: FUTURE, code: 3, ended: 1234, mac: 'cafecafe' });
  });

  it('reads TIMEOUT past the deadline and writes timed-out', async () => {
    mkdirSync(path.join(stateRoot, `${HEX}-c2`), { recursive: true });
    writeFileSync(path.join(stateRoot, `${HEX}-c2`, 'meta'), '100 200\n');
    const outcome = await handler.handle(pollArgs(`${HEX}-c2`));
    expect(outcome).toMatchObject({ ok: true, result: { state: 'TIMEOUT' } });
    expect(existsSync(path.join(stateRoot, `${HEX}-c2`, 'timed-out'))).toBe(true);
    rmSync(path.join(stateRoot, `${HEX}-c2`), { recursive: true });
  });

  it('reads TIMEOUT from the timed-out marker before the deadline', async () => {
    mkdirSync(path.join(stateRoot, `${HEX}-c3`), { recursive: true });
    writeFileSync(path.join(stateRoot, `${HEX}-c3`, 'meta'), `100 ${FUTURE}\n`);
    writeFileSync(path.join(stateRoot, `${HEX}-c3`, 'timed-out'), '');
    const outcome = await handler.handle(pollArgs(`${HEX}-c3`));
    fail(outcome);
    expect(outcome.result['state']).toBe('TIMEOUT');
    rmSync(path.join(stateRoot, `${HEX}-c3`), { recursive: true });
  });

  it('refuses a job directory that is a symlink with path-refused', async () => {
    const real = tempDir('gate-real-');
    symlinkSync(real, path.join(stateRoot, `${HEX}-c4`));
    const outcome = await handler.handle(pollArgs(`${HEX}-c4`));
    expect(outcome).toEqual({ ok: false, code: 'path-refused' });
  });

  it('refuses invalid job refs with invalid-args', async () => {
    for (const bad of ['short', '../escape', `${HEX}-c1/..`, `${HEX}-cx`, 'a'.repeat(24), 7, null]) {
      expect(await handler.handle({ jobRef: bad })).toEqual({ ok: false, code: 'invalid-args' });
    }
  });

  it('refuses malformed meta, pid or exit files with internal', async () => {
    mkdirSync(path.join(stateRoot, `${HEX}-c5`), { recursive: true });
    writeFileSync(path.join(stateRoot, `${HEX}-c5`, 'meta'), 'not numbers\n');
    expect(await handler.handle(pollArgs(`${HEX}-c5`))).toEqual({ ok: false, code: 'internal' });
    writeFileSync(path.join(stateRoot, `${HEX}-c5`, 'meta'), `100 ${FUTURE}\n`);
    writeFileSync(path.join(stateRoot, `${HEX}-c5`, 'pid'), 'not-a-pid\n');
    expect(await handler.handle(pollArgs(`${HEX}-c5`))).toEqual({ ok: false, code: 'internal' });
    writeFileSync(path.join(stateRoot, `${HEX}-c5`, 'pid'), '1234\n');
    writeFileSync(path.join(stateRoot, `${HEX}-c5`, 'exit'), 'broken\n');
    expect(await handler.handle(pollArgs(`${HEX}-c5`))).toEqual({ ok: false, code: 'internal' });
    rmSync(path.join(stateRoot, `${HEX}-c5`), { recursive: true });
  });

  it('refuses a present but empty pid file with internal and never reads it as RUNNING', async () => {
    mkdirSync(path.join(stateRoot, `${HEX}-c6`), { recursive: true });
    writeFileSync(path.join(stateRoot, `${HEX}-c6`, 'meta'), `100 ${FUTURE}\n`);
    writeFileSync(path.join(stateRoot, `${HEX}-c6`, 'pid'), '');
    expect(await handler.handle(pollArgs(`${HEX}-c6`))).toEqual({ ok: false, code: 'internal' });
    rmSync(path.join(stateRoot, `${HEX}-c6`), { recursive: true });
  });

  it('refuses hostile args (throwing getters, proxies, prototype keys) with invalid-args', async () => {
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'jobRef', {
      enumerable: true,
      get: () => {
        throw new Error('getter ran');
      },
    });
    expect(await handler.handle(throwing)).toEqual({ ok: false, code: 'invalid-args' });
    const trap = (): never => {
      throw new Error('trap ran');
    };
    expect(await handler.handle(new Proxy({ jobRef: jobRef }, { get: trap, getOwnPropertyDescriptor: trap }))).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle(JSON.parse(`{"jobRef":"${jobRef}","constructor":1}`))).toEqual({ ok: false, code: 'invalid-args' });
  });

  it('reads internal, never LOST, when the state root cannot hold job directories', async () => {
    const notADir = path.join(tempDir('gate-file-root-'), 'file-not-dir');
    writeFileSync(notADir, 'x\n');
    const broken = createGatePollHandler({ config: configFor([], notADir) });
    expect(await broken.handle(pollArgs(jobRef))).toEqual({ ok: false, code: 'internal' });
  });
});

describe('gate.list handler', () => {
  let stateRoot = '';
  let handler: ReturnType<typeof createGateListHandler>;

  beforeAll(() => {
    stateRoot = tempDir('gate-list-');
    handler = createGateListHandler({ config: configFor([], stateRoot) });
  });

  function job(name: string, files: Record<string, string>): void {
    mkdirSync(path.join(stateRoot, name), { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(path.join(stateRoot, name, file), content);
  }

  it('returns entries with lowercase state filtered by key-hash prefix', async () => {
    // A process that has ended: any fixed number can belong to a living process of the machine.
    const ended: ProcessReader = {
      probe: () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); },
      commandLine: () => null,
      stat: () => '',
    };
    const listing = createGateListHandler({ config: configFor([], stateRoot), processReader: ended });
    const p1 = 'a1b2c3d4e5f6a7b8c9d0e1f2';
    const p2 = 'f2e1d0c9b8a7f6e5d4c3b2a1';
    job(`${p1}-c1`, { meta: `10 ${FUTURE} run-1\n`, pid: '1234\n' });
    job(`${p1}-c2`, { meta: '11 21\n', 'timed-out': '' });
    job(`${p2}-install`, { meta: '12 22 -\n', exit: '0 99 macmac\n' });
    job('not-a-job', { meta: '13 23\n' });
    const outcome = await listing.handle({ prefixes: [p1] });
    fail(outcome);
    expect(outcome.result['entries']).toEqual([
      { jobRef: `${p1}-c1`, state: 'died', start: 10, deadline: FUTURE, runId: 'run-1' },
      { jobRef: `${p1}-c2`, state: 'timed-out', start: 11, deadline: 21, runId: null },
    ]);
    const all = await listing.handle({ prefixes: [] });
    fail(all);
    const refs = (all.result['entries'] as Array<{ jobRef: string }>).map((entry) => entry.jobRef);
    expect(refs).toContain(`${p1}-c1`);
    expect(refs).toContain(`${p2}-install`);
    expect(refs).not.toContain('not-a-job');
    const finished = (all.result['entries'] as Array<{ jobRef: string; state: string; runId: string | null }>).find(
      (entry) => entry.jobRef === `${p2}-install`,
    );
    expect(finished).toEqual({ jobRef: `${p2}-install`, state: 'finished', start: 12, deadline: 22, runId: null });
  });

  it('at or past the deadline gate.list reports timed-out without writing a marker or signalling', async () => {
    const root = tempDir('gate-list-deadline-');
    const p = '0f1e2d3c4b5a69788796a5b4';
    const jobDir = path.join(root, `${p}-c1`);
    mkdirSync(jobDir, { recursive: true });
    const deadline = Math.floor(Date.now() / 1000) + 2;
    writeFileSync(path.join(jobDir, 'meta'), `${deadline - 100} ${deadline} run-1\n`);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', jobDir], { stdio: 'ignore' });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const clock = vi.spyOn(Date, 'now');
    let killCalls: typeof kill.mock.calls = [];
    try {
      writeFileSync(path.join(jobDir, 'pid'), `${child.pid}\n`);
      const list = createGateListHandler({ config: configFor([], root) });
      const entries = (outcome: { ok: true; result: JsonObject }): unknown =>
        outcome.result['entries'];
      clock.mockReturnValue(deadline * 1000 - 1);
      const before = await list.handle({ prefixes: [] });
      fail(before);
      expect(entries(before)).toEqual([
        { jobRef: `${p}-c1`, state: 'running', start: deadline - 100, deadline, runId: 'run-1' },
      ]);
      clock.mockReturnValue(deadline * 1000);
      const at = await list.handle({ prefixes: [] });
      fail(at);
      expect(entries(at)).toEqual([
        { jobRef: `${p}-c1`, state: 'timed-out', start: deadline - 100, deadline, runId: 'run-1' },
      ]);
      clock.mockReturnValue(deadline * 1000 + 60_000);
      const past = await list.handle({ prefixes: [] });
      fail(past);
      expect(entries(past)).toEqual([
        { jobRef: `${p}-c1`, state: 'timed-out', start: deadline - 100, deadline, runId: 'run-1' },
      ]);
      process.kill(process.pid, 0);
    } finally {
      clock.mockRestore();
      killCalls = [...kill.mock.calls];
      kill.mockRestore();
      child.kill('SIGKILL');
    }
    expect(existsSync(path.join(jobDir, 'timed-out'))).toBe(false);
    // Nothing but an existence probe: no group is signalled and no process gets a signal.
    expect(killCalls).toContainEqual([process.pid, 0]);
    expect(killCalls.filter(([pid, signal]) => pid < 0 || (signal !== undefined && signal !== 0))).toEqual([]);
  });

  it('past the deadline gate.list keeps finished, lost, and skipped entries intact', async () => {
    const root = tempDir('gate-list-past-');
    const p = '1a2b3c4d5e6f708192a3b4c5';
    const finished = path.join(root, `${p}-c1`);
    mkdirSync(finished, { recursive: true });
    writeFileSync(path.join(finished, 'meta'), '10 20 run-1\n');
    writeFileSync(path.join(finished, 'exit'), '0 99 macmac\n');
    const lost = path.join(root, `${p}-c2`);
    mkdirSync(lost, { recursive: true });
    writeFileSync(path.join(lost, 'meta'), '10 20 run-1\n');
    writeFileSync(path.join(lost, 'pid'), 'not-a-pid\n');
    const skipped = path.join(root, `${p}-c3`);
    mkdirSync(skipped, { recursive: true });
    writeFileSync(path.join(skipped, 'meta'), '10 20 run-1\n');
    const target = path.join(tempDir('gate-list-pid-target-'), 'pid');
    writeFileSync(target, '4242\n');
    symlinkSync(target, path.join(skipped, 'pid'));
    const outcome = await createGateListHandler({ config: configFor([], root) }).handle({ prefixes: [] });
    fail(outcome);
    expect(outcome.result['entries']).toEqual([
      { jobRef: `${p}-c1`, state: 'finished', start: 10, deadline: 20, runId: 'run-1' },
      { jobRef: `${p}-c2`, state: 'lost', start: 10, deadline: 20, runId: 'run-1' },
    ]);
    expect(outcome.result['skipped']).toBe(1);
  });

  it('returns at most 512 entries', async () => {
    const p = '0123456789abcdef0123456789abcdef0123456789'.slice(0, 24);
    for (let i = 0; i < 515; i += 1) job(`${p}-c${i}`, { meta: '1 2\n' });
    const outcome = await handler.handle({ prefixes: [] });
    fail(outcome);
    const entries = outcome.result['entries'] as unknown[];
    expect(entries.length).toBe(512);
    expect(entries.length).toBeLessThan(515);
  });

  it('skips job directories whose files are refused or whose runId is too long, without failing the list', async () => {
    const p = '9876543210fedcba9876543210fedcba'.slice(0, 24);
    job(`${p}-c1`, { meta: '1 2 run-ok\n' });
    job(`${p}-c2`, { meta: '' });
    rmSync(path.join(stateRoot, `${p}-c2`, 'meta'));
    const target = path.join(tempDir('gate-meta-target-'), 'meta');
    writeFileSync(target, '1 2\n');
    symlinkSync(target, path.join(stateRoot, `${p}-c2`, 'meta'));
    job(`${p}-c3`, { meta: `1 2 ${'x'.repeat(70000)}\n` });
    job(`${p}-c4`, { meta: `1 2 ${'r'.repeat(129)}\n` });
    const realJob = tempDir('gate-real-job-');
    writeFileSync(path.join(realJob, 'meta'), '1 2\n');
    symlinkSync(realJob, path.join(stateRoot, `${p}-c5`));
    const outcome = await handler.handle({ prefixes: [p] });
    fail(outcome);
    const refs = (outcome.result['entries'] as Array<{ jobRef: string }>).map((entry) => entry.jobRef);
    expect(refs).toEqual([`${p}-c1`]);
  });

  it('counts refused job directories toward the 512 scan bound', async () => {
    const root = tempDir('gate-list-bound-');
    const bounded = createGateListHandler({ config: configFor([], root) });
    const p = 'abcdef0123456789abcdef01';
    const refused = 300;
    const valid = 300;
    for (let i = 0; i < refused; i += 1) {
      mkdirSync(path.join(root, `${p}-c${i}`), { recursive: true });
      writeFileSync(path.join(root, `${p}-c${i}`, 'meta'), `1 2 ${'r'.repeat(129)}\n`);
    }
    for (let i = 0; i < valid; i += 1) {
      mkdirSync(path.join(root, `${p}-c${1000 + i}`), { recursive: true });
      writeFileSync(path.join(root, `${p}-c${1000 + i}`, 'meta'), '1 2\n');
    }
    const outcome = await bounded.handle({ prefixes: [] });
    fail(outcome);
    const refs = (outcome.result['entries'] as Array<{ jobRef: string }>).map((entry) => entry.jobRef);
    // A folder lists its entries in an order of its own, which differs between file systems, so the 512
    // examined ones can hold every valid job or only some. Each of them is either listed or counted as skipped.
    expect(refs.every((ref) => ref.startsWith(`${p}-c1`) && ref.length > p.length + 5)).toBe(true);
    expect(refs.length + Number(outcome.result['skipped'])).toBe(512);
    expect(refs.length).toBeGreaterThanOrEqual(512 - refused);
    expect(outcome.result['truncated']).toBe(true);
  });

  it('skips a FIFO meta and refuses it on poll without blocking', async (ctx) => {
    const p = '13579bdf02468ace13579bdf'.slice(0, 24);
    job(`${p}-c6`, {});
    const made = spawnSync('mkfifo', [path.join(stateRoot, `${p}-c6`, 'meta')]);
    if (made.status !== 0) ctx.skip();
    const outcome = await handler.handle({ prefixes: [p] });
    fail(outcome);
    expect(outcome.result['entries']).toEqual([]);
    const poll = createGatePollHandler({ config: configFor([], stateRoot) });
    expect(await poll.handle(pollArgs(`${p}-c6`))).toEqual({ ok: false, code: 'internal' });
  });

  it('returns no entries when the state root does not exist', async () => {
    const missing = createGateListHandler({ config: configFor([], path.join(stateRoot, 'nope')) });
    const outcome = await missing.handle({ prefixes: [] });
    expect(outcome).toEqual({ ok: true, result: { entries: [], truncated: false, skipped: 0 } });
  });

  it('refuses malformed prefixes with invalid-args', async () => {
    expect(await handler.handle({ prefixes: 'a1b2c3d4e5f6a7b8c9d0e1f2' })).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({ prefixes: ['nope'] })).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({ prefixes: [7] })).toEqual({ ok: false, code: 'invalid-args' });
    expect(await handler.handle({})).toEqual({ ok: false, code: 'invalid-args' });
    const holes: string[] = new Array(1);
    expect(await handler.handle({ prefixes: holes })).toEqual({ ok: false, code: 'invalid-args' });
    const trap = (): never => {
      throw new Error('trap ran');
    };
    expect(await handler.handle(new Proxy({ prefixes: [] }, { get: trap, getOwnPropertyDescriptor: trap }))).toEqual({ ok: false, code: 'invalid-args' });
  });
});

describe('config gateStateDir', () => {
  let configRoot = '';

  beforeAll(() => {
    configRoot = tempDir('gate-config-');
  });

  function writeConfig(value: Record<string, unknown>): string {
    const configPath = path.join(configRoot, `config-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(configPath, JSON.stringify(value));
    return configPath;
  }

  it('defaults to the gate-jobs directory under the state dir when omitted', async () => {
    const configPath = writeConfig({ worktreeRoots: [] });
    const result = await loadConfig(configPath, configRoot);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.gateStateDir).toBe(path.join(configRoot, 'gate-jobs'));
  });

  it('accepts a non-empty absolute gateStateDir outside every worktree root', async () => {
    const worktreeRoot = path.join(configRoot, 'wt');
    mkdirSync(worktreeRoot, { recursive: true });
    const configPath = writeConfig({ worktreeRoots: [worktreeRoot], gateStateDir: '/var/empty/gate-jobs' });
    const result = await loadConfig(configPath, configRoot);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.gateStateDir).toBe('/var/empty/gate-jobs');
  });

  it('refuses relative, empty, NUL-containing or worktree-nested gateStateDir values as malformed', async () => {
    const worktreeRoot = path.join(configRoot, 'wt');
    mkdirSync(worktreeRoot, { recursive: true });
    for (const gateStateDir of ['relative/gate', '', 'a\0b', worktreeRoot]) {
      const configPath = writeConfig({ worktreeRoots: [worktreeRoot], gateStateDir });
      const result = await loadConfig(configPath, configRoot);
      expect(result).toEqual({ ok: false, reason: 'malformed' });
    }
    const nonString = writeConfig({ worktreeRoots: [worktreeRoot], gateStateDir: 7 });
    expect(await loadConfig(nonString, configRoot)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a gateStateDir whose existing ancestor is a symlink into a worktree root', async () => {
    const worktreeRoot = path.join(configRoot, 'wt-link');
    mkdirSync(worktreeRoot, { recursive: true });
    const alias = path.join(configRoot, 'alias-to-wt');
    symlinkSync(worktreeRoot, alias);
    const configPath = writeConfig({ worktreeRoots: [worktreeRoot], gateStateDir: path.join(alias, 'gate-jobs') });
    expect(await loadConfig(configPath, configRoot)).toEqual({ ok: false, reason: 'malformed' });
  });
});

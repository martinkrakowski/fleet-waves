// The read-only job listing against a real local shell (job directories written by hand) and against
// scripted executors for every failure path. A listing never reports a partial or guessed list.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const RUN_A = 'a'.repeat(64);
const RUN_B = 'b'.repeat(64);
const FUTURE = Math.floor(Date.now() / 1000) + 3600;

function job(root: string, ref: string, meta: string | null, extra: Record<string, string> = {}): void {
  const dir = join(root, ref);
  mkdirSync(dir, { recursive: true });
  if (meta !== null) writeFileSync(join(dir, 'meta'), meta);
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(dir, name), body);
}

function scripted(result: Partial<CommandRunResult> | (() => never) | null): CommandExecutorPort {
  return {
    run: async () => {
      if (typeof result === 'function') return result();
      return result as unknown as CommandRunResult;
    },
  };
}
const ok = (stdout: string): Partial<CommandRunResult> => ({ exitCode: 0, signal: null, stdout, stderr: '' });

describe('DetachedGateJobs.listJobs against a real shell', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-list-'));
    root = join(base, 'state');
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('lists no jobs for a root that does not exist', async () => {
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list).toEqual({ ok: true, jobs: [] });
  });

  it('lists no jobs for an empty root', async () => {
    mkdirSync(root, { recursive: true });
    expect(await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs()).toEqual({ ok: true, jobs: [] });
  });

  it('parses running, finished, timed-out, died and lost jobs', async () => {
    job(root, 'run-ref-0', `100 ${FUTURE} ${RUN_A}\n`, { pid: `${process.pid}\n` });
    job(root, 'fin-ref-0', `100 400 ${RUN_B}\n`, { exit: '0 200 mac\n' });
    job(root, 'tmo-ref-0', `100 400 ${RUN_A}\n`, { 'timed-out': '' });
    job(root, 'ded-ref-0', `100 ${FUTURE} ${RUN_B}\n`, { pid: '999999999\n' });
    job(root, 'lst-ref-0', null);
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const byRef = Object.fromEntries(list.jobs.map((j) => [j.jobRef, j]));
    expect(byRef['run-ref-0']).toEqual({ jobRef: 'run-ref-0', state: 'running', startedAtSec: 100, deadlineSec: FUTURE, runId: RUN_A });
    expect(byRef['fin-ref-0']?.state).toBe('finished');
    expect(byRef['tmo-ref-0']?.state).toBe('timed-out');
    expect(byRef['ded-ref-0']?.state).toBe('died');
    expect(byRef['lst-ref-0']).toMatchObject({ state: 'lost', runId: null });
    expect(list.jobs).toHaveLength(5);
  });

  it('lists a job past its deadline as timed out while its process is still there', async () => {
    job(root, 'tmo-ref-0', `100 200 ${RUN_A}\n`, { pid: `${process.pid}\n` });
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    expect(list.jobs).toEqual([{ jobRef: 'tmo-ref-0', state: 'timed-out', startedAtSec: 100, deadlineSec: 200, runId: RUN_A }]);
  });

  it('lists a job before its deadline by its process', async () => {
    job(root, 'run-ref-0', `100 ${FUTURE} ${RUN_A}\n`, { pid: `${process.pid}\n` });
    job(root, 'ded-ref-0', `100 ${FUTURE} ${RUN_B}\n`, { pid: '999999999\n' });
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const byRef = Object.fromEntries(list.jobs.map((j) => [j.jobRef, j]));
    expect(byRef['run-ref-0']).toEqual({ jobRef: 'run-ref-0', state: 'running', startedAtSec: 100, deadlineSec: FUTURE, runId: RUN_A });
    expect(byRef['ded-ref-0']?.state).toBe('died');
  });

  it('lists a job with an unreadable deadline by its process without an error', async () => {
    let script = '';
    const stub: CommandExecutorPort = {
      run: async (argv) => {
        script = argv[2] as string;
        return ok('') as CommandRunResult;
      },
    };
    await new DetachedGateJobs(stub, { root }).listJobs();
    job(root, 'bad-ref-0', `100 x ${RUN_A}\n`);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    try {
      writeFileSync(join(root, 'bad-ref-0', 'pid'), `${child.pid}\n`);
      const res = await new LocalExecutor().run(['sh', '-c', script, 'fleet-gate-list', root]);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe(`JOB bad-ref-0 running 100 x ${RUN_A}`);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('exercises the 13-digit deadline guard of LIST_SCRIPT with a live and a dead pid', async () => {
    const ref = 'big-ref-0';
    job(root, ref, `100 0000000000200 ${RUN_A}\n`);
    let script = '';
    const local = new LocalExecutor();
    const recording: CommandExecutorPort = {
      run: (argv, options) => {
        script = argv[2] as string;
        return local.run(argv, options);
      },
    };
    expect(await new DetachedGateJobs(recording, { root }).listJobs()).toEqual({ ok: false });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    try {
      writeFileSync(join(root, ref, 'pid'), `${child.pid}\n`);
      const live = await local.run(['sh', '-c', script, 'fleet-gate-list', root]);
      expect(live.exitCode).toBe(0);
      expect(live.stderr).toBe('');
      expect(live.stdout.trim()).toBe(`JOB ${ref} running 100 0000000000200 ${RUN_A}`);
      expect(await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs()).toEqual({ ok: false });

      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      });
      const dead = await local.run(['sh', '-c', script, 'fleet-gate-list', root]);
      expect(dead.exitCode).toBe(0);
      expect(dead.stderr).toBe('');
      expect(dead.stdout.trim()).toBe(`JOB ${ref} died 100 0000000000200 ${RUN_A}`);
      expect(await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs()).toEqual({ ok: false });
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('lists a job whose meta carries no run id with a null run id', async () => {
    job(root, 'old-ref-0', '100 400\n', { exit: '0 200 mac\n' });
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list.ok && list.jobs[0]?.runId).toBeNull();
  });

  it('never changes the job directories', async () => {
    job(root, 'run-ref-0', `100 ${FUTURE} ${RUN_A}\n`, { pid: '999999999\n' });
    await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    const again = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(again.ok && again.jobs[0]?.state).toBe('died');
  });
});

describe('DetachedGateJobs.listJobs failure paths', () => {
  const list = (executor: CommandExecutorPort) => new DetachedGateJobs(executor, { root: '/x' }).listJobs();

  it('returns ok false on a non-zero exit, a signal, a spawn error, a timeout or a null exit code', async () => {
    const bads: Partial<CommandRunResult>[] = [
      { exitCode: 1, signal: null, stdout: '', stderr: '' },
      { exitCode: 0, signal: 'SIGKILL', stdout: '', stderr: '' },
      { exitCode: 0, signal: null, stdout: '', stderr: '', error: 'spawn' },
      { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' },
      { exitCode: null, signal: null, stdout: '', stderr: '' },
    ];
    for (const bad of bads) {
      expect(await list(scripted(bad))).toEqual({ ok: false });
    }
  });

  it('returns ok false when the executor throws, rejects or resolves null', async () => {
    expect(
      await list(
        scripted(() => {
          throw new Error('boom');
        }),
      ),
    ).toEqual({ ok: false });
    expect(await list({ run: () => Promise.reject(new Error('boom')) })).toEqual({ ok: false });
    expect(await list(scripted(null))).toEqual({ ok: false });
  });

  it('returns ok false on any malformed line rather than a partial list', async () => {
    const good = `JOB ref-a running 1 2 ${RUN_A}`;
    for (const bad of ['JOB', 'JOB ref-a weird 1 2 -', `JOB ref-a running x 2 ${RUN_A}`, 'JOB ref-a running 1 2 short', 'noise', 'JOB ref a running 1 2 -']) {
      expect(await list(scripted(ok(`${good}\n${bad}\n`)))).toEqual({ ok: false });
    }
  });

  it('returns ok false for more than 512 jobs and accepts exactly 512', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `JOB ref-${i} finished 1 2 -`).join('\n');
    expect(await list(scripted(ok(lines(513))))).toEqual({ ok: false });
    const full = await list(scripted(ok(lines(512))));
    expect(full.ok && full.jobs.length).toBe(512);
  });

  it('accepts an empty listing as a host with no jobs', async () => {
    expect(await list(scripted(ok('')))).toEqual({ ok: true, jobs: [] });
  });

  it('passes an empty root so the script resolves XDG_STATE_HOME or the home state directory itself', async () => {
    const argvs: (readonly string[])[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        argvs.push(argv);
        return ok('') as CommandRunResult;
      },
    };
    await new DetachedGateJobs(executor).listJobs();
    expect(argvs[0]?.at(-1)).toBe('');
    expect(argvs[0]?.[2]).toContain('XDG_STATE_HOME');
    expect(argvs[0]?.[2]).toContain('fleet-v2/gate-jobs');
  });

  it('passes the configured root and a bounded timeout and buffer as the only inputs', async () => {
    let seen: { argv: readonly string[]; options: unknown } | null = null;
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        seen = { argv, options };
        return ok('') as CommandRunResult;
      },
    };
    await new DetachedGateJobs(executor, { root: '/custom/root' }).listJobs({ timeoutMs: 5000, maxBufferBytes: 10 * 1024 * 1024 });
    expect(seen).not.toBeNull();
    const call = seen as unknown as { argv: readonly string[]; options: { timeoutMs: number; maxBufferBytes: number } };
    expect(call.argv.slice(0, 2)).toEqual(['sh', '-c']);
    expect(call.argv.at(-1)).toBe('/custom/root');
    expect(call.options.timeoutMs).toBe(5000);
    expect(call.options.maxBufferBytes).toBeLessThanOrEqual(256 * 1024);
  });
});

describe('DetachedGateJobs.listJobs by key hash', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-list-hash-'));
    root = join(base, 'state');
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('derives a 24-hex hash of the key', () => {
    expect(gateJobKeyHash('attempt-1:' + 'a'.repeat(40))).toMatch(/^[0-9a-f]{24}$/);
  });

  it('lists only the expected job directories among a thousand unrelated ones', async () => {
    const wanted = gateJobKeyHash('attempt-1:' + 'a'.repeat(40));
    for (let i = 0; i < 1000; i += 1) job(root, `${String(i).padStart(24, '0')}-c0`, `100 400 ${RUN_A}\n`, { exit: '0 200 x\n' });
    job(root, `${wanted}-c0`, `100 400 ${RUN_B}\n`, { exit: '0 200 x\n' });
    job(root, `${wanted}-c1`, `100 400 ${RUN_B}\n`, { pid: `${process.pid}\n` });
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs({ keyHashes: [wanted] });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    expect(list.jobs.map((j) => j.jobRef).sort()).toEqual([`${wanted}-c0`, `${wanted}-c1`]);
  });

  it('answers an empty list for no hashes without running a command', async () => {
    let calls = 0;
    const executor: CommandExecutorPort = { run: async () => { calls += 1; throw new Error('must not run'); } };
    expect(await new DetachedGateJobs(executor, { root }).listJobs({ keyHashes: [] })).toEqual({ ok: true, jobs: [] });
    expect(calls).toBe(0);
  });

  it('refuses a malformed hash and more than 512 hashes, accepting 65', async () => {
    const jobs = new DetachedGateJobs(new LocalExecutor(), { root });
    expect(await jobs.listJobs({ keyHashes: ['not-a-hash'] })).toEqual({ ok: false });
    expect(await jobs.listJobs({ keyHashes: Array.from({ length: 65 }, () => 'a'.repeat(24)) })).toEqual({ ok: true, jobs: [] });
    expect(await jobs.listJobs({ keyHashes: Array.from({ length: 513 }, () => 'a'.repeat(24)) })).toEqual({ ok: false });
  });

  it('refuses a full listing cut at the 512 job cap instead of returning part of it', async () => {
    for (let i = 0; i < 520; i += 1) job(root, `${String(i).padStart(24, '0')}-c0`, `100 400 ${RUN_A}\n`, { exit: '0 200 x\n' });
    expect(await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs()).toEqual({ ok: false });
  });

  it('accepts a full listing of exactly 512 jobs', async () => {
    for (let i = 0; i < 512; i += 1) job(root, `${String(i).padStart(24, '0')}-c0`, `100 400 ${RUN_A}\n`, { exit: '0 200 x\n' });
    const list = await new DetachedGateJobs(new LocalExecutor(), { root }).listJobs();
    expect(list.ok && list.jobs.length).toBe(512);
  });
});

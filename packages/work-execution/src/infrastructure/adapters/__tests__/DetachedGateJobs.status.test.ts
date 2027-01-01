// The read-only batched status read (`DetachedGateJobs.readStatuses`) against a
// real local shell (job directories written by hand) and against scripted
// executors for every failure path. A batch never reports a partial or guessed
// answer: every malformed, truncated or unauthenticated-looking answer refuses
// the WHOLE batch, and the caller falls through to the per-job `poll`, which
// alone verifies MACs, kills timeouts and reads tails.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { withProcessTable } from './process-table-fake.js';

const RUN_A = 'a'.repeat(64);
const MAC = 'c'.repeat(64);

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

/** A process whose `/proc/<pid>/cmdline` carries the job directory, like the real detached wrapper's. */
function holdingProcess(dir: string): ReturnType<typeof spawn> {
  return spawn('sh', ['-c', 'sleep 30', 'fleet-gate-job', dir], { stdio: 'ignore' });
}

describe('DetachedGateJobs.readStatuses against a real shell', () => {
  let base: string;
  let root: string;
  const children: Array<ReturnType<typeof spawn>> = [];
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-status-'));
    root = join(base, 'state', 'gate-jobs');
  });
  afterEach(() => {
    for (const child of children) child.kill('SIGKILL');
    children.length = 0;
    rmSync(base, { recursive: true, force: true });
  });

  it('parses running, finished, timed-out and died jobs of the requested hash and only those', async () => {
    const hash = gateJobKeyHash('run-one');
    const other = gateJobKeyHash('run-two');
    const now = Math.floor(Date.now() / 1000);
    const start = now - 100;
    const deadline = now + 300;
    const runningDir = join(root, `${hash}-c0`);
    job(root, `${hash}-c0`, `${start} ${deadline} ${RUN_A}\n`);
    const child = holdingProcess(runningDir);
    children.push(child);
    writeFileSync(join(runningDir, 'pid'), `${child.pid}\n`);
    job(root, `${hash}-c1`, `${start} ${deadline} ${RUN_A}\n`, { exit: `0 200 ${MAC}\n` });
    job(root, `${hash}-install`, `${start} ${deadline} ${RUN_A}\n`, { 'timed-out': '' });
    job(root, `${hash}-c3`, `${start} ${deadline} ${RUN_A}\n`, { pid: '999999999\n' });
    job(root, `${other}-c0`, `${start} ${deadline} ${RUN_A}\n`, { exit: `0 200 ${MAC}\n` });
    const batch = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    expect(Object.fromEntries([...batch.statuses].map(([ref, s]) => [ref, s.state]))).toEqual({
      [`${hash}-c0`]: 'RUNNING',
      [`${hash}-c1`]: 'FINISHED',
      [`${hash}-install`]: 'TIMEDOUT',
      [`${hash}-c3`]: 'DIED',
    });
    expect(batch.statuses.get(`${hash}-c1`)).toMatchObject({ startSec: start, deadlineSec: deadline, exitCode: 0, endedSec: 200, mac: MAC });
    expect(batch.statuses.get(`${hash}-c0`)).toMatchObject({ startSec: start, deadlineSec: deadline, exitCode: null, mac: null });
  }, 15_000);

  it('reports DIED with zero times when the meta is missing, and never reports a job it cannot read', async () => {
    const hash = gateJobKeyHash('run-meta');
    job(root, `${hash}-c0`, null, { exit: `0 200 ${MAC}\n` });
    const batch = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(batch).toEqual({
      ok: true,
      statuses: new Map([[`${hash}-c0`, { jobRef: `${hash}-c0`, state: 'DIED', startSec: 0, deadlineSec: 0, exitCode: null, endedSec: null, mac: null }]]),
    });
  });

  it('reports UNKNOWN, neither RUNNING nor DIED, when the process answers but cannot be identified', async () => {
    const hash = gateJobKeyHash('run-opaque');
    const now = Math.floor(Date.now() / 1000);
    const start = now - 100;
    const deadline = now + 300;
    // The arguments of a process that is there cannot be read, and `-1` is no pid a job can have. Neither says
    // that the job runs or that it ended: the caller falls through to the per-job poll, which alone decides.
    job(root, `${hash}-c0`, `${start} ${deadline} ${RUN_A}\n`, { pid: `${process.pid}\n` });
    job(root, `${hash}-c1`, `${start} ${deadline} ${RUN_A}\n`, { pid: '-1\n' });
    const opaque = withProcessTable(new LocalExecutor(), base, process.pid, { args: null, state: 'S' });
    const batch = await new DetachedGateJobs(opaque, { root }).readStatuses([hash]);
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    const unknown = { state: 'UNKNOWN', startSec: start, deadlineSec: deadline, exitCode: null, endedSec: null, mac: null };
    expect([...batch.statuses.values()]).toEqual([
      { jobRef: `${hash}-c0`, ...unknown },
      { jobRef: `${hash}-c1`, ...unknown },
    ]);
  });

  /** A job directory whose recorded pid is a live process that carries the directory on its command line. */
  function liveJob(ref: string, meta: string): string {
    const dir = join(root, ref);
    job(root, ref, meta);
    const child = holdingProcess(dir);
    children.push(child);
    writeFileSync(join(dir, 'pid'), `${child.pid}\n`);
    return dir;
  }

  it('reports DIED, never RUNNING, for a live job whose exit record is empty, cut off or not a file', async () => {
    const hash = gateJobKeyHash('run-unreadable-exit');
    const now = Math.floor(Date.now() / 1000);
    const start = now - 100;
    const deadline = now + 300;
    const meta = `${start} ${deadline} ${RUN_A}\n`;
    writeFileSync(join(liveJob(`${hash}-c0`, meta), 'exit'), '');
    writeFileSync(join(liveJob(`${hash}-c1`, meta), 'exit'), `0 200 ${MAC}`);
    mkdirSync(join(liveJob(`${hash}-c2`, meta), 'exit'));
    symlinkSync(join(base, 'absent'), join(liveJob(`${hash}-c3`, meta), 'exit'));
    // The control: the same live job with no exit entry is running, so only the entry makes the difference.
    liveJob(`${hash}-c4`, meta);
    const batch = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    expect(Object.fromEntries([...batch.statuses].map(([ref, s]) => [ref, s.state]))).toEqual({
      [`${hash}-c0`]: 'DIED',
      [`${hash}-c1`]: 'DIED',
      [`${hash}-c2`]: 'DIED',
      [`${hash}-c3`]: 'DIED',
      [`${hash}-c4`]: 'RUNNING',
    });
    for (const ref of [`${hash}-c0`, `${hash}-c1`, `${hash}-c2`, `${hash}-c3`]) {
      expect(batch.statuses.get(ref)).toMatchObject({ startSec: start, deadlineSec: deadline, exitCode: null, endedSec: null, mac: null });
    }
  }, 15_000);

  it('still reports TIMEDOUT for a job past its deadline whose exit record cannot be read', async () => {
    const hash = gateJobKeyHash('run-unreadable-late');
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(join(liveJob(`${hash}-c0`, `${now - 100} ${now - 10} ${RUN_A}\n`), 'exit'), '');
    const batch = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    expect(batch.statuses.get(`${hash}-c0`)).toMatchObject({ state: 'TIMEDOUT', startSec: now - 100, deadlineSec: now - 10 });
  }, 15_000);

  it('still reports RUNNING for a live job without an exit record', async () => {
    const hash = gateJobKeyHash('run-no-exit');
    const now = Math.floor(Date.now() / 1000);
    liveJob(`${hash}-c0`, `${now - 100} ${now + 300} ${RUN_A}\n`);
    const batch = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    expect(batch.statuses.get(`${hash}-c0`)).toMatchObject({ state: 'RUNNING', startSec: now - 100, deadlineSec: now + 300 });
  }, 15_000);

  it('never changes the job directories', async () => {
    const hash = gateJobKeyHash('run-readonly');
    const deadline = Math.floor(Date.now() / 1000) + 300;
    job(root, `${hash}-c0`, `100 ${deadline} ${RUN_A}\n`, { pid: '999999999\n' });
    const names = () => readdirSync(root).sort().join(',');
    const snapshot = () =>
      names() + '|' + readdirSync(root).sort().map((d) => readdirSync(join(root, d)).sort().map((f) => `${d}/${f}=${readFileSync(join(root, d, f), 'utf8')}`).join(';')).join(';');
    const before = snapshot();
    const first = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    const again = await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash]);
    expect(first.ok && again.ok && again.statuses.get(`${hash}-c0`)?.state).toBe('DIED');
    expect(snapshot()).toBe(before);
  });

  it('answers an empty batch for a hash with no directories, and a root that does not exist fails closed', async () => {
    const hash = gateJobKeyHash('run-none');
    mkdirSync(root, { recursive: true });
    expect(await new DetachedGateJobs(new LocalExecutor(), { root }).readStatuses([hash])).toEqual({ ok: true, statuses: new Map() });
    expect(await new DetachedGateJobs(new LocalExecutor(), { root: join(base, 'absent') }).readStatuses([hash])).toEqual({ ok: false });
  });

  it('passes the configured root and exactly one entry per hash as the only inputs', async () => {
    let seen: { argv: readonly string[]; options: unknown } | null = null;
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        seen = { argv, options };
        return ok('END 0\n') as CommandRunResult;
      },
    };
    const hash = gateJobKeyHash('run-argv');
    await new DetachedGateJobs(executor, { root: '/custom/root' }).readStatuses([hash, 'b'.repeat(24)]);
    expect(seen).not.toBeNull();
    const call = seen as unknown as { argv: readonly string[]; options: { timeoutMs: number; maxBufferBytes: number } };
    expect(call.argv.slice(0, 5)).toEqual(['sh', '-c', expect.any(String), 'fleet-gate-status', '/custom/root']);
    expect(call.argv.slice(5)).toEqual([hash, 'b'.repeat(24)]);
    expect(call.argv[2]).not.toContain('kill -s');
    expect(call.options.timeoutMs).toBe(30_000);
    expect(call.options.maxBufferBytes).toBe(256 * 1024);
  });
});

describe('DetachedGateJobs.readStatuses refusal paths', () => {
  const HASH = '0'.repeat(24);
  const REF = `${HASH}-c0`;
  const status = (executor: CommandExecutorPort) => new DetachedGateJobs(executor, { root: '/x' }).readStatuses([HASH]);

  it('fails closed on non-zero exit, a signal, an executor error, a timeout, and empty stdout', async () => {
    const bads: Partial<CommandRunResult>[] = [
      { exitCode: 1, signal: null, stdout: `J ${REF} RUNNING 1 2\nEND 1\n`, stderr: '' },
      { exitCode: 0, signal: 'SIGKILL', stdout: `J ${REF} RUNNING 1 2\nEND 1\n`, stderr: '' },
      { exitCode: 0, signal: null, stdout: `J ${REF} RUNNING 1 2\nEND 1\n`, stderr: '', error: 'spawn' },
      { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' },
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
    ];
    for (const bad of bads) {
      expect(await status(scripted(bad))).toEqual({ ok: false });
    }
  });

  it('fails closed when the executor throws, rejects or resolves null', async () => {
    expect(
      await status(
        scripted(() => {
          throw new Error('boom');
        }),
      ),
    ).toEqual({ ok: false });
    expect(await status({ run: () => Promise.reject(new Error('boom')) })).toEqual({ ok: false });
    expect(await status(scripted(null))).toEqual({ ok: false });
  });

  it('rejects a missing END, a count mismatch, trailing lines and a non-J line', async () => {
    for (const bad of [
      `J ${REF} RUNNING 1 2`,
      `J ${REF} RUNNING 1 2\nEND 2\n`,
      `J ${REF} RUNNING 1 2\nEND 1\nnoise\n`,
      `J ${REF} RUNNING 1 2\nEND 1\n\n`,
      'noise',
      `J ${REF} BOGUS 1 2\nEND 1\n`,
      `J ${REF} RUNNING x 2\nEND 1\n`,
      `J ${REF} FINISHED 1 2 0 3 short\nEND 1\n`,
      `J ${REF} FINISHED 1 2 999 3 ${MAC}\nEND 1\n`,
      `J ${REF} RUNNING 1 2\nEND 1`,
    ]) {
      expect(await status(scripted(ok(bad)))).toEqual({ ok: false });
    }
  });

  it('rejects a duplicate ref and a ref whose 24-hex prefix was not requested', async () => {
    expect(await status(scripted(ok(`J ${REF} RUNNING 1 2\nJ ${REF} DIED 1 2\nEND 2\n`)))).toEqual({ ok: false });
    expect(await status(scripted(ok(`J ${'9'.repeat(24)}-c0 RUNNING 1 2\nEND 1\n`)))).toEqual({ ok: false });
    expect(await status(scripted(ok(`J nosuch RUNNING 1 2\nEND 1\n`)))).toEqual({ ok: false });
  });

  it('rejects more than 1024 entries and the script overflow sentinel instead of a cut batch', async () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => `J ${HASH}-c${i} RUNNING 1 2`).join('\n');
    expect(await status(scripted(ok(`${lines(1025)}\nEND 1025\n`)))).toEqual({ ok: false });
    expect(await status(scripted(ok(`${lines(1024)}\nEND 1024\n`)))).toEqual({
      ok: true,
      statuses: new Map(Array.from({ length: 1024 }, (_, i) => [`${HASH}-c${i}`, { jobRef: `${HASH}-c${i}`, state: 'RUNNING', startSec: 1, deadlineSec: 2, exitCode: null, endedSec: null, mac: null }])),
    });
    expect(await status(scripted(ok(`J 0 0 0 0\n`)))).toEqual({ ok: false });
  });

  it('refuses non-array, sparse, oversized and malformed keyHashes without running anything', async () => {
    let calls = 0;
    const executor: CommandExecutorPort = { run: async () => { calls += 1; return ok('END 0\n') as CommandRunResult; } };
    const jobs = new DetachedGateJobs(executor, { root: '/x' });
    const hole = [HASH, 'b'.repeat(24)];
    delete hole[0];
    const bads: unknown[] = [
      null,
      undefined,
      { length: 1, 0: HASH },
      new Map(),
      hole,
      Array.from({ length: 129 }, () => HASH),
      ['nothex'],
      [null],
      [42],
    ];
    for (const bad of bads) {
      expect(await jobs.readStatuses(bad as readonly string[])).toEqual({ ok: false });
    }
    expect(calls).toBe(0);
  });

  it('answers an empty dense array without calling the executor', async () => {
    let calls = 0;
    const executor: CommandExecutorPort = { run: async () => { calls += 1; throw new Error('must not run'); } };
    expect(await new DetachedGateJobs(executor, { root: '/x' }).readStatuses([])).toEqual({ ok: true, statuses: new Map() });
    expect(calls).toBe(0);
  });

  it('handles a hostile getter on the result and on the input without throwing', async () => {
    const hostile: unknown = {
      exitCode: 0,
      signal: null,
      error: undefined,
      get stdout(): string {
        throw new Error('boom');
      },
    };
    expect(await status(scripted(hostile as Partial<CommandRunResult>))).toEqual({ ok: false });
    const hostileInput: string[] = ['a'.repeat(24)];
    Object.defineProperty(hostileInput, 0, {
      get(): string {
        throw new Error('boom');
      },
      enumerable: true,
      configurable: true,
    });
    expect(await new DetachedGateJobs(scripted(ok('END 0\n')), { root: '/x' }).readStatuses(hostileInput)).toEqual({ ok: false });
  });
});

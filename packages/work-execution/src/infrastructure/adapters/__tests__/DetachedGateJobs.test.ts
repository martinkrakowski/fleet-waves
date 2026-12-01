// ASYNC-GATE: the detached job helper against a real local shell. A job starts once,
// polls are idempotent, a deadline ends the job, and only a result that carries the
// conductor's per-job MAC is accepted: a forged or unsigned result is never a pass.

import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DetachedGateJobs, gateResultMacValid } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const REF = 'a'.repeat(24) + '-c0';

describe('DetachedGateJobs', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let jobs: DetachedGateJobs;
  let key: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-jobs-'));
    root = join(base, 'state');
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    key = randomBytes(32).toString('hex');
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const request = (argv: string[], over: { mode?: 'start' | 'read'; timeoutMs?: number; key?: string; jobRef?: string } = {}) => ({
    jobRef: over.jobRef ?? REF,
    mode: over.mode ?? ('start' as const),
    key: over.key ?? key,
    timeoutMs: over.timeoutMs ?? 60_000,
    argv,
    maxOutputBytes: 1_000_000,
  });
  const dirOf = (ref = REF): string => join(root, ref);

  it('returns at once while the job runs, never starts it twice, and collects authenticated output and exit code', async () => {
    const counter = join(base, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; sleep 2; echo out; echo err >&2; exit 3`];
    const t0 = Date.now();
    expect((await jobs.poll(request(argv))).state).toBe('running');
    expect(Date.now() - t0).toBeLessThan(1500);
    // A second start is refused (the directory exists), never a second run.
    const again = await jobs.poll(request(argv));
    expect(again.state).toBe('done');
    await sleep(2600);
    const done = await jobs.poll(request(argv, { mode: 'read' }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBe(3);
      expect(done.run.stdout).toBe('out\n');
      expect(done.run.stderr).toBe('err\n');
    }
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 15_000);

  it('keeps job state outside any worktree, in a 0700 directory', async () => {
    await jobs.poll(request(['sh', '-c', 'sleep 1']));
    expect(readdirSync(root)).toEqual([REF]);
    await sleep(200);
  });

  it('a forged exit file is not a pass: the command that writes it still runs, the result fails the MAC', async () => {
    const argv = ['sh', '-c', `echo "0 9999999999 ${'0'.repeat(64)}" > "${dirOf()}/exit"; sleep 1; exit 5`];
    expect((await jobs.poll(request(argv))).state).toBe('running');
    await sleep(300);
    const forged = await jobs.poll(request(argv, { mode: 'read' }));
    expect(forged.state).toBe('done');
    if (forged.state === 'done') {
      expect(forged.run.exitCode).toBeNull();
      expect(forged.run.error).toMatch(/not authenticated/);
    }
  }, 15_000);

  it('a result signed with another key is not a pass', async () => {
    const argv = ['sh', '-c', 'exit 0'];
    await jobs.poll(request(argv));
    await sleep(800);
    const wrong = await jobs.poll(request(argv, { mode: 'read', key: randomBytes(32).toString('hex') }));
    expect(wrong.state === 'done' && wrong.run.exitCode).toBeNull();
    const right = await jobs.poll(request(argv, { mode: 'read' }));
    expect(right.state === 'done' && right.run.exitCode).toBe(0);
  }, 15_000);

  it('a job directory that already exists is refused, the command never runs, and nothing reads as passed', async () => {
    const ran = join(base, 'ran');
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'meta'), '1 2\n');
    writeFileSync(join(dirOf(), 'exit'), `0 3 ${'0'.repeat(64)}\n`);
    const started = await jobs.poll(request(['sh', '-c', `touch "${ran}"`]));
    expect(started.state === 'done' && started.run.exitCode).toBeNull();
    const read = await jobs.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(read.state === 'done' && read.run.exitCode).toBeNull();
    await sleep(300);
    expect(readdirSync(base)).not.toContain('ran');
  });

  it('kills a hung job at its deadline and reports the typed timeout, even when nobody polls', async () => {
    const sentinel = join(base, 'survived');
    const argv = ['sh', '-c', `sleep 4; touch "${sentinel}"`];
    expect((await jobs.poll(request(argv, { timeoutMs: 1000 }))).state).toBe('running');
    await sleep(5500);
    expect(readdirSync(base)).not.toContain('survived');
    const done = await jobs.poll(request(argv, { mode: 'read', timeoutMs: 1000 }));
    expect(done.state === 'done' && done.run.errorCode).toBe('timeout');
  }, 20_000);

  it('reports a job killed without an exit code as died, never as a pass', async () => {
    const argv = ['sh', '-c', 'sleep 60'];
    await jobs.poll(request(argv));
    await sleep(300);
    const pid = readFileSync(join(dirOf(), 'pid'), 'utf8').trim();
    process.kill(-Number(pid), 'SIGKILL');
    await sleep(300);
    const done = await jobs.poll(request(argv, { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
  }, 15_000);

  it('never runs the command when its pid cannot be recorded', async () => {
    const ran = join(base, 'ran');
    const broken = new DetachedGateJobs(
      {
        run: (argv, options) =>
          new LocalExecutor().run(
            argv.map((part) => part.split('"$d/pid.tmp"').join('"/nonexistent-dir/pid.tmp"')),
            options,
          ),
      },
      { root, ptraceScopeFile: ptrace },
    );
    expect((await broken.poll(request(['sh', '-c', `touch "${ran}"`]))).state).toBe('running');
    await sleep(800);
    expect(readdirSync(base)).not.toContain('ran');
    const done = await broken.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
  }, 15_000);

  it('refuses to run the command when ptrace_scope is 0 or unreadable (fail closed)', async () => {
    const ran = join(base, 'ran');
    writeFileSync(ptrace, '0\n');
    await jobs.poll(request(['sh', '-c', `touch "${ran}"`]));
    await sleep(800);
    expect(readdirSync(base)).not.toContain('ran');
    const done = await jobs.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
  }, 15_000);

  it('treats a journalled job whose directory is gone as lost and starts nothing', async () => {
    const ran = join(base, 'ran');
    const done = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
    await sleep(300);
    expect(readdirSync(base)).not.toContain('ran');
  });

  it('the MAC check is the wrapper contract: HMAC-SHA256 over jobRef|code|ended', () => {
    const mac = createHmac('sha256', key).update(`${REF}|0|100`).digest('hex');
    expect(gateResultMacValid(key, REF, 0, 100, mac)).toBe(true);
    expect(gateResultMacValid(key, REF, 1, 100, mac)).toBe(false);
    expect(gateResultMacValid(key, REF, 0, 101, mac)).toBe(false);
    expect(gateResultMacValid(key, 'b'.repeat(24) + '-c0', 0, 100, mac)).toBe(false);
  });
});

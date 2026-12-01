// ASYNC-GATE: the detached job helper against a real local shell. A job is
// started once (atomic mkdir), polls are cheap and idempotent, a deadline
// kills the process group, and a journalled-but-missing job is lost.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('DetachedGateJobs', () => {
  let root: string;
  let jobs: DetachedGateJobs;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gate-jobs-'));
    jobs = new DetachedGateJobs(new LocalExecutor());
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const request = (argv: string[], over: { mode?: 'start' | 'read'; timeoutMs?: number } = {}) => ({
    dir: join(root, 'jobs', 'j1'),
    mode: over.mode ?? ('start' as const),
    timeoutMs: over.timeoutMs ?? 60_000,
    argv,
    maxOutputBytes: 1_000_000,
  });

  it('returns at once while the job runs, never starts it twice, and collects its output and exit code', async () => {
    const counter = join(root, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; sleep 2; echo out; echo err >&2; exit 3`];
    const t0 = Date.now();
    const first = await jobs.poll(request(argv));
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(first.state).toBe('running');

    // A re-poll (also in "start" mode, as after a crash before the record was kept) starts nothing.
    const second = await jobs.poll(request(argv));
    expect(second.state).toBe('running');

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

  it('kills a hung job at its deadline and reports the typed timeout', async () => {
    const argv = ['sh', '-c', 'sleep 60'];
    expect((await jobs.poll(request(argv, { timeoutMs: 1000 }))).state).toBe('running');
    await sleep(2200);
    const done = await jobs.poll(request(argv, { mode: 'read', timeoutMs: 1000 }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('timeout');
    }
    const pid = readFileSync(join(root, 'jobs', 'j1', 'pid'), 'utf8').trim();
    await sleep(300);
    let alive = true;
    try {
      process.kill(Number(pid), 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    // The state sticks: a later poll reports the same timeout and signals nothing.
    const again = await jobs.poll(request(argv, { mode: 'read', timeoutMs: 1000 }));
    expect(again.state === 'done' && again.run.errorCode).toBe('timeout');
  }, 15_000);

  it('reports a job that vanished without an exit code as died, never as a pass', async () => {
    const argv = ['sh', '-c', 'sleep 60'];
    await jobs.poll(request(argv));
    // The job's own session exists once setsid has exec'd.
    await sleep(200);
    const pid = readFileSync(join(root, 'jobs', 'j1', 'pid'), 'utf8').trim();
    process.kill(-Number(pid), 'SIGKILL');
    await sleep(300);
    const done = await jobs.poll(request(argv, { mode: 'read' }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('spawn-error');
    }
  }, 15_000);

  it('two concurrent starters run the job once, and neither reports an error while the record is written', async () => {
    const counter = join(root, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; sleep 2`];
    const [one, two, three] = await Promise.all([jobs.poll(request(argv)), jobs.poll(request(argv)), jobs.poll(request(argv))]);
    expect([one.state, two.state, three.state]).toEqual(['running', 'running', 'running']);
    await sleep(200);
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 15_000);

  it('the job ends itself at its deadline even when nobody polls again', async () => {
    const sentinel = join(root, 'survived');
    const argv = ['sh', '-c', `sleep 4; touch "${sentinel}"`];
    expect((await jobs.poll(request(argv, { timeoutMs: 1000 }))).state).toBe('running');
    await sleep(5500);
    expect(readdirSync(root)).not.toContain('survived');
    // The next poll reports the typed timeout, not a pass.
    const done = await jobs.poll(request(argv, { mode: 'read', timeoutMs: 1000 }));
    expect(done.state === 'done' && done.run.errorCode).toBe('timeout');
  }, 20_000);

  it('rebuilds a job directory whose starter died before writing the record, and starts the job once', async () => {
    const counter = join(root, 'starts');
    mkdirSync(join(root, 'jobs', 'j1'), { recursive: true });
    const argv = ['sh', '-c', `echo x >> "${counter}"; sleep 2`];
    const polled = await jobs.poll(request(argv));
    expect(polled.state).toBe('running');
    await sleep(300);
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 20_000);

  it('never runs the command when its pid cannot be recorded', async () => {
    const ran = join(root, 'ran');
    const broken = new DetachedGateJobs({
      run: (argv, options) =>
        new LocalExecutor().run(
          argv.map((part) => part.split('"$d/pid.tmp"').join('"/nonexistent-dir/pid.tmp"')),
          options,
        ),
    });
    expect((await broken.poll(request(['sh', '-c', `touch "${ran}"`]))).state).toBe('running');
    await sleep(800);
    expect(readdirSync(root)).not.toContain('ran');
    const done = await broken.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBe(126);
  }, 15_000);

  it('treats a journalled job whose directory is gone as lost and starts nothing', async () => {
    const done = await jobs.poll(request(['sh', '-c', 'touch "' + join(root, 'ran') + '"'], { mode: 'read' }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
    }
    await sleep(300);
    expect(readdirSync(root)).not.toContain('ran');
  });
});

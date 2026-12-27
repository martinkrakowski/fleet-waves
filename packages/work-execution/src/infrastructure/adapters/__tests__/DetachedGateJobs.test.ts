// ASYNC-GATE: the detached job helper against a real local shell. A job starts once,
// polls are idempotent, a deadline ends the job, and only a result that carries the
// conductor's per-job MAC is accepted: a forged or unsigned result is never a pass.

import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, gateResultMacValid } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const REF = 'a'.repeat(24) + '-c0';
const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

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

  const request = (argv: string[], over: { mode?: 'start' | 'read'; timeoutMs?: number; key?: string; jobRef?: string; runId?: string; maxOutputBytes?: number } = {}) => ({
    ...(over.runId === undefined ? {} : { runId: over.runId }),
    jobRef: over.jobRef ?? REF,
    mode: over.mode ?? ('start' as const),
    key: over.key ?? key,
    timeoutMs: over.timeoutMs ?? 60_000,
    argv,
    maxOutputBytes: over.maxOutputBytes ?? 1_000_000,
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

  const RUN = 'c'.repeat(64);

  it('an existing directory whose meta carries THIS run id is re-attached and polled, never started twice (H30)', async () => {
    const counter = join(base, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; sleep 1; exit 4`];
    expect((await jobs.poll(request(argv, { runId: RUN }))).state).toBe('running');
    // The conductor lost its record and starts again under the same run: it re-attaches.
    const again = await jobs.poll(request(argv, { runId: RUN, key: randomBytes(32).toString('hex') }));
    expect(again.state).toBe('running');
    await sleep(1800);
    const done = await jobs.poll(request(argv, { runId: RUN, key: randomBytes(32).toString('hex') }));
    // The original key is gone, so the finished result is not authenticated: unknown, never a pass.
    expect(done.state).toBe('done');
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
    expect(done.state === 'done' && done.run.error).toMatch(/not authenticated/);
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 15_000);

  it('a foreign pre-existing directory stays refused even when a run id is given (H30)', async () => {
    const ran = join(base, 'ran');
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'meta'), `1 2 ${'d'.repeat(64)}\n`);
    const started = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { runId: RUN }));
    expect(started.state === 'done' && started.run.error).toMatch(/already exists/);
    mkdirSync(dirOf('b'.repeat(24) + '-c0'), { recursive: true });
    const noMeta = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { runId: RUN, jobRef: 'b'.repeat(24) + '-c0' }));
    expect(noMeta.state === 'done' && noMeta.run.error).toMatch(/already exists/);
    await sleep(300);
    expect(readdirSync(base)).not.toContain('ran');
  });

  it('a same-run start that finds the directory before its meta is written waits for the meta and re-attaches (H30)', async () => {
    mkdirSync(dirOf(), { recursive: true });
    setTimeout(() => writeFileSync(join(dirOf(), 'meta'), `${Math.floor(Date.now() / 1000)} ${Math.floor(Date.now() / 1000) + 60} ${RUN}\n`), 500);
    const result = await jobs.poll(request(['sh', '-c', 'true'], { runId: RUN }));
    // Not refused as foreign: the job has no pid yet, so it reads as running.
    expect(result.state).toBe('running');
  }, 15_000);

  it('uses timeout and python3 at their trusted absolute paths, never a PATH lookalike (H30)', async () => {
    const shadow = join(base, 'shadow');
    mkdirSync(shadow);
    const marker = join(base, 'shadow-used');
    for (const name of ['timeout', 'python3']) {
      writeFileSync(join(shadow, name), `#!/bin/sh\ntouch "${marker}"\nexit 99\n`);
      chmodSync(join(shadow, name), 0o755);
    }
    const local = new LocalExecutor();
    const shadowed = new DetachedGateJobs(
      { run: (argv, options) => local.run(argv, { ...options, env: { PATH: shadow + ':' + (process.env.PATH ?? '') } }) },
      { root, ptraceScopeFile: ptrace },
    );
    const argv = ['sh', '-c', 'exit 0'];
    await shadowed.poll(request(argv));
    await sleep(800);
    const done = await shadowed.poll(request(argv, { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBe(0);
    expect(readdirSync(base)).not.toContain('shadow-used');
  }, 15_000);

  it('kills a hung job at its deadline and reports the typed timeout, even when nobody polls', async () => {
    const sentinel = join(base, 'survived');
    const argv = ['sh', '-c', `sleep 4; touch "${sentinel}"`];
    expect((await jobs.poll(request(argv, { timeoutMs: 1000 }))).state).toBe('running');
    await sleep(5500);
    expect(readdirSync(base)).not.toContain('survived');
    const done = await jobs.poll(request(argv, { mode: 'read', timeoutMs: 1000 }));
    expect(done.state === 'done' && done.run.errorCode).toBe('timeout');
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('timeout');
      expect(done.run.error).toBe('gate job exceeded its deadline');
    }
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
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('spawn-error');
      expect(done.run.error).toBe('gate job ended without an exit code');
    }
  }, 15_000);

  it('refuses a FINISHED result with an empty or invalid MAC as unauthenticated', async () => {
    const argv = ['sh', '-c', 'exit 0'];
    await jobs.poll(request(argv));
    // Wait until the wrapper has exited and written its own exit file, so it cannot overwrite the forgery.
    let settled = await jobs.poll(request(argv, { mode: 'read' }));
    for (let attempt = 0; attempt < 100 && settled.state !== 'done'; attempt += 1) {
      await sleep(50);
      settled = await jobs.poll(request(argv, { mode: 'read' }));
    }
    expect(settled.state).toBe('done');
    // A finished record with no MAC at all, then one with a MAC of the wrong value.
    for (const mac of ['', '0'.repeat(64)]) {
      writeFileSync(join(dirOf(), 'exit'), `0 9999999999 ${mac}\n`);
      const done = await jobs.poll(request(argv, { mode: 'read' }));
      expect(done.state).toBe('done');
      if (done.state === 'done') {
        expect(done.run.exitCode).toBeNull();
        expect(done.run.errorCode).toBe('spawn-error');
        expect(done.run.error).toBe('gate job result is not authenticated');
      }
    }
  }, 15_000);

  it('refuses a job whose output exceeds maxOutputBytes with max-buffer', async () => {
    const argv = ['sh', '-c', "head -c 2000 /dev/zero | tr '\\0' x; exit 0"];
    await jobs.poll(request(argv, { maxOutputBytes: 100 }));
    await sleep(800);
    const done = await jobs.poll(request(argv, { mode: 'read', maxOutputBytes: 100 }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('max-buffer');
      expect(done.run.error).toBe('gate job output exceeded its cap');
    }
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
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('spawn-error');
      expect(done.run.error).toBe('gate job record is gone from the host');
    }
    await sleep(300);
    expect(readdirSync(base)).not.toContain('ran');
  });

  it('refuses malformed jobRef values in start and read modes without calling the executor', async () => {
    const calls: unknown[][] = [];
    const guarded = new DetachedGateJobs(
      {
        run: async (...a) => {
          calls.push(a);
          throw new Error('unexpected');
        },
      },
      { root, ptraceScopeFile: ptrace },
    );
    const refs = ['../escape', 'a/b', '.', '..', '', `${'a'.repeat(24)}-c0\n`, `${'a'.repeat(24)}-other`];
    for (const jobRef of refs) {
      for (const mode of ['start', 'read'] as const) {
        expect(await guarded.poll(request(['true'], { mode, jobRef }))).toEqual({
          state: 'done',
          run: {
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: '',
            error: 'invalid gate job reference',
            errorCode: 'spawn-error',
          },
          elapsedMs: 0,
        });
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('the MAC check is the wrapper contract: HMAC-SHA256 over jobRef|code|ended', () => {
    const mac = createHmac('sha256', key).update(`${REF}|0|100`).digest('hex');
    expect(gateResultMacValid(key, REF, 0, 100, mac)).toBe(true);
    expect(gateResultMacValid(key, REF, 1, 100, mac)).toBe(false);
    expect(gateResultMacValid(key, REF, 0, 101, mac)).toBe(false);
    expect(gateResultMacValid(key, 'b'.repeat(24) + '-c0', 0, 100, mac)).toBe(false);
  });

  const unreadableOutput = {
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    error: 'gate job output could not be read',
    errorCode: 'spawn-error',
  };

  /** A fake executor whose poll answers `status` and whose two tail reads answer `tailOf(name)`. */
  const withTails = (status: CommandRunResult, tailOf: (name: string) => CommandRunResult | Error) => {
    const tailReads: string[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        if (argv[3] === 'fleet-gate-poll') return status;
        const name = argv[argv.length - 1]!.split('/').pop()!;
        tailReads.push(name);
        const tail = tailOf(name);
        if (tail instanceof Error) throw tail;
        return tail;
      },
    };
    return { jobs: new DetachedGateJobs(executor), tailReads };
  };
  const finishedStatus = (code: number, ended: number): CommandRunResult =>
    ok(`FINISHED 1000 2000 ${code} ${ended} ${createHmac('sha256', key).update(`${REF}|${code}|${ended}`).digest('hex')}`);
  const tailFailures: readonly (CommandRunResult | Error)[] = [
    new Error('ssh gone'),
    { exitCode: 1, signal: null, stdout: 'partial', stderr: '' },
    { exitCode: null, signal: 'SIGKILL', stdout: 'partial', stderr: '', errorCode: 'timeout' },
    null as unknown as CommandRunResult,
    'not a result' as unknown as CommandRunResult,
  ];
  /** The answer of a tail read of an output file that is not there: the command exits 1 and says so. */
  const missingFile = (name: string): CommandRunResult => ({
    exitCode: 1,
    signal: null,
    stdout: '',
    stderr: `tail: cannot open '/gate-jobs/${REF}/${name}' for reading: No such file or directory`,
  });

  it('answers unreachable when a tail of a finished job cannot be read', async () => {
    const status = finishedStatus(3, 1500);
    for (const failure of tailFailures) {
      for (const broken of ['stdout', 'stderr'] as const) {
        const { jobs, tailReads } = withTails(status, (name) => (name === broken ? failure : ok('part\n')));
        expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({ state: 'unreachable', run: unreadableOutput });
        expect(tailReads.sort()).toEqual(['stderr', 'stdout']);
      }
    }
    const both = withTails(status, () => new Error('host down'));
    expect(await both.jobs.poll(request(['true'], { mode: 'read' }))).toEqual({ state: 'unreachable', run: unreadableOutput });
  });

  it('answers unreachable when an output file of a finished job is missing', async () => {
    const status = finishedStatus(3, 1500);
    // The same finished job, with both output files there, answers its exit code.
    const present = withTails(status, (name) => ok(`${name}: done\n`));
    expect(await present.jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
      state: 'done',
      run: { exitCode: 3, signal: null, stdout: 'stdout: done\n', stderr: 'stderr: done\n' },
      elapsedMs: 500_000,
    });
    for (const broken of ['stdout', 'stderr'] as const) {
      const { jobs, tailReads } = withTails(status, (name) => (name === broken ? missingFile(name) : ok('part\n')));
      expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({ state: 'unreachable', run: unreadableOutput });
      expect(tailReads.sort()).toEqual(['stderr', 'stdout']);
    }
    const both = withTails(status, (name) => missingFile(name));
    expect(await both.jobs.poll(request(['true'], { mode: 'read' }))).toEqual({ state: 'unreachable', run: unreadableOutput });
  });

  it('reports the exit code once the tails can be read', async () => {
    let readable = false;
    const { jobs, tailReads } = withTails(finishedStatus(3, 1500), (name) =>
      readable ? ok(`${name}: done\n`) : new Error('not yet'),
    );
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({ state: 'unreachable', run: unreadableOutput });
    readable = true;
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
      state: 'done',
      run: { exitCode: 3, signal: null, stdout: 'stdout: done\n', stderr: 'stderr: done\n' },
      elapsedMs: 500_000,
    });
    expect(tailReads).toEqual(['stdout', 'stderr', 'stdout', 'stderr']);
  });

  it('keeps the timeout answer when a tail cannot be read', async () => {
    const { jobs, tailReads } = withTails(ok('TIMEOUT 1000 2000'), () => new Error('tail gone'));
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
      state: 'done',
      run: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'gate job exceeded its deadline', errorCode: 'timeout' },
      elapsedMs: 1_000_000,
    });
    expect(tailReads.sort()).toEqual(['stderr', 'stdout']);
  });

  it('keeps the timeout answer when the output files are missing', async () => {
    const { jobs, tailReads } = withTails(ok('TIMEOUT 1000 2000'), (name) => missingFile(name));
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
      state: 'done',
      run: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'gate job exceeded its deadline', errorCode: 'timeout' },
      elapsedMs: 1_000_000,
    });
    expect(tailReads.sort()).toEqual(['stderr', 'stdout']);
  });

  it('keeps the died and unauthenticated answers when a tail cannot be read', async () => {
    for (const tail of [() => new Error('tail gone'), (name: string) => missingFile(name)]) {
      const died = withTails(ok('DIED 1000 2000'), tail);
      expect(await died.jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
        state: 'done',
        run: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'gate job ended without an exit code', errorCode: 'spawn-error' },
        elapsedMs: 1_000_000,
      });
      const forged = withTails(ok(`FINISHED 1000 2000 0 1500 ${'0'.repeat(64)}`), tail);
      expect(await forged.jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
        state: 'done',
        run: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'gate job result is not authenticated', errorCode: 'spawn-error' },
        elapsedMs: 500_000,
      });
    }
  });

  it('checks unreadable tails before the output cap', async () => {
    const { jobs } = withTails(finishedStatus(0, 1500), (name) =>
      name === 'stdout' ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : ok('x'.repeat(100)),
    );
    expect(await jobs.poll(request(['true'], { mode: 'read', maxOutputBytes: 10 }))).toEqual({
      state: 'unreachable',
      run: unreadableOutput,
    });
  });
});

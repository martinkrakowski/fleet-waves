// ASYNC-GATE: the detached job helper against a real local shell. A job starts once,
// polls are idempotent, a deadline ends the job, and only a result that carries the
// conductor's per-job MAC is accepted: a forged or unsigned result is never a pass.

import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, gateResultMacValid } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { SshExecutor } from '../SshExecutor.adapter.js';

const REF = 'a'.repeat(24) + '-c0';
const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
/** Only ever reached by a broken job: nothing here is timed, so a slow host just takes longer. */
const WAIT_BOUND_MS = 90_000;

/** Repeats `read` until it answers something other than null; fails with `what` past the bound. */
async function until<T>(what: string, read: () => Promise<T | null> | T | null): Promise<T> {
  const end = Date.now() + WAIT_BOUND_MS;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('DetachedGateJobs', { timeout: 120_000 }, () => {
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
    // This also ends a job still waiting in `untilReleased`.
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  const request = (argv: string[], over: { mode?: 'start' | 'read'; timeoutMs?: number; key?: string; jobRef?: string; runId?: string; maxOutputBytes?: number } = {}) => ({
    ...(over.runId === undefined ? {} : { runId: over.runId }),
    jobRef: over.jobRef ?? REF,
    mode: over.mode ?? ('start' as const),
    key: over.key ?? key,
    timeoutMs: over.timeoutMs ?? 600_000,
    argv,
    maxOutputBytes: over.maxOutputBytes ?? 1_000_000,
  });
  const dirOf = (ref = REF): string => join(root, ref);
  const fileThere = (path: string): Promise<true> => until(path, () => (existsSync(path) ? true : null));
  /** The wrapper's last act is to move its exit file into place, so the job is over once that is there. */
  const ended = (ref = REF): Promise<true> => fileThere(join(dirOf(ref), 'exit'));
  /**
   * Shell text that holds a job until the test calls `release()`. It also ends by itself: once the cleanup has removed
   * the base directory, after a failed assertion too, the command exits here and runs nothing that follows.
   */
  const untilReleased = (): string => `while [ ! -e "${base}/release" ]; do [ -d "${base}" ] || exit 1; sleep 0.05; done`;
  const release = (): void => writeFileSync(join(base, 'release'), '');
  /** Whether a process can still act: one that has ended but is not yet collected by its parent cannot. */
  const canAct = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
    } catch {
      return false;
    }
  };
  /**
   * Waits until no process of this test's jobs is left. A start forks the job before it answers, and from that fork on
   * every process of a job, down to a command that names a file in `base`, carries the `base` path in its arguments.
   * So once none is left, a command that has not run never will.
   */
  const noJobProcessLeft = (): Promise<true> =>
    until('the end of every job process', () => {
      const left = readdirSync('/proc').some((name) => {
        if (!/^\d+$/.test(name)) return false;
        try {
          return readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(base);
        } catch {
          return false;
        }
      });
      return left ? null : true;
    });

  it('returns at once while the job runs, never starts it twice, and collects authenticated output and exit code', async () => {
    const counter = join(base, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; ${untilReleased()}; echo out; echo err >&2; exit 3`];
    // The job cannot end before `release()`, so an answer here is one that did not wait for it.
    const startedAt = Date.now();
    expect((await jobs.poll(request(argv))).state).toBe('running');
    // Not tight on purpose: a busy host takes seconds to run a shell, a start that waits for the held job never answers.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    // A second start is refused (the directory exists), never a second run.
    const again = await jobs.poll(request(argv));
    expect(again.state).toBe('done');
    expect((await jobs.poll(request(argv, { mode: 'read' }))).state).toBe('running');
    release();
    await ended();
    const done = await jobs.poll(request(argv, { mode: 'read' }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBe(3);
      expect(done.run.stdout).toBe('out\n');
      expect(done.run.stderr).toBe('err\n');
    }
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('keeps job state outside any worktree, in a 0700 directory', async () => {
    await jobs.poll(request(['true']));
    expect(readdirSync(root)).toEqual([REF]);
    for (const dir of [root, dirOf()]) expect(statSync(dir).mode & 0o777, dir).toBe(0o700);
    await ended();
  });

  it('a forged exit file is not a pass: the command that writes it still runs, the result fails the MAC', async () => {
    const forgery = `echo "0 9999999999 ${'0'.repeat(64)}" > "${base}/forged" && mv "${base}/forged" "${dirOf()}/exit"`;
    const argv = ['sh', '-c', `${forgery}; ${untilReleased()}; exit 5`];
    expect((await jobs.poll(request(argv))).state).toBe('running');
    // The command is held until `release()`, so the exit file that is there now is the forged one.
    await ended();
    const forged = await jobs.poll(request(argv, { mode: 'read' }));
    expect(forged.state).toBe('done');
    if (forged.state === 'done') {
      expect(forged.run.exitCode).toBeNull();
      expect(forged.run.error).toMatch(/not authenticated/);
    }
    release();
    const code = await until('the genuine result', async () => {
      const read = await jobs.poll(request(argv, { mode: 'read' }));
      return read.state === 'done' ? read.run.exitCode : null;
    });
    expect(code).toBe(5);
  });

  it('a result signed with another key is not a pass', async () => {
    const argv = ['sh', '-c', 'exit 0'];
    await jobs.poll(request(argv));
    await ended();
    const wrong = await jobs.poll(request(argv, { mode: 'read', key: randomBytes(32).toString('hex') }));
    expect(wrong.state === 'done' && wrong.run.exitCode).toBeNull();
    const right = await jobs.poll(request(argv, { mode: 'read' }));
    expect(right.state === 'done' && right.run.exitCode).toBe(0);
  });

  it('a job directory that already exists is refused, the command never runs, and nothing reads as passed', async () => {
    const ran = join(base, 'ran');
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'meta'), '1 2\n');
    writeFileSync(join(dirOf(), 'exit'), `0 3 ${'0'.repeat(64)}\n`);
    const started = await jobs.poll(request(['sh', '-c', `touch "${ran}"`]));
    expect(started.state === 'done' && started.run.exitCode).toBeNull();
    const read = await jobs.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(read.state === 'done' && read.run.exitCode).toBeNull();
    await noJobProcessLeft();
    expect(readdirSync(base)).not.toContain('ran');
  });

  const RUN = 'c'.repeat(64);

  it('an existing directory whose meta carries THIS run id is re-attached and polled, never started twice (H30)', async () => {
    const counter = join(base, 'starts');
    const argv = ['sh', '-c', `echo x >> "${counter}"; ${untilReleased()}; exit 4`];
    expect((await jobs.poll(request(argv, { runId: RUN }))).state).toBe('running');
    // The conductor lost its record and starts again under the same run: it re-attaches.
    const again = await jobs.poll(request(argv, { runId: RUN, key: randomBytes(32).toString('hex') }));
    expect(again.state).toBe('running');
    release();
    await ended();
    const done = await jobs.poll(request(argv, { runId: RUN, key: randomBytes(32).toString('hex') }));
    // The original key is gone, so the finished result is not authenticated: unknown, never a pass.
    expect(done.state).toBe('done');
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
    expect(done.state === 'done' && done.run.error).toMatch(/not authenticated/);
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('a foreign pre-existing directory stays refused even when a run id is given (H30)', async () => {
    const ran = join(base, 'ran');
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'meta'), `1 2 ${'d'.repeat(64)}\n`);
    const started = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { runId: RUN }));
    expect(started.state === 'done' && started.run.error).toMatch(/already exists/);
    mkdirSync(dirOf('b'.repeat(24) + '-c0'), { recursive: true });
    const noMeta = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { runId: RUN, jobRef: 'b'.repeat(24) + '-c0' }));
    expect(noMeta.state === 'done' && noMeta.run.error).toMatch(/already exists/);
    await noJobProcessLeft();
    expect(readdirSync(base)).not.toContain('ran');
  });

  it('a same-run start that finds the directory before its meta is written waits for the meta and re-attaches (H30)', async () => {
    mkdirSync(dirOf(), { recursive: true });
    // The start's own wait calls `sleep`; this one writes the meta, so it appears only once the start is waiting for it.
    const bin = join(base, 'bin');
    mkdirSync(bin);
    const now = Math.floor(Date.now() / 1000);
    const meta = join(dirOf(), 'meta');
    writeFileSync(join(bin, 'sleep'), `#!/bin/sh\necho "${now} ${now + 600} ${RUN}" > "${meta}.tmp" && mv "${meta}.tmp" "${meta}"\n`);
    chmodSync(join(bin, 'sleep'), 0o755);
    const local = new LocalExecutor();
    const waiting = new DetachedGateJobs(
      { run: (argv, options) => local.run(argv, { ...options, env: { PATH: bin + ':' + (process.env.PATH ?? '') } }) },
      { root, ptraceScopeFile: ptrace },
    );
    const result = await waiting.poll(request(['sh', '-c', 'true'], { runId: RUN }));
    expect(existsSync(meta)).toBe(true);
    // Not refused as foreign: the job has no pid yet, so it reads as running.
    expect(result.state).toBe('running');
  });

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
    await ended();
    const done = await shadowed.poll(request(argv, { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBe(0);
    expect(readdirSync(base)).not.toContain('shadow-used');
  });

  it('kills a hung job at its deadline and reports the typed timeout, even when nobody polls', async () => {
    const sentinel = join(base, 'survived');
    const pidFile = join(base, 'command-pid');
    const argv = ['sh', '-c', `echo $$ > "${pidFile}"; ${untilReleased()}; touch "${sentinel}"`];
    // A slow host may reach the deadline before the command has recorded its pid: start again with a longer one.
    let timeoutMs = 1000;
    let attempt = 0;
    const pid = await until('a command that recorded its pid before the deadline', async () => {
      const jobRef = `${'a'.repeat(24)}-c${attempt}`;
      expect((await jobs.poll(request(argv, { timeoutMs, jobRef }))).state).toBe('running');
      // Nobody polls and nobody releases the command: only the job's own deadline can end it.
      await ended(jobRef);
      const recorded = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : '';
      if (/^\d+$/.test(recorded)) return Number(recorded);
      timeoutMs *= 2;
      attempt += 1;
      return null;
    });
    release();
    await until('the end of the command itself', () => (canAct(pid) ? null : true));
    expect(readdirSync(base)).not.toContain('survived');
    const jobRef = `${'a'.repeat(24)}-c${attempt}`;
    const done = await jobs.poll(request(argv, { mode: 'read', timeoutMs, jobRef }));
    expect(done.state === 'done' && done.run.errorCode).toBe('timeout');
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('timeout');
      expect(done.run.error).toBe('gate job exceeded its deadline');
    }
  });

  it('reports a job killed without an exit code as died, never as a pass', async () => {
    const argv = ['sh', '-c', `touch "${base}/started"; ${untilReleased()}`];
    await jobs.poll(request(argv));
    await fileThere(join(base, 'started'));
    const pid = readFileSync(join(dirOf(), 'pid'), 'utf8').trim();
    process.kill(-Number(pid), 'SIGKILL');
    const done = await until('the killed job read as ended', async () => {
      const read = await jobs.poll(request(argv, { mode: 'read' }));
      return read.state === 'done' ? read : null;
    });
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('spawn-error');
      expect(done.run.error).toBe('gate job ended without an exit code');
    }
  });

  it('refuses a FINISHED result with an empty or invalid MAC as unauthenticated', async () => {
    const argv = ['sh', '-c', 'exit 0'];
    await jobs.poll(request(argv));
    // Wait until the wrapper has written its own exit file, so it cannot overwrite the forgery.
    await ended();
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
  });

  it('refuses a job whose output exceeds maxOutputBytes with max-buffer', async () => {
    const argv = ['sh', '-c', "head -c 2000 /dev/zero | tr '\\0' x; exit 0"];
    await jobs.poll(request(argv, { maxOutputBytes: 100 }));
    await ended();
    const done = await jobs.poll(request(argv, { mode: 'read', maxOutputBytes: 100 }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('max-buffer');
      expect(done.run.error).toBe('gate job output exceeded its cap');
    }
  });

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
    await ended();
    await noJobProcessLeft();
    expect(readdirSync(base)).not.toContain('ran');
    const done = await broken.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
  });

  it('refuses to run the command when ptrace_scope is 0 or unreadable (fail closed)', async () => {
    const ran = join(base, 'ran');
    writeFileSync(ptrace, '0\n');
    await jobs.poll(request(['sh', '-c', `touch "${ran}"`]));
    await ended();
    await noJobProcessLeft();
    expect(readdirSync(base)).not.toContain('ran');
    const done = await jobs.poll(request(['sh', '-c', 'true'], { mode: 'read' }));
    expect(done.state === 'done' && done.run.exitCode).toBeNull();
  });

  it('treats a journalled job whose directory is gone as lost and starts nothing', async () => {
    const ran = join(base, 'ran');
    const done = await jobs.poll(request(['sh', '-c', `touch "${ran}"`], { mode: 'read' }));
    expect(done.state).toBe('done');
    if (done.state === 'done') {
      expect(done.run.exitCode).toBeNull();
      expect(done.run.errorCode).toBe('spawn-error');
      expect(done.run.error).toBe('gate job record is gone from the host');
    }
    await noJobProcessLeft();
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
  const withTails = (
    status: CommandRunResult,
    tailOf: (name: string) => CommandRunResult | Error,
    sizes: CommandRunResult | Error = new Error('sizes not expected'),
  ) => {
    const tailReads: string[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        if (argv[3] === 'fleet-gate-poll') return status;
        if (argv[3] === 'fleet-gate-sizes') {
          if (sizes instanceof Error) throw sizes;
          return sizes;
        }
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
    // No exit code, and nothing that says why.
    { exitCode: null, signal: null, stdout: 'partial', stderr: '' },
    null as unknown as CommandRunResult,
    'not a result' as unknown as CommandRunResult,
  ];
  /** A finished job, with `failure` as the answer of either tail read, is read again later. */
  const expectUnreachable = async (failure: CommandRunResult): Promise<void> => {
    for (const broken of ['stdout', 'stderr'] as const) {
      const { jobs } = withTails(finishedStatus(3, 1500), (name) => (name === broken ? failure : ok('part\n')));
      const answer = await jobs.poll(request(['true'], { mode: 'read' }));
      expect(answer, `${broken}: ${JSON.stringify(failure)}`).toEqual({ state: 'unreachable', run: unreadableOutput });
    }
  };
  /** A finished job, with `failure` as the answer of either tail read, is decided at once and is no pass. */
  const expectOverrun = async (failure: CommandRunResult): Promise<void> => {
    for (const broken of ['stdout', 'stderr'] as const) {
      const { jobs } = withTails(finishedStatus(0, 1500), (name) => (name === broken ? failure : ok('part\n')));
      expect(await jobs.poll(request(['true'], { mode: 'read' })), broken).toEqual({
        state: 'done',
        run: {
          exitCode: null,
          signal: null,
          stdout: broken === 'stdout' ? '' : 'part\n',
          stderr: broken === 'stderr' ? '' : 'part\n',
          error: 'gate job output exceeded its cap',
          errorCode: 'max-buffer',
        },
        elapsedMs: 500_000,
      });
    }
  };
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

  it('answers unreachable for a failed tail of the local executor, and max-buffer for an overrun', async () => {
    const local = new LocalExecutor();
    const none = { exitCode: null, signal: null, stdout: '', stderr: '' };
    const failures: readonly (readonly [CommandRunResult, object])[] = [
      [await local.run([]), { ...none, error: expect.any(String) }],
      [await local.run([join(base, 'no-such-command')]), { ...none, error: expect.any(String), errorCode: 'spawn-error' }],
      [await local.run(['tail\0']), { ...none, error: expect.any(String), errorCode: 'spawn-error' }],
      // The command never ends by itself, so the smallest limit is always reached.
      [
        await local.run(['tail', '-f', '/dev/null'], { timeoutMs: 1, killProcessTree: false }),
        { ...none, signal: expect.any(String), error: expect.any(String), errorCode: 'timeout' },
      ],
      // A tail killed from outside, and one that fails: no error is set, only the signal or the exit code tells.
      [await local.run(['sh', '-c', 'echo part; kill -s KILL $$']), { ...none, signal: 'SIGKILL', stdout: 'part\n' }],
      [await local.run(['tail', '--', join(base, 'missing')]), { ...none, exitCode: 1, stderr: expect.any(String) }],
    ];
    for (const [failure, shape] of failures) {
      expect(failure).toEqual(shape);
      await expectUnreachable(failure);
    }
    // An overrun would only repeat, so it is final.
    const overrun = await local.run(['sh', '-c', 'echo more than the cap'], { maxBufferBytes: 4 });
    expect(overrun).toEqual({
      ...none,
      signal: 'SIGKILL',
      error: expect.any(String),
      errorCode: 'max-buffer',
      commandEnded: true,
    });
    await expectOverrun(overrun);
  });

  it('answers unreachable for a failed tail of the ssh executor, and max-buffer for an overrun', async () => {
    // A stand-in for the ssh client, so nothing leaves this host.
    const bin = join(base, 'bin');
    mkdirSync(bin);
    const ssh = (script: string, options: CommandRunOptions = {}): Promise<CommandRunResult> => {
      writeFileSync(join(bin, 'ssh'), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, 'ssh'), 0o755);
      return new SshExecutor({ host: 'gate' }).run(['tail'], { ...options, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } });
    };
    const none = { exitCode: null, signal: null, stdout: '', stderr: '' };
    const failures: readonly (readonly [CommandRunResult, object])[] = [
      // Refused before anything is spawned: an error without a code.
      [await new SshExecutor({ host: '-bad' }).run(['tail']), { ...none, error: expect.any(String) }],
      [await new SshExecutor({ host: 'gate' }).run([]), { ...none, error: expect.any(String) }],
      [await new SshExecutor({ host: 'gate' }).run(['tail\0']), { ...none, error: expect.any(String) }],
      [
        await new SshExecutor({ host: 'gate' }).run(['tail'], { env: { PATH: join(base, 'empty') } }),
        { ...none, error: expect.any(String), errorCode: 'spawn-error' },
      ],
      [await ssh('echo lost >&2; exit 255'), { ...none, exitCode: 255, stderr: 'lost\n' }],
      [await ssh('kill -s KILL $$'), { ...none, signal: 'SIGKILL' }],
      [
        await ssh('exec tail -f /dev/null', { timeoutMs: 1 }),
        { ...none, signal: expect.any(String), error: expect.any(String), errorCode: 'timeout' },
      ],
    ];
    for (const [failure, shape] of failures) {
      expect(failure).toEqual(shape);
      await expectUnreachable(failure);
    }
    // An overrun would only repeat, so it is final.
    const overrun = await ssh('echo more than the cap', { maxBufferBytes: 4 });
    expect(overrun).toEqual({ ...none, signal: 'SIGKILL', error: expect.any(String), errorCode: 'max-buffer' });
    await expectOverrun(overrun);
  });

  it('answers unreachable when a tail exits zero but its result carries an error, an error code or a signal', async () => {
    const failures: readonly Partial<CommandRunResult>[] = [
      { error: 'could not be spawned' },
      { error: '' },
      { errorCode: 'spawn-error' },
      { errorCode: 'timeout' },
      { signal: 'SIGTERM' },
    ];
    for (const failure of failures) {
      for (const stdout of ['', 'part\n']) await expectUnreachable({ ...ok(stdout), ...failure });
    }
  });

  it('answers max-buffer at once when a tail read overran, also when the other tail cannot be read', async () => {
    for (const exitCode of [null, 0]) await expectOverrun({ ...ok('part\n'), exitCode, errorCode: 'max-buffer' });
    const { jobs } = withTails(finishedStatus(3, 1500), (name) =>
      name === 'stdout' ? { ...ok(''), exitCode: null, errorCode: 'max-buffer' } : new Error('gone'),
    );
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toMatchObject({ state: 'done', run: { exitCode: null, errorCode: 'max-buffer' } });
  });

  /** Bytes of which none is part of valid UTF-8, so each one is decoded to a replacement character. */
  const invalidBytes = (count: number): Buffer => randomBytes(count).map((byte) => 0x80 | (byte & 0x3f)) as Buffer;
  /** Runs a passing job that writes `out` and `err`, and reads it once it has ended. */
  const pollOutputOf = async (out: Buffer, err: Buffer, maxOutputBytes: number) => {
    writeFileSync(join(base, 'out'), out);
    writeFileSync(join(base, 'err'), err);
    const argv = ['sh', '-c', `cat "${base}/out"; cat "${base}/err" >&2`];
    expect((await jobs.poll(request(argv, { maxOutputBytes }))).state).toBe('running');
    await ended();
    return jobs.poll(request(argv, { mode: 'read', maxOutputBytes }));
  };

  it('settles a passing job with exit 0 when its output ends in 3000 bytes that are not UTF-8', async () => {
    const out = Buffer.concat([Buffer.from('passed\n'), invalidBytes(3000)]);
    // The output is exactly at the cap, and three times as long once decoded.
    expect(await pollOutputOf(out, Buffer.alloc(0), out.length)).toMatchObject({
      state: 'done',
      run: { exitCode: 0, signal: null, stdout: out.toString('utf8').slice(-out.length), stderr: '' },
    });
  });

  it('counts the bytes both output files hold, not the decoded text, against the cap', async () => {
    const [out, err] = [invalidBytes(3000), invalidBytes(500)];
    const over = await pollOutputOf(out, err, 3499);
    expect(over).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job output exceeded its cap', errorCode: 'max-buffer' },
    });
    const read = await jobs.poll(request(['true'], { mode: 'read', maxOutputBytes: 3500 }));
    expect(read).toMatchObject({ state: 'done', run: { exitCode: 0 } });
    expect(read.state === 'done' && read.run.error).toBeUndefined();
  });

  it('answers unreachable when the sizes it needs cannot be read', async () => {
    const text = '\uFFFD'.repeat(4);
    const poll = (sizes: CommandRunResult | Error) =>
      withTails(finishedStatus(0, 1500), (name) => ok(name === 'stdout' ? text : ''), sizes).jobs.poll(
        request(['true'], { mode: 'read', maxOutputBytes: 10 }),
      );
    expect(await poll(ok('4\n0\n'))).toMatchObject({ state: 'done', run: { exitCode: 0, stdout: text } });
    const unread = [new Error('gone'), ok(''), ok('4\n'), ok('four 0\n'), { ...ok('4\n0\n'), exitCode: 1 }, { ...ok('4\n0\n'), error: 'x' }];
    for (const sizes of unread) expect(await poll(sizes)).toEqual({ state: 'unreachable', run: unreadableOutput });
  });

  it('answers unreachable when a tail exits zero without any output text', async () => {
    for (const stdout of [undefined, null, 7, ['part']]) {
      await expectUnreachable({ ...ok(''), stdout } as unknown as CommandRunResult);
    }
  });

  it('reports the exit code of a finished job that wrote nothing', async () => {
    const { jobs } = withTails(finishedStatus(3, 1500), () => ok(''));
    expect(await jobs.poll(request(['true'], { mode: 'read' }))).toEqual({
      state: 'done',
      run: { exitCode: 3, signal: null, stdout: '', stderr: '' },
      elapsedMs: 500_000,
    });
  });

  it('keeps the output cap answer when both tails can be read', async () => {
    const { jobs } = withTails(finishedStatus(0, 1500), (name) => ok(name === 'stdout' ? 'x'.repeat(11) : ''));
    expect(await jobs.poll(request(['true'], { mode: 'read', maxOutputBytes: 10 }))).toEqual({
      state: 'done',
      run: { exitCode: null, signal: null, stdout: 'x'.repeat(10), stderr: '', error: 'gate job output exceeded its cap', errorCode: 'max-buffer' },
      elapsedMs: 500_000,
    });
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

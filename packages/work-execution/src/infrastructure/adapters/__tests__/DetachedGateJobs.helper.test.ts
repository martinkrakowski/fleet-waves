// A job read as died is read again before that is accepted, and a runner's error text is shown sanitised.

import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { sanitiseRunnerError } from '../GatePredicateAdapter.adapter.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';

const REF = 'a'.repeat(24) + '-c0';
const KEY = randomBytes(32).toString('hex');
const request = { jobRef: REF, mode: 'read' as const, key: KEY, timeoutMs: 60_000, argv: ['true'], maxOutputBytes: 100 };

const mac = (code: number, ended: number): string => createHmac('sha256', KEY).update(`${REF}|${code}|${ended}`).digest('hex');
const DIED = 'DIED 1000 2000';
const finished = (seal = mac(0, 1500)): string => `FINISHED 1000 2000 0 1500 ${seal}`;
const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

type Answer = string | CommandRunResult | Error;

/** An executor that answers each status poll with the next entry (the last one repeats) and each tail read with `tail`. */
function scripted(polls: readonly Answer[], tail: Answer = '') {
  const seen: { polls: number; modes: string[] } = { polls: 0, modes: [] };
  const executor = {
    run: async (argv: readonly string[]): Promise<CommandRunResult> => {
      const isPoll = argv[3] === 'fleet-gate-poll';
      const answer = isPoll ? polls[Math.min(seen.polls, polls.length - 1)]! : tail;
      if (isPoll) {
        seen.polls += 1;
        seen.modes.push(argv[6]!);
      }
      if (answer instanceof Error) throw answer;
      return typeof answer === 'string' ? ok(answer) : answer;
    },
  } as unknown as CommandExecutorPort;
  const jobs = new DetachedGateJobs(executor, { diedRetryDelayMs: 0 });
  return { jobs, seen, executor };
}

const died = {
  state: 'done',
  run: { exitCode: null, error: 'gate job ended without an exit code', errorCode: 'spawn-error' },
  elapsedMs: 1_000_000,
};

describe('a job read as died', () => {
  it('returns exitCode 0 when a DIED poll resolves to FINISHED with valid MAC on retry', async () => {
    const { jobs, seen } = scripted([DIED, DIED, finished()]);
    expect(await jobs.poll(request)).toMatchObject({ state: 'done', run: { exitCode: 0 }, elapsedMs: 500_000 });
    expect(seen.polls).toBe(3);
  });

  it('reads again in read mode after a start that found the job died', async () => {
    const { jobs, seen } = scripted([DIED, finished()]);
    expect(await jobs.poll({ ...request, mode: 'start' })).toMatchObject({ state: 'done', run: { exitCode: 0 } });
    expect(seen.modes).toEqual(['start', 'read']);
  });

  it('returns the running or lost status that a re-read reports', async () => {
    expect(await scripted([DIED, 'RUNNING 1000 2000']).jobs.poll(request)).toEqual({
      state: 'running',
      startedAtMs: 1_000_000,
      deadlineMs: 2_000_000,
    });
    expect(await scripted([DIED, 'LOST']).jobs.poll(request)).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job record is gone from the host' },
    });
  });

  it('stays done with null exit code when DIED persists past the retry window', async () => {
    const persistent = scripted([DIED]);
    expect(await persistent.jobs.poll(request)).toMatchObject(died);
    expect(persistent.seen.polls).toBe(4);
    for (const failed of ['', 'junk', new Error('gone')]) {
      const s = scripted([DIED, failed, finished()]);
      expect(await s.jobs.poll(request)).toMatchObject(died);
      expect(s.seen.polls).toBe(2);
    }
  });

  it('keeps the number of re-reads within its bounds', async () => {
    for (const [configured, polls] of [[0, 1], [2.9, 3], [99, 11], [-1, 1], [Number.NaN, 4]] as const) {
      const s = scripted([DIED]);
      await new DetachedGateJobs(s.executor, { diedRetryCount: configured, diedRetryDelayMs: 0 }).poll(request);
      expect(s.seen.polls).toBe(polls);
    }
  });

  it('reads a job the host verb reported as died again over the verb', async () => {
    const states = ['DIED', 'FINISHED'];
    const executor = new HostdExecutor({ host: 'runner', mode: 'on' });
    let calls = 0;
    executor.verb = (async () => {
      const state = states[Math.min(calls++, 1)]!;
      const result = { state, start: 1000, deadline: 2000, code: null, ended: null, mac: null };
      return { ok: true, result: state === 'DIED' ? result : { ...result, code: 0, ended: 1500, mac: mac(0, 1500) } };
    }) as unknown as HostdExecutor['verb'];
    const ssh: string[] = [];
    executor.run = (async (argv: readonly string[]) => {
      ssh.push(argv[3]!);
      return ok('');
    }) as unknown as HostdExecutor['run'];
    const jobs = new DetachedGateJobs(executor, { diedRetryDelayMs: 0 });
    expect(await jobs.poll(request)).toMatchObject({ state: 'done', run: { exitCode: 0 } });
    expect(calls).toBe(2);
    expect(ssh).not.toContain('fleet-gate-poll');
  });

  it('stays on ssh and notes one fallback when the verb fails, at the first read or a later one', async () => {
    const answer = { state: 'DIED', start: 1000, deadline: 2000, code: null, ended: null, mac: null };
    const down = { ok: false, kind: 'transport', reason: 'down' };
    const died = { ok: true, result: answer };
    for (const [verbAnswers, sshAnswers, verbCalls] of [
      [[down], [DIED, DIED, finished()], 1],
      [[died, down], [DIED, finished()], 2],
    ] as const) {
      const executor = new HostdExecutor({ host: 'runner', mode: 'on' });
      let calls = 0;
      executor.verb = (async () => verbAnswers[Math.min(calls++, verbAnswers.length - 1)]) as unknown as HostdExecutor['verb'];
      let reads = 0;
      executor.run = (async (argv: readonly string[]) =>
        ok(argv[3] === 'fleet-gate-poll' ? sshAnswers[reads++]! : '')) as unknown as HostdExecutor['run'];
      const jobs = new DetachedGateJobs(executor, { diedRetryDelayMs: 0 });
      const { result, timing } = await new PassPhaseRecorder(() => 0).measure(() => jobs.poll(request));
      expect(result).toMatchObject({ state: 'done', run: { exitCode: 0 } });
      expect(calls).toBe(verbCalls);
      expect(reads).toBe(sshAnswers.length);
      expect(timing?.phases.find((phase) => phase.phase === 'decide')?.verbFallbacks).toBe(1);
    }
  });

  /** One host read of a job whose process is gone, with `stub` shell functions put before the script. */
  async function readOnHost(marks: readonly string[], stub: (dir: string) => string) {
    const root = mkdtempSync(join(tmpdir(), 'gate-died-'));
    try {
      const dir = join(root, REF);
      mkdirSync(dir);
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(join(dir, 'meta'), `${now} ${now + 600} \n`);
      // No process has this id: it is above the kernel's largest.
      writeFileSync(join(dir, 'pid'), '999999999\n');
      writeFileSync(join(dir, 'stdout'), '');
      writeFileSync(join(dir, 'stderr'), '');
      writeFileSync(join(dir, 'later'), `0 ${now} ${mac(0, now)}\n`);
      for (const mark of marks) writeFileSync(join(dir, mark), `0 ${now} ${mac(0, now)}\n`);
      const local = new LocalExecutor();
      // The script's own commands change the files, so the test does not depend on timing.
      const executor = {
        run: (argv: readonly string[], options: Parameters<CommandExecutorPort['run']>[1]) =>
          local.run(
            argv[3] === 'fleet-gate-poll'
              ? [argv[0]!, argv[1]!, `${stub(dir)}\n${argv[2]!}`, ...argv.slice(3)]
              : [...argv],
            options,
          ),
      } as unknown as CommandExecutorPort;
      const jobs = new DetachedGateJobs(executor, { root, diedRetryCount: 0 });
      return await jobs.poll(request);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const overdue = { state: 'done', run: { exitCode: null, errorCode: 'timeout' } };
  const later = (dir: string): string => `mv "${dir}/later" "${dir}/exit"`;

  it('looks for the exit file once more on the host before reporting the job died', async () => {
    const read = await readOnHost([], (dir) => `sleep() { ${later(dir)}; }`);
    expect(read).toMatchObject({ state: 'done', run: { exitCode: 0 } });
  });

  it('reports the deadline when the deadline mark appears during the wait on the host', async () => {
    const read = await readOnHost([], (dir) => `sleep() { : > "${dir}/timed-out"; ${later(dir)}; }`);
    expect(read).toMatchObject(overdue);
  });

  it('reports the deadline for a job that has both marks', async () => {
    expect(await readOnHost(['timed-out', 'exit'], () => '')).toMatchObject(overdue);
    // Both written while the script checks whether the process is alive.
    const raced = await readOnHost([], (dir) => `kill() { : > "${dir}/timed-out"; ${later(dir)}; return 1; }`);
    expect(raced).toMatchObject(overdue);
  });

  it('waits between reads for the configured time, at most two seconds', async () => {
    vi.useFakeTimers();
    try {
      for (const [configured, wait] of [[undefined, 250], [700, 700], [99_999, 2000]] as const) {
        const s = scripted([DIED, finished()]);
        const options = configured === undefined ? {} : { diedRetryDelayMs: configured };
        const polled = new DetachedGateJobs(s.executor, options).poll(request);
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(s.seen.polls).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(s.seen.polls).toBe(2);
        await polled;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on the re-reads after five seconds when one hangs, and gives each that long on the executor', async () => {
    vi.useFakeTimers();
    try {
      const timeouts: (number | undefined)[] = [];
      let polls = 0;
      const executor = {
        run: (argv: readonly string[], options: { timeoutMs?: number }): Promise<CommandRunResult> => {
          if (argv[3] !== 'fleet-gate-poll') return Promise.resolve(ok(''));
          timeouts.push(options.timeoutMs);
          polls += 1;
          return polls === 1 ? Promise.resolve(ok(DIED)) : new Promise(() => {});
        },
      } as unknown as CommandExecutorPort;
      let answer: unknown;
      const polled = new DetachedGateJobs(executor).poll(request).then((value) => (answer = value));
      await vi.advanceTimersByTimeAsync(4999);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toMatchObject(died);
      expect(timeouts).toEqual([60_000, 5000]);
      await polled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts no further read once the five seconds have passed', async () => {
    vi.useFakeTimers();
    try {
      const s = scripted([DIED]);
      const polled = new DetachedGateJobs(s.executor, { diedRetryCount: 10, diedRetryDelayMs: 2000 }).poll(request);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await polled).toMatchObject(died);
      expect(s.seen.polls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('refused reads', () => {
  it('returns unreachable when poll command fails or emits empty output', async () => {
    const failures: Answer[] = [
      { exitCode: 1, signal: null, stdout: DIED, stderr: '' },
      { exitCode: 0, signal: null, stdout: DIED, stderr: '', error: 'broken' },
      '',
      'DIED soon later',
      new Error('gone'),
    ];
    for (const failure of failures) {
      expect((await scripted([failure]).jobs.poll(request)).state).toBe('unreachable');
    }
  });

  it('answers unreachable when a tail read fails or throws', async () => {
    const tails: readonly Answer[] = [
      new Error('gone'),
      { exitCode: 1, signal: null, stdout: 'partial', stderr: '' },
      // A tail of an output file that is not there: the command exits 1 and says so.
      { exitCode: 1, signal: null, stdout: '', stderr: `tail: cannot open '/gate-jobs/${REF}/stdout' for reading: No such file or directory` },
    ];
    for (const tail of tails) {
      expect(await scripted([finished()], tail).jobs.poll(request)).toEqual({
        state: 'unreachable',
        run: {
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          error: 'gate job output could not be read',
          errorCode: 'spawn-error',
        },
      });
    }
  });

  it('refuses FINISHED result when MAC verification fails', async () => {
    expect(await scripted([DIED, finished('0'.repeat(64))]).jobs.poll(request)).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job result is not authenticated', errorCode: 'spawn-error' },
    });
  });

  it('maps TIMEOUT to timeout errorCode and null exitCode', async () => {
    expect(await scripted([DIED, 'TIMEOUT 1000 2000']).jobs.poll(request)).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job exceeded its deadline', errorCode: 'timeout' },
    });
  });

  it('maps output overrun to max-buffer errorCode and null exitCode', async () => {
    expect(await scripted([finished()], 'x'.repeat(101)).jobs.poll(request)).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job output exceeded its cap', errorCode: 'max-buffer' },
    });
  });
});

describe('sanitiseRunnerError', () => {
  const shown = (error: string): string => sanitiseRunnerError(error, '/lanes/w1');

  it('replaces the worktree path only where a path begins', () => {
    for (const [before, after] of [['', ''], ['in ', ''], ['(', ')'], ["'", "'"], ['cwd=', '']] as const) {
      expect(shown(`${before}/lanes/w1/src/a.ts${after}`)).toBe(`${before}<worktree>${after}`);
    }
    expect(shown('prefix/lanes/w1/src/a.ts')).toBe('<path>');
  });

  it('withholds a known shape that is split by a character dropped later', () => {
    const [head, tail] = ['ghp_A1b2C3d4E5f6G7h8', 'I9j0K1l2M3n4O5p6Q7r8'];
    for (const mark of ['\u200b', '`']) {
      expect(shown(`refused ${head}${mark}${tail}`)).toBe('detail withheld: secret-shaped text');
    }
  });

  it('keeps printable ASCII only', () => {
    expect(shown('a\u0085b\u009bc\u202ed\u200be\u00e9f')).toBe('a b c d e f');
  });

  it('withholds the value behind a private-sounding name', () => {
    for (const name of ['API_KEY', 'token', 'Secret', 'PASSWORD', 'db_pwd', 'auth', 'credential', 'session-id']) {
      expect(shown(`got ${name}=hunter2 back`)).toBe(`got ${name}=<withheld> back`);
      expect(shown(`got ${name}: hunter2 back`)).toBe(`got ${name}: <withheld> back`);
    }
    expect(shown('pwd="two words" left')).toBe('pwd=<withheld> left');
    expect(shown("secret='two words' left")).toBe('secret=<withheld> left');
    expect(shown('{"token": "two words"}')).toBe('{"token": <withheld>}');
    expect(shown('Authorization: Bearer abc.def failed')).toBe('Authorization: <withheld> failed');
    expect(shown('error: token=hunter2')).toBe('error: token=<withheld>');
    expect(shown('Cookie: a=1; b=2')).toBe('Cookie: <withheld>');
    expect(shown('status=hunter2')).toBe('status=hunter2');
  });

  it('replaces a long run of letters and digits and leaves other long words', () => {
    expect(shown('id abcdefghij0123456789 gone')).toBe('id <redacted> gone');
    expect(shown('id abcdefghij012345678 gone')).toBe('id abcdefghij012345678 gone');
    expect(shown('abcdefghij`0123456789')).toBe('<redacted>');
    expect(shown('internationalisation-of-messages')).toBe('internationalisation-of-messages');
  });

  it('replaces user at host forms and Windows paths', () => {
    expect(shown('ssh deploy@build.internal refused')).toBe('ssh <user-host> refused');
    expect(shown('https://me:pw@host.example/x')).toBe('https:<path>');
    expect(shown('me:pw@host.example denied')).toBe('<user-host> denied');
    expect(shown(String.raw`open C:\Users\me\a.txt failed`)).toBe('open <path> failed');
    expect(shown(String.raw`open \\server\share\a failed`)).toBe('open <path> failed');
  });

  it('drops backticks and at signs', () => {
    expect(shown('run `ssh` from @ here')).toBe('run ssh from  here');
  });

  it('sanitiseRunnerError redacts paths, withholds secrets, and refuses non-strings', () => {
    const at = (error: unknown): string => sanitiseRunnerError(error, '/lanes/w1/');
    for (const value of [null, undefined, 7, ['a'], { length: 1 }, '', ' \n\t ']) {
      expect(at(value)).toBe('');
    }
    expect(at('cannot open /lanes/w1/src/a.ts: denied')).toBe('cannot open <worktree>: denied');
    expect(at('in /lanes/w1')).toBe('in <worktree>');
    expect(at('in /lanes/w10/a')).toBe('in <path>');
    expect(at('open /home/u/x failed')).toBe('open <path> failed');
    expect(at('at //etc//hosts and file:///home/u')).toBe('at <path> and file:<path>');
    expect(at('load src/lib/a.ts (/usr)')).toBe('load <path> (<path>)');
    expect(at('a\u0000b\r\n\u007fc')).toBe('a b c');
    expect(sanitiseRunnerError('at /a+b/(c)/d', '/a+b/(c)')).toBe('at <worktree>');
    const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    const slashed = ['-----BEGIN', 'PRIVATE KEY----- ab/cd'].join(' ');
    for (const value of [`token ${secret}`, `key ${slashed}`, `${'x '.repeat(1500)}${secret}`]) {
      expect(at(value)).toBe('detail withheld: secret-shaped text');
    }
    expect(at('y'.repeat(5000))).toHaveLength(300);
    expect(at('timed out')).toBe('timed out');
    expect(at('spawn ssh ENOENT')).toBe('spawn ssh ENOENT');
    expect(at('a/b '.repeat(200))).toHaveLength(300);
  });
});

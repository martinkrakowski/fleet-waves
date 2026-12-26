// A job read as died is read again before that is accepted, and a runner's error text is shown sanitised.

import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { sanitiseRunnerError } from '../GatePredicateAdapter.adapter.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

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

  it('looks for the exit file once more on the host before reporting the job died', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gate-died-'));
    try {
      const dir = join(root, REF);
      mkdirSync(dir);
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(join(dir, 'meta'), `${now} ${now + 600} \n`);
      // No process has this id: it is above the kernel's largest.
      writeFileSync(join(dir, 'pid'), '999999999\n');
      writeFileSync(join(dir, 'later'), `0 ${now} ${mac(0, now)}\n`);
      const local = new LocalExecutor();
      // The script's own wait is what makes the exit file appear, so the test does not depend on timing.
      const executor = {
        run: (argv: readonly string[], options: Parameters<CommandExecutorPort['run']>[1]) =>
          local.run(
            argv[3] === 'fleet-gate-poll'
              ? [argv[0]!, argv[1]!, `sleep() { mv "${dir}/later" "${dir}/exit"; }\n${argv[2]!}`, ...argv.slice(3)]
              : [...argv],
            options,
          ),
      } as unknown as CommandExecutorPort;
      const jobs = new DetachedGateJobs(executor, { root, diedRetryCount: 0 });
      expect(await jobs.poll(request)).toMatchObject({ state: 'done', run: { exitCode: 0 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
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

  it('returns empty tails when tail read fails or throws', async () => {
    for (const tail of [new Error('gone'), { exitCode: 1, signal: null, stdout: 'partial', stderr: '' }]) {
      expect(await scripted([finished()], tail).jobs.poll(request)).toMatchObject({ run: { exitCode: 0, stdout: '', stderr: '' } });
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
    expect(at('a/b '.repeat(200))).toHaveLength(300);
  });
});

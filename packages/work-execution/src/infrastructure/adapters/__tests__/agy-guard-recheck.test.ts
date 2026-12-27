// The bounded re-check before a run: only a sole left lane process is waited for, and never taken as clean.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { StartRunnerSessionRequest } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import { AgyGuardAdapter } from '../AgyGuardAdapter.adapter.js';
import { AgyRunnerAdapter } from '../AgyRunnerAdapter.adapter.js';

const CLEAN = { exitCode: 0, stderr: '' };
const LEFT = { exitCode: 1, stderr: 'lane PROCESS LEFT (pid, command): look\n    12 systemd\n' };
const PINS = { exitCode: 1, stderr: 'HASHES DIFFER: a pinned file changed\n' };
const MIXED = { exitCode: 1, stderr: `${PINS.stderr}${LEFT.stderr}` };
const UNREADABLE = { exitCode: 1, stderr: 'something else\n' };
const LEFT_AND_OTHER = { exitCode: 1, stderr: `${LEFT.stderr}something else\n` };

const REQUEST: StartRunnerSessionRequest = {
  attemptId: 'att-1',
  worktreePath: '/lanes/att-1',
  briefPackagePath: '.lane/brief.md',
  baseCommit: 'abc123',
  stepLimit: 40,
  timeLimitSeconds: 3600,
  requiredCapabilities: {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  },
  model: 'gemini-3.1-pro',
};

interface Answer {
  readonly exitCode: number;
  readonly stderr: string;
}

/** A runner whose guard answers from `script` (its last answer repeats), on a clock only `sleep` moves. */
function harness(
  script: readonly Answer[],
  options: { settleSeconds?: number; onSleep?: (adapter: AgyRunnerAdapter) => Promise<void> } = {},
) {
  const runs: string[][] = [];
  const sleeps: number[] = [];
  let checks = 0;
  let clock = 0;
  const done = (exitCode: number, stderr: string, stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr });
  const guardExecutor: CommandExecutorPort = {
    run: async () => {
      const answer = script[Math.min(checks, script.length - 1)]!;
      checks += 1;
      return done(answer.exitCode, answer.stderr);
    },
  };
  const executor: CommandExecutorPort = {
    run: async (argv) => {
      runs.push([...argv]);
      return done(0, '', JSON.stringify({ conversation_id: 'conversation-1', response: 'done' }));
    },
  };
  const adapter: AgyRunnerAdapter = new AgyRunnerAdapter({
    executor,
    agyRunBin: '/opt/agy-run',
    guard: new AgyGuardAdapter({ executor: guardExecutor, sshAlias: 'guard-host', command: 'guard --check-hashes' }),
    settleSeconds: options.settleSeconds ?? 0,
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock += milliseconds;
      await options.onSleep?.(adapter);
    },
  });
  const waited = () => sleeps.reduce((sum, value) => sum + value, 0);
  return { adapter, runs, sleeps, waited, checks: () => checks };
}

const timeoutOf = (argv: readonly string[]) => argv[argv.indexOf('--timeout') + 1];

describe('AgyRunnerAdapter re-check before a run', () => {
  it('runs once the left process clears, with the wait taken out of the run time limit', async () => {
    const h = harness([LEFT, LEFT, LEFT, CLEAN]);
    expect((await h.adapter.startSession(REQUEST)).outcome).toBe('started');
    expect(h.sleeps.slice(0, 3)).toEqual([3000, 3000, 3000]);
    expect(timeoutOf(h.runs[0]!)).toBe('3591s');
    // The first check, the last re-check and the check after the run are kept.
    expect(h.adapter.takeAgyGuardChecks('att-1').map((c) => [c.callPoint, c.outcome])).toEqual([
      ['before-run', 'failed'],
      ['before-run', 'clean'],
      ['after-run', 'clean'],
    ]);
  });

  it.each([
    [0, 20],
    [45, 45],
    [600, 60],
  ])('with settle %i waits %i seconds for a process that stays, then refuses under its name', async (settleSeconds, limit) => {
    const h = harness([LEFT], { settleSeconds });
    expect(await h.adapter.startSession(REQUEST)).toEqual({
      outcome: 'runner-unavailable',
      reason: 'agy guard: check failed; security stop, do not retry (exit 1; process-left)',
    });
    expect(h.waited()).toBe(limit * 1000);
    expect(h.runs).toEqual([]);
    expect(h.adapter.takeAgyGuardChecks('att-1')).toHaveLength(2);
  });

  it('never waits as long as the attempt time limit', async () => {
    const h = harness([LEFT]);
    await h.adapter.startSession({ ...REQUEST, timeLimitSeconds: 8 });
    expect(h.waited()).toBe(7000);
    expect(h.runs).toEqual([]);
  });

  it.each([
    ['a changed pin', PINS, 'pinned hashes changed; security stop, do not retry (exit 1; pins-changed)'],
    ['a mixed report', MIXED, 'pinned hashes changed; security stop, do not retry (exit 1; pins-changed+process-left)'],
    ['an unreadable report', UNREADABLE, 'check failed; security stop, do not retry (exit 1; unclassified)'],
    ['a left process beside an unknown failure', LEFT_AND_OTHER, 'check failed; security stop, do not retry (exit 1; process-left+unclassified)'],
  ])('refuses %s at once, at the first check and at a re-check', async (_name, answer, reason) => {
    for (const script of [[answer], [LEFT, answer, CLEAN]]) {
      const h = harness(script);
      expect(await h.adapter.startSession(REQUEST)).toEqual({ outcome: 'runner-unavailable', reason: `agy guard: ${reason}` });
      expect(h.checks()).toBe(script.length === 1 ? 1 : 2);
      expect(h.runs).toEqual([]);
    }
  });

  it.each(['stop', 'abort'])('starts no run after a %s during the wait', async (kind) => {
    const h = harness([LEFT, CLEAN], {
      onSleep: async (adapter) => {
        if (kind === 'stop') {
          await adapter.stopSession({ attemptId: 'att-1', sessionId: 'agy-att-1', gracePeriodSeconds: 1 });
        } else {
          await adapter.abortWorktreeRun({ attemptId: 'att-1', worktreePath: '/lanes/att-1', runner: adapter.describeRunner(), gracePeriodSeconds: 1 });
        }
      },
    });
    expect(await h.adapter.startSession(REQUEST)).toEqual({ outcome: 'refused', reason: 'agy start was stopped before the run' });
    expect(h.runs).toEqual([]);
  });
});

describe('AgyRunnerAdapter stop during a wait on the real clock', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['stop', 'abort'])('a %s wakes the wait, clears its timer and frees the lane', async (kind) => {
    vi.useFakeTimers();
    const answers = [LEFT];
    const adapter = new AgyRunnerAdapter({
      executor: {
        run: async () => ({ exitCode: 0, signal: null, stderr: '', stdout: JSON.stringify({ response: 'done' }) }),
      },
      agyRunBin: '/opt/agy-run',
      guard: new AgyGuardAdapter({
        executor: { run: async () => ({ ...(answers.shift() ?? CLEAN), signal: null, stdout: '' }) },
        sshAlias: 'guard-host',
        command: 'guard --check-hashes',
      }),
    });
    const first = adapter.startSession(REQUEST);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    if (kind === 'stop') {
      await adapter.stopSession({ attemptId: 'att-1', sessionId: 'agy-att-1', gracePeriodSeconds: 1 });
    } else {
      await adapter.abortWorktreeRun({ attemptId: 'att-1', worktreePath: '/lanes/att-1', runner: adapter.describeRunner(), gracePeriodSeconds: 1 });
    }
    expect(vi.getTimerCount()).toBe(0);
    const second = adapter.startSession({ ...REQUEST, attemptId: 'att-2' });
    await vi.advanceTimersByTimeAsync(0);
    expect((await second).outcome).toBe('started');
    expect((await first).outcome).toBe('refused');
  });
});

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import { createGateListHandler, createGatePollHandler, jobEndState } from '../handlers/gate-read.js';
import { SYSTEM_PROCESS_READER, processPresence, type ProcessReader } from '../handlers/process-presence.js';

const PID = 4242;
const JOB_REF = 'abcdef0123456789abcdef01-c1';

function systemError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function fail(code: string): () => never {
  return () => {
    throw systemError(code);
  };
}

/** The process flags of a program that has run: nothing special is set. */
const PLAIN_FLAGS = 4194304;
/** The process flags of a process that has forked but has not yet run a program. */
const FORK_NOEXEC_FLAGS = 4194368;

function statLine(state: string, name = 'sh', flags: number = PLAIN_FLAGS): string {
  return `${PID} (${name}) ${state} 1 ${PID} ${PID} 0 -1 ${flags} 0 0`;
}

type Kind = 'matching' | 'empty' | 'zombie' | 'foreign' | 'unreadable' | 'pre-exec' | 'eperm';

function readerFor(kind: Kind, jobDir: string): ProcessReader {
  const commandLines: Record<Exclude<Kind, 'unreadable'>, string> = {
    matching: `sh\0-c\0run\0${jobDir}\0`,
    empty: '',
    zombie: '',
    foreign: 'sleep\x0060\0',
    'pre-exec': 'sh\0-c\0run\0/other/job\0',
    eperm: 'sh\0-c\0run\0/other/job\0',
  };
  const state = kind === 'zombie' ? 'Z' : 'R';
  const flags = kind === 'pre-exec' ? FORK_NOEXEC_FLAGS : PLAIN_FLAGS;
  return {
    probe: kind === 'eperm' ? fail('EPERM') : () => undefined,
    commandLine: kind === 'unreadable' ? fail('EMFILE') : () => commandLines[kind],
    stat: () => statLine(state, 'sh', flags),
  };
}

describe('processPresence', () => {
  const DIR = '/jobs/one';

  it.each([
    ['matching', 'alive'],
    ['empty', 'unknown'],
    ['zombie', 'gone'],
    ['foreign', 'gone'],
    ['unreadable', 'unknown'],
  ] as const)('a process with a %s command line is %s', (kind, expected) => {
    expect(processPresence(PID, DIR, readerFor(kind, DIR))).toBe(expected);
  });

  it('a pid without a process is gone and nothing else is read', () => {
    const commandLine = vi.fn(() => `sh\0${DIR}\0`);
    expect(processPresence(PID, DIR, { probe: fail('ESRCH'), commandLine, stat: () => statLine('R') })).toBe('gone');
    expect(commandLine).not.toHaveBeenCalled();
  });

  it('a probe error other than ESRCH or ENOENT is unknown and reads nothing else', () => {
    for (const error of [systemError('EPERM'), systemError('EINVAL'), new Error('no code at all')]) {
      const commandLine = vi.fn(() => `sh\0${DIR}\0`);
      const stat = vi.fn(() => statLine('R'));
      expect(processPresence(PID, DIR, { probe: () => { throw error; }, commandLine, stat })).toBe('unknown');
      expect(commandLine).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
    }
  });

  it('a pre-exec command line without the job directory is unknown unless the process has ended', () => {
    const reader = { probe: () => undefined, commandLine: () => 'sh\0-c\0run\0/other/job\0' };
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('R', 'sh', FORK_NOEXEC_FLAGS) })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('Z', 'sh', FORK_NOEXEC_FLAGS) })).toBe('gone');
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('X', 'sh', FORK_NOEXEC_FLAGS) })).toBe('gone');
    // A program that has run under another name is another program: the pid was reused.
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('R') })).toBe('gone');
  });

  it('a non-matching command line with an unreadable or malformed stat is unknown', () => {
    const reader = { probe: () => undefined, commandLine: () => 'sh\0-c\0run\0/other/job\0' };
    expect(processPresence(PID, DIR, { ...reader, stat: fail('EMFILE') })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => `${PID} sh R 1 ${PID} ${PID} 0 -1 4194304 0 0` })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => `${PID} (sh) ` })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => `${PID} (sh) R 1 ${PID} ${PID} 0 -1` })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => `${PID} (sh) R 1 ${PID} ${PID} 0 -1 x 0 0` })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => `${PID} (sh) R 1 ${PID} ${PID} 0 -1 99999999999999999999 0 0` })).toBe('unknown');
  });

  it.each(['ENOENT', 'ESRCH'])('a process that ends before its command line or its state is read (%s) is gone', (code) => {
    const reader = readerFor('empty', DIR);
    expect(processPresence(PID, DIR, { ...reader, commandLine: fail(code) })).toBe('gone');
    expect(processPresence(PID, DIR, { ...reader, stat: fail(code) })).toBe('gone');
  });

  it('an empty command line with an unreadable state is unknown', () => {
    expect(processPresence(PID, DIR, { ...readerFor('empty', DIR), stat: fail('EMFILE') })).toBe('unknown');
  });

  it('the state is read after the last parenthesis of the process name', () => {
    const reader = readerFor('empty', DIR);
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('R', 'a) Z 1 (b') })).toBe('unknown');
    expect(processPresence(PID, DIR, { ...reader, stat: () => statLine('Z', 'a) R 1 (b') })).toBe('gone');
  });

  it('only a whole argument equal to the job directory matches', () => {
    const reader = readerFor('matching', `${DIR}-other`);
    expect(processPresence(PID, DIR, reader)).toBe('gone');
  });

  it('a platform without command lines falls back to the existence of the pid', () => {
    expect(processPresence(PID, DIR, { ...readerFor('empty', DIR), commandLine: () => null })).toBe('alive');
  });

  it.runIf(process.platform === 'linux')('the system reader finds a real process by its argument and a zombie gone', async () => {
    // The shell starts a child, prints its pid and becomes a program that never waits for it. The child
    // ends only when told to, after that change: a shell still running would collect it, leaving no zombie.
    const parent = spawn('sh', ['-c', 'sh -c "read line <&3" & echo $!; exec sleep 60', DIR], { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
    const job = spawn('sh', ['-c', 'read line', DIR], { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      await vi.waitFor(() => expect(processPresence(job.pid ?? 0, DIR)).toBe('alive'), 10_000);
      const zombie = await new Promise<number>((resolve) => parent.stdout?.once('data', (chunk: Buffer) => resolve(Number(chunk.toString()))));
      await vi.waitFor(() => expect(SYSTEM_PROCESS_READER.commandLine(parent.pid ?? 0)).toBe('sleep\x0060\0'), 10_000);
      (parent.stdio[3] as Writable).end('go\n');
      await vi.waitFor(() => expect(SYSTEM_PROCESS_READER.stat(zombie)).toMatch(/\) Z /), 10_000);
      expect(SYSTEM_PROCESS_READER.commandLine(zombie)).toBe('');
      expect(processPresence(zombie, DIR)).toBe('gone');
    } finally {
      parent.kill('SIGKILL');
      job.kill('SIGKILL');
    }
  });
});

describe('gate jobs by what is known of their process', () => {
  const now = (): number => Math.floor(Date.now() / 1000);
  let stateRoot = '';
  let jobDir = '';
  let config: ConfigLoadResult;
  let groupMember = true;
  let kill: MockInstance<typeof process.kill>;

  beforeEach(() => {
    stateRoot = mkdtempSync(path.join(tmpdir(), 'gate-presence-'));
    jobDir = path.join(stateRoot, JOB_REF);
    mkdirSync(jobDir);
    writeFileSync(path.join(jobDir, 'pid'), `${PID}\n`);
    config = { ok: true, config: { worktreeRoots: [], auditLogPath: '/state/audit.jsonl', gateStateDir: stateRoot } };
    groupMember = true;
    // No call reaches a real process: the pid of these jobs is invented.
    kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (!groupMember) throw systemError('ESRCH');
      return true;
    });
  });

  afterEach(() => {
    kill.mockRestore();
    rmSync(stateRoot, { recursive: true, force: true });
  });

  function deadlineIn(seconds: number): void {
    const deadline = now() + seconds;
    writeFileSync(path.join(jobDir, 'meta'), `${deadline - 100} ${deadline} run-1\n`);
  }

  async function poll(kind: Kind): Promise<unknown> {
    const outcome = await createGatePollHandler({ config, processReader: readerFor(kind, jobDir) }).handle({ jobRef: JOB_REF });
    return outcome.ok ? outcome.result['state'] : outcome.code;
  }

  async function listed(kind: Kind): Promise<unknown> {
    const outcome = await createGateListHandler({ config, processReader: readerFor(kind, jobDir) }).handle({ prefixes: [] });
    if (!outcome.ok) throw new Error(outcome.code);
    return (outcome.result['entries'] as Array<{ state: string }>).map((entry) => entry.state);
  }

  /** Every signal sent; signal 0 only asks whether a process is there. */
  function signals(): unknown[] {
    return kill.mock.calls.filter(([, signal]) => signal !== 0);
  }

  const marked = (): boolean => existsSync(path.join(jobDir, 'timed-out'));

  it.each([
    ['matching', 'RUNNING', 'running'],
    ['empty', 'RUNNING', 'running'],
    ['unreadable', 'RUNNING', 'running'],
    ['zombie', 'DIED', 'died'],
    ['foreign', 'DIED', 'died'],
  ] as const)('before the deadline a %s command line polls as %s and lists as %s', async (kind, polled, state) => {
    deadlineIn(3600);
    expect(await poll(kind)).toBe(polled);
    expect(await listed(kind)).toEqual([state]);
    expect(signals()).toEqual([]);
  });

  it('before the deadline a pre-exec process or EPERM probe polls as RUNNING and lists as running', async () => {
    deadlineIn(3600);
    for (const kind of ['pre-exec', 'eperm'] as const) {
      expect(await poll(kind)).toBe('RUNNING');
      expect(await listed(kind)).toEqual(['running']);
    }
    expect(signals()).toEqual([]);
  });

  it.each(['empty', 'unreadable'] as const)('just after the deadline a %s command line leaves the supervisor to finish', async (kind) => {
    deadlineIn(-3);
    expect(await poll(kind)).toBe('TIMEOUT');
    expect(marked()).toBe(false);
    expect(signals()).toEqual([]);
  });

  it.each(['empty', 'unreadable', 'zombie', 'foreign'] as const)(
    'long after the deadline a %s command line with a live group refuses, signals nothing and marks nothing',
    async (kind) => {
      deadlineIn(-100);
      expect(await poll(kind)).toBe('internal');
      expect(marked()).toBe(false);
      expect(signals()).toEqual([]);
    },
  );

  it('long after the deadline only a matching command line has its group killed', async () => {
    deadlineIn(-100);
    expect(await poll('matching')).toBe('TIMEOUT');
    expect(marked()).toBe(true);
    expect(signals()).toEqual([[-PID, 'SIGKILL']]);
  });

  it('long after the deadline an empty command line refuses while its group is live and is marked without signalling once the group is gone', async () => {
    deadlineIn(-100);
    expect(await poll('empty')).toBe('internal');
    expect(marked()).toBe(false);
    expect(signals()).toEqual([]);
    expect(kill.mock.calls).toContainEqual([-PID, 0]);
    groupMember = false;
    expect(await poll('empty')).toBe('TIMEOUT');
    expect(marked()).toBe(true);
    expect(signals()).toEqual([]);
  });

  it('an expired job with an empty command line blocks the next gate while its group is there', () => {
    deadlineIn(-1000);
    writeFileSync(path.join(jobDir, 'timed-out'), '');
    utimesSync(path.join(jobDir, 'pid'), now() - 2000, now() - 2000);
    const reader = readerFor('empty', jobDir);
    expect(jobEndState(jobDir, reader)).toBe('running');
    groupMember = false;
    expect(jobEndState(jobDir, reader)).toBe('clean');
  });
});

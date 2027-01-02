import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import { createGatePollHandler, jobEndState } from '../handlers/gate-read.js';
import { createGateStartHandler } from '../handlers/gate-start.js';
import type { VerbHandlerOutcome } from '../session.js';

const TMP_ROOT = '/tmp/opencode';
const FLEET_TEST_CANARY_A = createHash('sha256').update('canary-a').digest('hex');
const PAST = Math.floor(Date.now() / 1000) - 100;
const FUTURE = Math.floor(Date.now() / 1000) + 3600;

let stateRoot = '';
let handler: ReturnType<typeof createGatePollHandler>;
const spawned: ChildProcess[] = [];

function ref(n: number): string {
  return `abcdef0123456789abcdef01-c${n}`;
}

function makeJob(n: number, deadline: number): string {
  const dir = path.join(stateRoot, ref(n));
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(path.join(dir, 'meta'), `${deadline - 100} ${deadline} run-1\n`);
  return dir;
}

function spawnGroup(jobDir: string): ChildProcess {
  const child = spawn('sh', ['-c', 'sleep 60; exit 0', jobDir], { detached: true, stdio: 'ignore' });
  spawned.push(child);
  return child;
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function stateOf(outcome: VerbHandlerOutcome): unknown {
  if (!outcome.ok) throw new Error(`expected ok, got ${outcome.code}`);
  return outcome.result['state'];
}

function isLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 5000; waited += 50) {
    if (!isLive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isLive(pid);
}

function groupLive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForGroupExit(pgid: number): Promise<boolean> {
  for (let waited = 0; waited < 5000; waited += 50) {
    if (!groupLive(pgid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !groupLive(pgid);
}

const ARGUMENTS_WAIT_MS = 10_000;
/** For tests that call `argumentsShown`: longer than that wait plus the two exit waits of 5 s each. */
const WAITING_TEST_MS = 30_000;

/** Waits until the started program shows the job directory among its own arguments. */
async function argumentsShown(pid: number, jobDir: string): Promise<void> {
  if (process.platform !== 'linux') return;
  await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')).toContain(jobDir), ARGUMENTS_WAIT_MS);
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true });
  stateRoot = mkdtempSync(path.join(TMP_ROOT, 'gate-timeout-'));
  const config: ConfigLoadResult = { ok: true, config: { worktreeRoots: [], auditLogPath: '/state/audit.jsonl', gateStateDir: stateRoot } };
  handler = createGatePollHandler({ config });
});

afterAll(() => {
  for (const child of spawned) killGroup(child);
  rmSync(stateRoot, { recursive: true, force: true });
});

describe('gate.poll past the deadline', () => {
  it('a job past its deadline is killed, writes timed-out, and reads TIMEOUT on repeated polls', async () => {
    const dir = makeJob(1, PAST);
    const child = spawnGroup(dir);
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      await argumentsShown(pid, dir);
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(stateOf(await handler.handle({ jobRef: ref(1) }))).toBe('TIMEOUT');
      expect(await waitForExit(pid)).toBe(true);
      // The whole group must be gone, so an orphaned `sleep` would fail here.
      expect(await waitForGroupExit(pid)).toBe(true);
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(true);
      expect(stateOf(await handler.handle({ jobRef: ref(1) }))).toBe('TIMEOUT');
    } finally {
      killGroup(child);
    }
  }, WAITING_TEST_MS);

  it('a job not yet past its deadline is not killed and reads RUNNING', async () => {
    const dir = makeJob(2, FUTURE);
    const child = spawnGroup(dir);
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      await argumentsShown(pid, dir);
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(stateOf(await handler.handle({ jobRef: ref(2) }))).toBe('RUNNING');
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(isLive(pid)).toBe(true);
    } finally {
      killGroup(child);
    }
  }, WAITING_TEST_MS);

  it('a poll past the deadline with a malformed pid file returns internal and writes no marker', async () => {
    const dir = makeJob(3, PAST);
    for (const content of ['not-a-pid\n', '']) {
      writeFileSync(path.join(dir, 'pid'), content);
      expect(await handler.handle({ jobRef: ref(3) })).toEqual({ ok: false, code: 'internal' });
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
    }
  });

  it('a poll past the deadline with no published pid writes timed-out and reads TIMEOUT', async () => {
    const missing = makeJob(4, PAST);
    expect(stateOf(await handler.handle({ jobRef: ref(4) }))).toBe('TIMEOUT');
    expect(existsSync(path.join(missing, 'timed-out'))).toBe(true);
  });

  it('a poll past the deadline with a dead leader and no group left writes timed-out and reads TIMEOUT', async () => {
    const dead = makeJob(5, PAST);
    const exited = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
    await new Promise<void>((resolve) => exited.on('exit', () => resolve()));
    writeFileSync(path.join(dead, 'pid'), `${exited.pid}\n`);
    expect(stateOf(await handler.handle({ jobRef: ref(5) }))).toBe('TIMEOUT');
    expect(existsSync(path.join(dead, 'timed-out'))).toBe(true);
  });

  it('a poll past the deadline whose leader is gone but whose group still runs returns internal and writes no marker', async () => {
    const dir = makeJob(9, PAST);
    // The leader exits at once while its `sleep` descendant stays in the group.
    const leader = spawn('sh', ['-c', 'sleep 60 & exit 0', dir], { detached: true, stdio: 'ignore' });
    spawned.push(leader);
    try {
      const pid = leader.pid;
      if (pid === undefined) throw new Error('leader did not start');
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(await waitForExit(pid)).toBe(true);
      expect(isLive(pid)).toBe(false);
      expect(await handler.handle({ jobRef: ref(9) })).toEqual({ ok: false, code: 'internal' });
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
    } finally {
      killGroup(leader);
    }
  });

  it('a kill error other than ESRCH returns internal and writes no marker', async () => {
    const dir = makeJob(6, PAST);
    const child = spawnGroup(dir);
    const realKill = process.kill;
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid < 0) {
        const error = new Error('operation not permitted') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return realKill.call(process, pid, signal);
    });
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      await argumentsShown(pid, dir);
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(await handler.handle({ jobRef: ref(6) })).toEqual({ ok: false, code: 'internal' });
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(spy).toHaveBeenCalledWith(-pid, 'SIGKILL');
    } finally {
      spy.mockRestore();
      killGroup(child);
    }
  }, WAITING_TEST_MS);

  it('a marker write failure other than EEXIST returns internal', async (ctx) => {
    if (process.getuid?.() === 0) ctx.skip();
    const dir = makeJob(7, PAST);
    chmodSync(dir, 0o555);
    try {
      expect(await handler.handle({ jobRef: ref(7) })).toEqual({ ok: false, code: 'internal' });
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('a finished job past its deadline is not signalled and reads FINISHED', async () => {
    const dir = makeJob(8, PAST);
    writeFileSync(path.join(dir, 'exit'), '0 1234 cafecafe\n');
    const child = spawnGroup(dir);
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(stateOf(await handler.handle({ jobRef: ref(8) }))).toBe('FINISHED');
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(isLive(pid)).toBe(true);
    } finally {
      killGroup(child);
    }
  });
});

const COMMAND_SECONDS = 100;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A job that was polled after its deadline: meta, `timed-out` and the pid published `pidAge` seconds ago. */
function expiredJob(n: number, secondsPast: number, pid: number, pidAge: number): string {
  const dir = makeJob(n, nowSeconds() - secondsPast);
  writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
  const published = nowSeconds() - pidAge;
  utimesSync(path.join(dir, 'pid'), published, published);
  writeFileSync(path.join(dir, 'timed-out'), '');
  return dir;
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
  await new Promise<void>((resolve) => child.on('exit', () => resolve()));
  if (child.pid === undefined) throw new Error('child did not start');
  return child.pid;
}

async function until(predicate: () => boolean): Promise<void> {
  for (let waited = 0; !predicate(); waited += 50) {
    if (waited > 10_000) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function pidIn(file: string): number {
  return existsSync(file) ? Number(readFileSync(file, 'utf8').trim() || 0) : 0;
}

describe('a job ended by a poll past its deadline', () => {
  it('an expired job without an exit record no longer blocks the next gate', async () => {
    const base = mkdtempSync(path.join(TMP_ROOT, 'gate-ended-'));
    const worktreeRoot = path.join(base, 'worktrees');
    const worktree = path.join(worktreeRoot, 'wt');
    const gateStateDir = path.join(base, 'gate');
    const ptraceScopeFile = path.join(base, 'ptrace_scope');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(ptraceScopeFile, '1\n');
    const config: ConfigLoadResult = {
      ok: true,
      config: {
        worktreeRoots: [worktreeRoot],
        auditLogPath: path.join(base, 'audit.jsonl'),
        gateStateDir,
        gateCommands: new Map([['org/repo', new Map([['slow', ['/bin/sh', '-c', 'echo $$ > "$TMPDIR/../cmd"; exec sleep 300']]])]]),
      },
    };
    const start = createGateStartHandler({ config, ptraceScopeFile, supersedeWaitMs: 500 });
    const args = (jobRef: string): Record<string, unknown> => ({
      repository: 'org/repo', worktree, jobRef, command: 'slow', runId: 'run-1', timeoutSeconds: COMMAND_SECONDS, key: FLEET_TEST_CANARY_A,
    });
    const jobDir = path.join(gateStateDir, ref(20));
    let supervisor = 0;
    let command = 0;
    let second = 0;
    try {
      expect(stateOf(await start.handle(args(ref(20))))).toBe('RUNNING');
      await until(() => pidIn(path.join(jobDir, 'cmd')) > 0);
      supervisor = pidIn(path.join(jobDir, 'pid'));
      command = pidIn(path.join(jobDir, 'cmd'));
      process.kill(-supervisor, 'SIGKILL');
      process.kill(command, 'SIGKILL');
      expect(await waitForGroupExit(supervisor)).toBe(true);
      // The job's times are moved into the past instead of waiting for them.
      const past = nowSeconds() - COMMAND_SECONDS - 60;
      writeFileSync(path.join(jobDir, 'meta'), `${past} ${past + COMMAND_SECONDS} run-1\n`);
      utimesSync(path.join(jobDir, 'pid'), past, past);
      expect(stateOf(await createGatePollHandler({ config }).handle({ jobRef: ref(20) }))).toBe('TIMEOUT');
      expect(existsSync(path.join(jobDir, 'exit'))).toBe(false);

      expect(stateOf(await start.handle(args(ref(21))))).toBe('RUNNING');
      await until(() => pidIn(path.join(gateStateDir, ref(21), 'cmd')) > 0);
      second = pidIn(path.join(gateStateDir, ref(21), 'pid'));
      command = pidIn(path.join(gateStateDir, ref(21), 'cmd'));
    } finally {
      for (const pid of [supervisor, second]) {
        if (pid > 0 && groupLive(pid)) process.kill(-pid, 'SIGKILL');
      }
      if (command > 0 && isLive(command)) process.kill(command, 'SIGKILL');
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('an expired job whose group still has a member blocks the next gate', async () => {
    const leader = spawn('sh', ['-c', 'sleep 60 & exit 0'], { detached: true, stdio: 'ignore' });
    spawned.push(leader);
    try {
      const pid = leader.pid;
      if (pid === undefined) throw new Error('leader did not start');
      expect(await waitForExit(pid)).toBe(true);
      const dir = expiredJob(22, 200, pid, 500);
      expect(jobEndState(dir)).toBe('running');
      killGroup(leader);
      expect(await waitForGroupExit(pid)).toBe(true);
      expect(jobEndState(dir)).toBe('clean');
    } finally {
      killGroup(leader);
    }
  });

  it('an expired job whose recorded process is still alive blocks the next gate', () => {
    const dir = expiredJob(23, 200, 1, 500);
    const child = spawnGroup(dir);
    try {
      writeFileSync(path.join(dir, 'pid'), `${child.pid}\n`);
      utimesSync(path.join(dir, 'pid'), nowSeconds() - 500, nowSeconds() - 500);
      expect(jobEndState(dir)).toBe('running');
    } finally {
      killGroup(child);
    }
  });

  it('a job without an exit record ends only after a poll has marked it timed out', async () => {
    const dir = expiredJob(24, 200, await exitedPid(), 500);
    expect(jobEndState(dir)).toBe('clean');
    rmSync(path.join(dir, 'timed-out'));
    expect(jobEndState(dir)).toBe('running');
  });

  it('a marked job stays running until 10 seconds past its deadline', async () => {
    const pid = await exitedPid();
    expect(jobEndState(expiredJob(25, 5, pid, 500))).toBe('running');
    expect(jobEndState(expiredJob(26, 11, pid, 500))).toBe('clean');
  });

  it('a job launched late stays running until its own timeout has passed', async () => {
    const pid = await exitedPid();
    // The command got 100 seconds from the moment the pid was published.
    expect(jobEndState(expiredJob(27, 60, pid, 105))).toBe('running');
    expect(jobEndState(expiredJob(28, 60, pid, 111))).toBe('clean');
  });

  it('an ended job whose group was not emptied stays dirty', async () => {
    const dir = expiredJob(29, 200, await exitedPid(), 500);
    writeFileSync(path.join(dir, 'group-not-empty'), '');
    expect(jobEndState(dir)).toBe('dirty');
  });

  it('an expired job with an unreadable record is unknown', async () => {
    const pid = await exitedPid();
    const badPid = expiredJob(30, 200, pid, 500);
    writeFileSync(path.join(badPid, 'pid'), 'not-a-pid\n');
    expect(jobEndState(badPid)).toBe('unknown');
    const badMeta = expiredJob(31, 200, pid, 500);
    writeFileSync(path.join(badMeta, 'meta'), 'not-a-record\n');
    expect(jobEndState(badMeta)).toBe('unknown');
  });

  it('a poll just after the deadline leaves the supervisor to finish', async () => {
    const dir = makeJob(32, nowSeconds() - 3);
    const child = spawnGroup(dir);
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      await argumentsShown(pid, dir);
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(stateOf(await handler.handle({ jobRef: ref(32) }))).toBe('TIMEOUT');
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(isLive(pid)).toBe(true);
      writeFileSync(path.join(dir, 'exit'), '0 1234 cafecafe\n');
      expect(stateOf(await handler.handle({ jobRef: ref(32) }))).toBe('FINISHED');
    } finally {
      killGroup(child);
    }
  }, WAITING_TEST_MS);

  it('a poll just after the deadline marks a job whose supervisor is gone', async () => {
    const dir = makeJob(33, nowSeconds() - 3);
    writeFileSync(path.join(dir, 'pid'), `${await exitedPid()}\n`);
    expect(stateOf(await handler.handle({ jobRef: ref(33) }))).toBe('TIMEOUT');
    expect(existsSync(path.join(dir, 'timed-out'))).toBe(true);
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigLoadResult } from '../config.js';
import { createGatePollHandler } from '../handlers/gate-read.js';
import type { VerbHandlerOutcome } from '../session.js';

const TMP_ROOT = '/tmp/opencode';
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
  });

  it('a job not yet past its deadline is not killed and reads RUNNING', async () => {
    const dir = makeJob(2, FUTURE);
    const child = spawnGroup(dir);
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(stateOf(await handler.handle({ jobRef: ref(2) }))).toBe('RUNNING');
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(isLive(pid)).toBe(true);
    } finally {
      killGroup(child);
    }
  });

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
      writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
      expect(await handler.handle({ jobRef: ref(6) })).toEqual({ ok: false, code: 'internal' });
      expect(existsSync(path.join(dir, 'timed-out'))).toBe(false);
      expect(spy).toHaveBeenCalledWith(-pid, 'SIGKILL');
    } finally {
      spy.mockRestore();
      killGroup(child);
    }
  });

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

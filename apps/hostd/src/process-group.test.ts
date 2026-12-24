import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { childEnv, createProcessGroup } from './process-group.js';

const SLEEP_TREE = 'sleep 30 & echo $!; wait';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const PLAIN_RUN = { cwd: '/', timeoutMs: 60_000, maxOutputBytes: 4 };

/** Fake children with pids 101, 102, ... and a `kill` that fails SIGKILL for the pids in `refused`. */
function fakePorts(refused: Map<number, Error>) {
  const children: (EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter })[] = [];
  const killed: number[] = [];
  const group = createProcessGroup({
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 101 + children.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
      children.push(child);
      return child as unknown as ChildProcess;
    },
    kill: (target, signal) => {
      if (signal === 0) return;
      killed.push(-target);
      const error = refused.get(-target);
      if (error !== undefined) throw error;
    },
  });
  return { group, children, killed };
}

const notPermitted = (): Error => Object.assign(new Error('not permitted'), { code: 'EPERM' });

describe('childEnv', () => {
  it('childEnv drops every name not on the allowlist', () => {
    const env = childEnv({ PATH: '/usr/bin', LANG: 'C', HOME: '/root', SECRET: 'x', TZ: 'UTC' });
    expect(Object.keys(env).sort()).toEqual(['LANG', 'PATH', 'TZ']);
  });

  it('childEnv skips a non-string, an empty, an oversized and a NUL-bearing value', () => {
    const env = childEnv({ PATH: 42, LANG: '', LC_ALL: 'x'.repeat(4097), TZ: 'UTC\u0000x' });
    expect(env).toEqual({});
  });
});

describe('createProcessGroup', () => {
  it('killAll kills a grandchild in the same process group', async () => {
    const group = createProcessGroup();
    const output: string[] = [];
    const run = group.run('sh', ['-c', SLEEP_TREE], {
      cwd: '/',
      timeoutMs: 20_000,
      maxOutputBytes: 4096,
      onOutput: (_stream, bytes) => output.push(Buffer.from(bytes).toString('utf8')),
    });
    await waitFor(() => output.join('').includes('\n'));
    const pid = Number(output.join('').trim());
    expect(isAlive(pid)).toBe(true);
    group.killAll();
    await run;
    await waitFor(() => !isAlive(pid));
  });

  it('killAll still kills a grandchild after its parent has exited and the run has finished', async () => {
    const group = createProcessGroup();
    const output: string[] = [];
    const result = await group.run('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
      cwd: '/',
      timeoutMs: 20_000,
      maxOutputBytes: 4096,
      onOutput: (_stream, bytes) => output.push(Buffer.from(bytes).toString('utf8')),
    });
    const pid = Number(output.join('').trim());
    expect(result.ok).toBe(true);
    expect(isAlive(pid)).toBe(true);
    group.killAll();
    await waitFor(() => !isAlive(pid));
  });

  it('killAll signals every group when one of them fails', () => {
    const first = notPermitted();
    const { group, killed } = fakePorts(new Map([[102, first], [103, notPermitted()]]));
    for (let n = 0; n < 4; n += 1) void group.run('tool', [], PLAIN_RUN);
    let thrown: unknown;
    try {
      group.killAll();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(first);
    expect(killed).toEqual([101, 102, 103, 104]);
  });

  it('killAll reports a group it could not signal and never signals its number again', () => {
    const refused = new Map([[102, notPermitted()]]);
    const { group, killed } = fakePorts(refused);
    for (let n = 0; n < 3; n += 1) void group.run('tool', [], PLAIN_RUN);
    expect(() => group.killAll()).toThrow('not permitted');
    expect(killed).toEqual([101, 102, 103]);
    refused.clear();
    killed.length = 0;
    group.killAll();
    expect(killed).toEqual([]);
  });

  it('a run past its time limit settles when signalling fails', async () => {
    vi.useFakeTimers();
    try {
      const { group, children, killed } = fakePorts(new Map([[101, notPermitted()]]));
      const run = group.run('tool', [], PLAIN_RUN);
      await vi.advanceTimersByTimeAsync(PLAIN_RUN.timeoutMs);
      expect(killed).toEqual([101]);
      children[0]?.emit('close', null, 'SIGTERM');
      await expect(run).resolves.toMatchObject({ ok: false, timedOut: true, truncated: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run past its output limit settles when signalling fails', async () => {
    const { group, children, killed } = fakePorts(new Map([[101, notPermitted()]]));
    const run = group.run('tool', [], PLAIN_RUN);
    children[0]?.stdout.emit('data', Buffer.from('past the limit'));
    expect(killed).toEqual([101]);
    children[0]?.emit('close', 0, null);
    await expect(run).resolves.toMatchObject({ ok: false, timedOut: false, truncated: true });
  });

  it('run stops forwarding output past maxOutputBytes and marks it truncated', async () => {
    const group = createProcessGroup();
    let forwarded = 0;
    const result = await group.run('sh', ['-c', 'head -c 5000 /dev/zero'], {
      cwd: '/',
      timeoutMs: 10_000,
      maxOutputBytes: 100,
      onOutput: (_stream, bytes) => {
        forwarded += bytes.byteLength;
      },
    });
    expect(forwarded).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('a timeout kills the whole process group', async () => {
    const group = createProcessGroup();
    const output: string[] = [];
    const result = await group.run('sh', ['-c', SLEEP_TREE], {
      cwd: '/',
      timeoutMs: 1_000,
      maxOutputBytes: 4096,
      onOutput: (_stream, bytes) => output.push(Buffer.from(bytes).toString('utf8')),
    });
    const pid = Number(output.join('').trim());
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    await waitFor(() => !isAlive(pid));
  });

  it('throws TypeError("port incomplete") for an injected port that is not a function, and runs with the defaults otherwise', async () => {
    expect(() => createProcessGroup({ spawn: 'nope' as unknown as never })).toThrow(new TypeError('port incomplete'));
    expect(() => createProcessGroup({ kill: 1 as unknown as never })).toThrow(new TypeError('port incomplete'));
    const result = await createProcessGroup().run('sh', ['-c', 'exit 0'], { cwd: '/', timeoutMs: 10_000, maxOutputBytes: 64 });
    expect(result.ok).toBe(true);
  });
});

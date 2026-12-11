import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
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

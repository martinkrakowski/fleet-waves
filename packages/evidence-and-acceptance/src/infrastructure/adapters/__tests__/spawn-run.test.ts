import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_BUFFER_BYTES,
  expireOpenSpawnRuns,
  runSpawnOutcome,
  type SpawnRunOptions,
  type SpawnRunOutcome,
} from '../spawn-run.js';
import {
  defaultSpawn,
  DEFAULT_REVIEW_TIMEOUT_MS,
  REVIEW_KILL_GRACE_MS,
} from '../OcmReviewTransport.adapter.js';

describe('runSpawnOutcome kill grace', () => {
  it('honors an explicit killGraceMs between the SIGTERM and the SIGKILL', async () => {
    const outcome = await runSpawnOutcome(
      '/bin/sh',
      ['-c', 'trap "" TERM; while :; do sleep 0.05; done'],
      { timeoutMs: 20, killGraceMs: 20 },
    );
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.error).toContain('timeout');
  });

  it('still terminates a TERM-ignoring child under the default grace', async () => {
    const outcome = await runSpawnOutcome(
      '/bin/sh',
      ['-c', 'trap "" TERM; while :; do sleep 0.05; done'],
      { timeoutMs: 20 },
    );
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe('SIGKILL');
  });
});

describe('expireOpenSpawnRuns', () => {
  const stubborn = ['-c', 'trap "" TERM; echo ready; while :; do sleep 0.05; done'];

  it('ends every open run as a timeout, a TERM-ignoring child included, and leaves later runs alone', async () => {
    const startedAt = Date.now();
    const open = [
      runSpawnOutcome('/bin/sleep', ['30'], { timeoutMs: 30_000 }),
      runSpawnOutcome('/bin/sh', stubborn, { timeoutMs: 30_000, killGraceMs: 200 }),
    ];
    await new Promise((resolve) => setTimeout(resolve, 300));
    expireOpenSpawnRuns();
    expireOpenSpawnRuns();
    const later = runSpawnOutcome('/bin/sh', ['-c', 'sleep 0.3; echo done'], { timeoutMs: 10_000 });
    const [plain, ignoring] = await Promise.all(open);
    expect(plain).toMatchObject({ exitCode: null, signal: 'SIGTERM', error: expect.stringContaining('timeout') });
    expect(ignoring).toMatchObject({ exitCode: null, signal: 'SIGKILL', stdout: 'ready\n', error: expect.stringContaining('timeout') });
    expect(await later).toEqual({ exitCode: 0, signal: null, stdout: 'done\n', stderr: '' });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe('runSpawnOutcome spawn errno', () => {
  it('resolves with exitCode null and the OS errno on a nonexistent executable', async () => {
    const outcome = await runSpawnOutcome('/nonexistent/fleet-v2-test-executable', [], {
      timeoutMs: 10_000,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.errorCode).toBe('ENOENT');
    expect(outcome.error).toBeDefined();
  });
});

describe('runSpawnOutcome stdio held open', () => {
  it('settles within the drain deadline when a descendant in its own session holds stdio open', async () => {
    // The child prints the descendant's pid, so the test knows the descendant
    // existed before the timeout and can remove it afterwards.
    const script = [
      "const holder = require('node:child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' });",
      'holder.unref();',
      'process.stdout.write(String(holder.pid));',
      'setInterval(() => {}, 1000);',
    ].join('');
    const startedAt = Date.now();

    const outcome = await runSpawnOutcome(process.execPath, ['-e', script], {
      timeoutMs: 1_000,
      killGraceMs: 100,
    });
    const elapsed = Date.now() - startedAt;
    const holderPid = Number(outcome.stdout);
    if (Number.isInteger(holderPid) && holderPid > 0) {
      try {
        process.kill(holderPid, 'SIGKILL');
      } catch {
        // The descendant already exited.
      }
    }

    expect(holderPid).toBeGreaterThan(0);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.error).toContain('timeout');
    expect(elapsed).toBeLessThan(5_000);
  });
});

describe('runSpawnOutcome NUL refusal', () => {
  it('refuses a NUL byte in command, args, cwd, or env with spawn-error', async () => {
    const outcomes = await Promise.all([
      runSpawnOutcome('/bin/\0true', []),
      runSpawnOutcome('/bin/true', ['a\0b']),
      runSpawnOutcome('/bin/true', [], { cwd: '/tmp\0' }),
      runSpawnOutcome('/bin/true', [], { env: { 'NAME\0': 'value' } }),
      runSpawnOutcome('/bin/true', [], { env: { NAME: 'val\0ue' } }),
    ]);

    for (const outcome of outcomes) {
      expect(outcome.exitCode).toBeNull();
      expect(outcome.errorCode).toBe('spawn-error');
      expect(outcome.error).toContain('NUL byte');
    }
  });
});

describe('defaultSpawn', () => {
  it('forwards the review budget, output cap and kill grace to runSpawnOutcome', async () => {
    const received: SpawnRunOptions[] = [];
    const fakeRunner = async (
      _file: string,
      _args: readonly string[],
      options: SpawnRunOptions = {},
    ): Promise<SpawnRunOutcome> => {
      received.push(options);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };

    const result = await defaultSpawn('/bin/true', [], {}, { timeoutMs: 1234 }, fakeRunner);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      env: {},
      timeoutMs: 1234,
      maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
      killGraceMs: REVIEW_KILL_GRACE_MS,
    });
  });

  it('defaults the timeout to the review budget and surfaces a runner error as stderr', async () => {
    const received: SpawnRunOptions[] = [];
    const fakeRunner = async (
      _file: string,
      _args: readonly string[],
      options: SpawnRunOptions = {},
    ): Promise<SpawnRunOutcome> => {
      received.push(options);
      return {
        exitCode: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        error: 'command exceeded its budget and its process tree was killed',
      };
    };

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect(received[0]?.timeoutMs).toBe(DEFAULT_REVIEW_TIMEOUT_MS);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe('command exceeded its budget and its process tree was killed');
  });

  it('forwards the runner errorCode to the spawn result', async () => {
    const fakeRunner = async (): Promise<SpawnRunOutcome> => ({
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: 'spawn failed',
      errorCode: 'EACCES',
    });

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect(result.errorCode).toBe('EACCES');
  });

  it('omits errorCode from the spawn result when the runner outcome carries none', async () => {
    const fakeRunner = async (): Promise<SpawnRunOutcome> => ({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
    });

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect('errorCode' in result).toBe(false);
    expect(result.errorCode).toBeUndefined();
  });
});

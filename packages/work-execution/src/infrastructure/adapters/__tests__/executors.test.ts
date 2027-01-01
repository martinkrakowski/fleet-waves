import { describe, it, expect, vi } from 'vitest';
import { spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { SshExecutor, posixQuote, sshArgvFor } from '../SshExecutor.adapter.js';
import { runSpawnOutcome } from '../spawn-run.js';
import { executorForHost, executorForInstallationHost, resolveRoleExecutors } from '../ExecutorSelector.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { ExecutionRunnerAdapter, RunnerSubprocessError, runViaExecFile } from '../ExecutionRunnerAdapter.adapter.js';
import type { CommandRunOptions, CommandRunResult, CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

/** A recording fake executor with scripted outcomes per call. */
function fakeExecutor(respond: (call: RunCall, index: number) => Partial<CommandRunResult>): {
  executor: CommandExecutorPort;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  return {
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        const index = calls.length;
        const call: RunCall = { argv, options };
        calls.push(call);
        return { exitCode: 0, signal: null, stdout: '', stderr: '', ...respond(call, index) };
      },
    },
    calls,
  };
}

/** Holds until its folder is gone, for a minute at most, so a grandchild that runs it never has to be signalled. */
const HOLD = 'n=0; while [ -d "$1" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done';

/**
 * Starts a child with a grandchild, records the grandchild's pid, lets the child run into the time limit and calls
 * `check`. On a slow host the limit can end the child before the pid is written; that run shows nothing, so it is
 * repeated with twice the limit. An empty file is never taken for a pid: `Number('')` is 0, and signalling 0 ends this
 * test run's own process group. Nothing here sends a signal: the grandchild ends with the folder of its run, and
 * `alive` asks for the command of the pid, so another process that got the same pid does not count.
 */
async function timedOutWithGrandchild(
  script: (grandchild: string) => string,
  options: Pick<CommandRunOptions, 'killProcessTree'>,
  check: (result: CommandRunResult, alive: () => boolean) => void | Promise<void>,
): Promise<void> {
  for (let timeoutMs = 300; timeoutMs < 20_000; timeoutMs *= 2) {
    const dir = await mkdtemp(join(tmpdir(), 'executors-pid-'));
    try {
      const pidFile = join(dir, 'pid');
      const argv = ['sh', '-c', script('sh -c "$2" holder "$3"'), 'sh', pidFile, HOLD, dir];
      const result = await new LocalExecutor().run(argv, { ...options, timeoutMs });
      const recorded = await readFile(pidFile, 'utf8').catch(() => '');
      const pid = Number(recorded);
      if (!/^\d+\n$/.test(recorded) || !Number.isSafeInteger(pid) || pid <= 1) continue;
      await check(result, () => {
        const ps = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
        if (ps.error !== undefined) throw ps.error;
        return ps.stdout.includes(dir);
      });
      return;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  throw new Error('the script never recorded a pid before its time limit');
}

describe('LocalExecutor', () => {
  it('runs a real /bin/echo and reports its stdout and exit code', async () => {
    const result = await new LocalExecutor().run(['/bin/echo', 'hello', 'fleet']);
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('hello fleet\n');
    expect(result.stderr).toBe('');
  });

  it('runs a failing command with its exit code and stderr', async () => {
    const result = await new LocalExecutor().run(['/bin/sh', '-c', 'echo boom >&2; exit 3']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('boom');
  });

  it('reports a missing binary as an error without an exit code', async () => {
    const result = await new LocalExecutor().run(['/definitely/not/a/binary']);
    expect(result.exitCode).toBeNull();
    expect(result.error).toBeDefined();
  });

  it('forwards stdin input to the command', async () => {
    const result = await new LocalExecutor().run(['/bin/cat'], { input: 'piped-bytes' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('piped-bytes');
  });

  it('kills a command that never exits when the timeout expires', async () => {
    const startedAt = Date.now();
    const result = await new LocalExecutor().run(['/bin/sleep', '30'], { timeoutMs: 400 });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result.exitCode).toBeNull();
    expect(result.error).toContain('timeout');
  });

  it('succeeds with more than 1 MiB of stdout (runner-parity output budget)', async () => {
    const result = await new LocalExecutor().run([
      '/bin/sh',
      '-c',
      "head -c 1048577 /dev/zero | tr '\\0' 'x'",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBe(1_048_577);
  });

  it('reports an error instead of truncating when stdout exceeds maxBufferBytes', async () => {
    const result = await new LocalExecutor().run(
      ['/bin/sh', '-c', "head -c 200000 /dev/zero | tr '\\0' 'x'"],
      { maxBufferBytes: 1024 },
    );
    expect(result.error).toContain('maxBufferBytes');
    expect(result.exitCode).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('commandEnded after a timeout or an output overrun', () => {
  it('is true for a local sleep that timed out and left no group member', async () => {
    const result = await new LocalExecutor().run(['/bin/sleep', '30'], { timeoutMs: 400 });
    expect(result.errorCode).toBe('timeout');
    expect(result.commandEnded).toBe(true);
  });

  it('is unset when only the direct child may be signalled', async () => {
    const result = await new LocalExecutor().run(['/bin/sleep', '30'], {
      timeoutMs: 400,
      killProcessTree: false,
    });
    expect(result.errorCode).toBe('timeout');
    expect(result.commandEnded).toBeUndefined();
  });

  it('is true after escalating to SIGKILL when a group member ignores SIGTERM', async () => {
    // The member ignores SIGTERM and holds none of the pipes, so only the
    // escalation ends it.
    const result = await new LocalExecutor().run(
      ['/bin/sh', '-c', "trap '' TERM; sleep 30 >/dev/null 2>&1 & echo $!; trap - TERM; wait"],
      { timeoutMs: 500 },
    );
    const memberPid = Number(result.stdout.trim());
    expect(memberPid).toBeGreaterThan(1);
    let gone = false;
    try {
      await vi.waitFor(() => expect(() => process.kill(memberPid, 0)).toThrow('ESRCH'), {
        timeout: 5000,
      });
      gone = true;
      expect(result.errorCode).toBe('timeout');
      expect(result.signal).toBe('SIGKILL');
      expect(result.commandEnded).toBe(true);
    } finally {
      if (!gone) {
        try {
          process.kill(memberPid, 'SIGKILL');
        } catch {
          // ESRCH: it ended on its own.
        }
      }
    }
  });

  it('is unset for a clean run', async () => {
    const result = await new LocalExecutor().run(['/bin/echo', 'done']);
    expect(result.exitCode).toBe(0);
    expect(result.commandEnded).toBeUndefined();
  });

  it('is unset for a spawn error', async () => {
    const result = await new LocalExecutor().run(['/definitely/not/a/binary']);
    expect(result.errorCode).toBe('spawn-error');
    expect(result.commandEnded).toBeUndefined();
  });

  it('is unset for a timed-out ssh run whose local client has ended', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-ssh-'));
    try {
      await writeFile(join(dir, 'ssh'), '#!/bin/sh\nexec /bin/sleep 30\n');
      await chmod(join(dir, 'ssh'), 0o755);
      vi.stubEnv('PATH', dir);
      const result = await new SshExecutor({ host: 'lanehost' }).run(['true'], { timeoutMs: 400 });
      expect(result.errorCode).toBe('timeout');
      expect(result.commandEnded).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * Kills a mocked child — by the timeout or by an output overrun — and
   * scripts what the group probe reports. A child that does not reach `close`
   * is settled by the drain deadline. An overrun is caused by one stdout chunk
   * above a tiny `maxBufferBytes`.
   */
  async function timeOutMockedChild(
    probeCode: string | undefined,
    reaches: 'close' | 'exit' | 'nothing',
    cause: 'timeout' | 'overrun' = 'timeout',
  ) {
    vi.resetModules();
    const child = Object.assign(new EventEmitter(), {
      pid: 2_000_042_431,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { write: () => true, end: () => {}, on: () => undefined },
      stdout: Object.assign(new EventEmitter(), { destroy: () => {} }),
      stderr: Object.assign(new EventEmitter(), { destroy: () => {} }),
      kill: vi.fn(),
    });
    vi.doMock('node:child_process', () => ({ spawn: () => child }));
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0 && probeCode !== undefined) {
        throw Object.assign(new Error(probeCode), { code: probeCode });
      }
      if (signal !== 0 && reaches !== 'nothing') {
        child.signalCode = 'SIGTERM';
        setImmediate(() => child.emit(reaches, null, 'SIGTERM'));
      }
      return true;
    });
    try {
      const { runSpawnOutcome: freshRun } = await import('../spawn-run.js');
      const outcome = freshRun('command', [], cause === 'overrun' ? { timeoutMs: 20_000, maxBufferBytes: 8 } : { timeoutMs: 20 });
      if (cause === 'overrun') setImmediate(() => child.stdout.emit('data', 'x'.repeat(64)));
      return await outcome;
    } finally {
      kill.mockRestore();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  }

  it('is true when the probe reports that the group does not exist', async () => {
    const outcome = await timeOutMockedChild('ESRCH', 'close');
    expect(outcome.commandEnded).toBe(true);
  });

  it('is unset while a member of the group is still alive at settle', async () => {
    const outcome = await timeOutMockedChild(undefined, 'close');
    expect(outcome.errorCode).toBe('timeout');
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.commandEnded).toBeUndefined();
  });

  it('is unset when the probe is refused with EPERM', async () => {
    const outcome = await timeOutMockedChild('EPERM', 'close');
    expect(outcome.errorCode).toBe('timeout');
    expect(outcome.commandEnded).toBeUndefined();
  });

  it('is unset when the child has exited but its stdio stays open', async () => {
    const outcome = await timeOutMockedChild('ESRCH', 'exit');
    expect(outcome.errorCode).toBe('timeout');
    expect(outcome.error).not.toContain('had not exited');
    expect(outcome.commandEnded).toBeUndefined();
  });

  it('is unset when the drain deadline settles a child that has not exited', async () => {
    const outcome = await timeOutMockedChild('ESRCH', 'nothing');
    expect(outcome.error).toContain('had not exited');
    expect(outcome.commandEnded).toBeUndefined();
  });

  it('is true for a local command that printed too much and left no group member', async () => {
    const result = await new LocalExecutor().run(['/bin/sh', '-c', 'exec yes'], { maxBufferBytes: 1000 });
    expect(result.errorCode).toBe('max-buffer');
    expect(result.commandEnded).toBe(true);
  });

  it('is unset for an overrun whose end is not proved', async () => {
    const outcome = await timeOutMockedChild(undefined, 'close', 'overrun');
    expect(outcome.errorCode).toBe('max-buffer');
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.commandEnded).toBeUndefined();
  });

  it.each([
    ['the probe is refused with EPERM', 'EPERM', 'close', false],
    ['the child has exited but its stdio stays open', 'ESRCH', 'exit', false],
    ['the drain deadline settles a child that has not exited', 'ESRCH', 'nothing', true],
  ] as const)('is unset for an overrun when %s', async (_case, probeCode, reaches, stillRunning) => {
    const outcome = await timeOutMockedChild(probeCode, reaches, 'overrun');
    expect(outcome.errorCode).toBe('max-buffer');
    expect(outcome.error?.includes('had not exited')).toBe(stillRunning);
    expect(outcome.commandEnded).toBeUndefined();
  });

  it('is unset for an overrun when only the direct child may be signalled', async () => {
    const result = await new LocalExecutor().run(['/bin/sh', '-c', 'exec yes'], {
      maxBufferBytes: 1000,
      killProcessTree: false,
    });
    expect(result.errorCode).toBe('max-buffer');
    expect(result.commandEnded).toBeUndefined();
  });

  it('is unset for an ssh run that printed too much', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-ssh-'));
    try {
      await writeFile(join(dir, 'ssh'), '#!/bin/sh\necho more than the cap\n');
      await chmod(join(dir, 'ssh'), 0o755);
      vi.stubEnv('PATH', dir);
      const result = await new SshExecutor({ host: 'lanehost' }).run(['true'], { maxBufferBytes: 4 });
      expect(result.errorCode).toBe('max-buffer');
      expect(result.commandEnded).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SshExecutor argv construction', () => {
  it('builds the exact batch-mode ssh argv with POSIX quoting', () => {
    expect(
      sshArgvFor('lanehost', ['git', '-C', '/worktree with space', 'log', "--format='%h'"]),
    ).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      'lanehost',
      '--',
      'sh',
      '-c',
      posixQuote("'git' '-C' '/worktree with space' 'log' '--format='\\''%h'\\'''"),
    ]);
    expect(posixQuote("it's")).toBe("'it'\\''s'");
  });

  /**
   * Runs `argv` through SshExecutor.run() with `node:child_process` mocked
   * (as in the existing tests) and a child that exits 0 immediately.
   */
  async function runWithMockedSpawn(argv: readonly string[]) {
    // Drop the statically cached module graph so the dynamic import below
    // re-evaluates with the mock applied (the first caller needs this too).
    vi.resetModules();
    const child = Object.assign(new EventEmitter(), {
      pid: 2_000_042_430,
      stdin: { write: () => true, end: () => {}, on: () => child },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    const spawnMock = vi.fn((..._args: unknown[]) => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
    const executor = new FreshSshExecutor({ host: 'lanehost' });
    const pending = executor.run(argv);
    setImmediate(() => child.emit('close', 0, null));
    const result = await pending;
    return { spawnMock, result };
  }

  /** One test per argument kind: the exact sshArgvFor result and the exact last three spawn arguments. */
  const argumentKinds: ReadonlyArray<{ name: string; argument: string }> = [
    { name: 'a single quote', argument: "it's" },
    { name: 'a command substitution', argument: '$(id)' },
    { name: 'a leading dash', argument: '--flag' },
    { name: 'an empty string', argument: '' },
    { name: 'a space', argument: 'a b' },
    { name: 'a backslash', argument: 'a\\b' },
    { name: 'a newline', argument: 'a\nb' },
  ];

  for (const kind of argumentKinds) {
    it(`carries ${kind.name} through the explicit sh -c unchanged`, async () => {
      // The exact twice-quoted command line: posixQuote applied to the
      // space-joined posixQuoted words.
      const twiceQuoted = posixQuote([kind.argument].map(posixQuote).join(' '));
      expect(sshArgvFor('lanehost', [kind.argument])).toEqual([
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=15',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=3',
        'lanehost',
        '--',
        'sh',
        '-c',
        twiceQuoted,
      ]);
      try {
        const { spawnMock, result } = await runWithMockedSpawn([kind.argument]);
        expect(result.exitCode).toBe(0);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(spawnMock.mock.calls[0][0]).toBe('ssh');
        expect((spawnMock.mock.calls[0][1] as string[]).slice(-3)).toEqual([
          'sh',
          '-c',
          twiceQuoted,
        ]);
      } finally {
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    });
  }

  it('refuses an empty argv without spawning any subprocess', async () => {
    const spawnMock = vi.fn();
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: 'lanehost' });
      const result = await executor.run([]);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.error).toContain('empty argv');
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('refuses a NUL byte in the first, a middle, and the last argument without spawning', async () => {
    const spawnMock = vi.fn();
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: 'lanehost' });
      const cases: readonly string[][] = [
        ['\0', 'status'],
        ['git', '\0', 'status'],
        ['git', 'status', '\0'],
      ];
      for (const argv of cases) {
        const result = await executor.run(argv);
        expect(result.exitCode).toBeNull();
        expect(result.signal).toBeNull();
        expect(result.stdout).toBe('');
        expect(result.stderr).toBe('');
        expect(result.error).toContain('NUL');
        // The refused argument is never echoed back in the error string.
        expect(result.error).not.toContain('\0');
      }
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('round-trips every argument kind byte-identical through a real /bin/sh', async () => {
    const args = ["it's", '$(id)', '--flag', '', 'a b', 'a\\b', 'a\nb', '!'];
    // The remote program is `printf '%s\0' "$@"`: every round-tripped word
    // reaches printf as one argument and is emitted NUL-terminated, so the
    // NUL-split output must equal the original argv byte for byte.
    const sshArgv = sshArgvFor('lanehost', ['printf', '%s\\0', ...args]);
    // The remote-command part is everything after '--', joined with spaces
    // the way ssh joins it into one command string for the login shell.
    const commandStart = sshArgv.indexOf('--') + 1;
    const remoteCommandLine = sshArgv.slice(commandStart).join(' ');
    const outcome = await runSpawnOutcome('/bin/sh', ['-c', remoteCommandLine]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.error).toBeUndefined();
    const roundTripped = outcome.stdout.split('\0');
    // printf terminates every argument with a NUL, including the last.
    expect(roundTripped[roundTripped.length - 1]).toBe('');
    expect(roundTripped.slice(0, -1)).toEqual(args);
  });

  it('refuses an unsafe host without spawning any subprocess', async () => {
    const spawnMock = vi.fn();
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: '-oProxyCommand=x' });
      const result = await executor.run(['git', 'status']);
      expect(result.exitCode).toBeNull();
      expect(result.error).toContain('unsafe SSH host');
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('writes input to the ssh client stdin and closes it, and carries the env', async () => {
    let written = '';
    let ended = false;
    const child = Object.assign(new EventEmitter(), {
      pid: 2_000_042_424,
      stdin: {
        write: (chunk: string) => {
          written += chunk;
          return true;
        },
        end: () => {
          ended = true;
        },
        on: () => child,
      },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn((signal?: NodeJS.Signals) => {
        if (signal === 'SIGKILL') setImmediate(() => child.emit('close', null, 'SIGKILL'));
      }),
    });
    const spawnMock = vi.fn((..._args: unknown[]) => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: 'lanehost' });
      const pending = executor.run(['cat'], { input: 'remote-stdin-bytes', env: { HOME: '/h' } });
      setImmediate(() => {
        child.emit('close', 0, null);
      });
      const result = await pending;
      expect(result.exitCode).toBe(0);
      expect(written).toBe('remote-stdin-bytes');
      expect(ended).toBe(true);
      expect(spawnMock.mock.calls[0][0]).toBe('ssh');
      expect(
        (spawnMock.mock.calls[0][2] as { env?: Record<string, string> } | undefined)?.env,
      ).toEqual({ HOME: '/h' });
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('kills a hung remote command at the timeout instead of leaving stdin open', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 2_000_042_425,
      exitCode: null,
      signalCode: null,
      stdin: { write: () => true, end: () => {}, on: () => child },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn((signal?: NodeJS.Signals) => {
        if (signal === 'SIGKILL') setImmediate(() => child.emit('close', null, 'SIGKILL'));
      }),
    });
    const spawnMock = vi.fn((..._args: unknown[]) => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: 'lanehost' });
      const pending = executor.run(['sleep', '999'], { input: 'ignored', timeoutMs: 300 });
      const result = await pending;
      expect(result.exitCode).toBeNull();
      expect(result.error).toContain('timeout');
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});

describe('WorkspaceAdapter with a fake executor', () => {
  it('runs git through the executor and reads the status porcelain output', async () => {
    const { executor, calls } = fakeExecutor((call) => {
      if (call.argv.includes('config') || call.argv.includes('ls-files')) return { stdout: '' };
      return call.argv.includes('rev-parse')
        ? { stdout: 'commit1234567\n' }
        : { stdout: ' M src/a.ts\n?? notes.md\n' };
    });
    const adapter = new WorkspaceAdapter({ executor: executor });
    const inspection = await adapter.inspectWorktree({
      worktreePath: '/wt',
      baseCommit: 'commit1234567',
      expectedArtifactPaths: ['.lane/notes.md'],
    });
    expect(inspection.checkedOutCommit).toBe('commit1234567');
    expect(inspection.uncommittedPaths).toEqual(['src/a.ts']);
    expect(inspection.untrackedPaths).toEqual(['notes.md']);
    const firstGitCall = calls.find((call) => call.argv.includes('git'));
    expect(firstGitCall).toBeDefined();
    const at = firstGitCall!.argv.indexOf('git');
    expect(firstGitCall!.argv.slice(at, at + 3)).toEqual(['git', '-C', '/wt']);
    // Existence probes run as commands through the executor, not the local fs.
    expect(calls.some((call) => call.argv[0] === 'test' && call.argv[1] === '-e')).toBe(true);
  });

  it('reads a worktree file through the executor and reports absence as null', async () => {
    const { executor } = fakeExecutor((call, index) =>
      index === 0 ? { stdout: 'manifest-bytes' } : { exitCode: 1 },
    );
    const adapter = new WorkspaceAdapter({ executor: executor });
    expect(await adapter.readWorktreeFile('/wt', '.lane/brief-manifest.json')).toBe('manifest-bytes');
    expect(await adapter.readWorktreeFile('/wt', '.lane/missing.json')).toBeNull();
  });
});

describe('AttemptArtifactAdapter with a fake executor', () => {
  it('places a frozen brief through one stdin write for each file, byte-identical', async () => {
    const { executor, calls } = fakeExecutor(() => ({}));    const adapter = new AttemptArtifactAdapter({ executor: executor });
    const result = await adapter.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: '# Brief with \'quotes\' and $vars',
      manifestJson: '{"k":1}',
    });
    expect(result.outcome).toBe('placed');
    const writes = calls.filter((call) => call.options?.input !== undefined);
    expect(writes.map((call) => call.argv.slice(4, 6))).toEqual([
      ['/wt', 'brief.md'],
      ['/wt', 'brief-manifest.json'],
    ]);
    expect(writes[0].options?.input).toBe('# Brief with \'quotes\' and $vars');
    expect(writes[1].options?.input).toBe('{"k":1}');
  });

  it('refuses a brief whose target paths are not gitignored', async () => {
    const { executor } = fakeExecutor((_call, index) => (index === 0 ? { exitCode: 1 } : {}));
    const adapter = new AttemptArtifactAdapter({ executor: executor });
    const result = await adapter.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: '# Brief',
      manifestJson: '{}',
    });
    expect(result.outcome).toBe('refused');
  });

  it('places the frozen brief through the recorded host\'s executor; without one it keeps the local executor (KF-8)', async () => {
    const recordedHostCalls: unknown[] = [];
    const local = fakeExecutor(() => ({}));
    const remote = fakeExecutor(() => ({}));
    const adapter = new AttemptArtifactAdapter({
      executor: local.executor,
      executorForRecordedHost: (recorded) => {
        recordedHostCalls.push(recorded);
        return { ok: true, executor: remote.executor };
      },
    });
    const recordedHost = {
      kind: 'opencode' as const,
      hostName: 'lane-ssh',
      remotePort: 41002,
      host: 'lane-ssh',
      agent: null,
      model: null,
      variant: null,
    };
    const placed = await adapter.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: '# Brief',
      manifestJson: '{}',
      recordedHost,
    });
    expect(placed.outcome).toBe('placed');
    expect(recordedHostCalls).toEqual([recordedHost]);
    expect(remote.calls.length).toBeGreaterThan(0);
    expect(local.calls).toHaveLength(0);

    // Manual prepare carries no recorded host: the recorded-host resolver is
    // not consulted and the configured local executor runs.
    const manual = await adapter.placeFrozenBrief({
      attemptId: 'att-2',
      worktreePath: '/wt',
      proseMarkdown: '# Brief',
      manifestJson: '{}',
    });
    expect(manual.outcome).toBe('placed');
    expect(recordedHostCalls).toHaveLength(1);
    expect(local.calls.length).toBeGreaterThan(0);
  });

  it('verifies ignored paths through the recorded host\'s executor; without one it keeps the local executor (KF-8)', async () => {
    const recordedHostCalls: unknown[] = [];
    const local = fakeExecutor((call) => (call.argv[0] === 'git' ? { exitCode: 0 } : {}));
    const remote = fakeExecutor((call) => (call.argv[0] === 'git' ? { exitCode: 0 } : {}));
    const adapter = new AttemptArtifactAdapter({
      executor: local.executor,
      executorForRecordedHost: (recorded) => {
        recordedHostCalls.push(recorded);
        return { ok: true, executor: remote.executor };
      },
    });
    const recordedHost = {
      kind: 'opencode' as const,
      hostName: 'lane-ssh',
      remotePort: 41002,
      host: 'lane-ssh',
      agent: null,
      model: null,
      variant: null,
    };
    const verified = await adapter.verifyIgnoredPaths({
      worktreePath: '/wt',
      candidatePaths: ['.lane/brief.md'],
      recordedHost,
    });
    expect(verified).toEqual({ outcome: 'ignored', checkedPaths: ['.lane/brief.md'] });
    expect(recordedHostCalls).toEqual([recordedHost]);
    expect(remote.calls.length).toBeGreaterThan(0);
    expect(local.calls).toHaveLength(0);

    // Without a recorded host the resolver is not consulted and the
    // configured local executor runs.
    const manual = await adapter.verifyIgnoredPaths({
      worktreePath: '/wt',
      candidatePaths: ['.lane/brief.md'],
    });
    expect(manual).toEqual({ outcome: 'ignored', checkedPaths: ['.lane/brief.md'] });
    expect(recordedHostCalls).toHaveLength(1);
    expect(local.calls.length).toBeGreaterThan(0);
  });

  it('collects artifacts through the executor with the recorded head and notes', async () => {
    const { executor } = fakeExecutor((_call, index) => {
      // rev-parse HEAD, rev-list, then existence probes.
      if (index === 0) return { stdout: 'head111\n' };
      if (index === 1) return { stdout: 'head111\nbase000\n' };
      if (index === 2) return { exitCode: 0 }; // .lane/notes.md exists (notes probe)
      if (index === 3) return { exitCode: 0 }; // .lane/notes.md exists (artifact probe)
      return { stdout: 'head111\n' }; // closing rev-parse HEAD
    });
    const adapter = new AttemptArtifactAdapter({ executor: executor });
    const result = await adapter.collectCompletedAttemptArtifacts({
      attemptId: 'att-1',
      worktreePath: '/wt',
      baseCommit: 'base000',
      expectedArtifactPaths: [],
      completionReceipt: {
        attemptId: 'att-1',
        sessionId: 'sess-1',
        endedAtIso: '2026-10-16T00:00:00.000Z',
        authoritative: true,
        exitStatus: 0,
        stoppedByRequest: false,
      },
    });
    expect(result.outcome).toBe('collected');
    const artifacts = (result as { artifacts?: { headCommit: string; notes: string; collectedArtifactPaths: string[] } }).artifacts;
    expect(artifacts?.headCommit).toBe('head111');
    expect(artifacts?.notes).toBe('present');
    expect(artifacts?.collectedArtifactPaths).toEqual(['.lane/notes.md']);
  });

  const collectionRequest = {
    attemptId: 'att-1',
    worktreePath: '/wt',
    baseCommit: 'base000',
    expectedArtifactPaths: ['out.txt'],
    completionReceipt: {
      attemptId: 'att-1',
      sessionId: 'sess-1',
      endedAtIso: '2026-10-16T00:00:00.000Z',
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
  };

  /** Answers each `rev-parse HEAD` in turn; the commit list and probes succeed. */
  function headSequenceExecutor(...heads: Partial<CommandRunResult>[]) {
    let headReads = 0;
    return fakeExecutor((call) => {
      if (call.argv.includes('rev-parse')) return heads[headReads++] ?? { exitCode: 128 };
      if (call.argv.includes('rev-list')) return { stdout: 'head111\nmid0000\n' };
      return {};
    });
  }

  it('refuses a collection when the head moved while it ran', async () => {
    const { executor, calls } = headSequenceExecutor({ stdout: 'head111\n' }, { stdout: 'head222\n' });
    const adapter = new AttemptArtifactAdapter({ executor });
    const result = await adapter.collectCompletedAttemptArtifacts(collectionRequest);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'The worktree head changed during the collection',
    });
    // The closing read runs after the last file probe.
    expect(calls.at(-1)?.argv).toContain('rev-parse');
    expect(calls.at(-2)?.argv).toEqual(['test', '-e', '/wt/.lane/notes.md']);
  });

  it('lists commits up to the head it read', async () => {
    const { executor, calls } = headSequenceExecutor({ stdout: 'head111\n' }, { stdout: 'head111\n' });
    const adapter = new AttemptArtifactAdapter({ executor });
    const result = await adapter.collectCompletedAttemptArtifacts(collectionRequest);
    const listCall = calls.find((call) => call.argv.includes('rev-list'));
    expect(listCall?.argv.slice(-2)).toEqual(['rev-list', 'base000..head111']);
    expect(result).toEqual({
      outcome: 'collected',
      artifacts: {
        headCommit: 'head111',
        commitsSinceBase: ['head111', 'mid0000'],
        collectedArtifactPaths: ['out.txt', '.lane/notes.md'],
        notes: 'present',
      },
    });
  });

  it('throws when the closing head read fails', async () => {
    const { executor } = headSequenceExecutor(
      { stdout: 'head111\n' },
      { exitCode: 128, stderr: 'fatal: unreadable' },
    );
    const adapter = new AttemptArtifactAdapter({ executor });
    await expect(adapter.collectCompletedAttemptArtifacts(collectionRequest)).rejects.toThrow(
      /^Unable to read HEAD commit in \/wt: .*fatal: unreadable/,
    );
  });

  it('refuses an empty head before it lists commits', async () => {
    const { executor, calls } = headSequenceExecutor({ stdout: ' \n' }, { stdout: ' \n' });
    const adapter = new AttemptArtifactAdapter({ executor });
    const result = await adapter.collectCompletedAttemptArtifacts(collectionRequest);
    expect(result).toEqual({ outcome: 'refused', reason: 'The worktree has no head commit' });
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toContain('rev-parse');
  });
});

  const sessionRequest = {
    attemptId: 'att-1',
    worktreePath: '/wt',
    briefPackagePath: '/wt/.lane/brief.md',
    baseCommit: 'base000',
    stepLimit: 10,
    timeLimitSeconds: 60,
    model: 'glm-5.3',
    requiredCapabilities: {
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    },
  } as const;

  describe('ExecutionRunnerAdapter with a fake executor', () => {
  it('starts a session through the executor and parses the session id', async () => {
    const { executor, calls } = fakeExecutor((_call, index) =>
      index === 0 ? { stdout: '{"sessionID":"ses_abc123"}\n' } : {},
    );
    const adapter = new ExecutionRunnerAdapter({
      executor: executor,
      remotePort: 4321,
      ocmRunBin: '/bin/echo',
    });
    const result = await adapter.startSession(sessionRequest);
    expect(result.outcome).toBe('started');
    expect((result as { sessionId: string }).sessionId).toBe('ses_abc123');
    expect(calls[0].argv[0]).toBe('/bin/echo');
    expect(calls[0].options?.env?.OCM_REMOTE_PORT).toBe('4321');
  });

  it('applies buildRunnerEnv on the executor path: allow-list plus OCM overrides, never secrets', async () => {
    const previousToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'gh-secret-token';
    try {
      const withPort = fakeExecutor(() => ({}));
      const withPortAdapter = new ExecutionRunnerAdapter({
        executor: withPort.executor,
        remotePort: 4321,
        ocmRunBin: '/bin/echo',
      });
      await withPortAdapter.startSession(sessionRequest);
      const envWithPort = withPort.calls[0].options?.env;
      // The OCM override travels alongside the allow-listed host variables.
      expect(envWithPort?.OCM_REMOTE_PORT).toBe('4321');
      expect(typeof envWithPort?.PATH).toBe('string');
      expect(typeof envWithPort?.HOME).toBe('string');
      // A planted credential is stripped.
      expect(envWithPort?.GH_TOKEN).toBeUndefined();
      // The runner output budget matches the reviewed 64 MiB.
      expect(withPort.calls[0].options?.maxBufferBytes).toBe(64 * 1024 * 1024);

      const withoutPort = fakeExecutor(() => ({}));
      const withoutPortAdapter = new ExecutionRunnerAdapter({
        executor: withoutPort.executor,
        ocmRunBin: '/bin/echo',
      });
      await withoutPortAdapter.startSession(sessionRequest);
      const envWithoutPort = withoutPort.calls[0].options?.env;
      expect(envWithoutPort?.OCM_REMOTE_PORT).toBeUndefined();
      expect(typeof envWithoutPort?.PATH).toBe('string');
      expect(typeof envWithoutPort?.HOME).toBe('string');
      expect(envWithoutPort?.GH_TOKEN).toBeUndefined();
    } finally {
      if (previousToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousToken;
    }
  });

  it('reports an executor spawn failure as an unknown outcome', async () => {
    const { executor } = fakeExecutor((_call, index) =>
      index === 0 ? { exitCode: null, error: 'spawn failed' } : {},
    );
    const adapter = new ExecutionRunnerAdapter({
      executor: executor,
      remotePort: 4321,
      ocmRunBin: '/bin/echo',
    });
    const result = await adapter.startSession(sessionRequest);
    expect(result.outcome).toBe('unknown');
  });
});

describe('resolveRoleExecutors', () => {
  it('maps a v1 installation to the owner hosts: worktree ssh host, runner host, port kept separate', () => {
    const executors = resolveRoleExecutors({
      worktree: { sshHost: 'lanehost' },
      runner: { host: 'tunnel-host', ocmRunBin: '/opt/ocm-run' },
      verification: { sshHost: 'verifier.internal', procedures: {} },
    });
    expect(executors.orchestrator).toBeInstanceOf(LocalExecutor);
    expect(executors.worktree).toBeInstanceOf(SshExecutor);
    expect(executors.verifier).toBeInstanceOf(SshExecutor);
  });

  it('keeps runner.host and runner.ocmRunBin out of the executor mapping', () => {
    // runner.host is the OCM_HOST tunnel target, never the worktree executor.
    const executors = resolveRoleExecutors({
      runner: { host: 'tunnel-host', ocmRunBin: '/opt/ocm-run' },
    });
    expect(executors.worktree).toBeInstanceOf(LocalExecutor);
    expect(executors.verifier).toBeInstanceOf(LocalExecutor);
  });

  it('never constructs an SshExecutor for a single-machine v2 installation', () => {
    const executors = resolveRoleExecutors({
      hosts: {
        devbox: {
          transport: 'local',
          worktreeRoot: '/srv/fleet',
          roles: ['orchestrator', 'lane-runner', 'verifier'],
        },
      },
    });
    expect(executors.orchestrator).toBeInstanceOf(LocalExecutor);
    expect(executors.worktree).toBeInstanceOf(LocalExecutor);
    expect(executors.verifier).toBeInstanceOf(LocalExecutor);
  });

  it('picks ssh executors per role from a multi-machine v2 installation', () => {
    const executors = resolveRoleExecutors({
      hosts: {
        lane: { transport: 'ssh', sshAlias: 'lane-host', roles: ['lane-runner'] },
        verify: { transport: 'ssh', sshAlias: 'verify-host', roles: ['verifier'] },
        here: { transport: 'local', roles: ['orchestrator'] },
      },
    });
    expect(executors.worktree).toBeInstanceOf(SshExecutor);
    expect(executors.verifier).toBeInstanceOf(SshExecutor);
    expect(executors.orchestrator).toBeInstanceOf(LocalExecutor);
  });

  it('lets a root override win over the installation mapping', () => {
    const executors = resolveRoleExecutors(
      { hosts: { devbox: { transport: 'local', roles: ['lane-runner'] } } },
      { worktreeSshHost: 'override-host' },
    );
    expect(executors.worktree).toBeInstanceOf(SshExecutor);
  });

  it('selects a local executor for an undefined or local host spec', () => {
    expect(executorForHost(undefined)).toBeInstanceOf(LocalExecutor);
    expect(executorForHost({ transport: 'local' })).toBeInstanceOf(LocalExecutor);
  });

  it('refuses an ssh host spec without an sshAlias instead of silently going local', () => {
    expect(() => executorForHost({ transport: 'ssh' })).toThrow(/sshAlias/);
    expect(() =>
      resolveRoleExecutors({
        hosts: { broken: { transport: 'ssh', roles: ['lane-runner'] } },
      }),
    ).toThrow(/sshAlias/);
  });
});

describe('executorForInstallationHost', () => {
  it('refuses a host that declares no transport instead of running it locally', () => {
    expect(executorForInstallationHost({ orch: {} }, 'orch')).toEqual({
      ok: false,
      reason: 'host orch declares no transport',
    });
  });

  it('refuses every name when hosts is undefined with the no-v2 reason', () => {
    expect(executorForInstallationHost(undefined, 'orch')).toEqual({
      ok: false,
      reason: 'no v2 installation names lane hosts',
    });
  });

  it('refuses a host that is not an own property with the installation reason', () => {
    expect(executorForInstallationHost({ orch: { transport: 'local' } }, 'missing-host')).toEqual({
      ok: false,
      reason: 'host missing-host is not in the installation',
    });
  });

  it('builds a local executor for a local host spec', () => {
    const result = executorForInstallationHost(
      { orch: { transport: 'local', roles: ['orchestrator'] } },
      'orch',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.executor).toBeInstanceOf(LocalExecutor);
    }
  });

  it('builds an ssh executor from a host alias', () => {
    const result = executorForInstallationHost(
      { 'runner-1': { transport: 'ssh', sshAlias: 'runner-host', roles: ['lane-runner'] } },
      'runner-1',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.executor).toBeInstanceOf(SshExecutor);
    }
  });

  it('reports an executorForHost throw as a refused reason', () => {
    const result = executorForInstallationHost(
      { broken: { transport: 'ssh' } },
      'broken',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('sshAlias');
    }
  });
});

/**
 * A never-exiting child: only the process-tree kill can end it. That kill really signals the group named by `pid`,
 * so every made-up pid in this file lies above the largest one a system hands out.
 */
function hungChild(pid: number) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdin: { write: () => true, end: () => {}, on: () => child },
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn((signal?: NodeJS.Signals) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        queueMicrotask(() => child.emit('close', null, signal));
      }
      return true;
    }),
  });
  return child;
}

/** A scripted child that exits 0 right after spawn (next microtask). */
function quickChild(pid: number) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdin: { write: () => true, end: () => {}, on: () => child },
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  queueMicrotask(() => child.emit('close', 0, null));
  return child;
}

function setProcessEnv(key: string, value: string | undefined): () => void {
  const previous = process.env[key];
  process.env[key] = value;
  return () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  };
}

describe('default child environment (spawn-run allow-list)', () => {
  it('keeps a planted GH_TOKEN out of a local child environment when no env is given', async () => {
    const restore = setProcessEnv('GH_TOKEN', 'gh-secret-token');
    try {
      const result = await new LocalExecutor().run(['/bin/sh', '-c', 'printf %s "$GH_TOKEN"']);
      expect(result.exitCode).toBe(0);
      // The credential never reached the child.
      expect(result.stdout).toBe('');
    } finally {
      restore();
    }
  });

  it('keeps the allow-listed working set for a local child and drops SSH_AUTH_SOCK', async () => {
    const restore = setProcessEnv('SSH_AUTH_SOCK', '/tmp/planted-agent.sock');
    try {
      const path_ = await new LocalExecutor().run(['/bin/sh', '-c', 'printf %s "$PATH"']);
      expect(path_.exitCode).toBe(0);
      expect(path_.stdout.length).toBeGreaterThan(0);
      expect(path_.stdout).toBe(process.env.PATH);
      const agent = await new LocalExecutor().run(['/bin/sh', '-c', 'printf %s "$SSH_AUTH_SOCK"']);
      expect(agent.exitCode).toBe(0);
      // SSH_AUTH_SOCK is an ssh-only allowance; a local child never sees it.
      expect(agent.stdout).toBe('');
    } finally {
      restore();
    }
  });

  it('treats an explicit env as the complete environment instead of merging the allow-list', async () => {
    const restore = setProcessEnv('GH_TOKEN', 'gh-secret-token');
    try {
      const result = await new LocalExecutor().run(
        ['/bin/sh', '-c', 'printf %s "$LANE_EXECUTOR_TEST_VAR|$GH_TOKEN"'],
        { env: { LANE_EXECUTOR_TEST_VAR: 'explicit-wins' } },
      );
      expect(result.exitCode).toBe(0);
      // The explicit variable travels; nothing else (the planted token) is
      // merged in behind the caller's back.
      expect(result.stdout).toBe('explicit-wins|');
    } finally {
      restore();
    }
  });

  it('gives the ssh client an allow-listed environment: GH_TOKEN stripped, SSH_AUTH_SOCK kept', async () => {
    const restoreToken = setProcessEnv('GH_TOKEN', 'gh-secret-token');
    const restoreSock = setProcessEnv('SSH_AUTH_SOCK', '/tmp/planted-agent.sock');
    const child = Object.assign(new EventEmitter(), {
      pid: 2_000_042_426,
      stdin: { write: () => true, end: () => {}, on: () => child },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    const spawnMock = vi.fn((..._args: unknown[]) => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    try {
      const { SshExecutor: FreshSshExecutor } = await import('../SshExecutor.adapter.js');
      const executor = new FreshSshExecutor({ host: 'lanehost' });
      const pending = executor.run(['git', 'status']);
      setImmediate(() => child.emit('close', 0, null));
      const result = await pending;
      expect(result.exitCode).toBe(0);
      const env = (spawnMock.mock.calls[0][2] as { env?: Record<string, string> } | undefined)?.env;
      expect(env).toBeDefined();
      expect(env?.GH_TOKEN).toBeUndefined();
      // The ssh transport keeps the host's agent socket.
      expect(env?.SSH_AUTH_SOCK).toBe('/tmp/planted-agent.sock');
      expect(typeof env?.PATH).toBe('string');
      expect(typeof env?.HOME).toBe('string');
    } finally {
      restoreToken();
      restoreSock();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});

describe('default run timeout (spawn-run)', () => {
  it('kills a hung command at the 60s default and reports the failure, never success', async () => {
    const child = hungChild(2_000_042_427);
    const spawnMock = vi.fn(() => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    vi.useFakeTimers();
    try {
      const { runSpawnOutcome: freshRunSpawnOutcome } = await import('../spawn-run.js');
      const pending = freshRunSpawnOutcome('/bin/sleep', ['999']);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      const outcome = await pending;
      expect(outcome.exitCode).toBeNull();
      expect(outcome.signal).toBe('SIGTERM');
      expect(outcome.error).toContain('60000ms timeout');
    } finally {
      vi.useRealTimers();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('still completes a fast command normally under the default budget', async () => {
    const outcome = await runSpawnOutcome('/bin/echo', ['fleet']);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('fleet\n');
    expect(outcome.error).toBeUndefined();
  });

  it('decodes multi-byte UTF-8 characters split across stdout chunks without replacement characters', async () => {
    const outcome = await runSpawnOutcome(process.execPath, [
      '-e',
      'process.stdout.write(Buffer.from([0xe2,0x80])); setTimeout(() => process.stdout.write(Buffer.from([0x94])), 50)',
    ]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('—');
    expect(outcome.stdout).not.toContain('\ufffd');
  });

  it('decodes multi-byte UTF-8 characters split across stderr chunks without replacement characters', async () => {
    const outcome = await runSpawnOutcome(process.execPath, [
      '-e',
      'process.stderr.write(Buffer.from([0xe2,0x80])); setTimeout(() => process.stderr.write(Buffer.from([0x94])), 50)',
    ]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe('—');
    expect(outcome.stderr).not.toContain('\ufffd');
  });
});

describe('explicit per-command budgets through the adapters', () => {
  it('WorkspaceAdapter gives every git command and test probe a 60s budget', async () => {
    const { executor, calls } = fakeExecutor((call) => {
      if (call.argv.includes('config') || call.argv.includes('ls-files')) return { stdout: '' };
      if (call.argv.includes('rev-parse')) return { stdout: 'base0000\n' };
      if (call.argv.includes('status')) return { stdout: '' };
      return { exitCode: 1 };
    });
    const adapter = new WorkspaceAdapter({ executor: executor });
    await adapter.inspectWorktree({
      worktreePath: '/wt',
      baseCommit: 'base0000',
      expectedArtifactPaths: [],
    });
    const gitCalls = calls.filter((call) => call.argv.includes('git'));
    const probeCalls = calls.filter((call) => call.argv[0] === 'test');
    expect(gitCalls.length).toBeGreaterThanOrEqual(2);
    expect(probeCalls.length).toBeGreaterThanOrEqual(1); // residue probes
    for (const call of [...gitCalls, ...probeCalls]) {
      expect(call.options?.timeoutMs).toBe(60_000);
    }
  });

  it('WorkspaceAdapter gives cat reads a 60s budget', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'file-bytes' }));
    const adapter = new WorkspaceAdapter({ executor: executor });
    await adapter.readWorktreeFile('/wt', '.lane/brief.md');
    expect(calls).toHaveLength(1);
    expect(calls[0].argv[0]).toBe('cat');
    expect(calls[0].options?.timeoutMs).toBe(60_000);
  });

  it('AttemptArtifactAdapter gives brief writes 120s and every other command 60s', async () => {
    const { executor, calls } = fakeExecutor(() => ({}));
    const adapter = new AttemptArtifactAdapter({ executor: executor });
    const result = await adapter.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: '# Brief',
      manifestJson: '{}',
    });
    expect(result.outcome).toBe('placed');
    const writes = calls.filter((call) => call.options?.input !== undefined);
    expect(writes).toHaveLength(2);
    for (const call of writes) {
      expect(call.options?.timeoutMs).toBe(120_000);
    }
    const otherCalls = calls.filter((call) => call.options?.input === undefined);
    expect(otherCalls).toHaveLength(3); // folder check + 2x check-ignore
    for (const call of otherCalls) {
      expect(call.options?.timeoutMs).toBe(60_000);
    }
  });

  it('AttemptArtifactAdapter gives brief reads a 60s budget', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: '{}' }));
    const adapter = new AttemptArtifactAdapter({ executor: executor });
    await adapter.readBriefManifest('/wt');
    expect(calls).toHaveLength(1);
    expect(calls[0].argv.at(-1)).toBe('/wt/.lane/brief-manifest.json');
    expect(calls[0].options?.timeoutMs).toBe(60_000);
  });
});

describe('a hung command through an adapter is killed at its budget', () => {
  it('WorkspaceAdapter: a hung rev-parse dies at the 60s budget after the configuration and index reads and the inspection fails, never succeeds', async () => {
    const child = hungChild(2_000_042_428);
    const spawnMock = vi.fn((_file: string, args: readonly string[]) =>
      args.includes('config') ? quickChild(2_000_042_430) : args.includes('ls-files') ? quickChild(2_000_042_431) : child,
    );
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    vi.useFakeTimers();
    try {
      const { LocalExecutor: FreshLocalExecutor } = await import('../LocalExecutor.adapter.js');
      const { WorkspaceAdapter: FreshWorkspaceAdapter } = await import(
        '../WorkspaceAdapter.adapter.js'
      );
      const adapter = new FreshWorkspaceAdapter({ executor: new FreshLocalExecutor() });
      const pending = adapter.inspectWorktree({
        worktreePath: '/wt',
        baseCommit: 'base0000',
        expectedArtifactPaths: [],
      });
      // Attach the rejection expectation before the kill lands, so the
      // rejection is never unhandled.
      const expectation = expect(pending).rejects.toThrow(/rev-parse HEAD failed/);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      await expectation;
      expect(spawnMock).toHaveBeenCalledTimes(3);
      const spawned = spawnMock.mock.calls.map((call) => call[1] as readonly string[]);
      expect(spawned[0]).toContain('config');
      expect(spawned[1]).toContain('ls-files');
      expect(spawned[2]).toContain('rev-parse');
    } finally {
      vi.useRealTimers();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('AttemptArtifactAdapter: a hung brief write dies at the 120s budget and the brief is refused, never placed', async () => {
    let nextPid = 2_000_043_000;
    const hung = hungChild(2_000_042_429);
    const spawnMock = vi.fn((_file: string, args: readonly string[]) =>
      args.includes('brief.md') ? hung : quickChild(nextPid++),
    );
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    vi.useFakeTimers();
    try {
      const { LocalExecutor: FreshLocalExecutor } = await import('../LocalExecutor.adapter.js');
      const { AttemptArtifactAdapter: FreshAttemptArtifactAdapter } = await import(
        '../AttemptArtifactAdapter.adapter.js'
      );
      const adapter = new FreshAttemptArtifactAdapter({ executor: new FreshLocalExecutor() });
      const pending = adapter.placeFrozenBrief({
        attemptId: 'att-1',
        worktreePath: '/wt',
        proseMarkdown: '# Brief',
        manifestJson: '{}',
      });
      await vi.advanceTimersByTimeAsync(119_999);
      expect(hung.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(hung.kill).toHaveBeenCalledWith('SIGTERM');
      const result = await pending;
      expect(result.outcome).toBe('refused');
      expect((result as { reason?: string }).reason).toContain('120000ms timeout');
    } finally {
      vi.useRealTimers();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});

describe('a timed-out child never reports a real exit code (spawn-run close handler)', () => {
  it('a child that traps SIGTERM and exits 0 still reports exitCode null with an error', async () => {
    const result = await runSpawnOutcome('/bin/sh', ['-c', 'trap "exit 0" TERM; sleep 30'], {
      timeoutMs: 300,
    });
    expect(result.exitCode).toBeNull();
    expect(result.error).toBeDefined();
    expect(result.error).not.toBe('');
  });

  it('kills the whole process tree: the grandchild is gone after the timeout', async () => {
    const result = await runSpawnOutcome(
      '/bin/sh',
      ['-c', 'sleep 999 & echo $!; wait'],
      { timeoutMs: 300 },
    );
    expect(result.exitCode).toBeNull();
    expect(result.error).toBeDefined();
    const grandchildPid = Number(result.stdout.trim().split('\n')[0]);
    expect(Number.isFinite(grandchildPid)).toBe(true);
    // The kill is asynchronous and the orphan is reaped by init, so poll briefly.
    const isAlive = (): boolean => {
      try {
        process.kill(grandchildPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 3000;
    while (isAlive() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isAlive()).toBe(false);
  });
});

describe('exit code null is failure/unknown, never an answer (adapters)', () => {
  it('WorkspaceAdapter: a null-exit-code probe throws instead of reporting absence', async () => {
    const { executor } = fakeExecutor(() => ({ exitCode: null, error: 'timeout' }));
    const adapter = new WorkspaceAdapter({ executor: executor });
    await expect(
      adapter.inspectWorktree({
        worktreePath: '/wt',
        baseCommit: 'base0000',
        expectedArtifactPaths: [],
      }),
    ).rejects.toThrow();
  });

  it('AttemptArtifactAdapter: a null-exit-code check-ignore throws instead of "not ignored"', async () => {
    const { executor } = fakeExecutor(() => ({ exitCode: null, error: 'timeout' }));
    const adapter = new AttemptArtifactAdapter({ executor: executor });
    await expect(
      adapter.verifyIgnoredPaths({ worktreePath: '/wt', candidatePaths: ['.lane/brief.md'] }),
    ).rejects.toThrow(/check-ignore failed/);
  });
});

describe('runner start budget (ExecutionRunnerAdapter)', () => {
  it('runs the start under the start budget plus grace and reports a timed-out start as unknown, never started', async () => {
    const { executor, calls } = fakeExecutor(() => ({ exitCode: null, error: 'timeout' }));
    const adapter = new ExecutionRunnerAdapter({
      executor: executor,
      remotePort: 4321,
      ocmRunBin: '/bin/echo',
      startBudgetSeconds: 10,
    });
    const result = await adapter.startSession(sessionRequest);
    expect(result.outcome).toBe('unknown');
    // 10 s budget + 60 s grace.
    expect(calls[0].options?.timeoutMs).toBe(70_000);
    // The --status lookup after the ambiguous start is bounded too.
    expect(calls[1]?.argv.slice(1, 3)).toEqual(['--status', '--dir']);
    expect(calls[1]?.options?.timeoutMs).toBe(30_000);
  });
});

describe('killed runs keep their output', () => {
  it('a timed-out execFile start throws RunnerSubprocessError with the output printed before the kill', async () => {
    const failure = await runViaExecFile(
      'sh',
      ['-c', 'echo "ocm-run: session started: ses_q (detached)"; exec sleep 5'],
      undefined,
      undefined,
      { timeoutMs: 300 },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(RunnerSubprocessError);
    expect((failure as RunnerSubprocessError).stdout).toContain('ses_q');
  });

  it('settles when a surviving grandchild holds the pipes open (killProcessTree false)', async () => {
    await timedOutWithGrandchild(
      (grandchild) => `echo before; ${grandchild} & echo $! > "$1"; exec sleep 60`,
      { killProcessTree: false },
      (result, alive) => {
        // It still holds the pipes, so the run did not wait for it.
        expect(alive()).toBe(true);
        expect(result.exitCode).toBeNull();
        expect(result.stdout).toContain('before');
      },
    );
  }, 60_000);
});

describe('LocalExecutor killProcessTree option', () => {
  // The grandchild's own output goes to /dev/null so it never holds the
  // child's stdio pipes open; the child keeps running until the timeout.
  const script = (grandchild: string): string => `${grandchild} >/dev/null 2>&1 & echo $! > "$1"; exec sleep 60`;

  it('leaves the detached grandchild alive when killProcessTree is false', async () => {
    await timedOutWithGrandchild(script, { killProcessTree: false }, (_result, alive) => {
      expect(alive()).toBe(true);
    });
  }, 60_000);

  it('kills the whole tree when the option is omitted', async () => {
    await timedOutWithGrandchild(script, {}, async (_result, alive) => {
      // The group kill is asynchronous.
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 5000 });
    });
  }, 60_000);
});

describe('ExecutionRunnerAdapter: executor timeout on the start path', () => {
  const capabilitiesRequest = {
    attemptId: 'att-1',
    worktreePath: '/wt',
    briefPackagePath: '/wt/.lane/brief.md',
    baseCommit: 'base000',
    stepLimit: 10,
    timeLimitSeconds: 60,
    requiredCapabilities: {
      source: 'legacy-asserted',
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    },
    modelAssignment: { model: 'glm-5' },
  } as const;

  it('adopts the id a killed start had already printed, and never group-kills the start', async () => {
    const { executor, calls } = fakeExecutor((_call, index) =>
      index === 0
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: 'ocm-run: session started: ses_z (detached)\n',
            stderr: '',
            error: 'timeout',
          }
        : { exitCode: 3, stdout: 'ocm-run: running in /wt:\nses_z\n', stderr: '' },
    );
    const adapter = new ExecutionRunnerAdapter({ executor, ocmRunBin: '/bin/echo' });
    const result = await adapter.startSession(capabilitiesRequest);
    // Only the carried stdout names ses_z: discarding it would answer unknown.
    expect(result.outcome).toBe('started');
    expect((result as { sessionId: string }).sessionId).toBe('ses_z');
    expect(calls[0].options?.killProcessTree).toBe(false);
    expect(calls[1].options?.killProcessTree).not.toBe(false);
  });

  it('keeps the killed start output for the status lookup and reports unknown', async () => {
    const { executor, calls } = fakeExecutor((_call, index) =>
      index === 0
        ? {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: 'ocm-run: aborted the session ses_z\n',
            error: 'timeout',
          }
        : { exitCode: 3, stdout: 'ocm-run: running in /wt:\nses_z\n', stderr: '' },
    );
    const adapter = new ExecutionRunnerAdapter({ executor, ocmRunBin: '/bin/echo' });
    const result = await adapter.startSession(capabilitiesRequest);
    expect(result.outcome).toBe('unknown');
    if (result.outcome === 'unknown') {
      expect(result.reason).toContain('timeout');
      expect(result.reason).toContain('which this start reported aborting');
    }
    // The status lookup still ran after the killed start.
    expect(calls).toHaveLength(2);
    expect(calls[1].argv.slice(1, 3)).toEqual(['--status', '--dir']);
  });
});

describe('bounded settlement of killed runs (spawn-run)', () => {
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('settles at the timeout when a new-session grandchild holds the pipes open', async () => {
    // Each process prints its pid; the grandchild prints its own only once it
    // runs in its new session. The timeout is faked, so it cannot fire before
    // both lines have arrived.
    const script = "echo $$; setsid sh -c 'echo $$; exec sleep 20' & exec sleep 30";
    let child: ChildProcess | undefined;
    let pids: number[] = [];
    vi.resetModules();
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return {
        ...actual,
        spawn: (file: string, args: string[], options: SpawnOptions) => {
          child = actual.spawn(file, args, options);
          return child;
        },
      };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { runSpawnOutcome: run } = await import('../spawn-run.js');
      let done = false;
      const pending = run('/bin/sh', ['-c', script], { timeoutMs: 300 }).then((outcome) => {
        done = true;
        return outcome;
      });
      const spawned = child!;
      const exited = new Promise((resolve) => spawned.once('exit', resolve));
      await new Promise<void>((resolve) => {
        let seen = '';
        spawned.stdout!.on('data', (chunk) => {
          seen += String(chunk);
          const lines = seen.split('\n').slice(0, -1);
          if (lines.length < 2) return;
          pids = lines.map(Number);
          resolve();
        });
      });

      await vi.advanceTimersByTimeAsync(300);
      await exited;
      await vi.advanceTimersByTimeAsync(499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);

      const result = await pending;
      const [first, second] = pids;
      expect(result.errorCode).toBe('timeout');
      expect(result.exitCode).toBeNull();
      expect(result.stdout).toBe(`${String(first)}\n${String(second)}\n`);
      expect(isAlive(first!)).toBe(false);
      expect(isAlive(second!)).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.doUnmock('node:child_process');
      vi.resetModules();
      // The group of the direct child if it is still running, then the grandchild.
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid, 'SIGKILL');
      }
      const grandchild = pids[1];
      if (grandchild !== undefined && isAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
    }
  }, 10_000);

  it('leaves a normal fast command unchanged', async () => {
    const result = await runSpawnOutcome('/bin/sh', ['-c', 'echo fast; echo err >&2; exit 4']);
    expect(result).toEqual({ exitCode: 4, signal: null, stdout: 'fast\n', stderr: 'err\n' });
  });

  /** A mock child that records stream destruction and kill signals. */
  function mockChild(exitCode: number | null) {
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode,
      signalCode: null,
      stdin: { write: () => true, end: () => {}, on: () => child },
      stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      kill: vi.fn(() => true),
    });
    return child;
  }

  async function withMockedSpawn<T>(
    child: unknown,
    body: (run: typeof runSpawnOutcome) => Promise<T>,
  ): Promise<{ value: T; spawnMock: ReturnType<typeof vi.fn> }> {
    vi.resetModules();
    const spawnMock = vi.fn(() => child);
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }));
    vi.useFakeTimers();
    try {
      const fresh = await import('../spawn-run.js');
      return { value: await body(fresh.runSpawnOutcome), spawnMock };
    } finally {
      vi.useRealTimers();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  }

  it('settles 500 ms after the timeout when the child exited but its pipes never close', async () => {
    const child = mockChild(0);
    const { value } = await withMockedSpawn(child, async (run) => {
      let done = false;
      const pending = run('x', [], { timeoutMs: 1000 }).then((outcome) => {
        done = true;
        return outcome;
      });
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(1000 + 499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      return pending;
    });
    expect(value.errorCode).toBe('timeout');
    expect(value.exitCode).toBeNull();
    expect(value.error).not.toContain('had not exited');
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('settles 1000 ms after the timeout when the child never exits and ignores its signals', async () => {
    const child = mockChild(null);
    const { value } = await withMockedSpawn(child, async (run) => {
      let done = false;
      const pending = run('x', [], { timeoutMs: 1000 }).then((outcome) => {
        done = true;
        return outcome;
      });
      await vi.advanceTimersByTimeAsync(1000 + 999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      return pending;
    });
    expect(value.errorCode).toBe('timeout');
    expect(value.signal).toBe('SIGKILL');
    expect(value.error).toContain('; the child had not exited');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.stdout.destroy).toHaveBeenCalled();
  });

  it('settles 500 ms after an output overrun when the child never exits', async () => {
    const child = mockChild(null);
    const { value } = await withMockedSpawn(child, async (run) => {
      let done = false;
      const pending = run('x', [], { timeoutMs: 60_000, maxBufferBytes: 8 }).then((outcome) => {
        done = true;
        return outcome;
      });
      child.stdout.emit('data', 'this chunk is far larger than eight bytes');
      await vi.advanceTimersByTimeAsync(499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      return pending;
    });
    expect(value.errorCode).toBe('max-buffer');
    expect(value.signal).toBe('SIGKILL');
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('settles 500 ms after a killed child exits without a tree kill when its pipes never close', async () => {
    const child = mockChild(null);
    const { value } = await withMockedSpawn(child, async (run) => {
      let done = false;
      const pending = run('x', [], { timeoutMs: 100, killProcessTree: false }).then((outcome) => {
        done = true;
        return outcome;
      });
      await vi.advanceTimersByTimeAsync(100);
      Object.assign(child, { exitCode: null, signalCode: 'SIGTERM' });
      child.emit('exit', null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      return pending;
    });
    expect(value.errorCode).toBe('timeout');
    expect(value.signal).toBe('SIGTERM');
  });

  it('refuses a NUL byte in the command, an argument, the cwd or the env without spawning', async () => {
    const child = mockChild(0);
    const nul = String.fromCharCode(0);
    const cases: Array<{ argv: string[]; cwd?: string; env?: Record<string, string> }> = [
      { argv: [`/bin/ec${nul}ho`] },
      { argv: ['/bin/echo', `a${nul}b`] },
      { argv: ['/bin/echo'], cwd: `/tmp${nul}x` },
      { argv: ['/bin/echo'], env: { [`K${nul}`]: 'v' } },
      { argv: ['/bin/echo'], env: { K: `v${nul}` } },
    ];
    const { spawnMock } = await withMockedSpawn(child, async () => {
      vi.useRealTimers();
      const { LocalExecutor: FreshLocalExecutor } = await import('../LocalExecutor.adapter.js');
      for (const { argv, cwd, env } of cases) {
        const result = await new FreshLocalExecutor().run(argv, {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(env !== undefined ? { env } : {}),
        });
        expect(result.exitCode).toBeNull();
        expect(result.signal).toBeNull();
        expect(result.stdout).toBe('');
        expect(result.stderr).toBe('');
        expect(result.errorCode).toBe('spawn-error');
        expect(result.error).toContain('NUL byte');
        expect(result.error).not.toContain(nul);
      }
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('resolves a synchronous spawn throw as a spawn error instead of rejecting', async () => {
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      spawn: () => {
        throw new TypeError('spawn exploded');
      },
    }));
    try {
      const { LocalExecutor: FreshLocalExecutor } = await import('../LocalExecutor.adapter.js');
      const result = await new FreshLocalExecutor().run(['/bin/echo', 'x']);
      expect(result.exitCode).toBeNull();
      expect(result.errorCode).toBe('spawn-error');
      expect(result.error).toBe('spawn exploded');
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('places the ssh keepalive options right after the connect timeout', () => {
    const argv = sshArgvFor('lanehost', ['true']);
    const at = argv.indexOf('ConnectTimeout=15');
    expect(argv.slice(at, at + 5)).toEqual([
      'ConnectTimeout=15',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
    ]);
    expect(argv[at + 5]).toBe('lanehost');
  });
});

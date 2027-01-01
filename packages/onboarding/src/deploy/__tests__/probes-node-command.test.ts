/**
 * The node command probe against shell stubs in temporary directories. Every
 * test asserts the exact resolved outcome, the bounded output tails, and that
 * the shared budget is enforced by killing the whole process group on the
 * limit, while a background descendant keeping the pipes open still lets the
 * child's real exit code through the grace timer and is killed with the rest
 * of the group so nothing outlives the probe.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createNodeDeployCommandProbe,
  deployChildEnv,
  type NodeDeployCommandDeps,
} from '../probes-node-command.js';
import { createNodeDeployProbes } from '../probes-node.js';

describe('node deploy command probe', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-cmd-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function script(dirPath: string, name: string, body: string): string {
    const path = join(dirPath, name);
    writeFileSync(path, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return path;
  }

  /** Whether the process still runs the sleep, or the stub about to become it; one that has ended has no command line. */
  function isSleeping(pid: number): boolean {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      return command.includes('sleep') || command.includes(dir);
    } catch {
      return false;
    }
  }

  /** Ends the sleep whose id the stub wrote if it still runs, so a failed test leaves nothing behind. */
  function endSleep(pidFile: string): void {
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      // The id may belong to another process by now: only the sleep of this test is ended.
      const ours = pid > 1 && /^\/bin\/sleep\0(60|70)\0$/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
      if (ours) process.kill(pid, 'SIGKILL');
    } catch {
      // No id was written, or the process is gone.
    }
  }

  /** The sleeping background process whose id the stub wrote is gone long before its 60 s are over. */
  async function expectKilled(pidFile: string): Promise<void> {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(1);
    await vi.waitFor(() => expect(isSleeping(pid)).toBe(false), { timeout: 20_000, interval: 20 });
  }

  function probe(overrides?: Partial<NodeDeployCommandDeps>) {
    return createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => ({ PATH: process.env.PATH }),
      ...overrides,
    });
  }

  it('reports exit 0 as exited with code 0 and the output it printed', async () => {
    const run = probe();
    const stub = script(dir, 'ok', 'echo hi');
    await expect(run([stub], dir)).resolves.toEqual({
      exitCode: 0,
      outcome: 'exited',
      stdoutTail: 'hi\n',
      stderrTail: '',
      truncated: false,
    });
  });

  it('reports a non-zero exit with its code and its stderr', async () => {
    const run = probe();
    const stub = script(dir, 'fail', 'echo e >&2; exit 3');
    await expect(run([stub], dir)).resolves.toEqual({
      exitCode: 3,
      outcome: 'exited',
      stdoutTail: '',
      stderrTail: 'e\n',
      truncated: false,
    });
  });

  it('reports a child killed by a signal as signalled with a null exit code', async () => {
    const run = probe();
    const stub = script(dir, 'sig', 'kill -TERM $$');
    const result = await run([stub], dir);
    expect(result.outcome).toBe('signalled');
    expect(result.exitCode).toBeNull();
  });

  it('reports a missing binary as spawn-failed', async () => {
    const run = probe();
    const result = await run([join(dir, 'nope')], dir);
    expect(result.outcome).toBe('spawn-failed');
    expect(result.exitCode).toBeNull();
  });

  it('reports a missing working directory as spawn-failed', async () => {
    const run = probe();
    const stub = script(dir, 'ok', 'echo hi');
    const result = await run([stub], join(dir, 'nodir'));
    expect(result.outcome).toBe('spawn-failed');
    expect(result.exitCode).toBeNull();
  });

  it('runs the command in the given working directory', async () => {
    const run = probe();
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const stub = script(dir, 'pwd', 'pwd');
    const result = await run([stub], sub);
    expect(result.stdoutTail).toBe(sub + '\n');
  });

  it('passes arguments as separate words and never through a shell', async () => {
    const run = probe();
    const stub = script(dir, 'args', 'printf \'%s\\n\' "$@"');
    const result = await run([stub, 'a b', '$(id)', ';x'], dir);
    expect(result.stdoutTail).toBe('a b\n$(id)\n;x\n');
  });

  it('reports timed-out when the budget runs out and kills the whole process group', async () => {
    const run = probe({ budgetMs: 200 });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'slow', `(/bin/sleep 1; echo x > ${marker}) &\nwait`);
    await expect(run([stub], dir)).resolves.toEqual({
      exitCode: null,
      outcome: 'timed-out',
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
    expect(existsSync(marker)).toBe(false);
  }, 5000);

  it('reports timed-out even when the child traps the signal and exits 0 late', async () => {
    const run = probe({ budgetMs: 300 });
    const stub = script(dir, 'trap', 'trap "exit 0" TERM; /bin/sleep 2');
    const result = await run([stub], dir);
    expect(result.outcome).toBe('timed-out');
    expect(result.exitCode).toBeNull();
  }, 5000);

  it('reports the real exit code when a background process keeps the output open', async () => {
    const run = probe({ budgetMs: 80_000 });
    const pidFile = join(dir, 'PID');
    const stub = script(dir, 'bg', `/bin/sleep 60 &\necho $! > ${pidFile}\necho started; exit 0`);
    try {
      const started = Date.now();
      const result = await run([stub], dir);
      expect(result.exitCode).toBe(0);
      expect(result.outcome).toBe('exited');
      // Takes the grace of 0.5 s; waiting for the output to close takes 60 s.
      expect(Date.now() - started).toBeLessThan(20_000);
      await expectKilled(pidFile);
    } finally {
      endSleep(pidFile);
    }
  }, 90_000);

  it('kills a background process that redirected its output once the command exits', async () => {
    const run = probe({ budgetMs: 80_000 });
    const pidFile = join(dir, 'PID');
    const stub = script(
      dir,
      'redirect',
      `/bin/sleep 60 >/dev/null 2>&1 &\necho $! > ${pidFile}\necho started; exit 0`,
    );
    try {
      const started = Date.now();
      const result = await run([stub], dir);
      expect(result.exitCode).toBe(0);
      expect(result.outcome).toBe('exited');
      // Takes no wait at all; waiting for the background process takes 60 s.
      expect(Date.now() - started).toBeLessThan(20_000);
      await expectKilled(pidFile);
    } finally {
      endSleep(pidFile);
    }
  }, 90_000);

  it('reports budget-exhausted without spawning once the deadline has passed', async () => {
    let tick = 0;
    const run = probe({
      budgetMs: 10_000,
      now: () => (tick++ === 0 ? 0 : 10_001),
    });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'mark', `echo x > ${marker}`);
    await expect(run([stub], dir)).resolves.toEqual({
      exitCode: null,
      outcome: 'budget-exhausted',
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('gives a later command only the time left of the one budget', async () => {
    let tick = 0;
    const run = probe({
      budgetMs: 60_000,
      now: () => (tick++ === 0 ? 0 : 59_800),
    });
    const pidFile = join(dir, 'PID');
    const stub = script(dir, 'sleepy', `echo $$ > ${pidFile}\nexec /bin/sleep 70`);
    try {
      const started = Date.now();
      const result = await run([stub], dir);
      expect(result.outcome).toBe('timed-out');
      // Takes the 0.2 s left; the whole budget is 60 s.
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      endSleep(pidFile);
    }
  }, 90_000);

  it('keeps only the tail of a long output and says it was truncated', async () => {
    const run = probe({ outputTailBytes: 1024 });
    const result = await run(
      [process.execPath, '-e', "process.stdout.write('a'.repeat(100000) + 'END')"],
      dir,
    );
    expect(result.stdoutTail.length).toBe(1024);
    expect(result.stdoutTail.endsWith('END')).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('deployChildEnv returns exactly the allow-listed variables and the given HOME', () => {
    expect(
      deployChildEnv(
        {
          PATH: '/p',
          TZ: 'UTC',
          LANG: '',
          HOME: '/operator',
          GH_TOKEN: 'val',
          NODE_OPTIONS: '--x',
          GIT_DIR: '/g',
          SSH_AUTH_SOCK: '/s',
          TMPDIR: undefined,
        },
        '/h',
      ),
    ).toEqual({ PATH: '/p', LANG: '', TZ: 'UTC', HOME: '/h' });
  });

  it('the child sees the given HOME and no non-allowlisted variable', async () => {
    const run = probe({ env: () => ({ PATH: process.env.PATH, GH_TOKEN: 'val', HOME: '/operator' }) });
    const result = await run(
      [
        process.execPath,
        '-e',
        "process.stdout.write(JSON.stringify([process.env.HOME, process.env.GH_TOKEN ?? null]))",
      ],
      dir,
    );
    expect(result.stdoutTail).toBe(JSON.stringify([dir, null]));
  });

  it.each([
    [],
    'yarn build',
    null,
    [''],
    ['a', 5],
    ['a\0b'],
  ])('rejects an argv that is not a non-empty array of non-empty strings (%#)', async (badArgv) => {
    const run = probe();
    await expect(run(badArgv as readonly string[], dir)).rejects.toThrow(
      'deploy probe: invalid command arguments',
    );
  });

  it.each([
    () => 'repo',
    () => dir + '/',
    () => dir + '/../x',
    () => dir + '\0',
  ])('rejects a relative, a non-normalised and a NUL working directory (%#)', async (badCwd) => {
    const run = probe();
    const stub = script(dir, 'mark', 'echo x');
    await expect(run([stub], badCwd() as string)).rejects.toThrow(
      'deploy probe: invalid command arguments',
    );
  });

  it('createNodeDeployCommandProbe throws on an invalid budget, home directory or tail size', () => {
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: 0, homeDir: dir, env: () => ({}) }),
    ).toThrow('deploy probe: invalid command budget');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: -1, homeDir: dir, env: () => ({}) }),
    ).toThrow('deploy probe: invalid command budget');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: Number.NaN, homeDir: dir, env: () => ({}) }),
    ).toThrow('deploy probe: invalid command budget');
    expect(() =>
      createNodeDeployCommandProbe({
        budgetMs: Number.POSITIVE_INFINITY,
        homeDir: dir,
        env: () => ({}),
      }),
    ).toThrow('deploy probe: invalid command budget');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: 86_400_001, homeDir: dir, env: () => ({}) }),
    ).toThrow('deploy probe: invalid command budget');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: 1000, homeDir: 'home', env: () => ({}) }),
    ).toThrow('deploy probe: invalid home directory');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: 1000, homeDir: '', env: () => ({}) }),
    ).toThrow('deploy probe: invalid home directory');
    expect(() =>
      createNodeDeployCommandProbe({ budgetMs: 1000, homeDir: dir + '/', env: () => ({}) }),
    ).toThrow('deploy probe: invalid home directory');
    expect(() =>
      createNodeDeployCommandProbe({
        budgetMs: 1000,
        homeDir: dir,
        outputTailBytes: 0,
        env: () => ({}),
      }),
    ).toThrow('deploy probe: invalid output tail size');
    expect(() =>
      createNodeDeployCommandProbe({
        budgetMs: 1000,
        homeDir: dir,
        outputTailBytes: 1.5,
        env: () => ({}),
      }),
    ).toThrow('deploy probe: invalid output tail size');
    expect(() =>
      createNodeDeployCommandProbe({
        budgetMs: 1000,
        homeDir: dir,
        outputTailBytes: 1_048_577,
        env: () => ({}),
      }),
    ).toThrow('deploy probe: invalid output tail size');
  });

  it('createNodeDeployProbes returns exactly the six probe methods', () => {
    const probes = createNodeDeployProbes({ command: { budgetMs: 1000, homeDir: dir } });
    expect(Object.keys(probes).sort()).toEqual([
      'currentTarget',
      'digestTree',
      'headCommit',
      'mergeInProgress',
      'repoint',
      'runCommand',
    ]);
    for (const value of Object.values(probes)) {
      expect(typeof value).toBe('function');
    }
  });

  it('rejects when the environment source throws and runs nothing', async () => {
    const run = probe({ env: () => { throw new Error('unreadable'); } });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'mark', `echo x > ${marker}`);
    await expect(run([stub], dir)).rejects.toThrow('unreadable');
    expect(existsSync(marker)).toBe(false);
  });

  it('treats a clock that answers NaN as no time left', async () => {
    let tick = 0;
    const run = probe({
      now: () => (tick++ === 0 ? 0 : Number.NaN),
    });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'mark', `echo x > ${marker}`);
    const result = await run([stub], dir);
    expect(result.outcome).toBe('budget-exhausted');
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects when the environment source returns null and runs nothing', async () => {
    const run = probe({
      env: () => null as unknown as Readonly<Record<string, string | undefined>>,
    });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'mark', `echo x > ${marker}`);
    await expect(run([stub], dir)).rejects.toThrow('deploy probe: invalid command environment');
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects when the environment source returns a primitive and runs nothing', async () => {
    const run = probe({
      env: () => 'bad' as unknown as Readonly<Record<string, string | undefined>>,
    });
    const marker = join(dir, 'MARKER');
    const stub = script(dir, 'mark', `echo x > ${marker}`);
    await expect(run([stub], dir)).rejects.toThrow('deploy probe: invalid command environment');
    expect(existsSync(marker)).toBe(false);
  });
});

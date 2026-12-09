/**
 * Tests of the deploy command probe: exit codes, signals, timeouts,
 * budgets, output tails and the strict environment a child receives.
 * Every child runs from a throwaway directory; nothing here touches the
 * repository checkout, the network or git.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

  const script = (name: string, body: string): string => {
    const path = join(dir, name);
    writeFileSync(path, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return path;
  };

  const probe = (overrides?: Partial<NodeDeployCommandDeps>) =>
    createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => ({ PATH: process.env.PATH }),
      ...overrides,
    });

  const marker = (): string => join(dir, 'marker');

  const waitFor = async (ms: number): Promise<void> => {
    await new Promise<void>((r) => setTimeout(r, ms));
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-cmd-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reports exit 0 as exited with code 0 and the output it printed', async () => {
    const stub = script('stub', 'echo hi');
    await expect(probe()([stub], dir)).resolves.toEqual({
      exitCode: 0,
      outcome: 'exited',
      stdoutTail: 'hi\n',
      stderrTail: '',
      truncated: false,
    });
  });

  it('reports a non-zero exit with its code and its stderr', async () => {
    const stub = script('stub', 'echo e >&2; exit 3');
    await expect(probe()([stub], dir)).resolves.toEqual({
      exitCode: 3,
      outcome: 'exited',
      stdoutTail: '',
      stderrTail: 'e\n',
      truncated: false,
    });
  });

  it('reports a child killed by a signal as signalled with a null exit code', async () => {
    const stub = script('stub', 'kill -TERM $$');
    const result = await probe()([stub], dir);
    expect(result.outcome).toBe('signalled');
    expect(result.exitCode).toBeNull();
  });

  it('reports a missing binary as spawn-failed', async () => {
    const result = await probe()([join(dir, 'nope')], dir);
    expect(result.outcome).toBe('spawn-failed');
    expect(result.exitCode).toBeNull();
  });

  it('reports a missing working directory as spawn-failed', async () => {
    const stub = script('stub', 'echo hi');
    const result = await probe()([stub], join(dir, 'nodir'));
    expect(result.outcome).toBe('spawn-failed');
    expect(result.exitCode).toBeNull();
  });

  it('runs the command in the given working directory', async () => {
    const stub = script('stub', 'pwd');
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const result = await probe()([stub], sub);
    expect(result.outcome).toBe('exited');
    expect(result.stdoutTail).toBe(sub + '\n');
  });

  it('passes arguments as separate words and never through a shell', async () => {
    const stub = script('stub', 'printf \'%s\\n\' "$@"');
    const result = await probe()([stub, 'a b', '$(id)', ';x'], dir);
    expect(result.outcome).toBe('exited');
    expect(result.stdoutTail).toBe('a b\n$(id)\n;x\n');
  });

  it('reports timed-out when the budget runs out and kills the whole process group', async () => {
    const stub = script('stub', '(/bin/sleep 1; echo x > ' + marker() + ') &\nwait');
    const result = await probe({ budgetMs: 200 })([stub], dir);
    expect(result).toEqual({
      exitCode: null,
      outcome: 'timed-out',
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
    });
    await waitFor(1500);
    expect(existsSync(marker())).toBe(false);
  }, 5000);

  it('reports timed-out even when the child traps the signal and exits 0 late', async () => {
    const stub = script('stub', 'trap "exit 0" TERM; /bin/sleep 2');
    const result = await probe({ budgetMs: 300 })([stub], dir);
    expect(result.outcome).toBe('timed-out');
    expect(result.exitCode).toBeNull();
  });

  it('reports the real exit code when a background process keeps the output open', async () => {
    const stub = script(
      'stub',
      '(/bin/sleep 1; echo alive > ' + marker() + ') &\necho started; exit 0',
    );
    const started = Date.now();
    const result = await probe({ budgetMs: 5000 })([stub], dir);
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe('exited');
    expect(Date.now() - started).toBeLessThan(2500);
    await waitFor(800);
    expect(existsSync(marker())).toBe(true);
  }, 5000);

  it('reports budget-exhausted without spawning once the deadline has passed', async () => {
    let nowValue = 0;
    const stub = script('stub', 'echo x > ' + marker());
    const run = createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => ({ PATH: process.env.PATH }),
      now: () => nowValue,
    });
    nowValue = 10_001;
    await expect(run([stub], dir)).resolves.toEqual({
      exitCode: null,
      outcome: 'budget-exhausted',
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
    });
    expect(existsSync(marker())).toBe(false);
  });

  it('gives a later command only the time left of the one budget', async () => {
    const stub = script('stub', '/bin/sleep 2');
    let firstCall = true;
    const run = createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => ({ PATH: process.env.PATH }),
      now: () => {
        if (firstCall) {
          firstCall = false;
          return 0;
        }
        return 9_800;
      },
    });
    const started = Date.now();
    const result = await run([stub], dir);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.outcome).toBe('timed-out');
  });

  it('keeps only the tail of a long output and says it was truncated', async () => {
    const result = await probe({ outputTailBytes: 1024 })([
      process.execPath,
      '-e',
      "process.stdout.write('a'.repeat(100000) + 'END')",
    ], dir);
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe('exited');
    expect(result.stdoutTail.length).toBe(1024);
    expect(result.stdoutTail.endsWith('END')).toBe(true);
    expect(result.truncated).toBe(true);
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
    const result = await probe({
      env: () => ({ PATH: process.env.PATH, GH_TOKEN: 'val', HOME: '/operator' }),
    })(
      [
        process.execPath,
        '-e',
        "process.stdout.write(JSON.stringify([process.env.HOME, process.env.GH_TOKEN ?? null]))",
      ],
      dir,
    );
    expect(result.outcome).toBe('exited');
    expect(result.stdoutTail).toBe(JSON.stringify([dir, null]));
  });

  it('rejects an argv that is not a non-empty array of non-empty strings', async () => {
    const run = probe();
    const bad = [
      [],
      'yarn build',
      null,
      [''],
      ['a', 5],
      ['a\0b'],
    ] as unknown as readonly (readonly string[] | string | null)[];
    await Promise.all(
      bad.map((argv) => expect(run(argv as readonly string[], dir)).rejects.toThrow(
        'deploy probe: invalid command arguments',
      )),
    );
  });

  it('rejects a relative, a non-normalised and a NUL working directory', async () => {
    const run = probe();
    const stub = script('stub', 'echo hi');
    const bad = ['repo', dir + '/', dir + '/../x', dir + '\0'];
    await Promise.all(
      bad.map((cwd) =>
        expect(run([stub], cwd)).rejects.toThrow('deploy probe: invalid command arguments'),
      ),
    );
  });

  it('createNodeDeployCommandProbe throws on an invalid budget, home directory or tail size', () => {
    const invalidBudgets = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 86_400_001];
    for (const budgetMs of invalidBudgets) {
      expect(() =>
        createNodeDeployCommandProbe({
          budgetMs,
          homeDir: dir,
          env: () => ({ PATH: process.env.PATH }),
        }),
      ).toThrow('deploy probe: invalid command budget');
    }
    const invalidHomes = ['home', '', dir + '/'];
    for (const homeDir of invalidHomes) {
      expect(() =>
        createNodeDeployCommandProbe({
          budgetMs: 10_000,
          homeDir,
          env: () => ({ PATH: process.env.PATH }),
        }),
      ).toThrow('deploy probe: invalid home directory');
    }
    const invalidTails = [0, 1.5, 1_048_577];
    for (const outputTailBytes of invalidTails) {
      expect(() =>
        createNodeDeployCommandProbe({
          budgetMs: 10_000,
          homeDir: dir,
          outputTailBytes,
          env: () => ({ PATH: process.env.PATH }),
        }),
      ).toThrow('deploy probe: invalid output tail size');
    }
  });

  it('createNodeDeployProbes returns exactly the six probe methods', () => {
    const probes = createNodeDeployProbes({ command: { budgetMs: 1000, homeDir: dir } });
    const keys = Object.keys(probes).sort();
    expect(keys).toEqual([
      'currentTarget',
      'digestTree',
      'headCommit',
      'mergeInProgress',
      'repoint',
      'runCommand',
    ]);
    for (const key of keys) {
      expect(typeof probes[key as keyof typeof probes]).toBe('function');
    }
  });

  it('rejects when the environment source throws and runs nothing', async () => {
    const stub = script('stub', 'echo x > ' + marker());
    const run = createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => {
        throw new Error('unreadable');
      },
    });
    await expect(run([stub], dir)).rejects.toThrow('unreadable');
    expect(existsSync(marker())).toBe(false);
  });

  it('treats a clock that answers NaN as no time left', async () => {
    let firstCall = true;
    const stub = script('stub', 'echo x > ' + marker());
    const run = createNodeDeployCommandProbe({
      budgetMs: 10_000,
      homeDir: dir,
      env: () => ({ PATH: process.env.PATH }),
      now: () => {
        if (firstCall) {
          firstCall = false;
          return 0;
        }
        return Number.NaN;
      },
    });
    const result = await run([stub], dir);
    expect(result.outcome).toBe('budget-exhausted');
    expect(existsSync(marker())).toBe(false);
  });

  it('rejects when the environment source returns null and runs nothing', async () => {
    const stub = script('stub', 'echo x > ' + marker());
    const run = probe({
      env: () => null as unknown as Readonly<Record<string, string | undefined>>,
    });
    await expect(run([stub], dir)).rejects.toThrow('deploy probe: invalid command environment');
    expect(existsSync(marker())).toBe(false);
  });

  it('rejects when the environment source returns a primitive and runs nothing', async () => {
    const stub = script('stub', 'echo x > ' + marker());
    const run = probe({
      env: () => 'bad' as unknown as Readonly<Record<string, string | undefined>>,
    });
    await expect(run([stub], dir)).rejects.toThrow('deploy probe: invalid command environment');
    expect(existsSync(marker())).toBe(false);
  });
});

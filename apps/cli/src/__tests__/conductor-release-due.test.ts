// `conductor release-due` CLI tests. Every port is a plain fake: no real
// release store, no git, no forge and no subprocess is touched. Unknown is
// never exit 0, and the command never calls a release mutation.

import { describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult, ReleaseStorePort } from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { CONDUCTOR_HELP, conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { releaseDueCommand, type ReleaseDueOptions } from '../conductor-release-due.js';
import type { CliIo } from '../index.js';

const INSTALLED = 'a'.repeat(40);
const ORIGIN = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const BUILT = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-01T02:00:00.000Z';
const CLI_PATH = '/srv/release-example/current/apps/cli/dist/bin.js';
const CHECKOUT = '/srv/checkout-example';

interface Captured extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
}

function runtimeWith(daemon: unknown = { cliPath: CLI_PATH }): FleetCliRuntime {
  return {
    installation: {
      daemon,
      forge: { owner: 'owner-example', repo: 'repo-example' },
      policy: { merge: { repos: { 'owner-example/repo-example': { projectId: 'project-example', requiredContexts: ['ci'] } } } },
    },
  } as unknown as FleetCliRuntime;
}

interface Harness {
  readonly calls: string[];
  readonly gitArgv: (readonly string[])[];
  readonly gitOptions: unknown[];
  readonly forgeCalls: unknown[];
  readonly options: ReleaseDueOptions;
}

interface Config {
  list?: unknown;
  listThrows?: boolean;
  peek?: (action: string) => unknown;
  peekMissing?: boolean;
  git?: Partial<CommandRunResult> | 'throw';
  forge?: unknown;
  forgeThrows?: boolean;
  env?: Record<string, string | undefined>;
}

function harness(config: Config = {}): Harness {
  const calls: string[] = [];
  const gitArgv: (readonly string[])[] = [];
  const gitOptions: unknown[] = [];
  const forgeCalls: unknown[] = [];
  const store = {
    list: async () => {
      calls.push('list');
      if (config.listThrows === true) throw new Error('list boom');
      return (
        config.list ?? { outcome: 'read', current: INSTALLED, builds: [{ sha: INSTALLED, builtAtIso: BUILT }] }
      );
    },
    beginOperation: async () => {
      calls.push('beginOperation');
    },
    repoint: async () => {
      calls.push('repoint');
    },
    acquire: async () => {
      calls.push('acquire');
    },
    ...(config.peekMissing === true
      ? {}
      : {
          peekAnyOpenOperation: async ({ action }: { action: string }) => {
            calls.push(`peek:${action}`);
            const result = config.peek === undefined ? { outcome: 'none' } : config.peek(action);
            return result;
          },
        }),
  } as unknown as Pick<ReleaseStorePort, 'list' | 'peekAnyOpenOperation'>;
  const executor: CommandExecutorPort = {
    run: async (argv, runOptions) => {
      calls.push('git');
      gitArgv.push(argv);
      gitOptions.push(runOptions);
      if (config.git === 'throw') throw new Error('git boom');
      return { exitCode: 0, signal: null, stdout: `${ORIGIN}\n`, stderr: '', ...config.git };
    },
  };
  const forgeRead = {
    readBaseBranchCiState: async (request: unknown): Promise<never> => {
      calls.push('forge');
      forgeCalls.push(request);
      if (config.forgeThrows === true) throw new Error('forge boom');
      return (config.forge ?? { outcome: 'found', baseBranch: 'main', headSha: ORIGIN, state: 'green' }) as never;
    },
  };
  return {
    calls,
    gitArgv,
    gitOptions,
    forgeCalls,
    options: { store, executor, forgeRead, env: { FLEET_RELEASE_CHECKOUT: CHECKOUT, ...config.env }, now: () => NOW },
  };
}

async function run(
  argv: readonly string[],
  config: Config = {},
  runtime: FleetCliRuntime = runtimeWith(),
): Promise<{ code: number; io: Captured; h: Harness; doc: unknown }> {
  const h = harness(config);
  const io = captureIo();
  const code = await releaseDueCommand(argv, io, runtime, h.options);
  const first = io.out[0] ?? '';
  const doc = io.out.length === 1 && first.startsWith('{') ? (JSON.parse(first) as unknown) : undefined;
  return { code, io, h, doc };
}

describe('conductor release-due', () => {
  it('exit 0 prints due true and targetSha equal to the origin sha', async () => {
    const { code, io, doc } = await run([]);
    expect(code).toBe(0);
    expect(doc).toEqual({ due: true, reason: 'main-ahead-and-gate-passed', targetSha: ORIGIN });
    expect(ORIGIN).not.toBe(INSTALLED);
    expect(io.out[0]?.endsWith('\n')).toBe(true);
    expect(io.err).toEqual([]);
  });

  it('git is invoked with rev-parse of refs/remotes/origin/main and no shell', async () => {
    const { h } = await run([]);
    expect(h.gitArgv).toEqual([['git', '-C', CHECKOUT, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']]);
    expect(h.gitOptions).toEqual([{ timeoutMs: 10000, maxBufferBytes: 256 }]);
  });

  it('the gate is read for the base branch and the sha it names is compared to origin', async () => {
    const { h } = await run([]);
    expect(h.forgeCalls).toHaveLength(1);
    expect(h.forgeCalls[0]).toMatchObject({ baseBranch: 'main', requiredChecks: ['ci'] });
  });

  it('a due decision does not call beginOperation or repoint', async () => {
    const { h } = await run([]);
    expect(h.calls).not.toContain('beginOperation');
    expect(h.calls).not.toContain('repoint');
    expect(h.calls).not.toContain('acquire');
    expect(h.calls.filter((call) => call.startsWith('peek:'))).toEqual(['peek:install', 'peek:swap', 'peek:rollback']);
  });

  it('a due decision does not call the conductor driver lease', async () => {
    let leaseCalls = 0;
    const lease = new Proxy({}, { get: () => () => void (leaseCalls += 1) });
    const runtime = { ...runtimeWith(), conductor: { driverLease: lease, lease } } as unknown as FleetCliRuntime;
    const { code } = await run([], {}, runtime);
    expect(code).toBe(0);
    expect(leaseCalls).toBe(0);
  });

  it('help is exit 0 and prints the release-due usage line', async () => {
    const { code, io, h } = await run(['--help']);
    expect(code).toBe(0);
    expect(io.out.join('')).toContain('fleet-v2 conductor release-due [--checkout <abs>] [--min-interval-minutes <n>]');
    expect(CONDUCTOR_HELP).toContain('never fetches');
    expect(h.calls).toEqual([]);
  });

  it('is reached through conductorCommand', async () => {
    const io = captureIo();
    const code = await conductorCommand(['release-due', '-h'], io, runtimeWith(), { now: () => NOW } as ConductorCliOptions);
    expect(code).toBe(0);
    expect(io.out.join('')).toContain('release-due');
  });

  it('an unknown flag is exit 2 and stderr does not contain the flag text', async () => {
    const { code, io, h } = await run(['--zz-secret-flag', 'x']);
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    expect(io.err.join('')).toContain('conductor release-due: usage');
    expect(io.err.join('')).not.toContain('zz-secret-flag');
    expect(h.calls).toEqual([]);
  });

  it('a repeated flag is exit 2 and spawns nothing', async () => {
    const { code, io, h } = await run(['--checkout', CHECKOUT, '--checkout', CHECKOUT]);
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('a valueless flag is exit 2 and spawns nothing', async () => {
    const { code, io, h } = await run(['--min-interval-minutes']);
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('a bad min-interval-minutes is exit 2', async () => {
    for (const bad of ['-1', '10081', '1.5', 'abc', '']) {
      const { code, io } = await run(['--min-interval-minutes', bad]);
      expect(code).toBe(2);
      expect(io.out).toEqual([]);
    }
  });

  it('a checkout path with a dotdot segment is exit 2 and spawns nothing', async () => {
    const { code, h } = await run(['--checkout', '/srv/../etc']);
    expect(code).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it('a relative checkout path is exit 2 and spawns nothing', async () => {
    const { code, h } = await run(['--checkout', 'relative/path']);
    expect(code).toBe(2);
    expect(h.gitArgv).toEqual([]);
  });

  it('a bad checkout path in the environment is exit 1 reason origin-main-unknown and spawns nothing', async () => {
    const { code, doc, h } = await run([], { env: { FLEET_RELEASE_CHECKOUT: '/srv/../x' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unknown' });
    expect(h.gitArgv).toEqual([]);
  });

  it('no checkout flag and no FLEET_RELEASE_CHECKOUT is exit 1 reason origin-main-unknown and does not spawn git', async () => {
    const { code, doc, h } = await run([], { env: { FLEET_RELEASE_CHECKOUT: undefined } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unknown' });
    expect(h.gitArgv).toEqual([]);
    expect(h.calls).not.toContain('forge');
  });

  it('the checkout flag takes precedence over the environment', async () => {
    const { h } = await run(['--checkout', '/srv/flag-checkout']);
    expect(h.gitArgv[0]?.[2]).toBe('/srv/flag-checkout');
  });

  it('list unreadable is exit 1 reason installed-unreadable', async () => {
    const { code, doc } = await run([], { list: { outcome: 'unreadable' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'installed-unreadable' });
  });

  it('a throwing list is exit 1 reason installed-unreadable', async () => {
    const { code, doc } = await run([], { listThrows: true });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'installed-unreadable' });
  });

  it('a current sha absent from builds is exit 1 reason installed-unknown', async () => {
    const { code, doc } = await run([], { list: { outcome: 'read', current: OTHER, builds: [{ sha: INSTALLED, builtAtIso: BUILT }] } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'installed-unknown' });
  });

  it('a missing release root is exit 1 reason installed-unknown and calls no reader', async () => {
    const { code, doc, h } = await run([], {}, runtimeWith({ cliPath: '/not/the/entry.js' }));
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'installed-unknown' });
    expect(h.calls).toEqual([]);
  });

  it('a throwing installation daemon getter is exit 1 reason installed-unknown', async () => {
    const hostile = {
      get daemon(): unknown {
        throw new Error('boom');
      },
    };
    const runtime = { installation: hostile } as unknown as FleetCliRuntime;
    const { code, doc, h } = await run([], {}, runtime);
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'installed-unknown' });
    expect(h.calls).toEqual([]);
  });

  it('empty git rev-parse stdout is exit 1 reason origin-main-unreadable', async () => {
    const { code, doc } = await run([], { git: { stdout: '' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unreadable' });
  });

  it('a timed out git rev-parse is exit 1 reason origin-main-unreadable', async () => {
    const { code, doc } = await run([], { git: { exitCode: null, errorCode: 'timeout', stdout: '' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unreadable' });
  });

  it('a throwing git rev-parse is exit 1 reason origin-main-unreadable', async () => {
    const { code, doc } = await run([], { git: 'throw' });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unreadable' });
  });

  it('non-hex git stdout is exit 1 reason origin-main-unreadable and is not printed', async () => {
    const { code, doc, io } = await run([], { git: { stdout: 'not-a-sha-zzz-marker\n', stderr: 'stderr-marker' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'origin-main-unreadable' });
    expect(io.out.join('') + io.err.join('')).not.toContain('marker');
  });

  it('git stderr is absent from stdout and stderr', async () => {
    const { io } = await run([], { git: { stderr: 'stderr-marker' } });
    expect(io.out.join('') + io.err.join('')).not.toContain('stderr-marker');
  });

  it('a throwing readBaseBranchCiState is exit 1 reason gate-unknown', async () => {
    const { code, doc } = await run([], { forgeThrows: true });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'gate-unknown' });
  });

  it('a passed gate for a different headSha is exit 1 reason gate-unknown', async () => {
    const { code, doc } = await run([], { forge: { outcome: 'found', baseBranch: 'main', headSha: OTHER, state: 'green' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'gate-unknown' });
  });

  it('a red gate for origin is exit 1 reason gate-failed', async () => {
    const { code, doc } = await run([], { forge: { outcome: 'found', baseBranch: 'main', headSha: ORIGIN, state: 'red' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'gate-failed' });
  });

  it('a pending gate for origin is exit 1 reason gate-pending', async () => {
    const { code, doc } = await run([], { forge: { outcome: 'found', baseBranch: 'main', headSha: ORIGIN, state: 'pending' } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'gate-pending' });
  });

  it('a throwing peekAnyOpenOperation is exit 1 reason release-lock-unreadable', async () => {
    const { code, doc } = await run([], {
      peek: () => {
        throw new Error('peek boom');
      },
    });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'release-lock-unreadable' });
  });

  it('a missing peekAnyOpenOperation is exit 1 reason release-lock-unreadable', async () => {
    const { code, doc } = await run([], { peekMissing: true });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'release-lock-unreadable' });
  });

  it('an open swap peek is exit 1 reason release-lock-held', async () => {
    const { code, doc } = await run([], { peek: (action) => ({ outcome: action === 'swap' ? 'open' : 'none' }) });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'release-lock-held' });
  });

  it('an unreadable peek outcome is exit 1 reason release-lock-unreadable', async () => {
    const { code, doc } = await run([], { peek: (action) => ({ outcome: action === 'rollback' ? 'unreadable' : 'none' }) });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'release-lock-unreadable' });
  });

  it('an unparseable builtAtIso is exit 1 reason last-release-unknown', async () => {
    const { code, doc } = await run([], { list: { outcome: 'read', current: INSTALLED, builds: [{ sha: INSTALLED, builtAtIso: 'garbage' }] } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'last-release-unknown' });
  });

  it('a release newer than --min-interval-minutes is exit 1 reason within-interval', async () => {
    const { code, doc } = await run(['--min-interval-minutes', '180']);
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'within-interval' });
  });

  it('the installed sha equal to origin is exit 1 reason already-current', async () => {
    const { code, doc } = await run([], { git: { stdout: `${INSTALLED}\n` } });
    expect(code).toBe(1);
    expect(doc).toEqual({ due: false, reason: 'already-current' });
  });

  it('a throwing clock is exit 1 reason invalid-facts', async () => {
    const h = harness();
    const io = captureIo();
    const code = await releaseDueCommand([], io, runtimeWith(), {
      ...h.options,
      now: () => {
        throw new Error('clock boom');
      },
    });
    expect(code).toBe(1);
    expect(JSON.parse(io.out[0] ?? 'null')).toEqual({ due: false, reason: 'invalid-facts' });
  });

  it('a NaN clock is exit 1 reason invalid-facts', async () => {
    const h = harness();
    const io = captureIo();
    const code = await releaseDueCommand([], io, runtimeWith(), { ...h.options, now: (() => Number.NaN) as unknown as () => string });
    expect(code).toBe(1);
    expect(JSON.parse(io.out[0] ?? 'null')).toEqual({ due: false, reason: 'invalid-facts' });
  });
});

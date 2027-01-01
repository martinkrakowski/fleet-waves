import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { CommandRunOptions, CommandRunResult, CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS } from '../GitClonePinning.helper.js';
import { ExecutorForHost } from '../ExecutorForHost.helper.js';
import type { RunnerForAttemptHostSpec } from '../ConfirmRecordedHost.js';
import { resolveReviewBase } from '@fleet/evidence-and-acceptance';
import { AttemptReviewLocator } from '../AttemptReviewLocator.helper.js';

const WORKTREE = '/srv/fleet/worktrees/att-1';
const A40 = 'a'.repeat(40);
const B40 = 'b'.repeat(40);

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-rw2-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: B40,
    state: 'collected',
    outcome: 'done',
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: {
      headCommit: A40,
      commitsSinceBase: [],
      collectedArtifactPaths: [],
      notes: 'missing',
    },
    runner: null,
    createdAtIso: '2026-10-27T08:00:00.000Z',
    updatedAtIso: '2026-10-27T08:30:00.000Z',
    ...overrides,
  };
}

const hosts: Readonly<Record<string, RunnerForAttemptHostSpec>> = {
  'this-machine': {
    transport: 'local',
    roles: ['lane-runner'],
    runner: {
      kind: 'opencode',
      port: 46000,
      authFile: '/home/developer/.config/fleet/auth.json',
    },
  },
  'lane-host': {
    transport: 'ssh',
    sshAlias: 'lane-host.example',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 46000 },
  },
  'lane-host-auth': {
    transport: 'ssh',
    sshAlias: 'lane-host-auth.example',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 46000, authFile: '/srv/fleet/auth/lane-host-auth.json' },
  },
  'local-no-auth': {
    transport: 'local',
    roles: ['lane-runner'],
    runner: { kind: 'opencode', port: 46001 },
  },
  'agy-host': {
    transport: 'local',
    roles: ['lane-runner'],
    runner: { kind: 'agy' },
  },
};

/** A recording fake executor with a per-call outcome script. */
function fakeLegacyExecutor(
  respond: (index: number) => Partial<CommandRunResult>,
): { executor: CommandExecutorPort; calls: readonly string[][] } {
  const calls: string[][] = [];
  return {
    executor: {
      run: async (
        argv: readonly string[],
        _options?: CommandRunOptions,
      ): Promise<CommandRunResult> => {
        const index = calls.length;
        calls.push([...argv]);
        return {
          exitCode: 0,
          signal: null,
          stdout: 'abc…\n',
          stderr: '',
          ...respond(index),
        };
      },
    },
    calls,
  };
}

function makeLocator(options: {
  attempt: AttemptRecord | null;
  hosts?: Readonly<Record<string, RunnerForAttemptHostSpec>>;
  legacyExecutor?: CommandExecutorPort;
  legacyRoute?: { readonly remotePort?: number; readonly remoteHost?: string };
  gitTimeoutMs?: number;
}): AttemptReviewLocator {
  const legacyExecutor = options.legacyExecutor ?? fakeLegacyExecutor(() => ({})).executor;
  return new AttemptReviewLocator({
    findAttempt: async () => options.attempt,
    executorForHost: new ExecutorForHost({
      hosts: options.hosts ?? hosts,
      legacyExecutor,
    }),
    hosts: options.hosts ?? hosts,
    ...(options.legacyRoute !== undefined ? { legacyRoute: options.legacyRoute } : {}),
    ...(options.gitTimeoutMs !== undefined ? { gitTimeoutMs: options.gitTimeoutMs } : {}),
  });
}

describe('AttemptReviewLocator', () => {
  it('rejects an attempt that is not recorded', async () => {
    const locator = makeLocator({ attempt: null });
    await expect(locator.locate('att-unknown')).rejects.toThrow(/No attempt is recorded for/);
  });

  it('rejects an attempt whose worktree path is not absolute', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({ worktreePath: 'relative/worktrees/att-1' }),
    });
    await expect(locator.locate('att-1')).rejects.toThrow(/no absolute worktree path/);
  });

  it('routes a recorded local v2 host through an installation route with its auth file', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 46000,
          host: null,
          hostName: 'this-machine',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
    });
    const location = await locator.locate('att-1');
    expect(location.worktreePath).toBe(WORKTREE);
    expect(location.baseCommit).toBe(B40);
    expect(location.route).toEqual({
      kind: 'installation',
      remotePort: 46000,
      remoteHost: '',
      authFile: '/home/developer/.config/fleet/auth.json',
    });
  });

  it('refuses a remote v2 host that declares no runner authFile for the review route', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 46000,
          host: 'lane-host.example',
          hostName: 'lane-host',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
    });
    const location = await locator.locate('att-1');
    expect(location.route).toEqual({
      kind: 'none',
      reason: 'Host lane-host declares no runner authFile for a remote review route',
      code: 'route-no-auth-file',
    });
  });

  it('routes a remote v2 host with an authFile through the installation route carrying it', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 46000,
          host: 'lane-host-auth.example',
          hostName: 'lane-host-auth',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
    });
    const location = await locator.locate('att-1');
    expect(location.route).toEqual({
      kind: 'installation',
      remotePort: 46000,
      remoteHost: 'lane-host-auth.example',
      authFile: '/srv/fleet/auth/lane-host-auth.json',
    });
  });

  it('keeps a local v2 host without an authFile on the installation route without one', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 46001,
          host: null,
          hostName: 'local-no-auth',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
    });
    const location = await locator.locate('att-1');
    expect(location.route).toEqual({
      kind: 'installation',
      remotePort: 46001,
      remoteHost: '',
    });
  });

  it('refuses a recorded host whose runner is not opencode', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'agy',
          remotePort: null,
          host: null,
          hostName: 'agy-host',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
    });
    const location = await locator.locate('att-1');
    expect(location.route.kind).toBe('none');
    if (location.route.kind === 'none') {
      expect(location.route.reason).toContain('not opencode');
      expect(location.route.code).toBe('route-not-opencode');
    }
  });

  it('refuses a recorded opencode host that declares no runner port with the route-no-port code', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: null,
          host: null,
          hostName: 'local-no-port',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      hosts: {
        'local-no-port': {
          transport: 'local',
          roles: ['lane-runner'],
          runner: { kind: 'opencode' },
        },
      },
    });
    const location = await locator.locate('att-1');
    expect(location.route.kind).toBe('none');
    if (location.route.kind === 'none') {
      expect(location.route.reason).toContain('declares no runner port');
      expect(location.route.code).toBe('route-no-port');
    }
  });

  it('rejects a recorded host that was removed from the installation', async () => {
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 46000,
          host: 'lane-host.example',
          hostName: 'lane-host',
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      hosts: { 'this-machine': hosts['this-machine'] },
    });
    await expect(locator.locate('att-1')).rejects.toMatchObject({ code: 'route-host-changed' });
    await expect(locator.locate('att-1')).rejects.toThrow(
      /recorded host lane-host changed or was removed/,
    );
  });

  it('routes a legacy attempt through its recorded port and host, falling back to the legacy route', async () => {
    const legacyAttempt = makeAttempt({
      runner: {
        kind: 'opencode',
        remotePort: 4166,
        host: null,
        agent: null,
        model: 'example-provider/glm-5.3',
        variant: null,
      },
    });
    const withRunner = makeLocator({
      attempt: legacyAttempt,
      legacyRoute: { remotePort: 4096, remoteHost: 'legacy-host.example' },
    });
    expect((await withRunner.locate('att-1')).route).toEqual({
      kind: 'legacy',
      remotePort: 4166,
      remoteHost: 'legacy-host.example',
    });

    const withoutRunner = makeLocator({
      attempt: makeAttempt({ runner: null }),
      legacyRoute: { remotePort: 4096 },
    });
    expect((await withoutRunner.locate('att-1')).route).toEqual({
      kind: 'legacy',
      remotePort: 4096,
    });
  });

  it('readHead runs exactly the recorded-host git argv and trims, returning null on failures', async () => {
    const { executor, calls } = fakeLegacyExecutor(() => ({}));
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      legacyExecutor: executor,
    });
    const location = await locator.locate('att-1');
    await expect(location.readHead()).resolves.toBe('abc…');
    expect(calls[0]).toEqual(['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', WORKTREE, ...CLONE_GIT_CONFIG_PINS, 'rev-parse', 'HEAD']);
    expect(calls[0]?.length).toBe(1 + RECORDED_OBJECTS_GIT_ENV_VARS.length + 3 + CLONE_GIT_CONFIG_PINS.length + 2);

    const failing = fakeLegacyExecutor(() => ({ exitCode: 1 }));
    const failingLocator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      legacyExecutor: failing.executor,
    });
    const failingLocation = await failingLocator.locate('att-1');
    await expect(failingLocation.readHead()).resolves.toBeNull();

    const throwingExecutor: CommandExecutorPort = {
      run: async () => {
        throw new Error('spawn failed');
      },
    };
    const throwingLocator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      legacyExecutor: throwingExecutor,
    });
    const throwingLocation = await throwingLocator.locate('att-1');
    await expect(throwingLocation.readHead()).resolves.toBeNull();
  });

  it('readDiff refuses invalid shas without running anything and runs the exact argv for valid ones', async () => {
    const { executor, calls } = fakeLegacyExecutor(() => ({}));
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      legacyExecutor: executor,
    });
    const location = await locator.locate('att-1');

    await expect(location.readDiff('main', 'abc1234')).resolves.toBeNull();
    await expect(location.readDiff('--output=/tmp/x', 'abc1234')).resolves.toBeNull();
    expect(calls).toHaveLength(0);

    await expect(location.readDiff(A40, B40)).resolves.toBe('abc…\n');
    expect(calls[0]).toEqual([
      'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git',
      '-C',
      WORKTREE,
      ...CLONE_GIT_CONFIG_PINS,
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      `${A40}...${B40}`,
      '--',
    ]);
  });

  it('readStatus returns an empty string for a clean tree, never null', async () => {
    const { executor, calls } = fakeLegacyExecutor(() => ({ stdout: '' }));
    const locator = makeLocator({
      attempt: makeAttempt({
        runner: {
          kind: 'opencode',
          remotePort: 4166,
          host: null,
          agent: null,
          model: 'example-provider/glm-5.3',
          variant: null,
        },
      }),
      legacyExecutor: executor,
    });
    const location = await locator.locate('att-1');
    await expect(location.readStatus()).resolves.toBe('');
    expect(calls[0]).toEqual(['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', WORKTREE, ...CLONE_GIT_CONFIG_PINS, 'status', '--porcelain=v1']);
  });

  it('verifyBase is true only for an ancestor base with no merge in range, false for stale, rebased or merged heads, null on failure', async () => {
    const script: Array<Partial<CommandRunResult>> = [
      { exitCode: 0 }, { exitCode: 0, stdout: '0\n' }, // linear descendant
      { exitCode: 1 }, // rebased onto newer main: base is no longer an ancestor
      { exitCode: 0 }, { exitCode: 0, stdout: '2\n' }, // newer main merged in
      { exitCode: 128 }, // unreadable
    ];
    const { executor, calls } = fakeLegacyExecutor((index) => script[index] ?? {});
    const locator = makeLocator({ attempt: makeAttempt(), legacyExecutor: executor });
    const location = await locator.locate('att-1');

    await expect(location.verifyBase(B40, A40)).resolves.toBe(true);
    await expect(location.verifyBase(B40, A40)).resolves.toBe(false);
    await expect(location.verifyBase(B40, A40)).resolves.toBe(false);
    await expect(location.verifyBase(B40, A40)).resolves.toBeNull();
    await expect(location.verifyBase('main', A40)).resolves.toBe(false);
    expect(calls).toHaveLength(6);
    expect(calls[0]).toEqual([
      'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', WORKTREE, ...CLONE_GIT_CONFIG_PINS, 'merge-base', '--is-ancestor', B40, A40,
    ]);
    expect(calls[1]).toEqual([
      'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', WORKTREE, ...CLONE_GIT_CONFIG_PINS, 'rev-list', '--merges', '--count', `${B40}..${A40}`,
    ]);
  });

  it('reprepare reads the record afresh on every call and never serves a cached base', async () => {
    const { executor } = fakeLegacyExecutor(() => ({}));
    let recorded = B40;
    const locator = new AttemptReviewLocator({
      findAttempt: async () => makeAttempt({ baseCommit: recorded }),
      executorForHost: new ExecutorForHost({ hosts, legacyExecutor: executor }),
      hosts,
    });
    const location = await locator.locate('att-1');
    recorded = 'c'.repeat(40);
    await expect(location.reprepare()).resolves.toBe('c'.repeat(40));
    recorded = 'd'.repeat(40);
    await expect(location.reprepare()).resolves.toBe('d'.repeat(40));
  });

  it('CRI C6: a head rebased onto newer main is refused; reprepare never adopts the fork point with origin/main', async () => {
    const M = 'f'.repeat(40);
    const calls: string[][] = [];
    // The recorded base B is not an ancestor of the rebased head, and any merge-base query would answer M.
    const executor: CommandExecutorPort = {
      run: async (argv: readonly string[]) => {
        calls.push([...argv]);
        if (argv.includes('--is-ancestor')) {
          return { exitCode: 1, stdout: '', stderr: '' } as CommandRunResult;
        }
        return { exitCode: 0, stdout: `${M}\n`, stderr: '' } as CommandRunResult;
      },
    } as unknown as CommandExecutorPort;
    const locator = makeLocator({ attempt: makeAttempt(), legacyExecutor: executor });
    const location = await locator.locate('att-1');
    const base = await resolveReviewBase(location, A40);
    expect(base).toBeNull();
    await expect(location.reprepare()).resolves.toBe(B40);
    expect(calls.some((argv) => argv.includes('merge-base') && !argv.includes('--is-ancestor'))).toBe(false);
  });
});

describe('AttemptReviewLocator with a worktreeHost', () => {
  const copyHost: RunnerForAttemptHostSpec = {
    transport: 'ssh',
    sshAlias: 'copy.example',
    roles: ['lane-runner'],
    runner: { kind: 'agy', worktreeHost: 'lane-host-auth' },
  };
  const attempt = makeAttempt({
    runner: {
      kind: 'agy',
      remotePort: null,
      host: 'copy.example',
      hostName: 'copy',
      agent: null,
      model: null,
      variant: null,
    },
  });
  const routeWith = async (spec: RunnerForAttemptHostSpec) => {
    const locator = makeLocator({ attempt, hosts: { ...hosts, copy: spec } });
    return (await locator.locate('att-1')).route;
  };

  it("gives a homed record the named host's route, and no other agy record", async () => {
    expect(await routeWith(copyHost)).toEqual({
      kind: 'installation',
      remotePort: 46000,
      remoteHost: 'lane-host-auth.example',
      authFile: '/srv/fleet/auth/lane-host-auth.json',
    });
    expect(await routeWith({ ...copyHost, runner: { kind: 'agy' } })).toMatchObject({
      kind: 'none',
      code: 'route-not-opencode',
    });
  });

  it('refuses a remote named host that declares no authFile', async () => {
    const route = await routeWith({ ...copyHost, runner: { kind: 'agy', worktreeHost: 'lane-host' } });
    expect(route).toMatchObject({ kind: 'none', code: 'route-no-auth-file' });
  });

  it('refuses when the named host is gone', () => {
    const spec: RunnerForAttemptHostSpec = { ...copyHost, runner: { kind: 'agy', worktreeHost: 'gone' } };
    const locator = makeLocator({ attempt, hosts: { ...hosts, copy: spec } });
    expect(locator.routeFor(attempt.runner)).toMatchObject({ kind: 'none', code: 'route-host-changed' });
  });
});

describe('AttemptReviewLocator baseTests', () => {
  const recordedAttempt = makeAttempt({
    runner: {
      kind: 'opencode',
      remotePort: 46000,
      host: null,
      hostName: 'this-machine',
      agent: null,
      model: 'example-provider/glm-5.3',
      variant: null,
    },
  });
  const gateSlot = { path: '/opt/fleet/bin/gate-slot', slots: 4 };

  function locatorWith(
    executor: CommandExecutorPort,
    options: { baseTests?: boolean; hostSpec?: RunnerForAttemptHostSpec; attempt?: AttemptRecord } = {},
  ): AttemptReviewLocator {
    const efh = new ExecutorForHost({ hosts, legacyExecutor: executor });
    vi.spyOn(efh, 'executorForRecordedHost').mockReturnValue(
      options.hostSpec === undefined
        ? { ok: true, executor }
        : { ok: true, executor, hostSpec: options.hostSpec },
    );
    return new AttemptReviewLocator({
      findAttempt: async () => options.attempt ?? recordedAttempt,
      executorForHost: efh,
      hosts,
      ...(options.baseTests === undefined ? {} : { baseTests: options.baseTests }),
    });
  }

  it('has no such method and runs no command without the option or without a gate slot', async () => {
    const calls: string[][] = [];
    const executor: CommandExecutorPort = {
      run: async (argv: readonly string[]) => {
        calls.push([...argv]);
        throw new Error('unexpected command');
      },
    };
    const hostSpec: RunnerForAttemptHostSpec = {
      transport: 'local',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 46000, authFile: '/home/developer/.config/fleet/auth.json' },
    };
    const withoutOption = await locatorWith(executor, { hostSpec }).locate('att-1');
    expect(withoutOption.testsPassingOnBase).toBeUndefined();
    const withoutGateSlot = await locatorWith(executor, { baseTests: true, hostSpec }).locate('att-1');
    expect(withoutGateSlot.testsPassingOnBase).toBeUndefined();
    const legacy = await locatorWith(executor, { baseTests: true }).locate('att-1');
    expect(legacy.testsPassingOnBase).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('answers not-judged when the host does not answer', async () => {
    const executor: CommandExecutorPort = {
      run: async () => {
        throw new Error('host unreachable');
      },
    };
    const location = await locatorWith(executor, {
      baseTests: true,
      hostSpec: { ...hosts['this-machine'], runner: { ...hosts['this-machine'].runner, gateSlot } },
    }).locate('att-1');
    expect(typeof location.testsPassingOnBase).toBe('function');
    await expect(location.testsPassingOnBase?.(A40)).resolves.toEqual({
      state: 'not-judged',
      reason: 'host-unanswered',
    });
    await expect(location.testsPassingOnBase?.(location.baseCommit)).resolves.toEqual({
      state: 'nothing-to-run',
    });
  });
});

/**
 * `FLEET_TEST_PROOF` at the composition boundary: the review locator gets the base run of the changed
 * tests only for the exact value `1`, and only on a host that declares a gate slot. The attempt is
 * recorded in memory and no command is run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, AttemptReviewLocation, AttemptReviewLocator } from '@fleet/work-execution';

import { REVIEW_JOB_ENV_NAMES, reviewJobEnvironmentOf } from './conductor.js';
import { composeExecutionHosts, type ComposeExecutionHostsInput } from './work-execution-hosts.js';

const SWITCH = 'FLEET_TEST_PROOF';
const HEAD = 'a'.repeat(40);
const GATE_SLOT = { path: '/opt/fleet/bin/gate-slot', slots: 4 };

const ATTEMPT = {
  id: 'att-1',
  workOrderId: 'wo-1',
  worktreePath: '/srv/worktrees/att-1',
  baseCommit: 'b'.repeat(40),
  runner: {
    kind: 'opencode',
    remotePort: 46000,
    host: null,
    hostName: 'this-machine',
    agent: null,
    model: 'example-provider/example-model',
    variant: null,
  },
} as unknown as AttemptRecord;

/** Locates the recorded attempt through the composed locator; `env` undefined leaves `process.env` in charge. */
async function locate(
  env: Record<string, string | undefined> | undefined,
  hostSettings: { readonly gateSlot?: typeof GATE_SLOT } = { gateSlot: GATE_SLOT },
): Promise<AttemptReviewLocation> {
  const hosts = {
    'this-machine': {
      transport: 'local',
      roles: ['lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        authFile: '/srv/config/auth.json',
        ...hostSettings,
      },
    },
  };
  const reviewLocatorRef: { locator?: AttemptReviewLocator } = {};
  const composed = composeExecutionHosts({
    options: { ...(env === undefined ? {} : { env }), installation: { hosts } } as unknown as ComposeExecutionHostsInput['options'],
    roleExecutors: { worktree: {} as never, orchestrator: {} as never, verifier: {} as never },
    reviewLocatorRef,
    runnerProfile: undefined as never,
    executorForHostName: () => ({ ok: false, reason: 'none' }),
    runGhSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    ghBinaryCandidates: [],
    forgeRead: {} as never,
    forgeActionOverrides: () => ({}),
    readGitHeadOverSsh: async () => HEAD,
    readGitHeadLocally: async () => HEAD,
    readGitHead: async () => HEAD,
    headRouteForExecutor: () => ({ route: 'local' }),
    runGitCommand: async () => '',
  });
  vi.spyOn(composed.attemptRepository, 'findAttemptById').mockResolvedValue(ATTEMPT);
  return reviewLocatorRef.locator!.locate('att-1');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the switch for the base run of the changed tests', () => {
  it('leaves the base run off unless the switch is exactly 1', async () => {
    vi.stubEnv(SWITCH, undefined);
    expect(await locate(undefined)).not.toHaveProperty('testsPassingOnBase');
    for (const value of [undefined, '', '0', 'true', ' 1', '1 ', '01', '11']) {
      expect(await locate({ [SWITCH]: value }), `value ${JSON.stringify(value)}`).not.toHaveProperty('testsPassingOnBase');
    }
    // A given environment object is the only one read, so the process environment cannot switch it on.
    vi.stubEnv(SWITCH, '1');
    expect(await locate({})).not.toHaveProperty('testsPassingOnBase');
  });

  it('gives the review location the base run when the switch is 1', async () => {
    vi.stubEnv(SWITCH, undefined);
    expect((await locate({ [SWITCH]: '1' })).testsPassingOnBase).toBeTypeOf('function');
    vi.stubEnv(SWITCH, '1');
    expect((await locate(undefined)).testsPassingOnBase).toBeTypeOf('function');
  });

  it('leaves the base run off for a host without a gate slot', async () => {
    const env = { [SWITCH]: '1' };
    expect((await locate(env)).testsPassingOnBase).toBeTypeOf('function');
    expect(await locate(env, {})).not.toHaveProperty('testsPassingOnBase');
  });

  it('hands the switch to a detached review job', () => {
    expect(REVIEW_JOB_ENV_NAMES).toContain(SWITCH);
    expect(reviewJobEnvironmentOf({ [SWITCH]: '1', FLEET_UNLISTED: '1' })).toEqual({ [SWITCH]: '1' });
    expect(reviewJobEnvironmentOf({})).toEqual({});
  });
});

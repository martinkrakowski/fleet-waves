import { describe, expect, it } from 'vitest';

import type { PolicySection, ResolvedConductorPolicy } from '../types.js';
import { conductorRevision } from '../conductor-revision.js';
import {
  CONDUCTOR_AUTO_START_BOUNDS,
  DEFAULT_CONDUCTOR_AUTO_START,
  DEFAULT_CONDUCTOR_POLICY,
  resolveConductorPolicy,
} from '../policy.js';
import { parseInstallation } from '../parse.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

describe('policy.conductor.autoStart (AUTOSTART-3a-a1a)', () => {
  it('defaults autoStart to off', () => {
    const expected = { enabled: false, maxPerPass: 3, staleAfterDays: 5 };
    expect(DEFAULT_CONDUCTOR_AUTO_START).toEqual(expected);
    expect(DEFAULT_CONDUCTOR_POLICY.autoStart).toEqual(expected);
    expect(resolveConductorPolicy(undefined).autoStart).toEqual(expected);
    expect(resolveConductorPolicy({ conductor: { enabled: true } }).autoStart).toEqual(expected);
    // Deeply frozen.
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_AUTO_START)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CONDUCTOR_POLICY.autoStart)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy(undefined).autoStart)).toBe(true);
    expect(Object.isFrozen(resolveConductorPolicy({ conductor: { enabled: true } }).autoStart)).toBe(true);
    // The declared bounds match the default.
    expect(CONDUCTOR_AUTO_START_BOUNDS.maxPerPass).toEqual({ min: 1, max: 8 });
    expect(CONDUCTOR_AUTO_START_BOUNDS.staleAfterDays).toEqual({ min: 1, max: 30 });
  });

  it('keeps the revision with a default autoStart block', () => {
    const policy: ResolvedConductorPolicy = resolveConductorPolicy({
      conductor: {
        enabled: true,
        stopGraceMinutes: 30,
        reaper: {
          enabled: true,
          intervalMinutes: 10,
          graceMinutes: 5,
          staleStopMinutes: 30,
          repairs: { 'leaked-slot': true },
        },
      },
    });
    const withAutoStart: ResolvedConductorPolicy = {
      ...policy,
      autoStart: { enabled: true, maxPerPass: 8, staleAfterDays: 30 },
    };
    // The revision hashes named fields only, so the default block changes nothing
    // and a non-default block would: it is not hashed yet.
    expect(conductorRevision(policy)).toBe(conductorRevision(withAutoStart));
  });

  it('still refuses an installation that carries autoStart', () => {
    const carried = {
      ...validV2,
      policy: {
        ...validV2.policy,
        conductor: { enabled: false, autoStart: { enabled: true, maxPerPass: 3, staleAfterDays: 5 } },
      },
    };
    const section = { conductor: { enabled: false, autoStart: { enabled: true } } } as unknown as PolicySection;
    expect(parseInstallation(carried)).toEqual({ ok: false, errors: expect.any(Array) });
    // The resolver answers the whole default policy for a file that carries the key (fails closed).
    const resolved = resolveConductorPolicy(section);
    expect(resolved.enabled).toBe(false);
    expect(resolved.autoStart).toEqual({ enabled: false, maxPerPass: 3, staleAfterDays: 5 });
    expect(resolved).toEqual(resolveConductorPolicy(undefined));
  });
});

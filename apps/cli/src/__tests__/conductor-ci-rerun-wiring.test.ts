import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

const advanceDeps = vi.hoisted(() => [] as { ciRerunFailedOnce?: unknown }[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  return {
    ...original,
    AdvanceLaneRunUseCase: class extends Original {
      constructor(deps: { ciRerunFailedOnce?: unknown }) {
        super(deps);
        advanceDeps.push(deps);
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const HOSTS = {
  local: {
    transport: 'local' as const,
    worktreeRoot: '/tmp/fleet-ci-rerun-worktrees',
    roles: ['orchestrator', 'lane-runner'] as ('orchestrator' | 'lane-runner')[],
    runner: {
      kind: 'opencode' as const,
      port: 46000,
      capabilities: {
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        filesystemScope: 'scoped-worktree' as const,
      },
      maxLanes: 2,
    },
  },
};

beforeEach(() => {
  advanceDeps.length = 0;
});

/** What the live conductor hands the advance use case for this `policy.conductor` block. */
function rerunSettingFor(conductor: object | undefined): unknown {
  advanceDeps.length = 0;
  const installation = {
    schemaVersion: 2,
    hosts: HOSTS,
    forge: { mode: 'none' },
    ...(conductor === undefined ? {} : { policy: { conductor } }),
  } as unknown as FleetInstallation;
  const runtime = createFleetCliRuntime({
    installation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(advanceDeps).toHaveLength(1);
  return advanceDeps[0]?.ciRerunFailedOnce;
}

describe('live conductor policy.conductor.ciRerunFailedOnce wiring', () => {
  it('passes the rerun setting to the conductor when it is true', () => {
    expect(rerunSettingFor({ enabled: true, ciRerunFailedOnce: true })).toBe(true);
  });

  it('passes the rerun setting as false when absent', () => {
    expect(rerunSettingFor({ enabled: true })).toBe(false);
    expect(rerunSettingFor(undefined)).toBe(false);
  });

  it('passes the rerun setting as false when it is off or malformed', () => {
    for (const ciRerunFailedOnce of [false, 'true', 1, null]) {
      expect(rerunSettingFor({ enabled: true, ciRerunFailedOnce }), String(ciRerunFailedOnce)).toBe(false);
    }
  });
});

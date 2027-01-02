import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

const advanceDeps = vi.hoisted(() => [] as { listConflictUpdate?: unknown }[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  return {
    ...original,
    AdvanceLaneRunUseCase: class extends Original {
      constructor(deps: { listConflictUpdate?: unknown }) {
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
    worktreeRoot: '/tmp/fleet-list-conflict-worktrees',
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

afterEach(() => {
  vi.unstubAllEnvs();
});

/** What the live conductor hands the advance use case for this value of the switch. */
function listConflictUpdateFor(value: string | undefined): unknown {
  advanceDeps.length = 0;
  vi.stubEnv('FLEET_LIST_CONFLICT_UPDATE', value);
  const installation = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } } as unknown as FleetInstallation;
  const runtime = createFleetCliRuntime({
    installation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(advanceDeps).toHaveLength(1);
  return advanceDeps[0]?.listConflictUpdate;
}

describe('live conductor FLEET_LIST_CONFLICT_UPDATE wiring', () => {
  it('passes the update of a list conflict for the exact value 1', () => {
    const passed = listConflictUpdateFor('1');
    expect(passed).toMatchObject({
      readMainConflict: expect.any(Function),
      refreshFromMain: expect.any(Function),
    });
  });

  it('passes nothing when the switch is absent or has another value', () => {
    for (const value of [undefined, '', '0', 'true', ' 1']) {
      expect(listConflictUpdateFor(value), String(value)).toBeUndefined();
    }
  });
});

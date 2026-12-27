import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

const advanceDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  return {
    ...original,
    AdvanceLaneRunUseCase: class extends Original {
      constructor(deps: unknown) {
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
    worktreeRoot: '/tmp/fleet-pc4-worktrees',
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

interface LiveDeps {
  profileRead?: { readProjectProfile?: unknown };
  publishedHead?: { keepPublishedHead?: unknown };
}

function liveDeps(): LiveDeps {
  const installation = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } } as unknown as FleetInstallation;
  const runtime = createFleetCliRuntime({
    installation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(advanceDeps).toHaveLength(1);
  return advanceDeps[0] as LiveDeps;
}

describe('live conductor profile read wiring (fix-round shell test opt-in)', () => {
  it('hands the stored-profile reader to the advance use case, so a fix round can resolve the project opt-in', () => {
    const deps = liveDeps();
    expect(typeof deps.profileRead?.readProjectProfile).toBe('function');
  });
});

describe('live conductor published head wiring', () => {
  it('hands the workspace comparison to the advance use case, so a round of a published run can be collected', () => {
    expect(typeof liveDeps().publishedHead?.keepPublishedHead).toBe('function');
  });
});

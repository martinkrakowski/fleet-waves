import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

const advanceDeps = vi.hoisted(() => [] as unknown[]);
const gateDeps = vi.hoisted(() => [] as { gatePhases?: boolean; ciSuites?: unknown }[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  const OriginalGate = original.RequestAttemptAcceptanceUseCase as new (deps: unknown) => object;
  return {
    ...original,
    RequestAttemptAcceptanceUseCase: class extends OriginalGate {
      constructor(deps: { gatePhases?: boolean; ciSuites?: unknown }) {
        super(deps);
        gateDeps.push(deps);
      }
    },
    AdvanceLaneRunUseCase: class extends Original {
      constructor(deps: unknown) {
        super(deps);
        advanceDeps.push(deps);
      }
    },
  };
});

import { CiSuiteResultsAdapter } from '@fleet/work-execution';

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
  gateDeps.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function liveAdvanceDeps(policy?: unknown): {
  deps: { slowSuitesInCi?: unknown };
  driver: ReturnType<typeof buildLiveConductorDriver>;
} {
  const installation = {
    schemaVersion: 2,
    hosts: HOSTS,
    forge: { mode: 'none' },
    ...(policy === undefined ? {} : { policy }),
  } as unknown as FleetInstallation;
  const runtime = createFleetCliRuntime({
    installation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(advanceDeps).toHaveLength(1);
  return { deps: advanceDeps[0] as { slowSuitesInCi?: unknown }, driver };
}

describe('live conductor policy.conductor.slowSuites wiring', () => {
  const ci = { conductor: { enabled: true, slowSuites: 'ci' } };

  it('hands the setting to the advance use case, and is off without the key', () => {
    vi.stubEnv('FLEET_GATE_PHASES', '1');
    vi.stubEnv('FLEET_TRAIN_TITLE_CODE', undefined);
    expect(liveAdvanceDeps(ci).deps.slowSuitesInCi).toBe(true);
    advanceDeps.length = 0;
    expect(liveAdvanceDeps({ conductor: { enabled: true } }).deps.slowSuitesInCi).toBe(false);
  });

  it('binds the CI reader to the conducted gate even without the key, so a started run can finish', () => {
    vi.stubEnv('FLEET_GATE_PHASES', '1');
    vi.stubEnv('FLEET_TRAIN_TITLE_CODE', undefined);
    liveAdvanceDeps({ conductor: { enabled: true } });
    const phased = gateDeps.filter((deps) => deps.gatePhases === true);
    expect(phased).toHaveLength(1);
    expect(phased[0]?.ciSuites).toBeInstanceOf(CiSuiteResultsAdapter);
  });

  it('refuses to start without the two-phase gate', () => {
    vi.stubEnv('FLEET_GATE_PHASES', undefined);
    vi.stubEnv('FLEET_TRAIN_TITLE_CODE', undefined);
    expect(() => liveAdvanceDeps(ci)).toThrow("needs FLEET_GATE_PHASES=1");
  });

  it('refuses to start together with the merge train title code', () => {
    vi.stubEnv('FLEET_GATE_PHASES', '1');
    vi.stubEnv('FLEET_TRAIN_TITLE_CODE', '1');
    expect(() => liveAdvanceDeps(ci)).toThrow('cannot be used with FLEET_TRAIN_TITLE_CODE=1');
    expect(() => liveAdvanceDeps({ conductor: { enabled: true } })).not.toThrow();
  });
});

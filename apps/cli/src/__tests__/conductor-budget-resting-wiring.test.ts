import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { AttemptRecord } from '@fleet/work-execution';

const startDeps = vi.hoisted(
  () => [] as { budgetResting?: () => Promise<readonly string[]> }[],
);
const advanceDeps = vi.hoisted(
  () => [] as { budgetResting?: () => Promise<readonly string[]> }[],
);
const fixDeps = vi.hoisted(
  () => [] as { budgetResting?: () => Promise<readonly string[]> }[],
);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const OriginalStart = original.StartLaneRunUseCase as new (deps: unknown) => object;
  const OriginalAdvance = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  const OriginalFix = original.PrepareFixAttemptUseCase as new (deps: unknown) => object;
  return {
    ...original,
    StartLaneRunUseCase: class extends OriginalStart {
      constructor(deps: unknown) {
        super(deps);
        startDeps.push(deps as { budgetResting?: () => Promise<readonly string[]> });
      }
    },
    AdvanceLaneRunUseCase: class extends OriginalAdvance {
      constructor(deps: unknown) {
        super(deps);
        advanceDeps.push(deps as { budgetResting?: () => Promise<readonly string[]> });
      }
    },
    PrepareFixAttemptUseCase: class extends OriginalFix {
      constructor(deps: unknown) {
        super(deps);
        fixDeps.push(deps as { budgetResting?: () => Promise<readonly string[]> });
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const SEAT_ID = 'seat-budget';
const SEAT_MODEL = 'acme/model-budget';

const HOSTS = {
  local: {
    transport: 'local' as const,
    worktreeRoot: '/tmp/fleet-budget-worktrees',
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

function installation(): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: HOSTS,
    forge: { mode: 'none' },
    seats: [
      {
        id: SEAT_ID,
        tool: 'opencode',
        model: SEAT_MODEL,
        roles: ['implementer'],
        costClass: 'paid',
        dailyRequestBudget: 1,
      },
    ],
    chains: { implementer: [{ seatId: SEAT_ID }] },
  } as unknown as FleetInstallation;
}

function attemptOfToday(nowIso: string): AttemptRecord {
  return {
    id: 'attempt-budget',
    workOrderId: 'wo-budget',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-budget',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: SEAT_ID,
      model: SEAT_MODEL,
      tool: 'opencode',
      variant: null,
      agent: 'lane',
    },
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
}

beforeEach(() => {
  startDeps.length = 0;
  advanceDeps.length = 0;
  fixDeps.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('live conductor daily request budget wiring', () => {
  it('the live start is given the seats that spent their budget', async () => {
    const runtime = createFleetCliRuntime({ installation: installation() });
    await runtime.execution.attemptRepository.saveAttempt(attemptOfToday(new Date().toISOString()));
    buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });

    expect(startDeps).toHaveLength(1);
    await expect(startDeps[0]?.budgetResting?.()).resolves.toEqual([SEAT_ID]);
  });

  it('the live start proceeds when the budget cannot be read', async () => {
    const runtime = createFleetCliRuntime({ installation: installation() });
    vi.spyOn(runtime.execution.attemptRepository, 'listAllAttempts').mockRejectedValue(
      new Error('example attempt read failure'),
    );
    buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });

    expect(startDeps).toHaveLength(1);
    await expect(startDeps[0]?.budgetResting?.()).resolves.toEqual([]);
  });

  it('the live advance and fix preparation are given the seats that spent their budget', async () => {
    const runtime = createFleetCliRuntime({ installation: installation() });
    await runtime.execution.attemptRepository.saveAttempt(attemptOfToday(new Date().toISOString()));
    buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });

    expect(advanceDeps).toHaveLength(1);
    expect(fixDeps).toHaveLength(1);
    await expect(advanceDeps[0]?.budgetResting?.()).resolves.toEqual([SEAT_ID]);
    await expect(fixDeps[0]?.budgetResting?.()).resolves.toEqual([SEAT_ID]);
  });

  it('the live start proceeds when the catalogue cannot be read', async () => {
    const runtime = createFleetCliRuntime({ installation: installation() });
    vi.spyOn(runtime.execution.seatCatalog, 'readSeatCatalog').mockReturnValue({
      outcome: 'unknown',
      reason: 'unreadable',
    });
    buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });

    expect(startDeps).toHaveLength(1);
    await expect(startDeps[0]?.budgetResting?.()).resolves.toEqual([]);
  });
});

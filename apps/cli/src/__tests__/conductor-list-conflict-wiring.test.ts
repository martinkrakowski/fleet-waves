import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { WorkspacePort } from '@fleet/work-execution';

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

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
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

type ListConflictUpdate = Required<Pick<WorkspacePort, 'readMainConflict' | 'refreshFromMain'>>;

/** What the live conductor hands the advance use case for this value of the switch. */
function listConflictUpdateFor(value: string | undefined): {
  readonly passed: ListConflictUpdate | undefined;
  readonly workspace: FleetCliRuntime['execution']['workspace'];
} {
  advanceDeps.length = 0;
  vi.stubEnv('FLEET_LIST_CONFLICT_UPDATE', value);
  const installation = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } } as unknown as FleetInstallation;
  const runtime = createFleetCliRuntime({
    installation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(advanceDeps).toHaveLength(1);
  return {
    passed: advanceDeps[0]?.listConflictUpdate as ListConflictUpdate | undefined,
    workspace: runtime.execution.workspace,
  };
}

describe('live conductor FLEET_LIST_CONFLICT_UPDATE wiring', () => {
  it('passes the workspace update of a list conflict for the exact value 1', async () => {
    const { passed, workspace } = listConflictUpdateFor('1');
    expect(passed).toBeDefined();
    const update = passed as ListConflictUpdate;
    const readRequest = {
      clonePath: '/tmp/fleet-list-conflict-clone',
      headCommit: 'a'.repeat(40),
      recordedHost: {
        kind: 'opencode' as const,
        remotePort: 46000,
        host: null,
        hostName: 'local',
        agent: null,
        model: null,
        variant: null,
      },
      expectedRepository: 'https://example.invalid/fleet.git',
    };
    const refreshRequest = {
      worktreePath: '/tmp/fleet-list-conflict-worktrees/lane',
      oldBaseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
    };
    const read = vi.spyOn(workspace, 'readMainConflict').mockResolvedValue({ outcome: 'lists-only' });
    const refresh = vi.spyOn(workspace, 'refreshFromMain').mockResolvedValue({
      outcome: 'refreshed',
      newBaseCommit: 'c'.repeat(40),
      newHeadCommit: 'd'.repeat(40),
    });

    await expect(update.readMainConflict(readRequest)).resolves.toEqual({ outcome: 'lists-only' });
    await expect(update.refreshFromMain(refreshRequest)).resolves.toEqual({
      outcome: 'refreshed',
      newBaseCommit: 'c'.repeat(40),
      newHeadCommit: 'd'.repeat(40),
    });
    expect(read).toHaveBeenCalledWith(readRequest);
    expect(refresh).toHaveBeenCalledWith(refreshRequest);
  });

  it('passes nothing when the switch is absent or has another value', () => {
    for (const value of [undefined, '', '0', 'true', ' 1']) {
      expect(listConflictUpdateFor(value).passed, String(value)).toBeUndefined();
    }
  });
});

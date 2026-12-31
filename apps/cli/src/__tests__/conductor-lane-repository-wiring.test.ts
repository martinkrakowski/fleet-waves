import { parseInstallation } from '@fleet/installation';
import type { AdvanceLaneRunDependencies, ReapLaneWorktreesDependencies, StartLaneRunDependencies } from '@fleet/work-execution';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const startDeps = vi.hoisted(() => [] as unknown[]);
const advanceDeps = vi.hoisted(() => [] as unknown[]);
const reaperDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class Recorded extends actual.StartLaneRunUseCase {
    constructor(...args: ConstructorParameters<typeof actual.StartLaneRunUseCase>) {
      super(...args);
      startDeps.push(args[0]);
    }
  }
  class RecordedAdvance extends actual.AdvanceLaneRunUseCase {
    constructor(...args: ConstructorParameters<typeof actual.AdvanceLaneRunUseCase>) {
      super(...args);
      advanceDeps.push(args[0]);
    }
  }
  class RecordedReaper extends actual.ReapLaneWorktreesUseCase {
    constructor(...args: ConstructorParameters<typeof actual.ReapLaneWorktreesUseCase>) {
      super(...args);
      reaperDeps.push(args[0]);
    }
  }
  return { ...actual, StartLaneRunUseCase: Recorded, AdvanceLaneRunUseCase: RecordedAdvance, ReapLaneWorktreesUseCase: RecordedReaper };
});

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

/** The setting the live driver hands the start use case. */
function liveSetting(conductor: object): StartLaneRunDependencies['laneRepository'] {
  const parsed = parseInstallation({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: { kind: 'opencode', port: 46000 },
      },
    },
    policy: { conductor },
  });
  if (!parsed.ok) {
    throw new Error('the fixture installation did not parse');
  }
  startDeps.length = 0;
  buildLiveConductorDriver(createFleetCliRuntime({ installation: parsed.installation }), { maxActiveRuns: 1 });
  expect(startDeps).toHaveLength(1);
  return (startDeps[0] as StartLaneRunDependencies).laneRepository;
}

describe('live conductor policy.conductor.laneRepository wiring', () => {
  beforeEach(() => {
    startDeps.length = 0;
    advanceDeps.length = 0;
    reaperDeps.length = 0;
  });

  it('hands the setting to the start use case, and worktree without the key', () => {
    expect(liveSetting({ enabled: true, laneRepository: 'own' })).toBe('own');
    expect(liveSetting({ enabled: true })).toBe('worktree');
  });

  it('hands the start the port that makes a lane repository', async () => {
    liveSetting({ enabled: true, laneRepository: 'own' });
    const { laneRepositoryPort } = startDeps[0] as StartLaneRunDependencies;
    const lane = {
      clonePath: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees', worktreePath: '/srv/fleet/worktrees/lane',
      branchName: 'fleet/lane', baseCommit: 'a'.repeat(40), repositoryAddress: 'https://example.invalid/project.git',
      recordedHost: { kind: 'opencode', hostName: 'elsewhere', host: null, remotePort: 46000, agent: null, model: null, variant: null },
    } as const;
    expect(await laneRepositoryPort!.readLaneFolder(lane)).toEqual({ outcome: 'unknown', reason: 'host-unresolved' });
    expect(await laneRepositoryPort!.createLaneRepository(lane)).toEqual({ outcome: 'unknown', reason: 'host-unresolved' });
  });

  it('hands the advance the port that receives a lane result, and all that the receive step reads', async () => {
    liveSetting({ enabled: true });
    expect(advanceDeps).toHaveLength(1);
    const deps = advanceDeps[0] as AdvanceLaneRunDependencies;
    expect(deps).toMatchObject({
      worktreeInspect: expect.anything(), workOrderRepo: expect.anything(), profileRead: expect.anything(),
    });
    // A host the installation does not have is answered without any command.
    const answer = await deps.laneRepository!.receiveLaneCommit({
      clonePath: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees', worktreePath: '/srv/fleet/worktrees/lane',
      branchName: 'fleet/lane', baseCommit: 'a'.repeat(40), repositoryAddress: 'https://example.invalid/project.git',
      recordedHost: { kind: 'opencode', hostName: 'elsewhere', host: null, remotePort: 46000, agent: null, model: null, variant: null },
      commit: 'b'.repeat(40),
    });
    expect(answer).toEqual({ outcome: 'unknown', reason: 'host-unresolved' });
  });

  it('hands the lane reaper the port that ends a lane repository', async () => {
    liveSetting({ enabled: true });
    expect(reaperDeps).toHaveLength(1);
    const { laneRepository } = reaperDeps[0] as ReapLaneWorktreesDependencies;
    const lane = {
      clonePath: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees', worktreePath: '/srv/fleet/worktrees/lane',
      branchName: 'fleet/lane', baseCommit: 'a'.repeat(40), repositoryAddress: 'https://example.invalid/project.git',
      recordedHost: { kind: 'opencode', hostName: 'elsewhere', host: null, remotePort: 46000, agent: null, model: null, variant: null },
    } as const;
    expect(await laneRepository!.secureLaneWork({ ...lane, commit: 'b'.repeat(40) })).toEqual({ outcome: 'unknown', reason: 'host-unresolved' });
    expect(await laneRepository!.releaseLaneBase(lane)).toEqual({ outcome: 'unknown', reason: 'host-unresolved' });
  });
});

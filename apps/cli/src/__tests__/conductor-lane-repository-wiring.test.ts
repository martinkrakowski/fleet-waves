import { parseInstallation } from '@fleet/installation';
import type { StartLaneRunDependencies } from '@fleet/work-execution';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const startDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class Recorded extends actual.StartLaneRunUseCase {
    constructor(...args: ConstructorParameters<typeof actual.StartLaneRunUseCase>) {
      super(...args);
      startDeps.push(args[0]);
    }
  }
  return { ...actual, StartLaneRunUseCase: Recorded };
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
  });

  it('hands the setting to the start use case, and worktree without the key', () => {
    expect(liveSetting({ enabled: true, laneRepository: 'own' })).toBe('own');
    expect(liveSetting({ enabled: true })).toBe('worktree');
  });
});

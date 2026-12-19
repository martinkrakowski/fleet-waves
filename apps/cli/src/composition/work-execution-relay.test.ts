import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  ProjectProfileView,
  WorkOrderRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { trustedGateRelayRootsForAttempt } from './work-execution.js';

const RELAY_RUNNER = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'solstice-ssh',
  hostName: 'solstice',
  agent: null,
  model: null,
  variant: null,
} as const;

const ATTEMPT = {
  id: 'attempt-1',
  workOrderId: 'work-order-1',
  runner: {
    kind: 'agy',
    remotePort: null,
    host: 'agy-container',
    hostName: 'agy',
    agent: null,
    model: 'vendor/implementer',
    variant: null,
  },
  handoff: {
    laneHost: RELAY_RUNNER,
    laneWorktreePath: '/srv/worktrees/lane-1',
    bareClonePath: '/srv/repos/fleet.git',
    expectedParentHead: 'a'.repeat(40),
    preGuardVerifiedAtIso: null,
    postGuardVerifiedAtIso: null,
    fetchedHeadCommit: 'b'.repeat(40),
  },
} as unknown as AttemptRecord;

const WORK_ORDER = {
  id: 'work-order-1',
  projectId: 'project-1',
} as WorkOrderRecord;

const PROFILE: ProjectProfileView = {
  projectId: 'project-1',
  status: 'active',
  repository: 'repo',
  clones: {
    solstice: {
      path: '/srv/clone',
      worktreeRoot: '/srv/worktrees',
      barePath: '/srv/repos/fleet.git',
    },
  },
  gateProcedures: [],
  revision: 1,
};

function dependencies(profile: ProjectProfileView | null = PROFILE): {
  readonly attemptRepository: { readonly findAttemptById: () => Promise<AttemptRecord | null> };
  readonly workOrderRepository: { readonly findWorkOrderById: () => Promise<WorkOrderRecord | null> };
  readonly profileRead: { readonly readProjectProfile: () => Promise<ProjectProfileView | null> };
} {
  return {
    attemptRepository: {
      async findAttemptById() {
        return ATTEMPT;
      },
    },
    workOrderRepository: {
      async findWorkOrderById() {
        return WORK_ORDER;
      },
    },
    profileRead: {
      async readProjectProfile() {
        return profile;
      },
    },
  };
}

describe('trustedGateRelayRootsForAttempt', () => {
  it('authorizes the exact host and profile paths recorded for the attempt', async () => {
    await expect(
      trustedGateRelayRootsForAttempt('attempt-1', dependencies()),
    ).resolves.toEqual({
      hostNames: ['solstice'],
      bareRoots: ['/srv/repos/fleet.git'],
      worktreeRoots: ['/srv/worktrees'],
    });
  });

  it('authorizes nothing when the active profile no longer confirms the handoff', async () => {
    const changed = {
      ...PROFILE,
      clones: {
        solstice: {
          ...PROFILE.clones.solstice,
          barePath: '/srv/repos/other.git',
        },
      },
    };
    await expect(
      trustedGateRelayRootsForAttempt('attempt-1', dependencies(changed)),
    ).resolves.toBeUndefined();
  });

  it('authorizes nothing when the profile is absent or unreadable', async () => {
    await expect(
      trustedGateRelayRootsForAttempt('attempt-1', dependencies(null)),
    ).resolves.toBeUndefined();

    await expect(
      trustedGateRelayRootsForAttempt('attempt-1', {
        ...dependencies(),
        profileRead: {
          async readProjectProfile(): Promise<ProjectProfileView> {
            throw new Error('profile unavailable');
          },
        },
      }),
    ).resolves.toBeUndefined();
  });

  it('is configured on the production GatePredicateAdapter', () => {
    const runtime = createFleetCliRuntime({});
    const gate = runtime.execution.attemptGate as unknown as {
      deps?: {
        gatePredicates?: {
          trustedRelayRoots?: unknown;
        };
      };
    };
    expect(typeof gate.deps?.gatePredicates?.trustedRelayRoots).toBe('function');
  });
});

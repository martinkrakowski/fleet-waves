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
    worktreeRoot: '/tmp/fleet-r7b2b-worktrees',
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

const SEATS = [
  { id: 'rev-1', tool: 'opencode', model: 'review-model-1', roles: ['reviewer'], costClass: 'metered' },
  { id: 'fx-2', tool: 'opencode', model: 'fix-model-2', roles: ['implementer'], costClass: 'metered' },
  { id: 'fx-blank', tool: 'opencode', model: '   ', roles: ['implementer'], costClass: 'metered' },
];

const CHAINS = { reviewer: [{ seatId: 'rev-1' }] };

beforeEach(() => {
  advanceDeps.length = 0;
});

interface EscalationDeps {
  readonly escalationSeat?: unknown;
  readonly reviewerModel?: unknown;
  readonly codeReviewBesideBriefCheck?: unknown;
  readonly detachedReviews?: unknown;
  readonly reviewJobs?: unknown;
}

/**
 * The runtime is built over a valid base installation (composition validates it and refuses
 * the unresolvable shapes under test); the wiring then reads the installation under test.
 */
function liveAdvanceDeps(shape: Record<string, unknown>, stateDir?: string): EscalationDeps {
  const base = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } };
  const runtime = createFleetCliRuntime({
    installation: base as unknown as FleetInstallation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  const installation = { ...base, ...shape } as unknown as FleetInstallation;
  buildLiveConductorDriver({ ...runtime, installation }, { maxActiveRuns: 1, ...(stateDir === undefined ? {} : { stateDir }) });
  expect(advanceDeps).toHaveLength(1);
  return advanceDeps[0] as EscalationDeps;
}

function policyOf(escalationSeat?: string): Record<string, unknown> {
  return { conductor: { enabled: true, ...(escalationSeat === undefined ? {} : { escalationSeat }) } };
}

describe('policy.conductor.codeReviewBesideBriefCheck wiring', () => {
  it.each([
    ['no policy', {}, false],
    ['the key absent', { policy: policyOf() }, false],
    ['the key off', { policy: { conductor: { enabled: true, codeReviewBesideBriefCheck: false } } }, false],
    ['the key on', { policy: { conductor: { enabled: true, codeReviewBesideBriefCheck: true } } }, true],
  ])('%s reaches AdvanceLaneRunUseCase', (_label, shape, expected) => {
    expect(liveAdvanceDeps(shape).codeReviewBesideBriefCheck).toBe(expected);
  });
});

describe('policy.conductor.detachedReviews wiring', () => {
  it.each([
    ['the key absent', {}, false],
    ['the key off', { detachedReviews: false }, false],
    ['the key on', { detachedReviews: true }, true],
  ])('%s decides whether AdvanceLaneRunUseCase gets the job port', (_label, key, expected) => {
    const deps = liveAdvanceDeps({ policy: { conductor: { enabled: true, ...key } } }, '/srv/fleet-example/state');
    expect(deps.detachedReviews === true).toBe(expected);
    expect(deps.reviewJobs !== undefined).toBe(expected);
  });
});

describe('live conductor escalation wiring (R7b2b)', () => {
  it('wires configured escalationSeat and reviewerModel into AdvanceLaneRunUseCase', () => {
    const deps = liveAdvanceDeps({ seats: SEATS, chains: CHAINS, policy: policyOf(' fx-2 ') });
    expect(deps.escalationSeat).toBe('fx-2');
    expect(deps.reviewerModel).toBe('review-model-1');
  });

  it.each([[undefined], ['   '], ['']])(
    'omits escalationSeat and reviewerModel when policy.conductor.escalationSeat is absent (case %#)',
    (escalationSeat) => {
      const deps = liveAdvanceDeps({ seats: SEATS, chains: CHAINS, policy: policyOf(escalationSeat) });
      expect('escalationSeat' in deps).toBe(false);
      expect('reviewerModel' in deps).toBe(false);
    },
  );

  it('omits both when the installation has no policy at all', () => {
    const deps = liveAdvanceDeps({ seats: SEATS, chains: CHAINS });
    expect('escalationSeat' in deps).toBe(false);
    expect('reviewerModel' in deps).toBe(false);
  });

  it.each([['fx-unknown'], ['fx-blank']])(
    'omits escalationSeat when configured seat id is missing from installation.seats (%s)',
    (escalationSeat) => {
      const deps = liveAdvanceDeps({ seats: SEATS, chains: CHAINS, policy: policyOf(escalationSeat) });
      expect('escalationSeat' in deps).toBe(false);
    },
  );

  it.each([
    ['no chains', undefined],
    ['an empty reviewer chain', { reviewer: [] }],
    ['a reviewer seat missing from seats', { reviewer: [{ seatId: 'rev-missing' }] }],
    ['a reviewer seat with a blank model', { reviewer: [{ seatId: 'fx-blank' }] }],
  ])('omits reviewerModel when no reviewer seat resolves from chains or seats (%s)', (_label, chains) => {
    const deps = liveAdvanceDeps({
      seats: SEATS,
      ...(chains === undefined ? {} : { chains }),
      policy: policyOf('fx-2'),
    });
    expect(deps.escalationSeat).toBe('fx-2');
    expect('reviewerModel' in deps).toBe(false);
  });
});

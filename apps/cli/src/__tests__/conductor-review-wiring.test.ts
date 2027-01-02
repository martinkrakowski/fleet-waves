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
    worktreeRoot: '/tmp/fleet-review-wiring-worktrees',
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

interface ReviewDeps {
  readonly codeReviewBesideBriefCheck?: unknown;
  readonly convergingReviews?: unknown;
  readonly testsOnlyFixRound?: unknown;
  readonly detachedReviews?: unknown;
  readonly reviewJobs?: unknown;
}

/**
 * The runtime is built over a valid base installation (composition validates it and refuses
 * the unresolvable shapes under test); the wiring then reads the installation under test.
 */
function liveAdvanceDeps(shape: Record<string, unknown>, stateDir?: string): ReviewDeps {
  const base = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } };
  const runtime = createFleetCliRuntime({
    installation: base as unknown as FleetInstallation,
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  const installation = { ...base, ...shape } as unknown as FleetInstallation;
  buildLiveConductorDriver({ ...runtime, installation }, { maxActiveRuns: 1, ...(stateDir === undefined ? {} : { stateDir }) });
  expect(advanceDeps).toHaveLength(1);
  return advanceDeps[0] as ReviewDeps;
}

describe('policy.conductor.codeReviewBesideBriefCheck wiring', () => {
  it.each([
    ['no policy', {}, false],
    ['the key absent', { policy: { conductor: { enabled: true } } }, false],
    ['the key off', { policy: { conductor: { enabled: true, codeReviewBesideBriefCheck: false } } }, false],
    ['the key on', { policy: { conductor: { enabled: true, codeReviewBesideBriefCheck: true } } }, true],
  ])('%s reaches AdvanceLaneRunUseCase', (_label, shape, expected) => {
    expect(liveAdvanceDeps(shape).codeReviewBesideBriefCheck).toBe(expected);
  });
});

describe('policy.conductor.convergingReviews wiring', () => {
  it.each([
    ['no policy', {}, false],
    ['the key absent', { policy: { conductor: { enabled: true } } }, false],
    ['the key off', { policy: { conductor: { enabled: true, convergingReviews: false } } }, false],
    ['the key on', { policy: { conductor: { enabled: true, convergingReviews: true } } }, true],
  ])('policy.conductor.convergingReviews reaches AdvanceLaneRunUseCase: %s', (_label, shape, expected) => {
    expect(liveAdvanceDeps(shape).convergingReviews).toBe(expected);
  });
});

describe('policy.conductor.testsOnlyFixRound wiring', () => {
  it.each([
    ['no policy', {}, false],
    ['the key absent', { policy: { conductor: { enabled: true } } }, false],
    ['the key off', { policy: { conductor: { enabled: true, testsOnlyFixRound: false } } }, false],
    ['the key on', { policy: { conductor: { enabled: true, testsOnlyFixRound: true } } }, true],
  ])('policy.conductor.testsOnlyFixRound reaches AdvanceLaneRunUseCase: %s', (_label, shape, expected) => {
    expect(liveAdvanceDeps(shape).testsOnlyFixRound).toBe(expected);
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

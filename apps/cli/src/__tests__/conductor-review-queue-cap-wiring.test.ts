// The live conductor wiring passes the active reviewer seat count to admission only while the setting is on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';

const admissionDeps = vi.hoisted(() => [] as { reviewSeatCount?: unknown }[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.LaneRunAdmissionAdapter as new (deps: unknown) => object;
  return {
    ...original,
    LaneRunAdmissionAdapter: class extends Original {
      constructor(deps: { reviewSeatCount?: unknown }) {
        super(deps);
        admissionDeps.push(deps);
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const NOW = '2026-12-26T10:00:00.000Z';

const IMPLEMENTER_MODEL = 'example-provider/glm-5.3';
const REVIEWER_MODEL = 'other-provider/grok-4.7';

function installation(chains: object, seat: object = {}, policy?: unknown): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-review-cap-worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    forge: { mode: 'none' },
    tools: ['opencode'],
    seats: [
      {
        id: 'imp',
        tool: 'opencode',
        model: IMPLEMENTER_MODEL,
        roles: ['implementer'],
        costClass: 'paid',
        dailyRequestBudget: 10,
      },
      {
        id: 'r1',
        tool: 'opencode',
        model: REVIEWER_MODEL,
        roles: ['reviewer'],
        costClass: 'paid',
        dailyRequestBudget: 10,
        ...seat,
      },
      {
        id: 'r2',
        tool: 'opencode',
        model: REVIEWER_MODEL,
        roles: ['reviewer'],
        costClass: 'paid',
        dailyRequestBudget: 10,
      },
    ],
    chains: { implementer: [{ seatId: 'imp' }], ...chains },
    ...(policy === undefined ? {} : { policy }),
  } as unknown as FleetInstallation;
}

function admissionReviewSeatCountRaw(
  policy?: unknown,
  chains: object = { reviewer: [{ seatId: 'r1' }, { seatId: 'r2' }] },
  seat: object = {},
): unknown {
  const runtime = createFleetCliRuntime({
    installation: installation(chains, seat, policy),
    loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
  });
  buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
  expect(admissionDeps.length).toBeGreaterThan(0);
  return (admissionDeps[admissionDeps.length - 1] as { reviewSeatCount?: unknown }).reviewSeatCount;
}

function admissionReviewSeatCountOf(
  policy?: unknown,
  chains: object = { reviewer: [{ seatId: 'r1' }, { seatId: 'r2' }] },
  seat: object = {},
): unknown {
  const value = admissionReviewSeatCountRaw(policy, chains, seat);
  return typeof value === 'function' ? (value as () => number)() : value;
}

beforeEach(() => {
  admissionDeps.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('live conductor policy.conductor.reviewQueueCap wiring', () => {
  it('passes no seat count while the setting is off', () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    expect(admissionReviewSeatCountOf({ conductor: { enabled: true } })).toBeUndefined();
    expect(admissionReviewSeatCountOf(undefined)).toBeUndefined();
  });

  it('passes the count of active reviewer seats when the setting is true', () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    expect(
      admissionReviewSeatCountOf({ conductor: { enabled: true, reviewQueueCap: true } }),
    ).toBe(2);
    // One reviewer step turned off — a pause still ahead of now — counts only the other seat.
    expect(
      admissionReviewSeatCountOf(
        { conductor: { enabled: true, reviewQueueCap: true } },
        { reviewer: [{ seatId: 'r1' }, { seatId: 'r2', state: 'inactive', until: '2026-12-27T00:00:00.000Z' }] },
      ),
    ).toBe(1);
    // A paused seat counts not at all.
    expect(
      admissionReviewSeatCountOf(
        { conductor: { enabled: true, reviewQueueCap: true } },
        { reviewer: [{ seatId: 'r1' }, { seatId: 'r1' }] },
        { state: 'inactive', until: '2026-12-27T00:00:00.000Z' },
      ),
    ).toBe(0);
  });

  it('counts a seat that stands twice in the chain once', () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    // Distinct steps of one seat still count once.
    expect(
      admissionReviewSeatCountOf(
        { conductor: { enabled: true, reviewQueueCap: true } },
        { reviewer: [{ seatId: 'r1' }, { seatId: 'r1' }] },
      ),
    ).toBe(1);
  });

  it('counts a reviewer seat again after its pause ended', () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    const reviewSeatCount = admissionReviewSeatCountRaw(
      { conductor: { enabled: true, reviewQueueCap: true } },
      {
        reviewer: [
          { seatId: 'r1', state: 'inactive', until: '2026-12-27T00:00:00.000Z' },
          { seatId: 'r2', state: 'inactive', until: '2026-12-27T00:00:00.000Z' },
        ],
      },
    );
    expect(typeof reviewSeatCount).toBe('function');
    const count = reviewSeatCount as () => number;
    expect(count()).toBe(0);
    vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));
    expect(count()).toBe(2);
  });

  it('leaves the cap off with no active reviewer seat', () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    expect(
      admissionReviewSeatCountOf(
        { conductor: { enabled: true, reviewQueueCap: true } },
        { reviewer: undefined },
      ),
    ).toBe(0);
    expect(
      admissionReviewSeatCountOf(
        { conductor: { enabled: true, reviewQueueCap: true } },
        { reviewer: [{ seatId: 'r1', state: 'inactive', until: '2026-12-27T00:00:00.000Z' }] },
        { state: 'inactive', until: '2026-12-27T00:00:00.000Z' },
      ),
    ).toBe(0);
  });
});

import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type {
  PlanWorkUnitsRequest,
  PlanWorkUnitsResult,
} from '../../ports/in/PlanWorkUnitsPort.in-port.js';
import type {
  OptimizerPlan,
  OptimizerPlanWriteResult,
} from '../../ports/out/OptimizerPlanPort.out-port.js';
import type {
  WorkUnitFacts,
  WorkUnitFactsResult,
} from '../../ports/out/WorkUnitFactsPort.out-port.js';
import { PlanWorkUnitsUseCase } from '../PlanWorkUnitsUseCase.use-case.js';

const NOW = '2026-12-18T10:00:00.000Z';
const HOT_FILE = 'packages/shared/hot.ts';

const FACTS: WorkUnitFacts = {
  units: [
    {
      id: 'unit-a',
      repository: 'repo-example',
      ownedPaths: ['packages/a', HOT_FILE],
      dependsOn: [],
      tier: 2,
      venue: 'fleet-waves',
      seatHints: [],
      status: 'queued',
      briefFile: 'briefs/unit-a.md',
    },
    {
      id: 'unit-b',
      repository: 'repo-example',
      ownedPaths: [HOT_FILE],
      dependsOn: [],
      tier: 2,
      venue: 'fleet-waves',
      seatHints: [],
      status: 'briefed',
      briefFile: 'briefs/unit-b.md',
    },
    {
      id: 'unit-c',
      repository: 'repo-example',
      ownedPaths: ['packages/c'],
      dependsOn: [],
      tier: 2,
      venue: 'fleet-waves',
      seatHints: [],
      status: 'queued',
      briefFile: 'briefs/unit-c.md',
    },
  ],
  freeSlots: 2,
  scores: [
    { unitId: 'unit-a', score: 10 },
    { unitId: 'unit-b', score: 5 },
    { unitId: 'unit-c', score: 1 },
  ],
  mergedEvidence: [{ unitId: 'unit-c', source: 'pr-title' }],
  splits: [],
  briefs: [
    {
      unitId: 'unit-a',
      venue: 'fleet-waves',
      tier: 2,
      acceptanceTitles: [],
      ownedPaths: ['packages/a', HOT_FILE],
      dependsOn: [],
    },
    {
      unitId: 'unit-b',
      venue: 'fleet-waves',
      tier: 2,
      acceptanceTitles: ['works'],
      ownedPaths: [HOT_FILE],
      dependsOn: [],
    },
    {
      unitId: 'unit-c',
      venue: 'fleet-waves',
      tier: 2,
      acceptanceTitles: ['works'],
      ownedPaths: ['packages/c'],
      dependsOn: [],
    },
  ],
  knownUnitIds: ['unit-a', 'unit-b', 'unit-c'],
  mergedUnitIds: [],
  generatedCompanions: [],
  limits: { maxOwnedFiles: 15 },
  previousCapacity: {
    hosts: [{ name: 'host-a', eligible: true, maxLanes: 2 }],
  },
  currentCapacity: {
    hosts: [
      { name: 'host-a', eligible: true, maxLanes: 2 },
      { name: 'host-b', eligible: true, maxLanes: 1 },
    ],
  },
  history: [
    {
      unitId: 'unit-b',
      parkCount: 3,
      noOpFixes: [{ seat: 'model-b', count: 2 }],
    },
  ],
};

const REQUEST: PlanWorkUnitsRequest = {
  nowIso: NOW,
  criticalPath: ['unit-a'],
  hotFiles: [{ path: HOT_FILE, kind: 'file' }],
};

const EXPECTED_PLAN: OptimizerPlan = {
  generatedAt: NOW,
  assumedCapacity: { freeSlots: 2, hosts: 2 },
  waves: [
    { index: 1, unitIds: ['unit-a'], prerequisites: [] },
    { index: 2, unitIds: ['unit-b'], prerequisites: ['unit-a'] },
  ],
  held: [],
  blocked: [],
  conflicts: [
    {
      unitA: 'unit-a',
      unitB: 'unit-b',
      sharedPaths: [HOT_FILE],
      reason: 'owned-path-overlap',
    },
  ],
  unlockAmendments: [
    {
      unitId: 'unit-b',
      field: 'ownedPaths',
      oldValue: [HOT_FILE],
      newValue: [],
      reason: 'assign-hot-file-to-one-unit',
      note: 'lowest-id-keeps-file',
    },
  ],
  unlockBatches: [],
  stale: [{ unitId: 'unit-c', code: 'already-merged', severity: 'close' }],
  briefLint: [
    { unitId: 'unit-a', code: 'missing-acceptance-titles', severity: 'error' },
  ],
  capacityNotices: [{ host: 'host-b', code: 'host-added', from: null, to: 1 }],
  seatSuggestions: [
    { unitId: 'unit-b', action: 'split', reason: 'park-loop' },
    {
      unitId: 'unit-b',
      action: 'route-stronger-seat',
      reason: 'repeated-no-op-fixes',
      seat: 'model-b',
    },
  ],
};

interface HarnessOptions {
  readonly facts?: WorkUnitFacts;
  readonly factsFailure?: 'refused' | 'rejects' | 'throws';
  readonly writeFailure?: 'refused' | 'rejects' | 'throws';
}

function makeHarness(options: HarnessOptions = {}) {
  const readFacts = vi.fn(async (): Promise<WorkUnitFactsResult> => {
    if (options.factsFailure === 'refused') {
      return { ok: false, reason: 'facts-unreadable' };
    }
    if (options.factsFailure === 'rejects') {
      return Promise.reject(new Error('facts read rejected'));
    }
    if (options.factsFailure === 'throws') {
      throw new Error('facts read threw');
    }
    return { ok: true, facts: options.facts ?? FACTS };
  });
  const writePlan = vi.fn(
    async (_plan: OptimizerPlan, _nowIso: string): Promise<OptimizerPlanWriteResult> => {
      if (options.writeFailure === 'refused') {
        return { ok: false, reason: 'plan-store-locked' };
      }
      if (options.writeFailure === 'rejects') {
        return Promise.reject(new Error('plan write rejected'));
      }
      if (options.writeFailure === 'throws') {
        throw new Error('plan write threw');
      }
      return { ok: true };
    },
  );
  const writeFacts = vi.fn();
  const writeBrief = vi.fn();
  const factsPort = { readFacts, writeFacts };
  const plansPort = { writePlan, writeBrief };
  const useCase = new PlanWorkUnitsUseCase({
    facts: factsPort,
    plans: plansPort,
    isProxy: types.isProxy,
  });

  return { useCase, readFacts, writePlan, writeFacts, writeBrief };
}

function expectRefusal(result: PlanWorkUnitsResult, reason: string): void {
  expect(result).toEqual({ ok: false, reason });
}

describe('PlanWorkUnitsUseCase', () => {
  it('writes one plan composed from every domain result for a small fixture', async () => {
    const harness = makeHarness();

    const result = await harness.useCase.planWorkUnits(REQUEST);

    expect(result).toEqual({ ok: true, plan: EXPECTED_PLAN });
    expect(harness.readFacts).toHaveBeenCalledTimes(1);
    expect(harness.writePlan).toHaveBeenCalledTimes(1);
    expect(harness.writePlan).toHaveBeenCalledWith(EXPECTED_PLAN, NOW);
    expect(harness.writeFacts).not.toHaveBeenCalled();
    expect(harness.writeBrief).not.toHaveBeenCalled();
  });

  it('writes the park-loop split suggestion into the plan', async () => {
    const harness = makeHarness();

    const result = await harness.useCase.planWorkUnits(REQUEST);

    expect(result).toMatchObject({ ok: true });
    const written = harness.writePlan.mock.calls[0]?.[0];
    expect(written?.seatSuggestions).toContainEqual({
      unitId: 'unit-b',
      action: 'split',
      reason: 'park-loop',
    });
    expect(written?.seatSuggestions).toHaveLength(2);
  });

  it('records the assumed capacity and the generation time from the request', async () => {
    const harness = makeHarness();

    const result = await harness.useCase.planWorkUnits(REQUEST);

    expect(result).toMatchObject({
      ok: true,
      plan: {
        generatedAt: NOW,
        assumedCapacity: { freeSlots: 2, hosts: 2 },
      },
    });
  });

  it('refuses with facts-unavailable when the facts read fails', async () => {
    for (const failure of ['refused', 'rejects', 'throws'] as const) {
      const harness = makeHarness({ factsFailure: failure });

      const result = await harness.useCase.planWorkUnits(REQUEST);

      expectRefusal(result, 'facts-unavailable');
      expect(harness.readFacts).toHaveBeenCalledTimes(1);
      expect(harness.writePlan).not.toHaveBeenCalled();
    }
  });

  it('refuses with invalid-facts when a domain function refuses the facts', async () => {
    const cases: readonly {
      readonly name: string;
      readonly facts: WorkUnitFacts;
      readonly request?: PlanWorkUnitsRequest;
    }[] = [
      {
        name: 'conflict graph',
        facts: {
          ...FACTS,
          units: [{ ...FACTS.units[0]!, status: 'not-a-status' }, ...FACTS.units.slice(1)],
        },
      },
      {
        name: 'wave planner',
        facts: { ...FACTS, freeSlots: -1 },
      },
      {
        name: 'unlock suggestions',
        facts: FACTS,
        request: {
          ...REQUEST,
          hotFiles: [{ path: HOT_FILE, kind: 'directory' }],
        } as unknown as PlanWorkUnitsRequest,
      },
      {
        name: 'stale detection',
        facts: {
          ...FACTS,
          mergedEvidence: [{ unitId: 'unit-c', source: 'not-a-source' }],
        },
      },
      {
        name: 'brief lint',
        facts: { ...FACTS, limits: { maxOwnedFiles: 0 } },
      },
      {
        name: 'capacity change',
        facts: {
          ...FACTS,
          previousCapacity: {
            hosts: [
              { name: 'host-a', eligible: true, maxLanes: 2 },
              { name: 'host-a', eligible: true, maxLanes: 2 },
            ],
          },
        },
      },
      {
        name: 'seat suggestions',
        facts: {
          ...FACTS,
          history: [{ unitId: 'unit-b', parkCount: -1, noOpFixes: [] }],
        },
      },
    ];

    for (const testCase of cases) {
      const harness = makeHarness({ facts: testCase.facts });

      const result = await harness.useCase.planWorkUnits(testCase.request ?? REQUEST);

      expectRefusal(result, 'invalid-facts');
      expect(harness.writePlan).not.toHaveBeenCalled();
    }
  });

  it('refuses with plan-not-written when the plan cannot be written', async () => {
    for (const failure of ['refused', 'rejects', 'throws'] as const) {
      const harness = makeHarness({ writeFailure: failure });

      const result = await harness.useCase.planWorkUnits(REQUEST);

      expectRefusal(result, 'plan-not-written');
      expect(harness.readFacts).toHaveBeenCalledTimes(1);
      expect(harness.writePlan).toHaveBeenCalledTimes(1);
    }
  });

  it('never calls writePlan on a refusal and never calls any other write', async () => {
    const factsFailure = makeHarness({ factsFailure: 'refused' });
    const invalidFacts = makeHarness({
      facts: { ...FACTS, freeSlots: -1 },
    });

    expectRefusal(await factsFailure.useCase.planWorkUnits(REQUEST), 'facts-unavailable');
    expectRefusal(await invalidFacts.useCase.planWorkUnits(REQUEST), 'invalid-facts');

    expect(factsFailure.writePlan).not.toHaveBeenCalled();
    expect(invalidFacts.writePlan).not.toHaveBeenCalled();
    expect(factsFailure.writeFacts).not.toHaveBeenCalled();
    expect(factsFailure.writeBrief).not.toHaveBeenCalled();
    expect(invalidFacts.writeFacts).not.toHaveBeenCalled();
    expect(invalidFacts.writeBrief).not.toHaveBeenCalled();
    expect(factsFailure.readFacts).toHaveBeenCalledTimes(1);
    expect(invalidFacts.readFacts).toHaveBeenCalledTimes(1);
  });
  it('refuses a missing or malformed request before reading or storing anything', async () => {
    const harness = makeHarness();
    const bad: unknown[] = [
      null,
      undefined,
      'now',
      { ...REQUEST, nowIso: 'not-a-time' },
      { ...REQUEST, nowIso: '2026-12-18T10:00:00' },
      { ...REQUEST, nowIso: '2026-02-31T10:00:00.000Z' },
      { ...REQUEST, nowIso: 42 },
      { criticalPath: REQUEST.criticalPath, hotFiles: REQUEST.hotFiles },
      new Proxy({ ...REQUEST }, {}),
      Object.defineProperty({ ...REQUEST }, 'nowIso', { get: () => NOW, enumerable: true }),
    ];
    for (const request of bad) {
      expectRefusal(await harness.useCase.planWorkUnits(request as PlanWorkUnitsRequest), 'invalid-request');
    }
    expect(harness.readFacts).not.toHaveBeenCalled();
    expect(harness.writePlan).not.toHaveBeenCalled();
  });

  it('keeps a unit with merge evidence out of the waves and lets its dependents start', async () => {
    const facts: WorkUnitFacts = {
      ...FACTS,
      units: [
        ...FACTS.units,
        {
          id: 'unit-d',
          repository: 'repo-example',
          ownedPaths: ['packages/d'],
          dependsOn: ['unit-c'],
          tier: 2,
          venue: 'fleet-waves',
          seatHints: [],
          status: 'queued',
          briefFile: 'briefs/unit-d.md',
        },
      ],
      scores: [...FACTS.scores, { unitId: 'unit-d', score: 1 }],
      briefs: [
        ...FACTS.briefs,
        { unitId: 'unit-d', venue: 'fleet-waves', tier: 2, acceptanceTitles: ['works'], ownedPaths: ['packages/d'], dependsOn: ['unit-c'] },
      ],
      knownUnitIds: [...FACTS.knownUnitIds, 'unit-d'],
    };
    const harness = makeHarness({ facts });
    const result = await harness.useCase.planWorkUnits(REQUEST);
    expect(result.ok).toBe(true);
    const plan = (result as { plan: OptimizerPlan }).plan;
    const placed = [...plan.waves.flatMap((wave) => wave.unitIds), ...plan.held.map((h) => String(Object.values(h)[0])), ...plan.blocked.map((b) => String(Object.values(b)[0]))];
    expect(placed).not.toContain('unit-c');
    expect(plan.waves[0]?.unitIds).toContain('unit-d');
    expect(plan.stale).toEqual([{ unitId: 'unit-c', code: 'already-merged', severity: 'close' }]);
  });

  it('exposes only planWorkUnits as its entry point', () => {
    const harness = makeHarness();
    expect(typeof harness.useCase.planWorkUnits).toBe('function');
    expect((harness.useCase as unknown as Record<string, unknown>).execute).toBeUndefined();
  });
});

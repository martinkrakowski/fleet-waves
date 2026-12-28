// The single-lane waits-for read model: gather, derive, resolve one reference,
// and the typed refusals.
import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { ReadBoardLaneUseCase, ReadWorkBoardUseCase, BOARD_SOURCES } from '@fleet/work-execution';
import { ProjectProfileReadAdapter } from '../../../infrastructure/adapters/ProjectProfileReadAdapter.adapter.js';
import type { ReadBoardLaneResult, SourceReading } from '@fleet/work-execution';
import type { LanePlanRecord } from '../../../domain/lane-plan-records.js';
import type { AttemptRecord, CapacityReservationRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { MergeRecordRecord } from '../../../domain/entities/MergeRecord.js';
import type { ListProjectProfilesPort } from '@fleet/operator-coordination';

const NOW = '2026-10-27T10:00:00.000Z';
const PROJECT_ID = 'example-project';
const PLAN_ID = '2026-10-27_example';
const FULL_A1 = `${PROJECT_ID}/${PLAN_ID}/A1`;
const FULL_B1 = `${PROJECT_ID}/${PLAN_ID}/B1`;
const FULL_C1 = `${PROJECT_ID}/${PLAN_ID}/C1`;
const FULL_A3 = `${PROJECT_ID}/${PLAN_ID}/A3`;

function planLane(laneId: string, overrides: Partial<LanePlanRecord['lanes'][number]> = {}): LanePlanRecord['lanes'][number] {
  return {
    laneId,
    aliases: [],
    scope: `scope-${laneId}`,
    packages: [],
    sharedFiles: [],
    tier: 2,
    after: [],
    decisions: [],
    status: 'planned' as const,
    brief: null,
    mergedPr: null,
    rollupOf: false,
    ...overrides,
  };
}

const PLAN_RECORD: LanePlanRecord = {
  version: 1,
  projectId: PROJECT_ID,
  planId: PLAN_ID,
  revision: 1,
  digest: 'a'.repeat(64),
  doc: 'doc.md',
  lanes: [
    planLane('A1', { aliases: ['RENAMED-A1'] }),
    planLane('A2', { after: [{ projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' }] }),
    planLane('A3', { after: [{ projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A2' }] }),
    planLane('B1', { aliases: ['SHARED'] }),
    planLane('C1', { aliases: ['SHARED'] }),
  ],
  decisions: [],
  exclusiveOrder: [],
  importedAtIso: NOW,
};

const WORK_ORDER_RECORD: WorkOrderRecord = {
  id: 'wo-1',
  projectId: PROJECT_ID,
  taskId: 'task-1',
  laneId: 'A1',
  repository: 'example-repo',
  baseCommit: 'b'.repeat(40),
  ownedPaths: [],
  policyRevision: 'pol-1',
  prerequisiteWorkOrderIds: [],
  state: 'implementing' as const,
  revision: 2,
  createdAtIso: NOW,
  updatedAtIso: NOW,
  planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
};

const WORK_ORDER_NO_PLAN_RECORD: WorkOrderRecord = {
  ...WORK_ORDER_RECORD,
  id: 'wo-9',
  laneId: 'A1',
  planRef: undefined,
};

const ATTEMPT_RECORD: AttemptRecord = {
  id: 'att-1',
  workOrderId: 'wo-1',
  kind: 'initial' as const,
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/wt/att-1',
  baseCommit: 'b'.repeat(40),
  state: 'collected' as const,
  outcome: null,
  briefDigest: 'c'.repeat(64),
  briefPackagePath: null,
  sessionId: null,
  completionReceipt: null,
  artifacts: {
    headCommit: 'd'.repeat(40),
    commitsSinceBase: [],
    collectedArtifactPaths: [],
    notes: 'present' as const,
  },
  seatSelection: {
    role: 'first-pass' as const,
    seatIndex: 0,
    seatId: 'seat-1',
    model: 'model-a',
    tool: 'opencode',
    variant: null,
    agent: null,
  },
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const RESERVATION_RECORD: CapacityReservationRecord = {
  schemaVersion: 1,
  id: 'res-1',
  attemptId: 'att-1',
  hostId: 'host-1',
  slotIndex: 0,
  held: true,
  seatTool: 'opencode' as const,
  reservedAtIso: NOW,
  releasedAtIso: null,
};

const MERGE_RECORD: MergeRecordRecord = {
  schemaVersion: 1,
  repository: 'example-repo',
  number: 7,
  headSha: 'f'.repeat(40),
  mergedAtIso: NOW,
  firstSeenAtIso: NOW,
  source: 'fleet-forge-action' as const,
  merger: 'fleet' as const,
};

const PROFILE_VIEW = {
  projectId: PROJECT_ID,
  status: 'active' as const,
  repository: 'example-repo',
  clones: {},
  gateProcedures: [],
  revision: 1,
  maxConcurrentLanes: 4,
};

/** One dependency set over the fixture above; optional stores stay unconfigured. */
function deps(overrides: Record<string, unknown> = {}) {
  return {
    plans: {
      listLanePlans: async () => [PLAN_RECORD],
      listPullRequestLinks: async () => [],
      listPullRequestLinkConflicts: async () => [],
    },
    workOrders: { listWorkOrdersByProject: async () => [WORK_ORDER_RECORD, WORK_ORDER_NO_PLAN_RECORD] },
    attempts: { listAllAttempts: async () => [ATTEMPT_RECORD] },
    executionJournal: { listActiveReservations: async () => [RESERVATION_RECORD] },
    merges: { listMergeRecords: async () => [MERGE_RECORD] },
    profiles: new ProjectProfileReadAdapter({
      list: (async () => ({ outcome: 'listed' as const, profiles: [PROFILE_VIEW] })) as unknown as ListProjectProfilesPort['listProjectProfiles'],
    }),
    isProxy: types.isProxy,
    ...overrides,
  };
}

function readingOf(sources: readonly SourceReading[], source: string): SourceReading {
  const reading = sources.find((entry) => entry.source === source);
  if (reading === undefined) throw new Error(`no reading for ${source}`);
  return reading;
}

function expectRefused(result: ReadBoardLaneResult, code: string): void {
  expect(result.outcome).toBe('refused');
  if (result.outcome !== 'refused') return;
  expect(result.code).toBe(code);
}

function expectRead(result: ReadBoardLaneResult): Extract<ReadBoardLaneResult, { outcome: 'read' }> {
  expect(result.outcome).toBe('read');
  if (result.outcome !== 'read') throw new Error('expected a read outcome');
  return result;
}

describe('ReadBoardLaneUseCase', () => {
  it('reads a full plan reference and returns the schema version with every view field', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW }));
    expect(result.boardLane.schemaVersion).toBe(2);
    expect(result.boardLane.card.key).toBe(FULL_A1);
    expect(result.boardLane.card.placement).toBe('in-flight');
    expect(result.boardLane.readAtIso).toBe(NOW);
    for (const field of ['card', 'lane', 'waits', 'noWaits', 'unblocks', 'readAtIso', 'sources'] as const) {
      expect(Object.hasOwn(result.boardLane, field)).toBe(true);
    }
    expect(result.boardLane.lane.ref).toMatchObject({ kind: 'plan', laneId: 'A1' });
  });

  it('reads a work-order reference through its card key', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = expectRead(await useCase.readBoardLane({ ref: 'wo:wo-9', nowIso: NOW }));
    expect(result.boardLane.card.key).toBe('wo:wo-9');
    expect(result.boardLane.card.ref).toMatchObject({ kind: 'work-order', workOrderId: 'wo-9' });
  });

  it('resolves a former lane id through the plans aliases', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = expectRead(await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/RENAMED-A1`, nowIso: NOW }));
    expect(result.boardLane.card.key).toBe(FULL_A1);
  });

  it('a capped chain keeps the node cap flag set', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const capped = expectRead(await useCase.readBoardLane({ ref: FULL_A3, nowIso: NOW, nodeCap: 1 }));
    expect(capped.boardLane.waits?.truncated.nodeCap).toBe(true);
    // The flag is real: the same chain without the cap is not marked truncated.
    const uncapped = expectRead(await useCase.readBoardLane({ ref: FULL_A3, nowIso: NOW }));
    expect(uncapped.boardLane.waits?.truncated.nodeCap).toBe(false);
  });

  it('reads the installation slot budget from the request as the board read does', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const configured = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`, nowIso: NOW, slotBudget: 4 });
    expect(configured.outcome).toBe('not-found');
    if (configured.outcome !== 'not-found') return;
    expect(readingOf(configured.sources, 'installation')).toMatchObject({ status: 'read', readAtIso: NOW });
    const unconfigured = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`, nowIso: NOW });
    expect(unconfigured.outcome).toBe('not-found');
    if (unconfigured.outcome !== 'not-found') return;
    expect(readingOf(unconfigured.sources, 'installation')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
    const explicitNull = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`, nowIso: NOW, slotBudget: null });
    expect(explicitNull.outcome).toBe('not-found');
    if (explicitNull.outcome !== 'not-found') return;
    expect(readingOf(explicitNull.sources, 'installation')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
  });

  it('agrees with the full board on the installation capacity reading', async () => {
    const lane = await new ReadBoardLaneUseCase(deps()).readBoardLane({
      ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`,
      nowIso: NOW,
      slotBudget: 4,
    });
    const board = await new ReadWorkBoardUseCase(deps()).readWorkBoard({ nowIso: NOW, slotBudget: 4 });
    expect(lane.outcome).toBe('not-found');
    expect(board.outcome).toBe('read');
    if (lane.outcome !== 'not-found' || board.outcome !== 'read') return;
    expect(readingOf(lane.sources, 'installation')).toEqual(readingOf(board.board.sources, 'installation'));
  });

  it('reads a lane of an unimported plan that a work order names', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({
        plans: { ...deps().plans, listLanePlans: async () => [] },
        workOrders: { listWorkOrdersByProject: async () => [WORK_ORDER_RECORD] },
      }),
    );
    const result = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW }));
    expect(result.boardLane.card.key).toBe(FULL_A1);
    expect(result.boardLane.card.ref).toMatchObject({ kind: 'plan', laneId: 'A1' });
  });

  it('reads a lane of an unreadable plans store that a work order names', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({
        plans: { ...deps().plans, listLanePlans: async () => { throw new Error('plan store corrupt'); } },
        workOrders: { listWorkOrdersByProject: async () => [WORK_ORDER_RECORD] },
      }),
    );
    const result = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW }));
    expect(result.boardLane.card.key).toBe(FULL_A1);
    expect(readingOf(result.boardLane.sources, 'plans')).toMatchObject({ status: 'not-read' });
  });

  it('answers not-found for a lane that is not on the board', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`, nowIso: NOW });
    expect(result.outcome).toBe('not-found');
    if (result.outcome !== 'not-found') return;
    expect(result.code).toBe('lane-not-on-board');
    expect(result.readAtIso).toBe(NOW);
    const named = new Set(result.sources.map((entry) => entry.source));
    for (const source of BOARD_SOURCES) {
      expect(named.has(source), `source ${source}`).toBe(true);
    }
  });

  it('shows the unread plans store beside a not-found answer', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({ plans: { ...deps().plans, listLanePlans: async () => { throw new Error('plan store corrupt'); } } }),
    );
    const result = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/ZZ`, nowIso: NOW });
    expect(result.outcome).toBe('not-found');
    if (result.outcome !== 'not-found') return;
    expect(readingOf(result.sources, 'plans')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
  });

  it('refuses an alias that two lanes hold', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/SHARED`, nowIso: NOW });
    expectRefused(result, 'ambiguous-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([FULL_B1, FULL_C1].sort());
  });

  it('keeps a corrupt stored project id out of a short-label candidate list', async () => {
    const corruptPlan: LanePlanRecord = { ...PLAN_RECORD, projectId: '/var/lib/fleet' };
    const useCase = new ReadBoardLaneUseCase(
      deps({ plans: { ...deps().plans, listLanePlans: async () => [corruptPlan] } }),
    );
    const result = await useCase.readBoardLane({ ref: 'A1', nowIso: NOW });
    expectRefused(result, 'short-label-ref');
    if (result.outcome !== 'refused') return;
    // The card whose stored project id is a host path is not echoed; the
    // cards with sound ids still are.
    expect(result.candidates).toEqual([FULL_A1, 'wo:wo-9'].sort());
    expect(JSON.stringify(result)).not.toContain('/var/lib/fleet');
  });

  it('keeps a corrupt stored lane id out of an ambiguous candidate list', async () => {
    const corruptPlan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [planLane('/var/lib/fleet', { aliases: ['SHARED'] }), planLane('C1', { aliases: ['SHARED'] })],
    };
    const useCase = new ReadBoardLaneUseCase(
      deps({ plans: { ...deps().plans, listLanePlans: async () => [corruptPlan] } }),
    );
    const result = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/SHARED`, nowIso: NOW });
    expectRefused(result, 'ambiguous-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([FULL_C1]);
    expect(JSON.stringify(result)).not.toContain('/var/lib/fleet');
  });

  it('refuses a one-segment short label and lists the matching full refs', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = await useCase.readBoardLane({ ref: 'A1', nowIso: NOW });
    expectRefused(result, 'short-label-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([FULL_A1, 'wo:wo-9'].sort());
  });

  it('refuses a two-segment short label and lists the matching full refs', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = await useCase.readBoardLane({ ref: `${PLAN_ID}/B1`, nowIso: NOW });
    expectRefused(result, 'short-label-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([FULL_B1]);
  });

  it('refuses a short label that no card matches with an empty candidate list', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const result = await useCase.readBoardLane({ ref: 'no-such-label', nowIso: NOW });
    expectRefused(result, 'short-label-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([]);
  });

  it('keeps an unreadable store as not-read in sources', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({ attempts: { listAllAttempts: async () => { throw new Error('attempt store corrupt'); } } }),
    );
    const result = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW }));
    expect(readingOf(result.boardLane.sources, 'attempts')).toMatchObject({ status: 'not-read' });
    expect(readingOf(result.boardLane.sources, 'plans')).toMatchObject({ status: 'read' });
  });

  it('refuses invalid-board when a derivation refuses', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({ policy: { forgeStaleMinutes: 0, declarationTtlMinutes: 0, doneWindowDays: 0 } as never }),
    );
    const result = await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW });
    expectRefused(result, 'invalid-board');
  });

  it('refuses malformed references of every shape without echoing them', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const overlong = `${'p'.repeat(128)}/${'q'.repeat(128)}/${'l'.repeat(65)}`;
    const multibyte = `${'é'.repeat(64)}/${'é'.repeat(64)}/${'é'.repeat(33)}`;
    for (const bad of ['wo:', 'a/b/c/d', overlong, multibyte]) {
      const result = await useCase.readBoardLane({ ref: bad, nowIso: NOW });
      expectRefused(result, 'malformed-ref');
      expect(JSON.stringify(result)).not.toContain(bad);
    }
    const traversal = 'qz9x/../qz9y';
    const spaced = 'qz9x qz9y';
    for (const bad of [traversal, spaced]) {
      const result = await useCase.readBoardLane({ ref: bad, nowIso: NOW });
      expectRefused(result, 'malformed-ref');
      expect(JSON.stringify(result)).not.toContain(bad);
    }
    const overlongSegment = `${'p'.repeat(257)}/${'q'.repeat(4)}`;
    const invalidSegments = [
      '\u0000/p/l',
      'p/\u0000/l',
      'p/l/\u0000',
      'wo:\u0000',
      '\u007f/p/l',
      overlongSegment,
    ];
    for (const bad of invalidSegments) {
      const result = await useCase.readBoardLane({ ref: bad, nowIso: NOW });
      expectRefused(result, 'malformed-ref');
      expect(JSON.stringify(result)).not.toContain(bad);
    }
  });

  it('accepts a reference at the exact byte limit and above it refuses', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const asciiAtLimit = `${'p'.repeat(128)}/${'q'.repeat(128)}/${'l'.repeat(64)}`;
    const atLimit = await useCase.readBoardLane({ ref: asciiAtLimit, nowIso: NOW });
    expect(atLimit.outcome).toBe('not-found');
    const multibyteAtLimit = `${'é'.repeat(64)}/${'é'.repeat(64)}/${'é'.repeat(32)}`;
    const okMultibyte = await useCase.readBoardLane({ ref: multibyteAtLimit, nowIso: NOW });
    expect(okMultibyte.outcome).toBe('not-found');
    const multibyteOver = `${'é'.repeat(64)}/${'é'.repeat(64)}/${'é'.repeat(32)}x`;
    const over = await useCase.readBoardLane({ ref: multibyteOver, nowIso: NOW });
    expectRefused(over, 'malformed-ref');
  });

  it('refuses an invalid request without calling any dependency', async () => {
    let calls = 0;
    const counted = {
      ...deps(),
      plans: { ...deps().plans, listLanePlans: async () => { calls += 1; return [PLAN_RECORD]; } },
    };
    const useCase = new ReadBoardLaneUseCase(counted);
    const badRequests: unknown[] = [
      undefined,
      null,
      42,
      'ref',
      [FULL_A1, NOW],
      { nowIso: NOW },
      { ref: FULL_A1 },
      { ref: FULL_A1, nowIso: NOW, extra: 1 },
      { ref: 42, nowIso: NOW },
      { ref: FULL_A1, nowIso: '2026-10-27T10:00:00Z' },
      { ref: FULL_A1, nowIso: NOW, sinceIso: 'yesterday' },
      { ref: FULL_A1, nowIso: NOW, nodeCap: 0 },
      { ref: FULL_A1, nowIso: NOW, nodeCap: 1.5 },
      { ref: FULL_A1, nowIso: NOW, nodeCap: 201 },
      { ref: FULL_A1, nowIso: NOW, slotBudget: -1 },
      { ref: FULL_A1, nowIso: NOW, slotBudget: 1.5 },
      { ref: FULL_A1, nowIso: NOW, slotBudget: '4' },
      { ref: FULL_A1, nowIso: null },
    ];
    for (const bad of badRequests) {
      const result = await useCase.readBoardLane(bad as never);
      expectRefused(result, 'invalid-request');
    }
    expect(calls).toBe(0);
  });

  it('refuses a hostile request whose getter is never run', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    let getterRuns = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'ref', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('hostile getter');
      },
    });
    const result = await useCase.readBoardLane(hostile as never);
    expectRefused(result, 'invalid-request');
    expect(getterRuns).toBe(0);
  });

  it('refuses a Proxy request without running a trap', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    let getRuns = 0;
    const proxy = new Proxy(
      { ref: FULL_A1, nowIso: NOW },
      {
        get(target, key) {
          getRuns += 1;
          return Reflect.get(target, key);
        },
      },
    );
    const result = await useCase.readBoardLane(proxy as never);
    expectRefused(result, 'invalid-request');
    expect(getRuns).toBe(0);
  });

  it('refuses sparse, lying and wrongly typed requests', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const sparse: unknown[] = new Array(3);
    sparse[0] = 'ref';
    const requests: unknown[] = [
      sparse,
      { length: 1e9, 0: 'ref' },
      { ref: FULL_A1, nowIso: NOW, nodeCap: '1' },
      { ref: FULL_A1, nowIso: 7 },
      true,
    ];
    for (const bad of requests) {
      expectRefused(await useCase.readBoardLane(bad as never), 'invalid-request');
    }
  });

  it('refuses prototype-polluting and unknown keys', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const polluting: Record<string, unknown> = { ref: FULL_A1, nowIso: NOW };
    Object.defineProperty(polluting, '__proto__', { value: {}, enumerable: true, configurable: true });
    for (const bad of [polluting, { ref: FULL_A1, nowIso: NOW, constructor: 1 }, { ref: FULL_A1, nowIso: NOW, prototype: 1 }]) {
      expectRefused(await useCase.readBoardLane(bad as never), 'invalid-request');
    }
  });

  it('refuses oversized requests that exceed the snapshot cost bounds', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const manyKeys: Record<string, unknown> = { ref: FULL_A1, nowIso: NOW };
    for (let index = 0; index < 200; index += 1) {
      manyKeys[`k${index}`] = index;
    }
    const deep: Record<string, unknown> = { ref: FULL_A1, nowIso: NOW, nodeCap: 1 };
    let cursor = deep;
    for (let index = 0; index < 40; index += 1) {
      const next: Record<string, unknown> = {};
      cursor.nested = next;
      cursor = next;
    }
    for (const bad of [manyKeys, deep]) {
      expectRefused(await useCase.readBoardLane(bad as never), 'invalid-request');
    }
  });

  it('throws a named error without dependencies', async () => {
    const useCase = new ReadBoardLaneUseCase();
    await expect(useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW })).rejects.toMatchObject({
      name: 'NotImplementedError',
      message: 'Not implemented: ReadBoardLaneUseCase',
    });
  });
});

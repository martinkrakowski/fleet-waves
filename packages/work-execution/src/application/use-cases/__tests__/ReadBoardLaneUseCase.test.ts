// The single-lane waits-for read model: gather, derive, resolve one reference,
// and the typed refusals.
import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { ReadBoardLaneUseCase } from '../ReadBoardLaneUseCase.use-case.js';
import { ReadWorkBoardUseCase } from '../ReadWorkBoardUseCase.use-case.js';
import { BOARD_SOURCES } from '../../../domain/work-board-facts.js';
import { ProjectProfileReadAdapter } from '../../../infrastructure/adapters/ProjectProfileReadAdapter.adapter.js';
import { DEFAULT_PLAIN_DATA_LIMITS } from '@fleet/shared';
import type { ReadBoardLaneResult } from '../../ports/in/ReadBoardLanePort.in-port.js';
import type { SourceReading } from '../../../domain/work-board-facts.js';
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

/** Every port call one board read can make, by dependency and method. */
const COUNTED_PORT_CALLS = [
  'plans.listLanePlans',
  'plans.listPullRequestLinks',
  'plans.listPullRequestLinkConflicts',
  'workOrders.listWorkOrdersByProject',
  'attempts.listAllAttempts',
  'executionJournal.listActiveReservations',
  'merges.listMergeRecords',
  'profiles.listActiveProfiles',
  'runs.list',
  'runStates',
  'declarations.list',
  'briefReads.list',
  'ownerItems.readOwnerItems',
  'ownerItems.readQuestions',
  'receipts.readReceiptsForHead',
  'attention',
  'forgeObservations',
] as const;

/** Every required and optional port configured, with each call counted by name. */
function countedPorts() {
  const counts: Record<string, number> = {};
  const count = <T>(name: (typeof COUNTED_PORT_CALLS)[number], answer: T) => async (): Promise<T> => {
    counts[name] = (counts[name] ?? 0) + 1;
    return answer;
  };
  const ports = deps({
    plans: {
      listLanePlans: count('plans.listLanePlans', [PLAN_RECORD]),
      listPullRequestLinks: count('plans.listPullRequestLinks', []),
      listPullRequestLinkConflicts: count('plans.listPullRequestLinkConflicts', []),
    },
    workOrders: { listWorkOrdersByProject: count('workOrders.listWorkOrdersByProject', [WORK_ORDER_RECORD]) },
    attempts: { listAllAttempts: count('attempts.listAllAttempts', [ATTEMPT_RECORD]) },
    executionJournal: { listActiveReservations: count('executionJournal.listActiveReservations', [RESERVATION_RECORD]) },
    merges: { listMergeRecords: count('merges.listMergeRecords', [MERGE_RECORD]) },
    profiles: { listActiveProfiles: count('profiles.listActiveProfiles', []) },
    runs: { list: count('runs.list', [{ runId: 'run-1', workOrderId: 'wo-1' }]) },
    runStates: count('runStates', null),
    declarations: { list: count('declarations.list', []) },
    briefReads: { list: count('briefReads.list', []) },
    ownerItems: {
      readOwnerItems: count('ownerItems.readOwnerItems', { outcome: 'not-read', reason: 'unavailable' }),
      readQuestions: count('ownerItems.readQuestions', { outcome: 'not-read', reason: 'unavailable' }),
    },
    receipts: { readReceiptsForHead: count('receipts.readReceiptsForHead', null) },
    attention: count('attention', []),
    forgeObservations: count('forgeObservations', []),
  });
  return { ports, calls: () => ({ ...counts }) };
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

  it('lists candidates in code-unit order whatever order the stores hold', async () => {
    const plan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [planLane('a1', { aliases: ['SHARED'] }), planLane('Z1', { aliases: ['SHARED'] })],
    };
    const orders = ['b-order', 'Y-order'].map((id) => ({ ...WORK_ORDER_NO_PLAN_RECORD, id, laneId: 'same-label' }));
    const useCase = new ReadBoardLaneUseCase(
      deps({
        plans: { ...deps().plans, listLanePlans: async () => [plan] },
        workOrders: { listWorkOrdersByProject: async () => orders },
      }),
    );
    const ambiguous = await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/SHARED`, nowIso: NOW });
    expect(ambiguous).toMatchObject({ code: 'ambiguous-ref', candidates: [`${PROJECT_ID}/${PLAN_ID}/Z1`, `${PROJECT_ID}/${PLAN_ID}/a1`] });
    const short = await useCase.readBoardLane({ ref: 'same-label', nowIso: NOW });
    expect(short).toMatchObject({ code: 'short-label-ref', candidates: ['wo:Y-order', 'wo:b-order'] });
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

  it('refuses a malformed ref without echoing it', async () => {
    const { ports, calls } = countedPorts();
    const useCase = new ReadBoardLaneUseCase(ports);
    const malformed = [
      '', ' ', '\t\n', 'qz9x qz9y', '..', 'p/../l', 'qz9x/../qz9y', 'a/b/c/d', '/', '/p/l', 'p//l', 'p/l/', ' /p/l',
      '\u0000/p/l', 'p/\u0000/l', 'p/l/\u0000', '\u007f/p/l', 'p/l/\u0085', 'p/l/\u202e',
      `${'p'.repeat(257)}/qqqq`,
      `${'p'.repeat(128)}/${'q'.repeat(128)}/${'l'.repeat(65)}`,
      `${'é'.repeat(64)}/${'é'.repeat(64)}/${'é'.repeat(33)}`,
      'wo:', 'wo: ', 'wo:\t', 'wo:wo-9 ', 'wo:\u0000', 'wo:wo-9\u007f', 'wo:..', 'wo:a..b', 'wo:/', 'wo:/wo-9', 'wo:wo-9/',
      'wo:a/b', 'wo:a/b/c/d', 'wo:é', `wo:${'w'.repeat(129)}`,
    ];
    for (const bad of malformed) {
      // The whole answer is one constant, so no part of the reference can be in it.
      expect(await useCase.readBoardLane({ ref: bad, nowIso: NOW }), JSON.stringify(bad)).toEqual({
        outcome: 'refused',
        code: 'malformed-ref',
        reason: 'ref is not a well-formed lane reference',
      });
    }
    expect(calls()).toEqual({});
  });

  it('accepts a work order id of the longest registered length', async () => {
    const longest = 'w'.repeat(128);
    const useCase = new ReadBoardLaneUseCase(
      deps({ workOrders: { listWorkOrdersByProject: async () => [{ ...WORK_ORDER_NO_PLAN_RECORD, id: longest }] } }),
    );
    const result = expectRead(await useCase.readBoardLane({ ref: `wo:${longest}`, nowIso: NOW }));
    expect(result.boardLane.card.key).toBe(`wo:${longest}`);
  });

  it('keeps a stored work order id that is a path out of a candidate list', async () => {
    const useCase = new ReadBoardLaneUseCase(
      deps({
        workOrders: {
          listWorkOrdersByProject: async () => [
            { ...WORK_ORDER_NO_PLAN_RECORD, id: 'var/lib/fleet' },
            { ...WORK_ORDER_NO_PLAN_RECORD, id: '-not-a-token' },
            WORK_ORDER_NO_PLAN_RECORD,
          ],
        },
      }),
    );
    const result = await useCase.readBoardLane({ ref: 'A1', nowIso: NOW });
    expectRefused(result, 'short-label-ref');
    if (result.outcome !== 'refused') return;
    expect(result.candidates).toEqual([FULL_A1, 'wo:wo-9'].sort());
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
    const { ports, calls } = countedPorts();
    const useCase = new ReadBoardLaneUseCase(ports);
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
    expect(calls()).toEqual({});
    // The counter is real: one valid request reaches every injected port.
    await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW });
    expect(Object.keys(calls()).sort()).toEqual([...COUNTED_PORT_CALLS].sort());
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
    const { ports, calls } = countedPorts();
    const useCase = new ReadBoardLaneUseCase(ports);
    const reasonFor = async (request: Record<string, unknown>): Promise<string> => {
      const result = await useCase.readBoardLane(request as never);
      if (result.outcome !== 'refused') throw new Error('expected a refusal');
      return `${result.code}: ${result.reason}`;
    };
    // Only known keys are used, and each value one step smaller passes the
    // snapshot and meets the field's own check, so the size alone decides.
    const tooLarge = 'invalid-request: the request is not a plain record with only lane-read keys';
    const sinceRefused = 'invalid-request: sinceIso is not a valid ISO instant';
    const refRefused = 'malformed-ref: ref is not a well-formed lane reference';
    const { maxStringLength, maxArrayLength, maxKeys, maxDepth, maxNodes } = DEFAULT_PLAIN_DATA_LIMITS;

    const longRef = (length: number) => ({ ref: 'r'.repeat(length), nowIso: NOW });
    expect(await reasonFor(longRef(maxStringLength))).toBe(refRefused);
    expect(await reasonFor(longRef(maxStringLength + 1))).toBe(tooLarge);

    const withSince = (sinceIso: unknown) => ({ ref: FULL_A1, nowIso: NOW, sinceIso });
    const list = (length: number) => new Array<number>(length).fill(0);
    expect(await reasonFor(withSince(list(maxArrayLength)))).toBe(sinceRefused);
    expect(await reasonFor(withSince(list(maxArrayLength + 1)))).toBe(tooLarge);

    const keyed = (count: number) => Object.fromEntries(list(count).map((_, index) => [`k${index}`, index]));
    expect(await reasonFor(withSince(keyed(maxKeys)))).toBe(sinceRefused);
    expect(await reasonFor(withSince(keyed(maxKeys + 1)))).toBe(tooLarge);

    const nested = (levels: number): unknown => (levels === 0 ? 0 : { nested: nested(levels - 1) });
    expect(await reasonFor(withSince(nested(maxDepth - 2)))).toBe(sinceRefused);
    expect(await reasonFor(withSince(nested(maxDepth + 1)))).toBe(tooLarge);

    const wide = (rows: number) => list(rows).map(() => list(maxArrayLength - 1));
    expect(await reasonFor(withSince(wide(maxNodes / maxArrayLength - 1)))).toBe(sinceRefused);
    expect(await reasonFor(withSince(wide(maxNodes / maxArrayLength + 1)))).toBe(tooLarge);

    expect(calls()).toEqual({});
  });

  it('throws a named error without dependencies', async () => {
    const useCase = new ReadBoardLaneUseCase();
    await expect(useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW })).rejects.toMatchObject({
      name: 'NotImplementedError',
      message: 'Not implemented: ReadBoardLaneUseCase',
    });
  });
});

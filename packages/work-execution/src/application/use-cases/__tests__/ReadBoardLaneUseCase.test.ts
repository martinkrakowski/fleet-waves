// The single-lane waits-for read model: gather, derive, resolve one reference,
// and the typed refusals.
import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { ReadBoardLaneUseCase } from '../ReadBoardLaneUseCase.use-case.js';
import { ReadWorkBoardUseCase } from '../ReadWorkBoardUseCase.use-case.js';
import { gatherBoardFacts } from '../gather-board-facts.js';
import { deriveLaneWaits } from '../../../domain/lane-waits.js';
import { deriveWorkBoard } from '../../../domain/work-board.js';
import { BOARD_SOURCES } from '../../../domain/work-board-facts.js';
import { ProjectProfileReadAdapter } from '../../../infrastructure/adapters/ProjectProfileReadAdapter.adapter.js';
import { DEFAULT_PLAIN_DATA_LIMITS } from '@fleet/shared';
import type { ReadBoardLaneResult } from '../../ports/in/ReadBoardLanePort.in-port.js';
import type { SourceReading, LaneRef } from '../../../domain/work-board-facts.js';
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

/**
 * A lightweight stored attempt that `mapAttemptToFact` still accepts: only
 * the keys the mapper reads, so a test may build tens of thousands of them
 * without paying for a full record each time.
 */
function stubAttempt(id: string, workOrderId: string): AttemptRecord {
  return {
    id,
    workOrderId,
    kind: 'initial',
    fixNumber: 0,
    state: 'collected',
    briefDigest: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  } as unknown as AttemptRecord;
}

/**
 * Attempts where only the last names `lastWorkOrderId`; every earlier one
 * names a work order no store holds, so none of them can start a lane.
 */
function attemptsWhereLastNames(count: number, lastWorkOrderId: string): readonly AttemptRecord[] {
  return Array.from({ length: count }, (_, index) =>
    stubAttempt('att-' + String(index + 1), index === count - 1 ? lastWorkOrderId : 'wo-absent-' + String(index)),
  );
}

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
      'wo:', 'wo: ', 'wo:\t', 'wo:wo-9 ', 'wo:\u0000', 'wo:wo-9\u007f', 'wo:..', 'wo:/', 'wo:/wo-9', 'wo:wo-9/',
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

  it('reads a wo: lane whose work-order id contains two dots', async () => {
    const dotted: WorkOrderRecord = { ...WORK_ORDER_NO_PLAN_RECORD, id: 'wo.1..2' };
    const shared = deps({ workOrders: { listWorkOrdersByProject: async () => [dotted] } });
    const lane = expectRead(await new ReadBoardLaneUseCase(shared).readBoardLane({ ref: 'wo:wo.1..2', nowIso: NOW })).boardLane;
    expect(lane.card.key).toBe('wo:wo.1..2');
    expect(lane.card.ref).toEqual({ kind: 'work-order', projectId: PROJECT_ID, workOrderId: 'wo.1..2' });
    const board = await new ReadWorkBoardUseCase(shared).readWorkBoard({ nowIso: NOW });
    expect(board.outcome).toBe('read');
    if (board.outcome !== 'read') return;
    expect(board.board.lanes.find((card) => card.key === 'wo:wo.1..2')).toEqual(lane.card);
    // Two dots inside a work-order id are allowed; they stay malformed as a
    // plan segment and at the start of a work-order id.
    const useCase = new ReadBoardLaneUseCase(shared);
    for (const bad of ['p/../l', 'wo:..']) {
      expectRefused(await useCase.readBoardLane({ ref: bad, nowIso: NOW }), 'malformed-ref');
    }
  });

  it('returns invalid-board when a stored work-order card has a damaged projectId', async () => {
    const damaged: WorkOrderRecord = { ...WORK_ORDER_NO_PLAN_RECORD, id: 'wo-damaged', projectId: '/var/lib/fleet' };
    const result = await new ReadBoardLaneUseCase(
      deps({ workOrders: { listWorkOrdersByProject: async () => [damaged] } }),
    ).readBoardLane({ ref: 'wo:wo-damaged', nowIso: NOW });
    expectRefused(result, 'invalid-board');
    if (result.outcome === 'refused') {
      expect(result.reason).toBe('the lane waits could not be derived');
      expect(JSON.stringify(result)).not.toContain('/var/lib/fleet');
    }
    // The same well-formed caller ref on a healthy board is simply not-found,
    // so the damaged stored field, not the ref, caused the invalid-board.
    const healthy = await new ReadBoardLaneUseCase(deps()).readBoardLane({ ref: 'wo:wo-damaged', nowIso: NOW });
    expect(healthy.outcome).toBe('not-found');
  });

  it('resolves plan lane aliases identically across work-board, lane-waits, and ReadBoardLaneUseCase', async () => {
    const aliasPlan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [
        planLane('A1', { aliases: ['OLD-A1', 'B1'], status: 'dropped', scope: 'scope-A1' }),
        planLane('B1', { status: 'planned', scope: 'scope-B1' }),
      ],
    };
    const aliasedWo: WorkOrderRecord = {
      ...WORK_ORDER_NO_PLAN_RECORD,
      id: 'wo-alias',
      planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'OLD-A1' },
    };
    const shared = deps({
      plans: { ...deps().plans, listLanePlans: async () => [aliasPlan] },
      workOrders: { listWorkOrdersByProject: async () => [aliasedWo] },
    });
    const facts = await gatherBoardFacts(shared, { nowIso: NOW, slotBudget: null });
    const derived = deriveWorkBoard(facts, NOW);
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const board = derived.board;
    // work-board: a stored alias resolves to A1, and the direct lane id B1
    // wins over A1's alias that collides with it.
    expect(board.lanes.find((card) => card.key === FULL_A1)?.scope).toBe('scope-A1');
    expect(board.lanes.some((card) => card.key === `${PROJECT_ID}/${PLAN_ID}/OLD-A1`)).toBe(false);
    expect(board.lanes.find((card) => card.key === FULL_B1)?.scope).toBe('scope-B1');
    // lane-waits: the shared helper answers the one alias and the direct id.
    const viaAlias = deriveLaneWaits(board, { kind: 'plan', projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'OLD-A1' }, { plans: facts.plans });
    expect(viaAlias.ok).toBe(true);
    if (viaAlias.ok) expect(viaAlias.card.key).toBe(FULL_A1);
    const viaDirect = deriveLaneWaits(board, { kind: 'plan', projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'B1' }, { plans: facts.plans });
    expect(viaDirect.ok).toBe(true);
    if (viaDirect.ok) expect(viaDirect.card.scope).toBe('scope-B1');
    // ReadBoardLaneUseCase: the same two resolutions through one helper.
    const useCase = new ReadBoardLaneUseCase(shared);
    expect(expectRead(await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/OLD-A1`, nowIso: NOW })).boardLane.card.key).toBe(FULL_A1);
    const direct = expectRead(await useCase.readBoardLane({ ref: FULL_B1, nowIso: NOW })).boardLane;
    expect(direct.card.key).toBe(FULL_B1);
    expect(direct.card.scope).toBe('scope-B1');
  });

  it('exclusive order resolves an entry id directly before an alias on another lane', async () => {
    const exclusivePlan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [
        planLane('A1', { aliases: ['B1'] }),
        planLane('B1'),
        planLane('C1'),
      ],
      exclusiveOrder: [{ file: 'packages/work-execution', lanes: ['C1', 'B1'] }],
    };
    const shared = deps({
      plans: { ...deps().plans, listLanePlans: async () => [exclusivePlan] },
      workOrders: { listWorkOrdersByProject: async () => [] },
      attempts: { listAllAttempts: async () => [] },
      executionJournal: { listActiveReservations: async () => [] },
    });
    const facts = await gatherBoardFacts(shared, { nowIso: NOW, slotBudget: null });
    const derived = deriveWorkBoard(facts, NOW);
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    const a1 = derived.board.lanes.find((card) => card.key === FULL_A1);
    const b1 = derived.board.lanes.find((card) => card.key === FULL_B1);
    expect(a1?.waitsOn.filter((row) => row.reason === 'exclusive-order')).toEqual([]);
    expect(b1?.waitsOn.filter((row) => row.reason === 'exclusive-order')).toHaveLength(1);
    const laneA1 = expectRead(
      await new ReadBoardLaneUseCase(shared).readBoardLane({ ref: FULL_A1, nowIso: NOW }),
    ).boardLane;
    expect((laneA1.waits?.guards ?? []).filter((row) => row.reason === 'exclusive-order')).toEqual([]);
    const laneB1 = expectRead(
      await new ReadBoardLaneUseCase(shared).readBoardLane({ ref: FULL_B1, nowIso: NOW }),
    ).boardLane;
    expect(laneB1.waits?.guards.filter((row) => row.reason === 'exclusive-order')).toHaveLength(1);
  });

  it('applies per-request policy overrides and matches ReadWorkBoardUseCase card and guards', async () => {
    const observedAtIso = '2026-10-27T09:00:00.000Z';
    const link = {
      version: 1,
      repository: 'example-repo',
      number: 11,
      projectId: PROJECT_ID,
      planId: PLAN_ID,
      laneId: 'A1',
      source: 'run' as const,
      linkedAtIso: NOW,
    };
    const observation = {
      projectId: PROJECT_ID,
      repository: 'example-repo',
      readAtIso: observedAtIso,
      outcome: 'read' as const,
      pullRequests: [
        {
          number: 11,
          state: 'open' as const,
          headSha: 'f'.repeat(40),
          title: null,
          mergedAtIso: null,
          closedAtIso: null,
          ciState: 'unknown' as const,
        },
      ],
    };
    const oldMerge = {
      ...MERGE_RECORD,
      number: 8,
      mergedAtIso: '2026-10-07T10:00:00.000Z',
      firstSeenAtIso: '2026-10-07T10:00:00.000Z',
    };
    const parityPlan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [...PLAN_RECORD.lanes, planLane('A4', { after: [{ projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A3' }] })],
    };
    const shared = deps({
      plans: { ...deps().plans, listLanePlans: async () => [parityPlan], listPullRequestLinks: async () => [link] },
      forgeObservations: async () => [observation],
      merges: { listMergeRecords: async () => [MERGE_RECORD, oldMerge] },
    });
    const policy = { forgeStaleMinutes: 120, doneWindowDays: 30 };
    const laneUseCase = new ReadBoardLaneUseCase(shared);
    const boardUseCase = new ReadWorkBoardUseCase(shared);
    const cardResult = await laneUseCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy });
    const defaultCard = await laneUseCase.readBoardLane({ ref: FULL_A1, nowIso: NOW });
    const guardsResult = await laneUseCase.readBoardLane({ ref: FULL_A3, nowIso: NOW, policy });
    const boardResult = await boardUseCase.readWorkBoard({ nowIso: NOW, policy });
    const defaultBoard = await boardUseCase.readWorkBoard({ nowIso: NOW });
    expect(cardResult.outcome).toBe('read');
    expect(defaultCard.outcome).toBe('read');
    expect(guardsResult.outcome).toBe('read');
    expect(boardResult.outcome).toBe('read');
    expect(defaultBoard.outcome).toBe('read');
    if (cardResult.outcome !== 'read' || defaultCard.outcome !== 'read' || guardsResult.outcome !== 'read' ||
      boardResult.outcome !== 'read' || defaultBoard.outcome !== 'read') return;
    const withPolicy = boardResult.board.lanes.find((card) => card.key === FULL_A1);
    const withGuards = boardResult.board.lanes.find((card) => card.key === FULL_A3);
    expect(withPolicy).toBeDefined();
    expect(withGuards).toBeDefined();
    if (withPolicy === undefined || withGuards === undefined) return;
    expect(cardResult.boardLane.card).toEqual(withPolicy);
    expect(cardResult.boardLane.lane.ref).toEqual(withPolicy.ref);
    expect(cardResult.boardLane.lane.label).toBe(withPolicy.label);
    expect(cardResult.boardLane.lane.column).toBe(withPolicy.placement);
    expect(cardResult.boardLane.noWaits).toBe('started');
    expect(guardsResult.boardLane.card).toEqual(withGuards);
    expect(guardsResult.boardLane.readAtIso).toBe(boardResult.board.readAtIso);
    expect(guardsResult.boardLane.noWaits).toBeNull();
    const guards = guardsResult.boardLane.waits?.guards ?? [];
    expect(guards).toHaveLength(withGuards.waitsOn.length);
    for (const guard of withGuards.waitsOn) {
      expect(guards).toContainEqual(guard);
    }
    expect(guardsResult.boardLane.unblocks.map((glance) => glance.label)).toEqual(['A4']);
    // The policy override is visible in the lane read itself and in the full
    // board: a 60-minute-old forge observation is fresh under 120 minutes but
    // stale under the 15-minute default, and a 20-day-old merge leaves the
    // 30-day done window but is hidden by the 14-day default.
    expect(cardResult.boardLane.card.pullRequests).toMatchObject([{ number: 11, stale: false }]);
    expect(defaultCard.boardLane.card.pullRequests).toMatchObject([{ number: 11, stale: true }]);
    expect(boardResult.board.columns.done.hiddenByWindow).toBe(0);
    expect(defaultBoard.board.columns.done.hiddenByWindow).toBe(1);
  });

  it('refuses invalid, hostile, Proxy, throwing-getter, and prototype-polluting policy overrides', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const assertRefused = async (policy: unknown): Promise<void> => {
      const result = await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy } as never);
      expectRefused(result, 'invalid-request');
    };
    const invalidValues = [
      'fast', 42, true, null, undefined, [], [5],
      { forgeStaleMinutes: 0 }, { forgeStaleMinutes: -1 }, { forgeStaleMinutes: 1.5 },
      { forgeStaleMinutes: '15' }, { forgeStaleMinutes: Number.NaN },
      { declarationTtlMinutes: Number.POSITIVE_INFINITY }, { doneWindowDays: 0 },
      { forgeStaleMinutes: 1441 }, { declarationTtlMinutes: 10081 }, { doneWindowDays: 3651 },
      { extra: 1 }, { forgeStaleMinutes: undefined }, { forgeStaleMinutes: { length: 2, 0: 1 } },
    ];
    for (const policy of invalidValues) {
      await assertRefused(policy);
    }
    const checkedByPolicyRule = ['fast', 42, [], null, { forgeStaleMinutes: 0 }, { forgeStaleMinutes: 1441 }, { extra: 1 }];
    for (const policy of checkedByPolicyRule) {
      const result = await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy } as never);
      expectRefused(result, 'invalid-request');
      if (result.outcome === 'refused') expect(result.reason).toBe('board policy is invalid');
    }

    // A sparse array, an array-like with a lying or enormous length, and an
    // array where a numeric threshold is declared are typed refusals.
    const sparsePolicy = new Array<unknown>(2);
    sparsePolicy[0] = { forgeStaleMinutes: 5 };
    for (const policy of [
      sparsePolicy,
      { length: 1e9, 0: 'ref' },
      { length: 3, 0: 1, forgeStaleMinutes: 5 },
      { forgeStaleMinutes: new Array(3) },
    ]) {
      await assertRefused(policy);
    }

    // Prototype-polluting keys on the policy object are refused by the exact-key allowlist.
    const polluting: Record<string, unknown> = { forgeStaleMinutes: 5 };
    Object.defineProperty(polluting, '__proto__', { value: {}, enumerable: true, configurable: true });
    for (const policy of [polluting, { forgeStaleMinutes: 5, constructor: 1 }, { forgeStaleMinutes: 5, prototype: 1 }]) {
      await assertRefused(policy);
    }

    // A throwing getter on the request's policy key or inside the policy is never invoked.
    let getterRuns = 0;
    const throwingRequest: Record<string, unknown> = { ref: FULL_A1, nowIso: NOW };
    Object.defineProperty(throwingRequest, 'policy', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('hostile getter');
      },
    });
    expectRefused(await useCase.readBoardLane(throwingRequest as never), 'invalid-request');
    const throwingPolicy: Record<string, unknown> = {};
    Object.defineProperty(throwingPolicy, 'forgeStaleMinutes', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('hostile getter');
      },
    });
    expectRefused(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy: throwingPolicy } as never), 'invalid-request');
    expect(getterRuns).toBe(0);

    // A Proxy wrapping the request or the policy is refused before any trap runs.
    let trapRuns = 0;
    const traps = {
      get() {
        trapRuns += 1;
        return undefined;
      },
    };
    expectRefused(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy: new Proxy({ forgeStaleMinutes: 5 }, traps) } as never), 'invalid-request');
    expectRefused(await useCase.readBoardLane(new Proxy({ ref: FULL_A1, nowIso: NOW, policy: { forgeStaleMinutes: 5 } }, traps) as never), 'invalid-request');
    expect(trapRuns).toBe(0);

    // Cost bound: an oversized policy object is refused without calling a port.
    const tooManyKeys = Object.fromEntries(
      Array.from({ length: DEFAULT_PLAIN_DATA_LIMITS.maxKeys + 1 }, (_, index) => [`k${index}`, index]),
    );
    await assertRefused(tooManyKeys);

    // Every refusal that is decided before derivation touches no dependency;
    // the domain's upper-limit policy refusal happens after derivation and
    // still returns the same typed invalid-request result.
    const { ports, calls } = countedPorts();
    const countedUseCase = new ReadBoardLaneUseCase(ports);
    for (const policy of ['fast', null, { forgeStaleMinutes: 0 }, sparsePolicy, throwingPolicy, tooManyKeys]) {
      expectRefused(await countedUseCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy } as never), 'invalid-request');
    }
    expect(calls()).toEqual({});
  });

  it('treats an empty policy override object as no override', async () => {
    const useCase = new ReadBoardLaneUseCase(deps());
    const withEmpty = expectRead(await useCase.readBoardLane({ ref: FULL_A3, nowIso: NOW, policy: {} }));
    const without = expectRead(await useCase.readBoardLane({ ref: FULL_A3, nowIso: NOW }));
    expect(withEmpty.boardLane.card).toEqual(without.boardLane.card);
    expect(withEmpty.boardLane.sources).toEqual(without.boardLane.sources);
    expect(withEmpty.boardLane.waits?.guards).toEqual(without.boardLane.waits?.guards);
  });

  it('refuses an invalid installation policy even when a valid request override is supplied', async () => {
    const invalidBase = { forgeStaleMinutes: 0, declarationTtlMinutes: 15, doneWindowDays: 14 } as never;
    const useCase = new ReadBoardLaneUseCase(deps({ policy: invalidBase }));
    // A partial override fills only the fields it names; the invalid base
    // threshold stays in the resolved policy and the read still refuses.
    const withOverride = await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW, policy: { declarationTtlMinutes: 30 } });
    expectRefused(withOverride, 'invalid-request');
    if (withOverride.outcome === 'refused') {
      expect(withOverride.reason).toBe('board policy is invalid');
    }
    // The same installation without any override refuses too, with the
    // domain's own invalid-board code instead of the request check's.
    const withoutOverride = await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW });
    expectRefused(withoutOverride, 'invalid-board');
  });

  it('handles a planRef colliding with an after entry and scans lanes per entry id', async () => {
    const a1Ref: LaneRef = { kind: 'plan', projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' };
    const a2Ref: LaneRef = { ...a1Ref, laneId: 'A2' };
    // The work order's planRef creates the A1 card, and A1's own after entry
    // names that same lane: the card waits on itself.
    const collisionPlan: LanePlanRecord = {
      ...PLAN_RECORD,
      lanes: [
        planLane('A1', { after: [{ projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' }] }),
        planLane('A2', { after: [{ projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' }] }),
      ],
    };
    const shared = deps({
      plans: { ...deps().plans, listLanePlans: async () => [collisionPlan] },
      workOrders: {
        listWorkOrdersByProject: async () => [
          { ...WORK_ORDER_RECORD, id: 'wo-self', laneId: 'A1', planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' } },
        ],
      },
      attempts: { listAllAttempts: async () => [] },
      executionJournal: { listActiveReservations: async () => [] },
    });
    const useCase = new ReadBoardLaneUseCase(shared);
    const self = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW })).boardLane;
    expect(self.card.placement).toBe('queued');
    // One row per after entry: the colliding entry produces exactly one
    // after row whose subject is the card's own reference.
    const selfAfterRows = (self.waits?.guards ?? []).filter((row) => row.reason === 'after-not-done');
    expect(selfAfterRows).toHaveLength(1);
    expect(selfAfterRows[0].subject).toMatchObject({ kind: 'lane', lane: { ref: a1Ref } });
    // The chain walk ends at the recorded cycle, never recursing.
    expect(self.waits?.chains).toHaveLength(1);
    expect(self.waits?.chains[0].head).toEqual({ kind: 'cycle', path: [a1Ref, a1Ref] });
    const selfCycleRows = (self.waits?.guards ?? []).filter((row) => row.reason === 'cycle-in-records');
    expect(selfCycleRows).toHaveLength(1);
    expect(selfCycleRows[0].subject).toEqual({ kind: 'cycle', path: [a1Ref, a1Ref] });
    // Unblocks: one entry per lane ref the scan names, no duplicates.
    expect(self.unblocks.map((glance) => glance.ref)).toEqual([a1Ref, a2Ref]);
    // The dependent lane scans per entry id too: one after row naming A1,
    // the cycle recorded once per distinct cycle path, no duplicate waits.
    const dependent = expectRead(await useCase.readBoardLane({ ref: `${PROJECT_ID}/${PLAN_ID}/A2`, nowIso: NOW })).boardLane;
    const dependentAfterRows = (dependent.waits?.guards ?? []).filter((row) => row.reason === 'after-not-done');
    expect(dependentAfterRows).toHaveLength(1);
    expect(dependentAfterRows[0].subject).toMatchObject({ kind: 'lane', lane: { ref: a1Ref } });
    expect(dependent.waits?.chains).toHaveLength(1);
    expect(dependent.waits?.chains[0].head).toEqual({ kind: 'cycle', path: [a1Ref, a1Ref] });
    const dependentCycleRows = (dependent.waits?.guards ?? []).filter((row) => row.reason === 'cycle-in-records');
    expect(dependentCycleRows).toHaveLength(1);
    expect(dependentCycleRows[0].subject).toEqual({ kind: 'cycle', path: [a1Ref, a1Ref] });
  });

  it('throws a named error without dependencies', async () => {
    const useCase = new ReadBoardLaneUseCase();
    await expect(useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW })).rejects.toMatchObject({
      name: 'NotImplementedError',
      message: 'Not implemented: ReadBoardLaneUseCase',
    });
  });

  it('reads board lane cleanly with more than 8192 stored attempts', async () => {
    // No runs or declarations are configured and no links exist, so the last
    // of the 9,000 attempts is lane A1's only starter: the card reads as
    // started and in flight only when every attempt survived the gather.
    const useCase = new ReadBoardLaneUseCase(
      deps({ attempts: { listAllAttempts: async () => attemptsWhereLastNames(9000, 'wo-1') } }),
    );
    const result = expectRead(await useCase.readBoardLane({ ref: FULL_A1, nowIso: NOW }));
    expect(readingOf(result.boardLane.sources, 'attempts').status).toBe('read');
    expect(result.boardLane.card.started).toBe(true);
    expect(result.boardLane.card.placement).toBe('in-flight');
    expect(result.boardLane.card.workOrderIds).toEqual(['wo-1']);
  }, 30_000);
});

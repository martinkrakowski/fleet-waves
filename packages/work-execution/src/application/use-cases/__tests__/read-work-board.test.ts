// Lane WB6: the work board read — gather, derive and the typed refusals.
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// The package root is the board consumers' import path: these tests must
// prove the new symbols are reachable through it.
import {
  BriefReadRepositoryAdapter,
  ProjectProfileReadAdapter,
  ReadWorkBoardUseCase,
  gatherBoardFacts,
  BOARD_SOURCES,
  DEFAULT_BOARD_POLICY,
} from '@fleet/work-execution';
import { OwnerItemsReadAdapter } from '../../../infrastructure/adapters/OwnerItemsReadAdapter.adapter.js';
import type {
  BoardOwnerItemFact,
  BoardQuestionFact,
  OwnerItemsReadPort,
  SourceReading,
} from '@fleet/work-execution';
import type { LaneDeclarationRecord } from '../../../domain/lane-activity-records.js';
import type {
  LanePlanRecord,
  PullRequestLinkConflictRecord,
  PullRequestLinkRecord,
} from '../../../domain/lane-plan-records.js';
import type {
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { BriefReadRecord } from '../../../domain/lane-activity-records.js';
import type { MergeRecordRecord } from '../../../domain/entities/MergeRecord.js';
import type { ListProjectProfilesPort } from '@fleet/operator-coordination';

const NOW = '2026-10-27T10:00:00.000Z';
const EARLIER = '2026-10-26T10:00:00.000Z';
const PROJECT_ID = 'example-project';
const PLAN_ID = '2026-10-27_example';

function ownerItem(overrides: Partial<BoardOwnerItemFact> = {}): BoardOwnerItemFact {
  return {
    itemId: 'item-example-1',
    projectId: PROJECT_ID,
    kind: 'decision',
    subject: 'decide D1',
    refs: [],
    blocks: [],
    createdAtIso: EARLIER,
    state: 'open',
    ...overrides,
  };
}

function question(overrides: Partial<BoardQuestionFact> = {}): BoardQuestionFact {
  return {
    questionId: 'q-example-1',
    title: 'Question title',
    state: 'open',
    askedAtIso: EARLIER,
    blocks: [],
    answer: null,
    ...overrides,
  };
}

const PLAN_LANE: LanePlanRecord['lanes'][number] = {
  laneId: 'A1',
  aliases: [],
  scope: 'scope-a',
  packages: ['work-execution'],
  sharedFiles: [],
  tier: 2,
  after: [],
  decisions: [],
  status: 'planned' as const,
  brief: null,
  mergedPr: null,
  rollupOf: false,
};

const PLAN_RECORD: LanePlanRecord = {
  version: 1,
  projectId: PROJECT_ID,
  planId: PLAN_ID,
  revision: 1,
  digest: 'a'.repeat(64),
  doc: 'doc.md',
  lanes: [PLAN_LANE],
  decisions: [],
  exclusiveOrder: [],
  importedAtIso: EARLIER,
};

const WORK_ORDER_RECORD: WorkOrderRecord = {
  id: 'wo-1',
  projectId: PROJECT_ID,
  taskId: 'task-1',
  laneId: 'A1',
  repository: 'example-repo',
  baseCommit: 'b'.repeat(40),
  ownedPaths: ['src/a.ts'],
  policyRevision: 'pol-1',
  prerequisiteWorkOrderIds: [],
  state: 'implementing' as const,
  revision: 2,
  createdAtIso: EARLIER,
  updatedAtIso: NOW,
  planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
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
  createdAtIso: EARLIER,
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
    createdAtIso: EARLIER,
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

const RUN_RECORD: LaneRunRecord = {
  version: 1,
  runId: 'run-1',
  workOrderId: 'wo-1',
  tier: 2,
  seatPlanRef: 'e'.repeat(64),
  cursors: { 'first-pass': null, fix: null, review: null },
  round: 0,
  attemptIds: ['att-1'],
  prNumber: 7,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'pol-1',
  baseBranch: 'main' as const,
};

const DECLARATION_RECORD: LaneDeclarationRecord = {
  version: 1,
  lane: { kind: 'plan' as const, projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
  step: 'pr' as const,
  seatRole: 'first-pass',
  model: 'model-a',
  declaredAtIso: NOW,
  lapsesAtIso: '2026-10-27T11:30:00.000Z',
  outcome: 'opened',
};

const LINK_RECORD: PullRequestLinkRecord = {
  version: 1,
  repository: 'example-repo',
  number: 7,
  projectId: PROJECT_ID,
  planId: PLAN_ID,
  laneId: 'A1',
  source: 'run' as const,
  linkedAtIso: NOW,
};

const CONFLICT_RECORD: PullRequestLinkConflictRecord = {
  schemaVersion: 1,
  repository: 'example-repo',
  number: 7,
  linkedLane: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
  refusedLane: { projectId: PROJECT_ID, planId: null, laneId: 'A1' },
  recordedAtIso: NOW,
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

const RESERVATION_RECORD: CapacityReservationRecord = {
  schemaVersion: 1,
  id: 'res-1',
  attemptId: 'att-1',
  hostId: 'host-1',
  slotIndex: 0,
  held: true,
  seatTool: 'opencode' as const,
  reservedAtIso: EARLIER,
  releasedAtIso: null,
};

const BRIEF_READ_RECORD: BriefReadRecord = {
  version: 1,
  lane: { kind: 'plan' as const, projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
  path: '.lane/brief/A1.md',
  outcome: 'read' as const,
  sha256: '1'.repeat(64),
  bytes: 128,
  readAtIso: NOW,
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

const OWNER_ITEMS_PORT: OwnerItemsReadPort = {
  readOwnerItems: async () => ({ outcome: 'read' as const, readAtIso: NOW, items: [ownerItem()] }),
  readQuestions: async () => ({ outcome: 'read' as const, readAtIso: NOW, questions: [question()] }),
};

const RECEIPTS_PORT = {
  readReceiptsForHead: async () => ({
    outcome: 'found' as const,
    verification: [],
    review: [
      {
        receiptId: 'r-1' as never,
        kind: 'code-review' as const,
        result: 'pass' as const,
        findings: { blocker: 0, major: 1, minor: 0, nit: 0 },
        completedAtIso: NOW,
      },
    ],
  }),
};

const FORGE_OBSERVATION = {
  projectId: PROJECT_ID,
  repository: 'example-repo',
  readAtIso: NOW,
  outcome: 'read' as const,
  pullRequests: [],
};

/** One dependency set with one realistic record per store, everything read. */
function completeDeps() {
  return {
    plans: {
      listLanePlans: async () => [PLAN_RECORD],
      listPullRequestLinks: async () => [LINK_RECORD],
      listPullRequestLinkConflicts: async () => [CONFLICT_RECORD],
    },
    workOrders: { listWorkOrdersByProject: async () => [WORK_ORDER_RECORD] },
    attempts: { listAllAttempts: async () => [ATTEMPT_RECORD] },
    executionJournal: { listActiveReservations: async () => [RESERVATION_RECORD] },
    merges: { listMergeRecords: async () => [MERGE_RECORD] },
    profiles: new ProjectProfileReadAdapter({
      list: (async () => ({ outcome: 'listed' as const, profiles: [PROFILE_VIEW] })) as unknown as ListProjectProfilesPort['listProjectProfiles'],
    }),
    runs: { list: async () => [RUN_RECORD] },
    runStates: async () => ({ state: 'running', updatedAtIso: NOW }),
    declarations: { list: async () => [DECLARATION_RECORD] },
    briefReads: new BriefReadRepositoryAdapter(),
    ownerItems: OWNER_ITEMS_PORT,
    receipts: RECEIPTS_PORT,
    attention: async () => ({}),
    forgeObservations: async () => [FORGE_OBSERVATION],
  };
}

function readingOf(sources: readonly SourceReading[], source: string): SourceReading {
  const reading = sources.find((entry) => entry.source === source);
  if (reading === undefined) throw new Error(`no reading for ${source}`);
  return reading;
}

function expectCompleteSources(sources: readonly SourceReading[]): void {
  const named = new Set(sources.map((s) => s.source));
  for (const source of BOARD_SOURCES) {
    expect(named.has(source), `source ${source}`).toBe(true);
  }
}

describe('gatherBoardFacts', () => {
  it('reads every source and maps every record in one pass', async () => {
    const briefReads = new BriefReadRepositoryAdapter();
    await briefReads.put(BRIEF_READ_RECORD);
    const deps = { ...completeDeps(), briefReads };
    const facts = await gatherBoardFacts(deps, { nowIso: NOW, slotBudget: 4 });

    expectCompleteSources(facts.sources);
    expect(facts.slotBudget).toBe(4);
    expect(facts.projects).toEqual([
      { projectId: PROJECT_ID, repository: 'example-repo', maxConcurrentLanes: 4, status: 'active' },
    ]);
    expect(facts.plans).toHaveLength(1);
    expect(facts.plans[0].lanes[0]).toMatchObject({ laneId: 'A1', tier: 2, status: 'planned' });
    expect(facts.workOrders).toEqual([
      {
        id: 'wo-1',
        projectId: PROJECT_ID,
        laneId: 'A1',
        state: 'implementing',
        ownedPaths: ['src/a.ts'],
        planRef: { projectId: PROJECT_ID, planId: PLAN_ID, laneId: 'A1' },
        updatedAtIso: NOW,
      },
    ]);
    expect(facts.attempts).toEqual([
      {
        id: 'att-1',
        workOrderId: 'wo-1',
        kind: 'initial',
        fixNumber: 0,
        state: 'collected',
        seatRole: 'first-pass',
        model: 'model-a',
        stopReason: null,
        headCommit: 'd'.repeat(40),
        briefDigest: 'c'.repeat(64),
        createdAtIso: EARLIER,
        updatedAtIso: NOW,
      },
    ]);
    expect(facts.runs).toEqual([
      {
        runId: 'run-1',
        workOrderId: 'wo-1',
        baseBranch: 'main',
        state: 'running',
        round: 0,
        seatRole: 'first-pass',
        model: 'model-a',
        parkReason: null,
        prNumber: 7,
        updatedAtIso: NOW,
      },
    ]);
    expect(facts.declarations).toHaveLength(1);
    expect(facts.declarations[0]).toMatchObject({ step: 'pr', outcome: 'opened' });
    expect(facts.links).toHaveLength(1);
    expect(facts.links[0]).toMatchObject({ repository: 'example-repo', number: 7 });
    expect(facts.linkConflicts).toHaveLength(1);
    expect(facts.linkConflicts[0]).toMatchObject({ repository: 'example-repo', number: 7 });
    expect(facts.merges).toHaveLength(1);
    expect(facts.merges[0]).toMatchObject({ merger: 'fleet' });
    expect(facts.mergeIntegrity).toEqual([]);
    expect(facts.forgeObservations).toHaveLength(1);
    expect(facts.ownerItems).toEqual([ownerItem()]);
    expect(facts.questions).toEqual([question()]);
    expect(facts.reviewCounts).toEqual([
      { headSha: 'd'.repeat(40), result: 'fail', blocker: 0, major: 1, minor: 0, nit: 0, readAtIso: NOW },
    ]);
    expect(facts.reservations).toEqual([{ attemptId: 'att-1', held: true }]);
    expect(facts.briefReads).toHaveLength(1);
    expect(facts.briefReads[0]).toMatchObject({ path: '.lane/brief/A1.md', outcome: 'read' });
  });

  it('marks a source not-read unavailable when a store record fails mapping', async () => {
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      { ...deps, workOrders: { listWorkOrdersByProject: async () => [{ ...WORK_ORDER_RECORD, state: 'flying' } as unknown as WorkOrderRecord] } },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'work-orders')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(facts.workOrders).toEqual([]);
    // One unreadable store never hides the others.
    expect(readingOf(facts.sources, 'plans')).toMatchObject({ status: 'read' });
  });

  it('records not-configured for missing optional ports and keeps the rest read', async () => {
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        plans: {
          listLanePlans: deps.plans.listLanePlans,
          listPullRequestLinks: deps.plans.listPullRequestLinks,
        },
        workOrders: deps.workOrders,
        attempts: deps.attempts,
        executionJournal: deps.executionJournal,
        merges: deps.merges,
        profiles: {} as never,
      },
      { nowIso: NOW, slotBudget: null },
    );
    for (const source of ['runs', 'declarations', 'link-conflicts', 'forge-observation', 'owner-items', 'questions', 'attention', 'review-evidence', 'project-profiles', 'brief-reads', 'installation']) {
      expect(readingOf(facts.sources, source)).toMatchObject({ status: 'not-read', reason: 'not-configured' });
    }
    expect(facts.slotBudget).toBeNull();
    for (const source of ['plans', 'work-orders', 'attempts', 'pr-links', 'merge-records', 'reservations']) {
      expect(readingOf(facts.sources, source)).toMatchObject({ status: 'read' });
    }
  });

  it('a quarantined brief-read store and an unavailable receipt read mark only their sources not-read', async () => {
    class FakeStateFileError extends Error {
      readonly name = 'StateFileUnreadableError';
    }
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        ...deps,
        briefReads: {
          list: async () => {
            throw new FakeStateFileError('brief-reads.json unreadable');
          },
        },
        receipts: {
          readReceiptsForHead: async () => ({ outcome: 'unavailable', reason: 'evidence-unreadable' }),
        },
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'brief-reads')).toMatchObject({ status: 'not-read', reason: 'quarantined' });
    expect(readingOf(facts.sources, 'review-evidence')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(readingOf(facts.sources, 'attempts')).toMatchObject({ status: 'read' });
    expect(readingOf(facts.sources, 'plans')).toMatchObject({ status: 'read' });
    expect(facts.reviewCounts).toEqual([]);
  });

  it('an unreadable attempts source makes the derived board incomplete', async () => {
    const useCase = new ReadWorkBoardUseCase({
      ...completeDeps(),
      attempts: { listAllAttempts: async () => { throw new Error('corrupt'); } },
    });
    const result = await useCase.readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    expect(result.board.complete).toBe(false);
  });

  it('an unreadable attempt store and a quarantined brief-read store mark only their sources not-read', async () => {
    class FakeStateFileError extends Error {
      readonly name = 'StateFileUnreadableError';
    }
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        ...deps,
        attempts: {
          listAllAttempts: async () => {
            throw new Error('attempt store is corrupt');
          },
        },
        briefReads: {
          list: async () => {
            throw new FakeStateFileError('brief-reads.json unreadable');
          },
        },
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'attempts')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(readingOf(facts.sources, 'brief-reads')).toMatchObject({ status: 'not-read', reason: 'quarantined' });
    // One unreadable store never hides the others, but review evidence needs the
    // attempt inventory: unreadable attempts make it not-read, never an empty read.
    expect(readingOf(facts.sources, 'plans')).toMatchObject({ status: 'read' });
    expect(readingOf(facts.sources, 'review-evidence')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(facts.reviewCounts).toEqual([]);
  });

  it('owner-items and questions non-read outcomes surface on sources', async () => {
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        ...deps,
        ownerItems: {
          readOwnerItems: async () => ({ outcome: 'not-read', reason: 'not-configured' }),
          readQuestions: async () => ({ outcome: 'not-read', reason: 'unavailable' }),
        },
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'owner-items')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
    expect(readingOf(facts.sources, 'questions')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
  });

  it('a rejected or malformed profile list marks project-profiles not-read', async () => {
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        ...deps,
        profiles: new ProjectProfileReadAdapter({
          list: async () => ({ outcome: 'rejected', reason: 'the store refused' }),
        }),
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'project-profiles')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
  });
});

describe('ReadWorkBoardUseCase', () => {
  it('derives a complete board over the same fixture', async () => {
    const briefReads = new BriefReadRepositoryAdapter();
    await briefReads.put(BRIEF_READ_RECORD);
    const useCase = new ReadWorkBoardUseCase({
      ...completeDeps(),
      briefReads,
      nowIso: () => NOW,
    });
    const result = await useCase.readWorkBoard({ slotBudget: 4 });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    expectCompleteSources(result.board.sources);
    // attention has no contract yet, so it is never a read and the board is never complete.
    expect(result.board.complete).toBe(false);
    expect(result.board.readAtIso).toBe(NOW);
    expect(result.board.lanes.some((lane) => lane.key === `${PROJECT_ID}/${PLAN_ID}/A1`)).toBe(true);
    expect(result.board.ownerItems.some((entry) => entry.id === 'item-example-1')).toBe(true);
  });

  it('refuses null, array, extra-key and throwing-getter requests', async () => {
    const useCase = new ReadWorkBoardUseCase(completeDeps());
    for (const bad of [null, [1], 'now', 42, { nowIso: NOW, extra: 1 }]) {
      const result = await useCase.readWorkBoard(bad as never);
      expect(result).toEqual({
        outcome: 'refused',
        code: 'invalid-request',
        reason: 'the request is not a plain record with only board-read keys',
      });
    }
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'nowIso', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const result = await useCase.readWorkBoard(hostile as never);
    expect(result.outcome).toBe('refused');
    expect((result as { code: string }).code).toBe('invalid-request');
  });

  describe('projectId filter', () => {
    const OTHER = 'other-project';
    const OTHER_PLAN = 'plan-b';
    const OTHER_KEY = `${OTHER}/${OTHER_PLAN}/B1`;
    const OWN_KEY = `${PROJECT_ID}/${PLAN_ID}/A1`;
    const OLD = '2026-08-01T10:00:00.000Z';

    function multiProjectDeps() {
      const base = completeDeps();
      const otherPlan: LanePlanRecord = {
        ...PLAN_RECORD,
        projectId: OTHER,
        planId: OTHER_PLAN,
        lanes: [{ ...PLAN_LANE, laneId: 'B1' }],
      };
      const items = [
        ownerItem(),
        ownerItem({
          itemId: 'item-other-gates',
          projectId: OTHER,
          blocks: [{ kind: 'lane', ref: OWN_KEY }],
        }),
        ownerItem({
          itemId: 'item-other-names',
          projectId: OTHER,
          refs: [{ kind: 'lane', planId: OTHER_PLAN, laneId: 'B1' }],
        }),
      ];
      return {
        ...base,
        plans: { ...base.plans, listLanePlans: async () => [PLAN_RECORD, otherPlan] },
        merges: {
          // The plain example-repo#7 merge is deliberately absent: it would
          // mark the kept lane done, and a done lane is no longer waiting on
          // anything, so `item-other-gates` would derive with empty
          // `gatesLanes` and the filter could no longer see it gating a kept
          // lane. old-repo#12 stays for the installation-wide hiddenByWindow.
          listMergeRecords: async () => [
            { ...MERGE_RECORD, repository: 'nowhere-repo', number: 9 },
            { ...MERGE_RECORD, repository: 'other-repo', number: 11 },
            { ...MERGE_RECORD, repository: 'old-repo', number: 12, mergedAtIso: OLD, firstSeenAtIso: OLD },
          ],
        },
        profiles: new ProjectProfileReadAdapter({
          list: (async () => ({
            outcome: 'listed' as const,
            profiles: [PROFILE_VIEW, { ...PROFILE_VIEW, projectId: OTHER, repository: 'other-repo' }],
          })) as unknown as ListProjectProfilesPort['listProjectProfiles'],
        }),
        ownerItems: {
          readOwnerItems: async () => ({ outcome: 'read' as const, readAtIso: NOW, items }),
          readQuestions: async () => ({ outcome: 'read' as const, readAtIso: NOW, questions: [question()] }),
        },
      };
    }

    async function read(projectId?: string) {
      const useCase = new ReadWorkBoardUseCase({ ...multiProjectDeps(), nowIso: () => NOW });
      const result = await useCase.readWorkBoard(projectId === undefined ? { slotBudget: 4 } : { slotBudget: 4, projectId });
      if (result.outcome !== 'read') throw new Error(`refused: ${result.reason}`);
      return result.board;
    }

    it('filters lanes and columns by projectId without altering sources honesty', async () => {
      const all = await read();
      const own = await read(PROJECT_ID);
      expect(all.lanes.map((l) => l.key)).toContain(OTHER_KEY);
      expect(own.lanes.map((l) => l.key)).toEqual([OWN_KEY]);
      const keep = new Set([OWN_KEY]);
      expect(own.columns.inFlight.keys).toEqual(all.columns.inFlight.keys.filter((k) => keep.has(k)));
      expect(own.columns.queued.keys).toEqual(all.columns.queued.keys.filter((k) => keep.has(k)));
      expect(own.columns.waiting.entries.filter((e) => e.kind === 'lane')).toEqual(
        all.columns.waiting.entries.filter((e) => e.kind === 'lane' && keep.has(e.key)),
      );
      expect(own.columns.done.entries.filter((e) => e.kind === 'lane')).toEqual(
        all.columns.done.entries.filter((e) => e.kind === 'lane' && keep.has(e.key)),
      );
      expect(own.sources).toEqual(all.sources);
      expect(own.complete).toEqual(all.complete);
      expect(own.complete).toBe(false);
      // attention is not configured for either read: the not-read reading survives the filter.
      expect(readingOf(own.sources, 'attention')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
      expect(own.readAtIso).toBe(all.readAtIso);
      expect(own.policy).toEqual(all.policy);
      expect(own.doneCutoffIso).toBe(all.doneCutoffIso);
    });

    it('keeps unattributable entries and pins the over-inclusion semantics', async () => {
      const all = await read();
      const own = await read(PROJECT_ID);
      const ids = own.ownerItems.map((e) => `${e.origin}:${e.id}`);
      expect(ids).toContain('owner-item:item-example-1');
      expect(ids).toContain('question:q-example-1');
      expect(ids).toContain('owner-item:item-other-gates');
      expect(ids).not.toContain('owner-item:item-other-names');
      expect(all.ownerItems.map((e) => e.id)).toContain('item-other-names');
      // gatesLanes / namesLanes are passed through as derived.
      for (const entry of own.ownerItems) {
        expect(entry).toEqual(all.ownerItems.find((e) => e.origin === entry.origin && e.id === entry.id));
      }
      const merges = (board: typeof own) =>
        board.columns.done.entries.flatMap((e) => (e.kind === 'unlinked-merge' ? [`${e.repository}#${e.number}:${e.projectId}`] : []));
      expect(merges(all)).toEqual(expect.arrayContaining(['nowhere-repo#9:null', `other-repo#11:${OTHER}`]));
      expect(merges(own)).toContain('nowhere-repo#9:null');
      expect(merges(own)).not.toContain(`other-repo#11:${OTHER}`);
      const keptIds = new Set(ids);
      for (const entry of own.columns.waiting.entries) {
        if (entry.kind === 'owner') expect(keptIds.has(`${entry.origin}:${entry.id}`)).toBe(true);
      }
      // hiddenByWindow stays installation-wide.
      expect(all.columns.done.hiddenByWindow).toBeGreaterThan(0);
      expect(own.columns.done.hiddenByWindow).toBe(all.columns.done.hiddenByWindow);
    });

    it('returns an empty read for a projectId matching no lanes', async () => {
      const all = await read();
      const none = await read('no-such-project');
      expect(none.lanes).toEqual([]);
      expect(none.columns.inFlight.keys).toEqual([]);
      expect(none.columns.queued.keys).toEqual([]);
      expect(none.columns.done.entries.filter((e) => e.kind === 'lane')).toEqual([]);
      expect(none.columns.waiting.entries.filter((e) => e.kind === 'lane')).toEqual([]);
      expect(none.sources).toEqual(all.sources);
      expect(none.complete).toBe(all.complete);
    });

    it('still reports unconfigured dependencies before validating projectId', async () => {
      const result = await new ReadWorkBoardUseCase().readWorkBoard({ projectId: '' });
      expect(result).toEqual({
        outcome: 'refused',
        code: 'unreadable-facts',
        reason: 'work board dependencies are not configured',
      });
    });

    it('refuses invalid, empty, and throwing-getter projectId values', async () => {
      const useCase = new ReadWorkBoardUseCase(completeDeps());
      for (const bad of [null, 7, true, {}, '', '   ']) {
        const result = await useCase.readWorkBoard({ nowIso: NOW, projectId: bad as never });
        expect(result).toEqual({ outcome: 'refused', code: 'invalid-request', reason: 'projectId is not a non-empty string' });
      }
      const undef = await useCase.readWorkBoard({ nowIso: NOW, projectId: undefined } as never);
      expect(undef).toEqual({
        outcome: 'refused',
        code: 'invalid-request',
        reason: 'the request is not a plain record with only board-read keys',
      });
      const hostile: Record<string, unknown> = {};
      Object.defineProperty(hostile, 'projectId', {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      });
      const result = await useCase.readWorkBoard(hostile as never);
      expect(result).toEqual({
        outcome: 'refused',
        code: 'invalid-request',
        reason: 'the request is not a plain record with only board-read keys',
      });
    });
  });

  it('refuses non-canonical nowIso and sinceIso', async () => {
    const useCase = new ReadWorkBoardUseCase(completeDeps());
    let result = await useCase.readWorkBoard({ nowIso: '2026-10-27T10:00Z' });
    expect(result).toEqual({ outcome: 'refused', code: 'clock', reason: 'nowIso is not a valid ISO instant' });
    result = await useCase.readWorkBoard({ nowIso: NOW, sinceIso: 'yesterday' });
    expect(result).toEqual({ outcome: 'refused', code: 'invalid-request', reason: 'sinceIso is not a valid ISO instant' });
    const brokenClock = new ReadWorkBoardUseCase({ ...completeDeps(), nowIso: () => 'not-an-instant' });
    result = await brokenClock.readWorkBoard();
    expect(result).toEqual({ outcome: 'refused', code: 'clock', reason: 'nowIso is not a valid ISO instant' });
  });

  it('refuses malformed board policy values', async () => {
    const useCase = new ReadWorkBoardUseCase(completeDeps());
    for (const policy of ['fast', 42, null, { forgeStaleMinutes: 0 }, { doneWindowDays: 1.5 }, { extra: 1 }]) {
      const result = await useCase.readWorkBoard({ nowIso: NOW, policy: policy as never });
      expect(result).toEqual({ outcome: 'refused', code: 'invalid-policy', reason: 'board policy is invalid' });
    }
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'forgeStaleMinutes', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const result = await useCase.readWorkBoard({ nowIso: NOW, policy: hostile as never });
    expect((result as { code: string }).code).toBe('invalid-policy');
  });

  it('keeps default board policy thresholds when policy is an empty object', async () => {
    const useCase = new ReadWorkBoardUseCase(completeDeps());
    const result = await useCase.readWorkBoard({ nowIso: NOW, policy: {} });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    expect(result.board.policy).toEqual(DEFAULT_BOARD_POLICY);
    expect(result.board.readAtIso).toBe(NOW);
    expect(result.board.doneCutoffIso).toBe('2026-10-13T10:00:00.000Z');
    expect(result.board.lanes.some((lane) => lane.key === `${PROJECT_ID}/${PLAN_ID}/A1`)).toBe(true);
  });

  it('refuses an invalid slotBudget', async () => {
    const useCase = new ReadWorkBoardUseCase(completeDeps());
    for (const slotBudget of [-1, 1.5, 'four']) {
      const result = await useCase.readWorkBoard({ nowIso: NOW, slotBudget: slotBudget as never });
      expect(result).toEqual({
        outcome: 'refused',
        code: 'invalid-request',
        reason: 'slotBudget is not null or a non-negative integer',
      });
    }
  });

  it('maps deriveWorkBoard failures to typed refusals', async () => {
    // An unreadable-facts derivation is hard to reach through valid stores, so
    // the other three reasons are exercised through the use case's own
    // validation paths and the domain result mapping is exercised here with a
    // hostile policy value that passes the use case but not the domain.
    const useCase = new ReadWorkBoardUseCase({ ...completeDeps(), nowIso: () => NOW });
    const result = await useCase.readWorkBoard({ policy: { forgeStaleMinutes: 2000 } as never });
    expect(result).toEqual({ outcome: 'refused', code: 'invalid-policy', reason: 'board policy is invalid' });
    expect((result as { code?: string }).code).toBeDefined();
  });

  describe('an old forge reading', () => {
    const REPOSITORY = 'example-org/example-repo';
    const AT_LIMIT = '2026-10-27T09:45:00.000Z';
    const OLD = '2026-10-27T09:44:59.999Z';

    /** The forge readings of the board, and the linked pull request as its card shows it. */
    async function forgeReadings(
      profiles: unknown,
      observation: { readonly readAtIso: string; readonly outcome?: 'read' | 'unavailable' },
    ) {
      const useCase = new ReadWorkBoardUseCase({
        ...completeDeps(),
        plans: {
          ...completeDeps().plans,
          listPullRequestLinks: async () => [{ ...LINK_RECORD, repository: REPOSITORY }],
        },
        profiles: new ProjectProfileReadAdapter({
          list: (async () => profiles) as unknown as ListProjectProfilesPort['listProjectProfiles'],
        }),
        forgeObservations: async () => [{ ...FORGE_OBSERVATION, repository: REPOSITORY, ...observation }],
        nowIso: () => NOW,
      });
      const result = await useCase.readWorkBoard({ slotBudget: 4 });
      if (result.outcome !== 'read') throw new Error(result.reason);
      const { sources, complete, lanes } = result.board;
      expect(complete).toBe(sources.every(({ status }) => status === 'read'));
      const card = lanes.find((lane) => lane.key === `${PROJECT_ID}/${PLAN_ID}/A1`);
      return {
        forge: sources
          .filter(({ source }) => source === 'forge-observation')
          .map(({ repository, readAtIso, status }) => [repository, readAtIso, status]),
        pullRequest: card?.pullRequests.map(({ asOfIso, stale }) => [asOfIso, stale]),
      };
    }

    const listed = (...repositories: string[]) => ({
      outcome: 'listed',
      profiles: repositories.map((repository) => ({ ...PROFILE_VIEW, repository })),
    });

    it('leaves the board when no active project has its repository, and the card keeps its old pull request', async () => {
      for (const profiles of [listed(), listed('example-org/other-repo')]) {
        expect(await forgeReadings(profiles, { readAtIso: OLD })).toEqual({ forge: [], pullRequest: [[OLD, true]] });
        expect((await forgeReadings(profiles, { readAtIso: OLD, outcome: 'unavailable' })).forge).toEqual([]);
        expect((await forgeReadings(profiles, { readAtIso: AT_LIMIT })).forge).toEqual([[REPOSITORY, AT_LIMIT, 'read']]);
      }
    });

    it('stays on the board while an active project has its repository, however its address is written', async () => {
      for (const address of [
        REPOSITORY,
        'Example-Org/Example-Repo',
        `github.com/${REPOSITORY}`,
        `https://github.com/${REPOSITORY}.git`,
      ]) {
        const { forge } = await forgeReadings(listed('example-org/other-repo', address), { readAtIso: OLD });
        expect(forge, address).toEqual([[REPOSITORY, OLD, 'read']]);
      }
    });

    it('stays on the board when the active projects could not be read', async () => {
      const { forge } = await forgeReadings({ outcome: 'rejected', reason: 'no list' }, { readAtIso: OLD });
      expect(forge).toEqual([[REPOSITORY, OLD, 'read']]);
    });
  });

  it('keeps complete false and the lane visible when a source is not read', async () => {
    const useCase = new ReadWorkBoardUseCase({ ...completeDeps(), nowIso: () => NOW });
    const result = await useCase.readWorkBoard({ slotBudget: 4 });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    // every other source is wired; attention has no contract yet and stays not-read.
    expect(result.board.complete).toBe(false);
    expect(readingOf(result.board.sources, 'attention')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
    expect(result.board.lanes.some((lane) => lane.key === `${PROJECT_ID}/${PLAN_ID}/A1`)).toBe(true);
    const minimal = new ReadWorkBoardUseCase({
      plans: completeDeps().plans,
      workOrders: completeDeps().workOrders,
      attempts: completeDeps().attempts,
      executionJournal: completeDeps().executionJournal,
      merges: completeDeps().merges,
      profiles: new ProjectProfileReadAdapter(),
      nowIso: () => NOW,
    });
    const minimalResult = await minimal.readWorkBoard({});
    expect(minimalResult.outcome).toBe('read');
    if (minimalResult.outcome !== 'read') return;
    expect(minimalResult.board.complete).toBe(false);
  });

  it('accepts no forge reads in its dependencies', async () => {
    const deps = completeDeps() as Record<string, unknown>;
    expect('forgeRead' in deps).toBe(false);
    expect('forge' in deps).toBe(false);
    // Without the injected observation reader the board has no forge facts and says so.
    const withoutForge: ReturnType<typeof completeDeps> = { ...completeDeps(), forgeObservations: undefined as never };
    delete (withoutForge as { forgeObservations?: unknown }).forgeObservations;
    const facts = await gatherBoardFacts(withoutForge, { nowIso: NOW, slotBudget: 4 });
    expect(facts.forgeObservations).toEqual([]);
    expect(readingOf(facts.sources, 'forge-observation')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
  });

  it('takes the run seat and model from the newest attempt whatever the list order', async () => {
    const older = { ...ATTEMPT_RECORD, id: 'att-old', createdAtIso: '2026-10-26T09:00:00.000Z', seatSelection: { ...ATTEMPT_RECORD.seatSelection, model: 'model-old' } } as AttemptRecord;
    const newer = { ...ATTEMPT_RECORD, id: 'att-new', kind: 'fix' as const, fixNumber: 1, createdAtIso: '2026-10-27T09:00:00.000Z', seatSelection: { ...ATTEMPT_RECORD.seatSelection, model: 'model-new' } } as AttemptRecord;
    for (const order of [[newer, older], [older, newer]]) {
      const facts = await gatherBoardFacts(
        { ...completeDeps(), attempts: { listAllAttempts: async () => order } },
        { nowIso: NOW, slotBudget: 4 },
      );
      expect(facts.runs[0]?.model).toBe('model-new');
    }
  });

  it('maps a planless link and conflict to the real work-order id and drops one with no work order', async () => {
    const planless = { ...LINK_RECORD, planId: null, laneId: 'A1' } as PullRequestLinkRecord;
    const orphan = { ...LINK_RECORD, number: 8, planId: null, laneId: 'no-such-lane' } as PullRequestLinkRecord;
    const facts = await gatherBoardFacts(
      { ...completeDeps(), plans: { ...completeDeps().plans, listPullRequestLinks: async () => [planless, orphan] } },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(facts.links).toEqual([
      { repository: 'example-repo', number: 7, lane: { kind: 'work-order', projectId: PROJECT_ID, workOrderId: 'wo-1' }, linkedAtIso: NOW },
    ]);
  });

  it('leaves a planless link unlinked when two work orders share its laneId', async () => {
    const planless = { ...LINK_RECORD, planId: null, laneId: 'A1' } as PullRequestLinkRecord;
    const second = { ...WORK_ORDER_RECORD, id: 'wo-1b' } as WorkOrderRecord;
    for (const order of [[WORK_ORDER_RECORD, second], [second, WORK_ORDER_RECORD]]) {
      const facts = await gatherBoardFacts(
        {
          ...completeDeps(),
          workOrders: { listWorkOrdersByProject: async () => order },
          plans: { ...completeDeps().plans, listPullRequestLinks: async () => [planless], listPullRequestLinkConflicts: async () => [] },
        },
        { nowIso: NOW, slotBudget: 4 },
      );
      expect(facts.links).toEqual([]);
    }
  });

  it('a throwing attention reader is not-read unavailable', async () => {
    const facts = await gatherBoardFacts(
      { ...completeDeps(), attention: async () => { throw new Error('boom'); } },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'attention')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
  });

  it('reads work board cleanly with more than 8192 stored attempts', async () => {
    // No links, runs or declarations are configured for lane A1, so the last
    // of the 9,000 attempts is the lane's only starter: the card shows as
    // started and in flight only when every attempt survived the gather.
    const deps = completeDeps();
    const useCase = new ReadWorkBoardUseCase({
      ...deps,
      plans: { ...deps.plans, listPullRequestLinks: async () => [] },
      attempts: { listAllAttempts: async () => attemptsWhereLastNames(9000, 'wo-1') },
      runs: { list: async () => [] },
      declarations: { list: async () => [] },
      merges: { listMergeRecords: async () => [] },
      nowIso: () => NOW,
    });
    const result = await useCase.readWorkBoard({ slotBudget: 4 });
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') return;
    expect(readingOf(result.board.sources, 'attempts').status).toBe('read');
    const card = result.board.lanes.find((lane) => lane.key === `${PROJECT_ID}/${PLAN_ID}/A1`);
    expect(card, 'expected the lane card of A1').toBeDefined();
    expect(card?.started).toBe(true);
    expect(card?.placement).toBe('in-flight');
    expect(card?.workOrderIds).toEqual(['wo-1']);
  }, 30_000);
});

describe('ReadWorkBoardUseCase over a long question history', () => {
  const LANE = `${PROJECT_ID}/${PLAN_ID}/A1`;

  function record(questionId: string, state: string, answer: unknown): Record<string, unknown> {
    return { questionId, title: 'Question title', state, askedAt: EARLIER, blocks: [{ kind: 'lane', ref: LANE }], answer };
  }

  it('closes rejected questions and keeps expired ones gating their lane', async () => {
    const accepted = { shape: 'accept', optionId: 'opt-1', text: null };
    const records = [
      ...Array.from({ length: 300 }, (_, index) => record(`q-closed-${index}`, 'answered', accepted)),
      record('q-referenced-closed', 'acknowledged', accepted),
      record('q-rejected', 'rejected', { shape: 'reject', optionId: null, text: null }),
      record('q-expired', 'expired', null),
    ];
    const item = ownerItem({ refs: [{ kind: 'question', id: 'q-referenced-closed' }] });
    const useCase = new ReadWorkBoardUseCase({
      ...completeDeps(),
      merges: { listMergeRecords: async () => [] },
      ownerItems: new OwnerItemsReadAdapter(
        {
          listOwnerItems: (async () => ({
            outcome: 'listed',
            items: [{ item, revision: 1, gating: false, gatedBlocks: [] }],
            truncated: false,
          })) as never,
          listOwnerQuestions: (async () => ({ questions: records, page: { outcome: 'page', nextBefore: null } })) as never,
        },
        () => NOW,
      ),
      nowIso: () => NOW,
    });
    const result = await useCase.readWorkBoard({ slotBudget: 4 });
    if (result.outcome !== 'read') throw new Error(`refused: ${result.reason}`);
    expect(readingOf(result.board.sources, 'questions').status).toBe('read');
    const questionEntries = result.board.ownerItems.filter((entry) => entry.origin === 'question');
    expect(questionEntries.map((entry) => entry.id)).toEqual(['q-expired']);
    expect(questionEntries.map((entry) => entry.gatesLanes)).toEqual([[LANE]]);
  });
});

describe('BriefReadRepositoryAdapter.list', () => {
  it('answers a copy of the in-memory records and never an empty read for a quarantined store', async () => {
    const adapter = new BriefReadRepositoryAdapter();
    await adapter.put(BRIEF_READ_RECORD);
    const listed = await adapter.list();
    expect(listed).toHaveLength(1);
    const copy = [...listed];
    copy.pop();
    expect(await adapter.list()).toHaveLength(1);

    // A corrupt store file is quarantined: the list throws, twice, never an empty list.
    const stateDir = '/tmp/opencode/wb6-brief-reads-test';
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, 'brief-reads.json'), 'not json at all', 'utf8');
    const quarantine = new BriefReadRepositoryAdapter({ stateDir });
    await expect(quarantine.list()).rejects.toThrow();
    await expect(quarantine.list()).rejects.toThrow();
  });

  it('a throwing clock is the typed clock refusal, never a throw', async () => {
    const useCase = new ReadWorkBoardUseCase({ ...completeDeps(), nowIso: () => { throw new Error('boom'); } });
    expect(await useCase.readWorkBoard({})).toEqual({ outcome: 'refused', code: 'clock', reason: 'nowIso is not a valid ISO instant' });
  });

  it('malformed owner items, questions and forge observations mark their source not-read', async () => {
    const deps = completeDeps();
    const facts = await gatherBoardFacts(
      {
        ...deps,
        ownerItems: {
          readOwnerItems: async () => ({ outcome: 'read', readAtIso: NOW, items: [{ itemId: 1 }] as never }),
          readQuestions: async () => ({ outcome: 'read', readAtIso: NOW, questions: [{ questionId: 'q' }] as never }),
        },
        forgeObservations: async () => [{ projectId: 'p', repository: 'r', readAtIso: NOW, outcome: 'bogus', pullRequests: [] }] as never,
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'owner-items')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(readingOf(facts.sources, 'questions')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(readingOf(facts.sources, 'forge-observation')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(facts.ownerItems).toEqual([]);
    expect(facts.forgeObservations).toEqual([]);
  });

  it('an adapter whose delegate has no list reports project-profiles not-configured', async () => {
    const facts = await gatherBoardFacts(
      { ...completeDeps(), profiles: new ProjectProfileReadAdapter({}) },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'project-profiles')).toMatchObject({ status: 'not-read', reason: 'not-configured' });
  });

  it('an unknown owner-item outcome or reason is unavailable, and no dependencies is a typed refusal', async () => {
    const facts = await gatherBoardFacts(
      {
        ...completeDeps(),
        ownerItems: {
          readOwnerItems: async () => ({ outcome: 'bogus' }) as never,
          readQuestions: async () => ({ outcome: 'not-read', reason: 'made-up' }) as never,
        },
      },
      { nowIso: NOW, slotBudget: 4 },
    );
    expect(readingOf(facts.sources, 'owner-items')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(readingOf(facts.sources, 'questions')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
    expect(await new ReadWorkBoardUseCase().readWorkBoard()).toMatchObject({ outcome: 'refused', code: 'unreadable-facts' });
  });
});

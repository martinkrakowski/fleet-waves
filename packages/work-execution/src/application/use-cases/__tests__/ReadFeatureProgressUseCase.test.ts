/**
 * Tests for the feature-progress read: the request boundary, the project
 * filter, and the honest rows derived from the gathered board facts. The use
 * case and its public constants are imported through the package root.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  BOARD_SOURCES,
  FEATURE_PROGRESS_REQUIRED_SOURCES,
  READ_FEATURE_PROGRESS_MAX_PROJECTS,
  ReadFeatureProgressUseCase,
  deriveWorkBoard,
  gatherBoardFacts,
  scopeFeatureProgressFacts,
  type BoardOwnerItemFact,
  type BoardQuestionFact,
  type LanePlanRecord,
  type MergeRecordRecord,
  type ProjectProfileView,
  type PullRequestLinkRecord,
  type ReadFeatureProgressDependencies,
  type ReadFeatureProgressResult,
  type SourceReading,
  type WorkOrderRecord,
} from '@fleet/work-execution';

const NOW = '2026-12-28T10:00:00.000Z';
const EARLIER = '2026-12-27T10:00:00.000Z';
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';
const PLAN_A = 'plan-a';
const PLAN_B = 'plan-b';
const REPO_A = 'example-org/repository-a';
const REPO_B = 'example-org/repository-b';
const SHARED_REPO = 'example-org/shared-repository';

const INVALID_REQUEST: ReadFeatureProgressResult = {
  outcome: 'rejected',
  reason: 'invalid-request',
};

interface FixtureOptions {
  readonly profiles?: readonly ProjectProfileView[];
  readonly plans?: readonly LanePlanRecord[];
  readonly links?: readonly PullRequestLinkRecord[];
  readonly merges?: readonly MergeRecordRecord[];
  readonly workOrders?: readonly WorkOrderRecord[];
  readonly ownerItems?: readonly BoardOwnerItemFact[];
  readonly questions?: readonly BoardQuestionFact[];
  readonly failDeclarations?: boolean;
  readonly omitDeclarations?: boolean;
  readonly isProxy?: (value: unknown) => boolean;
}

/** A plan lane; `after` names the predecessors the lane waits for. */
function planLane(
  laneId: string,
  after: LanePlanRecord['lanes'][number]['after'] = [],
  aliases: readonly string[] = [],
): LanePlanRecord['lanes'][number] {
  return {
    laneId,
    aliases: [...aliases],
    scope: 'scope-' + laneId,
    packages: [],
    sharedFiles: [],
    tier: 2,
    after,
    decisions: [],
    status: 'planned',
    brief: null,
    mergedPr: null,
    rollupOf: false,
  };
}

function plan(
  projectId: string,
  planId: string,
  featureSet: { readonly id: string; readonly title: string } | null | undefined,
  laneIds: readonly string[],
  lanes?: readonly LanePlanRecord['lanes'][number][],
): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: 'a'.repeat(64),
    doc: planId + '.md',
    ...(featureSet === undefined ? {} : { featureSet }),
    lanes: lanes ?? laneIds.map((laneId) => planLane(laneId)),
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: EARLIER,
  };
}

function profile(projectId: string, repository: string): ProjectProfileView {
  return {
    projectId,
    status: 'active',
    repository,
    clones: {},
    gateProcedures: [],
    revision: 1,
    maxConcurrentLanes: 4,
  };
}

function merge(repository: string, number: number): MergeRecordRecord {
  return {
    schemaVersion: 1,
    repository,
    number,
    headSha: String(number).padStart(40, '0'),
    mergedAtIso: EARLIER,
    firstSeenAtIso: EARLIER,
    source: 'forge-observation',
    merger: 'unknown',
  };
}

function link(
  repository: string,
  number: number,
  projectId: string,
  planId: string,
  laneId: string,
): PullRequestLinkRecord {
  return {
    version: 1,
    repository,
    number,
    projectId,
    planId,
    laneId,
    source: 'run',
    linkedAtIso: EARLIER,
  };
}

function fixture(options: FixtureOptions = {}): {
  readonly deps: ReadFeatureProgressDependencies;
  readonly reads: { count: number };
} {
  const reads = { count: 0 };
  const track = <T>(value: T): T => {
    reads.count += 1;
    return value;
  };
  const deps: ReadFeatureProgressDependencies = {
    plans: {
      listLanePlans: async () => track(options.plans ?? []),
      listPullRequestLinks: async () => track(options.links ?? []),
      listPullRequestLinkConflicts: async () => track([]),
    },
    workOrders: {
      listWorkOrdersByProject: async () => track(options.workOrders ?? []),
    },
    attempts: {
      listAllAttempts: async () => track([]),
    },
    executionJournal: {
      listActiveReservations: async () => track([]),
    },
    merges: {
      listMergeRecords: async () => track(options.merges ?? []),
    },
    profiles: {
      readProjectProfile: async () => null,
      listActiveProfiles: async () => track(options.profiles ?? []),
    },
    runs: {
      list: async () => track([]),
    },
    runStates: async () => ({ state: 'running', updatedAtIso: NOW }),
    ...(options.omitDeclarations === true
      ? {}
      : {
          declarations: {
            list: async () => {
              reads.count += 1;
              if (options.failDeclarations === true) {
                throw new Error('declarations are unreadable');
              }
              return [];
            },
          },
        }),
    ownerItems: {
      readOwnerItems: async () => ({
        outcome: 'read' as const,
        readAtIso: NOW,
        items: track(options.ownerItems ?? []),
      }),
      readQuestions: async () => ({
        outcome: 'read' as const,
        readAtIso: NOW,
        questions: track(options.questions ?? []),
      }),
    },
    isProxy: options.isProxy ?? types.isProxy,
  };
  return { deps, reads };
}

async function readProgress(
  deps: ReadFeatureProgressDependencies,
  projectIds: readonly string[],
) {
  const result = await new ReadFeatureProgressUseCase(deps).readFeatureProgress({
    nowIso: NOW,
    projectIds,
  });
  if (result.outcome !== 'read') {
    throw new Error('unexpected rejection: ' + result.reason);
  }
  return result.progress;
}

function sourceReading(progress: { readonly sources: readonly SourceReading[] }, source: string): SourceReading {
  const reading = progress.sources.find((entry) => entry.source === source);
  expect(reading, 'expected a reading for ' + source).toBeDefined();
  return reading as SourceReading;
}

/** A work order of a plan lane; `state` is the board's own state of it. */
function workOrder(
  id: string,
  projectId: string,
  planId: string,
  laneId: string,
  state: WorkOrderRecord['state'],
): WorkOrderRecord {
  return {
    id,
    projectId,
    taskId: 'task-' + id,
    laneId,
    repository: 'example-org/repository',
    baseCommit: 'b'.repeat(40),
    ownedPaths: ['src/a.ts'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: EARLIER,
    updatedAtIso: NOW,
    planRef: { projectId, planId, laneId },
  };
}

/**
 * The board of the requested projects, scoped as the use case scopes it: the
 * wait guards of a lane say what it waits for.
 */
async function scopedBoard(
  deps: ReadFeatureProgressDependencies,
  projectIds: readonly string[],
) {
  const facts = await gatherBoardFacts(deps, { nowIso: NOW, slotBudget: null });
  const scoped = scopeFeatureProgressFacts(facts, new Set(projectIds));
  const board = deriveWorkBoard(scoped, NOW);
  if (!board.ok) {
    throw new Error('unexpected board refusal: ' + board.reason);
  }
  return board.board;
}

/** The dependency guards of a card: the rows that say what the lane waits for. */
function dependencyGuards(
  card: { readonly waitsOn: readonly { readonly reason: string; readonly state: string }[] } | undefined,
): { readonly reason: string; readonly state: string }[] {
  return (card?.waitsOn ?? [])
    .filter((row) => row.reason === 'after-not-done' || row.reason === 'after-unresolved')
    .map((row) => ({ reason: row.reason, state: row.state }));
}

describe('ReadFeatureProgressUseCase', () => {
  it('throws when the use case is not wired', async () => {
    const useCase = new ReadFeatureProgressUseCase();
    await expect(useCase.readFeatureProgress({ nowIso: NOW, projectIds: [] })).rejects.toThrow(
      'Not implemented: ReadFeatureProgressUseCase',
    );
    await expect(useCase.execute({ nowIso: NOW, projectIds: [] })).rejects.toThrow(
      'Not implemented: ReadFeatureProgressUseCase',
    );
  });

  it('rejects an invalid request', async () => {
    const { deps, reads } = fixture({ profiles: [profile(PROJECT_A, REPO_A)] });
    const useCase = new ReadFeatureProgressUseCase(deps);
    let getterRuns = 0;
    const hostile = { projectIds: [] };
    Object.defineProperty(hostile, 'nowIso', {
      enumerable: true,
      configurable: true,
      get() {
        getterRuns += 1;
        throw new Error('the getter must not run');
      },
    });
    const sparse: string[] = [PROJECT_A];
    sparse.length = 2;
    const revoked = Proxy.revocable({ nowIso: NOW, projectIds: [] }, {});
    revoked.revoke();
    const pollutedKeys = ['__proto__', 'constructor', 'prototype'].map((name) => {
      const record: Record<string, unknown> = { nowIso: NOW, projectIds: [] };
      Object.defineProperty(record, name, {
        value: 'polluted',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return record;
    });
    const requests: readonly unknown[] = [
      null,
      undefined,
      { nowIso: NOW },
      { projectIds: [] },
      { nowIso: NOW, projectIds: 5 },
      { nowIso: NOW, projectIds: sparse },
      { nowIso: 42, projectIds: [] },
      { nowIso: NOW, projectIds: [42] },
      { nowIso: 'not-a-time', projectIds: [] },
      { nowIso: NOW, projectIds: [], extra: true },
      hostile,
      new Proxy({ nowIso: NOW, projectIds: [PROJECT_A] }, {}),
      revoked.proxy,
      { nowIso: NOW, projectIds: { 0: PROJECT_A, length: 2 ** 32 } },
      { nowIso: NOW, projectIds: ['__proto__'] },
      { nowIso: NOW, projectIds: ['constructor'] },
      { nowIso: NOW, projectIds: ['prototype'] },
      { nowIso: NOW, projectIds: ['bad/id'] },
      { nowIso: NOW, projectIds: ['project-a\n'] },
      { nowIso: NOW, projectIds: [''] },
      { nowIso: NOW, projectIds: ['x'.repeat(129)] },
      ...pollutedKeys,
    ];

    for (const request of requests) {
      expect(await useCase.readFeatureProgress(request as never)).toEqual(INVALID_REQUEST);
    }
    expect(getterRuns).toBe(0);
    expect(reads.count).toBe(0);

    const valid = await useCase.readFeatureProgress({ nowIso: NOW, projectIds: [PROJECT_A] });
    expect(valid.outcome).toBe('read');
    expect(reads.count).toBeGreaterThan(0);
  });

  it('accepts the maximum number of project ids', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A)],
      plans: [plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1'])],
    });
    const projectIds = [
      PROJECT_A,
      ...Array.from(
        { length: READ_FEATURE_PROGRESS_MAX_PROJECTS - 1 },
        (_, index) => 'project-' + String(index),
      ),
    ];
    const progress = await readProgress(deps, projectIds);
    expect(progress.readAtIso).toBe(NOW);
    expect(progress.complete).toBe(true);
    expect(progress.featureSets).toHaveLength(1);
    expect(progress.featureSets[0]).toMatchObject({
      featureSetId: 'alpha',
      status: 'ready',
      counts: {
        merged: 0,
        inFlight: 0,
        parked: 0,
        queued: 1,
        excluded: 0,
        rollup: 0,
        totalCounted: 1,
      },
      planIds: [PROJECT_A + '/' + PLAN_A],
    });
  });

  it('rejects an oversized project list before reading it', async () => {
    const { deps, reads } = fixture();
    const projectIds = new Array<string>(100_000).fill(PROJECT_A);
    for (const ids of [
      projectIds,
      Array.from({ length: READ_FEATURE_PROGRESS_MAX_PROJECTS + 1 }, (_, index) => 'project-' + String(index)),
    ]) {
      const result = await new ReadFeatureProgressUseCase(deps).readFeatureProgress({
        nowIso: NOW,
        projectIds: ids,
      });
      expect(result).toEqual(INVALID_REQUEST);
    }
    expect(reads.count).toBe(0);
  });

  it('rejects with the derivation\'s reason', async () => {
    const isProxy = (value: unknown): boolean =>
      typeof value === 'object' &&
      value !== null &&
      Object.hasOwn(value, 'sources') &&
      Object.hasOwn(value, 'slotBudget');
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A)],
      plans: [plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1'])],
      isProxy,
    });
    const result = await new ReadFeatureProgressUseCase(deps).readFeatureProgress({
      nowIso: NOW,
      projectIds: [PROJECT_A],
    });
    expect(result).toEqual({ outcome: 'rejected', reason: 'hostile-facts' });
  });

  it('reads all required sources across two projects', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1']),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
    });
    const progress = await readProgress(deps, [PROJECT_A, PROJECT_B, PROJECT_A]);
    expect(progress.readAtIso).toBe(NOW);
    expect(progress.complete).toBe(true);
    for (const source of FEATURE_PROGRESS_REQUIRED_SOURCES) {
      expect(sourceReading(progress, source).status).toBe('read');
    }
    expect(progress.featureSets.map((row) => row.featureSetId)).toEqual(['alpha', 'beta']);
    expect(progress.featureSets.map((row) => row.counts?.totalCounted)).toEqual([1, 1]);
  });

  it('shows an Ungrouped row and a no-units row', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1']),
        plan(PROJECT_A, 'empty-plan', { id: 'empty', title: 'Empty' }, []),
        plan(PROJECT_A, 'ungrouped-plan', undefined, ['U1']),
      ],
    });
    const progress = await readProgress(deps, [PROJECT_A]);
    expect(progress.featureSets.map((row) => row.featureSetId)).toEqual(['alpha', 'empty', null]);
    expect(progress.featureSets[1]).toMatchObject({
      title: 'Empty',
      status: 'no-units',
      percentDone: null,
      counts: {
        merged: 0,
        inFlight: 0,
        parked: 0,
        queued: 0,
        excluded: 0,
        rollup: 0,
        totalCounted: 0,
      },
    });
    expect(progress.featureSets[2]).toMatchObject({
      featureSetId: null,
      title: 'Ungrouped',
      status: 'ready',
      counts: {
        merged: 0,
        inFlight: 0,
        parked: 0,
        queued: 1,
        excluded: 0,
        rollup: 0,
        totalCounted: 1,
      },
    });
  });

  it('shows no percentage when a required source fails', async () => {
    const cases = [
      {
        deps: fixture({
          profiles: [profile(PROJECT_A, REPO_A)],
          plans: [plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1'])],
          failDeclarations: true,
        }).deps,
        reason: 'unavailable',
      },
      {
        deps: fixture({
          profiles: [profile(PROJECT_A, REPO_A)],
          plans: [plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1'])],
          omitDeclarations: true,
        }).deps,
        reason: 'not-configured',
      },
    ];
    for (const testCase of cases) {
      const progress = await readProgress(testCase.deps, [PROJECT_A]);
      const reading = {
        source: 'declarations',
        repository: null,
        readAtIso: null,
        status: 'not-read',
        reason: testCase.reason,
      };
      expect(sourceReading(progress, 'declarations')).toEqual(reading);
      expect(progress.featureSets).toHaveLength(1);
      expect(progress.featureSets[0]).toMatchObject({
        status: 'not-read',
        percentDone: null,
        counts: null,
        unlinkedMergedCount: null,
      });
      expect(progress.featureSets[0].notRead).toEqual([reading]);
    }
  });

  it('leaves out the second project\'s plans and units', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2']),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1', 'B2', 'B3']),
      ],
    });
    const progress = await readProgress(deps, [PROJECT_A]);
    expect(progress.featureSets).toEqual([
      {
        featureSetId: 'alpha',
        title: 'Alpha',
        status: 'ready',
        percentDone: 0,
        counts: {
          merged: 0,
          inFlight: 0,
          parked: 0,
          queued: 2,
          excluded: 0,
          rollup: 0,
          totalCounted: 2,
        },
        unlinkedMergedCount: 0,
        planIds: [PROJECT_A + '/' + PLAN_A],
        notRead: [],
      },
    ]);
  });

  it('reads no project\'s rows for an empty project list', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1']),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
    });
    const progress = await readProgress(deps, []);
    expect(progress.featureSets).toEqual([]);
    expect(progress.complete).toBe(true);
    expect(progress.sources.map((reading) => reading.source)).toEqual(BOARD_SOURCES);
  });

  it('counts a lane as parked when another project\'s owner item blocks it', async () => {
    const ownerItem: BoardOwnerItemFact = {
      itemId: 'owner-item-b',
      projectId: PROJECT_B,
      kind: 'decision',
      subject: 'A decision for another project',
      refs: [],
      blocks: [{ kind: 'lane', ref: PROJECT_A + '/' + PLAN_A + '/A1' }],
      createdAtIso: EARLIER,
      state: 'open',
    };
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1'])],
      ownerItems: [ownerItem],
    });
    const progress = await readProgress(deps, [PROJECT_A]);
    expect(progress.featureSets).toHaveLength(1);
    expect(progress.featureSets[0].counts).toEqual({
      merged: 0,
      inFlight: 0,
      parked: 1,
      queued: 0,
      excluded: 0,
      rollup: 0,
      totalCounted: 1,
    });
    expect(progress.featureSets[0].percentDone).toBe(0);
  });

  it('does not count another project\'s linked merge in a shared repository as unlinked', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, SHARED_REPO), profile(PROJECT_B, SHARED_REPO)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1']),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
      links: [link(SHARED_REPO, 2, PROJECT_B, PLAN_B, 'B1')],
      merges: [merge(SHARED_REPO, 2), merge(SHARED_REPO, 3)],
    });
    const progress = await readProgress(deps, [PROJECT_A]);
    expect(progress.featureSets).toHaveLength(1);
    expect(progress.featureSets[0].planIds).toEqual([PROJECT_A + '/' + PLAN_A]);
    expect(progress.featureSets[0].unlinkedMergedCount).toBe(1);
  });

  it('reads a requested lane whose predecessor in another project merged as queued', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2'], [
          planLane('A1'),
          planLane('A2', [{ projectId: PROJECT_B, planId: PLAN_B, laneId: 'B1' }]),
        ]),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
      links: [link(REPO_B, 1, PROJECT_B, PLAN_B, 'B1')],
      merges: [merge(REPO_B, 1)],
    });
    const progress = await readProgress(deps, [PROJECT_A]);
    expect(progress.featureSets.map((row) => row.featureSetId)).toEqual(['alpha']);
    expect(progress.featureSets[0]).toMatchObject({
      planIds: [PROJECT_A + '/' + PLAN_A],
      counts: {
        merged: 0,
        inFlight: 0,
        parked: 0,
        queued: 2,
        excluded: 0,
        rollup: 0,
        totalCounted: 2,
      },
    });
  });

  it('does not read a merged predecessor in another project as an unresolved dependency', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2'], [
          planLane('A1'),
          planLane('A2', [{ projectId: PROJECT_B, planId: PLAN_B, laneId: 'B1' }]),
        ]),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
      links: [link(REPO_B, 1, PROJECT_B, PLAN_B, 'B1')],
      merges: [merge(REPO_B, 1)],
    });
    const board = await scopedBoard(deps, [PROJECT_A]);
    const card = board.lanes.find((lane) => lane.key === PROJECT_A + '/' + PLAN_A + '/A2');
    expect(card?.placement).toBe('queued');
    expect(dependencyGuards(card)).toEqual([]);
  });

  it('does not read a predecessor in another project recorded as merged as an unresolved dependency', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2'], [
          planLane('A1'),
          planLane('A2', [{ projectId: PROJECT_B, planId: PLAN_B, laneId: 'B1' }]),
        ]),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
      workOrders: [workOrder('wo-b1', PROJECT_B, PLAN_B, 'B1', 'merged')],
    });
    const board = await scopedBoard(deps, [PROJECT_A]);
    const card = board.lanes.find((lane) => lane.key === PROJECT_A + '/' + PLAN_A + '/A2');
    expect(dependencyGuards(card)).toEqual([]);
  });

  it('does not read a merged predecessor named by an alias in another project as an unresolved dependency', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2'], [
          planLane('A1'),
          planLane('A2', [{ projectId: PROJECT_B, planId: PLAN_B, laneId: 'B1-old' }]),
        ]),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, [], [planLane('B1', [], ['B1-old'])]),
      ],
      links: [link(REPO_B, 1, PROJECT_B, PLAN_B, 'B1')],
      merges: [merge(REPO_B, 1)],
    });
    const board = await scopedBoard(deps, [PROJECT_A]);
    const card = board.lanes.find((lane) => lane.key === PROJECT_A + '/' + PLAN_A + '/A2');
    expect(dependencyGuards(card)).toEqual([]);
  });

  it('reads a predecessor in another project that has not merged as an unresolved dependency', async () => {
    const { deps } = fixture({
      profiles: [profile(PROJECT_A, REPO_A), profile(PROJECT_B, REPO_B)],
      plans: [
        plan(PROJECT_A, PLAN_A, { id: 'alpha', title: 'Alpha' }, ['A1', 'A2'], [
          planLane('A1'),
          planLane('A2', [{ projectId: PROJECT_B, planId: PLAN_B, laneId: 'B1' }]),
        ]),
        plan(PROJECT_B, PLAN_B, { id: 'beta', title: 'Beta' }, ['B1']),
      ],
    });
    const board = await scopedBoard(deps, [PROJECT_A]);
    const card = board.lanes.find((lane) => lane.key === PROJECT_A + '/' + PLAN_A + '/A2');
    expect(dependencyGuards(card)).toEqual([{ reason: 'after-unresolved', state: 'blocked' }]);
  });
});

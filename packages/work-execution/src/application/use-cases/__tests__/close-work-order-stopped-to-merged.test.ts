/**
 * PREREQ-1: an explicit operator close may move a stopped prerequisite to
 * merged only when a merged pull request proves the work order. Every refusal
 * leaves the order stopped and saves nothing.
 */
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { ContainsCommitRequest, ContainsCommitResult } from '../../ports/out/ForgeAncestryPort.out-port.js';
import type {
  PullRequestSnapshot,
  ReadBaseBranchCiStateResult,
  ReadPullRequestChangedFilesResult,
  ReadPullRequestResult,
} from '../../ports/out/ForgeReadPort.out-port.js';
import { LaneRunAdmissionAdapter } from '../../../infrastructure/adapters/LaneRunAdmissionAdapter.adapter.js';
import {
  CloseWorkOrderUseCase,
  type CloseWorkOrderDependencies,
  type CloseWorkOrderOutcome,
} from '../CloseWorkOrderUseCase.use-case.js';

const NOW = '2026-12-19T00:00:00.000Z';
const CREATED = '2026-12-18T00:00:00.000Z';
const WORK_ORDER_ID = 'wo-fleet-v2-prereq-1-1219j';
const DEPENDENT_ID = 'wo-fleet-v2-dependent-1';
const PROJECT_ID = 'fleet-v2';
const REPOSITORY = 'github.com/example-owner/example-repo';
const OWNED_PATH = 'packages/work-execution/src/application/use-cases/CloseWorkOrderUseCase.use-case.ts';
const PR_NUMBER = 42;
const HEAD_SHA = 'd'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const BASE_SHA = 'e'.repeat(40);
const OTHER_SHA = 'f'.repeat(40);
const RUN_ID = 'run-01JB000000000000000000000A';
const OTHER_RUN_ID = 'run-01JB000000000000000000000B';
const BODY = `Helper change\n\nWork order: ${WORK_ORDER_ID}\n`;

interface ForgeOptions {
  readonly pr?: unknown;
  readonly files?: unknown;
  readonly baseTip?: string | null;
  readonly contains?: (request: ContainsCommitRequest) => ContainsCommitResult | 'throw';
  readonly audit?: boolean;
  readonly runs?: unknown;
  readonly attempts?: unknown;
  readonly reservations?: unknown;
  readonly journal?: unknown;
  readonly body?: unknown;
  readonly omitDetector?: boolean;
}

interface Harness {
  readonly close: (overrides?: Record<string, unknown>) => Promise<CloseWorkOrderOutcome>;
  readonly useCase: CloseWorkOrderUseCase;
  readonly records: Map<string, WorkOrderRecord>;
  readonly audit: Array<Record<string, unknown>>;
  readonly saves: number;
  /** The work-order ids whose store read was requested, in order. */
  readonly storeReads: readonly string[];
}

function stoppedWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-prereq-1',
    laneId: 'lane-prereq-1',
    repository: REPOSITORY,
    baseCommit: 'a'.repeat(40),
    ownedPaths: [OWNED_PATH],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'stopped',
    revision: 1,
    createdAtIso: CREATED,
    updatedAtIso: CREATED,
    risk: 'standard',
    ...overrides,
  };
}

function pullRequest(overrides: Record<string, unknown> = {}): PullRequestSnapshot {
  return {
    number: PR_NUMBER,
    state: 'merged',
    mergeState: 'clean',
    headSha: HEAD_SHA,
    headRef: 'helper/lane-prereq-1',
    baseRef: 'main',
    isCrossRepository: false,
    headRepositoryOwner: 'example-owner',
    mergedAtIso: NOW,
    closedAtIso: NOW,
    mergeCommitSha: MERGE_SHA,
    ...overrides,
  } as PullRequestSnapshot;
}

function buildHarness(options: ForgeOptions = {}, workOrders: WorkOrderRecord[] = [stoppedWorkOrder()]): Harness {
  const records = new Map(workOrders.map((record) => [record.id, record]));
  const audit: Array<Record<string, unknown>> = [];
  const storeReads: string[] = [];
  let saves = 0;
  const pr = Object.hasOwn(options, 'pr')
    ? options.pr
    : { outcome: 'found', pullRequest: pullRequest() };
  const files = Object.hasOwn(options, 'files')
    ? options.files
    : {
      outcome: 'found',
      files: [OWNED_PATH],
    };
  const contains = options.contains ?? (() => ({ outcome: 'answered', contains: true }));
  const baseTip = options.baseTip === undefined ? BASE_SHA : options.baseTip;

  const deps = {
    workOrderRepo: {
      async findWorkOrderById(id: string) {
        storeReads.push(id);
        return records.get(id) ?? null;
      },
      async saveWorkOrder(record: WorkOrderRecord) {
        saves += 1;
        records.set(record.id, record);
      },
      async listWorkOrdersByProject() {
        return [...records.values()];
      },
    },
    attemptRepo: {
      async listAttemptsByWorkOrder() {
        return Object.hasOwn(options, 'attempts') ? options.attempts : [];
      },
    },
    runRepo: {
      async list() {
        return Object.hasOwn(options, 'runs') ? options.runs : [];
      },
    },
    runJournal: {
      async listForRun() {
        return [];
      },
      async listForRuns() {
        return Object.hasOwn(options, 'journal') ? options.journal : new Map();
      },
    },
    executionJournal: {
      async listActiveReservations() {
        return Object.hasOwn(options, 'reservations') ? options.reservations : [];
      },
    },
    attemptJournal: {
      async listJournalEntriesForAttempt() {
        return [];
      },
    },
    forgeRead: {
      async readPullRequest() {
        if (pr === 'throw') {
          throw new Error('unreadable');
        }
        return pr as ReadPullRequestResult;
      },
      async readPullRequestBody() {
        if (options.body === 'throw') {
          throw new Error('unreadable');
        }
        return options.body ?? {
          outcome: 'found',
          body: BODY,
        };
      },
      async readPullRequestChangedFiles() {
        if (files === 'throw') {
          throw new Error('unreadable');
        }
        return files as ReadPullRequestChangedFilesResult;
      },
      async readBaseBranchCiState() {
        if (baseTip === null) {
          return { outcome: 'unavailable', reason: 'ci-failed' } as ReadBaseBranchCiStateResult;
        }
        return {
          outcome: 'found',
          baseBranch: 'main',
          headSha: baseTip,
          state: 'pending',
        } as ReadBaseBranchCiStateResult;
      },
      async containsCommit(request: ContainsCommitRequest) {
        const answer = contains(request);
        if (answer === 'throw') {
          throw new Error('unreadable');
        }
        return answer;
      },
    },
    ...(options.omitDetector === true ? {} : { isProxy: types.isProxy }),
    recordCloseAudit: async (entry: Record<string, unknown>) => {
      audit.push(entry);
      return options.audit !== false;
    },
  } as unknown as CloseWorkOrderDependencies;

  const useCase = new CloseWorkOrderUseCase(deps);
  return {
    records,
    audit,
    storeReads,
    useCase,
    get saves() {
      return saves;
    },
    close: (overrides = {}) => useCase.execute({
      workOrderId: WORK_ORDER_ID,
      state: 'merged',
      nowIso: NOW,
      pullRequestNumber: PR_NUMBER,
      mergeCommitSha: MERGE_SHA,
      bindExternal: true,
      ...overrides,
    }) as Promise<CloseWorkOrderOutcome>,
  };
}

function reasonOf(result: CloseWorkOrderOutcome): string | undefined {
  return result.outcome === 'refused' ? result.reason : undefined;
}

describe('close a stopped prerequisite as merged', () => {
  it('refuses a stored record whose id is not the requested work order id', async () => {
    const otherId = 'wo-fleet-v2-other-1';
    const harness = buildHarness({ body: { outcome: 'found', body: `Work order: ${otherId}\n` } });
    harness.records.set(WORK_ORDER_ID, stoppedWorkOrder({ id: otherId }));

    const result = await harness.close();

    expect(reasonOf(result)).toBe('pr-unverifiable');
    expect(harness.saves).toBe(0);
  });

  it('closes a stopped work order merged against a merged pull request that carries its exact work order line', async () => {
    const harness = buildHarness();

    const result = await harness.close();

    expect(result).toEqual({
      outcome: 'closed',
      workOrderId: WORK_ORDER_ID,
      state: 'merged',
      revision: 2,
      mergeEvidence: {
        pullRequestNumber: PR_NUMBER,
        mergeCommitSha: MERGE_SHA,
        repository: 'example-owner/example-repo',
        source: 'operator-external-binding',
      },
    });
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('merged');
    expect(harness.saves).toBe(1);
  });

  it('reads the exact work-order line from the dedicated pull-request body read', async () => {
    const harness = buildHarness({
      pr: { outcome: 'found', pullRequest: pullRequest() },
      body: { outcome: 'found', body: BODY },
    });

    const result = await harness.close();

    expect(result).toMatchObject({ outcome: 'closed', state: 'merged' });
    expect(harness.saves).toBe(1);
  });

  it('refuses the transition without the line, on an unmerged or foreign pull request, on a different merge commit or an unreadable forge', async () => {
    const cases: readonly {
      readonly name: string;
      readonly options: ForgeOptions;
      readonly reason: string;
    }[] = [
      {
        name: 'without the exact line',
        options: { body: { outcome: 'found', body: 'Helper change' } },
        reason: 'pr-not-bound',
      },
      {
        name: 'with another work order line',
        options: { body: { outcome: 'found', body: 'Work order: wo-other' } },
        reason: 'pr-not-bound',
      },
      {
        name: 'on an unmerged pull request',
        options: { pr: { outcome: 'found', pullRequest: pullRequest({ state: 'open' }) } },
        reason: 'pr-not-merged',
      },
      {
        name: 'on a foreign pull request',
        options: {
          pr: {
            outcome: 'found',
            pullRequest: pullRequest({ isCrossRepository: true, headRepositoryOwner: 'other-owner' }),
          },
        },
        reason: 'pr-not-bound',
      },
      {
        name: 'on a pull request from another owner',
        options: {
          pr: {
            outcome: 'found',
            pullRequest: pullRequest({ headRepositoryOwner: 'other-owner' }),
          },
        },
        reason: 'pr-not-bound',
      },
      {
        name: 'on a different merge commit',
        options: {
          pr: { outcome: 'found', pullRequest: pullRequest({ mergeCommitSha: OTHER_SHA }) },
        },
        reason: 'pr-sha-mismatch',
      },
      {
        name: 'on another base branch',
        options: {
          pr: { outcome: 'found', pullRequest: pullRequest({ baseRef: 'chain/other' }) },
        },
        reason: 'pr-not-bound',
      },
      {
        name: 'without the lane token',
        options: {
          pr: { outcome: 'found', pullRequest: pullRequest({ headRef: 'helper/other-lane' }) },
        },
        reason: 'pr-not-bound',
      },
      {
        name: 'on an unreadable forge',
        options: { pr: 'throw' },
        reason: 'pr-unverifiable',
      },
      {
        name: 'on an unreadable body',
        options: { body: 'throw' },
        reason: 'pr-unverifiable',
      },
    ];

    for (const testCase of cases) {
      const harness = buildHarness(testCase.options);
      const result = await harness.close();
      expect({ name: testCase.name, reason: reasonOf(result) }).toEqual({
        name: testCase.name,
        reason: testCase.reason,
      });
      expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
      expect(harness.saves).toBe(0);
    }
  });

  it('keeps already-terminal for a merged order and for stopped to stopped', async () => {
    const merged = buildHarness({}, [stoppedWorkOrder({ state: 'merged' })]);
    expect(reasonOf(await merged.close())).toBe('already-terminal');
    expect(merged.saves).toBe(0);

    const stopped = buildHarness();
    const stoppedResult = await stopped.useCase.execute({
      workOrderId: WORK_ORDER_ID,
      state: 'stopped',
      nowIso: NOW,
    }) as CloseWorkOrderOutcome;
    expect(reasonOf(stoppedResult)).toBe('already-terminal');
    expect(stopped.saves).toBe(0);

    const withoutBinding = await stopped.useCase.execute({
      workOrderId: WORK_ORDER_ID,
      state: 'merged',
      nowIso: NOW,
      pullRequestNumber: PR_NUMBER,
      mergeCommitSha: MERGE_SHA,
    }) as CloseWorkOrderOutcome;
    expect(reasonOf(withoutBinding)).toBe('already-terminal');
    expect(stopped.saves).toBe(0);
  });

  it('records the evidence and the previous state in the audit entry', async () => {
    const harness = buildHarness();

    await harness.close();

    expect(harness.audit).toEqual([
      {
        phase: 'intent',
        workOrderId: WORK_ORDER_ID,
        pullRequestNumber: PR_NUMBER,
        mergeCommitSha: MERGE_SHA,
        binding: 'external',
        reason: 'previous-state-stopped',
      },
      {
        phase: 'result',
        workOrderId: WORK_ORDER_ID,
        pullRequestNumber: PR_NUMBER,
        mergeCommitSha: MERGE_SHA,
        binding: 'external',
        outcome: 'closed',
        reason: 'previous-state-stopped',
      },
    ]);
  });

  it('refuses audit-unavailable without saving the stopped order', async () => {
    const harness = buildHarness({ audit: false });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('audit-unavailable');
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
    expect(harness.saves).toBe(0);
  });

  it('refuses a pull request that touches none of the order\'s owned paths', async () => {
    const harness = buildHarness({
      files: { outcome: 'found', files: ['docs/other.md'] },
    });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('pr-not-bound');
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
    expect(harness.saves).toBe(0);
  });

  it('lists the files outside the owned paths and needs the accept-extra-files flag', async () => {
    const first = buildHarness({
      files: { outcome: 'found', files: [OWNED_PATH, 'docs/other.md', 'README.md'] },
    });

    const refused = await first.close();

    expect(refused).toMatchObject({
      outcome: 'refused',
      reason: 'pr-not-bound',
      extraFiles: ['docs/other.md', 'README.md'],
    });
    expect(first.saves).toBe(0);

    const second = buildHarness({
      files: { outcome: 'found', files: [OWNED_PATH, 'docs/other.md', 'README.md'] },
    });
    const accepted = await second.close({ acceptExtraFiles: true });
    expect(accepted).toMatchObject({ outcome: 'closed', state: 'merged' });
    expect(second.saves).toBe(1);

    const many = buildHarness({
      files: {
        outcome: 'found',
        files: [OWNED_PATH, ...Array.from({ length: 25 }, (_value, index) => `docs/extra-${index}.md`)],
      },
    });
    const bounded = await many.close();
    expect(bounded).toMatchObject({ extraFiles: Array.from({ length: 20 }, (_value, index) => `docs/extra-${index}.md`) });
  });

  it('refuses a pull request body with two Work order lines', async () => {
    const harness = buildHarness({
      body: { outcome: 'found', body: `Work order: ${WORK_ORDER_ID}\nWork order: ${WORK_ORDER_ID}\n` },
    });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('pr-not-bound');
    expect(harness.saves).toBe(0);
  });

  it('refuses a merge commit that is not contained in the base branch', async () => {
    const harness = buildHarness({
      contains: (request) => ({
        outcome: 'answered',
        contains: request.ancestorSha !== MERGE_SHA,
      }),
    });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('pr-unverifiable');
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
    expect(harness.saves).toBe(0);

    const headMissing = buildHarness({
      contains: (request) => ({
        outcome: 'answered',
        contains: request.ancestorSha !== HEAD_SHA,
      }),
    });
    expect(reasonOf(await headMissing.close())).toBe('pr-unverifiable');
    expect(headMissing.saves).toBe(0);

    const baseUnreadable = buildHarness({ baseTip: null });
    expect(reasonOf(await baseUnreadable.close())).toBe('pr-unverifiable');
    expect(baseUnreadable.saves).toBe(0);
  });

  it('lets a dependent\'s admission pass after the close without any change to admission', async () => {
    const prerequisite = stoppedWorkOrder();
    const dependent = stoppedWorkOrder({
      id: DEPENDENT_ID,
      taskId: 'task-dependent-1',
      prerequisiteWorkOrderIds: [WORK_ORDER_ID],
      state: 'approved',
    });
    const harness = buildHarness({}, [prerequisite, dependent]);
    const admission = new LaneRunAdmissionAdapter({
      reserve: {
        async reserveExecutionCapacity() {
          return { outcome: 'refused', reason: 'not-used' };
        },
      },
      runRepo: { async list() { return []; } },
      runJournal: {
        async listForRun() { return []; },
        async listForRuns() { return new Map(); },
      },
      workOrderRepo: {
        async findWorkOrderById(id: string) {
          return harness.records.get(id) ?? null;
        },
      },
      attemptRepo: { async findAttemptById() { return null; } },
      executionJournal: {
        async listActiveReservations() { return []; },
        async releaseCapacityReservation() { return true; },
      },
      maxActiveRuns: 1,
      newReservationId: () => 'reservation-1',
    });
    const verdictOf = admission as unknown as {
      admissionVerdict(
        workOrderId: string,
        excludeAttemptIds: Set<string>,
      ): Promise<{ readonly blocked: boolean; readonly reason?: string }>;
    };

    expect(await verdictOf.admissionVerdict(DEPENDENT_ID, new Set())).toMatchObject({
      blocked: true,
      reason: 'dependency-pending',
    });
    await harness.close();
    expect(await verdictOf.admissionVerdict(DEPENDENT_ID, new Set())).toMatchObject({ blocked: false });
  });

  it('refuses a close without the trusted detector, saving nothing', async () => {
    // Without the trusted detector the caller's request cannot be decoded, so
    // the close refuses `invalid-request` before any transition read; the
    // stored state stays stopped and nothing is saved.
    const harness = buildHarness({ omitDetector: true });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('invalid-request');
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
    expect(harness.saves).toBe(0);
  });

  it('refuses a hostile run-journal map instead of trusting its overridden iteration', async () => {
    const hostileJournal = new Map<string, unknown>();
    const hostilePrototype = Object.create(Map.prototype, {
      [Symbol.iterator]: {
        value: function* () {
          yield [RUN_ID, [{
            kind: 'conduct',
            version: 1,
            entryId: 'entry-hostile',
            recordedAtIso: NOW,
            runId: RUN_ID,
            state: 'merged',
          }]] as const;
        },
      },
    });
    Object.setPrototypeOf(hostileJournal, hostilePrototype);
    const harness = buildHarness({
      runs: [{
        runId: RUN_ID,
        workOrderId: WORK_ORDER_ID,
        attemptIds: [],
        prNumber: null,
      }],
      journal: hostileJournal,
    });

    const result = await harness.close();

    expect(reasonOf(result)).toBe('pr-unverifiable');
    expect(harness.records.get(WORK_ORDER_ID)?.state).toBe('stopped');
    expect(harness.saves).toBe(0);
  });

  it('closes a stopped order as merged beside malformed journals of other orders', async () => {
    const ownRun = { runId: RUN_ID, workOrderId: WORK_ORDER_ID, attemptIds: [], prNumber: null };
    const otherRun = { runId: OTHER_RUN_ID, workOrderId: 'wo-fleet-v2-other-2', attemptIds: [], prNumber: null };
    const ownJournal = [{
      kind: 'conduct', version: 1, entryId: 'entry-own', recordedAtIso: NOW, runId: RUN_ID, state: 'stopped',
    }];
    const malformed = ['not a journal', new Proxy([], {})];

    // The journal of a run of another order is never read: it is not a list, it holds a Proxy, or
    // the map does not carry it at all.
    for (const journal of [
      ...malformed.map((value) => new Map<string, unknown>([[RUN_ID, ownJournal], [OTHER_RUN_ID, value]])),
      new Map<string, unknown>([[RUN_ID, ownJournal]]),
    ]) {
      const harness = buildHarness({ runs: [ownRun, otherRun], journal });
      const result = await harness.close();
      expect(result).toMatchObject({ outcome: 'closed', state: 'merged' });
      expect(harness.saves).toBe(1);
    }

    // The same journal on a run of the order itself refuses.
    for (const value of malformed) {
      const harness = buildHarness({ runs: [ownRun], journal: new Map<string, unknown>([[RUN_ID, value]]) });
      expect(reasonOf(await harness.close())).toBe('pr-unverifiable');
      expect(harness.saves).toBe(0);
    }
  });

  it('refuses hostile store lists as pr-unverifiable without throwing', async () => {
    const getter = Object.defineProperty({}, 'length', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const proxy = new Proxy([], {});
    const polluted = JSON.parse(`{"__proto__":{"polluted":true}}`) as unknown;
    const hugeArrayLike = { length: 2 ** 32 };
    const sparse: unknown[] = [];
    sparse.length = 2;

    for (const field of ['runs', 'attempts', 'reservations'] as const) {
      for (const value of [null, undefined, 42, 'list', new Set(), getter, proxy, polluted, hugeArrayLike, sparse]) {
        const harness = buildHarness({ [field]: value });
        const result = await harness.close();
        expect(reasonOf(result)).toBe('pr-unverifiable');
        expect(harness.saves).toBe(0);
      }
    }

    const malformedJournal = new Map([
      [RUN_ID, [{ kind: 'conduct', runId: RUN_ID, state: 'merged' }]],
    ]);
    const malformedRun = {
      runId: RUN_ID,
      workOrderId: WORK_ORDER_ID,
      attemptIds: [],
      prNumber: null,
    };
    const malformed = buildHarness({ runs: [malformedRun], journal: malformedJournal });
    expect(reasonOf(await malformed.close())).toBe('pr-unverifiable');
    expect(malformed.saves).toBe(0);
  });

  it('refuses hostile request values as invalid-request without throwing', async () => {
    const getter = Object.defineProperty({}, 'workOrderId', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const proxy = new Proxy({ workOrderId: WORK_ORDER_ID }, {});
    const polluted = JSON.parse(`{"__proto__":{"polluted":true}}`) as unknown;
    const hugeArrayLike = { length: 2 ** 32 };
    const sparse: unknown[] = [];
    sparse.length = 2;

    for (const input of [null, undefined, 42, 'request', [], new Set(), getter, proxy, polluted, hugeArrayLike, sparse]) {
      const harness = buildHarness();
      const result = await harness.useCase.execute(input) as CloseWorkOrderOutcome;
      expect(result).toMatchObject({ outcome: 'refused', reason: 'invalid-request' });
      expect(harness.saves).toBe(0);
    }
  });

  it('refuses hostile forge answers as pr-unverifiable without throwing', async () => {
    const getter = Object.defineProperty({}, 'outcome', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const proxy = new Proxy({ outcome: 'found' }, {});
    const polluted = JSON.parse(`{"outcome":"found","__proto__":{"polluted":true}}`) as unknown;
    const hugeArrayLike = { length: 2 ** 32 };
    const sparse: unknown[] = [];
    sparse.length = 2;

    for (const answer of [null, undefined, 42, 'answer', new Set(), getter, proxy, polluted, hugeArrayLike, sparse]) {
      const harness = buildHarness({ pr: answer });
      const result = await harness.close();
      expect(reasonOf(result)).toBe('pr-unverifiable');
      expect(harness.saves).toBe(0);
    }
  });

  it('refuses hostile changed-file answers as pr-unverifiable without throwing', async () => {
    const getter = Object.defineProperty({}, 'files', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const proxy = new Proxy({ outcome: 'found', files: [] }, {});
    const polluted = JSON.parse(`{"outcome":"found","files":[],"__proto__":{"polluted":true}}`) as unknown;
    const sparse: unknown[] = [];
    sparse.length = 2;

    for (const answer of [null, undefined, 42, 'answer', new Set(), getter, proxy, polluted, sparse]) {
      const harness = buildHarness({ files: answer });
      const result = await harness.close();
      expect(reasonOf(result)).toBe('pr-unverifiable');
      expect(harness.saves).toBe(0);
    }
  });
});

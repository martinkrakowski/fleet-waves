/**
 * Tests for ReadSeatAssignmentsUseCase: the read-only seat-assignment read
 * (plan §3.3, §3.5.5–§3.5.8). Each Refusals row has one test. The fakes write
 * nothing: every write method fails the test if it is ever called.
 */

import { isProxy as typesIsProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';
import type { AttemptRecord, SeatObservationRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { SeatPlanProps } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  FindLatestReceiptOfKindRequest,
  FindLatestReceiptOfKindResult,
  ReviewReceiptOfKind,
  ReviewRequestPort,
} from '../ports/out/ReviewRequestPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import type { SeatObservationRepositoryPort } from '../ports/out/SeatObservationRepositoryPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { ReadSeatAssignmentsUseCase, type ReadSeatAssignmentsDependencies } from './ReadSeatAssignmentsUseCase.use-case.js';
import type { ReadSeatAssignmentsPort } from '../../index.js';
import { ReadSeatAssignmentsUseCase as RootReadSeatAssignmentsUseCase } from '../../index.js';

const NOW_ISO = '2026-01-02T03:04:05.000Z';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const RUN_ID = 'run-01M8K1Q665H8H891D85QWE5EPH';

const PLAN: SeatPlanProps = {
  version: 1,
  'first-pass': [{ id: 'seat-a', model: 'openai/gpt-5', tool: 'opencode' }],
  fix: [{ id: 'seat-b', model: 'z-ai/glm-5', tool: 'agy' }],
  review: [{ id: 'seat-review', model: 'anthropic/claude-opus' }],
};

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'example/repo',
    baseCommit: HEAD_A,
    ownedPaths: [],
    policyRevision: 'r1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/wt/att-1',
    baseCommit: HEAD_A,
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
    ...overrides,
  };
}

const HEAD_ARTIFACTS = { headCommit: HEAD_A, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'missing' } as const;

/** A write that must never happen: any call fails the test. */
function neverWrite(name: string): () => Promise<void> {
  return () => {
    throw new Error(name + ' must never be called by a read-only use case');
  };
}

interface FakeReceipts {
  readonly receipts: Map<string, ReviewReceiptOfKind>;
  readonly calls: FindLatestReceiptOfKindRequest[];
}

function receiptOf(kind: ReviewReceiptOfKind['kind'], reviewerModel: string, overrides: Partial<ReviewReceiptOfKind> = {}): ReviewReceiptOfKind {
  return {
    receiptId: 'rcpt-1',
    requestId: 'req-1',
    kind,
    reviewerModel,
    candidateHeadSha: HEAD_A,
    verdict: 'passed',
    findings: [],
    ...overrides,
  };
}

function makeDeps(overrides: {
  readonly workOrder?: WorkOrderRecord | null;
  readonly attempts?: readonly AttemptRecord[];
  readonly receipts?: Map<string, ReviewReceiptOfKind>;
  readonly observations?: readonly SeatObservationRecord[];
  readonly seatsPolicy?: unknown;
  readonly workOrderRepo?: WorkOrderRepositoryPort;
  readonly attemptRepo?: AttemptRepositoryPort;
  readonly reviewRequest?: Pick<ReviewRequestPort, 'findLatestReceiptOfKind'>;
  readonly seatCatalog?: SeatCatalogPort;
  readonly seatObservationRepo?: SeatObservationRepositoryPort;
  readonly costClassBySeatId?: ReadonlyMap<string, 'free' | 'plan-quota' | 'paid'>;
  readonly journalEntries?: readonly LaneRunJournalEntryRecord[];
  readonly journalThrows?: boolean;
  readonly nowIso?: () => string;
} = {}): { deps: ReadSeatAssignmentsDependencies; fakeReceipts: FakeReceipts; fakeWorkOrderRepo: WorkOrderRepositoryPort; fakeAttemptRepo: AttemptRepositoryPort } {
  const fakeReceipts: FakeReceipts = { receipts: overrides.receipts ?? new Map(), calls: [] };
  const fakeWorkOrderRepo: WorkOrderRepositoryPort =
    overrides.workOrderRepo ??
    {
      saveWorkOrder: neverWrite('saveWorkOrder'),
      findWorkOrderById: (_id) => Promise.resolve(overrides.workOrder === undefined ? makeWorkOrder() : overrides.workOrder),
      listWorkOrdersByProject: () => Promise.resolve([makeWorkOrder()]),
    };
  const fakeAttemptRepo: AttemptRepositoryPort =
    overrides.attemptRepo ??
    {
      saveAttempt: neverWrite('saveAttempt'),
      findAttemptById: () => Promise.resolve(null),
      listAttemptsByWorkOrder: () => Promise.resolve(overrides.attempts ?? []),
      listAllAttempts: () => Promise.resolve(overrides.attempts ?? []),
    };
  const fakeReviewRequest: Pick<ReviewRequestPort, 'findLatestReceiptOfKind'> | undefined =
    'reviewRequest' in overrides && overrides.reviewRequest === undefined ? undefined : overrides.reviewRequest ?? {
      findLatestReceiptOfKind: (request: FindLatestReceiptOfKindRequest): Promise<FindLatestReceiptOfKindResult> => {
        fakeReceipts.calls.push(request);
        const receipt = fakeReceipts.receipts.get(request.attemptId + '|' + request.candidateHeadSha + '|' + request.kind);
        return Promise.resolve(receipt === undefined ? { outcome: 'not-found' } : { outcome: 'found', receipt });
      },
    };
  const fakeSeatCatalog: SeatCatalogPort =
    overrides.seatCatalog ?? {
      readSeatCatalog: () => ({ outcome: 'ok', catalog: { seats: [], chains: {} } }),
      readSeatPlan: () => ({ plan: PLAN }),
    };
  const fakeSeatObservationRepo: SeatObservationRepositoryPort =
    overrides.seatObservationRepo ??
    {
      appendSeatObservation: neverWrite('appendSeatObservation') as never,
      listSeatObservations: () => Promise.resolve(overrides.observations ?? []),
    };
  const fakeRunJournal: LaneRunJournalPort | undefined =
    overrides.journalEntries === undefined && overrides.journalThrows !== true
      ? undefined
      : {
          append: neverWrite('append') as never,
          listForRun: () =>
            overrides.journalThrows ? Promise.reject(new Error('journal down')) : Promise.resolve(overrides.journalEntries ?? []),
          listForKey: () => Promise.resolve([]),
        };
  const deps: ReadSeatAssignmentsDependencies = {
    workOrderRepo: fakeWorkOrderRepo,
    attemptRepo: fakeAttemptRepo,
    reviewRequest: fakeReviewRequest,
    seatCatalog: fakeSeatCatalog,
    seatObservationRepo: fakeSeatObservationRepo,
    seatsPolicy: overrides.seatsPolicy,
    nowIso: overrides.nowIso ?? (() => NOW_ISO),
    costClassBySeatId: overrides.costClassBySeatId,
    isProxy: typesIsProxy,
    ...(fakeRunJournal !== undefined ? { laneRunJournal: fakeRunJournal, runId: RUN_ID } : {}),
  };
  return { deps, fakeReceipts, fakeWorkOrderRepo, fakeAttemptRepo };
}

const HAPPY_ATTEMPTS: readonly AttemptRecord[] = [
  makeAttempt({
    id: 'att-initial',
    kind: 'initial',
    fixNumber: 0,
    artifacts: HEAD_ARTIFACTS,
    seatPlan: PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-a', model: 'openai/gpt-5', tool: 'opencode', variant: null, agent: null },
    runner: { kind: 'opencode', remotePort: 4096, host: 'h', hostName: 'lane-host', agent: 'build', model: 'openai/gpt-5', variant: null },
    reviewerSeat: 'seat-review',
  }),
  makeAttempt({
    id: 'att-fix',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: 'att-initial',
    createdAtIso: '2026-01-02T03:05:05.000Z',
    updatedAtIso: '2026-01-02T03:05:05.000Z',
    artifacts: { headCommit: HEAD_B, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'missing' },
    seatPlan: PLAN,
    // An agy fix round: no runner block, only the bound seat selection.
    runner: null,
    seatSelection: { role: 'fix', seatIndex: 0, seatId: 'seat-b', model: 'z-ai/glm-5', tool: 'agy', variant: null, agent: null },
    reviewerSeat: 'seat-review',
  }),
];

function receiptsFor(receipts: readonly ReviewReceiptOfKind[]): Map<string, ReviewReceiptOfKind> {
  const map = new Map<string, ReviewReceiptOfKind>();
  for (const receipt of receipts) {
    const attemptId = receipt.candidateHeadSha === HEAD_B ? 'att-fix' : 'att-initial';
    map.set(attemptId + '|' + receipt.candidateHeadSha + '|' + receipt.kind, receipt);
  }
  return map;
}

describe('ReadSeatAssignmentsUseCase', () => {
  it('throws not-implemented when constructed without dependencies', async () => {
    const unconfigured = new RootReadSeatAssignmentsUseCase();
    await expect(unconfigured.execute({ workOrderId: 'wo-1' })).rejects.toThrow('Not implemented: ReadSeatAssignmentsUseCase');
    await expect(
      (unconfigured as unknown as ReadSeatAssignmentsPort).readSeatAssignments({ workOrderId: 'wo-1' }),
    ).rejects.toThrow('Not implemented: ReadSeatAssignmentsUseCase');
  });

  it('rejects null, undefined, primitive, array, proxy, and throwing-getter inputs in execute', async () => {
    const { deps } = makeDeps();
    const useCase = new ReadSeatAssignmentsUseCase(deps);
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'workOrderId', {
      enumerable: true,
      get() {
        throw new Error('no');
      },
    });
    for (const input of [null, undefined, 3, 'wo-1', [1], hostile, new Proxy({}, {})] as unknown[]) {
      await expect(useCase.execute(input)).resolves.toEqual({ outcome: 'rejected', reason: 'request must be a plain object' });
    }
  });

  it('rejects empty or non-string workOrderId', async () => {
    const { deps } = makeDeps();
    const useCase = new ReadSeatAssignmentsUseCase(deps);
    for (const workOrderId of ['', '   ', 'x'.repeat(257)]) {
      const result = await useCase.readSeatAssignments({ workOrderId: workOrderId as string });
      expect(result).toEqual({ outcome: 'rejected', reason: 'workOrderId must be a non-empty string' });
    }
    await expect(useCase.execute({ workOrderId: '  ' })).resolves.toEqual({
      outcome: 'rejected',
      reason: 'workOrderId must be a non-empty string',
    });
  });

  it('returns not-found when work order does not exist', async () => {
    const { deps } = makeDeps({ workOrder: null });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-missing' });
    expect(result).toEqual({ outcome: 'not-found', workOrderId: 'wo-missing' });
  });

  it('returns unavailable when workOrderRepo or attemptRepo throws', async () => {
    const throwingWorkOrderRepo: WorkOrderRepositoryPort = {
      saveWorkOrder: neverWrite('saveWorkOrder'),
      findWorkOrderById: () => Promise.reject(new Error('down')),
      listWorkOrdersByProject: () => Promise.resolve([]),
    };
    const { deps: depsA } = makeDeps({ workOrderRepo: throwingWorkOrderRepo });
    await expect(new ReadSeatAssignmentsUseCase(depsA).readSeatAssignments({ workOrderId: 'wo-1' })).resolves.toMatchObject({
      outcome: 'unavailable',
    });
    const throwingAttemptRepo: AttemptRepositoryPort = {
      saveAttempt: neverWrite('saveAttempt'),
      findAttemptById: () => Promise.resolve(null),
      listAttemptsByWorkOrder: () => Promise.reject(new Error('down')),
      listAllAttempts: () => Promise.resolve([]),
    };
    const { deps: depsB } = makeDeps({ attemptRepo: throwingAttemptRepo });
    await expect(new ReadSeatAssignmentsUseCase(depsB).readSeatAssignments({ workOrderId: 'wo-1' })).resolves.toMatchObject({
      outcome: 'unavailable',
    });
  });

  it('returns unavailable when gatherSeatSelectionFacts reports an unreadable store or throws', async () => {
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS });
    const result = await new ReadSeatAssignmentsUseCase({
      ...deps,
      seatObservationRepo: {
        listSeatObservations: () => Promise.reject(new Error('observations down')),
      },
    }).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'store-unreadable' });
  });

  it('answers the happy path with initial, fix and all three review kinds', async () => {
    const receipts = receiptsFor([
      receiptOf('brief-check', 'anthropic/claude-opus'),
      receiptOf('code-review', 'anthropic/claude-opus'),
      receiptOf('pre-merge', 'anthropic/claude-opus', { candidateHeadSha: HEAD_B, receiptId: 'rcpt-2', requestId: null }),
    ]);
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toMatchObject({ outcome: 'found', workOrderId: 'wo-1', projectId: 'proj-1', familyRuleHolds: true });
    if (result.outcome !== 'found') {
      return;
    }
    expect(result.implementers).toEqual([
      expect.objectContaining({
        attemptId: 'att-initial',
        role: 'first-pass',
        round: 0,
        seatId: 'seat-a',
        tool: 'opencode',
        model: 'openai/gpt-5',
        agent: 'build',
        billing: { status: 'known', billing: 'metered', costClass: null },
        cooling: null,
        familyCheck: 'pass',
      }),
      expect.objectContaining({
        attemptId: 'att-fix',
        role: 'fix',
        round: 1,
        seatId: 'seat-b',
        tool: 'agy',
        model: 'z-ai/glm-5',
        billing: { status: 'known', billing: 'plan', costClass: null },
        familyCheck: 'pass',
      }),
    ]);
    expect(result.reviews.map((review) => review.kind)).toEqual(['brief-check', 'code-review', 'pre-merge']);
    expect(result.reviews.every((review) => review.familyCheck === 'pass')).toBe(true);
    expect(result.reviews.find((review) => review.kind === 'pre-merge')).toMatchObject({
      candidateHeadSha: HEAD_B,
      requestId: null,
    });
  });

  it('omits review rows when neither a receipt nor a request exists', async () => {
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts: new Map() });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toMatchObject({ outcome: 'found', familyRuleHolds: true });
    if (result.outcome === 'found') {
      expect(result.reviews).toEqual([]);
    }
    const { deps: single } = makeDeps({
      attempts: HAPPY_ATTEMPTS,
      receipts: receiptsFor([receiptOf('code-review', 'anthropic/claude-opus')]),
    });
    const singleResult = await new ReadSeatAssignmentsUseCase(single).readSeatAssignments({ workOrderId: 'wo-1' });
    if (singleResult.outcome === 'found') {
      expect(singleResult.reviews.map((review) => review.kind)).toEqual(['code-review']);
    } else {
      throw new Error('expected found');
    }
  });

  it('marks a family conflict on both the review and the implementer rows and familyRuleHolds false', async () => {
    // A reviewer of the same underlying family as the implementer's model.
    const receipts = receiptsFor([
      receiptOf('code-review', 'openai/gpt-5-codex', { verdict: 'passed' }),
    ]);
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toMatchObject({ outcome: 'found', familyRuleHolds: false });
    if (result.outcome === 'found') {
      expect(result.reviews.map((review) => review.familyCheck)).toEqual(['conflict']);
      // Only the implementer whose family the reviewer shares conflicts.
      expect(result.implementers.map((implementer) => implementer.familyCheck)).toEqual(['conflict', 'pass']);
    }
  });

  it('marks familyCheck unknown when an implementer attempt has neither ran nor bound model or a review record lacks a model', async () => {
    const { deps } = makeDeps({
      attempts: [makeAttempt({ id: 'att-plain', artifacts: HEAD_ARTIFACTS })],
      receipts: new Map([['att-plain|' + HEAD_A + '|brief-check', receiptOf('brief-check', 'anthropic/claude-opus')]]),
    });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toMatchObject({ outcome: 'found', familyRuleHolds: 'unknown' });
    if (result.outcome === 'found') {
      expect(result.implementers[0].familyCheck).toBe('unknown');
      // The review compares against every implementer model; the unknown
      // implementer fails the comparison closed as unknown, never pass.
      expect(result.reviews.map((review) => review.familyCheck)).toEqual(['unknown']);
    }
  });

  it('labels billing and surfaces the §3.5.8 mismatches', async () => {
    const { deps } = makeDeps({
      attempts: HAPPY_ATTEMPTS,
      receipts: new Map(),
      costClassBySeatId: new Map([
        ['seat-a', 'plan-quota'],
        ['seat-b', 'paid'],
      ]),
    });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (result.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(result.implementers[0].billing).toEqual({ status: 'mismatch', billing: 'metered', costClass: 'plan-quota' });
    expect(result.implementers[1].billing).toEqual({ status: 'mismatch', billing: 'plan', costClass: 'paid' });
    const { deps: agreeing } = makeDeps({
      attempts: HAPPY_ATTEMPTS,
      receipts: new Map(),
      costClassBySeatId: new Map([['seat-a', 'paid']]),
    });
    const agreeingResult = await new ReadSeatAssignmentsUseCase(agreeing).readSeatAssignments({ workOrderId: 'wo-1' });
    if (agreeingResult.outcome === 'found') {
      expect(agreeingResult.implementers[0].billing).toEqual({ status: 'known', billing: 'metered', costClass: 'paid' });
    }
  });

  it('shows attempt cooling and cooling-observed with observationId on the matching seat', async () => {
    const attempts: readonly AttemptRecord[] = [
      makeAttempt({
        id: 'att-initial',
        artifacts: HEAD_ARTIFACTS,
        seatPlan: PLAN,
        seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-a', model: 'openai/gpt-5', tool: 'opencode', variant: null, agent: null },
        runner: { kind: 'opencode', remotePort: 4096, host: null, agent: null, model: 'openai/gpt-5', variant: null },
        stopReason: 'rate-limited',
        updatedAtIso: '2026-01-02T02:50:05.000Z',
      }),
    ];
    const { deps } = makeDeps({ attempts, receipts: new Map(), seatsPolicy: { rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 0 } });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (result.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(result.implementers[0].cooling).toEqual({ reason: 'cooling', until: '2026-01-02T03:50:05.000Z' });

    const observation: SeatObservationRecord = {
      version: 1,
      observationId: 'obs-1',
      seatId: 'seat-a',
      outcome: 'rate-limited',
      observedAtIso: '2026-01-02T03:00:05.000Z',
      subject: { attemptId: 'att-initial' },
      via: 'cli',
    };
    const { deps: observedDeps } = makeDeps({
      attempts: [
        makeAttempt({
          id: 'att-plain',
          artifacts: HEAD_ARTIFACTS,
          seatPlan: PLAN,
          seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-a', model: 'openai/gpt-5', tool: 'opencode', variant: null, agent: null },
        }),
      ],
      receipts: new Map([['att-plain|' + HEAD_A + '|brief-check', receiptOf('brief-check', 'anthropic/claude-opus')]]),
      observations: [observation],
      seatsPolicy: { rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 60 },
    });
    const observed = await new ReadSeatAssignmentsUseCase(observedDeps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (observed.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(observed.implementers[0].cooling).toMatchObject({ reason: 'cooling-observed', observationId: 'obs-1' });
  });

  it('writes nothing: repositories, ticket store and observation store are never written', async () => {
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts: receiptsFor([receiptOf('code-review', 'anthropic/claude-opus')]) });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result.outcome).toBe('found');
    // The fakes' write methods throw on any call (neverWrite), so reaching a
    // `found` answer proves nothing was written. The ticket read is the
    // gatherer's own read-only path; no seat ticket is taken or advanced.
  });

  it('emits a request-only review row from the gathered facts when no receipt exists', async () => {
    const intent: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01JXXXXXXXXXXXXXXXXXXXXXX',
      kind: 'intent',
      key: RUN_ID + '/r0/code-review/0@' + HEAD_A.slice(0, 12),
      runId: RUN_ID,
      recordedAtIso: NOW_ISO,
      mode: null,
      expectedRevision: null,
      mintedId: 'req-journal-1',
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts: new Map(), journalEntries: [intent] });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (result.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(result.reviews).toEqual([
      {
        attemptId: 'att-initial',
        candidateHeadSha: HEAD_A,
        kind: 'code-review',
        seatId: 'seat-review',
        model: null,
        receiptId: null,
        requestId: 'req-journal-1',
        verdict: null,
        familyCheck: 'unknown',
      },
    ]);
    expect(result.implementers.map((row) => row.familyCheck)).not.toContain('pass');
    expect(result.familyRuleHolds).toBe('unknown');
  });

  it('emits a request-only review row even when the request port is unwired', async () => {
    const intent: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01JYYYYYYYYYYYYYYYYYYYYY',
      kind: 'intent',
      key: RUN_ID + '/r0/brief-check/0@' + HEAD_A.slice(0, 12),
      runId: RUN_ID,
      recordedAtIso: NOW_ISO,
      mode: null,
      expectedRevision: null,
      mintedId: 'req-journal-2',
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts: new Map(), reviewRequest: undefined, journalEntries: [intent] });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (result.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(result.reviews).toEqual([
      {
        attemptId: 'att-initial',
        candidateHeadSha: HEAD_A,
        kind: 'brief-check',
        seatId: 'seat-review',
        model: null,
        receiptId: null,
        requestId: 'req-journal-2',
        verdict: null,
        familyCheck: 'unknown',
      },
    ]);
    expect(result.familyRuleHolds).toBe('unknown');
  });

  it('ignores a superseded review intent: no request-only row for an ignored generation', async () => {
    const intent: LaneRunJournalEntryRecord = {
      version: 1,
      entryId: '01JZZZZZZZZZZZZZZZZZZZZZZ',
      kind: 'intent',
      key: RUN_ID + '/r0/code-review/0@' + HEAD_A.slice(0, 12),
      runId: RUN_ID,
      recordedAtIso: NOW_ISO,
      mode: null,
      expectedRevision: null,
      mintedId: 'req-superseded-1',
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    const superseded: LaneRunJournalEntryRecord = {
      ...intent,
      entryId: '01JZZZZZZZZZZZZZZZZZZZZZ0',
      kind: 'result',
      mintedId: null,
      outcome: 'completed',
      reasonCode: 'review-superseded',
    };
    const { deps } = makeDeps({ attempts: HAPPY_ATTEMPTS, receipts: new Map(), journalEntries: [intent, superseded] });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    if (result.outcome !== 'found') {
      throw new Error('expected found');
    }
    expect(result.reviews).toEqual([]);
  });

  it('answers unavailable when the gathered receipt read could not be read', async () => {
    const { deps } = makeDeps({
      attempts: HAPPY_ATTEMPTS,
      reviewRequest: {
        findLatestReceiptOfKind: () => Promise.resolve({ outcome: 'unavailable', reason: 'unreadable' }),
      },
    });
    const result = await new ReadSeatAssignmentsUseCase(deps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'review-receipt-store-unreadable' });
  });

  it('answers unavailable when the run journal or the clock cannot be read', async () => {
    const { deps: throwingJournal } = makeDeps({ attempts: HAPPY_ATTEMPTS, journalThrows: true });
    await expect(
      new ReadSeatAssignmentsUseCase(throwingJournal).readSeatAssignments({ workOrderId: 'wo-1' }),
    ).resolves.toMatchObject({ outcome: 'unavailable' });
    const { deps: throwingClock } = makeDeps({ attempts: HAPPY_ATTEMPTS, nowIso: () => { throw new Error('clock down'); } });
    await expect(
      new ReadSeatAssignmentsUseCase(throwingClock).readSeatAssignments({ workOrderId: 'wo-1' }),
    ).resolves.toMatchObject({ outcome: 'unavailable' });
  });

  it('never raises an attention item and never mutates through the gatherer on a corrupt ticket store', async () => {
    let raised = 0;
    const { deps } = makeDeps({
      attempts: [
        makeAttempt({
          id: 'att-initial',
          artifacts: HEAD_ARTIFACTS,
          seatPlan: PLAN,
          seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-a', model: 'openai/gpt-5', tool: 'opencode', variant: null, agent: null, ticket: 3 },
        }),
      ],
      seatsPolicy: { rotate: ['first-pass'], cooldownMinutes: 60, observationCooldownMinutes: 0 },
    });
    const guardedDeps: ReadSeatAssignmentsDependencies = {
      ...deps,
      seatTicketRepo: {
        findSeatTicket: () =>
          Promise.resolve({ version: 1, projectId: 'proj-1', role: 'first-pass', ticket: 1, revision: 1, updatedAtIso: NOW_ISO }),
      } as ReadSeatAssignmentsDependencies['seatTicketRepo'],
      attentionPort: {
        raise: () => {
          raised += 1;
          return Promise.resolve({});
        },
      },
    };
    const result = await new ReadSeatAssignmentsUseCase(guardedDeps).readSeatAssignments({ workOrderId: 'wo-1' });
    expect(result).toMatchObject({ outcome: 'unavailable' });
    expect(raised).toBe(0);
  });

  it('rejects every execute input when no proxy detector is wired', async () => {
    const { deps } = makeDeps();
    const useCase = new ReadSeatAssignmentsUseCase({ ...deps, isProxy: undefined });
    for (const input of [{ workOrderId: 'wo-1' }, new Proxy({}, {}), 3, null] as unknown[]) {
      await expect(useCase.execute(input)).resolves.toEqual({ outcome: 'rejected', reason: 'request must be a plain object' });
    }
  });
});

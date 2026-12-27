/**
 * Covers the read-only lane history read: request validation (hostile input
 * pinned one by one, each answered as a typed `refused` result, never a
 * throw), plan and work-order lane resolution with aliases, cross-project
 * refusal, the attempt cap before any receipt read, receipt readings that
 * fail as `unknown` and never `none`, malformed answers of every port,
 * field-by-field projection without any receipt id, and the unwired throw.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { ReadLaneHistoryUseCase } from '../ReadLaneHistoryUseCase.use-case.js';
import type { ReadLaneHistoryDependencies } from '../ReadLaneHistoryUseCase.use-case.js';
import type {
  AcceptanceReceiptReadPort,
  ReadReceiptsForHeadResult,
  ReviewReceiptProjection,
} from '../../ports/out/AcceptanceReceiptReadPort.out-port.js';
import type { LanePlanRepositoryPort } from '../../ports/out/LanePlanRepositoryPort.out-port.js';
import {
  LANE_HISTORY_MAX_ATTEMPTS,
  LANE_HISTORY_MAX_RECEIPTS_PER_ATTEMPT,
} from '../../../domain/lane-history.js';
import { LANE_PLAN_LIMITS, PLANNED_LANE_MAX_ALIASES } from '../../../domain/lane-plan-records.js';
import { LIST_WORK_ORDERS_MAX_RECORDS } from '../../ports/in/ListWorkOrdersPort.in-port.js';
import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';

const BASE_COMMIT = 'b'.repeat(40);
const HEAD_A = 'a'.repeat(12);
const HEAD_B = 'c'.repeat(12);
const PROJECT = 'proj-a';
const PLAN_ID = 'plan-1';

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: PROJECT,
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'acme/repo',
    baseCommit: BASE_COMMIT,
    ownedPaths: [],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: '2026-10-01T08:00:00.000Z',
    updatedAtIso: '2026-10-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/lanes/attempt-1',
    baseCommit: BASE_COMMIT,
    state: 'collected',
    revision: 1,
    outcome: 'done',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: null,
      agent: null,
      model: 'model-x',
      variant: null,
    },
    createdAtIso: '2026-10-01T08:00:00.000Z',
    updatedAtIso: '2026-10-01T08:00:00.000Z',
    ...overrides,
  };
}

function reviewReceipt(overrides: Partial<ReviewReceiptProjection> = {}): ReviewReceiptProjection {
  return {
    receiptId: ('r'.repeat(16) + 'id') as unknown as ReviewReceiptProjection['receiptId'],
    kind: 'code-review',
    result: 'fail',
    findings: { blocker: 1, major: 2, minor: 3, nit: 4 },
    completedAtIso: '2026-10-01T09:00:00.000Z',
    ...overrides,
  };
}

const ARTIFACTS = {
  headCommit: HEAD_A,
  commitsSinceBase: [],
  collectedArtifactPaths: [],
  notes: 'present',
} as const;

/** The fields of a stored plan this read uses. */
function makePlan(lanes: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { projectId: PROJECT, planId: PLAN_ID, lanes, ...overrides };
}

/** Mutable fakes that record every call so tests can assert what was read. */
function makeDeps(config: {
  workOrders?: readonly WorkOrderRecord[];
  attemptsByWorkOrder?: ReadonlyMap<string, readonly AttemptRecord[]>;
  plan?: unknown;
  receipts?: ReadonlyMap<string, ReviewReceiptProjection[]>;
  receiptOutcome?: 'none' | 'unavailable' | 'throw';
  workOrderAnswer?: unknown;
  workOrdersAnswer?: unknown;
  attemptsAnswer?: unknown;
  receiptAnswer?: unknown;
  findWorkOrderThrows?: boolean;
  listWorkOrdersThrows?: boolean;
  listAttemptsThrows?: boolean;
  findLanePlanThrows?: boolean;
  withPlanRepo?: boolean;
  withReceipts?: boolean;
}): ReadLaneHistoryDependencies & {
  calls: { findWorkOrder: number; listWorkOrders: number; listAttempts: number; findLanePlan: number; readReceipts: number };
} {
  const calls = { findWorkOrder: 0, listWorkOrders: 0, listAttempts: 0, findLanePlan: 0, readReceipts: 0 };
  const workOrders = config.workOrders ?? [];
  const attemptsByWorkOrder = config.attemptsByWorkOrder ?? new Map();
  const receipts = config.receipts ?? new Map();
  const workOrderRepo = {
    async findWorkOrderById(workOrderId: string): Promise<WorkOrderRecord | null> {
      calls.findWorkOrder += 1;
      if (config.findWorkOrderThrows) {
        throw new Error('store down');
      }
      if ('workOrderAnswer' in config) {
        return config.workOrderAnswer as WorkOrderRecord | null;
      }
      return workOrders.find((order) => order.id === workOrderId) ?? null;
    },
    async listWorkOrdersByProject(): Promise<readonly WorkOrderRecord[]> {
      calls.listWorkOrders += 1;
      if (config.listWorkOrdersThrows) {
        throw new Error('store down');
      }
      if ('workOrdersAnswer' in config) {
        return config.workOrdersAnswer as readonly WorkOrderRecord[];
      }
      return workOrders;
    },
  };
  const attemptRepo = {
    async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
      calls.listAttempts += 1;
      if (config.listAttemptsThrows) {
        throw new Error('store down');
      }
      if ('attemptsAnswer' in config) {
        return config.attemptsAnswer as readonly AttemptRecord[];
      }
      return attemptsByWorkOrder.get(workOrderId) ?? [];
    },
  };
  const lanePlanRepo = {
    async findLanePlan(): Promise<null> {
      calls.findLanePlan += 1;
      if (config.findLanePlanThrows) {
        throw new Error('store down');
      }
      return ('plan' in config ? config.plan : null) as null;
    },
  } as unknown as Pick<LanePlanRepositoryPort, 'findLanePlan'>;
  const receiptPort = {
    async readReceiptsForHead(attemptId: string): Promise<ReadReceiptsForHeadResult> {
      calls.readReceipts += 1;
      if (config.receiptOutcome === 'throw') {
        throw new Error('evidence store down');
      }
      if ('receiptAnswer' in config) {
        return config.receiptAnswer as ReadReceiptsForHeadResult;
      }
      if (config.receiptOutcome === 'unavailable') {
        return { outcome: 'unavailable', reason: 'evidence-unreadable' };
      }
      if (config.receiptOutcome === 'none') {
        return { outcome: 'none' };
      }
      const found = receipts.get(attemptId);
      if (found === undefined) {
        return { outcome: 'none' };
      }
      return { outcome: 'found', verification: [], review: found };
    },
  } as unknown as Pick<AcceptanceReceiptReadPort, 'readReceiptsForHead'>;
  const deps: ReadLaneHistoryDependencies = {
    workOrderRepo,
    attemptRepo,
    isProxy: types.isProxy,
    ...(config.withPlanRepo ?? true ? { lanePlanRepo } : {}),
    ...(config.withReceipts ?? true ? { receipts: receiptPort } : {}),
  };
  return { ...deps, calls };
}

/** A work order registered under one lane id of the plan. */
function ofLane(id: string, laneId: string): WorkOrderRecord {
  return makeWorkOrder({ id, laneId, planRef: { projectId: PROJECT, planId: PLAN_ID, laneId } });
}

/** A plain, valid work-order lane request. */
function workOrderLane(): { lane: { kind: 'work-order'; projectId: string; workOrderId: string } } {
  return { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: 'wo-1' } };
}

function planLane(laneId = 'lane-1'): {
  lane: { kind: 'plan'; projectId: string; planId: string; laneId: string };
} {
  return { lane: { kind: 'plan', projectId: PROJECT, planId: PLAN_ID, laneId } };
}

function setUp(config: Parameters<typeof makeDeps>[0]): {
  useCase: ReadLaneHistoryUseCase;
  calls: ReturnType<typeof makeDeps>['calls'];
} {
  const deps = makeDeps(config);
  return { useCase: new ReadLaneHistoryUseCase(deps), calls: deps.calls };
}

describe('ReadLaneHistoryUseCase', () => {
  it('throws when not wired', async () => {
    const useCase = new ReadLaneHistoryUseCase();
    await expect(useCase.readLaneHistory(workOrderLane() as never)).rejects.toThrow(
      'Not implemented: ReadLaneHistoryUseCase',
    );
    await expect(useCase.execute(workOrderLane())).rejects.toThrow('Not implemented: ReadLaneHistoryUseCase');
  });

  it('reads one lane through both entry points', async () => {
    const attempt = makeAttempt({ artifacts: ARTIFACTS });
    const { useCase, calls } = setUp({
      workOrders: [makeWorkOrder()],
      attemptsByWorkOrder: new Map([['wo-1', [attempt]]]),
      withPlanRepo: false,
    });
    const viaPort = await useCase.readLaneHistory(workOrderLane());
    expect(viaPort).toMatchObject({ outcome: 'found' });
    const viaExecute = await useCase.execute(workOrderLane());
    expect(viaExecute).toEqual(viaPort);
    expect(calls.findWorkOrder).toBe(2);
    expect(calls.listAttempts).toBe(2);
    // The plan entry lookup is only for a plan lane.
    expect(calls.findLanePlan).toBe(0);
  });

  it('derives ordered attempts and per-head review rounds', async () => {
    const attemptA = makeAttempt({
      id: 'a-two',
      createdAtIso: '2026-10-01T09:00:00.000Z',
      artifacts: ARTIFACTS,
      seatSelection: { role: 'fix', seatIndex: 0, seatId: 'seat-1', model: 'model-y', tool: null, variant: null, agent: null },
      usage: {
        source: 'opencode-db',
        readAtIso: '2026-10-01T09:05:00.000Z',
        sessionId: 's-1',
        steps: 12,
        wallSeconds: 120,
        runnerMinutes: 2,
        tokensInput: 100,
        tokensOutput: 200,
        tokensReasoning: 0,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
        costUsd: 0.5,
        model: 'model-x',
        agent: null,
        reason: null,
      },
    });
    const attemptB = makeAttempt({
      id: 'a-one',
      createdAtIso: '2026-10-01T08:30:00.000Z',
      artifacts: ARTIFACTS,
    });
    const attemptNoHead = makeAttempt({ id: 'a-none', artifacts: null, createdAtIso: '2026-10-01T10:00:00.000Z' });
    const { useCase } = setUp({
      workOrders: [makeWorkOrder()],
      attemptsByWorkOrder: new Map([
        ['wo-1', [attemptA, attemptB, attemptNoHead]],
      ]),
      receipts: new Map([
        ['a-two', [reviewReceipt()]],
        ['a-one', [reviewReceipt({ kind: 'brief-check', result: 'pass', findings: { blocker: 0, major: 0, minor: 1, nit: 0 } })]],
      ]),
      withPlanRepo: false,
    });
    const result = await useCase.readLaneHistory(workOrderLane());
    if (result.outcome !== 'found') {
      throw new Error(`expected found, got ${JSON.stringify(result)}`);
    }
    expect(result.history.schemaVersion).toBe(1);
    // Attempts in creation order, oldest first.
    expect(result.history.attempts.map((attempt) => attempt.attemptId)).toEqual(['a-one', 'a-two', 'a-none']);
    // One head, both attempts grouped, rounds per attempt in the same head.
    expect(result.history.heads).toHaveLength(1);
    const head = result.history.heads[0];
    if (!head) {
      throw new Error('expected one head');
    }
    expect(head.headCommit).toBe(HEAD_A);
    expect(head.attemptIds).toEqual(['a-one', 'a-two']);
    expect(head.reviewStatus).toBe('read');
    expect(head.rounds).toEqual([
      {
        kind: 'brief-check',
        result: 'pass',
        blocker: 0,
        major: 0,
        minor: 1,
        nit: 0,
        completedAtIso: '2026-10-01T09:00:00.000Z',
      },
      {
        kind: 'code-review',
        result: 'fail',
        blocker: 1,
        major: 2,
        minor: 3,
        nit: 4,
        completedAtIso: '2026-10-01T09:00:00.000Z',
      },
    ]);
    // The projection carries exactly the derivation's fields, nothing else.
    const derived = result.history.attempts.find((attempt) => attempt.attemptId === 'a-two');
    if (!derived) {
      throw new Error('expected the derived attempt');
    }
    expect(derived).toEqual({
      attemptId: 'a-two',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      state: 'collected',
      createdAtIso: '2026-10-01T09:00:00.000Z',
      stopReason: 'unknown',
      seatRole: 'fix',
      model: 'model-x',
      headCommit: HEAD_A,
      usage: {
        status: 'measured',
        costUsd: 0.5,
        steps: 12,
        tokensInput: 100,
        tokensOutput: 200,
        runnerMinutes: 2,
      },
    });
    // The opaque receipt hash input never leaves the port.
    expect(JSON.stringify(result.history)).not.toMatch(/receiptId|r{16}id/);
  });

  it('answers found with an empty history for a plan entry with no work order', async () => {
    const { useCase, calls } = setUp({
      workOrders: [],
      plan: makePlan([{ laneId: 'lane-1', aliases: [] }]),
    });
    const result = await useCase.readLaneHistory(planLane());
    expect(result).toEqual({
      outcome: 'found',
      history: { schemaVersion: 1, attempts: [], heads: [] },
    });
    expect(calls.readReceipts).toBe(0);
  });

  it.each(['lane-1', 'lane-old'])('resolves a plan lane by planRef and the planned lane aliases, asked for as %s', async (laneId) => {
    const attemptOf = (id: string, workOrderId: string, headCommit: string): AttemptRecord =>
      makeAttempt({ id, workOrderId, artifacts: { ...ARTIFACTS, headCommit } });
    const { useCase, calls } = setUp({
      workOrders: [ofLane('wo-old', 'lane-old'), ofLane('wo-new', 'lane-1'), ofLane('wo-other', 'lane-2')],
      attemptsByWorkOrder: new Map([
        ['wo-old', [attemptOf('a-old', 'wo-old', HEAD_B)]],
        ['wo-new', [attemptOf('b-new', 'wo-new', HEAD_A)]],
      ]),
      plan: makePlan([{ laneId: 'lane-1', aliases: ['lane-old'] }, { laneId: 'lane-2', aliases: [] }]),
    });
    // A former id names the same lane, so the whole history is the answer to both.
    expect(await useCase.readLaneHistory(planLane(laneId))).toMatchObject({
      outcome: 'found',
      history: {
        attempts: [{ attemptId: 'a-old' }, { attemptId: 'b-new' }],
        heads: [{ headCommit: HEAD_B }, { headCommit: HEAD_A }],
      },
    });
    expect(calls.listAttempts).toBe(2);
  });

  it.each([
    ['there is no plan', null],
    ['the plan names other lanes only', makePlan([{ laneId: 'lane-2', aliases: [] }])],
  ])('answers found for a plan lane with a matching work order when %s', async (_name, plan) => {
    const { useCase, calls } = setUp({
      workOrders: [ofLane('wo-1', 'lane-1'), ofLane('wo-2', 'lane-2')],
      attemptsByWorkOrder: new Map([['wo-1', [makeAttempt()]]]),
      plan,
    });
    expect(await useCase.readLaneHistory(planLane())).toMatchObject({
      outcome: 'found',
      history: { attempts: [{ attemptId: 'attempt-1' }] },
    });
    expect(calls.listAttempts).toBe(1);
  });

  it('answers not-found for an unknown lane', async () => {
    // An unknown work order.
    const unknown = setUp({ workOrders: [], withPlanRepo: false });
    expect(await unknown.useCase.readLaneHistory(workOrderLane())).toEqual({ outcome: 'not-found' });
    expect(unknown.calls.listAttempts).toBe(0);
    // A cross-project work order.
    const crossProject = setUp({
      workOrders: [makeWorkOrder({ projectId: 'proj-b' })],
      withPlanRepo: false,
    });
    expect(await crossProject.useCase.readLaneHistory(workOrderLane())).toEqual({ outcome: 'not-found' });
    expect(crossProject.calls.listAttempts).toBe(0);
    // A plan lane with neither a plan entry nor a work order.
    const planless = setUp({ workOrders: [], plan: null });
    expect(await planless.useCase.readLaneHistory(planLane())).toEqual({ outcome: 'not-found' });
    expect(planless.calls.listAttempts).toBe(0);
    // A plan lane whose entry names another lane.
    const otherLane = setUp({
      workOrders: [],
      plan: makePlan([{ laneId: 'lane-2', aliases: [] }]),
    });
    expect(await otherLane.useCase.readLaneHistory(planLane())).toEqual({ outcome: 'not-found' });
  });

  it('keeps a failed read apart from an empty lane', async () => {
    const lanes = { 'work-order': workOrderLane(), plan: planLane() };
    const reads: readonly (readonly [keyof typeof lanes, Parameters<typeof makeDeps>[0], unknown])[] = [
      ['work-order', { findWorkOrderThrows: true }, refusedAs('unavailable')],
      ['work-order', { workOrders: [makeWorkOrder()], listAttemptsThrows: true }, refusedAs('unavailable')],
      ['plan', { findLanePlanThrows: true }, refusedAs('unavailable')],
      ['plan', { plan: null, listWorkOrdersThrows: true }, refusedAs('unavailable')],
      // Without the plan store the former ids of the lane are not known.
      ['plan', { workOrders: [ofLane('wo-1', 'lane-1')], withPlanRepo: false }, refusedAs('unavailable')],
      ['plan', { plan: null, workOrdersAnswer: { notAnArray: true } }, refusedAs('unreadable-input')],
      // Contrast: a genuinely empty lane is found with an empty history.
      ['work-order', { workOrders: [makeWorkOrder()] }, { outcome: 'found', history: { schemaVersion: 1, attempts: [], heads: [] } }],
    ];
    for (const [kind, config, expected] of reads) {
      expect(await setUp(config).useCase.readLaneHistory(lanes[kind])).toEqual(expected);
    }
  });

  it('refuses too many attempts', async () => {
    // Every attempt has a head, so an uncapped read would ask for receipts.
    const attemptsOf = (workOrderId: string, count: number): readonly AttemptRecord[] =>
      Array.from({ length: count }, (_unused, index) =>
        makeAttempt({ id: `${workOrderId}-attempt-${index}`, workOrderId, artifacts: ARTIFACTS }),
      );
    const half = Math.floor(LANE_HISTORY_MAX_ATTEMPTS / 2);
    const twoOrders = (secondCount: number): Parameters<typeof makeDeps>[0] => ({
      workOrders: ['lane-1', 'lane-2', 'lane-3'].map((laneId, index) => ofLane(`wo-${index + 1}`, laneId)),
      attemptsByWorkOrder: new Map([
        ['wo-1', attemptsOf('wo-1', half)],
        ['wo-2', attemptsOf('wo-2', secondCount)],
      ]),
      plan: makePlan([{ laneId: 'lane-1', aliases: ['lane-2', 'lane-3'] }]),
    });
    // Neither work order is over the cap alone; both together are, by one, so
    // the third is not asked for.
    const overCap = setUp(twoOrders(LANE_HISTORY_MAX_ATTEMPTS - half + 1));
    expect(await overCap.useCase.readLaneHistory(planLane())).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(overCap.calls.listAttempts).toBe(2);
    // The cap is applied before the first receipt read.
    expect(overCap.calls.readReceipts).toBe(0);
    // Exactly at the cap is accepted, and every head is read.
    const atCap = setUp(twoOrders(LANE_HISTORY_MAX_ATTEMPTS - half));
    expect(await atCap.useCase.readLaneHistory(planLane())).toMatchObject({ outcome: 'found' });
    expect(atCap.calls.readReceipts).toBe(LANE_HISTORY_MAX_ATTEMPTS);
    // One work order over the cap on its own is refused the same way.
    const single = setUp({
      workOrders: [makeWorkOrder()],
      attemptsByWorkOrder: new Map([['wo-1', attemptsOf('wo-1', LANE_HISTORY_MAX_ATTEMPTS + 1)]]),
    });
    expect(await single.useCase.readLaneHistory(workOrderLane())).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(single.calls.readReceipts).toBe(0);
  });

  it('never reads a failed receipt read as none', async () => {
    const readings = [
      [{ receiptOutcome: 'throw' }, 'unknown'],
      [{ receiptOutcome: 'unavailable' }, 'unknown'],
      [{ withReceipts: false }, 'unknown'],
      // Contrast: a `none` answer reads `none`, which is not `unknown`.
      [{ receiptOutcome: 'none' }, 'none'],
    ] as const;
    for (const [config, reviewStatus] of readings) {
      const attemptsAnswer = [makeAttempt({ artifacts: ARTIFACTS })];
      const { useCase } = setUp({ workOrders: [makeWorkOrder()], attemptsAnswer, ...config });
      expect(await useCase.readLaneHistory(workOrderLane())).toMatchObject({
        outcome: 'found',
        history: { heads: [{ headCommit: HEAD_A, reviewStatus, rounds: [] }] },
      });
    }
  });

  it('refuses a malformed request before reading', async () => {
    const { useCase, calls } = setUp({ workOrders: [makeWorkOrder()], withPlanRepo: false });
    const refusals = [
      null,
      undefined,
      42,
      'lane',
      [], // an array passed as the request
      [workOrderLane()], // an array wrapping a valid-looking request
      {}, // no lane
      { lane: workOrderLane()['lane'], extra: 1 }, // an extra own key
      { lane: 42 }, // a non-object lane
      { lane: [] }, // an array as the lane
      { lane: { kind: 'plan', projectId: PROJECT, planId: PLAN_ID } }, // a missing key
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: 'wo-1', extra: 1 } }, // an extra lane key
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: 'wo-1' }, extra: 1 },
      { lane: { kind: 'nope', projectId: PROJECT, planId: PLAN_ID, laneId: 'lane-1' } },
      { lane: { kind: 'plan', projectId: 42, planId: PLAN_ID, laneId: 'lane-1' } }, // a number where a string is declared
      { lane: { kind: 42, projectId: PROJECT, planId: PLAN_ID, laneId: 'lane-1' } },
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: '' } }, // an empty id
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: 'w'.repeat(129) } }, // an over-long id
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: 'bad/id' } }, // ids never contain `/`
      { lane: { kind: 'plan', projectId: PROJECT, planId: PLAN_ID, laneId: '-lane' } }, // must start alphanumerically
      { lane: { kind: 'work-order', projectId: PROJECT, workOrderId: {} } }, // an object where a string is declared
      { lane: { kind: 'work-order', projectId: 'p/1', workOrderId: 'wo-1' } }, // a bad project id
    ];
    for (const request of refusals) {
      expect(await useCase.readLaneHistory(request as never)).toEqual(refusedAs('invalid-request'));
    }
    expect(calls.findWorkOrder).toBe(0);
    expect(calls.listWorkOrders).toBe(0);
    expect(calls.listAttempts).toBe(0);
    expect(calls.findLanePlan).toBe(0);
    expect(calls.readReceipts).toBe(0);
  });

  it('refuses hostile input with a typed result, never a throw', async () => {
    const { useCase, calls } = setUp({ workOrders: [makeWorkOrder()], withPlanRepo: false });
    const refused: readonly unknown[] = [
      // A hostile object with a throwing getter, as the request and as the lane.
      new Proxy(
        {},
        {
          get() {
            throw new Error('getter trap');
          },
        },
      ),
      { get lane(): never { throw new Error('getter trap'); } },
      // A Proxy wrapping a valid-looking record.
      new Proxy(workOrderLane(), {}),
      // An array-like object with a lying or enormous length, as the request
      // and as the lane.
      { length: 2 ** 32, 0: 'x' },
      { lane: { length: 2 ** 32, 0: 'x' } },
      // An array-like with a negative length.
      { length: -1 },
    ];
    for (const request of refused) {
      expect(await useCase.readLaneHistory(request as never)).toEqual(refusedAs('invalid-request'));
    }
    // An accessor on the lane record is refused, and the getter never runs.
    let getterRan = false;
    const accessorLane = {
      lane: new Proxy(
        { kind: 'work-order', projectId: PROJECT, workOrderId: 'wo-1' },
        {
          get(_target, key) {
            if (key === 'workOrderId') {
              getterRan = true;
              return 'wo-1';
            }
            return Reflect.get(_target, key);
          },
        },
      ),
    };
    expect(await useCase.readLaneHistory(accessorLane as never)).toEqual(refusedAs('invalid-request'));
    expect(getterRan).toBe(false);
    // A plain accessor property, on the request and on the lane.
    const readWorkOrderId = (): string => {
      getterRan = true;
      return 'wo-1';
    };
    const accessors: readonly unknown[] = [
      Object.defineProperty({}, 'lane', { enumerable: true, get: () => ({ ...workOrderLane().lane, workOrderId: readWorkOrderId() }) }),
      { lane: Object.defineProperty({ kind: 'work-order', projectId: PROJECT }, 'workOrderId', { enumerable: true, get: readWorkOrderId }) },
    ];
    for (const request of accessors) {
      expect(await useCase.readLaneHistory(request as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(getterRan).toBe(false);
    // An array hole as the lane (the request declares no array field, so any
    // array there is refused before a hole could even be reached).
    const holed = new Array(3);
    holed[2] = workOrderLane()['lane'];
    expect(await useCase.readLaneHistory({ lane: holed } as never)).toEqual(refusedAs('invalid-request'));
    // Prototype-polluting keys on the lane record.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = { kind: 'work-order', projectId: PROJECT, workOrderId: 'wo-1' };
      Object.defineProperty(polluted, key, { value: 'x', enumerable: true, writable: true, configurable: true });
      expect(await useCase.readLaneHistory({ lane: polluted } as never)).toEqual(refusedAs('invalid-request'));
    }
    // A request wide enough to matter is bounded by its own key count.
    const wide: Record<string, unknown> = workOrderLane();
    for (let index = 0; index < 64; index += 1) {
      wide[`extra-${index}`] = index;
    }
    expect(await useCase.readLaneHistory(wide as never)).toEqual(refusedAs('invalid-request'));
    expect(calls.findWorkOrder).toBe(0);
    expect(calls.listAttempts).toBe(0);
  });

  it('maps a typed derivation refusal to refused, never to success', async () => {
    // An attempt record whose creation time is not a parseable instant is
    // refused by the derivation; the use case surfaces the typed reason
    // instead of succeeding with a partial history.
    const unreadable = makeAttempt({ createdAtIso: 'not-an-instant' });
    const { useCase } = setUp({ workOrders: [makeWorkOrder()], attemptsByWorkOrder: new Map([['wo-1', [unreadable]]]), withPlanRepo: false });
    expect(await useCase.readLaneHistory(workOrderLane())).toEqual({
      outcome: 'refused',
      reason: 'invalid-input',
    });
  });

  type Case = readonly [string, unknown];
  /** Values that are never a plain data record, whatever the port. */
  const NOT_RECORDS: readonly Case[] = [
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['a string', 'row'],
    ['an array', []],
    ['a class instance', new Date(0)],
    ['a function', () => ({})],
  ];
  const ids = (count: number): string[] => Array.from({ length: count }, (_unused, index) => `x-${index}`);
  const refusedAs = (reason: string): unknown => ({ outcome: 'refused', reason });
  /** One case per key: `record` with that required field missing. */
  const lacking = (what: string, record: object, keys: readonly string[], wrap: (value: object) => unknown = (value) => value): Case[] =>
    keys.map((key) => [`${what} without ${key}`, wrap(Object.fromEntries(Object.entries(record).filter(([name]) => name !== key)))]);
  /** `record` with `key` behind a getter that throws when it runs. */
  const withAccessor = (record: object, key: string): unknown =>
    Object.defineProperty({ ...record }, key, {
      enumerable: true,
      get() {
        throw new Error('getter ran');
      },
    });
  /** A Proxy that answers exactly like `record`, so only the detector tells them apart. */
  const proxied = (record: object): unknown => new Proxy(record, {});

  /** The usage fields a stored record must have. */
  const USAGE = { source: 'agy-run', costUsd: 0, steps: null, tokensInput: null, tokensOutput: null };

  describe('malformed attempt answers', () => {
    const good = makeAttempt({ id: 'good', artifacts: ARTIFACTS });
    const refusal = async (answer: unknown): Promise<unknown> => {
      const { useCase, calls } = setUp({ workOrders: [makeWorkOrder()], attemptsAnswer: answer });
      const result = await useCase.readLaneHistory(workOrderLane());
      // The good attempt before the malformed one is not looked up either.
      expect(calls.readReceipts).toBe(0);
      return result;
    };

    it.each<Case>([
      ...NOT_RECORDS,
      ['a Proxy', proxied(makeAttempt())],
      ['an accessor', withAccessor(makeAttempt(), 'id')],
      ['an attempt of another work order', makeAttempt({ workOrderId: 'wo-9' })],
      ['artifacts that are no record', { ...makeAttempt(), artifacts: 42 }],
      ['a runner that is no record', { ...makeAttempt(), runner: [] }],
      ['a seat selection that is no record', { ...makeAttempt(), seatSelection: 'seat' }],
      ['usage that is no record', { ...makeAttempt(), usage: 0 }],
      ...lacking('an attempt', good, ['id', 'workOrderId', 'kind', 'fixNumber', 'priorAttemptId', 'state', 'createdAtIso', 'artifacts']),
      ...lacking('artifacts', ARTIFACTS, ['headCommit'], (artifacts) => ({ ...makeAttempt(), artifacts })),
      ...lacking('a runner', { model: null }, ['model'], (runner) => ({ ...makeAttempt(), runner })),
      ...lacking('a seat selection', { role: 'fix', model: 'm' }, ['role', 'model'], (seatSelection) => ({ ...makeAttempt(), seatSelection })),
      ...lacking('usage', USAGE, Object.keys(USAGE), (usage) => ({ ...makeAttempt(), usage })),
      ['a Proxy as artifacts', { ...makeAttempt(), artifacts: proxied(ARTIFACTS) }],
    ])('refuses a row that is %s as unreadable-input', async (_name, row) => {
      expect(await refusal([good, row])).toEqual(refusedAs('unreadable-input'));
    });

    it.each<Case>([
      ['a sparse list', Object.assign(new Array(2), { 0: good })],
      ['a Proxy list', new Proxy([good], {})],
      ['a list with an extra key', Object.assign([good], { extra: 1 })],
      ['an array-like object', { length: 1, 0: good }],
      ['null', null],
      ['undefined', undefined],
    ])('refuses %s as unreadable-input', async (_name, answer) => {
      expect(await refusal(answer)).toEqual(refusedAs('unreadable-input'));
    });

    it.each<Case>([
      ['an id that is no string', { ...makeAttempt(), id: 42 }],
      ['a head that is no commit', { ...makeAttempt(), artifacts: { ...ARTIFACTS, headCommit: 'main' } }],
      ['an unknown state', { ...makeAttempt(), state: 'nope' }],
      ['a repeated id', good],
    ])('refuses %s before a receipt is read', async (_name, row) => {
      expect(await refusal([good, row])).toEqual(refusedAs('invalid-input'));
    });
  });

  it.each<Case>([
    ...NOT_RECORDS.filter(([name]) => name !== 'null'),
    ['a Proxy', proxied(makeWorkOrder())],
    ['an accessor', withAccessor(makeWorkOrder(), 'projectId')],
    ...lacking('a work order', makeWorkOrder(), ['id', 'projectId']),
    ['another work order', makeWorkOrder({ id: 'wo-9' })],
    ['a work order with a malformed planRef', { ...makeWorkOrder(), planRef: 42 }],
  ])('refuses a work order answer that is %s', async (_name, answer) => {
    const { useCase, calls } = setUp({ workOrderAnswer: answer });
    expect(await useCase.readLaneHistory(workOrderLane())).toEqual(refusedAs('unreadable-input'));
    expect(calls.listAttempts).toBe(0);
  });

  it.each<Case>([
    ...NOT_RECORDS,
    ['a Proxy', proxied(makeWorkOrder())],
    ['the same work order again', ofLane('wo-1', 'lane-2')],
    ...lacking('a work order', makeWorkOrder(), ['id', 'projectId']),
    ...lacking('a planRef', ofLane('wo-2', 'lane-1').planRef ?? {}, ['projectId', 'planId', 'laneId'], (planRef) => ({ ...makeWorkOrder({ id: 'wo-2' }), planRef })),
  ])('refuses a work order list with a row that is %s', async (_name, row) => {
    const { useCase, calls } = setUp({ workOrdersAnswer: [ofLane('wo-1', 'lane-1'), row], plan: null });
    expect(await useCase.readLaneHistory(planLane())).toEqual(refusedAs('unreadable-input'));
    expect(calls.listAttempts).toBe(0);
  });

  it.each<Case>([
    ...NOT_RECORDS.filter(([name]) => name !== 'null'),
    ['a Proxy', proxied(makePlan([]))],
    ['another plan', makePlan([], { planId: 'plan-9' })],
    ['a plan of another project', makePlan([], { projectId: 'proj-b' })],
    ...lacking('a plan', makePlan([]), ['projectId', 'planId', 'lanes']),
    ['a plan with a null lane', makePlan([null])],
    ...lacking('a planned lane', { laneId: 'lane-1', aliases: [] }, ['laneId', 'aliases'], (lane) => makePlan([lane])),
    ['a plan with a lane id twice', makePlan([{ laneId: 'lane-1', aliases: ['lane-old'] }, { laneId: 'lane-1', aliases: [] }])],
    ['a plan with a former id twice', makePlan([{ laneId: 'lane-1', aliases: ['lane-old'] }, { laneId: 'lane-2', aliases: ['lane-old'] }])],
    ['a plan with a former id in use', makePlan([{ laneId: 'lane-1', aliases: [] }, { laneId: 'lane-2', aliases: ['lane-1'] }])],
    ['a lane with a malformed alias', makePlan([{ laneId: 'lane-1', aliases: [42] }])],
  ])('refuses a plan answer that is %s, never as not-found', async (_name, plan) => {
    const { useCase, calls } = setUp({ workOrders: [], plan });
    expect(await useCase.readLaneHistory(planLane())).toEqual(refusedAs('unreadable-input'));
    expect(calls.listWorkOrders).toBe(0);
  });

  it.each<readonly [string, number, (count: number) => Parameters<typeof makeDeps>[0], keyof ReturnType<typeof makeDeps>['calls']]>([
    ['planned lanes', LANE_PLAN_LIMITS.lanes, (count) => ({ plan: makePlan(ids(count).map((id) => ({ laneId: id, aliases: [] }))) }), 'listWorkOrders'],
    ['former ids of a lane', PLANNED_LANE_MAX_ALIASES, (count) => ({ plan: makePlan([{ laneId: 'lane-1', aliases: ids(count) }]) }), 'listWorkOrders'],
    ['work orders in the project', LIST_WORK_ORDERS_MAX_RECORDS, (count) => ({ workOrders: ids(count).map((id) => ofLane(id, id === 'x-0' ? 'lane-1' : 'lane-9')) }), 'listAttempts'],
    ['work orders of the lane', LANE_HISTORY_MAX_ATTEMPTS, (count) => ({ workOrders: ids(count).map((id) => ofLane(id, 'lane-1')) }), 'listAttempts'],
  ])('refuses too many %s before the next read', async (_name, limit, config, nextRead) => {
    const over = setUp(config(limit + 1));
    expect(await over.useCase.readLaneHistory(planLane())).toEqual(refusedAs('too-large'));
    expect(over.calls[nextRead]).toBe(0);
    const atLimit = setUp(config(limit));
    expect(await atLimit.useCase.readLaneHistory(planLane())).not.toMatchObject({ outcome: 'refused' });
    expect(atLimit.calls[nextRead]).toBeGreaterThan(0);
  });

  it('leaves out work orders of another project, plan or lane', async () => {
    const ref = { projectId: PROJECT, planId: PLAN_ID, laneId: 'lane-1' };
    const { useCase, calls } = setUp({
      workOrders: [
        makeWorkOrder({ id: 'wo-1', projectId: 'proj-b', planRef: ref }),
        makeWorkOrder({ id: 'wo-2', planRef: { ...ref, projectId: 'proj-b' } }),
        makeWorkOrder({ id: 'wo-3', planRef: { ...ref, planId: 'plan-9' } }),
        makeWorkOrder({ id: 'wo-4', planRef: { ...ref, laneId: 'lane-9' } }),
        makeWorkOrder({ id: 'wo-5' }),
      ],
    });
    expect(await useCase.readLaneHistory(planLane())).toEqual({ outcome: 'not-found' });
    expect(calls.listAttempts).toBe(0);
  });

  describe('malformed receipt answers', () => {
    const found = (review: unknown): unknown => ({ outcome: 'found', verification: [], review });
    const read = (receiptAnswer: unknown): Promise<unknown> =>
      setUp({
        workOrders: [makeWorkOrder()],
        attemptsAnswer: [makeAttempt({ artifacts: ARTIFACTS })],
        receiptAnswer,
      }).useCase.readLaneHistory(workOrderLane());
    const headWith = (reviewStatus: string, rounds: unknown): object => ({
      outcome: 'found',
      history: { heads: [{ headCommit: HEAD_A, attemptIds: ['attempt-1'], reviewStatus, rounds }] },
    });

    it.each<Case>([
      ...NOT_RECORDS,
      ['a Proxy', proxied({ outcome: 'none' })],
      ['an accessor', withAccessor({}, 'outcome')],
      ['an unknown outcome', { outcome: 'empty' }],
      ['found without a review list', { outcome: 'found', verification: [] }],
      ['a review that is no list', found({ length: 0 })],
      ['a sparse review', found(new Array(1))],
      ['a Proxy as the review', found(new Proxy([], {}))],
      ...NOT_RECORDS.map(([name, row]) => [`a review row that is ${name}`, found([reviewReceipt(), row])] as const),
      ['a Proxy as a review row', found([proxied(reviewReceipt())])],
      ['a review row with an accessor', found([withAccessor(reviewReceipt(), 'kind')])],
      ['null findings', found([{ ...reviewReceipt(), findings: null }])],
      ...lacking('a review row', reviewReceipt(), ['kind', 'result', 'findings', 'completedAtIso'], (row) => found([row])),
      ...lacking('findings', reviewReceipt().findings, ['blocker', 'major', 'minor', 'nit'], (findings) => found([{ ...reviewReceipt(), findings }])),
      ['a negative finding count', found([{ ...reviewReceipt(), findings: { blocker: -1, major: 0, minor: 0, nit: 0 } }])],
      ['an unknown review kind', found([{ ...reviewReceipt(), kind: 'nope' }])],
      ['an unknown review result', found([{ ...reviewReceipt(), result: 'nope' }])],
      ['a completion time that is no instant', found([{ ...reviewReceipt(), completedAtIso: 'soon' }])],
    ])('reads the head as unknown for %s', async (_name, answer) => {
      expect(await read(answer)).toMatchObject(headWith('unknown', []));
    });

    it('reads a well-formed answer and an empty review apart from unknown', async () => {
      // The receipt id is not handed on: one the derivation would refuse changes nothing.
      const receiptId = 'r'.repeat(5000) as unknown as ReviewReceiptProjection['receiptId'];
      expect(await read(found([reviewReceipt({ receiptId })]))).toMatchObject(headWith('read', [{ blocker: 1, nit: 4 }]));
      expect(await read(found([]))).toMatchObject(headWith('none', []));
    });

    it('refuses more reviews than one attempt may have', async () => {
      const reviews = Array.from({ length: LANE_HISTORY_MAX_RECEIPTS_PER_ATTEMPT }, () => reviewReceipt());
      expect(await read(found(reviews))).toMatchObject(headWith('read', reviews.map(() => ({ kind: 'code-review' }))));
      expect(await read(found([...reviews, reviewReceipt()]))).toEqual(refusedAs('too-large'));
    });
  });

  it('shows usage that is not known as not known, never as zero', async () => {
    const usage = { ...USAGE, reason: 'x'.repeat(5000) };
    const { useCase } = setUp({
      workOrders: [makeWorkOrder()],
      attemptsAnswer: [
        // None of the optional fields is there.
        makeAttempt({ id: 'a-absent', runner: undefined }),
        { ...makeAttempt({ id: 'b-partial' }), usage },
        { ...makeAttempt({ id: 'c-unavailable' }), usage: { ...USAGE, source: 'unavailable' } },
      ],
    });
    const result = await useCase.readLaneHistory(workOrderLane());
    if (result.outcome !== 'found') {
      throw new Error(`expected found, got ${JSON.stringify(result)}`);
    }
    expect(result.history.attempts.map((attempt) => attempt.usage)).toEqual([
      { status: 'not-measured' },
      { status: 'measured', costUsd: 0, steps: null, tokensInput: null, tokensOutput: null, runnerMinutes: null },
      { status: 'unavailable' },
    ]);
  });
});

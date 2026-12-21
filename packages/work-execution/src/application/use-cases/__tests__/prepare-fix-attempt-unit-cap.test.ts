import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { PrepareFixAttemptDependencies } from '../PrepareFixAttemptUseCase.use-case.js';

const PROJECT_ID = 'project-1';
const LANE_ID = 'lane-1';
const WORK_ORDER_ID = 'work-order-1';
const ESCALATION_SEAT_ID = 'escalation-seat';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-initial',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-initial',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-12-20T08:00:00.000Z',
    updatedAtIso: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function fixAttempt(
  id: string,
  workOrderId: string,
  options: { readonly seatId?: string; readonly fixNumber?: number } = {},
): AttemptRecord {
  // A stored fix attempt always carries a readable seat selection; a seatless
  // fixture would now fail closed as an unreadable historical attempt.
  const seatId = options.seatId ?? 'fix-seat';
  return attempt({
    id,
    workOrderId,
    kind: 'fix',
    fixNumber: options.fixNumber ?? 1,
    priorAttemptId: 'attempt-initial',
    seatSelection: {
      role: 'fix' as const,
      seatIndex: 0,
      seatId,
      model: 'model-1',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
  });
}

function workOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-1',
    laneId: LANE_ID,
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/app/**'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: '2026-12-20T08:00:00.000Z',
    updatedAtIso: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function makeAttemptRepo(seed: readonly AttemptRecord[], listedOverride?: unknown) {
  const attempts = new Map<string, AttemptRecord>(seed.map((value) => [value.id, value]));
  let saveCalls = 0;
  return {
    attempts,
    saveCalls: () => saveCalls,
    async saveAttempt(record: AttemptRecord): Promise<void> {
      saveCalls += 1;
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
      return (listedOverride ?? [...attempts.values()].filter((value) => value.workOrderId === workOrderId)) as readonly AttemptRecord[];
    },
    async listAllAttempts(): Promise<readonly AttemptRecord[]> {
      return [...attempts.values()];
    },
  };
}

function makeWorkOrderRepo(options: {
  readonly current?: unknown;
  readonly listed?: unknown;
  readonly findError?: Error;
  readonly listError?: Error;
}): Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'> {
  return {
    async findWorkOrderById(): Promise<WorkOrderRecord | null> {
      if (options.findError !== undefined) {
        throw options.findError;
      }
      return (options.current ?? null) as WorkOrderRecord | null;
    },
    async listWorkOrdersByProject(): Promise<readonly WorkOrderRecord[]> {
      if (options.listError !== undefined) {
        throw options.listError;
      }
      return (options.listed ?? []) as readonly WorkOrderRecord[];
    },
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    fixAttemptId: 'attempt-fix-1',
    workOrderId: WORK_ORDER_ID,
    priorAttemptId: 'attempt-initial',
    numberedFixes: ['1. fix the finding'],
    nowIso: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'first-seat', model: 'model-1', tool: 'opencode' as const }],
  fix: [{ id: ESCALATION_SEAT_ID, model: 'model-1', tool: 'opencode' as const }],
  review: [],
};

describe('PrepareFixAttemptUseCase unit-wide fix cap', () => {
  it('preserves legacy preparation when no work-order repository is wired', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.saveCalls()).toBe(1);
  });

  it('refuses a known-absent work order with unit-fix-cap-no-work-order', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current: null });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-no-work-order' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses the third prior fix attempt across two work orders sharing the unit', async () => {
    const current = workOrder();
    const rerun = workOrder({ id: 'work-order-2', revision: 1 });
    const attemptRepo = makeAttemptRepo([
      attempt(),
      fixAttempt('fix-1', WORK_ORDER_ID, { fixNumber: 1 }),
      fixAttempt('fix-2', rerun.id, { fixNumber: 1 }),
      fixAttempt('fix-3', rerun.id, { fixNumber: 2 }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, rerun] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-reached' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('allows a third fix attempt when the unit holds two across two work orders', async () => {
    const current = workOrder();
    const rerun = workOrder({ id: 'work-order-2' });
    const attemptRepo = makeAttemptRepo([
      attempt(),
      fixAttempt('fix-1', WORK_ORDER_ID, { fixNumber: 1 }),
      fixAttempt('fix-2', rerun.id, { fixNumber: 1 }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, rerun] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.saveCalls()).toBe(1);
  });

  it.each([
    [2, 'prepared', undefined],
    [3, 'refused', 'unit-fix-cap-reached'],
  ])('reads a project of 3000 work orders: %i unit fixes gives %s', async (fixes, outcome, reason) => {
    const current = workOrder();
    const others = Array.from({ length: 2_999 }, (_, index) =>
      workOrder({ id: `other-${index}`, laneId: `other-lane-${index}` }),
    );
    const attemptRepo = makeAttemptRepo([
      attempt(),
      ...Array.from({ length: fixes }, (_, index) => fixAttempt(`fix-${index}`, WORK_ORDER_ID)),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [...others, current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe(outcome);
    expect('reason' in result ? result.reason : undefined).toBe(reason);
  });

  it('refuses a unit of more than 512 work orders without reading the attempts of the other work orders', async () => {
    const listed = Array.from({ length: 513 }, (_, index) => workOrder({ id: `work-order-${index + 1}` }));
    const attemptRepo = makeAttemptRepo([attempt()]);
    const listedIds: string[] = [];
    const counted = {
      ...attemptRepo,
      async listAttemptsByWorkOrder(id: string) {
        listedIds.push(id);
        return attemptRepo.listAttemptsByWorkOrder(id);
      },
    };
    const workOrderRepo = makeWorkOrderRepo({ current: listed[0], listed });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo: counted, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    // The sibling check reads the current work order once.
    expect(listedIds).toEqual([WORK_ORDER_ID]);
  });

  it('counts the current work order when the project list omits it', async () => {
    const attemptRepo = makeAttemptRepo([
      attempt(),
      ...[1, 2, 3].map((n) => fixAttempt(`fix-${n}`, WORK_ORDER_ID, { fixNumber: n })),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current: workOrder(), listed: [] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-reached' });
  });

  it('counts a work order whose record carries a field this version does not know', async () => {
    const current = { ...workOrder(), addedLater: 'value' };
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
  });

  it('fails closed with unit-fix-cap-unreadable when the store answers a different work order', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current: workOrder({ id: 'work-order-2' }), listed: [] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['a record without a lane', { id: 'work-order-2', projectId: PROJECT_ID }],
  ])('fails closed with unit-fix-cap-unreadable when the project list holds %s', async (_label, entry) => {
    const current = workOrder();
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, entry] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable for a stored attempt of an unknown kind', async () => {
    const current = workOrder();
    const unknown = attempt({ id: 'attempt-other', kind: 'other' as AttemptRecord['kind'] });
    const attemptRepo = makeAttemptRepo([attempt(), unknown]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('answers a repeated request for a saved fix attempt as existing when the unit is at its cap', async () => {
    const current = workOrder();
    const attemptRepo = makeAttemptRepo([
      attempt(),
      ...['fix-1', 'fix-2', 'attempt-fix-1'].map((id) => fixAttempt(id, WORK_ORDER_ID)),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'Fix attempt id already exists: attempt-fix-1' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses a prior escalation attempt on the same seat across work orders', async () => {
    const current = workOrder();
    const rerun = workOrder({ id: 'work-order-2', revision: 1 });
    const attemptRepo = makeAttemptRepo([
      attempt({ seatPlan: SEAT_PLAN }),
      fixAttempt('fix-escalation', rerun.id, { seatId: ESCALATION_SEAT_ID }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, rerun] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request({ escalationSeatId: ESCALATION_SEAT_ID }));

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-escalation-cap-reached' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses a historical fix with a missing seat selection as unit-fix-cap-unreadable', async () => {
    const current = workOrder();
    const historicalFix = attempt({
      id: 'fix-legacy-missing-seat',
      workOrderId: current.id,
      kind: 'fix',
      fixNumber: 1,
    });
    const attemptRepo = makeAttemptRepo([attempt({ seatPlan: SEAT_PLAN }), historicalFix]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request({ escalationSeatId: ESCALATION_SEAT_ID }));

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('refuses a historical fix with a null seat selection as unit-fix-cap-unreadable', async () => {
    const current = workOrder();
    const historicalFix = attempt({
      id: 'fix-legacy-null-seat',
      workOrderId: current.id,
      kind: 'fix',
      fixNumber: 1,
      seatSelection: null,
    });
    const attemptRepo = makeAttemptRepo([attempt({ seatPlan: SEAT_PLAN }), historicalFix]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request({ escalationSeatId: ESCALATION_SEAT_ID }));

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it.each([['a blank', ' '], ['a non-string', 7]])('refuses a historical fix with %s seat id as unit-fix-cap-unreadable', async (_label, seatId) => {
    const current = workOrder();
    const historicalFix = fixAttempt('fix-1', current.id, { seatId: seatId as string });
    const attemptRepo = makeAttemptRepo([attempt(), historicalFix]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('does not count fix attempts from a different lane toward the unit', async () => {
    const current = workOrder();
    const otherLane = workOrder({ id: 'work-order-2', laneId: 'lane-2', revision: 1 });
    const attemptRepo = makeAttemptRepo([
      attempt(),
      fixAttempt('fix-1', otherLane.id, { fixNumber: 1 }),
      fixAttempt('fix-2', otherLane.id, { fixNumber: 2 }),
      fixAttempt('fix-3', otherLane.id, { fixNumber: 3 }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, otherLane] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.saveCalls()).toBe(1);
  });

  it('does not count fix attempts from a different project toward the unit', async () => {
    const current = workOrder();
    const otherProject = workOrder({ id: 'work-order-2', projectId: 'project-2', revision: 1 });
    const attemptRepo = makeAttemptRepo([
      attempt(),
      fixAttempt('fix-1', otherProject.id, { fixNumber: 1 }),
      fixAttempt('fix-2', otherProject.id, { fixNumber: 2 }),
      fixAttempt('fix-3', otherProject.id, { fixNumber: 3 }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, otherProject] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.saveCalls()).toBe(1);
  });

  it('forwards a custom unit fix cap to the evaluator', async () => {
    const current = workOrder();
    const attemptRepo = makeAttemptRepo([attempt(), fixAttempt('fix-1', current.id)]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({
      attemptRepo,
      workOrderRepo,
      maxFixAttemptsPerUnit: 1,
      isProxy: types.isProxy,
    });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-reached' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('forwards a custom unit escalation cap to the evaluator', async () => {
    const current = workOrder();
    const rerun = workOrder({ id: 'work-order-2', revision: 1 });
    const attemptRepo = makeAttemptRepo([
      attempt({ seatPlan: SEAT_PLAN }),
      fixAttempt('fix-escalation', rerun.id, { seatId: ESCALATION_SEAT_ID }),
    ]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current, rerun] });
    const useCase = new PrepareFixAttemptUseCase({
      attemptRepo,
      workOrderRepo,
      maxEscalationAttemptsPerUnit: 2,
      isProxy: types.isProxy,
    });

    const result = await useCase.prepareFixAttempt(request({ escalationSeatId: ESCALATION_SEAT_ID }));

    expect(result.outcome).toBe('prepared');
    expect(attemptRepo.saveCalls()).toBe(1);
  });

  it('fails closed with invalid-cap-input when a configured cap is invalid', async () => {
    const current = workOrder();
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({
      attemptRepo,
      workOrderRepo,
      maxFixAttemptsPerUnit: 0,
      isProxy: types.isProxy,
    });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-cap-input' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable when the work-order read throws', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ findError: new Error('store unreadable') });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable when the work-order list is not an array', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current: workOrder(), listed: { 0: workOrder(), length: 1 } });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable for a malformed work-order record', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const malformed = { ...workOrder(), projectId: 7 };
    const workOrderRepo = makeWorkOrderRepo({ current: malformed, listed: [malformed] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable for an incomplete work-order record', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const malformed = { id: WORK_ORDER_ID, projectId: PROJECT_ID };
    const workOrderRepo = makeWorkOrderRepo({ current: malformed, listed: [malformed] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed without invoking a trap when the Proxy detector is omitted', async () => {
    let traps = 0;
    const current = workOrder();
    const listed = new Proxy([current], {
      getPrototypeOf(): object {
        traps += 1;
        return Array.prototype;
      },
    });
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed });
    const deps = { attemptRepo, workOrderRepo } as unknown as PrepareFixAttemptDependencies;
    const useCase = new PrepareFixAttemptUseCase(deps);

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(traps).toBe(0);
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed without invoking a trap when the work-order list is a Proxy', async () => {
    let traps = 0;
    const current = workOrder();
    const listed = new Proxy([current], {
      getPrototypeOf(): object {
        traps += 1;
        return Array.prototype;
      },
    });
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({ current, listed });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(traps).toBe(0);
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed without invoking a trap when the attempt list is a Proxy', async () => {
    let traps = 0;
    const listed = new Proxy([], {
      getPrototypeOf(): object {
        traps += 1;
        return Array.prototype;
      },
    });
    const current = workOrder();
    const attemptRepo = makeAttemptRepo([attempt()], listed);
    const workOrderRepo = makeWorkOrderRepo({ current, listed: [current] });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(traps).toBe(0);
    expect(attemptRepo.saveCalls()).toBe(0);
  });

  it('fails closed with unit-fix-cap-unreadable when listing the project work orders throws', async () => {
    const attemptRepo = makeAttemptRepo([attempt()]);
    const workOrderRepo = makeWorkOrderRepo({
      current: workOrder(),
      listError: new Error('store unreadable'),
    });
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo, workOrderRepo, isProxy: types.isProxy });

    const result = await useCase.prepareFixAttempt(request());

    expect(result).toEqual({ outcome: 'refused', reason: 'unit-fix-cap-unreadable' });
    expect(attemptRepo.saveCalls()).toBe(0);
  });
});

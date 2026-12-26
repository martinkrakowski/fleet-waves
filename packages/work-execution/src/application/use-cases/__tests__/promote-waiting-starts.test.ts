/**
 * PromoteWaitingStartsUseCase over the real waiting start store and pass lock in
 * a temporary state directory; the run list, the start port, the work orders and
 * the open pull request check are fakes.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import { MAX_OPEN_PRS_FOR_OVERLAP_CHECK } from '../../../domain/held-work-order.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { WaitingStartPassAdapter } from '../../../infrastructure/adapters/WaitingStartPassAdapter.adapter.js';
import { WaitingStartStoreAdapter } from '../../../infrastructure/adapters/WaitingStartStoreAdapter.adapter.js';
import type {
  AbandonStartRequest,
  AbandonStartResult,
  StartLaneRunRequest,
  StartLaneRunResult,
} from '../../ports/in/StartLaneRunPort.in-port.js';
import type { ForgeReadPort } from '../../ports/out/ForgeReadPort.out-port.js';
import type { WaitingStartRecord, WaitingStartStorePort } from '../../ports/out/WaitingStartStorePort.out-port.js';
import { PromoteWaitingStartsUseCase } from '../PromoteWaitingStartsUseCase.use-case.js';
import {
  createWaitingStartOpenPrCheck,
  type WaitingStartOpenPrAnswer,
} from '../waiting-start-open-pr.js';

const RELEASED = '2026-12-01T09:00:00.000Z';
const CALLED = '2026-12-01T09:30:00.000Z';
const NOW = '2026-12-01T10:00:00.000Z';
const BASE = 'a'.repeat(40);
const payloadOf = (workOrderId: string) => JSON.stringify({ workOrderId, projectId: 'project-1', baseCommit: BASE });
const RUN_A = 'run-01JB000000000000000000000A';
const RUN_B = 'run-01JB000000000000000000000B';
const ATTEMPT_A = 'attempt-01JB000000000000000000000A';
const ATTEMPT_B = 'attempt-01JB000000000000000000000B';

const ABANDONED: AbandonStartResult = { outcome: 'abandoned', capacity: 'released', attemptCancelled: true };

function waiting(workOrderId: string, runId: string, attemptId: string): WaitingStartRecord {
  return {
    workOrderId,
    projectId: 'project-1',
    tier: 1,
    runId,
    attemptId,
    holdCode: null,
    releasedAtIso: RELEASED,
    payloadSha256: createHash('sha256').update(payloadOf(workOrderId)).digest('hex'),
    status: 'waiting',
    lastCode: null,
    lastCheckedAtIso: null,
    startCalledAtIso: null,
    settledAtIso: null,
    noticedAtIso: null,
  };
}

let stateDir: string;
let store: WaitingStartStoreAdapter;
let pass: WaitingStartPassAdapter;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(tmpdir(), 'promote-waiting-'));
  store = new WaitingStartStoreAdapter({ stateDir });
  pass = new WaitingStartPassAdapter({ stateDir });
});

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

/** A stored record in the given condition: waiting, start called, or dropped with the start unsettled. */
async function seed(
  condition: 'waiting' | 'called' | 'dropped',
  workOrderId = 'wo-a',
  runId = RUN_A,
  attemptId = ATTEMPT_A,
): Promise<void> {
  await store.release(waiting(workOrderId, runId, attemptId), payloadOf(workOrderId));
  if (condition === 'waiting') return;
  await store.markStartCalled(workOrderId, runId, CALLED);
  if (condition === 'dropped') await store.drop(workOrderId, runId, 'order-terminal', CALLED);
}

async function stored(): Promise<readonly WaitingStartRecord[]> {
  const listed = await store.list();
  if (listed.outcome !== 'ok') throw new Error('store not readable');
  return listed.records;
}

async function savedReport() {
  const read = await pass.readReport();
  return read.outcome === 'ok' ? read.report : read.outcome;
}

function harness(
  options: {
    readonly enabled?: boolean;
    readonly runIds?: readonly string[];
    readonly answer?: AbandonStartResult;
    readonly store?: WaitingStartStorePort;
    readonly orders?: readonly WorkOrderRecord[];
    readonly maxPerPass?: number;
  } = {},
) {
  const abandonStart = vi.fn(async (_request: AbandonStartRequest) => options.answer ?? ABANDONED);
  const listRuns = vi.fn(async () => (options.runIds ?? []).map((runId) => ({ runId, workOrderId: 'wo-run' }) as LaneRunRecord));
  const startLaneRun = vi.fn(async (request: StartLaneRunRequest) => startedAnswer(request));
  const listOrders = vi.fn(async (_projectId?: string) => options.orders ?? []);
  const openPrOverlap = vi.fn(async (_order: unknown): Promise<WaitingStartOpenPrAnswer> => 'clear');
  const mayStart = vi.fn(async () => true);
  const useCase = new PromoteWaitingStartsUseCase({
    enabled: options.enabled ?? true,
    store: options.store ?? store,
    pass,
    runs: { list: listRuns },
    start: { abandonStart, startLaneRun },
    maxPerPass: options.maxPerPass ?? 3,
    workOrders: { listWorkOrdersByProject: listOrders },
    openPrOverlap,
    runPolicyRevision: 'run-policy-1',
    isProxy: types.isProxy,
  });
  const run = () => useCase.execute(NOW, mayStart);
  return { useCase, abandonStart, startLaneRun, listOrders, openPrOverlap, mayStart, listRuns, run };
}

function startedAnswer({ runId, attemptId }: StartLaneRunRequest): StartLaneRunResult {
  return { outcome: 'started', runId, attemptId, hostName: 'host-a', worktreePath: '/w/a' };
}

function order(id: string, over: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'project-1',
    taskId: `task-${id}`,
    laneId: `lane-${id}`,
    repository: 'owner/repo',
    baseCommit: BASE,
    ownedPaths: [`src/${id}`],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: RELEASED,
    updatedAtIso: RELEASED,
    ...over,
  };
}

/** The real store with some methods replaced. */
function storeWith(replaced: Partial<WaitingStartStorePort>): WaitingStartStorePort {
  return {
    list: () => store.list(),
    release: (record, payload) => store.release(record, payload),
    readPayload: (id) => store.readPayload(id),
    note: (id, runId, code, at) => store.note(id, runId, code, at),
    markStartCalled: (id, runId, at) => store.markStartCalled(id, runId, at),
    drop: (id, runId, code, at) => store.drop(id, runId, code, at),
    settle: (id, runId, at) => store.settle(id, runId, at),
    markNoticed: (id, runId, at) => store.markNoticed(id, runId, at),
    remove: (id, runId) => store.remove(id, runId),
    ...replaced,
  };
}

function ran(entries: readonly { workOrderId: string; code: string }[], reason: string | null = null) {
  return { atIso: NOW, outcome: 'ran', reason, entries };
}

const entry = (code: string, workOrderId = 'wo-a') => ({ workOrderId, code });

describe('PromoteWaitingStartsUseCase', () => {
  it('answers busy while a call is still running', async () => {
    await seed('dropped');
    const { useCase, abandonStart, run } = harness();
    let finish: (value: AbandonStartResult) => void = () => undefined;
    abandonStart.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const first = run();
    await vi.waitFor(() => expect(abandonStart).toHaveBeenCalledTimes(1));

    expect(await useCase.execute(NOW, async () => true)).toEqual({ outcome: 'busy' });
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect(await savedReport()).toBe('none');
    expect((await stored())[0]?.settledAtIso).toBeNull();

    finish(ABANDONED);
    expect(await first).toEqual(ran([entry('settled')]));
  });

  it('runs again after a call that failed', async () => {
    await seed('waiting');
    const { useCase, listRuns, run } = harness({
      store: storeWith({ list: vi.fn().mockRejectedValueOnce(new Error('boom')).mockImplementation(() => store.list()) }),
    });
    await expect(run()).rejects.toThrow('boom');
    expect(await useCase.execute(NOW, async () => true)).toEqual(ran([entry('not-registered')]));
    expect(listRuns).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['text that does not parse', '[{'],
    ['null', 'null'],
    ['an array-like object', '{"0":{},"length":1}'],
    ['a record with a missing field', '[{"workOrderId":"wo-a"}]'],
    ['a record with a wrong type', JSON.stringify([{ ...waiting('wo-a', RUN_A, ATTEMPT_A), tier: '1' }])],
    ['a record with a reserved key', `[{"__proto__":{},${JSON.stringify(waiting('wo-a', RUN_A, ATTEMPT_A)).slice(1)}]`],
  ])('does nothing on a stored list holding %s', async (_case, text) => {
    const file = path.join(stateDir, 'waiting-starts.json');
    await fs.writeFile(file, text);
    const { abandonStart, listRuns, run } = harness();
    const report = { atIso: NOW, outcome: 'unreadable', reason: 'store-unreadable', entries: [] };
    expect(await run()).toEqual(report);
    expect(await savedReport()).toEqual(report);
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    expect(abandonStart).not.toHaveBeenCalled();
    expect(listRuns).not.toHaveBeenCalled();
  });

  it('does nothing on an unreadable store and reports it', async () => {
    await seed('dropped');
    const drop = vi.fn();
    const remove = vi.fn();
    const { abandonStart, run } = harness({
      enabled: false,
      store: storeWith({ list: async () => ({ outcome: 'unreadable' }), drop, remove }),
    });
    const report = { atIso: NOW, outcome: 'unreadable', reason: 'store-unreadable', entries: [] };
    expect(await run()).toEqual(report);
    expect(await savedReport()).toEqual(report);
    expect(abandonStart).not.toHaveBeenCalled();
    expect(drop).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect((await stored())[0]?.settledAtIso).toBeNull();
  });

  it('saves no report when there is no record', async () => {
    const { abandonStart, run } = harness();
    expect(await run()).toEqual(ran([]));
    expect(await savedReport()).toBe('none');
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it.each(['waiting', 'called', 'dropped'] as const)('removes a %s record whose run exists', async (condition) => {
    await seed(condition);
    const { abandonStart, run } = harness({ runIds: [RUN_A] });
    expect(await run()).toEqual(ran([entry('removed')]));
    expect(await savedReport()).toEqual(ran([entry('removed')]));
    expect(await stored()).toEqual([]);
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('removes a record whose run exists', async () => {
    await seed('called');
    await seed('waiting', 'wo-b', RUN_B, ATTEMPT_B);
    const { abandonStart, run } = harness({ runIds: [RUN_A] });
    expect(await run()).toEqual(ran([entry('removed'), entry('not-registered', 'wo-b')]));
    expect((await stored()).map((record) => record.workOrderId)).toEqual(['wo-b']);
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('abandons an incomplete start before settling its drop', async () => {
    await seed('dropped');
    const order: string[] = [];
    const { abandonStart, run } = harness({
      store: storeWith({
        settle: (id, runId, at) => {
          order.push('settle');
          return store.settle(id, runId, at);
        },
      }),
    });
    abandonStart.mockImplementationOnce(async () => {
      // The start lock is held while the start is abandoned.
      order.push((await pass.withStartLock(async () => 'free')).outcome);
      return ABANDONED;
    });
    expect(await run()).toEqual(ran([entry('settled')]));
    expect(order).toEqual(['busy', 'settle']);
    expect(abandonStart).toHaveBeenCalledWith({ runId: RUN_A, attemptId: ATTEMPT_A, nowIso: NOW });
    expect((await stored())[0]?.settledAtIso).toBe(NOW);
    expect(await savedReport()).toEqual(ran([entry('settled')]));
  });

  it('does not abandon while the start lock is held', async () => {
    await seed('dropped');
    await seed('dropped', 'wo-b', RUN_B, ATTEMPT_B);
    const { abandonStart, run } = harness();
    const report = ran([entry('start-lock-busy'), entry('start-lock-busy', 'wo-b')]);
    await pass.withStartLock(async () => {
      // Every pass names the lock again, so a lock that stays busy stays visible.
      expect(await run()).toEqual(report);
      expect(await run()).toEqual(report);
    });
    expect(abandonStart).not.toHaveBeenCalled();
    expect(await savedReport()).toEqual(report);
    expect((await stored()).map((record) => record.settledAtIso)).toEqual([null, null]);
  });

  it('does not abandon when the start lock is unavailable', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    vi.spyOn(pass, 'withStartLock').mockResolvedValue({ outcome: 'unavailable', reason: 'start-lock-unavailable' });
    expect(await run()).toEqual(ran([entry('start-lock-unavailable')]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]?.settledAtIso).toBeNull();
  });

  it.each(['attempt-not-prepared', 'attempt-unreadable', 'invalid-request'] as const)(
    'keeps a dropped record unsettled on the abandon refusal %s',
    async (reason) => {
      await seed('dropped');
      const { abandonStart, run } = harness({ answer: { outcome: 'refused', reason } });
      expect(await run()).toEqual(ran([entry(`abandon-${reason}`)]));
      expect(abandonStart).toHaveBeenCalledTimes(1);
      expect((await stored())[0]).toMatchObject({ status: 'dropped', settledAtIso: null });
    },
  );

  it('keeps a dropped record unsettled while abandon is refused', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness({ answer: { outcome: 'refused', reason: 'attempt-not-prepared' } });
    await run();
    expect(await run()).toEqual(ran([entry('abandon-attempt-not-prepared')]));
    expect(abandonStart).toHaveBeenCalledTimes(2);
    expect((await stored())[0]).toMatchObject({ status: 'dropped', settledAtIso: null });
    expect(await savedReport()).toEqual(ran([entry('abandon-attempt-not-prepared')]));
  });

  it('keeps a dropped record unsettled when abandon throws', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    abandonStart.mockRejectedValueOnce(new Error('boom'));
    expect(await run()).toEqual(ran([entry('abandon-failed')]));
    expect((await stored())[0]).toMatchObject({ status: 'dropped', settledAtIso: null });
  });

  it('removes a dropped record when its run exists', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness({ answer: { outcome: 'refused', reason: 'run-exists' } });
    expect(await run()).toEqual(ran([entry('removed')]));
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual([]);
    expect(await savedReport()).toEqual(ran([entry('removed')]));
  });

  it('drops and releases an incomplete start while disabled', async () => {
    await seed('called');
    await seed('waiting', 'wo-b', RUN_B, ATTEMPT_B);
    const { abandonStart, run } = harness({ enabled: false });
    const report = ran([entry('settled'), entry('disabled', 'wo-b')]);
    expect(await run()).toEqual(report);
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect(abandonStart).toHaveBeenCalledWith({ runId: RUN_A, attemptId: ATTEMPT_A, nowIso: NOW });
    const [first, second] = await stored();
    expect(first).toMatchObject({ status: 'dropped', lastCode: 'auto-start-off', settledAtIso: NOW });
    expect(second).toEqual(waiting('wo-b', RUN_B, ATTEMPT_B));
    expect(await savedReport()).toEqual(report);
  });

  it('leaves an incomplete start waiting while enabled', async () => {
    await seed('called');
    const { abandonStart, run } = harness();
    expect(await run()).toEqual(ran([entry('not-registered')]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: 'not-registered' });
  });

  it('notes waiting records and still releases dropped ones when the runs are unreadable', async () => {
    await seed('called');
    await seed('dropped', 'wo-b', RUN_B, ATTEMPT_B);
    const { abandonStart, listRuns, run } = harness({ enabled: false });
    listRuns.mockRejectedValueOnce(new Error('boom'));
    expect(await run()).toEqual(ran([entry('runs-unreadable'), entry('settled', 'wo-b')]));
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect(abandonStart).toHaveBeenCalledWith({ runId: RUN_B, attemptId: ATTEMPT_B, nowIso: NOW });
    const [first] = await stored();
    expect(first).toMatchObject({ status: 'waiting', lastCode: 'runs-unreadable', lastCheckedAtIso: NOW });
  });

  it('does not abandon when the list cannot be read again', async () => {
    await seed('dropped');
    const list = vi.fn().mockResolvedValueOnce(await store.list()).mockResolvedValueOnce({ outcome: 'unreadable' });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([], 'relist-failed'));
    expect(await savedReport()).toEqual(ran([], 'relist-failed'));
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('does not abandon when the list cannot be read under the lock', async () => {
    await seed('dropped');
    const listed = await store.list();
    const list = vi
      .fn()
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce({ outcome: 'unreadable' });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([entry('relist-failed')]));
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it.each([
    ['gone', []],
    ['another run', [{ ...waiting('wo-a', RUN_B, ATTEMPT_B), status: 'dropped' as const }]],
    ['settled', [{ ...waiting('wo-a', RUN_A, ATTEMPT_A), status: 'dropped' as const, settledAtIso: CALLED }]],
    ['waiting again', [waiting('wo-a', RUN_A, ATTEMPT_A)]],
  ])('does not abandon a record that is %s under the lock', async (_case, records) => {
    await seed('dropped');
    const listed = await store.list();
    const list = vi
      .fn()
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce({ outcome: 'ok', records });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([entry('record-changed')]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]?.settledAtIso).toBeNull();
  });

  it('reports a refused store write', async () => {
    await seed('called');
    const { abandonStart, run } = harness({
      runIds: [RUN_A],
      store: storeWith({ remove: async () => ({ outcome: 'unavailable' }) }),
    });
    expect(await run()).toEqual(ran([entry('remove-unavailable')]));
    expect(await savedReport()).toEqual(ran([entry('remove-unavailable')]));
    expect(await stored()).toHaveLength(1);
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('reports a refused settle and keeps the record unsettled', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness({ store: storeWith({ settle: async () => ({ outcome: 'run-mismatch' }) }) });
    expect(await run()).toEqual(ran([entry('settle-run-mismatch')]));
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect((await stored())[0]?.settledAtIso).toBeNull();
  });

  it('reports a refused drop and does not abandon', async () => {
    await seed('called');
    const { abandonStart, run } = harness({
      enabled: false,
      store: storeWith({ drop: async () => ({ outcome: 'unavailable' }) }),
    });
    expect(await run()).toEqual(ran([entry('drop-unavailable')]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ status: 'waiting' });
  });

  it('reports a refused note', async () => {
    await seed('waiting');
    const { abandonStart, listRuns, run } = harness({
      store: storeWith({ note: async () => ({ outcome: 'unreadable' }) }),
    });
    listRuns.mockRejectedValueOnce(new Error('boom'));
    expect(await run()).toEqual(ran([entry('note-unreadable')]));
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('settles only once a held slot has been released', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    abandonStart.mockResolvedValueOnce({ outcome: 'abandoned', capacity: 'held', attemptCancelled: true });

    expect(await run()).toEqual(ran([entry('abandon-capacity-held')]));
    expect(await savedReport()).toEqual(ran([entry('abandon-capacity-held')]));
    expect((await stored())[0]).toMatchObject({ status: 'dropped', settledAtIso: null });

    expect(await run()).toEqual(ran([entry('settled')]));
    expect(abandonStart).toHaveBeenCalledTimes(2);
    expect((await stored())[0]?.settledAtIso).toBe(NOW);
  });

  it('saves the report when the second list fails after an empty first one', async () => {
    const list = vi.fn().mockResolvedValueOnce({ outcome: 'ok', records: [] }).mockResolvedValueOnce({ outcome: 'unreadable' });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([], 'relist-failed'));
    expect(await savedReport()).toEqual(ran([], 'relist-failed'));
    expect(abandonStart).not.toHaveBeenCalled();
  });

  it('saves the report of a record that appears after an empty first list', async () => {
    await seed('dropped');
    const list = vi.fn(() => store.list()).mockResolvedValueOnce({ outcome: 'ok', records: [] });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([entry('settled')]));
    expect(await savedReport()).toEqual(ran([entry('settled')]));
    expect(abandonStart).toHaveBeenCalledTimes(1);
  });

  it('abandons the attempt of the record read under the lock', async () => {
    await seed('dropped');
    const listed = await store.list();
    if (listed.outcome !== 'ok') throw new Error('store not readable');
    const list = vi
      .fn()
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce({ outcome: 'ok', records: [{ ...listed.records[0]!, attemptId: ATTEMPT_B }] });
    const { abandonStart, run } = harness({ store: storeWith({ list }) });
    expect(await run()).toEqual(ran([entry('settled')]));
    expect(abandonStart).toHaveBeenCalledWith({ runId: RUN_A, attemptId: ATTEMPT_B, nowIso: NOW });
  });

  it('keeps the actions in the report when saving it throws', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    const save = vi.spyOn(pass, 'saveReport').mockRejectedValueOnce(new Error('boom'));
    expect(await run()).toEqual(ran([entry('settled')]));
    expect(save).toHaveBeenCalledTimes(1);
    expect(abandonStart).toHaveBeenCalledTimes(1);
    expect((await stored())[0]?.settledAtIso).toBe(NOW);
  });

  it('reports a stale start lock guard and abandons nothing', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    vi.spyOn(pass, 'withStartLock').mockResolvedValue({ outcome: 'busy', reason: 'start-lock-stale-guard' });
    expect(await run()).toEqual(ran([entry('start-lock-stale-guard')]));
    expect(await savedReport()).toEqual(ran([entry('start-lock-stale-guard')]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]?.settledAtIso).toBeNull();
  });

  it('returns the report when it cannot be saved', async () => {
    await seed('dropped');
    const { abandonStart, run } = harness();
    vi.spyOn(pass, 'saveReport').mockResolvedValueOnce({ outcome: 'unavailable' });
    expect(await run()).toEqual(ran([entry('settled')]));
    expect(abandonStart).toHaveBeenCalledTimes(1);
  });

  /** The record is still waiting with `code`, the report says so, and the start was not called. */
  async function expectKept(h: ReturnType<typeof harness>, code: string, startCalledAtIso: string | null = null) {
    expect(await h.run()).toEqual(ran([entry(code)]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: code, startCalledAtIso });
    expect(await savedReport()).toEqual(ran([entry(code)]));
  }

  async function ready(options: Parameters<typeof harness>[0] = {}) {
    await seed('waiting');
    return harness({ orders: [order('wo-a')], ...options });
  }

  it('starts nothing while disabled', async () => {
    const h = await ready({ enabled: false });
    expect(await h.run()).toEqual(ran([entry('disabled')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect(h.listOrders).not.toHaveBeenCalled();
    expect(await stored()).toEqual([waiting('wo-a', RUN_A, ATTEMPT_A)]);
  });

  it('starts a unit whose prerequisites merged and removes the record', async () => {
    const h = await ready({
      orders: [order('wo-a', { prerequisiteWorkOrderIds: ['wo-p'] }), order('wo-p', { state: 'merged' })],
    });
    h.startLaneRun.mockImplementationOnce(async (request) => {
      // The mark is stored, and the start lock held, before the start is called.
      expect((await stored())[0]?.startCalledAtIso).toBe(NOW);
      expect((await pass.withStartLock(async () => 'free')).outcome).toBe('busy');
      return startedAnswer(request);
    });
    expect(await h.run()).toEqual(ran([entry('started')]));
    expect(h.startLaneRun.mock.calls).toEqual([
      [
        {
          runId: RUN_A,
          attemptId: ATTEMPT_A,
          tier: 1,
          runPolicyRevision: 'run-policy-1',
          brief: { workOrderId: 'wo-a', projectId: 'project-1', baseCommit: BASE },
          nowIso: NOW,
        },
      ],
    ]);
    expect(h.listOrders).toHaveBeenCalledWith('project-1');
    expect(await stored()).toEqual([]);
  });

  it('keeps a held unit', async () => {
    await store.release({ ...waiting('wo-a', RUN_A, ATTEMPT_A), holdCode: 'operator' }, payloadOf('wo-a'));
    await expectKept(harness({ orders: [order('wo-a')] }), 'held');
  });

  it('starts nothing under a halt and records halted', async () => {
    const h = await ready();
    h.mayStart.mockResolvedValue(false);
    await expectKept(h, 'halted');
    expect(h.openPrOverlap).not.toHaveBeenCalled();
  });

  it('records halted when the halt check before the lock throws', async () => {
    const h = await ready();
    h.mayStart.mockRejectedValueOnce(new Error('boom'));
    await expectKept(h, 'halted');
  });

  it('does not start when the halt check inside the lock fails', async () => {
    const h = await ready();
    h.mayStart.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expectKept(h, 'halted');
    expect(h.mayStart).toHaveBeenCalledTimes(2);
  });

  it('does not start when the halt check inside the lock throws', async () => {
    const h = await ready();
    h.mayStart.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('boom'));
    await expectKept(h, 'halt-unreadable');
  });

  it('keeps a unit with an unmet prerequisite', async () => {
    const h = await ready({ orders: [order('wo-a', { prerequisiteWorkOrderIds: ['wo-p'] }), order('wo-p')] });
    await expectKept(h, 'prerequisite-live');
  });

  it('keeps units when the work orders cannot be read', async () => {
    const h = await ready();
    h.listOrders.mockRejectedValueOnce(new Error('boom'));
    await expectKept(h, 'work-orders-unreadable');
  });

  it('keeps units when the work orders are not a list', async () => {
    const h = await ready();
    h.listOrders.mockResolvedValueOnce({ 0: order('wo-a'), length: 1 } as unknown as WorkOrderRecord[]);
    await expectKept(h, 'work-orders-unreadable');
  });

  it('drops a unit whose order is stopped', async () => {
    const h = await ready({ orders: [order('wo-a', { state: 'stopped' })] });
    expect(await h.run()).toEqual(ran([entry('order-terminal')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ status: 'dropped', lastCode: 'order-terminal', settledAtIso: NOW });
  });

  it('releases in the same pass an incomplete start it drops', async () => {
    await seed('called');
    const h = harness({ orders: [order('wo-a', { state: 'stopped' })] });
    expect(await h.run()).toEqual(ran([entry('settled')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect(h.abandonStart).toHaveBeenCalledTimes(1);
  });

  it('keeps a unit the start refuses for path overlap', async () => {
    const h = await ready();
    h.startLaneRun.mockResolvedValueOnce({ outcome: 'no-capacity', reason: 'path-overlap' });
    expect(await h.run()).toEqual(ran([entry('path-overlap')]));
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: 'path-overlap', runId: RUN_A });
  });

  it.each<[string, StartLaneRunResult]>([
    ['run-active-for-work-order', { outcome: 'refused', reason: 'run-active-for-work-order' }],
    ['no-capacity', { outcome: 'no-capacity' }],
    ['incomplete-worktree', { outcome: 'incomplete', runId: RUN_A, attemptId: ATTEMPT_A, step: 'worktree', reason: 'x y' }],
    ['start-failed', { outcome: 'refused', reason: 'Free text /a/path' as 'halted' }],
    ['start-failed', { outcome: 'other' } as unknown as StartLaneRunResult],
  ])('records the code %s for a start that did not finish', async (code, answer) => {
    const h = await ready();
    h.startLaneRun.mockResolvedValueOnce(answer);
    expect(await h.run()).toEqual(ran([entry(code)]));
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: code, startCalledAtIso: NOW });
  });

  it('records start-failed when the start throws', async () => {
    const h = await ready();
    h.startLaneRun.mockRejectedValueOnce(new Error('boom'));
    expect(await h.run()).toEqual(ran([entry('start-failed')]));
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: 'start-failed' });
  });

  it('keeps a unit an open pull request overlaps', async () => {
    const h = await ready();
    h.openPrOverlap.mockResolvedValueOnce('overlap');
    await expectKept(h, 'open-pr-overlap');
    expect(h.openPrOverlap).toHaveBeenCalledWith(order('wo-a'));
  });

  it('keeps a unit when the pull request read fails', async () => {
    const h = await ready();
    const forge = forgeWith({ files: async () => ({ outcome: 'unknown', reason: 'files-failed' }) });
    h.openPrOverlap.mockImplementationOnce((o) => createWaitingStartOpenPrCheck(forge)(o as WorkOrderRecord));
    await expectKept(h, 'overlap-unknown');
  });

  it.each([
    ['throws', () => Promise.reject(new Error('boom'))],
    ['answers no known word', () => Promise.resolve(undefined as unknown as WaitingStartOpenPrAnswer)],
  ])('keeps a unit when the pull request check %s', async (_case, answer) => {
    const h = await ready();
    h.openPrOverlap.mockImplementationOnce(answer);
    await expectKept(h, 'overlap-unknown');
  });

  it.each([
    ['is gone', { outcome: 'payload-missing' }],
    ['differs from its digest', { outcome: 'payload-mismatch' }],
    ['is null', { outcome: 'ok', payload: null }],
    ['is an array', { outcome: 'ok', payload: [] }],
    ['names another work order', { outcome: 'ok', payload: { workOrderId: 'wo-z', projectId: 'project-1', baseCommit: BASE } }],
    ['names another project', { outcome: 'ok', payload: { workOrderId: 'wo-a', projectId: 'project-z', baseCommit: BASE } }],
    ['names another base commit', { outcome: 'ok', payload: { workOrderId: 'wo-a', projectId: 'project-1', baseCommit: 'b' } }],
    ['names no base commit', { outcome: 'ok', payload: { workOrderId: 'wo-a', projectId: 'project-1' } }],
  ] as const)('keeps a unit whose payload %s', async (_case, answer) => {
    await seed('waiting');
    const h = harness({ orders: [order('wo-a')], store: storeWith({ readPayload: async () => answer }) });
    await expectKept(h, 'brief-changed');
    // Refused before the forge is asked.
    expect(h.openPrOverlap).not.toHaveBeenCalled();
  });

  it('keeps a unit whose payload changed', async () => {
    const h = await ready();
    const dir = path.join(stateDir, 'waiting-starts');
    const [file] = await fs.readdir(dir);
    await fs.writeFile(path.join(dir, file!), '{"workOrderId":"wo-a","projectId":"project-1","more":1}');
    await expectKept(h, 'brief-changed');
  });

  /** The first read of the work orders answers `before`, the read under the lock `after`. */
  async function changing(before: readonly WorkOrderRecord[], after: readonly WorkOrderRecord[]) {
    const h = await ready();
    h.listOrders.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    return h;
  }

  const newer = order('wo-n', { laneId: 'lane-wo-a', createdAtIso: NOW, updatedAtIso: NOW });

  it('drops instead of starting an order superseded before the lock', async () => {
    const h = await changing([order('wo-a')], [order('wo-a'), newer]);
    expect(await h.run()).toEqual(ran([entry('superseded')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({
      status: 'dropped',
      lastCode: 'superseded',
      startCalledAtIso: null,
      settledAtIso: NOW,
    });
  });

  it('abandons an earlier called start of an order stopped before the lock', async () => {
    await seed('called');
    const h = harness();
    h.listOrders.mockResolvedValueOnce([order('wo-a')]).mockResolvedValueOnce([order('wo-a', { state: 'stopped' })]);
    h.abandonStart.mockResolvedValueOnce({ outcome: 'refused', reason: 'attempt-unreadable' });
    expect(await h.run()).toEqual(ran([entry('abandon-attempt-unreadable')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect(h.abandonStart).toHaveBeenCalledWith({ runId: RUN_A, attemptId: ATTEMPT_A, nowIso: NOW });
    expect((await stored())[0]).toMatchObject({ status: 'dropped', lastCode: 'order-terminal', settledAtIso: null });
  });

  it('records the wait of an order that stops being approved before the lock', async () => {
    await expectKept(await changing([order('wo-a')], [order('wo-a', { state: 'verifying' })]), 'not-approved');
  });

  it('does not start when the work orders cannot be read under the lock', async () => {
    const h = await ready();
    h.listOrders.mockResolvedValueOnce([order('wo-a')]).mockRejectedValueOnce(new Error('boom'));
    await expectKept(h, 'work-orders-unreadable');
  });

  it('does not start when the base commit of the order changes before the lock', async () => {
    const moved = order('wo-a', { baseCommit: 'b'.repeat(40) });
    await expectKept(await changing([order('wo-a')], [moved]), 'brief-changed');
  });

  const runOf = (runId: string, workOrderId: string) => ({ runId, workOrderId }) as LaneRunRecord;

  it.each([
    ['its run id', runOf(RUN_A, 'wo-run'), 'run-exists'],
    ['its work order', runOf(RUN_B, 'wo-a'), 'has-run'],
  ])('does not start a unit when a run carrying %s appears before the lock', async (_case, appeared, code) => {
    const h = await ready();
    h.listRuns.mockResolvedValueOnce([]).mockResolvedValueOnce([appeared]);
    expect(await h.run()).toEqual(ran([entry(code)]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ lastCode: code, startCalledAtIso: null });
  });

  it('does not start when the runs cannot be read under the lock', async () => {
    const h = await ready();
    h.listRuns.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('boom'));
    await expectKept(h, 'runs-unreadable');
  });

  it('does not mark a unit that an earlier start of the same pass gave a run', async () => {
    const h = await three();
    const runs: LaneRunRecord[] = [];
    h.listRuns.mockImplementation(async () => [...runs]);
    // The first start, of wo-c, leaves a run for wo-a behind.
    h.startLaneRun.mockImplementationOnce(async (request) => {
      runs.push(runOf(RUN_C, 'wo-c'), runOf('run-other', 'wo-a'));
      return startedAnswer(request);
    });
    expect(await h.run()).toEqual(ran([entry('started', 'wo-c'), entry('has-run'), entry('started', 'wo-b')]));
    expect(h.startLaneRun.mock.calls.map(([r]) => r.runId)).toEqual([RUN_C, RUN_B]);
    expect(await stored()).toMatchObject([{ workOrderId: 'wo-a', status: 'dropped', startCalledAtIso: null }]);
  });

  it('keeps the drop code of a unit dropped under the lock and notes nothing', async () => {
    await seed('waiting');
    const note = vi.fn(async () => ({ outcome: 'unavailable' as const }));
    const h = harness({ store: storeWith({ note }) });
    h.listOrders.mockResolvedValueOnce([order('wo-a')]).mockResolvedValueOnce([order('wo-a', { state: 'stopped' })]);
    expect(await h.run()).toEqual(ran([entry('order-terminal')]));
    expect(await savedReport()).toEqual(ran([entry('order-terminal')]));
    expect(note).not.toHaveBeenCalled();
  });

  /** Two retries, or three, ahead of or behind one new unit, all retries staying incomplete. */
  async function retriesAndOneNew(newReleasedAtIso: string, maxPerPass: number) {
    const units = [
      ['wo-a', RUN_A, '2026-12-01T09:01:00.000Z'],
      ['wo-b', RUN_B, '2026-12-01T09:02:00.000Z'],
      ['wo-c', RUN_C, '2026-12-01T09:03:00.000Z'],
    ] as const;
    for (const [id, runId, releasedAtIso] of units) {
      await store.release({ ...waiting(id, runId, ATTEMPT_A), releasedAtIso }, payloadOf(id));
      await store.markStartCalled(id, runId, CALLED);
    }
    const fresh = 'run-01JB000000000000000000000D';
    await store.release({ ...waiting('wo-d', fresh, ATTEMPT_A), releasedAtIso: newReleasedAtIso }, payloadOf('wo-d'));
    const h = harness({ orders: ['wo-a', 'wo-b', 'wo-c', 'wo-d'].map((id) => order(id)), maxPerPass });
    h.startLaneRun.mockImplementation(async (request) =>
      request.runId === fresh
        ? startedAnswer(request)
        : { outcome: 'incomplete', runId: request.runId, attemptId: request.attemptId, step: 'brief', reason: 'x' },
    );
    return h;
  }

  it('bounds retries by their own limit and still starts a new unit behind them', async () => {
    const h = await retriesAndOneNew('2026-12-01T09:04:00.000Z', 2);
    expect(await h.run()).toEqual(
      ran([
        entry('incomplete-brief'),
        entry('incomplete-brief', 'wo-b'),
        entry('pass-limit', 'wo-c'),
        entry('started', 'wo-d'),
      ]),
    );
    expect(h.startLaneRun).toHaveBeenCalledTimes(3);
  });

  it('retries a start behind new starts that used up their limit', async () => {
    const h = await retriesAndOneNew('2026-12-01T09:00:00.000Z', 1);
    await h.run();
    expect(h.startLaneRun.mock.calls.map(([r]) => r.runId)).toEqual(['run-01JB000000000000000000000D', RUN_A]);
  });

  it('does not start a record replaced during the pass', async () => {
    const h = await ready();
    h.openPrOverlap.mockImplementationOnce(async () => {
      await store.drop('wo-a', RUN_A, 'operator-drop', NOW);
      await store.release(waiting('wo-a', RUN_B, ATTEMPT_B), payloadOf('wo-a'));
      return 'clear';
    });
    expect(await h.run()).toEqual(ran([entry('record-changed')]));
    expect(h.startLaneRun).not.toHaveBeenCalled();
    expect(await stored()).toEqual([waiting('wo-a', RUN_B, ATTEMPT_B)]);
  });

  it.each([
    ['held', [{ ...waiting('wo-a', RUN_A, ATTEMPT_A), holdCode: 'operator' }]],
    ['dropped', [{ ...waiting('wo-a', RUN_A, ATTEMPT_A), status: 'dropped' as const, settledAtIso: CALLED }]],
  ])('does not start a record that is %s under the lock', async (_case, records) => {
    await seed('waiting');
    const listed = await store.list();
    const list = vi.fn().mockResolvedValueOnce(listed).mockResolvedValueOnce({ outcome: 'ok', records }).mockImplementation(() => store.list());
    const h = harness({ orders: [order('wo-a')], store: storeWith({ list }) });
    await expectKept(h, 'record-changed');
  });

  it('does not start when the list cannot be read under the lock', async () => {
    await seed('waiting');
    const list = vi.fn(() => store.list());
    list.mockResolvedValueOnce(await store.list()).mockResolvedValueOnce({ outcome: 'unreadable' });
    await expectKept(harness({ orders: [order('wo-a')], store: storeWith({ list }) }), 'relist-failed');
  });

  it('starts with the attempt of the record read under the lock', async () => {
    await seed('waiting');
    const listed = await store.list();
    const under = { outcome: 'ok' as const, records: [{ ...waiting('wo-a', RUN_A, ATTEMPT_B), tier: 2 as const }] };
    const list = vi.fn(() => store.list());
    list.mockResolvedValueOnce(listed).mockResolvedValueOnce(under);
    const h = harness({ orders: [order('wo-a')], store: storeWith({ list }) });
    expect(await h.run()).toEqual(ran([entry('started')]));
    expect(h.startLaneRun.mock.calls[0]?.[0]).toMatchObject({ attemptId: ATTEMPT_B, tier: 2 });
  });

  it.each<[string, WaitingStartStorePort['markStartCalled']]>([
    ['failed', async () => ({ outcome: 'unavailable' })],
    ['throwing', () => Promise.reject(new Error('boom'))],
  ])('does not call the start when marking is %s', async (_case, markStartCalled) => {
    await seed('waiting');
    await expectKept(harness({ orders: [order('wo-a')], store: storeWith({ markStartCalled }) }), 'mark-refused');
  });

  it('does not call the start when marking is refused', async () => {
    await seed('waiting');
    const markStartCalled = async () => ({ outcome: 'held' as const });
    await expectKept(harness({ orders: [order('wo-a')], store: storeWith({ markStartCalled }) }), 'mark-refused');
  });

  it('does not start while the start lock is held', async () => {
    const h = await ready();
    await pass.withStartLock(() => expectKept(h, 'start-lock-busy'));
  });

  it('does not start when the start lock is unavailable', async () => {
    const h = await ready();
    vi.spyOn(pass, 'withStartLock').mockResolvedValue({ outcome: 'unavailable', reason: 'start-lock-unavailable' });
    await expectKept(h, 'start-lock-unavailable');
  });

  it('never starts the same unit twice after a crash', async () => {
    // The first process dies between the start and the removal of the record.
    await seed('waiting');
    const crash = () => Promise.reject(new Error('crash'));
    const first = harness({ orders: [order('wo-a')], store: storeWith({ remove: crash }) });
    await expect(first.run()).rejects.toThrow('crash');
    expect(first.startLaneRun).toHaveBeenCalledTimes(1);
    expect((await stored())[0]).toMatchObject({ runId: RUN_A, startCalledAtIso: NOW });

    const second = harness({ orders: [order('wo-a')], runIds: [RUN_A] });
    expect(await second.run()).toEqual(ran([entry('removed')]));
    expect(second.startLaneRun).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);
  });

  it('retries a start that stopped before its run with the same ids', async () => {
    await seed('called');
    const h = harness({ orders: [order('wo-a')] });
    expect(await h.run()).toEqual(ran([entry('started')]));
    expect(h.startLaneRun.mock.calls.map(([r]) => [r.runId, r.attemptId])).toEqual([[RUN_A, ATTEMPT_A]]);
  });

  it('reports a start whose record was dropped meanwhile', async () => {
    const h = await ready();
    h.startLaneRun.mockImplementationOnce(async (request) => {
      await store.drop('wo-a', RUN_A, 'operator-drop', NOW);
      return startedAnswer(request);
    });
    expect(await h.run()).toEqual(ran([entry('started-after-drop')]));
    expect(await stored()).toEqual([]);
  });

  it('releases a start that stopped after its record was dropped', async () => {
    const h = await ready();
    h.startLaneRun.mockImplementationOnce(async () => {
      await store.drop('wo-a', RUN_A, 'operator-drop', NOW);
      return { outcome: 'no-capacity' };
    });
    expect(await h.run()).toEqual(ran([entry('settled')]));
    expect(h.abandonStart).toHaveBeenCalledTimes(1);
  });

  it('reports a started record that could not be removed', async () => {
    await seed('waiting');
    const remove = async () => ({ outcome: 'unavailable' as const });
    const h = harness({ orders: [order('wo-a')], store: storeWith({ remove }) });
    expect(await h.run()).toEqual(ran([entry('remove-unavailable')]));
    expect((await stored())[0]).toMatchObject({ lastCode: null, startCalledAtIso: NOW });
  });

  it('reports a note the store could not write', async () => {
    await seed('waiting');
    const note = async () => ({ outcome: 'unavailable' as const });
    const h = harness({ orders: [], store: storeWith({ note }) });
    expect(await h.run()).toEqual(ran([entry('note-unavailable')]));
  });

  const RUN_C = 'run-01JB000000000000000000000C';

  /** Three units released in the order wo-c, wo-a, wo-b. */
  async function three() {
    const units = [
      ['wo-b', RUN_B, '2026-12-01T09:02:00.000Z'],
      ['wo-a', RUN_A, '2026-12-01T09:01:00.000Z'],
      ['wo-c', RUN_C, '2026-12-01T09:00:00.000Z'],
    ] as const;
    for (const [id, runId, releasedAtIso] of units) {
      await store.release({ ...waiting(id, runId, ATTEMPT_A), releasedAtIso }, payloadOf(id));
    }
    return harness({ orders: [order('wo-a'), order('wo-b'), order('wo-c')], maxPerPass: 2 });
  }

  it('records pass-limit for units past the limit', async () => {
    const h = await three();
    h.startLaneRun.mockImplementationOnce(async ({ runId, attemptId }) => ({
      outcome: 'incomplete',
      runId,
      attemptId,
      step: 'brief',
      reason: 'x',
    }));
    expect(await h.run()).toEqual(
      ran([entry('incomplete-brief', 'wo-c'), entry('started'), entry('pass-limit', 'wo-b')]),
    );
    expect(h.startLaneRun.mock.calls.map(([r]) => r.runId)).toEqual([RUN_C, RUN_A]);
    expect((await stored()).find((r) => r.workOrderId === 'wo-b')).toMatchObject({
      lastCode: 'pass-limit',
      startCalledAtIso: null,
    });
  });

  it('does not count a refused start toward the pass limit', async () => {
    const h = await three();
    h.startLaneRun.mockResolvedValueOnce({ outcome: 'refused', reason: 'no-host' });
    await h.run();
    expect(h.startLaneRun).toHaveBeenCalledTimes(3);
  });

  it('starts a unit behind starts that never complete by the second pass', async () => {
    const h = await three();
    h.startLaneRun.mockImplementation(async (request) =>
      request.runId === RUN_B
        ? startedAnswer(request)
        : { outcome: 'incomplete', runId: request.runId, attemptId: request.attemptId, step: 'brief', reason: 'x' },
    );
    const stuck = [entry('incomplete-brief', 'wo-c'), entry('incomplete-brief')];
    expect(await h.run()).toEqual(ran([...stuck, entry('pass-limit', 'wo-b')]));
    expect(await h.run()).toEqual(ran([...stuck, entry('started', 'wo-b')]));
    expect(await h.run()).toEqual(ran(stuck));
    expect((await stored()).map((record) => record.workOrderId).sort()).toEqual(['wo-a', 'wo-c']);
  });

  it('starts nothing when the limit is not a number', async () => {
    await expectKept(await ready({ maxPerPass: Number.NaN }), 'pass-limit');
  });
});

type FilesRead = NonNullable<ForgeReadPort['readPullRequestChangedFiles']>;
type OpenList = ForgeReadPort['listOpenPullRequestsByBase'];

const openPrs = (...numbers: unknown[]): Awaited<ReturnType<OpenList>> =>
  ({ outcome: 'listed', pullRequests: numbers.map((number) => ({ number, headSha: 'h', baseRef: 'main' })) }) as Awaited<
    ReturnType<OpenList>
  >;

const changed = (files: unknown): Awaited<ReturnType<FilesRead>> =>
  ({ outcome: 'found', files }) as Awaited<ReturnType<FilesRead>>;

function forgeWith(replaced: { readonly list?: OpenList; readonly files?: FilesRead } = {}) {
  return {
    listOpenPullRequestsByBase: vi.fn(replaced.list ?? (async () => openPrs(7))),
    readPullRequestChangedFiles: vi.fn(replaced.files ?? (async () => changed(['docs/readme.md']))),
  };
}

describe('the open pull request check of a waiting start', () => {
  const unit = order('wo-a');

  it('is clear when no open pull request touches an owned path', async () => {
    const forge = forgeWith();
    expect(await createWaitingStartOpenPrCheck(forge, () => 0)(unit)).toBe('clear');
    const repository = { owner: 'owner', repo: 'repo' };
    expect(forge.listOpenPullRequestsByBase).toHaveBeenCalledWith({ base: 'main', repository, timeoutMs: 30_000 });
    expect(forge.readPullRequestChangedFiles).toHaveBeenCalledWith({
      pullRequestNumber: 7,
      repository,
      timeoutMs: 30_000,
    });
  });

  it('reads the base branch of the work order', async () => {
    const forge = forgeWith();
    await createWaitingStartOpenPrCheck(forge)({ ...unit, baseBranch: 'chain/x' });
    expect(forge.listOpenPullRequestsByBase.mock.calls[0]?.[0].base).toBe('chain/x');
  });

  it('is overlap when a changed file is under an owned path', async () => {
    const forge = forgeWith({ files: async () => changed(['src/wo-a/index.ts']) });
    expect(await createWaitingStartOpenPrCheck(forge)(unit)).toBe('overlap');
  });

  it.each<[string, Parameters<typeof forgeWith>[0]]>([
    ['the list is unavailable', { list: async () => ({ outcome: 'unavailable', pullRequests: [] }) as unknown as Awaited<ReturnType<OpenList>> }],
    ['the list throws', { list: () => Promise.reject(new Error('boom')) }],
    ['the list is array-like', { list: async () => ({ outcome: 'listed', pullRequests: { length: 0, map: () => [] } }) as never }],
    ['there are too many pull requests', { list: async () => openPrs(...Array.from({ length: MAX_OPEN_PRS_FOR_OVERLAP_CHECK + 1 }, (_, i) => i + 1)) }],
    ['a number is not a number', { list: async () => openPrs('7') }],
    ['the files are refused', { files: async () => ({ outcome: 'unknown', reason: 'files-too-large', files: [] }) as never }],
    ['the file read throws', { files: () => Promise.reject(new Error('boom')) }],
    ['the files are array-like', { files: async () => changed({ length: 0, every: () => true, some: () => false }) }],
    ['a file is not text', { files: async () => changed(['src/wo-a/x.ts', 7]) }],
  ])('is unknown when %s', async (_case, replaced) => {
    expect(await createWaitingStartOpenPrCheck(forgeWith(replaced))(unit)).toBe('unknown');
  });

  it('is unknown for a repository that cannot be parsed', async () => {
    const forge = forgeWith();
    expect(await createWaitingStartOpenPrCheck(forge)({ ...unit, repository: 'nope' })).toBe('unknown');
    expect(forge.listOpenPullRequestsByBase).not.toHaveBeenCalled();
  });

  it('is unknown without a file read, even with no open pull request', async () => {
    const forge = { listOpenPullRequestsByBase: async () => openPrs() };
    expect(await createWaitingStartOpenPrCheck(forge)(unit)).toBe('unknown');
  });

  it('reads no more files once the budget has run out', async () => {
    let now = 0;
    const forge = forgeWith({
      list: async () => openPrs(1, 2),
      files: async () => {
        now = 30_000;
        return changed([]);
      },
    });
    expect(await createWaitingStartOpenPrCheck(forge, () => now)(unit)).toBe('unknown');
    expect(forge.readPullRequestChangedFiles).toHaveBeenCalledTimes(1);
  });

  it('is unknown when the last read answers after the budget', async () => {
    let now = 0;
    const forge = forgeWith({
      files: async () => {
        now = 30_000;
        return changed([]);
      },
    });
    expect(await createWaitingStartOpenPrCheck(forge, () => now)(unit)).toBe('unknown');
  });
});

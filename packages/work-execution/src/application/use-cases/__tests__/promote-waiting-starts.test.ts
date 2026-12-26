/**
 * PromoteWaitingStartsUseCase over the real waiting start store and pass lock in
 * a temporary state directory; the run list and `abandonStart` are fakes.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { WaitingStartPassAdapter } from '../../../infrastructure/adapters/WaitingStartPassAdapter.adapter.js';
import { WaitingStartStoreAdapter } from '../../../infrastructure/adapters/WaitingStartStoreAdapter.adapter.js';
import type { AbandonStartRequest, AbandonStartResult } from '../../ports/in/StartLaneRunPort.in-port.js';
import type { WaitingStartRecord, WaitingStartStorePort } from '../../ports/out/WaitingStartStorePort.out-port.js';
import { PromoteWaitingStartsUseCase } from '../PromoteWaitingStartsUseCase.use-case.js';

const RELEASED = '2026-12-01T09:00:00.000Z';
const CALLED = '2026-12-01T09:30:00.000Z';
const NOW = '2026-12-01T10:00:00.000Z';
const PAYLOAD = '{"brief":"one"}';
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
    payloadSha256: createHash('sha256').update(PAYLOAD).digest('hex'),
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
  await store.release(waiting(workOrderId, runId, attemptId), PAYLOAD);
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
  } = {},
) {
  const abandonStart = vi.fn(async (_request: AbandonStartRequest) => options.answer ?? ABANDONED);
  const listRuns = vi.fn(async () => (options.runIds ?? []).map((runId) => ({ runId }) as LaneRunRecord));
  const useCase = new PromoteWaitingStartsUseCase({
    enabled: options.enabled ?? true,
    store: options.store ?? store,
    pass,
    runs: { list: listRuns },
    start: { abandonStart },
  });
  return { useCase, abandonStart, listRuns, run: () => useCase.execute(NOW, async () => true) };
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
    expect(await useCase.execute(NOW, async () => true)).toEqual(ran([]));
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
    expect(await run()).toEqual(ran([entry('removed')]));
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
    expect(await run()).toEqual(ran([]));
    expect(abandonStart).not.toHaveBeenCalled();
    expect((await stored())[0]).toMatchObject({ status: 'waiting', lastCode: null });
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
});

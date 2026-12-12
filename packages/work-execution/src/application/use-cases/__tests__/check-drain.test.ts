/**
 * Unit tests for the read-only drain check (`CheckDrainUseCase`). Every
 * dependency is a fake; the stores' write methods throw if ever called.
 */

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { DrainFactsPort, DrainStoreName, LockProbe, StateLockScan } from '../../ports/out/DrainFactsPort.out-port.js';
import { CheckDrainUseCase } from '../CheckDrainUseCase.use-case.js';

const NOW = '2026-12-12T12:00:00.000Z';
const RUN_A = 'run-01JB000000000000000000000A';
const RUN_B = 'run-01JB000000000000000000000B';
const RUN_C = 'run-01JB000000000000000000000C';

function workOrder(id: string, state: WorkOrderRecord['state']): WorkOrderRecord {
  return {
    id,
    projectId: 'p',
    taskId: 't',
    laneId: 'l',
    repository: 'r',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['x'],
    policyRevision: 'p1',
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  };
}

function run(runId: string, workOrderId: string): LaneRunRecord {
  return { version: 1, runId, workOrderId, tier: 2, attemptIds: [], parked: null, revision: 1 } as unknown as LaneRunRecord;
}

function entry(runId: string, state: string): LaneRunJournalEntryRecord {
  return { kind: 'conduct', runId, state } as unknown as LaneRunJournalEntryRecord;
}

interface Setup {
  readonly runs?: LaneRunRecord[] | Error;
  readonly states?: Record<string, string>;
  readonly journal?: Error;
  readonly workOrders?: WorkOrderRecord[] | Error;
  readonly missing?: DrainStoreName[] | Error;
  readonly missingAfter?: DrainStoreName[];
  readonly scan?: StateLockScan | Error;
  readonly conductor?: LockProbe | Error;
  readonly driver?: LockProbe;
}

function build(setup: Setup = {}): { useCase: CheckDrainUseCase; calls: string[] } {
  const calls: string[] = [];
  let missingCalls = 0;
  const settle = <T>(value: T | Error): Promise<T> => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
  const facts: DrainFactsPort = {
    missingStores: () => {
      missingCalls += 1;
      return settle(missingCalls > 1 && setup.missingAfter !== undefined ? setup.missingAfter : (setup.missing ?? []));
    },
    scanStateLocks: () => settle(setup.scan ?? { status: 'ok', locks: [] }),
    probeConductorLock: () => settle(setup.conductor ?? 'free'),
    probeDriverLock: () => Promise.resolve(setup.driver ?? 'free'),
  };
  const useCase = new CheckDrainUseCase({
    facts,
    runRepo: {
      list: () => {
        calls.push('runs');
        return settle(setup.runs ?? []);
      },
    },
    runJournal: {
      listForRun: async (runId) => {
        calls.push('journal');
        if (setup.journal) throw setup.journal;
        const state = setup.states?.[runId];
        return state === undefined ? [] : [entry(runId, state)];
      },
    },
    workOrderRepo: {
      listWorkOrdersByProject: () => {
        calls.push('work-orders');
        return settle(setup.workOrders ?? []);
      },
    },
  });
  return { useCase, calls };
}

describe('CheckDrainUseCase', () => {
  it('is drained when every run is terminal or idle and nothing lingers', async () => {
    const { useCase } = build({
      runs: [run(RUN_A, 'wo-1'), run(RUN_B, 'wo-2')],
      states: { [RUN_A]: 'merged', [RUN_B]: 'running' },
      workOrders: [workOrder('wo-1', 'merged'), workOrder('wo-2', 'implementing')],
    });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result).toEqual({ outcome: 'drained', checkedAtIso: NOW, blockers: [], unverified: [], driverRunning: 'no' });
  });

  it.each(['gating', 'merging', 'collecting'])('blocks on a run in %s and names it', async (state) => {
    const { useCase } = build({ runs: [run(RUN_A, 'wo-1')], states: { [RUN_A]: state }, workOrders: [workOrder('wo-1', 'verifying')] });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('not-drained');
    expect(result.blockers).toEqual([{ kind: 'run-in-state', runId: RUN_A, state, workOrderId: 'wo-1' }]);
  });

  it.each(['fixing', 'parked', 'ready'])('does not block on a run in %s', async (state) => {
    const { useCase } = build({ runs: [run(RUN_A, 'wo-1')], states: { [RUN_A]: state }, workOrders: [workOrder('wo-1', 'verifying')] });
    expect((await useCase.checkDrain({ nowIso: NOW })).outcome).toBe('drained');
  });

  it('blocks once per non-terminal work order whose run ended merged', async () => {
    const { useCase } = build({
      runs: [run(RUN_A, 'wo-1'), run(RUN_B, 'wo-1'), run(RUN_C, 'wo-2')],
      states: { [RUN_A]: 'stopped', [RUN_B]: 'merged', [RUN_C]: 'merged' },
      workOrders: [workOrder('wo-1', 'approved'), workOrder('wo-2', 'reviewing'), workOrder('wo-3', 'merged')],
    });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.blockers).toEqual([
      { kind: 'merged-work-order-open', workOrderId: 'wo-1', state: 'approved', runId: RUN_B },
      { kind: 'merged-work-order-open', workOrderId: 'wo-2', state: 'reviewing', runId: RUN_C },
    ]);
  });

  it('lists a non-terminal work order with no run as unverified without blocking', async () => {
    const { useCase } = build({ runs: [], workOrders: [workOrder('wo-9', 'approved'), workOrder('wo-8', 'stopped')] });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('drained');
    expect(result.unverified).toEqual([{ kind: 'work-order-without-run', workOrderId: 'wo-9', state: 'approved' }]);
  });

  it('blocks on a lingering state lock, symlinked or not', async () => {
    const { useCase } = build({
      scan: {
        status: 'ok',
        locks: [
          { path: 'a.json.lock', ageSeconds: 5, symlink: false },
          { path: 'b.json.lock', ageSeconds: 7, symlink: true },
        ],
      },
    });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.blockers).toEqual([
      { kind: 'state-lock', path: 'a.json.lock', ageSeconds: 5, symlink: false },
      { kind: 'state-lock', path: 'b.json.lock', ageSeconds: 7, symlink: true },
    ]);
  });

  it('blocks when the scan is unknown or throws', async () => {
    for (const scan of [{ status: 'unknown' } as const, new Error('x')]) {
      const result = await build({ scan }).useCase.checkDrain({ nowIso: NOW });
      expect(result.blockers).toEqual([{ kind: 'probe-unknown', probe: 'state-locks' }]);
    }
  });

  it('blocks when the conductor lock is held, and reports unknown as probe-unknown', async () => {
    expect((await build({ conductor: 'held' }).useCase.checkDrain({ nowIso: NOW })).blockers).toEqual([
      { kind: 'driver-pass-in-progress', probe: 'conductor-lock' },
    ]);
    expect((await build({ conductor: 'unknown' }).useCase.checkDrain({ nowIso: NOW })).blockers).toEqual([
      { kind: 'probe-unknown', probe: 'conductor-lock' },
    ]);
    expect((await build({ conductor: new Error('x') }).useCase.checkDrain({ nowIso: NOW })).outcome).toBe('not-drained');
  });

  it('reports driverRunning without blocking', async () => {
    const result = await build({ driver: 'held' }).useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('drained');
    expect(result.driverRunning).toBe('yes');
  });

  it.each(['lane-runs', 'run-journal', 'work-orders'] as const)('a missing %s store is never drained', async (store) => {
    const { useCase } = build({ missing: [store] });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('not-drained');
    expect(result.blockers).toContainEqual({ kind: 'unreadable', store });
  });

  it('a missing conductor lock is never drained', async () => {
    // The adapter answers `unknown` for an absent file; the use case must not read that as free.
    const result = await build({ conductor: 'unknown' }).useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('not-drained');
  });

  it('an unreadable store is never drained and never throws', async () => {
    for (const setup of [{ runs: new Error('x') }, { workOrders: new Error('x') }] as Setup[]) {
      const result = await build(setup).useCase.checkDrain({ nowIso: NOW });
      expect(result.outcome).toBe('not-drained');
      expect(result.blockers[0]?.kind).toBe('unreadable');
    }
    const journal = await build({ runs: [run(RUN_A, 'wo-1')], journal: new Error('x') }).useCase.checkDrain({ nowIso: NOW });
    expect(journal.blockers).toContainEqual({ kind: 'unreadable', store: 'run-journal' });
    const facts = await build({ missing: new Error('x') }).useCase.checkDrain({ nowIso: NOW });
    expect(facts.outcome).toBe('not-drained');
  });

  it('blocks on a store that vanished during the reads', async () => {
    const { useCase } = build({ missingAfter: ['work-orders'] });
    const result = await useCase.checkDrain({ nowIso: NOW });
    expect(result.outcome).toBe('not-drained');
    expect(result.blockers).toEqual([{ kind: 'unreadable', store: 'work-orders' }]);
  });

  it('reads the run list before the journal', async () => {
    const { useCase, calls } = build({ runs: [run(RUN_A, 'wo-1')], states: { [RUN_A]: 'running' }, workOrders: [workOrder('wo-1', 'approved')] });
    await useCase.checkDrain({ nowIso: NOW });
    expect(calls.indexOf('runs')).toBeLessThan(calls.indexOf('journal'));
  });

  it('never reads a store the facts report missing', async () => {
    const { useCase, calls } = build({ missing: ['lane-runs', 'run-journal', 'work-orders'] });
    await useCase.checkDrain({ nowIso: NOW });
    expect(calls).toEqual([]);
  });
});

/**
 * CheckDrainUseCase: the read-only drain check. Not drained while a run is
 * gating, merging or collecting, a state-store lock lingers, a non-terminal
 * work order has a run that ended merged, or the driver holds `conductor.lock`.
 * It reads the run list before the journal, never writes, and treats a missing
 * or unreadable store and an unanswered probe as blockers.
 */

import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { WorkOrderRecord } from '../../domain/execution-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type {
  CheckDrainPort,
  CheckDrainRequest,
  CheckDrainResult,
  DrainBlocker,
  DrainUnverified,
} from '../ports/in/CheckDrainPort.in-port.js';
import type { DrainFactsPort } from '../ports/out/DrainFactsPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';

export interface CheckDrainDependencies {
  readonly facts: DrainFactsPort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
}

const BLOCKING_RUN_STATES: readonly LaneRunStateValue[] = ['gating', 'merging', 'collecting'];

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function attempt<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

export class CheckDrainUseCase implements CheckDrainPort {
  constructor(private readonly deps: CheckDrainDependencies) {}

  async checkDrain(request: CheckDrainRequest): Promise<CheckDrainResult> {
    const { facts } = this.deps;
    const blockers: DrainBlocker[] = [];
    const unverified: DrainUnverified[] = [];

    const missingList = await attempt(() => facts.missingStores());
    const missing = new Set<string>(missingList ?? ['lane-runs', 'run-journal', 'work-orders']);
    if (missingList === null) {
      blockers.push({ kind: 'unreadable', store: 'stores' });
    }
    for (const store of missing) {
      if (missingList !== null) {
        blockers.push({ kind: 'unreadable', store });
      }
    }

    // Runs before the journal: a run created between the two reads is then
    // absent from the list rather than present with no journal.
    const runs: readonly LaneRunRecord[] | null = missing.has('lane-runs') ? null : await attempt(() => this.deps.runRepo.list());
    if (runs === null && !missing.has('lane-runs')) {
      blockers.push({ kind: 'unreadable', store: 'lane-runs' });
    }
    let states: Map<string, LaneRunStateValue> | null = null;
    if (runs !== null && !missing.has('run-journal')) {
      const journals = await attempt(() =>
        journalsForRuns(
          this.deps.runJournal,
          runs.map((run) => run.runId),
        ),
      );
      if (journals === null) {
        blockers.push({ kind: 'unreadable', store: 'run-journal' });
      } else {
        states = new Map(runs.map((run) => [run.runId, laneRunJournalState(journals.get(run.runId) ?? [], run.runId)]));
      }
    }
    const workOrders: readonly WorkOrderRecord[] | null = missing.has('work-orders')
      ? null
      : await attempt(() => this.deps.workOrderRepo.listWorkOrdersByProject());
    if (workOrders === null && !missing.has('work-orders')) {
      blockers.push({ kind: 'unreadable', store: 'work-orders' });
    }

    if (runs !== null && states !== null) {
      for (const run of runs) {
        const state = states.get(run.runId) ?? 'ready';
        if (BLOCKING_RUN_STATES.includes(state)) {
          blockers.push({ kind: 'run-in-state', runId: run.runId, state, workOrderId: run.workOrderId });
        }
      }
      if (workOrders !== null) {
        const runsByWorkOrder = new Map<string, LaneRunRecord[]>();
        for (const run of runs) {
          const list = runsByWorkOrder.get(run.workOrderId) ?? [];
          list.push(run);
          runsByWorkOrder.set(run.workOrderId, list);
        }
        for (const workOrder of workOrders) {
          if (workOrder.state === 'merged' || workOrder.state === 'stopped') {
            continue;
          }
          const own = runsByWorkOrder.get(workOrder.id) ?? [];
          if (own.length === 0) {
            unverified.push({ kind: 'work-order-without-run', workOrderId: workOrder.id, state: workOrder.state });
            continue;
          }
          const mergedRun = own.find((run) => states.get(run.runId) === 'merged');
          if (mergedRun !== undefined) {
            blockers.push({ kind: 'merged-work-order-open', workOrderId: workOrder.id, state: workOrder.state, runId: mergedRun.runId });
          }
        }
      }
    }

    // A store that vanished during the reads would have read as empty (ENOENT).
    const missingAfter = await attempt(() => facts.missingStores());
    if (missingAfter === null) {
      blockers.push({ kind: 'unreadable', store: 'stores' });
    } else {
      for (const store of missingAfter) {
        if (!missing.has(store)) {
          blockers.push({ kind: 'unreadable', store });
        }
      }
    }

    const scan = await attempt(() => facts.scanStateLocks());
    if (scan === null || scan.status === 'unknown') {
      blockers.push({ kind: 'probe-unknown', probe: 'state-locks' });
    } else {
      for (const lock of scan.locks) {
        blockers.push({ kind: 'state-lock', path: lock.path, ageSeconds: lock.ageSeconds, symlink: lock.symlink });
      }
    }

    const conductor = (await attempt(() => facts.probeConductorLock())) ?? 'unknown';
    if (conductor === 'held') {
      blockers.push({ kind: 'driver-pass-in-progress', probe: 'conductor-lock' });
    } else if (conductor === 'unknown') {
      blockers.push({ kind: 'probe-unknown', probe: 'conductor-lock' });
    }
    const driver = (await attempt(() => facts.probeDriverLock())) ?? 'unknown';

    unverified.sort((a, b) => byCodeUnit(a.workOrderId, b.workOrderId));
    return {
      outcome: blockers.length === 0 ? 'drained' : 'not-drained',
      checkedAtIso: request.nowIso,
      blockers,
      unverified,
      driverRunning: driver === 'held' ? 'yes' : driver === 'free' ? 'no' : 'unknown',
    };
  }
}

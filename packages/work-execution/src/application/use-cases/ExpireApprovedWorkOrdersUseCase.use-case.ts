/**
 * ExpireApprovedWorkOrdersUseCase (C2): an approved work order that has no run after the TTL
 * (`policy.conductor.workOrders.approvedTtlMinutes`) is released: one keyed attention item, one
 * `work-order-expired` journal entry, then the work order is stopped.
 *
 * The TTL is measured only across non-halted time (`windowStartIso`), and only an order that was
 * admissible but never started expires: an order waiting on a prerequisite, an owned-path overlap or
 * the global cap is left alone. The release itself runs inside the admission critical section that
 * starts use, re-reads the order, its runs, attempts and held reservations, and saves with the order's
 * revision as a compare-and-set: anything found, or a moved revision, means no expiry this pass.
 * A refused attention item also means no expiry this pass (it is retried next pass). The journal entry
 * id is deterministic and the attention item keyed, so a crash between the steps replays harmlessly.
 */
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { laneRunOwnedPathsOverlap } from '../../domain/lane-run-packages.js';
import { expiredApprovedWorkOrders } from '../../domain/work-order-expiry.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { ActionJournalEntryRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import { DuplicateJournalEntryError } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';

export interface ExpireApprovedWorkOrdersDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject' | 'findWorkOrderById' | 'saveWorkOrder'>;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listActiveReservations'>;
  /** Raises one attention item (the coordination store's keyed record); a returned `refused` stops the expiry. */
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  /** `policy.conductor.workOrders.approvedTtlMinutes`. */
  readonly ttlMinutes: number;
  /** The global active-run cap; absent: capacity never blocks an expiry. */
  readonly maxActiveRuns?: number;
  /**
   * The critical section starts use (the admission serializer). Absent: the work runs directly.
   * `busy` (the lock was not taken) means no expiry this pass.
   */
  readonly exclusive?: <T>(work: () => Promise<T>) => Promise<{ readonly outcome: 'busy' } | { readonly outcome: 'ran'; readonly value: T }>;
}

export type ExpireApprovedWorkOrdersResult =
  | { readonly outcome: 'completed'; readonly expired: readonly string[] }
  | { readonly outcome: 'unreadable' };

const RAISED = new Set(['raised', 'refreshed', 'reopened']);

function isTerminalRun(state: LaneRunStateValue): boolean {
  return (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
}

export class ExpireApprovedWorkOrdersUseCase {
  constructor(private readonly deps: ExpireApprovedWorkOrdersDependencies) {}

  /** `windowStartIso`: the start of the current non-halted window (the last halt change); the TTL never counts time before it. */
  async expireApprovedWorkOrders(nowIso: string, windowStartIso?: string): Promise<ExpireApprovedWorkOrdersResult> {
    let workOrders: readonly WorkOrderRecord[];
    let runs: Awaited<ReturnType<ExpireApprovedWorkOrdersDependencies['runRepo']['list']>>;
    let held: Awaited<ReturnType<ExpireApprovedWorkOrdersDependencies['executionJournal']['listActiveReservations']>>;
    let states: ReadonlyMap<string, LaneRunStateValue>;
    try {
      [workOrders, runs, held] = await Promise.all([
        this.deps.workOrderRepo.listWorkOrdersByProject(),
        this.deps.runRepo.list(),
        this.deps.executionJournal.listActiveReservations(),
      ]);
      const journals = await journalsForRuns(this.deps.runJournal, runs.map((run) => run.runId));
      states = new Map(runs.map((run) => [run.runId, laneRunJournalState(journals.get(run.runId) ?? [], run.runId)]));
    } catch {
      return { outcome: 'unreadable' };
    }
    const withRuns = new Set(runs.map((run) => run.workOrderId));
    const candidates = expiredApprovedWorkOrders(workOrders, withRuns, nowIso, this.deps.ttlMinutes, windowStartIso);
    if (candidates.length === 0) {
      return { outcome: 'completed', expired: [] };
    }
    const byId = new Map(workOrders.map((order) => [order.id, order]));
    const liveOrderIds = new Set<string>();
    for (const run of runs) {
      const state = states.get(run.runId);
      if (state !== undefined && !isTerminalRun(state)) {
        liveOrderIds.add(run.workOrderId);
      }
    }
    for (const reservation of held) {
      if (typeof reservation.workOrderId === 'string') {
        liveOrderIds.add(reservation.workOrderId);
      }
    }
    const capacityFull = this.deps.maxActiveRuns !== undefined && held.length >= this.deps.maxActiveRuns;
    const expired: string[] = [];
    for (const order of candidates) {
      if (capacityFull || this.isBlocked(order, byId, liveOrderIds)) {
        continue;
      }
      if (await this.expireOne(order, nowIso)) {
        expired.push(order.id);
      }
    }
    return { outcome: 'completed', expired };
  }

  /** Waiting on a prerequisite that has not merged, or on an owned-path overlap with live work: not an expiry. */
  private isBlocked(order: WorkOrderRecord, byId: ReadonlyMap<string, WorkOrderRecord>, liveOrderIds: ReadonlySet<string>): boolean {
    for (const prerequisiteId of order.prerequisiteWorkOrderIds ?? []) {
      if (byId.get(prerequisiteId)?.state !== 'merged') {
        return true;
      }
    }
    for (const liveId of liveOrderIds) {
      const other = byId.get(liveId);
      if (other === undefined || liveId === order.id) {
        continue;
      }
      if (laneRunOwnedPathsOverlap(order, other)) {
        return true;
      }
    }
    return false;
  }

  private async expireOne(order: WorkOrderRecord, nowIso: string): Promise<boolean> {
    try {
      const guarded = this.deps.exclusive === undefined
        ? { outcome: 'ran' as const, value: await this.releaseLocked(order, nowIso) }
        : await this.deps.exclusive(() => this.releaseLocked(order, nowIso));
      return guarded.outcome === 'ran' && guarded.value;
    } catch {
      // Advisory: a stale revision or an unwritable store leaves the order for the next pass.
      return false;
    }
  }

  /** Inside the admission critical section: re-check everything, then release with a revision compare-and-set. */
  private async releaseLocked(order: WorkOrderRecord, nowIso: string): Promise<boolean> {
    const fresh = await this.deps.workOrderRepo.findWorkOrderById(order.id);
    if (fresh === null || fresh.state !== 'approved' || fresh.revision !== order.revision) {
      return false;
    }
    const [runs, attempts, held] = await Promise.all([
      this.deps.runRepo.list(),
      this.deps.attemptRepo.listAttemptsByWorkOrder(order.id),
      this.deps.executionJournal.listActiveReservations(),
    ]);
    if (runs.some((run) => run.workOrderId === order.id) || attempts.length > 0) {
      return false;
    }
    if (held.some((reservation) => reservation.workOrderId === order.id)) {
      return false;
    }
    const raised = await this.deps.recordAttentionItem(
      {
        projectId: order.projectId,
        kind: 'work-order-expired',
        subject: { kind: 'work-order', ref: order.id },
        workOrderId: order.id,
        summary: `approved work order released after ${this.deps.ttlMinutes} minutes with no run`,
      },
      'work-execution',
    );
    const outcome = (raised as { readonly outcome?: unknown } | null)?.outcome;
    if (typeof outcome !== 'string' || !RAISED.has(outcome)) {
      return false;
    }
    const entry: ActionJournalEntryRecord = {
      id: `work-order-expired:${order.id}`,
      attemptId: `work-order-expired-${order.id}`,
      workOrderId: order.id,
      action: 'work-order-expired',
      baseCommit: order.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: null,
      detail: `ttlMinutes=${this.deps.ttlMinutes}`,
    };
    try {
      await this.deps.executionJournal.appendJournalEntry(entry);
    } catch (error) {
      if (!(error instanceof DuplicateJournalEntryError)) {
        throw error;
      }
    }
    await this.deps.workOrderRepo.saveWorkOrder({
      ...fresh,
      state: 'stopped',
      revision: fresh.revision + 1,
      updatedAtIso: nowIso,
    });
    return true;
  }
}

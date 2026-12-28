/**
 * ExpireApprovedWorkOrdersUseCase (C2): an approved work order that has no run after the TTL
 * (`policy.conductor.workOrders.approvedTtlMinutes`) is released: one keyed attention item, one
 * `work-order-expired` journal entry, then the work order is stopped.
 *
 * The release is a revision compare-and-set first; the attention item and the journal entry are written only
 * after it succeeds, so a lost race leaves no notice. A crash after the save is repaired by the next pass: a
 * stopped order carrying `expiredAtIso` and no journal entry gets its notice then (the journal entry, written
 * last, is the idempotency marker keyed by order id).
 *
 * The TTL is measured only across non-halted time (`windowStartIso`), and only an order that was
 * admissible but never started expires: an order waiting on a live prerequisite, an owned-path overlap or
 * the global cap is left alone. A dead wait (a prerequisite that is missing, or stopped with no newer work
 * order for the same plan, lane and task) can never end, so that order expires even while the cap is full.
 * An approved order still waiting past `waitAttentionHours` gets one keyed attention item per order (a
 * per-process set suppresses repeats; the item is keyed, so a restart refreshes rather than duplicates) and
 * is not released. Those hours run from the last halt change, so halted time never counts.
 *
 * The TTL of a dead wait also runs from the latest `updatedAtIso` of its stopped prerequisites, so a successor can be
 * registered after a stop before the dependent is released. Successors are re-read inside the admission section
 * with the compare-and-set; a successor registered outside that section after the re-read and before the save is
 * not seen (a narrow window, and registration of one is the operator's recovery, not a start). The release itself runs inside the admission critical section that
 * starts use, re-evaluates every skip condition (prerequisites, overlap, cap, runs, attempts, reservations)
 * from fresh reads, and saves with the order's revision as a compare-and-set: anything found, or a moved
 * revision, means no expiry this pass. The attention item is keyed and the journal entry id deterministic,
 * so a replayed notice is harmless.
 */
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { laneRunOwnedPathsOverlap } from '../../domain/lane-run-packages.js';
import { deadWaitOf, expiredApprovedWorkOrders } from '../../domain/work-order-expiry.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { ActionJournalEntryRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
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
  readonly executionJournal: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listActiveReservations' | 'listJournalEntriesForAttempt'>;
  /** Raises one attention item (the coordination store's keyed record); a returned `refused` stops the expiry. */
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  /** `policy.conductor.workOrders.approvedTtlMinutes`. */
  readonly ttlMinutes: number;
  /** The global active-run cap; absent: capacity never blocks an expiry. */
  readonly maxActiveRuns?: number;
  /** `policy.conductor.waitAttentionHours`; absent: 24. */
  readonly waitAttentionHours?: number;
  /** Order ids already noticed as waiting; share one set across passes to keep the notice once per order. */
  readonly waitNoticed?: Set<string>;
  /**
   * Default `false`. When `true`, the `work-order-expired` attention item is not raised: the order is
   * still released and the journal entry still written, with the same idempotency marker.
   */
  readonly suppressExpiredAttentionItem?: boolean;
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

/**
 * Reads the optional suppression switch once. A present value must be a boolean; any other runtime value is a
 * malformed dependency and is refused before the use case can release an order or raise an attention item.
 */
function validatedSuppressExpiredAttentionItem(deps: ExpireApprovedWorkOrdersDependencies): boolean {
  const value = deps.suppressExpiredAttentionItem;
  if (value !== undefined && typeof value !== 'boolean') {
    throw new TypeError('ExpireApprovedWorkOrdersDependencies.suppressExpiredAttentionItem must be a boolean');
  }
  return value ?? false;
}

function isTerminalRun(state: LaneRunStateValue): boolean {
  return (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
}

export class ExpireApprovedWorkOrdersUseCase {
  /** Orders whose notice is confirmed journalled: each stopped order is checked once per instance. */
  private readonly reconciledIds = new Set<string>();
  private readonly waitNoticed: Set<string>;
  private readonly suppressExpiredAttentionItem: boolean;

  constructor(private readonly deps: ExpireApprovedWorkOrdersDependencies) {
    this.suppressExpiredAttentionItem = validatedSuppressExpiredAttentionItem(deps);
    this.waitNoticed = deps.waitNoticed ?? new Set<string>();
  }

  /** One fresh read of everything the skip conditions depend on. */
  private async snapshot(): Promise<{
    readonly workOrders: readonly WorkOrderRecord[];
    readonly runs: readonly LaneRunRecord[];
    readonly byId: ReadonlyMap<string, WorkOrderRecord>;
    readonly liveOrderIds: ReadonlySet<string>;
    readonly capacityFull: boolean;
  }> {
    const [workOrders, runs, held] = await Promise.all([
      this.deps.workOrderRepo.listWorkOrdersByProject(),
      this.deps.runRepo.list(),
      this.deps.executionJournal.listActiveReservations(),
    ]);
    const journals = await journalsForRuns(this.deps.runJournal, runs.map((run) => run.runId));
    const liveOrderIds = new Set<string>();
    for (const run of runs) {
      if (!isTerminalRun(laneRunJournalState(journals.get(run.runId) ?? [], run.runId))) {
        liveOrderIds.add(run.workOrderId);
      }
    }
    for (const reservation of held) {
      if (typeof reservation.workOrderId === 'string') {
        liveOrderIds.add(reservation.workOrderId);
      }
    }
    return {
      workOrders,
      runs,
      byId: new Map(workOrders.map((order) => [order.id, order])),
      liveOrderIds,
      capacityFull: this.deps.maxActiveRuns !== undefined && held.length >= this.deps.maxActiveRuns,
    };
  }

  /** `windowStartIso`: the start of the current non-halted window (the last halt change); the TTL never counts time before it. */
  async expireApprovedWorkOrders(nowIso: string, windowStartIso?: string): Promise<ExpireApprovedWorkOrdersResult> {
    let first: Awaited<ReturnType<ExpireApprovedWorkOrdersUseCase['snapshot']>>;
    try {
      first = await this.snapshot();
    } catch {
      return { outcome: 'unreadable' };
    }
    await this.reconcileNotices(first.workOrders);
    const withRuns = new Set(first.runs.map((run) => run.workOrderId));
    const candidates = expiredApprovedWorkOrders(first.workOrders, withRuns, nowIso, this.deps.ttlMinutes, windowStartIso);
    const expired: string[] = [];
    for (const order of candidates) {
      // A dead wait expires whatever the cap or an overlap says (after its own grace); any other wait is left alone.
      const dead = deadWaitOf(order, first.workOrders);
      if (dead.dead) {
        if (!this.deadWaitDue(order, dead.stoppedAtIso, nowIso, windowStartIso)) {
          continue;
        }
      } else if (first.capacityFull || this.isBlocked(order, first.byId, first.liveOrderIds)) {
        continue;
      }
      if (await this.expireOne(order, nowIso, windowStartIso)) {
        expired.push(order.id);
      }
    }
    await this.noticeLongWaits(first.workOrders, withRuns, new Set(expired), nowIso, windowStartIso);
    return { outcome: 'completed', expired };
  }

  /** The TTL of a dead wait counted from the later of the window start and its stopped prerequisite's last update. */
  private deadWaitDue(order: WorkOrderRecord, stoppedAtIso: string | undefined, nowIso: string, windowStartIso: string | undefined): boolean {
    let from = windowStartIso;
    if (stoppedAtIso !== undefined) {
      const stopped = Date.parse(stoppedAtIso);
      const window = from === undefined ? Number.NEGATIVE_INFINITY : Date.parse(from);
      if (!(stopped <= window)) {
        from = stoppedAtIso;
      }
    }
    return expiredApprovedWorkOrders([order], new Set(), nowIso, this.deps.ttlMinutes, from).length > 0;
  }

  /** One keyed attention item per approved order that waited past `waitAttentionHours` without a run; nothing is released. */
  private async noticeLongWaits(
    workOrders: readonly WorkOrderRecord[],
    withRuns: ReadonlySet<string>,
    expiredIds: ReadonlySet<string>,
    nowIso: string,
    windowStartIso: string | undefined,
  ): Promise<void> {
    const hours = this.deps.waitAttentionHours ?? 24;
    if (!Number.isFinite(hours) || hours <= 0) {
      return;
    }
    for (const order of expiredApprovedWorkOrders(workOrders, withRuns, nowIso, hours * 60, windowStartIso)) {
      if (expiredIds.has(order.id) || this.waitNoticed.has(order.id)) {
        continue;
      }
      try {
        const raised = await this.deps.recordAttentionItem(
          {
            projectId: order.projectId,
            kind: 'work-order-waiting',
            subject: { kind: 'work-order', ref: order.id },
            workOrderId: order.id,
            summary: `approved work order has waited over ${hours} hours without a run; it is not released`,
          },
          'work-execution',
        );
        const outcome = (raised as { readonly outcome?: unknown } | null)?.outcome;
        if (typeof outcome === 'string' && RAISED.has(outcome)) {
          this.waitNoticed.add(order.id);
        }
      } catch {
        // Advisory: the next pass repeats it.
      }
    }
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

  private async expireOne(order: WorkOrderRecord, nowIso: string, windowStartIso: string | undefined): Promise<boolean> {
    try {
      const guarded = this.deps.exclusive === undefined
        ? { outcome: 'ran' as const, value: await this.releaseLocked(order, nowIso, windowStartIso) }
        : await this.deps.exclusive(() => this.releaseLocked(order, nowIso, windowStartIso));
      if (guarded.outcome !== 'ran' || guarded.value === null) {
        return false;
      }
      await this.notify(guarded.value);
      return true;
    } catch {
      // Advisory: a stale revision or an unwritable store leaves the order for the next pass.
      return false;
    }
  }

  /**
   * Inside the admission critical section: every skip condition is re-evaluated from fresh reads, then the
   * order is saved as `stopped` with its revision as a compare-and-set. Returns the saved record, or null.
   */
  private async releaseLocked(order: WorkOrderRecord, nowIso: string, windowStartIso: string | undefined): Promise<WorkOrderRecord | null> {
    const now = await this.snapshot();
    const fresh = now.byId.get(order.id);
    if (fresh === undefined || fresh.state !== 'approved' || fresh.revision !== order.revision) {
      return null;
    }
    if (now.runs.some((run) => run.workOrderId === order.id) || now.liveOrderIds.has(order.id)) {
      return null;
    }
    if (expiredApprovedWorkOrders([fresh], new Set(), nowIso, this.deps.ttlMinutes, windowStartIso).length === 0) {
      return null;
    }
    const dead = deadWaitOf(fresh, now.workOrders);
    if (dead.dead) {
      if (!this.deadWaitDue(fresh, dead.stoppedAtIso, nowIso, windowStartIso)) {
        return null;
      }
    } else if (now.capacityFull || this.isBlocked(fresh, now.byId, now.liveOrderIds)) {
      return null;
    }
    const attempts = await this.deps.attemptRepo.listAttemptsByWorkOrder(order.id);
    if (attempts.length > 0) {
      return null;
    }
    const saved: WorkOrderRecord = {
      ...fresh,
      state: 'stopped',
      revision: fresh.revision + 1,
      updatedAtIso: nowIso,
      expiredAtIso: nowIso,
    };
    await this.deps.workOrderRepo.saveWorkOrder(saved);
    return saved;
  }

  /** Raises the keyed attention item, then (last, as the idempotency marker) journals; false when the item was refused. */
  private async notify(order: WorkOrderRecord): Promise<boolean> {
    try {
      if (!this.suppressExpiredAttentionItem) {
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
      }
      const entry: ActionJournalEntryRecord = {
        id: `work-order-expired:${order.id}`,
        attemptId: `work-order-expired-${order.id}`,
        workOrderId: order.id,
        action: 'work-order-expired',
        baseCommit: order.baseCommit,
        recordedAtIso: order.expiredAtIso ?? order.updatedAtIso,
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
      return true;
    } catch {
      return false;
    }
  }

  /** Crash repair, however long ago the release was: a stopped order carrying `expiredAtIso` and no journal entry gets its notice now. */
  private async reconcileNotices(workOrders: readonly WorkOrderRecord[]): Promise<void> {
    for (const order of workOrders) {
      if (
        order.state !== 'stopped'
        || typeof order.expiredAtIso !== 'string'
        || !Number.isFinite(Date.parse(order.expiredAtIso))
        || this.reconciledIds.has(order.id)
      ) {
        continue;
      }
      try {
        const done = await this.deps.executionJournal.listJournalEntriesForAttempt(`work-order-expired-${order.id}`);
        if (done.length > 0 || await this.notify(order)) {
          this.reconciledIds.add(order.id);
        }
      } catch {
        // Advisory: the next pass repeats it.
      }
    }
  }
}

/**
 * ExpireApprovedWorkOrdersUseCase (C2): an approved work order that has no run after the TTL
 * (`policy.conductor.workOrders.approvedTtlMinutes`) is released: one `work-order-expired` journal
 * entry, one attention item, then the work order is stopped. The journal entry id is deterministic
 * and the attention item is keyed, so a crash between the steps replays harmlessly; once the order is
 * stopped it is never read again, so the item is raised once. A work order that has any run is never touched.
 */
import { expiredApprovedWorkOrders } from '../../domain/work-order-expiry.js';
import type { ActionJournalEntryRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import { DuplicateJournalEntryError } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export interface ExpireApprovedWorkOrdersDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject' | 'saveWorkOrder'>;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'appendJournalEntry'>;
  /** Raises one attention item (the coordination store's keyed record). */
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  /** `policy.conductor.workOrders.approvedTtlMinutes`. */
  readonly ttlMinutes: number;
}

export type ExpireApprovedWorkOrdersResult =
  | { readonly outcome: 'completed'; readonly expired: readonly string[] }
  | { readonly outcome: 'unreadable' };

export class ExpireApprovedWorkOrdersUseCase {
  constructor(private readonly deps: ExpireApprovedWorkOrdersDependencies) {}

  async expireApprovedWorkOrders(nowIso: string): Promise<ExpireApprovedWorkOrdersResult> {
    let workOrders: readonly WorkOrderRecord[];
    let withRuns: Set<string>;
    try {
      const [orders, runs] = await Promise.all([this.deps.workOrderRepo.listWorkOrdersByProject(), this.deps.runRepo.list()]);
      workOrders = orders;
      withRuns = new Set(runs.map((run) => run.workOrderId));
    } catch {
      return { outcome: 'unreadable' };
    }
    const expired: string[] = [];
    for (const order of expiredApprovedWorkOrders(workOrders, withRuns, nowIso, this.deps.ttlMinutes)) {
      if (await this.expireOne(order, nowIso)) {
        expired.push(order.id);
      }
    }
    return { outcome: 'completed', expired };
  }

  private async expireOne(order: WorkOrderRecord, nowIso: string): Promise<boolean> {
    try {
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
      await this.deps.recordAttentionItem(
        {
          projectId: order.projectId,
          kind: 'work-order-expired',
          subject: { kind: 'work-order', ref: order.id },
          workOrderId: order.id,
          summary: `approved work order released after ${this.deps.ttlMinutes} minutes with no run`,
        },
        'work-execution',
      );
      await this.deps.workOrderRepo.saveWorkOrder({
        ...order,
        state: 'stopped',
        revision: order.revision + 1,
        updatedAtIso: nowIso,
      });
      return true;
    } catch {
      // Advisory: a stale revision (the order got a run meanwhile) or an unwritable store leaves the order for the next pass.
      return false;
    }
  }
}

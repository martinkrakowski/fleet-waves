/**
 * C2: which approved work orders have waited longer than the TTL without any run.
 * Pure: the caller supplies the work orders, the ids of the work orders any run names, the
 * clock and the TTL. An unreadable timestamp never expires an order (fail closed).
 */
import type { WorkOrderRecord } from './execution-records.js';

export function expiredApprovedWorkOrders(
  workOrders: readonly WorkOrderRecord[],
  workOrderIdsWithRuns: ReadonlySet<string>,
  nowIso: string,
  ttlMinutes: number,
): readonly WorkOrderRecord[] {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now) || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    return [];
  }
  const expired: WorkOrderRecord[] = [];
  for (const order of workOrders) {
    if (order.state !== 'approved' || workOrderIdsWithRuns.has(order.id)) {
      continue;
    }
    const since = Date.parse(order.updatedAtIso);
    if (Number.isFinite(since) && now - since >= ttlMinutes * 60_000) {
      expired.push(order);
    }
  }
  return expired.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

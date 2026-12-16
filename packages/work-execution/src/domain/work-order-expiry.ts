/**
 * C2: which approved work orders have waited longer than the TTL without any run.
 * Pure: the caller supplies the work orders, the ids of the work orders any run names, the
 * clock, the TTL and the start of the current non-halted window. The wait is measured from the
 * later of the order's last update and `windowStartIso` (the last halt change), so time spent
 * halted never counts. An unreadable timestamp never expires an order (fail closed).
 */
import type { WorkOrderRecord } from './execution-records.js';

export function expiredApprovedWorkOrders(
  workOrders: readonly WorkOrderRecord[],
  workOrderIdsWithRuns: ReadonlySet<string>,
  nowIso: string,
  ttlMinutes: number,
  windowStartIso?: string,
): readonly WorkOrderRecord[] {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now) || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
    return [];
  }
  const windowStart = windowStartIso === undefined ? Number.NEGATIVE_INFINITY : Date.parse(windowStartIso);
  if (Number.isNaN(windowStart)) {
    return [];
  }
  const expired: WorkOrderRecord[] = [];
  for (const order of workOrders) {
    if (order.state !== 'approved' || workOrderIdsWithRuns.has(order.id)) {
      continue;
    }
    const updated = Date.parse(order.updatedAtIso);
    if (Number.isFinite(updated) && now - Math.max(updated, windowStart) >= ttlMinutes * 60_000) {
      expired.push(order);
    }
  }
  return expired.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * C2: which approved work orders have waited longer than the TTL without any run.
 * Pure: the caller supplies the work orders, the ids of the work orders any run names, the
 * clock, the TTL and the start of the current non-halted window. The wait is measured from the
 * later of the order's last update and `windowStartIso` (the last halt change), so time spent
 * halted never counts. An unreadable timestamp never expires an order (fail closed).
 *
 * `hasDeadPrerequisite` names a wait that can never end: a prerequisite that is missing, or stopped
 * (terminal, unmerged) with no successor that keeps the wait alive. A successor supersedes it, or is a
 * newer work order for the same plan, lane and task (fail closed on an unreadable clock). A stopped
 * successor keeps the wait alive only through a successor of its own.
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

/** CB52: how long an approved work order may sit with no run before it stops claiming its owned paths. */
export const DEFAULT_RUNLESS_APPROVED_GRACE_MINUTES = 360;

/** The ids of the work orders any run names. */
export function workOrderIdsNamedByRuns(runs: readonly { readonly workOrderId: string }[]): ReadonlySet<string> {
  return new Set(runs.map((run) => run.workOrderId));
}

/**
 * CB52: approved work orders with no run that are older than the grace (measured from the last
 * update). Such an order no longer counts toward owned-path overlap and is reported as stale so it
 * can be closed. Pure; an unreadable timestamp or a non-positive grace never marks an order stale.
 */
export function staleRunlessApprovedWorkOrders(
  workOrders: readonly WorkOrderRecord[],
  workOrderIdsWithRuns: ReadonlySet<string>,
  nowIso: string,
  graceMinutes: number = DEFAULT_RUNLESS_APPROVED_GRACE_MINUTES,
): readonly WorkOrderRecord[] {
  return expiredApprovedWorkOrders(workOrders, workOrderIdsWithRuns, nowIso, graceMinutes);
}

/** CB52: the least age, in minutes, of a run-less approved order a same-lane registration may supersede. */
export const MIN_SUPERSEDABLE_AGE_MINUTES = 10;

/**
 * CB52: an approved order no run names whose last update is at least `minAgeMinutes` before `nowMs`.
 * A missing, unparseable or future timestamp is never supersedable (fail closed).
 */
export function isSupersedableRunlessOrder(
  order: WorkOrderRecord,
  workOrderIdsWithRuns: ReadonlySet<string>,
  nowMs: number,
  minAgeMinutes: number,
): boolean {
  if (order.state !== 'approved' || workOrderIdsWithRuns.has(order.id) || !Number.isFinite(nowMs)) {
    return false;
  }
  const updated = Date.parse(order.updatedAtIso);
  return Number.isFinite(updated) && updated <= nowMs && nowMs - updated >= minAgeMinutes * 60_000;
}

function samePlan(left: WorkOrderRecord, right: WorkOrderRecord): boolean {
  if (left.projectId !== right.projectId) {
    return false;
  }
  const a = left.planRef;
  const b = right.planRef;
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return a.projectId === b.projectId && a.planId === b.planId && a.laneId === b.laneId;
}

/**
 * A successor of `previous`: a work order that supersedes it, or one for the same plan, lane and task that is
 * created after it or is not yet terminal (whatever its timestamp says).
 */
function isSuccessor(other: WorkOrderRecord, previous: WorkOrderRecord): boolean {
  if (other.supersedesWorkOrderId === previous.id) {
    return true;
  }
  if (other.taskId !== previous.taskId || other.laneId !== previous.laneId || !samePlan(other, previous)) {
    return false;
  }
  if (other.state !== 'merged' && other.state !== 'stopped') {
    return true;
  }
  const created = Date.parse(previous.createdAtIso);
  const otherCreated = Date.parse(other.createdAtIso);
  return !Number.isFinite(created) || !Number.isFinite(otherCreated) || otherCreated > created;
}

/**
 * The stopped `prerequisite` and every stopped order that succeeds it, directly or through other stopped ones; or
 * undefined when any of them has a successor that is not stopped. `dependentId` is never a successor.
 */
function deadChainOf(
  prerequisite: WorkOrderRecord,
  workOrders: readonly WorkOrderRecord[],
  dependentId: string,
): readonly WorkOrderRecord[] | undefined {
  const visited = new Set([prerequisite.id]);
  const chain = [prerequisite];
  // `chain` grows while it is walked; `visited` ends a cycle.
  for (const previous of chain) {
    for (const other of workOrders) {
      if (visited.has(other.id) || other.id === dependentId || !isSuccessor(other, previous)) {
        continue;
      }
      if (other.state !== 'stopped') {
        return undefined;
      }
      visited.add(other.id);
      chain.push(other);
    }
  }
  return chain;
}

/** The later of two stop times. An unreadable one, once seen, is kept whatever follows. */
function laterStop(latest: string | undefined, candidate: string): string {
  if (latest === undefined) {
    return candidate;
  }
  if (!Number.isFinite(Date.parse(latest)) || Date.parse(candidate) <= Date.parse(latest)) {
    return latest;
  }
  return candidate;
}

/**
 * The dead-wait verdict for `order`. `dead` is false while every prerequisite is live, merged or has a successor
 * that keeps the wait alive. `stoppedAtIso` is the latest `updatedAtIso` among the dead stopped prerequisites and
 * their stopped successors (absent when every dead one is missing): the TTL of a dead wait runs from it too, so a
 * successor can be registered first. An unreadable value is returned as text and fails closed in
 * `expiredApprovedWorkOrders`.
 */
export function deadWaitOf(
  order: WorkOrderRecord,
  workOrders: readonly WorkOrderRecord[],
): { readonly dead: boolean; readonly stoppedAtIso?: string } {
  let dead = false;
  let latest: string | undefined;
  for (const prerequisiteId of order.prerequisiteWorkOrderIds ?? []) {
    const prerequisite = workOrders.find((candidate) => candidate.id === prerequisiteId);
    if (prerequisite === undefined) {
      dead = true;
      continue;
    }
    if (prerequisite.state !== 'stopped') {
      continue;
    }
    const chain = deadChainOf(prerequisite, workOrders, order.id);
    if (chain === undefined) {
      continue;
    }
    dead = true;
    for (const stopped of chain) {
      // `String`: a stored record without a stop time is unreadable too, not absent.
      latest = laterStop(latest, String(stopped.updatedAtIso));
    }
  }
  return latest === undefined ? { dead } : { dead, stoppedAtIso: latest };
}

/** True when any prerequisite of `order` is a dead wait: missing, or stopped with no successor that keeps it alive. */
export function hasDeadPrerequisite(order: WorkOrderRecord, workOrders: readonly WorkOrderRecord[]): boolean {
  return deadWaitOf(order, workOrders).dead;
}

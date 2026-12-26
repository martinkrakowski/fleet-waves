/**
 * The decision for one waiting start, pure: may this work order be started now, must it keep
 * waiting, or can it be dropped. The caller supplies the work order id, every work order record of
 * the project, and the ids of the work orders that have a run. Anything unreadable or unknown is
 * `wait`, never `promote` or `drop`.
 *
 * Each list is read once through `snapshotPlainData`; `isProxy` is injected because the domain may
 * not import `node:util`. Cost: one snapshot of O(own keys), then O(orders) with orders capped at
 * `MAX_WAITING_START_ORDERS`, plus the chain walk of `deadWaitOf` over the same capped list.
 *
 * A record is readable only when its timestamps are zoned, calendar-valid ISO-8601 times and its
 * identifiers are non-blank text without a control character; anything else is `wait`, unreadable.
 */
import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { WorkOrder } from './entities/WorkOrder.js';
import type { WorkOrderRecord } from './execution-records.js';
import { WorkOrderState } from './value-objects/WorkOrderState.vo.js';
import { deadWaitOf } from './work-order-expiry.js';

/** The most work order records, and the most run ids, one decision reads. */
export const MAX_WAITING_START_ORDERS = 10_000;

const SNAPSHOT_LIMITS = Object.freeze({
  maxArrayLength: MAX_WAITING_START_ORDERS,
  maxNodes: 1_000_000,
});

export type WaitingStartWaitCode =
  | 'unreadable'
  | 'unknown-state'
  | 'not-registered'
  | 'not-approved'
  | 'prerequisite-live';

export type WaitingStartDropCode = 'order-terminal' | 'has-run' | 'superseded' | 'dead-prerequisite';

export type WaitingStartDecision =
  | { readonly kind: 'promote' }
  | { readonly kind: 'wait'; readonly code: WaitingStartWaitCode }
  | { readonly kind: 'drop'; readonly code: WaitingStartDropCode };

function wait(code: WaitingStartWaitCode): WaitingStartDecision {
  return { kind: 'wait', code };
}

function drop(code: WaitingStartDropCode): WaitingStartDecision {
  return { kind: 'drop', code };
}

/**
 * The ASCII control characters (C0 and DEL): an identifier may not carry one, because a control
 * character in an id is unreadable text, never a name this decision may compare.
 */
// eslint-disable-next-line no-control-regex -- the rule's job is refusing control characters, not matching text containing them
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** A plain identifier: a string with a non-blank trimmed text and no ASCII control character. */
function isText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function isTextList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isText);
}

function snapshotList(value: unknown, isProxy: IsProxy): readonly unknown[] | undefined {
  const snapshot = snapshotPlainData(value, isProxy, SNAPSHOT_LIMITS);
  return snapshot.ok && Array.isArray(snapshot.value) ? snapshot.value : undefined;
}

/** True for a record the `WorkOrder` aggregate accepts and that holds every field this decision reads. */
function isReadableRecord(record: WorkOrderRecord): boolean {
  try {
    WorkOrder.fromRecord(record);
  } catch {
    return false;
  }
  return (
    isText(record.laneId) &&
    isText(record.taskId) &&
    isTextList(record.ownedPaths) &&
    isTextList(record.prerequisiteWorkOrderIds) &&
    isZonedIsoDateTime(record.createdAtIso) &&
    isZonedIsoDateTime(record.updatedAtIso)
  );
}

type ReadOrders =
  | { readonly ok: true; readonly orders: readonly WorkOrderRecord[] }
  | { readonly ok: false; readonly code: 'unreadable' | 'unknown-state' };

function readOrders(value: unknown, isProxy: IsProxy): ReadOrders {
  const items = snapshotList(value, isProxy);
  if (items === undefined) {
    return { ok: false, code: 'unreadable' };
  }
  const orders: WorkOrderRecord[] = [];
  const ids = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, code: 'unreadable' };
    }
    const record = item as WorkOrderRecord;
    if (typeof record.state === 'string' && !WorkOrderState.create(record.state).success) {
      return { ok: false, code: 'unknown-state' };
    }
    if (!isReadableRecord(record) || ids.has(record.id)) {
      return { ok: false, code: 'unreadable' };
    }
    ids.add(record.id);
    orders.push(record);
  }
  return { ok: true, orders };
}

function hasNewerOrder(order: WorkOrderRecord, orders: readonly WorkOrderRecord[]): boolean {
  const created = Date.parse(order.createdAtIso);
  return orders.some((other) => {
    if (other.projectId !== order.projectId || other.laneId !== order.laneId) {
      return false;
    }
    const otherCreated = Date.parse(other.createdAtIso);
    return otherCreated > created || (otherCreated === created && other.id > order.id);
  });
}

function decideApproved(order: WorkOrderRecord, orders: readonly WorkOrderRecord[]): WaitingStartDecision {
  if (hasNewerOrder(order, orders)) {
    return drop('superseded');
  }
  if (deadWaitOf(order, orders).dead) {
    return drop('dead-prerequisite');
  }
  const mergedIds = new Set(orders.filter((other) => other.state === 'merged').map((other) => other.id));
  return order.prerequisiteWorkOrderIds.every((id) => mergedIds.has(id))
    ? { kind: 'promote' }
    : wait('prerequisite-live');
}

export function decideWaitingStart(
  workOrderId: unknown,
  workOrders: unknown,
  workOrderIdsWithRuns: unknown,
  isProxy: IsProxy,
): WaitingStartDecision {
  const runIds = snapshotList(workOrderIdsWithRuns, isProxy);
  if (!isText(workOrderId) || !isTextList(runIds)) {
    return wait('unreadable');
  }
  const read = readOrders(workOrders, isProxy);
  if (!read.ok) {
    return wait(read.code);
  }
  const order = read.orders.find((candidate) => candidate.id === workOrderId);
  if (order === undefined) {
    return wait('not-registered');
  }
  if (order.state === 'merged' || order.state === 'stopped') {
    return drop('order-terminal');
  }
  if (runIds.includes(workOrderId)) {
    return drop('has-run');
  }
  return order.state === 'approved' ? decideApproved(order, read.orders) : wait('not-approved');
}

/**
 * ListWorkOrdersUseCase: list the recorded work orders newest update first
 * then by id, at most a bounded limit, optionally narrowed to one project and
 * one state. Read-only: it never writes and never contacts a runner. Each view
 * carries exactly nine fields, built field by field, so no repository, owned
 * path or other stored text crosses the port; an unreadable, malformed or
 * oversized store answer is reported unknown, never an empty list.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  ListWorkOrdersPort,
  ListWorkOrdersRejectionReason,
  ListWorkOrdersRequest,
  ListWorkOrdersResult,
  WorkOrderView,
} from '../ports/in/ListWorkOrdersPort.in-port.js';
import {
  LIST_WORK_ORDERS_DEFAULT_LIMIT,
  LIST_WORK_ORDERS_MAX_LIMIT,
  LIST_WORK_ORDERS_MAX_RECORDS,
} from '../ports/in/ListWorkOrdersPort.in-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { resolveWorkOrderRisk } from '../../domain/execution-records.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { PLAN_PROJECT_ID_PATTERN } from '../../domain/lane-plan-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { WORK_ORDER_STATES } from '../../domain/value-objects/WorkOrderState.vo.js';
import type { WorkOrderStateValue } from '../../domain/value-objects/WorkOrderState.vo.js';

/** The only request keys a caller may carry; every other own key is refused. */
const REQUEST_KEYS: readonly string[] = ['projectId', 'state', 'limit'];

/** Ids are read as non-empty strings of at most this many characters. */
const MAX_ID_LENGTH = 256;

/** The declared states as plain strings, for untyped membership checks. */
const WORK_ORDER_STATE_VALUES: readonly string[] = WORK_ORDER_STATES;

/** The validated request both entry points converge on. */
interface ValidatedRequest {
  readonly projectId?: string;
  readonly state?: WorkOrderStateValue;
  readonly limit: number;
}

/** The limit: undefined defaults to 100; a number or digit string in 1..500, else invalid. */
function normaliseLimit(value: unknown): number | ListWorkOrdersRejectionReason {
  if (value === undefined) {
    return LIST_WORK_ORDERS_DEFAULT_LIMIT;
  }
  let limit: number;
  if (typeof value === 'number') {
    limit = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    limit = Number(value);
  } else {
    return 'invalid-limit';
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_WORK_ORDERS_MAX_LIMIT) {
    return 'invalid-limit';
  }
  return limit;
}

/** The request as a trusted plain record carrying only known keys, else null. */
function snapshotRequest(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  const snapshot = snapshotPlainData(value, isProxy);
  if (!snapshot.ok) {
    return null;
  }
  const copy = snapshot.value;
  if (typeof copy !== 'object' || copy === null || Array.isArray(copy)) {
    return null;
  }
  // The snapshot output is trusted (plain, frozen, string keys only), so an
  // own-key scan over it costs O(K) for K own keys, once per request.
  if (!Object.keys(copy).every((key) => REQUEST_KEYS.includes(key))) {
    return null;
  }
  return copy as Record<string, unknown>;
}

function isProjectFilter(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && PLAN_PROJECT_ID_PATTERN.test(value));
}

function isStateFilter(value: unknown): value is WorkOrderStateValue | undefined {
  return value === undefined || (typeof value === 'string' && WORK_ORDER_STATE_VALUES.includes(value));
}

/**
 * Validate a raw request through `snapshotPlainData` first, so no getter or
 * Proxy trap ever runs; an unknown own key is refused before any value is read.
 * Cost: one snapshot pass (O(K) for a caller object with K own keys, bounded by
 * the snapshot's key limit), then O(1) per validated field.
 */
function validateRequest(value: unknown, isProxy: IsProxy): ValidatedRequest | ListWorkOrdersRejectionReason {
  const record = snapshotRequest(value, isProxy);
  if (record === null) {
    return 'invalid-request';
  }
  const { projectId, state } = record;
  if (!isProjectFilter(projectId)) {
    return 'invalid-project';
  }
  if (!isStateFilter(state)) {
    return 'invalid-state';
  }
  const limit = normaliseLimit(record.limit);
  if (typeof limit !== 'number') {
    return limit;
  }
  return { projectId, state, limit };
}

/** Code unit order, the same on every host whatever its locale. */
function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/** A non-empty string of at most 256 characters. */
function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

/**
 * One record copied through its own data descriptors into a fresh object.
 * Returns null when the record is not a plain data object or a field is
 * malformed: a bad id, an unknown state, a bad revision or a non-canonical
 * time. No getter ever runs: the copy is made before any field is read.
 */
function viewOf(rawRecord: unknown, isProxy: IsProxy): WorkOrderView | null {
  // The detector is asked first, before any other operation on the record.
  try {
    if (isProxy(rawRecord) !== false) {
      return null;
    }
  } catch {
    return null;
  }
  // Copy every own field through data descriptors: an accessor makes the
  // record malformed and is never run. A revoked Proxy may still throw here.
  let copy: Record<string, unknown> | null;
  try {
    copy = snapshotPlainDataRecord(rawRecord);
  } catch {
    return null;
  }
  if (copy === null) {
    return null;
  }
  if (
    !isBoundedId(copy.id) ||
    !isBoundedId(copy.projectId) ||
    !isBoundedId(copy.taskId) ||
    !isBoundedId(copy.laneId)
  ) {
    return null;
  }
  if (typeof copy.state !== 'string' || !WORK_ORDER_STATE_VALUES.includes(copy.state)) {
    return null;
  }
  const state = copy.state as WorkOrderStateValue;
  if (typeof copy.revision !== 'number' || !Number.isSafeInteger(copy.revision) || copy.revision < 0) {
    return null;
  }
  if (!isCanonicalIso(copy.createdAtIso) || !isCanonicalIso(copy.updatedAtIso)) {
    return null;
  }
  // The risk is resolved on the copy only: it reads `risk` directly, and the
  // copy has no accessor and no inherited key.
  const risk = resolveWorkOrderRisk(copy);
  // Built field by field, never a spread: `repository`, `ownedPaths`,
  // `baseCommit` and every other stored field stay behind.
  return {
    id: copy.id,
    projectId: copy.projectId,
    taskId: copy.taskId,
    laneId: copy.laneId,
    state,
    revision: copy.revision,
    risk,
    createdAtIso: copy.createdAtIso,
    updatedAtIso: copy.updatedAtIso,
  };
}

export class ListWorkOrdersUseCase implements ListWorkOrdersPort {
  constructor(
    private readonly deps?: { readonly workOrderRepo: WorkOrderRepositoryPort; readonly isProxy: IsProxy },
  ) {}

  async execute(input?: unknown): Promise<ListWorkOrdersResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListWorkOrdersUseCase');
    }
    const validated = validateRequest(input, this.deps.isProxy);
    if (typeof validated !== 'object') {
      return { outcome: 'rejected', reason: validated };
    }
    return this.list(validated);
  }

  async listWorkOrders(request: ListWorkOrdersRequest): Promise<ListWorkOrdersResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListWorkOrdersUseCase');
    }
    const validated = validateRequest(request, this.deps.isProxy);
    if (typeof validated !== 'object') {
      return { outcome: 'rejected', reason: validated };
    }
    return this.list(validated);
  }

  private async list({ projectId, state, limit }: ValidatedRequest): Promise<ListWorkOrdersResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListWorkOrdersUseCase');
    }
    // A throwing repository, a Proxy answer or a throwing detector is unknown.
    let answer: unknown;
    try {
      answer = await this.deps.workOrderRepo.listWorkOrdersByProject(projectId);
      if (this.deps.isProxy(answer) !== false) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    // Read the answer as a dense array capped at 10000: an array-like, a
    // sparse array or an over-cap answer is refused, never cut or empty-listed.
    const dense = readBoundedDenseArray(answer, LIST_WORK_ORDERS_MAX_RECORDS);
    if (dense === null) {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    const views: WorkOrderView[] = [];
    for (const rawRecord of dense.array) {
      const view = viewOf(rawRecord, this.deps.isProxy);
      if (view === null) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
      // The repository answer is filtered again, by the same fields it was
      // narrowed on: the port never trusts the narrowing to be complete.
      if (projectId !== undefined && view.projectId !== projectId) {
        continue;
      }
      if (state !== undefined && view.state !== state) {
        continue;
      }
      views.push(view);
    }
    // Newest update first, then id ascending. O(n log n) for n records, n at
    // most the record cap.
    views.sort(
      (left, right) =>
        compareText(right.updatedAtIso, left.updatedAtIso) || compareText(left.id, right.id),
    );
    const total = views.length;
    return {
      outcome: 'listed',
      workOrders: views.slice(0, limit),
      total,
      truncated: total > limit,
    };
  }
}

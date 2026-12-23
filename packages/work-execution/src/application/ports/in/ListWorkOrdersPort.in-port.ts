// @generated inbound contract scaffold — refined for the work order list use case.
/**
 * ListWorkOrdersPort: a read-only, bounded list of recorded work orders,
 * newest update first then by id, optionally narrowed to one project and one
 * state. Each view carries exactly the four ids, the state, the revision, the
 * resolved risk and the two times — no repository, owned path or other stored
 * text crosses the port. A malformed query is rejected by name; a store answer
 * that is unreadable, malformed or over the record cap is reported unknown,
 * never an empty list.
 */

import type { WorkOrderRisk } from '../../../domain/execution-records.js';
import type { WorkOrderStateValue } from '../../../domain/value-objects/WorkOrderState.vo.js';

/** The largest accepted limit; `limit` omitted means the default, never more. */
export const LIST_WORK_ORDERS_MAX_LIMIT = 500;

/** The limit applied when the request does not carry one. */
export const LIST_WORK_ORDERS_DEFAULT_LIMIT = 100;

/** A store answer with more records than this is reported unknown, never cut. */
export const LIST_WORK_ORDERS_MAX_RECORDS = 10000;

/** Exactly nine fields, built field by field, never a spread of the record. */
export interface WorkOrderView {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly laneId: string;
  readonly state: WorkOrderStateValue;
  readonly revision: number;
  readonly risk: WorkOrderRisk;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ListWorkOrdersRequest {
  /** Must match the plan project id pattern when present. */
  readonly projectId?: string;
  /** One of WORK_ORDER_STATES when present. */
  readonly state?: WorkOrderStateValue;
  /** Integer or digit string, 1..500; default 100. */
  readonly limit?: number | string;
}

export type ListWorkOrdersRejectionReason =
  | 'invalid-request'
  | 'invalid-project'
  | 'invalid-state'
  | 'invalid-limit';

export type ListWorkOrdersResult =
  | {
      readonly outcome: 'listed';
      /** `updatedAtIso` newest first, then `id` ascending. */
      readonly workOrders: readonly WorkOrderView[];
      /** Matches before the limit was applied. */
      readonly total: number;
      readonly truncated: boolean;
    }
  | { readonly outcome: 'rejected'; readonly reason: ListWorkOrdersRejectionReason }
  | { readonly outcome: 'unknown'; readonly reason: 'store-unreadable' };

export interface ListWorkOrdersPort {
  listWorkOrders(request: ListWorkOrdersRequest): Promise<ListWorkOrdersResult>;
}

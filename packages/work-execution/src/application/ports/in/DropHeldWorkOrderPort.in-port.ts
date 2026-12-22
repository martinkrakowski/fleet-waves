import type { OverlapBlockerKind } from '../../../domain/held-work-order.js';

export interface DropHeldWorkOrderRequest {
  readonly workOrderId: string;
}

export type DropHeldWorkOrderRefusal =
  | 'invalid-request'
  | 'unreadable'
  /** The record is a registration still being written, not a settled hold. */
  | 'not-held'
  /** The work order exists already; the next release pass clears its held record. */
  | 'already-registered'
  /** The store did not remove the record: it was replaced in between, or the store is busy. */
  | 'not-dropped';

export type DropHeldWorkOrderResult =
  | {
      readonly outcome: 'dropped';
      readonly workOrderId: string;
      readonly heldAtIso: string;
      readonly blockerKind: OverlapBlockerKind;
      readonly blockerId: string;
      readonly requestDigest: string;
    }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'refused'; readonly reason: DropHeldWorkOrderRefusal };

export interface DropHeldWorkOrderPort {
  dropHeldWorkOrder(request: DropHeldWorkOrderRequest): Promise<DropHeldWorkOrderResult>;
}

// @generated outbound contract scaffold — refined for lane LCY2A24A.
/**
 * LifecycleOperationRepositoryPort persists the lifecycle operation records of
 * one state directory (drain, force stop, start, recover) as a bounded record
 * list. Reads distinguish a known absence (`missing`) from a store that cannot
 * be read (`unknown`); writes return a typed refusal and never echo a caller
 * value. No path, file content or transport detail crosses the port.
 */

import type { LifecycleOperationRecord } from '../../../domain/lifecycle-operation.js';

/** The typed outcome of a write. `operation` is a copy; no input value is echoed. */
export type LifecycleOperationWriteResult =
  | { readonly outcome: 'created' | 'saved'; readonly operation: LifecycleOperationRecord }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'store-unreadable'
        | 'store-budget-exceeded'
        | 'store-unavailable';
    };

export interface LifecycleOperationRepositoryPort {
  /** A fresh array of copies, or `unknown` when the store cannot be read. */
  list(): Promise<
    | { readonly status: 'ok'; readonly operations: readonly LifecycleOperationRecord[] }
    | { readonly status: 'unknown' }
  >;

  /** A copy of one record, a known absence, or `unknown` for an unreadable store. */
  get(operationId: string): Promise<
    | { readonly status: 'found'; readonly operation: LifecycleOperationRecord }
    | { readonly status: 'missing' }
    | { readonly status: 'unknown' }
  >;

  create(operation: LifecycleOperationRecord): Promise<LifecycleOperationWriteResult>;
  save(operation: LifecycleOperationRecord): Promise<LifecycleOperationWriteResult>;
}

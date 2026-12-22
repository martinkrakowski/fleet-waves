/**
 * Owner work-order pin storage. The store keeps pins in memory when no state
 * directory is configured and in a bounded, versioned local file otherwise.
 * A store that cannot be read is reported as unreadable and is never treated
 * as an empty list.
 */

import type { WorkOrderPinRecord } from '../../../domain/work-order-pins.js';

export type WorkOrderPinStoreReadRefusalCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'store-unreadable'
  | 'store-too-large'
  | 'lock-timeout';

export type WorkOrderPinStoreWriteRefusalCode =
  | WorkOrderPinStoreReadRefusalCode
  | 'too-many-pins'
  | 'read-only'
  | 'not-found';

export type WorkOrderPinSaveResult =
  | { readonly outcome: 'saved' }
  | { readonly outcome: 'refused'; readonly code: WorkOrderPinStoreWriteRefusalCode };

export type WorkOrderPinRemoveResult =
  | { readonly outcome: 'removed'; readonly pin: WorkOrderPinRecord }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'refused'; readonly code: WorkOrderPinStoreWriteRefusalCode };

export type WorkOrderPinFindResult =
  | { readonly outcome: 'found'; readonly pin: WorkOrderPinRecord }
  | { readonly outcome: 'not-found' }
  | {
      readonly outcome: 'unreadable';
      readonly code: WorkOrderPinStoreReadRefusalCode;
    };

export type WorkOrderPinListResult =
  | { readonly outcome: 'listed'; readonly pins: readonly WorkOrderPinRecord[] }
  | {
      readonly outcome: 'unreadable';
      readonly code: WorkOrderPinStoreReadRefusalCode;
    };

export type WorkOrderPinCompareAndSaveResult =
  | { readonly outcome: 'saved' }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'refused'; readonly code: WorkOrderPinStoreWriteRefusalCode };

export type WorkOrderPinCompareAndRemoveResult =
  | { readonly outcome: 'removed'; readonly pin: WorkOrderPinRecord }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'refused'; readonly code: WorkOrderPinStoreWriteRefusalCode };

export interface WorkOrderPinRepositoryPort {
  /**
   * Saves a pin, inserting it or replacing the record at its key. Conditional
   * writes that compare a previously read value use `compareAndSave`.
   */
  save(pin: WorkOrderPinRecord): Promise<WorkOrderPinSaveResult>;
  remove(projectId: string, pinId: string): Promise<WorkOrderPinRemoveResult>;
  findById(projectId: string, pinId: string): Promise<WorkOrderPinFindResult>;
  list(projectId?: string): Promise<WorkOrderPinListResult>;

  /**
   * Saves `next` only when the stored value at its key is exactly `expected`.
   * A null expectation means that no value may be stored at that key. A
   * conflict writes nothing.
   */
  compareAndSave(
    expected: WorkOrderPinRecord | null,
    next: WorkOrderPinRecord,
  ): Promise<WorkOrderPinCompareAndSaveResult>;

  /**
   * Removes a pin only when the stored value is exactly `expected`. A
   * conflict writes nothing.
   */
  compareAndRemove(
    expected: WorkOrderPinRecord,
  ): Promise<WorkOrderPinCompareAndRemoveResult>;
}

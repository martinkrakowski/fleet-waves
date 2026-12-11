// @generated outbound contract scaffold — refined for migration step 1.
/**
 * WorkOrderRepositoryPort: persist work-order revisions with optimistic
 * concurrency and retrieve orders by project and dependency identity. Known
 * absence is returned as null, never conflated with unreadable state.
 */

import type { WorkOrderRecord } from '../../../domain/execution-records.js';

/** A save refused because the stored record already has this revision or a later one. */
export class StaleWorkOrderRevisionError extends Error {
  readonly workOrderId: string;
  readonly existingRevision: number;
  readonly actualRevision: number;

  constructor(workOrderId: string, existingRevision: number, actualRevision: number) {
    super(
      `Stale work order revision for ${workOrderId}: expected > ${existingRevision}, got ${actualRevision}`,
    );
    this.name = 'StaleWorkOrderRevisionError';
    this.workOrderId = workOrderId;
    this.existingRevision = existingRevision;
    this.actualRevision = actualRevision;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface WorkOrderRepositoryPort {
  /** Persist one work-order revision; a stale revision throws StaleWorkOrderRevisionError. */
  saveWorkOrder(record: WorkOrderRecord): Promise<void>;

  /** Known absence is null; unreadable state is an error. */
  findWorkOrderById(workOrderId: string): Promise<WorkOrderRecord | null>;

  /** List work orders, optionally narrowed to one project. */
  listWorkOrdersByProject(projectId?: string): Promise<readonly WorkOrderRecord[]>;
}

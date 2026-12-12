/**
 * CheckDrainPort: read-only answer to "is it safe to stop the conductor
 * driver or move the control plane". It reports each blocker by id, state,
 * relative path or store name; it never writes, and an unreadable store or an
 * unanswered probe is a blocker, never a drain.
 */

import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { WorkOrderStateValue } from '../../../domain/value-objects/WorkOrderState.vo.js';

export type DrainBlocker =
  | { readonly kind: 'run-in-state'; readonly runId: string; readonly state: LaneRunStateValue; readonly workOrderId: string }
  | { readonly kind: 'state-lock'; readonly path: string; readonly ageSeconds: number; readonly symlink: boolean }
  | {
      readonly kind: 'merged-work-order-open';
      readonly workOrderId: string;
      readonly state: WorkOrderStateValue;
      readonly runId: string;
    }
  | { readonly kind: 'driver-pass-in-progress'; readonly probe: 'conductor-lock' }
  | { readonly kind: 'unreadable'; readonly store: string }
  | { readonly kind: 'probe-unknown'; readonly probe: string };

/** Informational only: a non-terminal work order with no run cannot be checked against a merge. */
export interface DrainUnverified {
  readonly kind: 'work-order-without-run';
  readonly workOrderId: string;
  readonly state: WorkOrderStateValue;
}

export interface CheckDrainRequest {
  readonly nowIso: string;
}

export interface CheckDrainResult {
  readonly outcome: 'drained' | 'not-drained';
  readonly checkedAtIso: string;
  readonly blockers: readonly DrainBlocker[];
  readonly unverified: readonly DrainUnverified[];
  /** Informational: the driver's lifetime lock (`conductor.lock.driver`) is held. Never a blocker. */
  readonly driverRunning: 'yes' | 'no' | 'unknown';
}

export interface CheckDrainPort {
  checkDrain(request: CheckDrainRequest): Promise<CheckDrainResult>;
}

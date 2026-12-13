// @generated inbound contract scaffold — refined for KF-36b-1a.
/**
 * CloseWorkOrderPort: an operator closes a stale work order (one whose release
 * failed or never ran) as `merged` or `stopped`, refusing while anything still
 * holds it: a non-terminal run, an unfinished attempt, or a held slot. Ids and
 * reason codes only: no paths, no hosts.
 */

export const CLOSE_WORK_ORDER_STATES = ['merged', 'stopped'] as const;

export type CloseWorkOrderState = (typeof CLOSE_WORK_ORDER_STATES)[number];

import type { WorkOrderMergeEvidence } from '../../../domain/execution-records.js';

export interface CloseWorkOrderRequest {
  readonly workOrderId: string;
  readonly state: CloseWorkOrderState;
  readonly nowIso?: string;
  /**
   * With `mergeCommitSha`, closes `merged` a work order no run carried to merge,
   * against a pull request the forge confirms. Both or neither; `merged` only.
   */
  readonly pullRequestNumber?: number;
  readonly mergeCommitSha?: string;
  /**
   * With both fields, an operator's explicit binding of a pull request merged outside the conductor:
   * needs no live run, takes no driver lease, replaces the run linkage with the lane-token and
   * owned-path checks, and records the evidence source `operator-external-binding`.
   */
  readonly bindExternal?: true;
}

export type CloseWorkOrderRefusal =
  | 'invalid-request'
  | 'already-terminal'
  | 'run-not-terminal'
  | 'attempt-not-ended'
  | 'slot-held'
  | 'no-merged-run'
  | 'stale-revision'
  /** The pull request cannot be tied to this work order (repository, base, time, linkage, ownership). */
  | 'pr-not-bound'
  | 'pr-not-merged'
  | 'pr-sha-mismatch'
  /** The forge could not be read, or answered without what the check needs. */
  | 'pr-unverifiable'
  | 'driver-lease-live'
  /** The intent entry of an external binding could not be recorded; nothing was saved. */
  | 'audit-unavailable'
  /** The pull-request path needs the driver-lease guard (and a stop recorder for parked runs), which this build did not wire: run `fleet-v2 conductor close-work-order` instead. */
  | 'needs-lease-wiring';

export type CloseWorkOrderResult =
  | {
      readonly outcome: 'closed';
      readonly workOrderId: string;
      readonly state: CloseWorkOrderState;
      readonly revision: number;
      readonly mergeEvidence?: WorkOrderMergeEvidence;
      /** An external binding closed, but its result audit entry was not recorded. */
      readonly auditGap?: true;
      /** Parked runs whose graceful stop was recorded. */
      readonly stoppedParkedRunIds?: readonly string[];
    }
  /** Closed `merged`, but a parked run's stop was not recorded: the operator stops those runs by hand. Not a success. */
  | {
      readonly outcome: 'closed-stop-unrecorded';
      readonly workOrderId: string;
      readonly state: 'merged';
      readonly revision: number;
      readonly mergeEvidence: WorkOrderMergeEvidence;
      readonly unrecordedRunIds: readonly string[];
    }
  /** Closed `merged` by external binding, but a run for the work order appeared meanwhile: the operator stops it. Not a success. */
  | {
      readonly outcome: 'closed-late-run';
      readonly workOrderId: string;
      readonly state: 'merged';
      readonly revision: number;
      readonly mergeEvidence: WorkOrderMergeEvidence;
      readonly lateRunIds: readonly string[];
      /** Attempts that were unfinished or held a slot when the post-save re-read ran. */
      readonly lateAttemptIds?: readonly string[];
      readonly auditGap?: true;
    }
  | { readonly outcome: 'not-found'; readonly workOrderId: string }
  | {
      readonly outcome: 'refused';
      readonly workOrderId: string;
      readonly reason: CloseWorkOrderRefusal;
      readonly runIds?: readonly string[];
      readonly attemptIds?: readonly string[];
    };

export interface CloseWorkOrderPort {
  /** Close one work order, refusing while anything still holds it. */
  closeWorkOrder(request: CloseWorkOrderRequest): Promise<CloseWorkOrderResult>;
}

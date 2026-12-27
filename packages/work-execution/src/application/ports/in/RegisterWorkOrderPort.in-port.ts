// @generated inbound contract scaffold — refined for migration step 1.
/**
 * RegisterWorkOrderPort: record an approved bounded work unit, base commit,
 * owned paths, policy revision, risk label and prerequisite work; reject
 * invalid or conflicting ownership. Recording is registration, not dispatch.
 * A brief owns at most a fixed number of files: more owned paths than the cap
 * are refused `owned-paths-exceed-cap` unless the request carries an explicit
 * split waiver.
 */

import type { WorkOrderRecord, WorkOrderRisk } from '../../../domain/execution-records.js';

export interface RegisterWorkOrderRequest {
  readonly workOrderId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly laneId: string;
  readonly repository: string;
  readonly baseCommit: string;
  readonly ownedPaths: readonly string[];
  readonly policyRevision: string;
  readonly prerequisiteWorkOrderIds?: readonly string[];
  /**
   * Optional brief `DEPENDS` text (`DEPENDS: DEP1, DEP2` or `none`). Each unit
   * resolves to a same-project work order and is recorded as a prerequisite.
   */
  readonly depends?: string;
  /** `standard` or `high`; absent registers `high` (plan A5). Frozen once registered. */
  readonly risk?: WorkOrderRisk;
  /**
   * Optional terminal work order this one supersedes. When present it is
   * refused unless it is a non-empty string, not the new work order itself,
   * an existing work order in the same project, terminal (stopped or merged),
   * and not already superseded by another work order.
   */
  readonly supersedesWorkOrderId?: string;
  /**
   * Optional base branch (`main`, or a `chain/<lowercase-dashes>` name; CB1).
   * Absent stores `main`; anything else must parse or registration is
   * rejected with reason `invalid-base-branch`.
   */
  readonly baseBranch?: string;
  /**
   * Optional pull-request title given at registration (`--pull-request-title`).
   * Absent stores no title; a present value must be a trimmed, non-secret
   * string of 1..256 code units or registration is refused
   * `invalid-pull-request-title`.
   */
  readonly pullRequestTitle?: string;
  /**
   * Optional split waiver given at registration (`--split-waiver`): the
   * explicit reason why a brief owning more than the owned-file cap was not
   * split. Absent means no waiver; a present value must be a non-empty,
   * control-character-free, non-secret string of at most 512 code units, or
   * registration is refused `invalid-request` with field `splitWaiver`. A
   * registration above the cap without a valid waiver is refused
   * `owned-paths-exceed-cap`.
   */
  readonly splitWaiver?: string;
  /** Optional plan link (`--plan`/`--lane`, CLI in WB7a). The stored planRef's
   *  projectId is always the work order's own projectId; `planProjectId`, when
   *  the caller supplies it, must equal it or registration is rejected
   *  `plan-project-mismatch`. */
  readonly planId?: string;
  readonly planLaneId?: string;
  readonly planProjectId?: string;
  readonly nowIso?: string;
  /**
   * Optional reference to the brief request this registration came from: an id
   * or digest token only (never a path). Kept with a held registration.
   */
  readonly briefRequestRef?: string;
  /**
   * Optional id of the hold intent, for replaying one registration; absent
   * derives it from the request digest. Replaying it with a changed request is
   * refused `intent-digest-mismatch`.
   */
  readonly intentId?: string;
  /**
   * Opt-in only, never inferred: when `supersedesWorkOrderId` names a
   * non-terminal predecessor, record a graceful stop for its runs, set it to
   * `stopped` and register this order. Not kept with a held registration: a
   * replay of one does not retire anything, so repeat the command instead.
   */
  readonly retirePredecessor?: boolean;
}

/**
 * The request field that first made a registration invalid. The closed set
 * contains only request-owned names; `request` covers a non-record request or
 * an unknown key without echoing the caller's key.
 */
export type RegisterWorkOrderInvalidField =
  | 'request'
  | 'workOrderId'
  | 'projectId'
  | 'taskId'
  | 'laneId'
  | 'repository'
  | 'baseCommit'
  | 'policyRevision'
  | 'ownedPaths'
  | 'prerequisiteWorkOrderIds'
  | 'depends'
  | 'risk'
  | 'nowIso'
  | 'supersedesWorkOrderId'
  | 'planId'
  | 'planLaneId'
  | 'planProjectId'
  | 'briefRequestRef'
  | 'intentId'
  | 'retirePredecessor'
  | 'splitWaiver';

/**
 * A registration that overlaps an active work order or an open pull request is
 * refused with the blocker's id (a work order id or a pull request number) and
 * the code of the first overlapping owned path (`path-<12 hex>`), never a path.
 * `held` says whether the refused registration was kept (`work-order held`).
 * A held record whose recorded blocker is proven released is superseded when
 * the changed request reaches a recorded outcome (`registered`, or held again
 * behind a new blocker) and is reported as `supersededHeld`.
 */
export type RegisterWorkOrderResult =
  | {
      readonly outcome: 'registered';
      readonly workOrder: WorkOrderRecord;
      /** Present when the unit is over its tier's size budget and no split waiver was given; it is registered all the same. */
      readonly sizeWarnings?: readonly string[];
      readonly supersededHeld?: SupersededHeldWorkOrder;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'active-work-order-overlap';
      readonly blockerKind: 'active-work-order';
      readonly blockerId: string;
      readonly pathCode: string;
      readonly held: boolean;
      readonly requestDigest: string;
      readonly supersededHeld?: SupersededHeldWorkOrder;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'open-pr-overlap';
      readonly pullRequestNumber: number;
      readonly blockerKind: 'open-pr';
      readonly blockerId: string;
      readonly pathCode: string;
      readonly held: boolean;
      readonly requestDigest: string;
      readonly supersededHeld?: SupersededHeldWorkOrder;
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'overlap-unknown'
        | 'invalid-request'
        | 'invalid-depends'
        | 'dependency-unresolvable'
        | 'ambiguous-dependency'
        | 'invalid-pull-request-title'
        | 'owned-paths-exceed-cap'
        | 'intent-digest-mismatch'
        | 'store-unavailable'
        | 'malformed-profile'
        | 'unsupported-profile-base';
      /** Present for an invalid request: the first request field that failed. */
      readonly field?: RegisterWorkOrderInvalidField;
    }
  | {
      /**
       * The work order's latest run is parked with no C8 park label (or the label could not be read).
       * Nothing is written. Resuming that run is a separate entry point and is not gated here.
       */
      readonly outcome: 'refused';
      readonly reason: 'unlabelled-park-redispatch';
      readonly workOrderId: string;
      readonly runId: string;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'held-request-mismatch';
      readonly suggestion: HeldWorkOrderIdSuggestion;
    }
  | { readonly outcome: 'rejected'; readonly reason: string };

/** Why no next-free work-order id suffix could be proposed. */
export type HeldWorkOrderIdSuggestionReason =
  | 'invalid-work-order-id'
  | 'held-store-unreadable'
  | 'work-order-store-unreadable'
  | 'budget-exhausted';

/**
 * A structured hint on a `held-request-mismatch` refusal: the next free
 * `<unitPrefix>-<suffix>` work-order id, or a typed reason none could be
 * determined. Never a guess: an unreadable store yields `unavailable`.
 */
export type HeldWorkOrderIdSuggestion =
  | {
      readonly outcome: 'suggested';
      readonly unitPrefix: string;
      readonly suffix: string;
      readonly workOrderId: string;
    }
  | { readonly outcome: 'unavailable'; readonly reason: HeldWorkOrderIdSuggestionReason };

export interface SupersededHeldWorkOrder {
  readonly requestDigest: string;
  readonly blockerKind: 'active-work-order' | 'open-pr';
  readonly blockerId: string;
  readonly heldAtIso: string;
}

export interface RegisterWorkOrderPort {
  /** Register one approved work unit. No dispatch is authorized by this call. */
  registerWorkOrder(request: RegisterWorkOrderRequest): Promise<RegisterWorkOrderResult>;
}

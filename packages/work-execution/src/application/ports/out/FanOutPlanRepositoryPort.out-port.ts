/**
 * FanOutPlanRepositoryPort: store and look up version-1 `FanOutPlanRecord`s for
 * the auto-split start and merge steps (plan §3.4, FANOUT-13). The port performs
 * no git, forge or runner action and is create-only: a stored plan is named by
 * its id and is never rewritten. An unreadable or unknown-version plan is
 * reported, never treated as absent.
 */

import type { FanOutPlanRecord } from '../../../domain/fan-out-plan.js';

/** The most fan-out plan records one store holds; a save past it refuses. */
export const FAN_OUT_PLAN_MAX_COUNT = 1000;
/** A stored plan is at most this many serialized bytes; an oversized save refuses. */
export const FAN_OUT_PLAN_MAX_BYTES = 4096;

/**
 * The result of one `savePlan`. `saved` writes the plan, `already-saved` means
 * an identical plan is already stored under the same id, and `refused` carries
 * a fixed reason code.
 */
export type FanOutPlanSaveDecision =
  | { readonly outcome: 'saved' }
  | { readonly outcome: 'already-saved' }
  | { readonly outcome: 'refused'; readonly reason: string };

/**
 * The result of one lookup. `ok` carries the record, `not-found` means the
 * store holds no matching plan, `unreadable` means a plan that could match
 * cannot be read, and `refused` means the requested id was invalid.
 */
export type FanOutPlanRead =
  | { readonly status: 'ok'; readonly record: FanOutPlanRecord }
  | { readonly status: 'not-found' }
  | { readonly status: 'unreadable'; readonly reason: string }
  | { readonly status: 'refused'; readonly reason: 'invalid-request' };

export interface FanOutPlanRepositoryPort {
  /**
   * Store `plan`. A repeat save of the identical plan is `already-saved`; a
   * different plan under the same id is refused; a malformed, hostile or
   * oversized plan is `refused` with `invalid-plan` and nothing is written.
   */
  savePlan(plan: unknown): Promise<FanOutPlanSaveDecision>;

  /** Look a plan up by its id. */
  findPlanById(planId: unknown): Promise<FanOutPlanRead>;

  /**
   * Look a plan up by one of its parts' work-order id. A work-order id that
   * appears in more than one plan is `unreadable` with `ambiguous-work-order`.
   */
  findPlanByWorkOrderId(workOrderId: unknown): Promise<FanOutPlanRead>;
}
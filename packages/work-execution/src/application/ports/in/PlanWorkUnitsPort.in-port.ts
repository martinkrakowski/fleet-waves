// @generated inbound contract scaffold — refined for lane WUO6p.
/**
 * PlanWorkUnitsPort plans the next work units for the suggest-only work-unit
 * optimizer. The optimizer is suggest-only: the plan is advice, never an
 * instruction, and the only thing written is the plan itself, through
 * `OptimizerPlanPort`. No brief, no run and no config is edited, and a
 * proposed amendment is data (unit id, field, old and new value, reason code)
 * that a human or the orchestrator applies separately, through the existing
 * brief tooling.
 *
 * The port never carries a credential, a token or client content: ids, paths,
 * counts, reason codes and instants only. Every failure is a typed refusal
 * with a fixed reason code, and no input string, path or stored value is
 * echoed into it.
 */

import type { HotFile } from '../../../domain/unlock-suggestions.js';
// The plan's shape is declared with the port that writes it.
import type { OptimizerPlan } from '../out/OptimizerPlanPort.out-port.js';

export interface PlanWorkUnitsRequest {
  /** A zoned ISO instant; recorded as the plan's `generatedAt`. */
  readonly nowIso: string;
  /** The unit ids to plan first, in order. */
  readonly criticalPath: readonly string[];
  /** The hot files the unlock proposals name: a shared barrel, manifest, script or route snapshot. */
  readonly hotFiles: readonly HotFile[];
}

/**
 * Why no plan was produced. `invalid-request` is a request that is not a plain object with a zoned `nowIso`, refused before anything is read or stored; `facts-unavailable` is a failed read of the
 * facts, `invalid-facts` facts the domain refuses, `plan-not-written` a plan
 * the plan store would not take.
 */
export type PlanWorkUnitsRefusal = 'invalid-request' | 'facts-unavailable' | 'invalid-facts' | 'plan-not-written';

export type PlanWorkUnitsResult =
  | { readonly ok: true; readonly plan: OptimizerPlan }
  | { readonly ok: false; readonly reason: PlanWorkUnitsRefusal };

export interface PlanWorkUnitsPort {
  /** Plans the next work units; the plan itself is written by `OptimizerPlanPort`. */
  planWorkUnits(request: PlanWorkUnitsRequest): Promise<PlanWorkUnitsResult>;
}

// @generated outbound contract scaffold — refined for lane WUO6p.
/**
 * OptimizerPlanPort writes the optimizer's plan to the optimizer's own plan
 * store (`<state>/optimizer/plan-<ts>.json` and `plan-latest.md`). It writes
 * the plan and nothing else: no brief, no run, no config and no store the
 * optimizer does not own. The port never carries a credential, a token or
 * client content.
 *
 * The optimizer is suggest-only, and this port is part of that: it records a
 * proposal, it never applies one.
 *
 * A failed write is a typed refusal with a fixed reason code: the store is
 * never left half written, and no path, store message or stored value is
 * echoed into the refusal.
 */

import type { CapacityNotice } from '../../../domain/capacity-change.js';
import type { ConflictEdge } from '../../../domain/conflict-graph.js';
import type { SeatSuggestion } from '../../../domain/seat-quality-suggestions.js';
import type { StaleFinding } from '../../../domain/stale-detection.js';
import type { BriefFactsFinding } from '../../../domain/unit-brief-lint.js';
import type { UnlockAmendment, UnlockBatch } from '../../../domain/unlock-suggestions.js';
import type { BlockedUnit, PlannedWave } from '../../../domain/wave-planner.js';

/**
 * The capacity the plan assumed: the free slots it planned against and the
 * number of hosts it counted. The hosts themselves stay in the capacity
 * notices, which name them.
 */
export interface OptimizerAssumedCapacity {
  readonly freeSlots: number;
  readonly hosts: number;
}

/**
 * The optimizer's plan: the waves of work units to run next and what the
 * optimizer suggests about them. Every part is data with a reason code, and
 * every part is typed from the domain result it comes from; nothing here is
 * an instruction. A proposed amendment is applied by a human or the
 * orchestrator, separately, through the existing brief tooling.
 */
export interface OptimizerPlan {
  /** The instant the plan was generated (the request's `nowIso`). */
  readonly generatedAt: string;
  /** The capacity the plan assumed. */
  readonly assumedCapacity: OptimizerAssumedCapacity;
  /** The waves of the plan: the units that may run together, wave by wave. */
  readonly waves: readonly PlannedWave[];
  /** The unit ids an active or parked unit holds; the plan leaves them alone. */
  readonly held: readonly string[];
  /** The units no wave could take, each with its reason code. */
  readonly blocked: readonly BlockedUnit[];
  /** The pairs of units that conflict, each with its reason code. */
  readonly conflicts: readonly ConflictEdge[];
  /** The proposed owned-path amendments; data only, applied through the brief tooling. */
  readonly unlockAmendments: readonly UnlockAmendment[];
  /** The proposed hot-file batches; data only, applied through the brief tooling. */
  readonly unlockBatches: readonly UnlockBatch[];
  /** The stale units, each with its reason code. */
  readonly stale: readonly StaleFinding[];
  /** The brief defects, each with its reason code. */
  readonly briefLint: readonly BriefFactsFinding[];
  /** The capacity changes since the assumed capacity, each with its reason code. */
  readonly capacityNotices: readonly CapacityNotice[];
  /** The seat actions worth considering, each with its reason code. */
  readonly seatSuggestions: readonly SeatSuggestion[];
}

export type OptimizerPlanWriteRefusal = 'plan-not-written' | 'plan-store-locked';

export type OptimizerPlanWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: OptimizerPlanWriteRefusal };

export interface OptimizerPlanPort {
  /** Writes one plan; the store names it by the given instant. */
  writePlan(plan: OptimizerPlan, nowIso: string): Promise<OptimizerPlanWriteResult>;
}

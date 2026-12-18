// @generated use-case scaffold — refined for lane WUO6.
/**
 * PlanWorkUnitsUseCase composes the optimizer's pure domain results into one
 * suggest-only plan. It reads the facts once, writes only the plan, and never
 * edits a brief, a run or configuration, dispatches work, reads a clock or
 * touches the environment. Every domain result is composed into the plan as it
 * is: a suggestion the domain made is advice, and dropping one would hide it.
 * Every runtime failure is a typed refusal with a fixed reason code; no path
 * or stored value is echoed into a refusal.
 */

import type { IsProxy } from '@fleet/shared';

import type {
  PlanWorkUnitsRequest,
  PlanWorkUnitsResult,
} from '../ports/in/PlanWorkUnitsPort.in-port.js';
import type {
  OptimizerPlan,
  OptimizerPlanPort,
} from '../ports/out/OptimizerPlanPort.out-port.js';
import type { WorkUnitFactsPort } from '../ports/out/WorkUnitFactsPort.out-port.js';
import { detectCapacityChange } from '../../domain/capacity-change.js';
import { buildConflictGraph } from '../../domain/conflict-graph.js';
import { suggestSeatActions } from '../../domain/seat-quality-suggestions.js';
import { detectStaleUnits } from '../../domain/stale-detection.js';
import { lintBriefFacts } from '../../domain/unit-brief-lint.js';
import { suggestUnlocks } from '../../domain/unlock-suggestions.js';
import { planWaves } from '../../domain/wave-planner.js';

export interface PlanWorkUnitsDependencies {
  readonly facts: Pick<WorkUnitFactsPort, 'readFacts'>;
  readonly plans: Pick<OptimizerPlanPort, 'writePlan'>;
  /** The trusted Proxy detector used by the pure domain functions. */
  readonly isProxy: IsProxy;
}

const INVALID_FACTS: PlanWorkUnitsResult = Object.freeze({ ok: false, reason: 'invalid-facts' });
const FACTS_UNAVAILABLE: PlanWorkUnitsResult = Object.freeze({ ok: false, reason: 'facts-unavailable' });
const PLAN_NOT_WRITTEN: PlanWorkUnitsResult = Object.freeze({ ok: false, reason: 'plan-not-written' });

export class PlanWorkUnitsUseCase {
  constructor(private readonly deps: PlanWorkUnitsDependencies) {}

  async execute(request: PlanWorkUnitsRequest): Promise<PlanWorkUnitsResult> {
    let facts;
    try {
      const result = await this.deps.facts.readFacts();
      if (!result.ok) {
        return FACTS_UNAVAILABLE;
      }
      facts = result.facts;
    } catch {
      return FACTS_UNAVAILABLE;
    }

    let plan: OptimizerPlan;
    try {
      const conflictGraph = buildConflictGraph(facts.units, this.deps.isProxy);
      if (!conflictGraph.ok) {
        return INVALID_FACTS;
      }

      const wavePlan = planWaves(
        {
          units: facts.units,
          freeSlots: facts.freeSlots,
          criticalPath: request.criticalPath,
          scores: facts.scores,
        },
        this.deps.isProxy,
      );
      if (!wavePlan.ok) {
        return INVALID_FACTS;
      }

      const unlocks = suggestUnlocks(
        {
          units: facts.units,
          hotFiles: request.hotFiles,
        },
        this.deps.isProxy,
      );
      if (!unlocks.ok) {
        return INVALID_FACTS;
      }

      const stale = detectStaleUnits(
        {
          units: facts.units,
          mergedEvidence: facts.mergedEvidence,
          splits: facts.splits,
        },
        this.deps.isProxy,
      );
      if (!stale.ok) {
        return INVALID_FACTS;
      }

      const briefLint = lintBriefFacts(
        {
          briefs: facts.briefs,
          knownUnitIds: facts.knownUnitIds,
          mergedUnitIds: facts.mergedUnitIds,
          generatedCompanions: facts.generatedCompanions,
          limits: facts.limits,
        },
        this.deps.isProxy,
      );
      if (!briefLint.ok) {
        return INVALID_FACTS;
      }

      const capacityChange = detectCapacityChange(
        {
          previous: facts.previousCapacity,
          current: facts.currentCapacity,
        },
        this.deps.isProxy,
      );
      if (!capacityChange.ok) {
        return INVALID_FACTS;
      }

      const seatActions = suggestSeatActions(
        {
          units: facts.units,
          history: facts.history,
          criticalPath: request.criticalPath,
        },
        this.deps.isProxy,
      );
      if (!seatActions.ok) {
        return INVALID_FACTS;
      }

      const generatedAt = request.nowIso;
      plan = {
        generatedAt,
        assumedCapacity: {
          freeSlots: facts.freeSlots,
          hosts: facts.currentCapacity.hosts.length,
        },
        waves: wavePlan.plan.waves,
        held: wavePlan.plan.held,
        blocked: wavePlan.plan.blocked,
        conflicts: conflictGraph.graph.edges,
        unlockAmendments: unlocks.amendments,
        unlockBatches: unlocks.batches,
        stale: stale.findings,
        briefLint: briefLint.findings,
        capacityNotices: capacityChange.change.notices,
        // Every seat suggestion is composed, the park-loop split included: a
        // suggestion the domain made is advice, and dropping it would hide the
        // answer to a repeated park loop.
        seatSuggestions: seatActions.suggestions,
      };
    } catch {
      return INVALID_FACTS;
    }

    try {
      const result = await this.deps.plans.writePlan(plan, plan.generatedAt);
      if (!result.ok) {
        return PLAN_NOT_WRITTEN;
      }
    } catch {
      return PLAN_NOT_WRITTEN;
    }

    return { ok: true, plan };
  }
}

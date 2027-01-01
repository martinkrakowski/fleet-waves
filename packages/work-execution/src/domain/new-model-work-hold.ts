/**
 * The scope of a conductor halt. `all` stops every action; `new-model-work` stops only what starts a model
 * (a lane, a fix round, a review), while collecting, gating, CI reads, merges and lane limits go on.
 * Pure and total: anything that is not exactly the narrow scope, for exactly this halt, is `all`.
 */

import { isZonedIsoDateTime, type ConductorHaltState } from './conductor-halt.js';
import type { LaneRunDecision } from './lane-run-decider.js';
import type { LaneRunKeyStep, LaneRunParkReason } from './lane-run-records.js';
import { readExactPlainRecord } from './plain-record-reads.js';

export const NEW_MODEL_WORK_SCOPE = 'new-model-work' as const;

export type ConductorHaltScope = 'all' | typeof NEW_MODEL_WORK_SCOPE;

/** The narrow scope of one halt, kept beside the marker: `haltChangedAtIso` is the stamp of the halt it belongs to. */
export interface ConductorHaltScopeRecord {
  readonly version: 1;
  readonly haltChangedAtIso: string;
  readonly scope: typeof NEW_MODEL_WORK_SCOPE;
}

/** The record, or undefined for any other value, an unknown scope included. */
export function parseConductorHaltScopeRecord(raw: unknown): ConductorHaltScopeRecord | undefined {
  try {
    const { version, haltChangedAtIso, scope } =
      readExactPlainRecord(raw, ['version', 'haltChangedAtIso', 'scope']) ?? {};
    return version === 1 && isZonedIsoDateTime(haltChangedAtIso) && scope === NEW_MODEL_WORK_SCOPE
      ? { version, haltChangedAtIso, scope }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The scope of the halt in force: narrow only while the record names this very halt. */
export function conductorHaltScopeOf(state: ConductorHaltState, record: ConductorHaltScopeRecord | null): ConductorHaltScope {
  return state.state === 'halted' && record !== null && record.haltChangedAtIso === state.record.changedAtIso
    ? record.scope
    : 'all';
}

/** The steps that start a model, and `prepare`, which only makes an attempt ready for one. */
const MODEL_WORK_STEPS: readonly LaneRunKeyStep[] = ['prepare', 'dispatch', 'brief-check', 'code-review', 'pre-merge'];

/** Parks that only say no seat can take the model work the run needs: under the hold it needs none yet. */
const NO_SEAT_PARKS: readonly LaneRunParkReason[] = [
  'seat-plan-exhausted',
  'fix-seats-exhausted',
  'escalation-seat-unavailable',
  'review-seat-unavailable',
  'second-review-unavailable',
];

function needsNewModelWork(decision: LaneRunDecision): boolean {
  switch (decision.kind) {
    case 'act':
      return MODEL_WORK_STEPS.includes(decision.step);
    case 'park':
      return NO_SEAT_PARKS.includes(decision.reason);
    case 'wait':
      // The admission wait reserves a lane slot.
      return decision.reason === 'admission';
    default:
      return false;
  }
}

/** The decision under the hold: a run whose next step needs new model work waits where it is; every other decision stands. */
export function holdNewModelWork(decision: LaneRunDecision): LaneRunDecision {
  return needsNewModelWork(decision) ? { kind: 'wait', reason: 'halted' } : decision;
}

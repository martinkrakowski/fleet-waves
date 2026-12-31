// Implemented for lane WB6 (the work board's record-to-fact mappers).
/**
 * One pure, total mapper per board source record (work-board plan §3.7, §3.9):
 * every store record maps to its `Board*Fact` without inventing a field, and
 * any record that is null, an array, a primitive, missing a required field,
 * carrying a wrong-typed field or throwing on access is skipped (`ok: false`
 * with a typed reason) so `gatherBoardFacts` marks that source `not-read`
 * with `unavailable` rather than returning an empty or partial list.
 *
 * A mapper never calls a port, never reads a clock and never writes; every
 * field of the fact is copied from the record or read as `null` from the
 * optional fields the record type itself declares.
 */

import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import {
  ATTEMPT_STATES,
  type AttemptStateValue,
} from '../../domain/value-objects/AttemptState.vo.js';
import {
  SEAT_PLAN_ROLES,
  type SeatPlanRole,
} from '../../domain/value-objects/SeatPlan.vo.js';
import {
  STOP_REASONS,
  type StopReasonValue,
} from '../../domain/value-objects/StopReason.vo.js';
import {
  WORK_ORDER_STATES,
  type WorkOrderStateValue,
} from '../../domain/value-objects/WorkOrderState.vo.js';
import {
  LANE_RUN_PARK_REASONS,
  type LaneRunParkReason,
} from '../../domain/lane-run-records.js';
import {
  LANE_RUN_STATES,
  type LaneRunStateValue,
} from '../../domain/value-objects/LaneRunState.vo.js';
import { parseBaseBranch, type BaseBranchValue } from '../../domain/base-branch.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import {
  BOARD_CI_STATES,
  BOARD_OWNER_ITEM_KINDS,
  BOARD_PR_STATES,
  isAllowedDeclarationOutcome,
  isBoardReviewResult,
  isDeclarationStep,
  type BoardAttemptFact,
  type BoardBriefReadFact,
  type BoardBlockFact,
  type BoardDeclarationFact,
  type BoardForgeObservationFact,
  type BoardForgePullRequestFact,
  type BoardOwnerItemFact,
  type BoardOwnerItemRefFact,
  type BoardQuestionFact,
  type BoardLinkConflictFact,
  type BoardMergeFact,
  type BoardMergeIntegrityFact,
  type BoardPlanFact,
  type BoardPlannedLaneFact,
  type BoardPlannedLaneStatus,
  type BoardProjectFact,
  type BoardPullRequestLinkFact,
  type BoardReservationFact,
  type BoardReviewCountsFact,
  type BoardReviewResult,
  type BoardRunFact,
  type BoardWorkOrderFact,
  type LaneRef,
} from '../../domain/work-board-facts.js';
import { decideStoredReviewOutcome } from '../../domain/stored-review-outcome.js';
import { PLANNED_LANE_STATUS_VALUES } from '../../domain/work-board-facts.js';

/** Why one record could not be mapped to its fact. */
export type FactMappingFailureReason = 'invalid-shape' | 'missing-required-field' | 'invalid-field-type';

export type FactMapping<T> =
  | { readonly ok: true; readonly fact: T }
  | { readonly ok: false; readonly reason: FactMappingFailureReason };

const fail = (reason: FactMappingFailureReason): { readonly ok: false; readonly reason: FactMappingFailureReason } => ({ ok: false as const, reason });

/** The projection context a run fact needs (K3 projects `state`). */
export interface BoardRunProjectionContext {
  /** The run's projected state; a missing or invalid one skips the record. */
  readonly state: unknown;
  /** The run's projected update instant; a missing or invalid one skips the record. */
  readonly updatedAtIso: unknown;
  /** The work order's latest attempt, as the run's seat and model. */
  readonly latestAttempt?: { readonly seatRole: unknown; readonly model: unknown } | null;
}

/** A plain object (never an array, never null); property reads may still throw on a hostile record. */
const isPlainObject: (value: unknown) => value is Record<string, unknown> = isPlainRecordObject;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  const items = arrayItems(value);
  return items !== null && items.every((item) => typeof item === 'string');
}

/** Reads `record[key]` through a try/catch so a throwing getter is a skip, never a throw. */
function field(record: Record<string, unknown>, key: string): { present: boolean; value: unknown } {
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { present: false, value: undefined };
    }
    return { present: true, value: record[key] };
  } catch {
    throw new ThrowingFieldError();
  }
}

/** Internal signal: a property read threw; every mapper turns it into a skip. */
class ThrowingFieldError extends Error {}

/** Reads a nested plain-object field, or null when absent; throws `ThrowingFieldError` on a hostile shape. */
function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> | null | undefined {
  const read = field(record, key);
  if (!read.present || read.value === undefined || read.value === null) {
    return read.present ? null : undefined;
  }
  if (!isPlainObject(read.value)) {
    throw new ThrowingFieldError();
  }
  return read.value;
}

/** The run's or work-order's lane reference, structurally validated. */
function laneRefOf(value: unknown): LaneRef | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (value.kind === 'plan') {
    if (
      isNonEmptyString(value.projectId) && isNonEmptyString(value.planId) && isNonEmptyString(value.laneId) &&
      Object.keys(value).length === 4
    ) {
      return { kind: 'plan', projectId: value.projectId, planId: value.planId, laneId: value.laneId };
    }
    return null;
  }
  if (value.kind === 'work-order') {
    if (isNonEmptyString(value.projectId) && isNonEmptyString(value.workOrderId) && Object.keys(value).length === 3) {
      return { kind: 'work-order', projectId: value.projectId, workOrderId: value.workOrderId };
    }
    return null;
  }
  return null;
}

/** `projectId/planId/laneId` reference of a plan-scoped lane, validated. */
function plannedLaneRefOf(value: unknown): { projectId: string; planId: string; laneId: string } | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (
    value.kind !== undefined && value.kind !== 'plan'
  ) {
    return null;
  }
  if (isNonEmptyString(value.projectId) && isNonEmptyString(value.planId) && isNonEmptyString(value.laneId)) {
    return { projectId: value.projectId, planId: value.planId, laneId: value.laneId };
  }
  return null;
}

/** One mapped planned lane of a plan fact. */
function plannedLaneOf(lane: unknown): BoardPlannedLaneFact | null {
  if (!isPlainObject(lane)) {
    return null;
  }
  const laneId = field(lane, 'laneId');
  const aliases = field(lane, 'aliases');
  const scope = field(lane, 'scope');
  const packages = field(lane, 'packages');
  const sharedFiles = field(lane, 'sharedFiles');
  const tier = field(lane, 'tier');
  const after = field(lane, 'after');
  const decisions = field(lane, 'decisions');
  const status = field(lane, 'status');
  const brief = field(lane, 'brief');

  if (!isNonEmptyString(laneId.value)) return null;
  if (!isStringArray(aliases.value)) return null;
  if (!(PLANNED_LANE_STATUS_VALUES as readonly string[]).includes(status.value as string)) return null;
  if (typeof scope.value !== 'string') return null;
  if (!isStringArray(packages.value)) return null;
  if (!isStringArray(sharedFiles.value)) return null;
  if (!isFiniteInteger(tier.value) || (tier.value as number) < 0 || (tier.value as number) > 2) return null;
  if (!Array.isArray(after.value)) return null;
  if (!isStringArray(decisions.value)) return null;
  if (brief.value !== null && brief.value !== undefined && typeof brief.value !== 'string') return null;
  const afterRefs: { projectId: string; planId: string; laneId: string }[] = [];
  for (const ref of after.value as unknown[]) {
    const resolved = plannedLaneRefOf(ref);
    if (resolved === null) return null;
    afterRefs.push(resolved);
  }
  const rollup = field(lane, 'rollupOf');
  if (rollup.value !== undefined && typeof rollup.value !== 'boolean') return null;
  return {
    laneId: laneId.value,
    aliases: [...aliases.value],
    status: status.value as BoardPlannedLaneStatus,
    scope: scope.value,
    packages: [...(packages.value as readonly string[])],
    sharedFiles: [...(sharedFiles.value as readonly string[])],
    tier: tier.value as 0 | 1 | 2,
    after: afterRefs,
    decisions: [...(decisions.value as readonly string[])],
    brief: brief.value === undefined ? null : (brief.value as string | null),
    rollupOf: rollup.value === true,
  };
}

/** `mapProjectProfileToFact`: one profile view to the board's project fact. */
export function mapProjectProfileToFact(record: unknown): FactMapping<BoardProjectFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const projectId = field(record, 'projectId');
    const repository = field(record, 'repository');
    const maxConcurrentLanes = field(record, 'maxConcurrentLanes');
    const status = field(record, 'status');
    if (!projectId.present || !isNonEmptyString(projectId.value)) {
      return fail(projectId.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!repository.present || !isNonEmptyString(repository.value)) {
      return fail(repository.present ? 'invalid-field-type' : 'missing-required-field');
    }
    // Absent, undefined or null means the profile declares no cap (uncapped); a present value must be a positive integer.
    const capDeclared = maxConcurrentLanes.present && maxConcurrentLanes.value !== undefined && maxConcurrentLanes.value !== null;
    if (capDeclared && (!isFiniteInteger(maxConcurrentLanes.value) || (maxConcurrentLanes.value as number) < 1)) {
      return fail('invalid-field-type');
    }
    if (!status.present || (status.value !== 'active' && status.value !== 'retired')) {
      return fail(status.present ? 'invalid-field-type' : 'missing-required-field');
    }
    return {
      ok: true,
      fact: {
        projectId: projectId.value,
        repository: repository.value,
        maxConcurrentLanes: capDeclared ? (maxConcurrentLanes.value as number) : null,
        status: status.value as 'active' | 'retired',
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapLanePlanToFact`: one stored lane-plan record to the board's plan fact. */
export function mapLanePlanToFact(record: unknown): FactMapping<BoardPlanFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const projectId = field(record, 'projectId');
    const planId = field(record, 'planId');
    const revision = field(record, 'revision');
    const lanes = field(record, 'lanes');
    const decisions = field(record, 'decisions');
    const exclusiveOrder = field(record, 'exclusiveOrder');
    if (!projectId.present || !isNonEmptyString(projectId.value)) {
      return fail(projectId.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!planId.present || !isNonEmptyString(planId.value)) {
      return fail(planId.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!revision.present || !isFiniteInteger(revision.value) || (revision.value as number) < 0) {
      return fail(revision.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!lanes.present || !Array.isArray(lanes.value)) {
      return fail(lanes.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!decisions.present || !Array.isArray(decisions.value)) {
      return fail(decisions.present ? 'invalid-field-type' : 'missing-required-field');
    }
    if (!exclusiveOrder.present || !Array.isArray(exclusiveOrder.value)) {
      return fail(exclusiveOrder.present ? 'invalid-field-type' : 'missing-required-field');
    }
    const featureSetField = field(record, 'featureSet');
    let featureSet: BoardPlanFact['featureSet'] = null;
    if (featureSetField.present && featureSetField.value !== undefined && featureSetField.value !== null) {
      const fs = featureSetField.value;
      if (!isPlainObject(fs)) return fail('invalid-field-type');
      const id = field(fs, 'id');
      const title = field(fs, 'title');
      if (!isNonEmptyString(id.value) || !isNonEmptyString(title.value)) return fail('invalid-field-type');
      featureSet = { id: id.value, title: title.value };
    }
    const laneFacts: BoardPlannedLaneFact[] = [];
    for (const lane of lanes.value as unknown[]) {
      const mapped = plannedLaneOf(lane);
      if (mapped === null) return fail('invalid-field-type');
      laneFacts.push(mapped);
    }
    const decisionFacts: { id: string; state: 'open' | 'decided' }[] = [];
    for (const decision of decisions.value as unknown[]) {
      if (!isPlainObject(decision)) return fail('invalid-field-type');
      const id = field(decision, 'id');
      const state = field(decision, 'state');
      if (!isNonEmptyString(id.value)) return fail('invalid-field-type');
      if (state.value !== 'open' && state.value !== 'decided') return fail('invalid-field-type');
      decisionFacts.push({ id: id.value, state: state.value });
    }
    const exclusiveFacts: { file: string; lanes: readonly string[] }[] = [];
    for (const entry of exclusiveOrder.value as unknown[]) {
      if (!isPlainObject(entry)) return fail('invalid-field-type');
      const file = field(entry, 'file');
      const entryLanes = field(entry, 'lanes');
      if (!isNonEmptyString(file.value) || !isStringArray(entryLanes.value)) return fail('invalid-field-type');
      exclusiveFacts.push({ file: file.value, lanes: [...(entryLanes.value as readonly string[])] });
    }
    return {
      ok: true,
      fact: {
        projectId: projectId.value,
        planId: planId.value,
        revision: revision.value as number,
        featureSet,
        lanes: laneFacts,
        decisions: decisionFacts,
        exclusiveOrder: exclusiveFacts,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapWorkOrderToFact`: one stored work order to the board's work-order fact. */
export function mapWorkOrderToFact(record: unknown): FactMapping<BoardWorkOrderFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['id', 'projectId', 'laneId', 'state', 'ownedPaths', 'updatedAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.id)) return fail('invalid-field-type');
    if (!isNonEmptyString(values.projectId)) return fail('invalid-field-type');
    if (!isNonEmptyString(values.laneId)) return fail('invalid-field-type');
    if (!(WORK_ORDER_STATES as readonly string[]).includes(values.state as string)) return fail('invalid-field-type');
    if (!isStringArray(values.ownedPaths)) return fail('invalid-field-type');
    if (!isCanonicalIso(values.updatedAtIso)) return fail('invalid-field-type');
    const planRefField = field(record, 'planRef');
    let planRef: BoardWorkOrderFact['planRef'] = null;
    if (planRefField.present && planRefField.value !== undefined && planRefField.value !== null) {
      const resolved = plannedLaneRefOf(planRefField.value);
      if (resolved === null) return fail('invalid-field-type');
      planRef = resolved;
    }
    return {
      ok: true,
      fact: {
        id: values.id,
        projectId: values.projectId,
        laneId: values.laneId,
        state: values.state as WorkOrderStateValue,
        ownedPaths: [...(values.ownedPaths as readonly string[])],
        planRef,
        updatedAtIso: values.updatedAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapAttemptToFact`: one stored attempt to the board's attempt fact. */
export function mapAttemptToFact(record: unknown): FactMapping<BoardAttemptFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['id', 'workOrderId', 'kind', 'fixNumber', 'state', 'briefDigest', 'createdAtIso', 'updatedAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.id)) return fail('invalid-field-type');
    if (!isNonEmptyString(values.workOrderId)) return fail('invalid-field-type');
    if (values.kind !== 'initial' && values.kind !== 'fix') return fail('invalid-field-type');
    if (!isFiniteInteger(values.fixNumber) || (values.fixNumber as number) < 0) return fail('invalid-field-type');
    if (!(ATTEMPT_STATES as readonly string[]).includes(values.state as string)) return fail('invalid-field-type');
    if (values.briefDigest !== null && typeof values.briefDigest !== 'string') return fail('invalid-field-type');
    if (!isCanonicalIso(values.createdAtIso)) return fail('invalid-field-type');
    if (!isCanonicalIso(values.updatedAtIso)) return fail('invalid-field-type');

    const seatSelection = objectField(record, 'seatSelection');
    let seatRole: SeatPlanRole | null = null;
    let selectionModel: string | null = null;
    if (seatSelection !== undefined && seatSelection !== null) {
      const role = field(seatSelection, 'role');
      if (!role.present || !(SEAT_PLAN_ROLES as readonly string[]).includes(role.value as string)) {
        return fail('invalid-field-type');
      }
      seatRole = role.value as SeatPlanRole;
      const model = field(seatSelection, 'model');
      if (!model.present || typeof model.value !== 'string') return fail('invalid-field-type');
      selectionModel = model.value;
    }
    const runner = objectField(record, 'runner');
    let model: string | null = selectionModel;
    if (runner !== undefined && runner !== null) {
      const runnerModel = field(runner, 'model');
      if (!runnerModel.present) return fail('invalid-field-type');
      if (runnerModel.value !== null && typeof runnerModel.value !== 'string') return fail('invalid-field-type');
      model = runnerModel.value === null ? selectionModel : (runnerModel.value as string);
    }
    const stopReason = field(record, 'stopReason');
    if (stopReason.present && stopReason.value !== null && !(STOP_REASONS as readonly string[]).includes(stopReason.value as string)) {
      return fail('invalid-field-type');
    }
    let headCommit: string | null = null;
    const artifacts = objectField(record, 'artifacts');
    if (artifacts !== undefined && artifacts !== null) {
      const head = field(artifacts, 'headCommit');
      if (!head.present) return fail('invalid-field-type');
      if (head.value !== null && !isNonEmptyString(head.value)) return fail('invalid-field-type');
      headCommit = head.value === null ? null : (head.value as string);
    } else if (artifacts === undefined) {
      const adopted = field(record, 'adoptedHeadCommit');
      if (adopted.present && adopted.value !== undefined) {
        if (adopted.value === null) {
          headCommit = null;
        } else if (isNonEmptyString(adopted.value)) {
          headCommit = adopted.value;
        } else {
          return fail('invalid-field-type');
        }
      }
    }
    return {
      ok: true,
      fact: {
        id: values.id,
        workOrderId: values.workOrderId,
        kind: values.kind,
        fixNumber: values.fixNumber as number,
        state: values.state as AttemptStateValue,
        seatRole,
        model,
        stopReason: stopReason.present ? ((stopReason.value ?? null) as StopReasonValue | null) : null,
        headCommit,
        briefDigest: (values.briefDigest ?? null) as string | null,
        createdAtIso: values.createdAtIso,
        updatedAtIso: values.updatedAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapLaneRunToFact`: one stored lane run plus its projection context to the board's run fact. */
export function mapLaneRunToFact(
  record: unknown,
  context: BoardRunProjectionContext,
): FactMapping<BoardRunFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['runId', 'workOrderId', 'round', 'prNumber'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.runId)) return fail('invalid-field-type');
    if (!isNonEmptyString(values.workOrderId)) return fail('invalid-field-type');
    if (!isFiniteInteger(values.round) || (values.round as number) < 0) return fail('invalid-field-type');
    if (values.prNumber !== null && !isFiniteInteger(values.prNumber)) return fail('invalid-field-type');
    if (!(LANE_RUN_STATES as readonly string[]).includes(context.state as string)) {
      return fail('invalid-field-type');
    }
    if (!isCanonicalIso(context.updatedAtIso)) return fail('invalid-field-type');
    const baseBranchField = field(record, 'baseBranch');
    let baseBranch: BaseBranchValue | undefined;
    if (baseBranchField.present && baseBranchField.value !== undefined && baseBranchField.value !== null) {
      const resolved = parseBaseBranch(baseBranchField.value);
      if (resolved === undefined) return fail('invalid-field-type');
      baseBranch = resolved;
    }
    const parked = objectField(record, 'parked');
    let parkReason: LaneRunParkReason | null = null;
    if (parked !== undefined && parked !== null) {
      const reason = field(parked, 'reason');
      if (!reason.present || !(LANE_RUN_PARK_REASONS as readonly string[]).includes(reason.value as string)) {
        return fail('invalid-field-type');
      }
      parkReason = reason.value as LaneRunParkReason;
    }
    const latest = context.latestAttempt;
    let seatRole: SeatPlanRole | null = null;
    let model: string | null = null;
    if (latest !== undefined && latest !== null) {
      if (latest.seatRole !== null && latest.seatRole !== undefined) {
        if (!(SEAT_PLAN_ROLES as readonly string[]).includes(latest.seatRole as string)) {
          return fail('invalid-field-type');
        }
        seatRole = latest.seatRole as SeatPlanRole;
      }
      if (latest.model !== null && latest.model !== undefined) {
        if (typeof latest.model !== 'string') return fail('invalid-field-type');
        model = latest.model;
      }
    }
    const fact: BoardRunFact = {
      runId: values.runId,
      workOrderId: values.workOrderId,
      state: context.state as LaneRunStateValue,
      round: values.round as number,
      seatRole,
      model,
      parkReason,
      prNumber: (values.prNumber ?? null) as number | null,
      updatedAtIso: context.updatedAtIso,
    };
    return { ok: true, fact: baseBranch === undefined ? fact : { ...fact, baseBranch } };
  } catch {
    return fail('invalid-shape');
  }
}

// The mapper's source-record types are re-exported for the gatherer's signatures.
/** `mapDeclarationToFact`: one stored declaration to the board's declaration fact. */
export function mapDeclarationToFact(record: unknown): FactMapping<BoardDeclarationFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['lane', 'step', 'seatRole', 'model', 'declaredAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    const lane = laneRefOf(values.lane);
    if (lane === null) return fail('invalid-field-type');
    if (!isDeclarationStep(values.step)) return fail('invalid-field-type');
    if (typeof values.seatRole !== 'string') return fail('invalid-field-type');
    if (typeof values.model !== 'string') return fail('invalid-field-type');
    if (!isCanonicalIso(values.declaredAtIso)) return fail('invalid-field-type');
    const outcomeField = field(record, 'outcome');
    if (outcomeField.present && outcomeField.value !== undefined) {
      if (!isAllowedDeclarationOutcome(values.step, outcomeField.value)) return fail('invalid-field-type');
    }
    return {
      ok: true,
      fact: {
        lane,
        step: values.step,
        seatRole: values.seatRole,
        model: values.model,
        declaredAtIso: values.declaredAtIso,
        outcome: outcomeField.present && outcomeField.value !== undefined ? (outcomeField.value as string | null) : null,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** The plan-or-work-order lane tuple of a link or conflict record. */
function linkLaneOf(
  projectId: unknown,
  planId: unknown,
  laneId: unknown,
): { ok: true; lane: LaneRef } | { ok: false; reason: FactMappingFailureReason } {
  if (!isNonEmptyString(laneId)) return fail('invalid-field-type');
  if (planId === null) {
    if (!isNonEmptyString(projectId)) return fail('invalid-field-type');
    return { ok: true, lane: { kind: 'work-order', projectId, workOrderId: laneId } };
  }
  if (!isNonEmptyString(projectId) || !isNonEmptyString(planId)) return fail('invalid-field-type');
  return { ok: true, lane: { kind: 'plan', projectId, planId, laneId } };
}

/** `mapPullRequestLinkToFact`: one stored pull-request link to the board's link fact. */
export function mapPullRequestLinkToFact(record: unknown): FactMapping<BoardPullRequestLinkFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['repository', 'number', 'projectId', 'planId', 'laneId', 'linkedAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.repository)) return fail('invalid-field-type');
    if (!isFiniteInteger(values.number) || (values.number as number) < 1) return fail('invalid-field-type');
    if (!isCanonicalIso(values.linkedAtIso)) return fail('invalid-field-type');
    const lane = linkLaneOf(values.projectId, values.planId, values.laneId);
    if (!lane.ok) return lane;
    return {
      ok: true,
      fact: {
        repository: values.repository,
        number: values.number as number,
        lane: lane.lane,
        linkedAtIso: values.linkedAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapLinkConflictToFact`: one stored link conflict to the board's conflict fact. */
export function mapLinkConflictToFact(record: unknown): FactMapping<BoardLinkConflictFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['repository', 'number', 'linkedLane', 'refusedLane', 'recordedAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.repository)) return fail('invalid-field-type');
    if (!isFiniteInteger(values.number) || (values.number as number) < 1) return fail('invalid-field-type');
    if (!isCanonicalIso(values.recordedAtIso)) return fail('invalid-field-type');
    const conflictLaneOf = (value: unknown): LaneRef | null => {
      if (!isPlainObject(value)) return null;
      const projectId = field(value, 'projectId').value;
      const planIdRead = field(value, 'planId');
      if (!planIdRead.present) return null;
      const planId = planIdRead.value;
      const laneId = field(value, 'laneId').value;
      const lane = linkLaneOf(projectId, planId, laneId);
      return lane.ok ? lane.lane : null;
    };
    const linkedLane = conflictLaneOf(values.linkedLane);
    const refusedLane = conflictLaneOf(values.refusedLane);
    if (linkedLane === null || refusedLane === null) return fail('invalid-field-type');
    return {
      ok: true,
      fact: {
        repository: values.repository,
        number: values.number as number,
        linkedLane,
        refusedLane,
        recordedAtIso: values.recordedAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapMergeRecordToFact`: one stored merge record to the board's merge fact. */
export function mapMergeRecordToFact(record: unknown): FactMapping<BoardMergeFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['repository', 'number', 'headSha', 'mergedAtIso', 'firstSeenAtIso', 'merger'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.repository)) return fail('invalid-field-type');
    if (!isFiniteInteger(values.number) || (values.number as number) < 1) return fail('invalid-field-type');
    if (!isNonEmptyString(values.headSha)) return fail('invalid-field-type');
    if (!isCanonicalIso(values.mergedAtIso)) return fail('invalid-field-type');
    if (!isCanonicalIso(values.firstSeenAtIso)) return fail('invalid-field-type');
    if (values.merger !== 'fleet' && values.merger !== 'unknown') return fail('invalid-field-type');
    return {
      ok: true,
      fact: {
        repository: values.repository,
        number: values.number as number,
        headSha: values.headSha,
        mergedAtIso: values.mergedAtIso,
        firstSeenAtIso: values.firstSeenAtIso,
        merger: values.merger,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapMergeIntegrityToFact`: one merge-integrity read to the board's integrity fact. */
export function mapMergeIntegrityToFact(record: unknown): FactMapping<BoardMergeIntegrityFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['repository', 'number', 'readAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.repository)) return fail('invalid-field-type');
    if (!isFiniteInteger(values.number) || (values.number as number) < 1) return fail('invalid-field-type');
    if (!isCanonicalIso(values.readAtIso)) return fail('invalid-field-type');
    return {
      ok: true,
      fact: {
        repository: values.repository,
        number: values.number as number,
        readAtIso: values.readAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapReservationToFact`: one stored capacity reservation to the board's reservation fact. */
export function mapReservationToFact(record: unknown): FactMapping<BoardReservationFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['attemptId', 'held'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    if (!isNonEmptyString(values.attemptId)) return fail('invalid-field-type');
    if (typeof values.held !== 'boolean') return fail('invalid-field-type');
    return {
      ok: true,
      fact: { attemptId: values.attemptId, held: values.held },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapBriefReadToFact`: one stored brief read to the board's brief-read fact. */
export function mapBriefReadToFact(record: unknown): FactMapping<BoardBriefReadFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const required = ['lane', 'path', 'outcome', 'sha256', 'bytes', 'readAtIso'] as const;
    const values: Record<typeof required[number], unknown> = {} as never;
    for (const key of required) {
      const read = field(record, key);
      if (!read.present) return fail('missing-required-field');
      values[key] = read.value;
    }
    const lane = laneRefOf(values.lane);
    if (lane === null) return fail('invalid-field-type');
    if (!isNonEmptyString(values.path)) return fail('invalid-field-type');
    if (values.outcome !== 'read' && values.outcome !== 'failed') return fail('invalid-field-type');
    if (values.sha256 !== null && typeof values.sha256 !== 'string') return fail('invalid-field-type');
    if (values.bytes !== null && (!isFiniteInteger(values.bytes) || values.bytes < 0)) return fail('invalid-field-type');
    if (!isCanonicalIso(values.readAtIso)) return fail('invalid-field-type');
    return {
      ok: true,
      fact: {
        lane,
        path: values.path,
        outcome: values.outcome,
        sha256: (values.sha256 ?? null) as string | null,
        bytes: (values.bytes ?? null) as number | null,
        readAtIso: values.readAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

const REVIEW_KINDS = ['brief-check', 'code-review', 'pre-merge'] as const;

/** Structural check: `true` for a known review kind token, `false` otherwise. */
function isReviewKind(value: unknown): value is (typeof REVIEW_KINDS)[number] {
  return typeof value === 'string' && (REVIEW_KINDS as readonly string[]).includes(value);
}

/** One validated review projection: only the fields the fact reads. */
interface ValidatedReviewProjection {
  readonly kind: string;
  /** The stored word, read by the rule every other reader of stored reviews uses. */
  readonly outcome: BoardReviewResult;
  readonly findings: { readonly blocker: number; readonly major: number; readonly minor: number; readonly nit: number };
  readonly completedAtIso: string;
}

const RESULT_OF_OUTCOME = { passed: 'pass', failed: 'fail', unknown: 'unknown' } as const;

/**
 * What a stored result means, by `decideStoredReviewOutcome`: a `fail` with only minor findings
 * passed, a `pass` with a blocking finding failed. The read has no journal, so a failed review
 * that its scope cleared stays failed. Only which severities occur matters, so one finding of
 * each stands for its count.
 */
function outcomeOfStored(
  word: BoardReviewResult,
  findings: ValidatedReviewProjection['findings'],
): BoardReviewResult {
  if (word !== 'pass' && word !== 'fail') return word;
  const severities = (['blocker', 'major', 'minor', 'nit'] as const)
    .filter((severity) => findings[severity] > 0)
    .map((severity) => ({ severity }));
  const verdict = word === 'pass' ? 'passed' : 'failed';
  return RESULT_OF_OUTCOME[
    decideStoredReviewOutcome({ verdict, findings: severities }, { runId: '', round: 0, entries: [] })
  ];
}

function reviewProjectionOf(value: unknown): ValidatedReviewProjection | null {
  if (!isPlainObject(value)) return null;
  const kind = field(value, 'kind');
  const result = field(value, 'result');
  const findings = field(value, 'findings');
  const completedAtIso = field(value, 'completedAtIso');
  if (!isReviewKind(kind.value)) return null;
  if (!result.present || !isBoardReviewResult(result.value)) return null;
  if (!isPlainObject(findings.value)) return null;
  const blocker = field(findings.value, 'blocker');
  const major = field(findings.value, 'major');
  const minor = field(findings.value, 'minor');
  const nit = field(findings.value, 'nit');
  if (
    !isFiniteInteger(blocker.value) || !isFiniteInteger(major.value) ||
    !isFiniteInteger(minor.value) || !isFiniteInteger(nit.value) ||
    blocker.value < 0 || major.value < 0 || minor.value < 0 || nit.value < 0
  ) {
    return null;
  }
  if (!isCanonicalIso(completedAtIso.value)) return null;
  const counts = {
    blocker: blocker.value as number,
    major: major.value as number,
    minor: minor.value as number,
    nit: nit.value as number,
  };
  return {
    kind: kind.value,
    outcome: outcomeOfStored(result.value, counts),
    findings: counts,
    completedAtIso: completedAtIso.value,
  };
}

/** How strongly a result decides what the board shows; a higher one hides a lower one. */
const REVIEW_RESULT_WEIGHT: Readonly<Record<BoardReviewResult, number>> = {
  'not-applicable': 0,
  pass: 1,
  pending: 2,
  unknown: 3,
  fail: 4,
};

/**
 * The receipt the board shows for one head. The reviews of a head are of several kinds and by
 * several reviewers, and the read port does not name the reviewer, so a failed review is never
 * hidden by a later passing one: the last `fail` wins. Without one, the last receipt of each kind
 * counts (a repeated review replaces an unanswered one), the least favourable result wins, and
 * among equal results the last stored receipt.
 */
function decisiveReview(
  stored: readonly ValidatedReviewProjection[],
): ValidatedReviewProjection | null {
  const lastFail = stored.filter((review) => review.outcome === 'fail').at(-1);
  if (lastFail !== undefined) return lastFail;
  const lastOfKind = new Map(stored.map((review) => [review.kind, review]));
  let decisive: ValidatedReviewProjection | null = null;
  for (const review of stored) {
    if (lastOfKind.get(review.kind) !== review) continue;
    if (
      decisive === null ||
      REVIEW_RESULT_WEIGHT[review.outcome] >= REVIEW_RESULT_WEIGHT[decisive.outcome]
    ) {
      decisive = review;
    }
  }
  return decisive;
}

/**
 * `mapReviewReceiptsToFact`: one receipt read at one head to the board's
 * review-counts fact, the one `decisiveReview` picks. The head is the one the
 * read was made at. Stored order counts, never the completion time: the read
 * port lists the receipts in the order the evidence store recorded them. `outcome: 'none'` (or an empty review
 * list) maps to a `null` fact; an `unavailable` outcome is a shape failure
 * the gatherer reports on `review-evidence` alone.
 */
export function mapReviewReceiptsToFact(
  record: unknown,
  headSha: unknown,
): FactMapping<BoardReviewCountsFact | null> {
  try {
    if (!isNonEmptyString(headSha)) return fail('invalid-field-type');
    if (!isPlainObject(record)) return fail('invalid-shape');
    const outcome = field(record, 'outcome');
    if (!outcome.present) return fail('missing-required-field');
    if (outcome.value === 'none') {
      return { ok: true, fact: null };
    }
    if (outcome.value === 'unavailable') {
      return fail('invalid-shape');
    }
    if (outcome.value !== 'found') return fail('invalid-field-type');
    const review = field(record, 'review');
    if (!review.present || !Array.isArray(review.value)) return fail('invalid-field-type');
    const stored: ValidatedReviewProjection[] = [];
    for (const entry of review.value as unknown[]) {
      const projection = reviewProjectionOf(entry);
      if (projection === null) return fail('invalid-field-type');
      stored.push(projection);
    }
    const shown = decisiveReview(stored);
    if (shown === null) {
      return { ok: true, fact: null };
    }
    return {
      ok: true,
      fact: {
        headSha,
        result: shown.outcome,
        blocker: shown.findings.blocker,
        major: shown.findings.major,
        minor: shown.findings.minor,
        nit: shown.findings.nit,
        readAtIso: shown.completedAtIso,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}


const BLOCK_KINDS = ['plan', 'pr', 'lane', 'work-order'] as const;
const OWNER_ITEM_STATES = ['open', 'closed', 'withdrawn'] as const;
const QUESTION_STATES = ['open', 'answered', 'rejected', 'expired', 'acknowledged'] as const;
const ANSWER_SHAPES = ['accept', 'reject', 'answer'] as const;

/** Every element of a real array, read by index; null when it is not a plain dense array. */
function arrayItems(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return null;
    items.push((value as unknown[])[index]);
  }
  return items;
}

function readFields(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const read = field(record, key);
    if (!read.present) return null;
    out[key] = read.value;
  }
  return out;
}

function blockOf(value: unknown): BoardBlockFact | null {
  if (!isPlainObject(value)) return null;
  const read = readFields(value, ['kind', 'ref']);
  if (read === null) return null;
  const kind = BLOCK_KINDS.find((candidate) => candidate === read.kind);
  if (kind === undefined || !isNonEmptyString(read.ref)) return null;
  return { kind, ref: read.ref };
}

function blocksOf(value: unknown): BoardBlockFact[] | null {
  const items = arrayItems(value);
  if (items === null) return null;
  const blocks: BoardBlockFact[] = [];
  for (const item of items) {
    const block = blockOf(item);
    if (block === null) return null;
    blocks.push(block);
  }
  return blocks;
}

function ownerItemRefOf(value: unknown): BoardOwnerItemRefFact | null {
  if (!isPlainObject(value)) return null;
  const kind = field(value, 'kind');
  if (!kind.present) return null;
  const text = (key: string): string | null => {
    const read = field(value, key);
    return read.present && isNonEmptyString(read.value) ? read.value : null;
  };
  switch (kind.value) {
    case 'pr': {
      const repository = text('repository');
      const number = field(value, 'number');
      if (repository === null || !number.present || !isFiniteInteger(number.value) || number.value < 1) return null;
      return { kind: 'pr', repository, number: number.value };
    }
    case 'lane': {
      const planId = text('planId');
      const laneId = text('laneId');
      return planId === null || laneId === null ? null : { kind: 'lane', planId, laneId };
    }
    case 'work-order': {
      const id = text('id');
      return id === null ? null : { kind: 'work-order', id };
    }
    case 'question': {
      const id = text('id');
      return id === null ? null : { kind: 'question', id };
    }
    case 'plan-decision': {
      const planId = text('planId');
      const decisionId = text('decisionId');
      return planId === null || decisionId === null ? null : { kind: 'plan-decision', planId, decisionId };
    }
    case 'run': {
      const id = text('id');
      return id === null ? null : { kind: 'run', id };
    }
    default:
      return null;
  }
}

/** `mapOwnerItemToFact`: one owner item from TD2's port to the board's owner-item fact. */
export function mapOwnerItemToFact(record: unknown): FactMapping<BoardOwnerItemFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const v = readFields(record, ['itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso', 'state']);
    if (v === null) return fail('missing-required-field');
    const kind = BOARD_OWNER_ITEM_KINDS.find((candidate) => candidate === v.kind);
    const state = OWNER_ITEM_STATES.find((candidate) => candidate === v.state);
    if (!isNonEmptyString(v.itemId) || !isNonEmptyString(v.projectId) || kind === undefined || state === undefined) {
      return fail('invalid-field-type');
    }
    if (v.subject !== null && typeof v.subject !== 'string') return fail('invalid-field-type');
    if (!isCanonicalIso(v.createdAtIso)) return fail('invalid-field-type');
    const refItems = arrayItems(v.refs);
    const blocks = blocksOf(v.blocks);
    if (refItems === null || blocks === null) return fail('invalid-field-type');
    const refs: BoardOwnerItemRefFact[] = [];
    for (const item of refItems) {
      const ref = ownerItemRefOf(item);
      if (ref === null) return fail('invalid-field-type');
      refs.push(ref);
    }
    return {
      ok: true,
      fact: {
        itemId: v.itemId,
        projectId: v.projectId,
        kind,
        subject: v.subject,
        refs,
        blocks,
        createdAtIso: v.createdAtIso,
        state,
      },
    };
  } catch {
    return fail('invalid-shape');
  }
}

/** `mapQuestionToFact`: one owner question from TD2's port to the board's question fact. */
export function mapQuestionToFact(record: unknown): FactMapping<BoardQuestionFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const v = readFields(record, ['questionId', 'title', 'state', 'askedAtIso', 'blocks', 'answer']);
    if (v === null) return fail('missing-required-field');
    const state = QUESTION_STATES.find((candidate) => candidate === v.state);
    if (!isNonEmptyString(v.questionId) || typeof v.title !== 'string' || state === undefined) {
      return fail('invalid-field-type');
    }
    if (!isCanonicalIso(v.askedAtIso)) return fail('invalid-field-type');
    const blocks = blocksOf(v.blocks);
    if (blocks === null) return fail('invalid-field-type');
    let answer: BoardQuestionFact['answer'] = null;
    if (v.answer !== null) {
      if (!isPlainObject(v.answer)) return fail('invalid-field-type');
      const a = readFields(v.answer, ['shape', 'hasOption', 'hasText']);
      if (a === null) return fail('invalid-field-type');
      const shape = ANSWER_SHAPES.find((candidate) => candidate === a.shape);
      if (shape === undefined || typeof a.hasOption !== 'boolean' || typeof a.hasText !== 'boolean') {
        return fail('invalid-field-type');
      }
      answer = { shape, hasOption: a.hasOption, hasText: a.hasText };
    }
    return {
      ok: true,
      fact: { questionId: v.questionId, title: v.title, state, askedAtIso: v.askedAtIso, blocks, answer },
    };
  } catch {
    return fail('invalid-shape');
  }
}

function forgePullRequestOf(value: unknown): BoardForgePullRequestFact | null {
  if (!isPlainObject(value)) return null;
  const v = readFields(value, ['number', 'state', 'headSha', 'title', 'mergedAtIso', 'closedAtIso', 'ciState']);
  if (v === null) return null;
  const state = BOARD_PR_STATES.find((candidate) => candidate === v.state);
  const ciState = BOARD_CI_STATES.find((candidate) => candidate === v.ciState);
  if (!isFiniteInteger(v.number) || v.number < 1 || state === undefined || ciState === undefined) return null;
  if (!isNonEmptyString(v.headSha)) return null;
  if (v.title !== null && typeof v.title !== 'string') return null;
  if (v.mergedAtIso !== null && !isCanonicalIso(v.mergedAtIso)) return null;
  if (v.closedAtIso !== null && !isCanonicalIso(v.closedAtIso)) return null;
  return {
    number: v.number,
    state,
    headSha: v.headSha,
    title: v.title,
    mergedAtIso: v.mergedAtIso,
    closedAtIso: v.closedAtIso,
    ciState,
  };
}

/** `mapForgeObservationToFact`: one WB5c forge observation to the board's forge-observation fact. */
export function mapForgeObservationToFact(record: unknown): FactMapping<BoardForgeObservationFact> {
  try {
    if (!isPlainObject(record)) return fail('invalid-shape');
    const v = readFields(record, ['projectId', 'repository', 'readAtIso', 'outcome', 'pullRequests']);
    if (v === null) return fail('missing-required-field');
    if (!isNonEmptyString(v.projectId) || !isNonEmptyString(v.repository)) return fail('invalid-field-type');
    if (!isCanonicalIso(v.readAtIso)) return fail('invalid-field-type');
    if (v.outcome !== 'read' && v.outcome !== 'unavailable') return fail('invalid-field-type');
    const items = arrayItems(v.pullRequests);
    if (items === null) return fail('invalid-field-type');
    const pullRequests: BoardForgePullRequestFact[] = [];
    for (const item of items) {
      const pr = forgePullRequestOf(item);
      if (pr === null) return fail('invalid-field-type');
      pullRequests.push(pr);
    }
    return {
      ok: true,
      fact: { projectId: v.projectId, repository: v.repository, readAtIso: v.readAtIso, outcome: v.outcome, pullRequests },
    };
  } catch {
    return fail('invalid-shape');
  }
}

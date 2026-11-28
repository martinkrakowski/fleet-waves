// @generated entity stub — refined for lane WB1b.
/**
 * LanePlan is a plan's machine workbook as a stored, versioned aggregate
 * (work-board plan §3.2, §5): keyed (projectId, planId), carrying the plan's
 * revision, the import digest, its lanes as `PlannedLane` children with their
 * status and former ids as aliases (a dropped lane is kept, never deleted),
 * the plan's decisions and exclusive orders, and the import time. A planned
 * lane grants nothing and owns no path until it is registered as a work
 * order. Validation returns a result and never throws; hostile or
 * secret-shaped input is refused with a fixed message, never echoed.
 */

import { readExactPlainRecord, readPlainRecordWithOptionalKeys } from '../plain-record-reads.js';
import { isPlainRecordObject } from '../record-schema-version.js';
import {
  CANONICAL_ISO_PATTERN,
  LANE_PLAN_LIMITS,
  LANE_PLAN_RECORD_VERSION,
  PLAN_DECISION_ID_PATTERN,
  PLAN_DECISION_STATES,
  PLAN_FEATURE_SET_ID_PATTERN,
  PLAN_ID_PATTERN,
  PLAN_PROJECT_ID_PATTERN,
  PLANNED_LANE_ID_PATTERN,
  SHA256_HEX_PATTERN,
} from '../lane-plan-records.js';
import type {
  ExclusiveOrderSidecar,
  LanePlanRecord,
  LanePlanSidecar,
  PlannedLaneRecord,
  PlannedLaneRef,
  PlannedLaneStatus,
  PlannedLaneTier,
  PlanDecisionSidecar,
  PlanDecisionState,
  PlanFeatureSet,
  PlanPullRequestRef,
} from '../lane-plan-records.js';
import {
  planDecisionAndOrderRecords,
  planIdError,
  planPathError,
  planTextError,
} from '../lane-plan-sidecar.js';
import { PlannedLane } from './PlannedLane.js';

export type LanePlanResult =
  | { readonly success: true; readonly value: LanePlan }
  | { readonly success: false; readonly error: Error; readonly code: 'invalid' };

const RECORD_KEYS: readonly string[] = [
  'version',
  'projectId',
  'planId',
  'revision',
  'digest',
  'doc',
  'lanes',
  'decisions',
  'exclusiveOrder',
  'importedAtIso',
];
/** Optional since PV1; absent reads as `featureSet: null` (pre-PV1 stored records). */
const RECORD_OPTIONAL_KEYS: readonly string[] = ['featureSet'];

const DECISION_KEYS: readonly string[] = ['id', 'question', 'default', 'state'];
const EXCLUSIVE_KEYS: readonly string[] = ['file', 'lanes'];

export class LanePlan {
  private constructor(private readonly record: LanePlanRecord) {
    // Invariants are validated in create; the record is frozen on the way in.
  }

  /** The only way in; also used to read a stored record. Never throws. */
  static create(input: unknown): LanePlanResult {
    try {
      return LanePlan.createUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  /**
   * Builds a first import's stored record from WB1a's validated sidecar
   * (`renamedFrom` becomes the lane's one alias) and validates it, so every
   * rule of `create` also holds for a first import. Never throws.
   */
  static fromSidecar(
    sidecar: LanePlanSidecar,
    meta: { digest: string; importedAtIso: string },
  ): LanePlanResult {
    try {
      const record: LanePlanRecord = {
        version: LANE_PLAN_RECORD_VERSION,
        projectId: sidecar.projectId,
        planId: sidecar.planId,
        revision: sidecar.revision,
        digest: meta.digest,
        doc: sidecar.doc,
        lanes: sidecar.lanes.map((lane) => freshLaneRecord({
          laneId: lane.laneId,
          aliases: lane.renamedFrom === null ? [] : [lane.renamedFrom],
          scope: lane.scope,
          packages: lane.packages,
          sharedFiles: lane.sharedFiles,
          tier: lane.tier,
          after: lane.after,
          decisions: lane.decisions,
          status: lane.status,
          brief: lane.brief,
          mergedPr: lane.mergedPr,
          rollupOf: lane.rollupOf,
        })),
        ...planDecisionAndOrderRecords(sidecar.decisions, sidecar.exclusiveOrder),
        featureSet: sidecar.featureSet === null
          ? null
          : { id: sidecar.featureSet.id, title: sidecar.featureSet.title },
        importedAtIso: meta.importedAtIso,
      };
      return LanePlan.create(record);
    } catch {
      return unreadableInputResult();
    }
  }

  /**
   * Body of create. Hostile input (a throwing getter or proxy trap) may throw
   * out of this body; the public wrapper turns that into the fixed failure
   * result, never the exception's message. Only a plain object with exactly
   * the allowed own enumerable string keys is accepted, and every field is
   * read through its own property descriptor so no getter ever runs.
   */
  private static createUnchecked(input: unknown): LanePlanResult {
    const snapshotOrError = lanePlanRecordSnapshot(input);
    if (typeof snapshotOrError === 'string') {
      return invalid(snapshotOrError);
    }
    const recordInput = snapshotOrError;

    const headError = recordHeadError(recordInput);
    if (headError !== null) {
      return invalid(headError);
    }
    const revision = recordInput.revision as number;

    const lanesRaw = plainArrayCopy(recordInput.lanes);
    const lanesListError = lanesListShapeError(lanesRaw);
    if (lanesListError !== null) {
      return invalid(lanesListError);
    }
    const lanesList = lanesRaw as unknown[];
    const lanes: PlannedLane[] = [];
    for (let index = 0; index < lanesList.length; index += 1) {
      const laneResult = PlannedLane.create(lanesList[index], `lanes[${index}]`);
      if (!laneResult.success) {
        return { success: false, error: laneResult.error, code: 'invalid' };
      }
      lanes.push(laneResult.value);
    }

    const decisions = readDecisions(recordInput.decisions);
    if (typeof decisions === 'string') {
      return invalid(decisions);
    }
    const exclusiveOrder = readExclusiveOrders(recordInput.exclusiveOrder);
    if (typeof exclusiveOrder === 'string') {
      return invalid(exclusiveOrder);
    }

    const featureSetOrError = readFeatureSet(recordInput);
    if (typeof featureSetOrError === 'string') {
      return invalid(featureSetOrError);
    }
    const featureSet = featureSetOrError;

    if (
      typeof recordInput.importedAtIso !== 'string' ||
      !CANONICAL_ISO_PATTERN.test(recordInput.importedAtIso) ||
      new Date(recordInput.importedAtIso).toISOString() !== recordInput.importedAtIso
    ) {
      return invalid('LanePlan importedAtIso must be a canonical UTC timestamp');
    }
    const importedAtIso = recordInput.importedAtIso;

    const crossError = crossReferenceError(
      recordInput.projectId as string,
      recordInput.planId as string,
      lanes,
      decisions,
      exclusiveOrder,
    );
    if (crossError !== null) {
      return invalid(crossError);
    }

    const record: LanePlanRecord = Object.freeze({
      version: LANE_PLAN_RECORD_VERSION,
      projectId: recordInput.projectId as string,
      planId: recordInput.planId as string,
      revision,
      digest: recordInput.digest as string,
      doc: recordInput.doc as string,
      featureSet: deepFrozen(featureSet),
      lanes: Object.freeze(lanes.map((lane) => {
        const laneRecord = lane.toRecord();
        deepFreezeValue(laneRecord);
        return laneRecord;
      })),
      decisions: deepFrozen(decisions),
      exclusiveOrder: deepFrozen(exclusiveOrder),
      importedAtIso,
    });
    return { success: true, value: new LanePlan(record) };
  }

  /** Fresh plain record; nested objects and lists are fresh copies. */
  toRecord(): LanePlanRecord {
    return {
      version: this.record.version,
      projectId: this.record.projectId,
      planId: this.record.planId,
      revision: this.record.revision,
      digest: this.record.digest,
      doc: this.record.doc,
      lanes: this.record.lanes.map(freshLaneRecord),
      ...planDecisionAndOrderRecords(this.record.decisions, this.record.exclusiveOrder),
      featureSet: freshFeatureSet(this.record.featureSet),
      importedAtIso: this.record.importedAtIso,
    };
  }

  /** The plan's feature set, or null; a fresh copy (PV1). */
  getFeatureSet(): PlanFeatureSet | null {
    return freshFeatureSet(this.record.featureSet);
  }

  getProjectId(): string {
    return this.record.projectId;
  }

  getPlanId(): string {
    return this.record.planId;
  }

  getRevision(): number {
    return this.record.revision;
  }

  getDigest(): string {
    return this.record.digest;
  }

  /** The lane with this current id or alias, or null; a fresh copy. */
  findLane(id: string): PlannedLaneRecord | null {
    const lane = this.record.lanes.find((candidate) => candidate.laneId === id || candidate.aliases.includes(id));
    if (lane === undefined) {
      return null;
    }
    return freshLaneRecord(lane);
  }

  /** The current lane id for an id or alias, or null. */
  resolveLaneId(id: string): string | null {
    const lane = this.record.lanes.find((candidate) => candidate.laneId === id || candidate.aliases.includes(id));
    return lane === undefined ? null : lane.laneId;
  }
}

function invalid(message: string): LanePlanResult {
  return { success: false, error: new Error(message), code: 'invalid' };
}

function unreadableInputResult(): LanePlanResult {
  return { success: false, error: new Error('LanePlan input could not be read'), code: 'invalid' };
}

/** The record's plain-object snapshot, or the fixed error for a non-record input. */
function lanePlanRecordSnapshot(input: unknown): Record<string, unknown> | string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return 'LanePlan requires a record';
  }
  const inputPrototype = Object.getPrototypeOf(input);
  if (inputPrototype !== Object.prototype && inputPrototype !== null) {
    return 'LanePlan requires a record';
  }
  const recordInput = readPlainRecordWithOptionalKeys(input, RECORD_KEYS, RECORD_OPTIONAL_KEYS);
  if (recordInput === null) {
    return 'LanePlan must have exactly its record fields';
  }
  return recordInput;
}

/** Header field checks (version, ids, revision, digest, doc); the fixed error or null. */
function recordHeadError(recordInput: Record<string, unknown>): string | null {
  if (recordInput.version !== LANE_PLAN_RECORD_VERSION) {
    return 'LanePlan version must be 1';
  }
  const projectIdError = planIdError('projectId', recordInput.projectId, PLAN_PROJECT_ID_PATTERN, 'project id');
  if (projectIdError !== null) {
    return `LanePlan ${projectIdError}`;
  }
  const planIdCheck = planIdError('planId', recordInput.planId, PLAN_ID_PATTERN, 'plan id');
  if (planIdCheck !== null) {
    return `LanePlan ${planIdCheck}`;
  }
  if (!Number.isSafeInteger(recordInput.revision) || (recordInput.revision as number) < 1) {
    return 'LanePlan revision must be a positive integer';
  }
  if (typeof recordInput.digest !== 'string' || !SHA256_HEX_PATTERN.test(recordInput.digest)) {
    return 'LanePlan digest must be a sha256 hex digest';
  }
  const docError = planPathError('doc', recordInput.doc);
  if (docError !== null) {
    return `LanePlan ${docError}`;
  }
  return null;
}

/** The lanes list shape checks (presence as a list, emptiness, size); the fixed error or null. */
function lanesListShapeError(lanesRaw: unknown): string | null {
  if (!Array.isArray(lanesRaw)) {
    return 'LanePlan lanes: must be a list';
  }
  if (lanesRaw.length === 0) {
    return 'LanePlan lanes: must not be empty';
  }
  if (lanesRaw.length > LANE_PLAN_LIMITS.lanes) {
    return 'LanePlan lanes: has too many entries';
  }
  return null;
}

/** The per-lane fields a fresh lane record is built from. */
interface LaneRecordSource {
  readonly laneId: string;
  readonly aliases: readonly string[];
  readonly scope: string;
  readonly packages: readonly string[];
  readonly sharedFiles: readonly string[];
  readonly tier: PlannedLaneTier;
  readonly after: readonly PlannedLaneRef[];
  readonly decisions: readonly string[];
  readonly status: PlannedLaneStatus;
  readonly brief: string | null;
  readonly mergedPr: PlanPullRequestRef | null;
  readonly rollupOf?: boolean;
}

/** One fresh copy of a stored feature set, or null; `undefined` (pre-PV1) reads as null. */
function freshFeatureSet(featureSet: PlanFeatureSet | null | undefined): PlanFeatureSet | null {
  return featureSet == null ? null : { id: featureSet.id, title: featureSet.title };
}

/** One fresh lane record; nested lists and references are fresh copies. */
function freshLaneRecord(lane: LaneRecordSource): PlannedLaneRecord {
  return {
    laneId: lane.laneId,
    aliases: [...lane.aliases],
    scope: lane.scope,
    packages: [...lane.packages],
    sharedFiles: [...lane.sharedFiles],
    tier: lane.tier,
    after: lane.after.map((ref) => ({
      projectId: ref.projectId,
      planId: ref.planId,
      laneId: ref.laneId,
    })),
    decisions: [...lane.decisions],
    status: lane.status,
    brief: lane.brief,
    mergedPr: lane.mergedPr === null
      ? null
      : { repository: lane.mergedPr.repository, number: lane.mergedPr.number },
    rollupOf: lane.rollupOf === true,
  };
}

/**
 * The plan's optional feature set (PV1): absent or explicit `null` reads as
 * null. Otherwise it must be a plain data object with exactly `id` and
 * `title`, read through its own property descriptors so no getter ever runs.
 * A non-object, a foreign prototype, an accessor key or a non-enumerable own
 * key refuses as "must be an object"; an unknown, symbol or own `__proto__`
 * key, or a wrong key count, refuses as "must have exactly id and title".
 * The one `Reflect.ownKeys` enumeration is the per-object cost bound.
 */
function readFeatureSet(recordInput: Record<string, unknown>): PlanFeatureSet | null | string {
  if (!Object.hasOwn(recordInput, 'featureSet') || recordInput.featureSet === null) {
    return null;
  }
  const featureSetInput = recordInput.featureSet;
  if (!isPlainRecordObject(featureSetInput)) {
    return 'LanePlan featureSet: must be an object';
  }
  const values: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(featureSetInput)) {
    if (typeof key !== 'string' || (key !== 'id' && key !== 'title')) {
      return 'LanePlan featureSet: must have exactly id and title';
    }
    const descriptor = Object.getOwnPropertyDescriptor(featureSetInput, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      return 'LanePlan featureSet: must be an object';
    }
    values[key] = descriptor.value;
  }
  if (!Object.hasOwn(values, 'id') || !Object.hasOwn(values, 'title')) {
    return 'LanePlan featureSet: must have exactly id and title';
  }
  const idError = planIdError('featureSet.id', values.id, PLAN_FEATURE_SET_ID_PATTERN, 'feature set id');
  if (idError !== null) {
    return `LanePlan ${idError}`;
  }
  const titleError = planTextError('featureSet.title', values.title, LANE_PLAN_LIMITS.featureSetTitleBytes);
  if (titleError !== null) {
    return `LanePlan ${titleError}`;
  }
  return { id: values.id as string, title: values.title as string };
}

/** Deep-freezes a value and returns it, for use inside a record literal. */
function deepFrozen<T>(value: T): T {
  deepFreezeValue(value);
  return value;
}

function deepFreezeValue(value: unknown): void {
  if (value === null || typeof value !== 'object') {
    return;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeValue(item);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    deepFreezeValue((value as Record<string, unknown>)[key]);
  }
}

function readDecisions(value: unknown): PlanDecisionSidecar[] | string {
  const list = plainArrayCopy(value);
  if (!Array.isArray(list)) {
    return 'LanePlan decisions: must be a list';
  }
  if (list.length > LANE_PLAN_LIMITS.decisions) {
    return 'LanePlan decisions: has too many entries';
  }
  const decisions: PlanDecisionSidecar[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const base = `decisions[${index}]`;
    const snapshot = readExactPlainRecord(list[index], DECISION_KEYS);
    if (snapshot === null) {
      return `LanePlan ${base}: must be a decision record`;
    }
    const idError = planIdError(`${base}.id`, snapshot.id, PLAN_DECISION_ID_PATTERN, 'decision id');
    if (idError !== null) {
      return `LanePlan ${idError}`;
    }
    const questionError = planTextError(`${base}.question`, snapshot.question, LANE_PLAN_LIMITS.questionBytes);
    if (questionError !== null) {
      return `LanePlan ${questionError}`;
    }
    const defaultError = planTextError(`${base}.default`, snapshot.default, LANE_PLAN_LIMITS.defaultBytes);
    if (defaultError !== null) {
      return `LanePlan ${defaultError}`;
    }
    if (!PLAN_DECISION_STATES.includes(snapshot.state as PlanDecisionState)) {
      return `LanePlan ${base}.state: must be one of open, decided`;
    }
    decisions.push({
      id: snapshot.id as string,
      question: snapshot.question as string,
      default: snapshot.default as string,
      state: snapshot.state as PlanDecisionState,
    });
  }
  return decisions;
}

function readExclusiveOrders(value: unknown): ExclusiveOrderSidecar[] | string {
  const list = plainArrayCopy(value);
  if (!Array.isArray(list)) {
    return 'LanePlan exclusiveOrder: must be a list';
  }
  if (list.length > LANE_PLAN_LIMITS.exclusiveOrders) {
    return 'LanePlan exclusiveOrder: has too many entries';
  }
  const entries: ExclusiveOrderSidecar[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const base = `exclusiveOrder[${index}]`;
    const snapshot = readExactPlainRecord(list[index], EXCLUSIVE_KEYS);
    if (snapshot === null) {
      return `LanePlan ${base}: must be an exclusive order record`;
    }
    const fileError = planPathError(`${base}.file`, snapshot.file);
    if (fileError !== null) {
      return `LanePlan ${fileError}`;
    }
    const lanes = exclusiveEntryLanes(snapshot.lanes, base);
    if (typeof lanes === 'string') {
      return lanes;
    }
    entries.push({ file: snapshot.file as string, lanes });
  }
  return entries;
}

/** One exclusive order's lane list: a list of at least two distinct lane ids. */
function exclusiveEntryLanes(value: unknown, base: string): string[] | string {
  const lanesRaw = plainArrayCopy(value);
  if (!Array.isArray(lanesRaw)) {
    return `LanePlan ${base}.lanes: must be a list`;
  }
  if (lanesRaw.length < 2) {
    return `LanePlan ${base}.lanes: must name at least two lanes`;
  }
  if (lanesRaw.length > LANE_PLAN_LIMITS.exclusiveOrderLanes) {
    return `LanePlan ${base}.lanes: has too many entries`;
  }
  const lanes: string[] = [];
  const seen = new Set<string>();
  for (let laneIndex = 0; laneIndex < lanesRaw.length; laneIndex += 1) {
    const idError = planIdError(
      `${base}.lanes[${laneIndex}]`,
      lanesRaw[laneIndex],
      PLANNED_LANE_ID_PATTERN,
      'lane id',
    );
    if (idError !== null) {
      return `LanePlan ${idError}`;
    }
    const item = lanesRaw[laneIndex] as string;
    if (seen.has(item)) {
      return `LanePlan ${base}.lanes[${laneIndex}]: is a duplicate`;
    }
    seen.add(item);
    lanes.push(item);
  }
  return lanes;
}

/**
 * The plan-wide cross-references: unique lane ids and aliases, same-plan
 * `after` references naming a current lane (an alias does not count; dropped
 * lanes do), lane decisions naming plan decisions, exclusive orders naming
 * current lanes and distinct files, and one merged PR per lane at most.
 */
function crossReferenceError(
  projectId: string,
  planId: string,
  lanes: PlannedLane[],
  decisions: PlanDecisionSidecar[],
  exclusiveOrder: ExclusiveOrderSidecar[],
): string | null {
  const laneIdsOrError = collectLaneIds(lanes);
  if (typeof laneIdsOrError === 'string') {
    return laneIdsOrError;
  }
  const aliasError = laneAliasesError(lanes, laneIdsOrError);
  if (aliasError !== null) {
    return aliasError;
  }
  const decisionIdsOrError = collectPlanDecisionIds(decisions);
  if (typeof decisionIdsOrError === 'string') {
    return decisionIdsOrError;
  }
  const laneCrossError = laneRecordsCrossError(lanes, projectId, planId, laneIdsOrError, decisionIdsOrError);
  if (laneCrossError !== null) {
    return laneCrossError;
  }
  return exclusiveOrderCrossError(exclusiveOrder, laneIdsOrError);
}

/** The set of lane ids, or the fixed error of the first duplicate. */
function collectLaneIds(lanes: PlannedLane[]): Set<string> | string {
  const laneIds = new Set<string>();
  for (let index = 0; index < lanes.length; index += 1) {
    const laneId = lanes[index].getLaneId();
    if (laneIds.has(laneId)) {
      return `LanePlan lanes[${index}].laneId: is a duplicate`;
    }
    laneIds.add(laneId);
  }
  return laneIds;
}

/** Alias checks: no alias may name a current lane or repeat an earlier alias. */
function laneAliasesError(lanes: PlannedLane[], laneIds: Set<string>): string | null {
  const seenAlias = new Set<string>();
  for (let index = 0; index < lanes.length; index += 1) {
    const aliases = lanes[index].getAliases();
    for (let aliasIndex = 0; aliasIndex < aliases.length; aliasIndex += 1) {
      const alias = aliases[aliasIndex];
      if (laneIds.has(alias) || seenAlias.has(alias)) {
        return `LanePlan lanes[${index}].aliases[${aliasIndex}]: is a duplicate`;
      }
      seenAlias.add(alias);
    }
  }
  return null;
}

/** The set of plan decision ids, or the fixed error of the first duplicate. */
function collectPlanDecisionIds(decisions: PlanDecisionSidecar[]): Set<string> | string {
  const decisionIds = new Set<string>();
  for (let index = 0; index < decisions.length; index += 1) {
    const id = decisions[index].id;
    if (decisionIds.has(id)) {
      return `LanePlan decisions[${index}].id: is a duplicate`;
    }
    decisionIds.add(id);
  }
  return decisionIds;
}

/** Per-lane cross-references, in lane order: after refs, lane decisions, one merged PR at most. */
function laneRecordsCrossError(
  lanes: PlannedLane[],
  projectId: string,
  planId: string,
  laneIds: Set<string>,
  decisionIds: Set<string>,
): string | null {
  const seenMergedPr = new Set<string>();
  const laneRecords = lanes.map((lane) => lane.toRecord());
  for (let index = 0; index < laneRecords.length; index += 1) {
    const lane = laneRecords[index];
    const afterError = laneAfterError(lane, index, projectId, planId, laneIds);
    if (afterError !== null) {
      return afterError;
    }
    const decisionError = laneDecisionsError(lane, index, decisionIds);
    if (decisionError !== null) {
      return decisionError;
    }
    const mergedPrError = laneMergedPrError(lane, index, seenMergedPr);
    if (mergedPrError !== null) {
      return mergedPrError;
    }
  }
  return null;
}

/** Same-plan `after` references of one lane: no self reference, only current lanes. */
function laneAfterError(
  lane: PlannedLaneRecord,
  index: number,
  projectId: string,
  planId: string,
  laneIds: Set<string>,
): string | null {
  for (let afterIndex = 0; afterIndex < lane.after.length; afterIndex += 1) {
    const ref = lane.after[afterIndex];
    if (ref.projectId === projectId && ref.planId === planId) {
      if (ref.laneId === lane.laneId) {
        return `LanePlan lanes[${index}].after[${afterIndex}]: names its own lane`;
      }
      if (!laneIds.has(ref.laneId)) {
        return `LanePlan lanes[${index}].after[${afterIndex}]: names no lane in this plan`;
      }
    }
  }
  return null;
}

/** Lane decisions of one lane must each name a plan decision. */
function laneDecisionsError(
  lane: PlannedLaneRecord,
  index: number,
  decisionIds: Set<string>,
): string | null {
  for (let decisionIndex = 0; decisionIndex < lane.decisions.length; decisionIndex += 1) {
    if (!decisionIds.has(lane.decisions[decisionIndex])) {
      return `LanePlan lanes[${index}].decisions[${decisionIndex}]: names no decision in this plan`;
    }
  }
  return null;
}

/** One merged PR per lane at most, across the whole plan. */
function laneMergedPrError(
  lane: PlannedLaneRecord,
  index: number,
  seenMergedPr: Set<string>,
): string | null {
  if (lane.mergedPr === null) {
    return null;
  }
  const key = `${lane.mergedPr.repository}|${lane.mergedPr.number}`;
  if (seenMergedPr.has(key)) {
    return `LanePlan lanes[${index}].mergedPr: is a duplicate`;
  }
  seenMergedPr.add(key);
  return null;
}

/** Exclusive orders name current lanes and each file at most once. */
function exclusiveOrderCrossError(
  exclusiveOrder: ExclusiveOrderSidecar[],
  laneIds: Set<string>,
): string | null {
  const seenFile = new Set<string>();
  for (let index = 0; index < exclusiveOrder.length; index += 1) {
    const entry = exclusiveOrder[index];
    if (seenFile.has(entry.file)) {
      return `LanePlan exclusiveOrder[${index}].file: is a duplicate`;
    }
    seenFile.add(entry.file);
    for (let laneIndex = 0; laneIndex < entry.lanes.length; laneIndex += 1) {
      if (!laneIds.has(entry.lanes[laneIndex])) {
        return `LanePlan exclusiveOrder[${index}].lanes[${laneIndex}]: names no lane in this plan`;
      }
    }
  }
  return null;
}


/** A fresh plain array copied by index (no iterator, no species); a non-array is returned unchanged. */
function plainArrayCopy(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    copy.push(descriptor === undefined ? undefined : descriptor.value);
  }
  return copy;
}

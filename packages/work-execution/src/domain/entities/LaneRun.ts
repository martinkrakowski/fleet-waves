// @generated entity stub — refined for lane K1-1.
/**
 * LaneRun is the conductor's lane run as a pure domain aggregate: a
 * serializable snapshot holding only what cannot be derived (plan §3.2) —
 * run and work order ids, tier, seat plan reference and a cursor per role,
 * round, attempts, PR number, park, park count, lease, revision and the run
 * policy revision. The run's state is a projection and is never stored here.
 * Validation returns a result and never throws; hostile or secret-shaped input
 * is refused with a fixed message, never echoed.
 */

import { isCalendarDateTime, readPlainRecordWithOptionalKeys, readExactPlainRecord } from '../plain-record-reads.js';
import {
  isPlainRecordObject,
  readRecordSchemaVersion,
  type ReadRecordSchemaOptions,
  type VersionedRecordRead,
} from '../record-schema-version.js';
import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { BASE_BRANCH_INVALID_MESSAGE, parseBaseBranch } from '../base-branch.js';
import type { BaseBranchValue } from '../base-branch.js';
import { LANE_RUN_MAX_PARK_ORDINAL, LANE_RUN_MAX_SEAT_INDEX } from '../lane-run-keys.js';
import {
  LANE_RECEIVE_REFUSALS,
  LANE_RUN_ID_PATTERN,
  LANE_RUN_KEY_STEPS,
  LANE_RUN_MAX_ATTEMPTS,
  LANE_RUN_MAX_ROUND,
  LANE_RUN_PARK_QUALIFIER,
  LANE_RUN_PARK_REASONS,
  LANE_RUN_RECORD_VERSION,
  LANE_RUN_SCHEMA_VERSION,
  LANE_RUN_TIERS,
  LANE_RUN_REVIEW_RETRY_STEPS,
  RUN_STOP_REFUSAL_KINDS,
  FAN_OUT_MAX_N,
  FAN_OUT_MIN_N,
  isSafeLaneBranchName,
  parseLaneRunFanOutMode,
  parseLaneRunFixRoundLimit,
  parseLaneRunProvenance,
} from '../lane-run-records.js';
import type {
  LaneReceiveRefusal,
  LaneRunKeyStep,
  LaneRunLeaseRecord,
  LaneRunParkReason,
  LaneRunParkRecord,
  LaneRunProvenance,
  LaneRunRecord,
  LaneRunCiUnreadableRecord,
  LaneRunFanOutMode,
  LaneRunFixRoundLimit,
  LaneRunReviewRetryRecord,
  LaneRunReviewRetryStep,
  LaneRunSeatEscalationRecord,
  LaneRunTier,
  RunStopRefusalKind,
} from '../lane-run-records.js';
import { CI_UNREADABLE_COUNT_CAP, copyParkRecord, copySeatEscalation } from '../lane-run-records.js';
import type { LaneRunParkFindingView } from '../park-findings-view.js';
import { parseParkClass } from '../park-class.js';
import type { LaneRunParkClass } from '../park-class.js';
import { PARK_FINDINGS_MAX_COUNT, copyParkFinding, copyParkFindings, parkFindingsSnapshotOf } from '../park-findings-view.js';
import { LANE_RUN_RESUMABLE_STATES } from '../value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';
import { SEAT_PLAN_ROLES } from '../value-objects/SeatPlan.vo.js';

export type LaneRunResult =
  | { readonly success: true; readonly value: LaneRun }
  | { readonly success: false; readonly error: Error; readonly code: 'invalid' };

const ID_MAX_BYTES = 256;
const SEAT_PLAN_REF_PATTERN = /^[0-9a-f]{64}$/;
const LEASE_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The keys every stored record must carry. */
const REQUIRED_RECORD_KEYS: readonly string[] = [
  'version',
  'runId',
  'workOrderId',
  'tier',
  'seatPlanRef',
  'cursors',
  'round',
  'attemptIds',
  'prNumber',
  'parked',
  'parkCount',
  'lease',
  'revision',
  'runPolicyRevision',
];

/**
 * The keys a record may omit: `branchName` (KF-5a), `baseBranch` (CB1), `provenance`
 * (CO28, D-R8), `fixRoundLimit` and `schemaVersion` (Q5a, D6). One optional-key read keeps every stored record
 * readable without a version bump; anything else is an unknown key.
 */
const OPTIONAL_RECORD_KEYS: readonly string[] = [
  'branchName',
  'baseBranch',
  'provenance',
  'resumedFromRunId',
  'fixRoundLimit',
  'schemaVersion',
  'reviewTransportRetry',
  'seatEscalation',
  'ciUnreadable',
  'fanOut',
  'fanOutN',
  'fanOutBudgetUsd',
  'fanOutWinnerAttemptId',
];

const PARKED_REQUIRED_KEYS: readonly string[] = ['reason', 'qualifier', 'parkedFrom', 'questionId'];
const PARKED_OPTIONAL_KEYS: readonly string[] = ['findings', 'class'];
const SEAT_ESCALATION_KEYS: readonly string[] = ['seat', 'freshSession', 'findings'];
const PARKED_FINDINGS_MESSAGE = 'LaneRun parked findings must be null or an array of bounded finding objects';
const SEAT_ESCALATION_MESSAGE = 'LaneRun seatEscalation must be null or { seat, freshSession: true, findings }';
const ATTEMPT_IDS_MESSAGE = 'LaneRun attemptIds must be at most 32 distinct ids';

/**
 * Bounds of the nested snapshot reads (R7b2a): `snapshotPlainData` refuses an over-long array
 * (`PARK_FINDINGS_MAX_COUNT` findings, `LANE_RUN_MAX_ATTEMPTS` ids) from its `length` alone, before
 * any key is enumerated, so a lying or enormous length costs O(1) and every other read is
 * O(own keys) of the one value it copies.
 */
const FINDINGS_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: PARK_FINDINGS_MAX_COUNT,
  maxNodes: 128,
  maxStringLength: 1024,
});
const ATTEMPT_IDS_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: LANE_RUN_MAX_ATTEMPTS,
  maxNodes: LANE_RUN_MAX_ATTEMPTS + 2,
  maxStringLength: 1024,
});

/** The detector a caller injected, or one that never reports a Proxy (the domain cannot import `node:util`). */
function proxyDetectorOf(isProxy: unknown): IsProxy {
  return typeof isProxy === 'function' ? (isProxy as IsProxy) : () => false;
}
const LEASE_KEYS: readonly string[] = ['holderId', 'fence', 'leaseUntilIso'];
const REVIEW_RETRY_KEYS: readonly string[] = ['step', 'head12', 'count', 'nextRetryAtIso'];
const REVIEW_RETRY_OPTIONAL_KEYS: readonly string[] = ['firstBusyAtIso'];
const CI_UNREADABLE_REQUIRED_KEYS: readonly string[] = ['head12', 'count'];
const CI_UNREADABLE_OPTIONAL_KEYS: readonly string[] = ['firstUnknownAtIso'];
const REVIEW_RETRY_HEAD12_PATTERN = /^[0-9a-f]{12}$/;

export class LaneRun {
  private constructor(private readonly record: LaneRunRecord) {
    // Invariants are validated in create; the record is frozen on the way in.
  }

  /**
   * The only way in; also used to read a stored record. Never throws: every refusal, hostile
   * input included, is `{ success: false, code: 'invalid' }`.
   *
   * `isProxy` (production: `types.isProxy` from `node:util`, injected because the domain may not
   * import it) is the detector the nested snapshot reads (`attemptIds`, `parked.findings`,
   * `seatEscalation`) and the top-level Proxy check use; a Proxy input is then refused before any
   * trap runs. Without it a Proxy is never reported.
   */
  static create(input: unknown, isProxy?: IsProxy): LaneRunResult {
    try {
      return LaneRun.createUnchecked(input, LANE_RUN_SCHEMA_VERSION, isProxy);
    } catch {
      return unreadableInputResult();
    }
  }

  /**
   * Body of create. Hostile input (a throwing getter or proxy trap) may throw
   * out of this body; the public wrapper turns that into the fixed failure
   * result, never the exception's message. Only a plain object with the
   * required own enumerable string keys (plus the optional ones) is accepted,
   * and every field is read through its own property descriptor so no getter
   * ever runs. Each nested object is then snapshotted once the same way, and
   * the stored record is built only from those snapshots — the original
   * nested objects are never read again.
   */
  private static createUnchecked(
    input: unknown,
    currentVersion: number = LANE_RUN_SCHEMA_VERSION,
    isProxy?: IsProxy,
  ): LaneRunResult {
    const detector = proxyDetectorOf(isProxy);
    if (typeof isProxy === 'function' && typeof input === 'object' && input !== null && detector(input) !== false) {
      return invalid('LaneRun requires a record');
    }
    if (!isPlainRecordObject(input)) {
      return invalid('LaneRun requires a record');
    }
    const versionRead = readRecordSchemaVersion(input, currentVersion);
    if (!versionRead.ok) {
      return invalid('LaneRun schemaVersion is not supported');
    }
    const recordInput = readPlainRecordWithOptionalKeys(input, REQUIRED_RECORD_KEYS, OPTIONAL_RECORD_KEYS);
    if (recordInput === null) {
      return invalid('LaneRun has an unknown key');
    }
    const scalars = validateScalarFields(recordInput);
    if (!scalars.ok) {
      return invalid(scalars.error);
    }
    const countersError = validateCounterFields(recordInput);
    if (countersError !== null) {
      return invalid(countersError);
    }
    const attempts = readValidatedAttempts(recordInput, detector);
    if (!attempts.ok) {
      return invalid(attempts.error);
    }
    const parkAndLease = readValidatedParkAndLease(recordInput, detector);
    if (!parkAndLease.ok) {
      return invalid(parkAndLease.error);
    }
    const branchFields = readOptionalBranchFields(recordInput, detector, attempts.attemptIds);
    if (!branchFields.ok) {
      return invalid(branchFields.error);
    }
    const record: LaneRunRecord = {
      version: LANE_RUN_RECORD_VERSION,
      runId: recordInput.runId as string,
      workOrderId: recordInput.workOrderId as string,
      tier: recordInput.tier as LaneRunTier,
      seatPlanRef: recordInput.seatPlanRef as string,
      // The stored cursors are the snapshot validateScalarFields already read and
      // validated, never a second read of the original input (fix round 1).
      cursors: Object.freeze({
        'first-pass': scalars.cursors['first-pass'] as number | null,
        fix: scalars.cursors.fix as number | null,
        review: scalars.cursors.review as number | null,
      }),
      round: recordInput.round as number,
      attemptIds: attempts.attemptIds,
      prNumber: recordInput.prNumber as number | null,
      parked: parkAndLease.parked,
      parkCount: recordInput.parkCount as number,
      lease: parkAndLease.lease,
      revision: recordInput.revision as number,
      runPolicyRevision: recordInput.runPolicyRevision as string,
      ...optionalRecordFieldsOf(branchFields),
      ...(versionRead.explicit ? { schemaVersion: versionRead.schemaVersion } : {}),
    };
    return { success: true, value: new LaneRun(Object.freeze(record)) };
  }

  /**
   * The versioned stored-record read (Q5a): the schema check runs first so a
   * newer schema is refused as `'unknown-schema-version'` and never
   * quarantined, then the full body validates. The success record always
   * stamps `schemaVersion` (absent reads as 1).
   */
  static readStoredRecord(input: unknown, options?: ReadRecordSchemaOptions): VersionedRecordRead<LaneRunRecord> {
    const currentVersion = options?.currentVersion ?? LANE_RUN_SCHEMA_VERSION;
    try {
      const versionRead = readRecordSchemaVersion(input, currentVersion);
      if (!versionRead.ok) {
        return { ok: false, reason: versionRead.reason };
      }
      const created = LaneRun.createUnchecked(input, currentVersion);
      if (!created.success) {
        return { ok: false, reason: 'malformed' };
      }
      return {
        ok: true,
        record: Object.freeze({ ...created.value.toRecord(), schemaVersion: versionRead.schemaVersion }),
      };
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }

  /** Fresh plain record; nested objects are fresh copies. */
  toRecord(): LaneRunRecord {
    return {
      version: this.record.version,
      runId: this.record.runId,
      workOrderId: this.record.workOrderId,
      tier: this.record.tier,
      seatPlanRef: this.record.seatPlanRef,
      cursors: { ...this.record.cursors },
      round: this.record.round,
      attemptIds: [...this.record.attemptIds],
      prNumber: this.record.prNumber,
      parked: copyParkRecord(this.record.parked),
      parkCount: this.record.parkCount,
      lease: this.record.lease === null ? null : { ...this.record.lease },
      revision: this.record.revision,
      runPolicyRevision: this.record.runPolicyRevision,
      ...(this.record.branchName === undefined ? {} : { branchName: this.record.branchName }),
      ...(this.record.baseBranch === undefined ? {} : { baseBranch: this.record.baseBranch }),
      ...(this.record.provenance === undefined ? {} : { provenance: this.record.provenance }),
      ...(this.record.resumedFromRunId === undefined
        ? {}
        : { resumedFromRunId: this.record.resumedFromRunId }),
      ...(this.record.fixRoundLimit === undefined ? {} : { fixRoundLimit: this.record.fixRoundLimit }),
      ...(this.record.fanOut === undefined ? {} : { fanOut: this.record.fanOut }),
      ...(this.record.fanOutN === undefined ? {} : { fanOutN: this.record.fanOutN }),
      ...(this.record.fanOutBudgetUsd === undefined
        ? {}
        : { fanOutBudgetUsd: this.record.fanOutBudgetUsd }),
      ...(this.record.fanOutWinnerAttemptId === undefined
        ? {}
        : { fanOutWinnerAttemptId: this.record.fanOutWinnerAttemptId }),
      ...(this.record.reviewTransportRetry === undefined
        ? {}
        : {
          reviewTransportRetry:
            this.record.reviewTransportRetry === null
              ? null
              : { ...this.record.reviewTransportRetry },
        }),
      ...(this.record.seatEscalation === undefined
        ? {}
        : { seatEscalation: copySeatEscalation(this.record.seatEscalation) }),
      ...(this.record.ciUnreadable === undefined
        ? {}
        : { ciUnreadable: this.record.ciUnreadable === null ? null : { ...this.record.ciUnreadable } }),
      ...(this.record.schemaVersion === undefined ? {} : { schemaVersion: this.record.schemaVersion }),
    };
  }

  getId(): string {
    return this.record.runId;
  }

  getWorkOrderId(): string {
    return this.record.workOrderId;
  }

  getTier(): LaneRunTier {
    return this.record.tier;
  }

  getRound(): number {
    return this.record.round;
  }

  getRevision(): number {
    return this.record.revision;
  }

  getResumedFromRunId(): string | undefined {
    return this.record.resumedFromRunId;
  }

  getParked(): LaneRunParkRecord | null {
    return copyParkRecord(this.record.parked);
  }

  isParked(): boolean {
    return this.record.parked !== null;
  }
}

/** Versioned stored-record read for lane-run records (Q5a, D6). */
export function readLaneRunRecord(input: unknown, options?: ReadRecordSchemaOptions): VersionedRecordRead<LaneRunRecord> {
  return LaneRun.readStoredRecord(input, options);
}

/**
 * Version, runId, workOrderId, tier, seatPlanRef, cursors and runPolicyRevision.
 * Returns the cursors snapshot it validated so the caller stores exactly that
 * snapshot and never reads the original nested object a second time.
 */
function validateScalarFields(recordInput: Record<string, unknown>): {
  ok: true;
  cursors: Record<string, unknown>;
} | { ok: false; error: string } {
  if (recordInput.version !== LANE_RUN_RECORD_VERSION) {
    return { ok: false, error: 'LaneRun version must be 1' };
  }
  if (typeof recordInput.runId !== 'string' || !LANE_RUN_ID_PATTERN.test(recordInput.runId)) {
    return { ok: false, error: 'LaneRun runId must be run- followed by a ULID' };
  }
  const workOrderIdError = idError('workOrderId', recordInput.workOrderId);
  if (workOrderIdError !== null) {
    return { ok: false, error: workOrderIdError };
  }
  if (!LANE_RUN_TIERS.includes(recordInput.tier as LaneRunTier)) {
    return { ok: false, error: 'LaneRun tier must be 1 or 2' };
  }
  if (typeof recordInput.seatPlanRef !== 'string' || !SEAT_PLAN_REF_PATTERN.test(recordInput.seatPlanRef)) {
    return { ok: false, error: 'LaneRun seatPlanRef must be a sha256 hex digest' };
  }
  const cursorsSnapshot = readExactPlainRecord(recordInput.cursors, SEAT_PLAN_ROLES);
  const cursorsError = cursorsSnapshotError(cursorsSnapshot);
  if (cursorsError !== null) {
    return { ok: false, error: cursorsError };
  }
  const runPolicyRevisionError = idError('runPolicyRevision', recordInput.runPolicyRevision);
  if (runPolicyRevisionError !== null) {
    return { ok: false, error: runPolicyRevisionError };
  }
  return { ok: true, cursors: cursorsSnapshot as Record<string, unknown> };
}

/** round, prNumber, parkCount and revision. */
function validateCounterFields(recordInput: Record<string, unknown>): string | null {
  if (!Number.isInteger(recordInput.round) || (recordInput.round as number) < 0 || (recordInput.round as number) > LANE_RUN_MAX_ROUND) {
    return 'LaneRun round must be 0, 1 or 2';
  }
  const prNumber = recordInput.prNumber;
  if (prNumber !== null && (!Number.isSafeInteger(prNumber) || (prNumber as number) < 1)) {
    return 'LaneRun prNumber must be null or a positive integer';
  }
  const parkCount = recordInput.parkCount;
  if (
    !Number.isSafeInteger(parkCount) ||
    (parkCount as number) < 0 ||
    (parkCount as number) > LANE_RUN_MAX_PARK_ORDINAL
  ) {
    return 'LaneRun parkCount must be a non-negative integer';
  }
  if (!Number.isSafeInteger(recordInput.revision) || (recordInput.revision as number) < 1) {
    return 'LaneRun revision must be a positive integer';
  }
  return null;
}

/** The run's attempt list, frozen; refused when it cannot carry the run's round. */
function readValidatedAttempts(recordInput: Record<string, unknown>, isProxy: IsProxy): {
  ok: true;
  attemptIds: readonly string[];
} | { ok: false; error: string } {
  // One snapshot read: a sparse, accessor, Proxy or over-long list is refused here, and an
  // array whose `length` lies is refused from its length alone, never walked.
  const snapshot = snapshotPlainData(recordInput.attemptIds, isProxy, ATTEMPT_IDS_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, error: ATTEMPT_IDS_MESSAGE };
  }
  const attemptIds = snapshot.value;
  const attemptListError = attemptIdsError(attemptIds);
  if (attemptListError !== null) {
    return { ok: false, error: attemptListError };
  }
  const attemptList = attemptIds as unknown[];
  const round = recordInput.round as number;
  if (round !== 0 && attemptList.length < round + 1) {
    return { ok: false, error: 'LaneRun round exceeds its attempts' };
  }
  return { ok: true, attemptIds: Object.freeze([...attemptList]) as readonly string[] };
}

/** The run's park and lease snapshot records, frozen; refused with the fixed field messages. */
function readValidatedParkAndLease(recordInput: Record<string, unknown>, isProxy: IsProxy): {
  ok: true;
  parked: LaneRunParkRecord | null;
  lease: LaneRunLeaseRecord | null;
} | { ok: false; error: string } {
  const parkRead = readValidatedPark(recordInput, isProxy);
  if (!parkRead.ok) {
    return parkRead;
  }
  const leaseRead = readValidatedLease(recordInput);
  if (!leaseRead.ok) {
    return leaseRead;
  }
  return { ok: true, parked: parkRead.parked, lease: leaseRead.lease };
}

function readValidatedPark(recordInput: Record<string, unknown>, isProxy: IsProxy): {
  ok: true;
  parked: LaneRunParkRecord | null;
} | { ok: false; error: string } {
  let parked: LaneRunParkRecord | null = null;
  if (recordInput.parked !== null) {
    const parkedSnapshot = readPlainRecordWithOptionalKeys(
      recordInput.parked,
      PARKED_REQUIRED_KEYS,
      PARKED_OPTIONAL_KEYS,
    );
    // The findings list is copied once through `snapshotPlainData`; every later read is of the copy.
    if (parkedSnapshot !== null && parkedSnapshot.findings !== undefined && parkedSnapshot.findings !== null) {
      const findingsSnapshot = snapshotPlainData(parkedSnapshot.findings, isProxy, FINDINGS_SNAPSHOT_LIMITS);
      if (!findingsSnapshot.ok) {
        return { ok: false, error: PARKED_FINDINGS_MESSAGE };
      }
      parkedSnapshot.findings = findingsSnapshot.value;
    }
    const parkedError = parkedSnapshotError(parkedSnapshot);
    if (parkedError !== null) {
      return { ok: false, error: parkedError };
    }
    parked = buildParkedRecord(parkedSnapshot as Record<string, unknown>);
  }
  if (parked !== null && (recordInput.parkCount as number) < 1) {
    return { ok: false, error: 'LaneRun parkCount must count the current park' };
  }
  return { ok: true, parked };
}

function readValidatedLease(recordInput: Record<string, unknown>): {
  ok: true;
  lease: LaneRunLeaseRecord | null;
} | { ok: false; error: string } {
  let lease: LaneRunLeaseRecord | null = null;
  if (recordInput.lease !== null) {
    const leaseSnapshot = readExactPlainRecord(recordInput.lease, LEASE_KEYS);
    const leaseError = leaseSnapshotError(leaseSnapshot);
    if (leaseError !== null) {
      return { ok: false, error: leaseError };
    }
    lease = buildLeaseRecord(leaseSnapshot as Record<string, unknown>);
  }
  return { ok: true, lease };
}

// Fan-out branch validation is shared with lane-run-records.ts.
/** `branchName` is optional; when the key is present the value must be a safe branch name. */
function readOptionalBranchName(recordInput: Record<string, unknown>): {
  ok: true;
  branchName: string | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'branchName')) {
    return { ok: true, branchName: undefined };
  }
  // Presence is decided with Object.hasOwn so a hostile key shape is refused like a
  // hostile workOrderId: an enumerable getter is never run, and its descriptor value
  // (undefined) arrives here as present-but-not-a-string (fix round 1).
  const branch = recordInput.branchName;
  if (!isSafeLaneBranchName(branch)) {
    return { ok: false, error: 'LaneRun branchName must be a safe branch name' };
  }
  return { ok: true, branchName: branch as string };
}

/** `baseBranch` is optional (CB1); when the key is present the value must parse as one. */
function readOptionalBaseBranch(recordInput: Record<string, unknown>): {
  ok: true;
  baseBranch: BaseBranchValue | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'baseBranch')) {
    return { ok: true, baseBranch: undefined };
  }
  // The same own-property presence rule as branchName: an enumerable getter is never
  // run, so a getter or an explicit `{ baseBranch: undefined }` key arrives here as
  // present-but-not-parseable and is refused rather than skipped (CB1).
  const parsed = parseBaseBranch(recordInput.baseBranch);
  if (parsed === undefined) {
    return { ok: false, error: 'LaneRun ' + BASE_BRANCH_INVALID_MESSAGE };
  }
  return { ok: true, baseBranch: parsed };
}

/**
 * `provenance` is optional (CO28, D-R8): an absent key reads as `started` and stays absent on the record;
 * when the key is present the value must be exactly `started` or `adopted` (an explicit `undefined`, a
 * getter, null or any other value is refused, never defaulted).
 */
function readOptionalProvenance(recordInput: Record<string, unknown>): {
  ok: true;
  provenance: LaneRunProvenance | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'provenance')) {
    return { ok: true, provenance: undefined };
  }
  const parsed = parseLaneRunProvenance(recordInput.provenance);
  if (parsed === undefined) {
    return { ok: false, error: 'LaneRun provenance must be started or adopted' };
  }
  return { ok: true, provenance: parsed };
}

/**
 * `resumedFromRunId` is optional: an absent key stays absent; when present it must be a
 * lane-run id different from this run's own id (an explicit `undefined`, a getter, or any
 * other value is refused, never defaulted or read).
 */
function readOptionalResumedFromRunId(recordInput: Record<string, unknown>): {
  ok: true;
  resumedFromRunId: string | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'resumedFromRunId')) {
    return { ok: true, resumedFromRunId: undefined };
  }
  const value = recordInput.resumedFromRunId;
  if (
    typeof value !== 'string' ||
    !LANE_RUN_ID_PATTERN.test(value) ||
    value === recordInput.runId
  ) {
    return { ok: false, error: 'LaneRun resumedFromRunId must be another run- id' };
  }
  return { ok: true, resumedFromRunId: value };
}

/** `fixRoundLimit` is optional; when the key is present the value must be exactly 1 or 2, never defaulted. */
function readOptionalFixRoundLimit(recordInput: Record<string, unknown>): {
  ok: true;
  fixRoundLimit: LaneRunFixRoundLimit | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'fixRoundLimit')) {
    return { ok: true, fixRoundLimit: undefined };
  }
  const parsed = parseLaneRunFixRoundLimit(recordInput.fixRoundLimit);
  return parsed === undefined
    ? { ok: false, error: 'LaneRun fixRoundLimit must be 1 or 2' }
    : { ok: true, fixRoundLimit: parsed };
}

/** Read an optional winner attempt id and require it to belong to the run. */
function readOptionalFanOutWinnerAttemptId(
  recordInput: Record<string, unknown>,
  attemptIds: readonly string[],
): { ok: true; winnerAttemptId: string | null | undefined } | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'fanOutWinnerAttemptId')) {
    return { ok: true, winnerAttemptId: undefined };
  }
  const value = recordInput.fanOutWinnerAttemptId;
  if (value === null) {
    return { ok: true, winnerAttemptId: null };
  }
  const idFailure = idError('fanOutWinnerAttemptId', value);
  if (idFailure !== null) {
    return { ok: false, error: idFailure };
  }
  if (!attemptIds.includes(value as string)) {
    return { ok: false, error: 'LaneRun fanOutWinnerAttemptId must belong to attemptIds' };
  }
  return { ok: true, winnerAttemptId: value as string };
}

/**
 * Read the additive fan-out fields. They are all optional and default off:
 * dependent fields exist only with `best-of-n`. Presence is decided by own
 * keys, so an explicit undefined or an enumerable getter is refused rather
 * than skipped. Cost: O(attemptIds) for the winner-membership check, bounded by
 * LANE_RUN_MAX_ATTEMPTS (32).
 */
function readOptionalFanOutFields(
  recordInput: Record<string, unknown>,
  attemptIds: readonly string[],
): {
  ok: true;
  fanOut: LaneRunFanOutMode | undefined;
  fanOutN: number | undefined;
  fanOutBudgetUsd: number | undefined;
  fanOutWinnerAttemptId: string | null | undefined;
} | { ok: false; error: string } {
  const hasMode = Object.hasOwn(recordInput, 'fanOut');
  const hasN = Object.hasOwn(recordInput, 'fanOutN');
  const hasBudget = Object.hasOwn(recordInput, 'fanOutBudgetUsd');
  const hasWinner = Object.hasOwn(recordInput, 'fanOutWinnerAttemptId');
  const hasDependent = hasN || hasBudget || hasWinner;

  if (!hasMode) {
    if (hasDependent) {
      return { ok: false, error: 'LaneRun fanOut fields require fanOut: best-of-n' };
    }
    return { ok: true, fanOut: undefined, fanOutN: undefined, fanOutBudgetUsd: undefined, fanOutWinnerAttemptId: undefined };
  }

  const fanOut = parseLaneRunFanOutMode(recordInput.fanOut);
  if (fanOut === undefined) {
    return { ok: false, error: 'LaneRun fanOut must be off or best-of-n' };
  }
  if (fanOut === 'off') {
    if (hasDependent) {
      return { ok: false, error: 'LaneRun fanOut fields require fanOut: best-of-n' };
    }
    return { ok: true, fanOut, fanOutN: undefined, fanOutBudgetUsd: undefined, fanOutWinnerAttemptId: undefined };
  }

  if (!hasN) {
    return { ok: false, error: 'LaneRun fanOutN must be 2 or 3' };
  }
  const fanOutN = recordInput.fanOutN;
  if (!Number.isSafeInteger(fanOutN) || (fanOutN as number) < FAN_OUT_MIN_N || (fanOutN as number) > FAN_OUT_MAX_N) {
    return { ok: false, error: 'LaneRun fanOutN must be 2 or 3' };
  }
  if (!hasBudget) {
    return { ok: false, error: 'LaneRun fanOutBudgetUsd must be a positive finite number' };
  }
  const fanOutBudgetUsd = recordInput.fanOutBudgetUsd;
  if (typeof fanOutBudgetUsd !== 'number' || !Number.isFinite(fanOutBudgetUsd) || fanOutBudgetUsd <= 0) {
    return { ok: false, error: 'LaneRun fanOutBudgetUsd must be a positive finite number' };
  }
  const winner = readOptionalFanOutWinnerAttemptId(recordInput, attemptIds);
  if (!winner.ok) {
    return { ok: false, error: winner.error };
  }
  return {
    ok: true,
    fanOut,
    fanOutN: fanOutN as number,
    fanOutBudgetUsd,
    fanOutWinnerAttemptId: winner.winnerAttemptId,
  };
}

/**
 * runPolicyRevision, branchName (KF-5a), baseBranch (CB1), provenance (CO28),
 * reviewTransportRetry (AB-TP4A), seatEscalation (R7b2a) and the additive
 * fan-out fields: the last field checks of the body, moved here so
 * createUnchecked stays under the file's complexity cap of 12. Returns the
 * first refusal, with the same messages as the inline checks it replaced.
 */
function readOptionalBranchFields(
  recordInput: Record<string, unknown>,
  isProxy: IsProxy,
  attemptIds: readonly string[],
): {
  ok: true;
  branchName: string | undefined;
  baseBranch: BaseBranchValue | undefined;
  provenance: LaneRunProvenance | undefined;
  resumedFromRunId: string | undefined;
  fixRoundLimit: LaneRunFixRoundLimit | undefined;
  reviewTransportRetry: LaneRunReviewRetryRecord | null | undefined;
  seatEscalation: LaneRunSeatEscalationRecord | null | undefined;
  ciUnreadable: LaneRunCiUnreadableRecord | null | undefined;
  fanOut: LaneRunFanOutMode | undefined;
  fanOutN: number | undefined;
  fanOutBudgetUsd: number | undefined;
  fanOutWinnerAttemptId: string | null | undefined;
} | { ok: false; error: string } {
  const runPolicyRevisionError = idError('runPolicyRevision', recordInput.runPolicyRevision);
  if (runPolicyRevisionError !== null) {
    return { ok: false, error: runPolicyRevisionError };
  }
  const branchName = readOptionalBranchName(recordInput);
  if (!branchName.ok) {
    return { ok: false, error: branchName.error };
  }
  const baseBranch = readOptionalBaseBranch(recordInput);
  if (!baseBranch.ok) {
    return { ok: false, error: baseBranch.error };
  }
  const provenance = readOptionalProvenance(recordInput);
  if (!provenance.ok) {
    return { ok: false, error: provenance.error };
  }
  const resumedFromRunId = readOptionalResumedFromRunId(recordInput);
  if (!resumedFromRunId.ok) {
    return { ok: false, error: resumedFromRunId.error };
  }
  const fixRoundLimit = readOptionalFixRoundLimit(recordInput);
  if (!fixRoundLimit.ok) {
    return { ok: false, error: fixRoundLimit.error };
  }
  const reviewTransportRetry = readOptionalReviewTransportRetry(recordInput);
  if (!reviewTransportRetry.ok) {
    return { ok: false, error: reviewTransportRetry.error };
  }
  const seatEscalation = readOptionalSeatEscalation(recordInput, isProxy);
  if (!seatEscalation.ok) {
    return { ok: false, error: seatEscalation.error };
  }
  const ciUnreadable = readOptionalCiUnreadable(recordInput);
  if (!ciUnreadable.ok) {
    return { ok: false, error: ciUnreadable.error };
  }
  const fanOutFields = readOptionalFanOutFields(recordInput, attemptIds);
  if (!fanOutFields.ok) {
    return { ok: false, error: fanOutFields.error };
  }
  return {
    ok: true,
    ciUnreadable: ciUnreadable.ciUnreadable,
    branchName: branchName.branchName,
    baseBranch: baseBranch.baseBranch,
    provenance: provenance.provenance,
    resumedFromRunId: resumedFromRunId.resumedFromRunId,
    fixRoundLimit: fixRoundLimit.fixRoundLimit,
    reviewTransportRetry: reviewTransportRetry.reviewTransportRetry,
    seatEscalation: seatEscalation.seatEscalation,
    fanOut: fanOutFields.fanOut,
    fanOutN: fanOutFields.fanOutN,
    fanOutBudgetUsd: fanOutFields.fanOutBudgetUsd,
    fanOutWinnerAttemptId: fanOutFields.fanOutWinnerAttemptId,
  };
}

/** The optional record fields that are present, as one spread (keeps `createUnchecked` under the complexity cap). */
function optionalRecordFieldsOf(fields: {
  readonly branchName: string | undefined;
  readonly baseBranch: BaseBranchValue | undefined;
  readonly provenance: LaneRunProvenance | undefined;
  readonly resumedFromRunId: string | undefined;
  readonly fixRoundLimit: LaneRunFixRoundLimit | undefined;
  readonly reviewTransportRetry: LaneRunReviewRetryRecord | null | undefined;
  readonly seatEscalation: LaneRunSeatEscalationRecord | null | undefined;
  readonly ciUnreadable: LaneRunCiUnreadableRecord | null | undefined;
  readonly fanOut: LaneRunFanOutMode | undefined;
  readonly fanOutN: number | undefined;
  readonly fanOutBudgetUsd: number | undefined;
  readonly fanOutWinnerAttemptId: string | null | undefined;
}): Partial<LaneRunRecord> {
  return {
    ...(fields.ciUnreadable === undefined ? {} : { ciUnreadable: fields.ciUnreadable }),
    ...(fields.branchName === undefined ? {} : { branchName: fields.branchName }),
    ...(fields.baseBranch === undefined ? {} : { baseBranch: fields.baseBranch }),
    ...(fields.provenance === undefined ? {} : { provenance: fields.provenance }),
    ...(fields.resumedFromRunId === undefined ? {} : { resumedFromRunId: fields.resumedFromRunId }),
    ...(fields.fixRoundLimit === undefined ? {} : { fixRoundLimit: fields.fixRoundLimit }),
    ...(fields.reviewTransportRetry === undefined ? {} : { reviewTransportRetry: fields.reviewTransportRetry }),
    ...(fields.seatEscalation === undefined ? {} : { seatEscalation: fields.seatEscalation }),
    ...(fields.fanOut === undefined ? {} : { fanOut: fields.fanOut }),
    ...(fields.fanOutN === undefined ? {} : { fanOutN: fields.fanOutN }),
    ...(fields.fanOutBudgetUsd === undefined ? {} : { fanOutBudgetUsd: fields.fanOutBudgetUsd }),
    ...(fields.fanOutWinnerAttemptId === undefined
      ? {}
      : { fanOutWinnerAttemptId: fields.fanOutWinnerAttemptId }),
  };
}

/**
 * `seatEscalation` is optional (R7b2a): an absent key stays absent, an explicit `null` is valid
 * (no escalation outstanding), and otherwise the value must be exactly `{ seat, freshSession: true,
 * findings }` read ONCE through `snapshotPlainData` — a non-plain value, Proxy, accessor, symbol,
 * sparse or over-long `findings`, prototype-polluting key, extra or missing key, wrong type or an
 * invalid finding is refused with the one fixed message (never echoed). `findings` is `[]` or
 * 1..`PARK_FINDINGS_MAX_COUNT` bounded finding views. Cost: O(own keys) of the one snapshot.
 */
function readOptionalSeatEscalation(recordInput: Record<string, unknown>, isProxy: IsProxy): {
  ok: true;
  seatEscalation: LaneRunSeatEscalationRecord | null | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'seatEscalation')) {
    return { ok: true, seatEscalation: undefined };
  }
  if (recordInput.seatEscalation === null) {
    return { ok: true, seatEscalation: null };
  }
  const snapshot = snapshotPlainData(recordInput.seatEscalation, isProxy, FINDINGS_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, error: SEAT_ESCALATION_MESSAGE };
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: SEAT_ESCALATION_MESSAGE };
  }
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (keys.length !== SEAT_ESCALATION_KEYS.length || !SEAT_ESCALATION_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, error: SEAT_ESCALATION_MESSAGE };
  }
  if (idError('seatEscalation seat', fields.seat) !== null || fields.freshSession !== true) {
    return { ok: false, error: SEAT_ESCALATION_MESSAGE };
  }
  const findings = fields.findings;
  const bounded =
    Array.isArray(findings) && findings.length === 0 ? [] : parkFindingsSnapshotOf(findings);
  if (bounded === null) {
    return { ok: false, error: SEAT_ESCALATION_MESSAGE };
  }
  return {
    ok: true,
    seatEscalation: Object.freeze({
      seat: fields.seat as string,
      freshSession: true as const,
      findings: Object.freeze(bounded.map(copyParkFinding)),
    }),
  };
}

/**
 * `reviewTransportRetry` is optional (AB-TP4A): an absent key stays absent, an
 * explicit `null` is valid (no retry outstanding), and otherwise the value must
 * be exactly one retry record. Extra keys, missing keys, a throwing getter and
 * every bad field are refused with the same fixed message.
 */
function readOptionalReviewTransportRetry(recordInput: Record<string, unknown>): {
  ok: true;
  reviewTransportRetry: LaneRunReviewRetryRecord | null | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'reviewTransportRetry')) {
    return { ok: true, reviewTransportRetry: undefined };
  }
  if (recordInput.reviewTransportRetry === null) {
    return { ok: true, reviewTransportRetry: null };
  }
  const snapshot = readPlainRecordWithOptionalKeys(recordInput.reviewTransportRetry, REVIEW_RETRY_KEYS, REVIEW_RETRY_OPTIONAL_KEYS);
  if (snapshot === null) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  const step: unknown = snapshot.step;
  if (
    typeof step !== 'string' ||
    !LANE_RUN_REVIEW_RETRY_STEPS.includes(step as LaneRunReviewRetryStep)
  ) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  const head12: unknown = snapshot.head12;
  if (typeof head12 !== 'string' || !REVIEW_RETRY_HEAD12_PATTERN.test(head12)) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  const count: unknown = snapshot.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 100) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  const nextRetryAtIso: unknown = snapshot.nextRetryAtIso;
  if (
    typeof nextRetryAtIso !== 'string' ||
    !LEASE_ISO_PATTERN.test(nextRetryAtIso) ||
    !isCalendarDateTime(nextRetryAtIso) ||
    Number.isNaN(Date.parse(nextRetryAtIso))
  ) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  const firstBusyAtIso: unknown = snapshot.firstBusyAtIso;
  if (
    firstBusyAtIso !== undefined &&
    (typeof firstBusyAtIso !== 'string' || !LEASE_ISO_PATTERN.test(firstBusyAtIso) ||
      !isCalendarDateTime(firstBusyAtIso) || Number.isNaN(Date.parse(firstBusyAtIso)))
  ) {
    return { ok: false, error: 'LaneRun reviewTransportRetry is invalid' };
  }
  return {
    ok: true,
    reviewTransportRetry: Object.freeze({
      step: step as LaneRunReviewRetryStep,
      head12,
      count,
      nextRetryAtIso: new Date(nextRetryAtIso).toISOString(),
      ...(firstBusyAtIso === undefined ? {} : { firstBusyAtIso: new Date(firstBusyAtIso as string).toISOString() }),
    }),
  };
}

/** `ciUnreadable` (CB16) is optional: absent stays absent, `null` is valid, otherwise `{ head12, count }` with an optional `firstUnknownAtIso`. */
function readOptionalCiUnreadable(recordInput: Record<string, unknown>): {
  ok: true;
  ciUnreadable: LaneRunCiUnreadableRecord | null | undefined;
} | { ok: false; error: string } {
  if (!Object.hasOwn(recordInput, 'ciUnreadable')) {
    return { ok: true, ciUnreadable: undefined };
  }
  if (recordInput.ciUnreadable === null) {
    return { ok: true, ciUnreadable: null };
  }
  const snapshot = readPlainRecordWithOptionalKeys(recordInput.ciUnreadable, CI_UNREADABLE_REQUIRED_KEYS, CI_UNREADABLE_OPTIONAL_KEYS);
  const head12: unknown = snapshot?.head12;
  const count: unknown = snapshot?.count;
  const firstUnknownAtIso: unknown = snapshot?.firstUnknownAtIso;
  if (
    snapshot === null ||
    typeof head12 !== 'string' || !REVIEW_RETRY_HEAD12_PATTERN.test(head12) ||
    typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > CI_UNREADABLE_COUNT_CAP ||
    (firstUnknownAtIso !== undefined && (
      typeof firstUnknownAtIso !== 'string' || !LEASE_ISO_PATTERN.test(firstUnknownAtIso) ||
      !isCalendarDateTime(firstUnknownAtIso) || Number.isNaN(Date.parse(firstUnknownAtIso))
    ))
  ) {
    return { ok: false, error: 'LaneRun ciUnreadable is invalid' };
  }
  return {
    ok: true,
    ciUnreadable: Object.freeze({
      head12,
      count,
      ...(firstUnknownAtIso === undefined ? {} : { firstUnknownAtIso: new Date(firstUnknownAtIso as string).toISOString() }),
    }),
  };
}

function invalid(message: string): LaneRunResult {
  return { success: false, error: new Error(message), code: 'invalid' };
}

function unreadableInputResult(): LaneRunResult {
  return { success: false, error: new Error('LaneRun input could not be read'), code: 'invalid' };
}

function idError(field: string, value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    new TextEncoder().encode(value).byteLength > ID_MAX_BYTES
  ) {
    return 'LaneRun ' + field + ' must be a non-empty id of at most 256 bytes';
  }
  if (containsSecretShape(value)) {
    return 'LaneRun ' + field + ' contains a secret-shaped value and was refused';
  }
  return null;
}

function cursorsSnapshotError(snapshot: Record<string, unknown> | null): string | null {
  if (snapshot === null) {
    return 'LaneRun cursors must be { first-pass, fix, review }, each null or a seat index';
  }
  for (const role of SEAT_PLAN_ROLES) {
    const value = snapshot[role];
    if (
      value !== null &&
      (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > LANE_RUN_MAX_SEAT_INDEX)
    ) {
      return 'LaneRun cursors must be { first-pass, fix, review }, each null or a seat index';
    }
  }
  return null;
}

function attemptIdsError(ids: unknown): string | null {
  if (!Array.isArray(ids) || ids.length > LANE_RUN_MAX_ATTEMPTS) {
    return ATTEMPT_IDS_MESSAGE;
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (
      typeof id !== 'string' ||
      id.trim().length === 0 ||
      new TextEncoder().encode(id).byteLength > ID_MAX_BYTES
    ) {
      return 'LaneRun attemptIds must be at most 32 distinct ids';
    }
    if (containsSecretShape(id)) {
      return 'LaneRun attemptIds contains a secret-shaped value and was refused';
    }
    if (seen.has(id)) {
      return 'LaneRun attemptIds must be at most 32 distinct ids';
    }
    seen.add(id);
  }
  return null;
}

function parkedSnapshotError(snapshot: Record<string, unknown> | null): string | null {
  if (snapshot === null) {
    return 'LaneRun parked must be null or { reason, qualifier, parkedFrom, questionId }';
  }
  if (snapshot.findings !== undefined) {
    const findingsError = findingsArrayError(snapshot.findings);
    if (findingsError !== null) {
      return findingsError;
    }
  }
  if (snapshot.class !== undefined && parseParkClass(snapshot.class) === undefined) {
    return 'LaneRun parked class is not a known park class';
  }
  const reason = snapshot.reason;
  if (typeof reason !== 'string' || !LANE_RUN_PARK_REASONS.includes(reason as LaneRunParkReason)) {
    return 'LaneRun parked reason is not a known park reason';
  }
  const parkedFrom = snapshot.parkedFrom;
  if (typeof parkedFrom !== 'string' || !LANE_RUN_RESUMABLE_STATES.includes(parkedFrom as LaneRunStateValue)) {
    return 'LaneRun parked parkedFrom must be a non-terminal state other than parked';
  }
  const qualifierRule = LANE_RUN_PARK_QUALIFIER[reason as LaneRunParkReason];
  const qualifier = snapshot.qualifier;
  if (qualifierRule === 'none') {
    if (qualifier !== null) {
      return 'LaneRun parked qualifier does not match its reason';
    }
  } else if (qualifierRule === 'step') {
    if (typeof qualifier !== 'string' || !LANE_RUN_KEY_STEPS.includes(qualifier as LaneRunKeyStep)) {
      return 'LaneRun parked qualifier does not match its reason';
    }
  } else if (qualifierRule === 'receive-refusal') {
    if (typeof qualifier !== 'string' || !LANE_RECEIVE_REFUSALS.includes(qualifier as LaneReceiveRefusal)) {
      return 'LaneRun parked qualifier does not match its reason';
    }
  } else if (typeof qualifier !== 'string' || !RUN_STOP_REFUSAL_KINDS.includes(qualifier as RunStopRefusalKind)) {
    return 'LaneRun parked qualifier does not match its reason';
  }
  if (snapshot.questionId !== null) {
    const questionIdError = idError('parked questionId', snapshot.questionId);
    if (questionIdError !== null) {
      return questionIdError;
    }
  }
  return null;
}

/**
 * Findings must be null or an array of at most `PARK_FINDINGS_MAX_COUNT`
 * bounded findings-view objects (GB2): the stored snapshot is validated with
 * the domain's own exported snapshot reader, so malformed ids, oversized,
 * control-carrying or secret-shaped summaries, unsafe paths, bad lines and
 * extra fields are all refused here exactly as at the boundary.
 */
function findingsArrayError(findings: unknown): string | null {
  if (findings === null) {
    return null;
  }
  if (parkFindingsSnapshotOf(findings) === null) {
    return PARKED_FINDINGS_MESSAGE;
  }
  return null;
}

function buildParkedRecord(snapshot: Record<string, unknown>): LaneRunParkRecord {
  let findings: readonly LaneRunParkFindingView[] | null | undefined;
  if (snapshot.findings !== undefined) {
    const copied = copyParkFindings(snapshot.findings as readonly LaneRunParkFindingView[] | null);
    findings = copied === null ? null : Object.freeze(copied);
  }
  return Object.freeze({
    reason: snapshot.reason as LaneRunParkReason,
    qualifier: snapshot.qualifier as string | null,
    parkedFrom: snapshot.parkedFrom as LaneRunStateValue,
    questionId: snapshot.questionId as string | null,
    ...(findings !== undefined ? { findings } : {}),
    ...(snapshot.class !== undefined ? { class: snapshot.class as LaneRunParkClass } : {}),
  });
}

function leaseSnapshotError(snapshot: Record<string, unknown> | null): string | null {
  if (snapshot === null) {
    return 'LaneRun lease must be null or { holderId, fence, leaseUntilIso }';
  }
  const holderId = snapshot.holderId;
  if (
    typeof holderId !== 'string' ||
    holderId.trim().length === 0 ||
    new TextEncoder().encode(holderId).byteLength > ID_MAX_BYTES
  ) {
    return 'LaneRun lease must be null or { holderId, fence, leaseUntilIso }';
  }
  if (containsSecretShape(holderId)) {
    return 'LaneRun lease holderId contains a secret-shaped value and was refused';
  }
  if (!Number.isSafeInteger(snapshot.fence) || (snapshot.fence as number) < 1) {
    return 'LaneRun lease must be null or { holderId, fence, leaseUntilIso }';
  }
  if (
    typeof snapshot.leaseUntilIso !== 'string' ||
    !LEASE_ISO_PATTERN.test(snapshot.leaseUntilIso) ||
    !isCalendarDateTime(snapshot.leaseUntilIso) ||
    Number.isNaN(Date.parse(snapshot.leaseUntilIso))
  ) {
    return 'LaneRun lease must be null or { holderId, fence, leaseUntilIso }';
  }
  return null;
}

function buildLeaseRecord(snapshot: Record<string, unknown>): LaneRunLeaseRecord {
  return Object.freeze({
    holderId: snapshot.holderId as string,
    fence: snapshot.fence as number,
    leaseUntilIso: new Date(snapshot.leaseUntilIso as string).toISOString(),
  });
}

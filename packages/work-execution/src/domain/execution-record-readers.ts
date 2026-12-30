/**
 * Pure versioned readers for the execution records (Q5a, D6: checked at
 * load). Each reader reads the `schemaVersion` contract first, then takes a
 * descriptor-safe snapshot of the input, then validates and builds a fresh
 * record of only the declared fields and runs the entity `fromRecord`.
 * Pure: never throws to the caller, never runs an accessor, never echoes an
 * input value.
 */

import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';
import { readAgyGuardChecks, type AgyGuardCheckRecord } from './agy-guard-check.js';
import { findInheritedPropertyDescriptor, snapshotPlainDataRecord } from './plain-record-reads.js';
import {
  readRecordSchemaVersion,
  isPlainRecordObject,
  type ReadRecordSchemaOptions,
  type VersionedRecordRead,
} from './record-schema-version.js';
import {
  ACTION_JOURNAL_ENTRY_SCHEMA_VERSION,
  ATTEMPT_RECORD_SCHEMA_VERSION,
  CAPACITY_RESERVATION_SCHEMA_VERSION,
  parseAttemptFanOutRole,
  parseSeatTool,
  readAttemptHandoff,
  readJournalPullRequestRef,
  type ActionJournalEntryRecord,
  type ActionJournalPullRequestRef,
  type AttemptHandoffRecord,
  type AttemptFanOutRole,
  type AttemptKind,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type AttemptSeatOverrideRecord,
  type AttemptSeatPlanRefreshRecord,
  type AttemptSeatSelectionRecord,
  type AttemptUsageRecord,
  type AgyRunUsageRecord,
  type SessionFinishReason,
  type TerminalErrorClass,
  SESSION_FINISH_REASONS,
  TERMINAL_ERROR_CLASSES,
  type CapacityReservationRecord,
  type CollectedAttemptArtifacts,
  type CommandCompletionReceipt,
  type LaneFolderRecord,
  type LaneReplacementRecord,
} from './execution-records.js';
import { isSafeLaneBranchName } from './lane-run-records.js';
import { Attempt } from './entities/Attempt.js';
import { CapacityReservation } from './entities/CapacityReservation.js';
import { ActionJournalEntry } from './entities/ActionJournalEntry.js';
import { AttemptOutcome } from './value-objects/AttemptOutcome.vo.js';
import { AttemptState, type AttemptStateValue } from './value-objects/AttemptState.vo.js';
import { parseStopReason, type StopReasonValue } from './value-objects/StopReason.vo.js';
import { SeatPlan, type SeatPlanProps } from './value-objects/SeatPlan.vo.js';

const MALFORMED = new Error('malformed');

function malformed(): never {
  throw MALFORMED;
}

/** A required non-empty trimmed string; a missing, blank or non-string value is malformed. */
function requiredString(snap: Record<string, unknown>, key: string): string {
  const value = snap[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    malformed();
  }
  return value;
}

/** The record's `id`: a required non-empty trimmed string that carries no secret shape. */
function readRecordId(snap: Record<string, unknown>): string {
  const id = requiredString(snap, 'id');
  if (containsSecretShape(id)) {
    malformed();
  }
  return id;
}

/** A required `string | null` field: null is kept, anything non-string is malformed. */
function requireNullableString(snap: Record<string, unknown>, key: string): string | null {
  const value = snap[key];
  if (value !== null && typeof value !== 'string') {
    malformed();
  }
  return value as string | null;
}

/** A `string | null` field where `undefined` and `null` both normalize to null. */
function nullableString(snap: Record<string, unknown>, key: string): string | null {
  const value = snap[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    malformed();
  }
  return value;
}

/** An optional non-empty trimmed string; absent and undefined both read as absent. */
function optionalNonEmptyString(snap: Record<string, unknown>, key: string): string | undefined {
  const value = snap[key];
  if (value === undefined) {
    return undefined;
  }
  return requiredString(snap, key);
}

/** A `number | null` field that must be a non-negative safe integer when not null. */
function nullableNonNegativeSafeInt(snap: Record<string, unknown>, key: string): number | null {
  const value = snap[key];
  if (value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    malformed();
  }
  return value as number;
}

/** A `number | null` field that must be a finite non-negative number when not null. */
function nullableNonNegativeFinite(snap: Record<string, unknown>, key: string): number | null {
  const value = snap[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    malformed();
  }
  return value;
}

function isPlainDataDescriptor(
  descriptor: PropertyDescriptor | undefined,
): descriptor is PropertyDescriptor & { value: unknown } {
  if (descriptor === undefined || !descriptor.enumerable) {
    return false;
  }
  return descriptor.get === undefined && descriptor.set === undefined;
}

/** Refuse any array whose own keys are not exactly the index keys and 'length'. */
function requirePlainArrayKeys(value: unknown[]): void {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || keys[value.length] !== 'length') {
    malformed();
  }
  for (let index = 0; index < value.length; index += 1) {
    if (keys[index] !== String(index)) {
      malformed();
    }
  }
}

/** An array of strings copied by index through own-property descriptors; getters never run. */
function copyStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    malformed();
  }
  requirePlainArrayKeys(value);
  const copy: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!isPlainDataDescriptor(descriptor) || typeof descriptor.value !== 'string') {
      malformed();
    }
    copy.push(descriptor.value);
  }
  return copy;
}

/** An array of non-empty strings copied by index; getters never run. */
function copyNonEmptyStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    malformed();
  }
  requirePlainArrayKeys(value);
  const copy: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (
      !isPlainDataDescriptor(descriptor) ||
      typeof descriptor.value !== 'string' ||
      descriptor.value.trim().length === 0
    ) {
      malformed();
    }
    copy.push(descriptor.value);
  }
  return copy;
}

/** Refuse any key outside `keys`; symbol keys and `__proto__` never reach here. */
function requireOnlyKeys(snap: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of Reflect.ownKeys(snap)) {
    if (typeof key !== 'string' || !keys.includes(key)) {
      malformed();
    }
  }
}

/** A plain data record with exactly the given own enumerable data keys. */
function readExactDataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  requireOnlyKeys(snap, keys);
  for (const key of keys) {
    if (!Object.hasOwn(snap, key)) {
      malformed();
    }
  }
  return snap;
}

function copyPlainArray(value: unknown[]): unknown[] {
  requirePlainArrayKeys(value);
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!isPlainDataDescriptor(descriptor)) {
      malformed();
    }
    copy.push(deepCopyPlainData(descriptor.value));
  }
  return copy;
}

function copyPlainRecord(value: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || key === '__proto__') {
      malformed();
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!isPlainDataDescriptor(descriptor)) {
      malformed();
    }
    copy[key] = deepCopyPlainData(descriptor.value);
  }
  return copy;
}

/** A descriptor-safe deep copy of a plain data value; accessors and holes are malformed. */
function deepCopyPlainData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return copyPlainArray(value);
  }
  if (isPlainRecordObject(value)) {
    return copyPlainRecord(value);
  }
  if (typeof value === 'object' && value !== null) {
    malformed();
  }
  if (typeof value === 'function') {
    malformed();
  }
  return value;
}

const COMPLETION_RECEIPT_KEYS: readonly string[] = [
  'attemptId',
  'sessionId',
  'endedAtIso',
  'authoritative',
  'exitStatus',
  'stoppedByRequest',
];

const ARTIFACT_KEYS: readonly string[] = [
  'headCommit',
  'commitsSinceBase',
  'collectedArtifactPaths',
  'notes',
  'manifestPath',
  'manifestSha256',
];

const RESUMED_HEAD_PATTERN = /^[0-9a-f]{40}$/;

/** An own `resumedFromHead` key is valid only on a fix attempt with a 40-hex SHA. */
function readResumedFromHead(snap: Record<string, unknown>): string {
  if (
    snap.kind !== 'fix' ||
    typeof snap.resumedFromHead !== 'string' ||
    !RESUMED_HEAD_PATTERN.test(snap.resumedFromHead)
  ) {
    malformed();
  }
  return snap.resumedFromHead;
}

function validateAttemptPriorAttempt(
  kind: unknown,
  priorAttemptId: unknown,
  hasResumedFromHead: boolean,
): void {
  if (priorAttemptId === null) {
    if (kind === 'fix' && !hasResumedFromHead) {
      malformed();
    }
    return;
  }
  if (typeof priorAttemptId !== 'string' || priorAttemptId.trim().length === 0) {
    malformed();
  }
}

/** Validate the attempt's identity and scalar fields; any failure throws. */
function readAttemptIdentity(snap: Record<string, unknown>): void {
  readRecordId(snap);
  requiredString(snap, 'workOrderId');
  requiredString(snap, 'worktreePath');
  requiredString(snap, 'baseCommit');
  requiredString(snap, 'createdAtIso');
  requiredString(snap, 'updatedAtIso');
  const kind = snap.kind;
  if (kind !== 'initial' && kind !== 'fix') {
    malformed();
  }
  if (!Number.isSafeInteger(snap.fixNumber) || (snap.fixNumber as number) < 0) {
    malformed();
  }
  const hasResumedFromHead = Object.hasOwn(snap, 'resumedFromHead');
  if (hasResumedFromHead) {
    readResumedFromHead(snap);
  }
  validateAttemptPriorAttempt(kind, snap.priorAttemptId, hasResumedFromHead);
  if (!AttemptState.create(snap.state).success) {
    malformed();
  }
  if (snap.outcome !== null && !AttemptOutcome.create(snap.outcome).success) {
    malformed();
  }
  requireNullableString(snap, 'briefDigest');
  requireNullableString(snap, 'briefPackagePath');
  requireNullableString(snap, 'sessionId');
}

/** The attempt's revision: absent reads as 0; otherwise a non-negative safe integer. */
function readRevision(snap: Record<string, unknown>): number {
  if (snap.revision === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(snap.revision) || (snap.revision as number) < 0) {
    malformed();
  }
  return snap.revision as number;
}

function readRemotePort(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value)) {
    malformed();
  }
  return value as number;
}

function readHostName(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    malformed();
  }
  return value.trim() !== '' ? value : null;
}

function readRunnerKind(kind: unknown): AttemptRunnerRecord['kind'] {
  if (kind === 'agy') {
    return 'agy';
  }
  if (kind === undefined || kind === 'opencode') {
    return 'opencode';
  }
  malformed();
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    malformed();
  }
  return value;
}

/** The runner block: a plain data record with the declared runner fields. */
function readAttemptRunner(value: unknown): AttemptRunnerRecord {
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  const useFreeSeats = readOptionalBoolean(snap.useFreeSeats);
  return {
    kind: readRunnerKind(snap.kind),
    remotePort: readRemotePort(snap.remotePort),
    host: nullableString(snap, 'host'),
    hostName: readHostName(snap.hostName),
    agent: nullableString(snap, 'agent'),
    model: nullableString(snap, 'model'),
    variant: nullableString(snap, 'variant'),
    ...(useFreeSeats === undefined ? {} : { useFreeSeats }),
  };
}

/** The optional runner block: omitted when absent, null when null. */
function readAttemptRunnerField(snap: Record<string, unknown>): AttemptRunnerRecord | null | undefined {
  if (snap.runner === undefined) {
    return undefined;
  }
  if (snap.runner === null) {
    return null;
  }
  return readAttemptRunner(snap.runner);
}

/** The completion receipt: null, or an exact plain data record. */
function readAttemptCompletionReceipt(value: unknown): CommandCompletionReceipt | null {
  if (value === null) {
    return null;
  }
  const snap = readExactDataRecord(value, COMPLETION_RECEIPT_KEYS);
  const exitStatus = snap.exitStatus;
  if (exitStatus !== null && !Number.isSafeInteger(exitStatus)) {
    malformed();
  }
  if (typeof snap.authoritative !== 'boolean' || typeof snap.stoppedByRequest !== 'boolean') {
    malformed();
  }
  return {
    attemptId: requiredString(snap, 'attemptId'),
    sessionId: requiredString(snap, 'sessionId'),
    endedAtIso: requiredString(snap, 'endedAtIso'),
    authoritative: snap.authoritative as boolean,
    exitStatus: exitStatus as number | null,
    stoppedByRequest: snap.stoppedByRequest as boolean,
  };
}

function readOptionalString(snap: Record<string, unknown>, key: string): string | undefined {
  const value = snap[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    malformed();
  }
  return value;
}

/** The artifacts block: null, or an exact plain data record with fresh string arrays. */
function readAttemptArtifacts(value: unknown): CollectedAttemptArtifacts | null {
  if (value === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  requireOnlyKeys(snap, ARTIFACT_KEYS);
  const notes = snap.notes;
  if (notes !== 'present' && notes !== 'missing') {
    malformed();
  }
  const manifestPath = readOptionalString(snap, 'manifestPath');
  const manifestSha256 = readOptionalString(snap, 'manifestSha256');
  return {
    headCommit: requiredString(snap, 'headCommit'),
    commitsSinceBase: copyStringArray(snap.commitsSinceBase),
    collectedArtifactPaths: copyStringArray(snap.collectedArtifactPaths),
    notes,
    ...(manifestPath === undefined ? {} : { manifestPath }),
    ...(manifestSha256 === undefined ? {} : { manifestSha256 }),
  };
}

/**
 * CB34: the terminal-error fields of a usage block. Each is kept only when it is a member of its
 * closed set (or a status number 100 to 599); anything else, including a legacy free-text
 * `terminalError` string, is dropped, never copied.
 */
function readTerminalFields(snap: Record<string, unknown>): Partial<AttemptUsageRecord> {
  const out: { -readonly [K in keyof AttemptUsageRecord]?: AttemptUsageRecord[K] } = {};
  const cls = snap.terminalErrorClass;
  if (typeof cls === 'string' && (TERMINAL_ERROR_CLASSES as readonly string[]).includes(cls)) {
    out.terminalErrorClass = cls as TerminalErrorClass;
  }
  const finish = snap.finishReason;
  if (typeof finish === 'string' && (SESSION_FINISH_REASONS as readonly string[]).includes(finish)) {
    out.finishReason = finish as SessionFinishReason;
  }
  const code = snap.terminalStatusCode;
  if (typeof code === 'number' && Number.isSafeInteger(code) && code >= 100 && code <= 599) {
    out.terminalStatusCode = code;
  }
  return out;
}

/** A finite, non-negative number, or `null` for anything else. */
function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The agy-run start measurement as a fresh record holding only the two declared
 * numbers. Anything but a plain, not array-like object reads as absent rather
 * than making the whole attempt malformed.
 */
export function readAgyRunUsage(value: unknown): AgyRunUsageRecord | undefined {
  if (!isPlainRecordObject(value) || Object.hasOwn(value, 'length')) {
    return undefined;
  }
  return {
    tokensTotal: nonNegativeFiniteOrNull(Object.getOwnPropertyDescriptor(value, 'tokensTotal')?.value),
    wallSeconds: nonNegativeFiniteOrNull(Object.getOwnPropertyDescriptor(value, 'wallSeconds')?.value),
  };
}

/** `{ agyGuardChecks }` for a value that reads as a list of guard checks, else `{}`. */
function agyGuardChecksField(value: unknown): Pick<AttemptRecord, 'agyGuardChecks'> {
  const agyGuardChecks = readAgyGuardChecks(value);
  return agyGuardChecks === undefined ? {} : { agyGuardChecks };
}

/** `record` with a stored `agyRunUsage` read as `readAttemptRecord` reads it. */
function withStoredAgyRunUsage(record: AttemptRecord): AttemptRecord {
  if (record.agyRunUsage === undefined) {
    return record;
  }
  const { agyRunUsage, ...rest } = record;
  const read = readAgyRunUsage(agyRunUsage);
  return read === undefined ? rest : { ...rest, agyRunUsage: read };
}

/** `record` with a stored `agyGuardChecks` read as `readAttemptRecord` reads it. */
function withStoredAgyGuardChecks(record: AttemptRecord): AttemptRecord {
  if (record.agyGuardChecks === undefined) {
    return record;
  }
  const { agyGuardChecks, ...rest } = record;
  return { ...rest, ...agyGuardChecksField(agyGuardChecks) };
}

/** `record` without a stored `usage.tokensTotal` that is not a finite, non-negative number. */
function withStoredTokensTotal(record: AttemptRecord): AttemptRecord {
  const usage: unknown = record.usage;
  if (!isPlainRecordObject(usage) || !Object.hasOwn(usage, 'tokensTotal')) {
    return record;
  }
  if (nonNegativeFiniteOrNull(usage.tokensTotal) !== null) {
    return record;
  }
  const copy = { ...usage };
  delete copy.tokensTotal;
  return { ...record, usage: copy as unknown as AttemptUsageRecord };
}

/**
 * The agy-run fields of a stored attempt, for a store that keeps the rest of the record as it is: a
 * malformed value is dropped, never a reason to refuse the record. Nothing else is checked.
 */
export function readStoredAgyRunFields(record: AttemptRecord): AttemptRecord {
  return withStoredTokensTotal(withStoredAgyGuardChecks(withStoredAgyRunUsage(record)));
}

/** The usage block: null, or a plain data record matching `AttemptUsageRecord`. */
function readAttemptUsage(value: unknown): AttemptUsageRecord | null {
  if (value === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  const source = snap.source;
  if (
    source !== 'opencode-db' &&
    source !== 'opencode-api' &&
    source !== 'agy-run' &&
    source !== 'unavailable'
  ) {
    malformed();
  }
  const runnerMinutes = readOptionalRunnerMinutes(snap.runnerMinutes);
  const tokensTotal = nonNegativeFiniteOrNull(snap.tokensTotal);
  return {
    source: source as AttemptUsageRecord['source'],
    readAtIso: requiredString(snap, 'readAtIso'),
    sessionId: requireNullableString(snap, 'sessionId'),
    steps: nullableNonNegativeSafeInt(snap, 'steps'),
    wallSeconds: nullableNonNegativeFinite(snap, 'wallSeconds'),
    ...(runnerMinutes === undefined ? {} : { runnerMinutes }),
    tokensInput: nullableNonNegativeSafeInt(snap, 'tokensInput'),
    tokensOutput: nullableNonNegativeSafeInt(snap, 'tokensOutput'),
    ...(tokensTotal === null ? {} : { tokensTotal }),
    tokensReasoning: nullableNonNegativeSafeInt(snap, 'tokensReasoning'),
    tokensCacheRead: nullableNonNegativeSafeInt(snap, 'tokensCacheRead'),
    tokensCacheWrite: nullableNonNegativeSafeInt(snap, 'tokensCacheWrite'),
    costUsd: nullableNonNegativeFinite(snap, 'costUsd'),
    model: requireNullableString(snap, 'model'),
    agent: requireNullableString(snap, 'agent'),
    reason: requireNullableString(snap, 'reason'),
    ...readTerminalFields(snap),
  };
}

function validateSeatRole(role: unknown): AttemptSeatSelectionRecord['role'] {
  if (role !== 'first-pass' && role !== 'fix' && role !== 'review') {
    malformed();
  }
  return role as AttemptSeatSelectionRecord['role'];
}

/** The optional usage `runnerMinutes`: absent stays absent, null is kept, otherwise a non-negative safe integer. */
function readOptionalRunnerMinutes(value: unknown): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    malformed();
  }
  return value as number;
}

function readSeatTicket(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    malformed();
  }
  return value as number;
}

function readSeatAvailableCount(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    malformed();
  }
  return value as number;
}

/** The seat selection block: null, or a plain data record with declared seat fields. */
function readAttemptSeatSelection(value: unknown): AttemptSeatSelectionRecord | null {
  if (value === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  const role = validateSeatRole(snap.role);
  if (!Number.isSafeInteger(snap.seatIndex) || (snap.seatIndex as number) < 0) {
    malformed();
  }
  const ticket = readSeatTicket(snap.ticket);
  const availableCount = readSeatAvailableCount(snap.availableCount);
  return {
    role,
    seatIndex: snap.seatIndex as number,
    seatId: requiredString(snap, 'seatId'),
    model: requiredString(snap, 'model'),
    tool: requireNullableString(snap, 'tool'),
    variant: requireNullableString(snap, 'variant'),
    agent: requireNullableString(snap, 'agent'),
    ...(ticket === undefined ? {} : { ticket }),
    ...(availableCount === undefined ? {} : { availableCount }),
  };
}

/** The outcome of `readStoredSeatSelection`: a checked copy (null for no selection), or invalid. */
export type StoredSeatSelectionRead =
  | { readonly ok: true; readonly selection: AttemptSeatSelectionRecord | null }
  | { readonly ok: false };

/**
 * The seat selection of a stored attempt, under the same rules as `readAttemptRecord`, for a store that
 * keeps the rest of the record as it is. Never throws and never echoes the value.
 */
export function readStoredSeatSelection(value: unknown): StoredSeatSelectionRead {
  try {
    return { ok: true, selection: readAttemptSeatSelection(value) };
  } catch {
    return { ok: false };
  }
}

const LANE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function readLaneCommit(value: unknown): string {
  if (typeof value !== 'string' || !LANE_COMMIT_PATTERN.test(value)) {
    malformed();
  }
  return value;
}

/** The lane folder block. An unknown form, or an own repository without its commits, is malformed, never a worktree. */
function readLaneFolder(value: unknown): LaneFolderRecord {
  const snap = snapshotPlainDataRecord(value);
  if (snap?.form === 'worktree') {
    return { form: 'worktree' };
  }
  if (snap?.form !== 'own') {
    malformed();
  }
  return {
    form: 'own',
    baseCommit: readLaneCommit(snap.baseCommit),
    receivedHead: snap.receivedHead === null ? null : readLaneCommit(snap.receivedHead),
    ...(snap.replacing === undefined ? {} : { replacing: readLaneReplacement(snap.replacing) }),
  };
}

function readLaneReplacement(value: unknown): LaneReplacementRecord {
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  return {
    replacedCommit: readLaneCommit(snap.replacedCommit),
    commit: readLaneCommit(snap.commit),
    newBaseCommit: readLaneCommit(snap.newBaseCommit),
  };
}

/** Whether a stored value is a lane folder block, under the same rules as `readAttemptRecord`. Never throws. */
export function isStoredLaneFolder(value: unknown): boolean {
  try {
    readLaneFolder(value);
    return true;
  } catch {
    return false;
  }
}

/** The seat override block: null, or a plain data record with declared override fields. */
function readAttemptSeatOverride(value: unknown): AttemptSeatOverrideRecord | null {
  if (value === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    malformed();
  }
  const agent = optionalNonEmptyString(snap, 'agent');
  const variant = optionalNonEmptyString(snap, 'variant');
  const seatTool = parseSeatTool(snap.seatTool);
  if (snap.seatTool !== undefined && seatTool === undefined) {
    malformed();
  }
  return {
    model: requiredString(snap, 'model'),
    reason: requiredString(snap, 'reason'),
    setBy: requiredString(snap, 'setBy'),
    expiresAtIso: requiredString(snap, 'expiresAtIso'),
    ...(seatTool === undefined ? {} : { seatTool }),
    ...(agent === undefined ? {} : { agent }),
    ...(variant === undefined ? {} : { variant }),
  };
}

/** The stored override with only its declared fields, or unreadable. Never throws and never echoes the value. */
export function readStoredSeatOverride(
  value: unknown,
): { readonly ok: true; readonly override: AttemptSeatOverrideRecord | null } | { readonly ok: false } {
  try {
    return { ok: true, override: readAttemptSeatOverride(value) };
  } catch {
    return { ok: false };
  }
}

const SEAT_OVERRIDE_FIELDS: readonly string[] = [
  'model',
  'seatTool',
  'agent',
  'variant',
  'reason',
  'setBy',
  'expiresAtIso',
];
const UNDECLARED_SEAT_OVERRIDE_FIELD =
  'Seat override accepts only model, seatTool, agent, variant, reason, setBy and expiresAtIso';

/** A requested seat override as a new record (`undefined` for none), or a fixed refusal reason. */
export type RequestedSeatOverrideRead =
  | { readonly ok: true; readonly override: AttemptSeatOverrideRecord | undefined }
  | { readonly ok: false; readonly reason: string };

/** Why a requested override is not plain data: a declared field that is not, else a further key. */
function hiddenSeatOverrideReason(value: object): string {
  const hidden = SEAT_OVERRIDE_FIELDS.find((field) => {
    const own = findInheritedPropertyDescriptor(value, field, 1);
    return own !== undefined && !isPlainDataDescriptor(own.descriptor);
  });
  return hidden === undefined
    ? UNDECLARED_SEAT_OVERRIDE_FIELD
    : `Seat override field '${hidden}' must be a plain data value`;
}

/**
 * The record of the declared fields of a plain data snapshot. An absent `reason`,
 * `setBy` or `expiresAtIso` is kept empty, for the caller's own check of that field.
 */
function seatOverrideFromSnapshot(snap: Record<string, unknown>): RequestedSeatOverrideRead {
  const entries = Object.entries(snap).filter(([, entry]) => entry !== undefined);
  if (entries.some(([key]) => !SEAT_OVERRIDE_FIELDS.includes(key))) {
    return { ok: false, reason: UNDECLARED_SEAT_OVERRIDE_FIELD };
  }
  const notText = entries.find(([, entry]) => typeof entry !== 'string');
  if (notText !== undefined) {
    return { ok: false, reason: `Seat override field '${notText[0]}' must be text` };
  }
  const fields = Object.fromEntries(entries) as Partial<AttemptSeatOverrideRecord>;
  const { model = '', agent, variant, reason = '', setBy = '', expiresAtIso = '' } = fields;
  if (model.trim() === '') {
    return { ok: false, reason: "Seat override requires a non-empty 'model'" };
  }
  const blank = (['agent', 'variant'] as const).find((key) => fields[key]?.trim() === '');
  if (blank !== undefined) {
    return { ok: false, reason: `Seat override field '${blank}' must not be empty when present` };
  }
  const seatTool = parseSeatTool(fields.seatTool);
  if (fields.seatTool !== undefined && seatTool === undefined) {
    return { ok: false, reason: 'Seat override declares an unknown seat tool' };
  }
  const optional = {
    ...(seatTool === undefined ? {} : { seatTool }),
    ...(agent === undefined ? {} : { agent }),
    ...(variant === undefined ? {} : { variant }),
  };
  return { ok: true, override: { model, reason, setBy, expiresAtIso, ...optional } };
}

/**
 * The seat override of a dispatch request: a plain object holding only the
 * declared fields, all text. Anything else is refused rather than dropped, so a
 * misspelt key never changes what runs. A key with the value `undefined` counts
 * as absent, and so does an override of `undefined` or `null`. Never throws,
 * never runs an accessor, never echoes an input value.
 */
export function readRequestedSeatOverride(value: unknown): RequestedSeatOverrideRead {
  if (value === undefined || value === null) {
    return { ok: true, override: undefined };
  }
  try {
    if (!isPlainRecordObject(value)) {
      return { ok: false, reason: 'Seat override must be a plain object' };
    }
    const snap = snapshotPlainDataRecord(value);
    return snap === null
      ? { ok: false, reason: hiddenSeatOverrideReason(value) }
      : seatOverrideFromSnapshot(snap);
  } catch {
    return { ok: false, reason: 'Seat override cannot be read' };
  }
}

/** The seat plan block: null, or a descriptor-safe copy parsed and cleaned by `SeatPlan`. */
function readAttemptSeatPlan(value: unknown): SeatPlanProps | null {
  if (value === null) {
    return null;
  }
  const parsed = SeatPlan.create(deepCopyPlainData(value));
  if (!parsed.success || parsed.value === undefined) {
    malformed();
  }
  return parsed.value.toJSON();
}

const REFRESH_REF_PATTERN = /^[0-9a-f]{64}$/;

/** The plan refresh block: null, or a copy whose refs are 64 hex characters and whose `from` parses as a plan. */
function readAttemptSeatPlanRefresh(value: unknown): AttemptSeatPlanRefreshRecord | null {
  if (value === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(value);
  if (
    snap === null ||
    Object.keys(snap).length !== 4 ||
    typeof snap.refreshedAtIso !== 'string' ||
    snap.refreshedAtIso.length === 0 ||
    typeof snap.fromRef !== 'string' ||
    !REFRESH_REF_PATTERN.test(snap.fromRef) ||
    typeof snap.toRef !== 'string' ||
    !REFRESH_REF_PATTERN.test(snap.toRef)
  ) {
    malformed();
  }
  const from = readAttemptSeatPlan(snap.from);
  if (from === null) {
    malformed();
  }
  return { refreshedAtIso: snap.refreshedAtIso, fromRef: snap.fromRef, toRef: snap.toRef, from };
}

/** The optional attempt fields that are only included when present on the input. */
interface AttemptOptionalFields {
  resumedFromHead?: string;
  dispatchRevision?: number;
  seatOverride?: AttemptSeatOverrideRecord | null;
  usage?: AttemptUsageRecord | null;
  agyRunUsage?: AgyRunUsageRecord;
  agyGuardChecks?: readonly AgyGuardCheckRecord[];
  seatPlan?: SeatPlanProps | null;
  seatPlanRefresh?: AttemptSeatPlanRefreshRecord | null;
  seatSelection?: AttemptSeatSelectionRecord | null;
  stopReason?: StopReasonValue;
  reviewerSeat?: string | null;
  dispatchedTimeLimitSeconds?: number;
  adoptedHeadCommit?: string;
  ownerDecisionReferences?: readonly string[];
  fanOutRole?: AttemptFanOutRole;
  fanOutBranch?: string;
  handoff?: AttemptHandoffRecord | null;
  laneFolder?: LaneFolderRecord;
}

function readOptionalNonNegativeSafeInt(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    malformed();
  }
  return value as number;
}

function readOptionalPositiveSafeInt(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    malformed();
  }
  return value as number;
}

function assignAttemptNumberFields(snap: Record<string, unknown>): AttemptOptionalFields {
  const out: AttemptOptionalFields = {};
  const dispatchRevision = readOptionalNonNegativeSafeInt(snap.dispatchRevision);
  if (dispatchRevision !== undefined) {
    out.dispatchRevision = dispatchRevision;
  }
  const dispatchedTimeLimitSeconds = readOptionalPositiveSafeInt(snap.dispatchedTimeLimitSeconds);
  if (dispatchedTimeLimitSeconds !== undefined) {
    out.dispatchedTimeLimitSeconds = dispatchedTimeLimitSeconds;
  }
  return out;
}

function assignAttemptRecordFields(snap: Record<string, unknown>): AttemptOptionalFields {
  const out: AttemptOptionalFields = {};
  if (snap.seatOverride !== undefined) {
    out.seatOverride = readAttemptSeatOverride(snap.seatOverride);
  }
  if (snap.usage !== undefined) {
    out.usage = readAttemptUsage(snap.usage);
  }
  const agyRunUsage = readAgyRunUsage(snap.agyRunUsage);
  if (agyRunUsage !== undefined) {
    out.agyRunUsage = agyRunUsage;
  }
  Object.assign(out, agyGuardChecksField(snap.agyGuardChecks));
  if (snap.seatSelection !== undefined) {
    out.seatSelection = readAttemptSeatSelection(snap.seatSelection);
  }
  if (snap.seatPlan !== undefined) {
    out.seatPlan = readAttemptSeatPlan(snap.seatPlan);
  }
  if (snap.seatPlanRefresh !== undefined) {
    out.seatPlanRefresh = readAttemptSeatPlanRefresh(snap.seatPlanRefresh);
  }
  if (Object.hasOwn(snap, 'laneFolder')) {
    out.laneFolder = readLaneFolder(snap.laneFolder);
  }
  if (snap.handoff !== undefined) {
    const handoffRead = readAttemptHandoff(snap.handoff);
    if (handoffRead.kind === 'valid') {
      out.handoff = handoffRead.handoff;
    } else if (handoffRead.kind === 'empty') {
      out.handoff = null;
    } else {
      // `invalid` (the impossible `absent` cannot occur here too): a present
      // bad value is a refusal, never omitted and never stored as null.
      malformed();
    }
  }
  return out;
}

function readOptionalStopReason(value: unknown): StopReasonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    malformed();
  }
  return parseStopReason(value);
}

function readOptionalReviewerSeat(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== null && typeof value !== 'string') {
    malformed();
  }
  return value as string | null;
}

function assignAttemptScalarFields(snap: Record<string, unknown>): AttemptOptionalFields {
  const out: AttemptOptionalFields = {};
  if (Object.hasOwn(snap, 'resumedFromHead')) {
    out.resumedFromHead = readResumedFromHead(snap);
  }
  const stopReason = readOptionalStopReason(snap.stopReason);
  if (stopReason !== undefined) {
    out.stopReason = stopReason;
  }
  const reviewerSeat = readOptionalReviewerSeat(snap.reviewerSeat);
  if (reviewerSeat !== undefined) {
    out.reviewerSeat = reviewerSeat;
  }
  const adoptedHeadCommit = readOptionalString(snap, 'adoptedHeadCommit');
  if (adoptedHeadCommit !== undefined) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(adoptedHeadCommit)) {
      malformed();
    }
    out.adoptedHeadCommit = adoptedHeadCommit;
  }
  if (snap.ownerDecisionReferences !== undefined) {
    out.ownerDecisionReferences = copyNonEmptyStringArray(snap.ownerDecisionReferences);
  }
  if (snap.fanOutRole !== undefined) {
    const fanOutRole = parseAttemptFanOutRole(snap.fanOutRole);
    if (fanOutRole === undefined) {
      malformed();
    }
    out.fanOutRole = fanOutRole;
  }
  const fanOutBranch = readOptionalString(snap, 'fanOutBranch');
  if (fanOutBranch !== undefined) {
    if (out.fanOutRole === undefined || !isSafeLaneBranchName(fanOutBranch)) {
      malformed();
    }
    out.fanOutBranch = fanOutBranch;
  }
  return out;
}

function assignOptionalAttemptFields(snap: Record<string, unknown>): AttemptOptionalFields {
  return {
    ...assignAttemptNumberFields(snap),
    ...assignAttemptRecordFields(snap),
    ...assignAttemptScalarFields(snap),
  };
}

export interface ReadAttemptRecordOptions extends ReadRecordSchemaOptions {
  /** A trusted Proxy detector (production: `types.isProxy`); supply it for untrusted input. */
  readonly isProxy?: IsProxy;
}

/**
 * One deep copy of untrusted input. The kernel asks the detector about each
 * value before any reflection touches it, so a Proxy at any depth is refused
 * without running a trap.
 */
function snapshotUntrustedAttempt(input: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  const snapshot = snapshotPlainData(input, isProxy);
  return snapshot.ok && isPlainRecordObject(snapshot.value) ? snapshot.value : null;
}

function hasReservedOwnKey(snap: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(snap, '__proto__') ||
    Object.hasOwn(snap, 'constructor') ||
    Object.hasOwn(snap, 'prototype')
  );
}

/**
 * Read and validate an attempt record. All nested objects and arrays on the
 * result are fresh copies.
 *
 * Without `isProxy`, the `schemaVersion` contract runs on the input first and
 * a version failure is returned before any body check. With `isProxy`, the
 * input is copied once and everything, `schemaVersion` included, is read from
 * that copy: input the copy refuses is `'malformed'` whatever version it
 * names, and a version failure is still returned before any field check.
 */
export function readAttemptRecord(input: unknown, options?: ReadAttemptRecordOptions): VersionedRecordRead<AttemptRecord> {
  try {
    const isProxy = options?.isProxy;
    const source = typeof isProxy === 'function' ? snapshotUntrustedAttempt(input, isProxy) : input;
    const versionRead = readRecordSchemaVersion(source, options?.currentVersion ?? ATTEMPT_RECORD_SCHEMA_VERSION);
    if (!versionRead.ok) {
      return { ok: false, reason: versionRead.reason };
    }
    const snap = snapshotPlainDataRecord(source);
    if (snap === null || hasReservedOwnKey(snap)) {
      return { ok: false, reason: 'malformed' };
    }
    readAttemptIdentity(snap);
    const runner = readAttemptRunnerField(snap);
    const record: AttemptRecord = {
      id: snap.id as string,
      workOrderId: snap.workOrderId as string,
      kind: snap.kind as AttemptKind,
      fixNumber: snap.fixNumber as number,
      priorAttemptId: snap.priorAttemptId as string | null,
      worktreePath: snap.worktreePath as string,
      baseCommit: snap.baseCommit as string,
      state: snap.state as AttemptStateValue,
      revision: readRevision(snap),
      outcome: snap.outcome as AttemptRecord['outcome'],
      briefDigest: snap.briefDigest as string | null,
      briefPackagePath: snap.briefPackagePath as string | null,
      sessionId: snap.sessionId as string | null,
      completionReceipt: readAttemptCompletionReceipt(snap.completionReceipt),
      artifacts: readAttemptArtifacts(snap.artifacts),
      createdAtIso: snap.createdAtIso as string,
      updatedAtIso: snap.updatedAtIso as string,
      schemaVersion: versionRead.schemaVersion,
      ...(runner === undefined ? {} : { runner }),
      ...assignOptionalAttemptFields(snap),
    };
    Attempt.fromRecord(record);
    return { ok: true, record: Object.freeze(record) };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

function readReleasedAtIso(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    malformed();
  }
  return value;
}

function readNullableTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function readReservationTransport(value: unknown): 'local' | 'ssh' | null {
  if (value === 'local' || value === 'ssh') {
    return value;
  }
  return null;
}

function readReservationPort(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Read and validate a capacity-reservation record. Host fields are
 * null-normalizations (never `'malformed'`); the record's own invariants
 * are enforced through `CapacityReservation.fromRecord`.
 */
export function readCapacityReservationRecord(
  input: unknown,
  options?: ReadRecordSchemaOptions,
): VersionedRecordRead<CapacityReservationRecord> {
  try {
    const versionRead = readRecordSchemaVersion(input, options?.currentVersion ?? CAPACITY_RESERVATION_SCHEMA_VERSION);
    if (!versionRead.ok) {
      return { ok: false, reason: versionRead.reason };
    }
    const snap = snapshotPlainDataRecord(input);
    if (snap === null) {
      return { ok: false, reason: 'malformed' };
    }
    const id = readRecordId(snap);
    const attemptId = requiredString(snap, 'attemptId');
    const hostId = requiredString(snap, 'hostId');
    const reservedAtIso = requiredString(snap, 'reservedAtIso');
    const slotIndex = snap.slotIndex;
    if (!Number.isSafeInteger(slotIndex) || (slotIndex as number) < 0) {
      return { ok: false, reason: 'malformed' };
    }
    if (typeof snap.held !== 'boolean') {
      return { ok: false, reason: 'malformed' };
    }
    const releasedAtIso = readReleasedAtIso(snap.releasedAtIso);
    if (snap.held === true && releasedAtIso !== null) {
      return { ok: false, reason: 'malformed' };
    }
    const record: CapacityReservationRecord = {
      id,
      attemptId,
      hostId,
      slotIndex: slotIndex as number,
      held: snap.held as boolean,
      seatTool: parseSeatTool(snap.seatTool) ?? null,
      hostName: readNullableTrimmedString(snap.hostName),
      hostKind: parseSeatTool(snap.hostKind) ?? null,
      transport: readReservationTransport(snap.transport),
      sshAlias: readNullableTrimmedString(snap.sshAlias),
      port: readReservationPort(snap.port),
      worktreePath: readNullableTrimmedString(snap.worktreePath),
      reservedAtIso,
      releasedAtIso,
      schemaVersion: versionRead.schemaVersion,
    };
    CapacityReservation.fromRecord(record);
    return { ok: true, record: Object.freeze(record) };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

function nullableNormalizedToNull(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    malformed();
  }
  return value;
}

/** The optional action-journal fields that are only included when present. */
interface JournalOptionalFields {
  stopReason?: StopReasonValue;
  observedSessionIds?: readonly string[];
  agyGuardChecks?: readonly AgyGuardCheckRecord[];
  authorizedBy?: string;
  pullRequest?: ActionJournalPullRequestRef;
}

function applyJournalOptionalFields(snap: Record<string, unknown>): JournalOptionalFields {
  const out: JournalOptionalFields = {};
  const stopReason = readOptionalStopReason(snap.stopReason);
  if (stopReason !== undefined) {
    out.stopReason = stopReason;
  }
  if (snap.observedSessionIds !== undefined) {
    out.observedSessionIds = copyStringArray(snap.observedSessionIds);
  }
  Object.assign(out, agyGuardChecksField(snap.agyGuardChecks));
  if (snap.authorizedBy !== undefined) {
    out.authorizedBy = requiredString(snap, 'authorizedBy');
  }
  // The typed pull-request reference (WB5b): a value on a non-`forge` entry,
  // a getter, a sparse array, an extra key, or a malformed repository or
  // number is malformed; a valid value is copied into a fresh frozen object.
  const pullRequest = readJournalPullRequestRef(snap.action as ActionJournalEntryRecord['action'], snap.pullRequest);
  if (pullRequest.kind === 'invalid') {
    malformed();
  }
  if (pullRequest.kind === 'valid') {
    out.pullRequest = pullRequest.ref;
  }
  return out;
}

function isDeclaredJournalAction(action: unknown): action is ActionJournalEntryRecord['action'] {
  return (
    action === 'dispatch' ||
    action === 'reconcile' ||
    action === 'stop' ||
    action === 'collect' ||
    action === 'forge' ||
    action === 'accept' ||
    action === 'release-held' ||
    action === 'work-order-expired' ||
    action === 'capacity-change' ||
    action === 'job-lease'
  );
}

function isDeclaredJournalStatus(status: unknown): status is ActionJournalEntryRecord['status'] {
  return status === 'intent-recorded' || status === 'completed' || status === 'ambiguous' || status === 'uncertain' || status === 'refused';
}

/**
 * Read and validate an action-journal entry. Required identity fields must be
 * present; optional body fields are kept only when present on the input.
 */
export function readActionJournalEntryRecord(
  input: unknown,
  options?: ReadRecordSchemaOptions,
): VersionedRecordRead<ActionJournalEntryRecord> {
  try {
    const versionRead = readRecordSchemaVersion(input, options?.currentVersion ?? ACTION_JOURNAL_ENTRY_SCHEMA_VERSION);
    if (!versionRead.ok) {
      return { ok: false, reason: versionRead.reason };
    }
    const snap = snapshotPlainDataRecord(input);
    if (snap === null) {
      return { ok: false, reason: 'malformed' };
    }
    const id = readRecordId(snap);
    const attemptId = requiredString(snap, 'attemptId');
    const workOrderId = requiredString(snap, 'workOrderId');
    const baseCommit = requiredString(snap, 'baseCommit');
    const recordedAtIso = requiredString(snap, 'recordedAtIso');
    if (!isDeclaredJournalAction(snap.action)) {
      return { ok: false, reason: 'malformed' };
    }
    if (!isDeclaredJournalStatus(snap.status)) {
      return { ok: false, reason: 'malformed' };
    }
    const record: ActionJournalEntryRecord = {
      id,
      attemptId,
      workOrderId,
      action: snap.action,
      baseCommit,
      recordedAtIso,
      status: snap.status,
      sessionId: nullableNormalizedToNull(snap.sessionId),
      detail: nullableNormalizedToNull(snap.detail),
      schemaVersion: versionRead.schemaVersion,
      ...applyJournalOptionalFields(snap),
    };
    ActionJournalEntry.fromRecord(record);
    return { ok: true, record: Object.freeze(record) };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

/**
 * The lifecycle operation record (LCY2A23): one durable record per
 * installation/conductor/train lifecycle operation — a drain, a forced stop,
 * a start or a recovery — carrying the steps attempted and their results. The
 * reader and the transitions are pure: they never throw, never echo a value
 * and never read a clock. Untrusted input is read once through the shared
 * snapshot, so no getter, no array hole and no Proxy trap — transparent or
 * throwing — ever runs.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import {
  readBoundedDenseArray,
  readPlainRecordWithOptionalKeys,
} from './plain-record-reads.js';

/** The record version this reader accepts. */
export const LIFECYCLE_OPERATION_RECORD_VERSION = 1 as const;

/** Hard cap on how many steps one operation record may carry. */
export const MAX_LIFECYCLE_OPERATION_STEPS = 256;

/** Hard cap on how many operation records one journal may carry. */
export const MAX_LIFECYCLE_OPERATIONS = 1000;

/** What the operation does. */
export const LIFECYCLE_OPERATION_KINDS = [
  'drain',
  'stop-force',
  'start',
  'recover',
] as const;

export type LifecycleOperationKind = (typeof LIFECYCLE_OPERATION_KINDS)[number];

/** Where the operation stands. */
export const LIFECYCLE_OPERATION_STATUSES = [
  'started',
  'completed',
  'abandoned',
] as const;

export type LifecycleOperationStatus = (typeof LIFECYCLE_OPERATION_STATUSES)[number];

/** What the operation acts on: the installation, a conductor, a train, or a named host or container. */
export type LifecycleScope =
  | 'installation'
  | 'conductor'
  | 'train'
  | `host:${string}`
  | `container:${string}`;

const SCOPE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const OPERATION_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const STEP_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/;

const MAX_REASON_LENGTH = 256;

/** True when `value` carries an ASCII control character (C0 range or DEL). */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** True for the three fixed scopes and for `host:<name>` / `container:<name>` with a bounded name. */
export function isLifecycleScope(value: unknown): value is LifecycleScope {
  if (value === 'installation' || value === 'conductor' || value === 'train') {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  if (value.startsWith('host:')) {
    return SCOPE_NAME_PATTERN.test(value.slice('host:'.length));
  }
  if (value.startsWith('container:')) {
    return SCOPE_NAME_PATTERN.test(value.slice('container:'.length));
  }
  return false;
}

/** A ULID (Crockford base32, 26 characters, time-prefixed `0`–`7`). */
export function isLifecycleOperationId(value: unknown): value is string {
  return typeof value === 'string' && OPERATION_ID_PATTERN.test(value);
}

/** A trimmed, non-empty string of at most 256 characters without control characters. */
export function isLifecycleReason(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || value.length > MAX_REASON_LENGTH) {
    return false;
  }
  if (value.trim().length === 0) {
    return false;
  }
  if (value !== value.trim()) {
    return false;
  }
  return !hasControlCharacters(value);
}

/** The outcome of one attempted step. */
export interface LifecycleOperationStepResult {
  readonly outcome: 'ok' | 'failed' | 'skipped';
  /** When the result was recorded; a zoned ISO time, normalised with toISOString(). */
  readonly recordedAtIso: string;
  readonly reason?: string;
}

/** One step of the operation: an intent, optionally closed by a result. */
export interface LifecycleOperationStep {
  readonly name: string;
  /** When the step was intended; a zoned ISO time, normalised with toISOString(). */
  readonly intentAtIso: string;
  readonly result?: LifecycleOperationStepResult;
}

/** The lifecycle operation record itself. */
export interface LifecycleOperationRecord {
  readonly version: typeof LIFECYCLE_OPERATION_RECORD_VERSION;
  readonly operationId: string;
  readonly kind: LifecycleOperationKind;
  readonly scope: LifecycleScope;
  readonly reason: string;
  /** When the operation started; a zoned ISO time, normalised with toISOString(). */
  readonly startedAtIso: string;
  readonly deadlineAtIso?: string;
  readonly steps: readonly LifecycleOperationStep[];
  readonly status: LifecycleOperationStatus;
}

export type LifecycleOperationRead =
  | { readonly ok: true; readonly record: LifecycleOperationRecord }
  | { readonly ok: false; readonly error: string };

const OPERATION_REQUIRED_KEYS: readonly string[] = [
  'version',
  'operationId',
  'kind',
  'scope',
  'reason',
  'startedAtIso',
  'steps',
  'status',
];

const OPERATION_OPTIONAL_KEYS: readonly string[] = ['deadlineAtIso'];

const STEP_REQUIRED_KEYS: readonly string[] = ['name', 'intentAtIso'];

const STEP_OPTIONAL_KEYS: readonly string[] = ['result'];

const STEP_RESULT_REQUIRED_KEYS: readonly string[] = ['outcome', 'recordedAtIso'];

const STEP_RESULT_OPTIONAL_KEYS: readonly string[] = ['reason'];

const STEP_RESULT_OUTCOMES: readonly string[] = ['ok', 'failed', 'skipped'];

function isLifecycleOperationKind(value: unknown): value is LifecycleOperationKind {
  return (LIFECYCLE_OPERATION_KINDS as readonly unknown[]).includes(value);
}

function isLifecycleOperationStatus(value: unknown): value is LifecycleOperationStatus {
  return (LIFECYCLE_OPERATION_STATUSES as readonly unknown[]).includes(value);
}

/**
 * Read one step result from an already snapshotted value. Either the typed
 * result or a fixed error string; the caller maps the string to its refusal.
 */
function readStepResultFromSnapshot(value: unknown): LifecycleOperationStepResult | string {
  const raw = readPlainRecordWithOptionalKeys(
    value,
    STEP_RESULT_REQUIRED_KEYS,
    STEP_RESULT_OPTIONAL_KEYS,
  );
  if (raw === null) {
    return 'LifecycleOperation step result must be a record with exactly outcome, recordedAtIso and optional reason';
  }
  if (!STEP_RESULT_OUTCOMES.includes(raw['outcome'] as string)) {
    return 'LifecycleOperation step result outcome must be ok, failed or skipped';
  }
  if (!isZonedIsoDateTime(raw['recordedAtIso'])) {
    return 'LifecycleOperation step result recordedAtIso must be an ISO-8601 time with a zone';
  }
  if (raw['reason'] !== undefined && !isLifecycleReason(raw['reason'])) {
    return 'LifecycleOperation step result reason must be a trimmed non-empty string of at most 256 characters without control characters';
  }
  const outcome = raw['outcome'] as LifecycleOperationStepResult['outcome'];
  const recordedAtIso = raw['recordedAtIso'] as string;
  if (raw['reason'] === undefined) {
    return { outcome, recordedAtIso };
  }
  return { outcome, recordedAtIso, reason: raw['reason'] as string };
}

/**
 * Read one step from an already snapshotted value. Either the typed step or a
 * fixed error string.
 */
function readStepFromSnapshot(value: unknown): LifecycleOperationStep | string {
  const raw = readPlainRecordWithOptionalKeys(value, STEP_REQUIRED_KEYS, STEP_OPTIONAL_KEYS);
  if (raw === null) {
    return 'LifecycleOperation step must be a record with exactly name, intentAtIso and optional result';
  }
  if (typeof raw['name'] !== 'string' || !STEP_NAME_PATTERN.test(raw['name'])) {
    return 'LifecycleOperation step name must be a lowercase dotted or dashed name of at most 128 characters starting with a letter';
  }
  if (!isZonedIsoDateTime(raw['intentAtIso'])) {
    return 'LifecycleOperation step intentAtIso must be an ISO-8601 time with a zone';
  }
  if (raw['result'] === undefined) {
    return { name: raw['name'], intentAtIso: raw['intentAtIso'] };
  }
  const result = readStepResultFromSnapshot(raw['result']);
  if (typeof result === 'string') {
    return result;
  }
  return { name: raw['name'], intentAtIso: raw['intentAtIso'], result };
}

/**
 * Never throws, never echoes: the FIRST operation on `input` is the shared
 * snapshot with the injected detector, so a Proxy — transparent or throwing —
 * is refused as `untrusted-input` before any reflection runs and with zero
 * trap calls at any depth. Only the snapshot value is then validated with the
 * descriptor-based readers: exactly the record keys (extra and missing keys
 * are refused), version 1, a ULID `operationId`, a known `kind`, a valid
 * `scope`, a bounded `reason`, zoned calendar-valid ISO times, a known
 * `status`, and a dense `steps` array of at most `MAX_LIFECYCLE_OPERATION_STEPS`
 * steps without a repeated step name. Cost: `snapshotPlainData`'s default
 * limits bound the work.
 */
export function readLifecycleOperationRecord(
  input: unknown,
  isProxy: IsProxy,
): LifecycleOperationRead {
  try {
    const snap = snapshotPlainData(input, isProxy);
    if (!snap.ok) {
      return { ok: false, error: 'untrusted-input' };
    }
    const raw = readPlainRecordWithOptionalKeys(
      snap.value,
      OPERATION_REQUIRED_KEYS,
      OPERATION_OPTIONAL_KEYS,
    );
    if (raw === null) {
      return {
        ok: false,
        error:
          'LifecycleOperation must be a record with exactly version, operationId, kind, scope, reason, startedAtIso, optional deadlineAtIso, steps and status',
      };
    }
    if (raw['version'] !== LIFECYCLE_OPERATION_RECORD_VERSION) {
      return { ok: false, error: 'LifecycleOperation version must be 1' };
    }
    if (!isLifecycleOperationId(raw['operationId'])) {
      return { ok: false, error: 'LifecycleOperation operationId must be a ULID' };
    }
    if (!isLifecycleOperationKind(raw['kind'])) {
      return {
        ok: false,
        error: 'LifecycleOperation kind must be one of drain, stop-force, start, recover',
      };
    }
    if (!isLifecycleScope(raw['scope'])) {
      return {
        ok: false,
        error:
          'LifecycleOperation scope must be installation, conductor, train, host:<name> or container:<name>',
      };
    }
    if (!isLifecycleReason(raw['reason'])) {
      return {
        ok: false,
        error:
          'LifecycleOperation reason must be a trimmed non-empty string of at most 256 characters without control characters',
      };
    }
    if (!isZonedIsoDateTime(raw['startedAtIso'])) {
      return { ok: false, error: 'LifecycleOperation startedAtIso must be an ISO-8601 time with a zone' };
    }
    if (raw['deadlineAtIso'] !== undefined && !isZonedIsoDateTime(raw['deadlineAtIso'])) {
      return { ok: false, error: 'LifecycleOperation deadlineAtIso must be an ISO-8601 time with a zone' };
    }
    if (!isLifecycleOperationStatus(raw['status'])) {
      return {
        ok: false,
        error: 'LifecycleOperation status must be one of started, completed, abandoned',
      };
    }
    const boundedSteps = readBoundedDenseArray(raw['steps'], MAX_LIFECYCLE_OPERATION_STEPS);
    if (boundedSteps === null) {
      return {
        ok: false,
        error: 'LifecycleOperation steps must be a dense array of at most 256 steps',
      };
    }
    const seenStepNames = new Set<string>();
    const steps: LifecycleOperationStep[] = [];
    for (const rawStep of boundedSteps.array) {
      const step = readStepFromSnapshot(rawStep);
      if (typeof step === 'string') {
        return { ok: false, error: step };
      }
      if (seenStepNames.has(step.name)) {
        return { ok: false, error: 'LifecycleOperation steps must not repeat a step name' };
      }
      seenStepNames.add(step.name);
      steps.push(step);
    }
    const record: LifecycleOperationRecord = {
      version: LIFECYCLE_OPERATION_RECORD_VERSION,
      operationId: raw['operationId'] as string,
      kind: raw['kind'],
      scope: raw['scope'],
      reason: raw['reason'] as string,
      startedAtIso: raw['startedAtIso'] as string,
      ...(raw['deadlineAtIso'] === undefined
        ? {}
        : { deadlineAtIso: raw['deadlineAtIso'] as string }),
      steps,
      status: raw['status'],
    };
    return { ok: true, record };
  } catch {
    return { ok: false, error: 'LifecycleOperation input could not be read' };
  }
}

/** Why a transition refused. Every reason is a fixed string, never an echoed value. */
export type LifecycleOperationTransitionRefusal =
  | 'operation-not-active'
  | 'invalid-input'
  | 'step-already-pending'
  | 'step-budget-exceeded'
  | 'step-not-found'
  | 'operation-already-abandoned'
  | 'operation-already-completed';

/** The typed outcome of a pure transition: the (possibly updated) record, or a refusal. */
export type LifecycleOperationTransitionResult =
  | {
      readonly ok: true;
      readonly operation: LifecycleOperationRecord;
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly reason: LifecycleOperationTransitionRefusal };

function transitionRefusal(
  reason: LifecycleOperationTransitionRefusal,
): LifecycleOperationTransitionResult {
  return { ok: false, reason };
}

/**
 * Record a step intent on a started operation. A step that already completed
 * replays as a no-op keyed by its name; a step still pending is refused;
 * adding beyond the step budget is refused. Pure: a changed outcome returns a
 * new record and never mutates `op`.
 */
export function recordIntent(
  op: LifecycleOperationRecord,
  stepName: string,
  intentAtIso: string,
): LifecycleOperationTransitionResult {
  if (op.status !== 'started') {
    return transitionRefusal('operation-not-active');
  }
  if (typeof stepName !== 'string' || !STEP_NAME_PATTERN.test(stepName)) {
    return transitionRefusal('invalid-input');
  }
  if (!isZonedIsoDateTime(intentAtIso)) {
    return transitionRefusal('invalid-input');
  }
  for (const step of op.steps) {
    if (step.name !== stepName) {
      continue;
    }
    if (step.result !== undefined) {
      return { ok: true, operation: op, changed: false };
    }
    return transitionRefusal('step-already-pending');
  }
  if (op.steps.length >= MAX_LIFECYCLE_OPERATION_STEPS) {
    return transitionRefusal('step-budget-exceeded');
  }
  return {
    ok: true,
    operation: { ...op, steps: [...op.steps, { name: stepName, intentAtIso }] },
    changed: true,
  };
}

/**
 * Record a step result on a started operation. The result argument is
 * untrusted: the FIRST operation on it is the shared snapshot with the
 * injected detector, and every later read and the stored result come from
 * that snapshot, never from the original argument — so a Proxy whose `get`
 * trap throws is the typed refusal, never an escaping exception, and
 * mutating the argument afterwards cannot change the stored result. A step
 * that already completed replays as a no-op keyed by its name. Pure: a
 * changed outcome returns a new record and never mutates `op`.
 */
export function recordResult(
  op: LifecycleOperationRecord,
  stepName: string,
  result: unknown,
  isProxy: IsProxy,
): LifecycleOperationTransitionResult {
  if (op.status !== 'started') {
    return transitionRefusal('operation-not-active');
  }
  const snap = snapshotPlainData(result, isProxy);
  if (!snap.ok) {
    return transitionRefusal('invalid-input');
  }
  const validated = readStepResultFromSnapshot(snap.value);
  if (typeof validated === 'string') {
    return transitionRefusal('invalid-input');
  }
  if (typeof stepName !== 'string' || !STEP_NAME_PATTERN.test(stepName)) {
    return transitionRefusal('invalid-input');
  }
  const target = op.steps.find((step) => step.name === stepName);
  if (target === undefined) {
    return transitionRefusal('step-not-found');
  }
  if (target.result !== undefined) {
    return { ok: true, operation: op, changed: false };
  }
  return {
    ok: true,
    operation: {
      ...op,
      steps: op.steps.map((step) =>
        step === target ? { ...step, result: validated } : step,
      ),
    },
    changed: true,
  };
}

/** Complete a started operation. Completing twice is a no-op; a completed operation is never abandoned. */
export function complete(op: LifecycleOperationRecord): LifecycleOperationTransitionResult {
  if (op.status === 'completed') {
    return { ok: true, operation: op, changed: false };
  }
  if (op.status === 'abandoned') {
    return transitionRefusal('operation-already-abandoned');
  }
  return { ok: true, operation: { ...op, status: 'completed' }, changed: true };
}

/** Abandon a started operation. Abandoning twice is a no-op; an abandoned operation is never completed. */
export function abandon(op: LifecycleOperationRecord): LifecycleOperationTransitionResult {
  if (op.status === 'abandoned') {
    return { ok: true, operation: op, changed: false };
  }
  if (op.status === 'completed') {
    return transitionRefusal('operation-already-completed');
  }
  return { ok: true, operation: { ...op, status: 'abandoned' }, changed: true };
}

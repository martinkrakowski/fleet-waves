/**
 * The lifecycle operation record (drain, force stop, start, recover): one
 * record per operation that lists the ordered steps the operation took, each
 * with the intent written before the step ran and the result written after.
 * The reader and the transitions are pure: they never throw, never echo an
 * input value and never read a clock. Untrusted input is snapshotted first
 * with `snapshotPlainData` (the Proxy detector is injected, because domain code
 * cannot import `node:util`), so a Proxy at any depth is refused before any
 * reflection reaches it and every later read is of the frozen snapshot.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import { readBoundedDenseArray, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';

export const LIFECYCLE_OPERATION_RECORD_VERSION = 1 as const;
export const MAX_LIFECYCLE_OPERATION_STEPS = 256;
export const MAX_LIFECYCLE_OPERATIONS = 1000;

export const LIFECYCLE_OPERATION_KINDS = ['drain', 'stop-force', 'start', 'recover'] as const;
export type LifecycleOperationKind = (typeof LIFECYCLE_OPERATION_KINDS)[number];

export const LIFECYCLE_OPERATION_STATUSES = ['started', 'completed', 'abandoned'] as const;
export type LifecycleOperationStatus = (typeof LIFECYCLE_OPERATION_STATUSES)[number];

export type LifecycleScope = 'installation' | 'conductor' | 'train' | `host:${string}` | `container:${string}`;

const SCOPE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const OPERATION_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const STEP_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/;
// eslint-disable-next-line no-control-regex -- the check is for control characters
const CONTROL_CHARACTER_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_REASON_LENGTH = 256;

const STEP_OUTCOMES = ['ok', 'failed', 'skipped'] as const;
export type LifecycleOperationStepOutcome = (typeof STEP_OUTCOMES)[number];

/** `installation`, `conductor`, `train`, or `host:<name>` / `container:<name>`. */
export function isLifecycleScope(value: unknown): value is LifecycleScope {
  if (typeof value !== 'string') {
    return false;
  }
  if (value === 'installation' || value === 'conductor' || value === 'train') {
    return true;
  }
  if (value.startsWith('host:')) {
    return SCOPE_NAME_PATTERN.test(value.slice('host:'.length));
  }
  if (value.startsWith('container:')) {
    return SCOPE_NAME_PATTERN.test(value.slice('container:'.length));
  }
  return false;
}

/** A ULID: 26 Crockford base32 characters, the first at most 7. */
export function isLifecycleOperationId(value: unknown): value is string {
  return typeof value === 'string' && OPERATION_ID_PATTERN.test(value);
}

/** A trimmed, 1..256 character string with no ASCII control character. */
export function isLifecycleReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_REASON_LENGTH &&
    value.trim() === value &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

export function isLifecycleStepName(value: unknown): value is string {
  return typeof value === 'string' && STEP_NAME_PATTERN.test(value);
}

export interface LifecycleOperationStepResult {
  readonly outcome: LifecycleOperationStepOutcome;
  readonly recordedAtIso: string;
  readonly reason?: string;
}

export interface LifecycleOperationStep {
  readonly name: string;
  readonly intentAtIso: string;
  readonly result?: LifecycleOperationStepResult;
}

export interface LifecycleOperationRecord {
  readonly version: typeof LIFECYCLE_OPERATION_RECORD_VERSION;
  readonly operationId: string;
  readonly kind: LifecycleOperationKind;
  readonly scope: LifecycleScope;
  readonly reason: string;
  readonly startedAtIso: string;
  readonly deadlineAtIso?: string;
  readonly steps: readonly LifecycleOperationStep[];
  readonly status: LifecycleOperationStatus;
}

export type LifecycleOperationReadError = 'untrusted-input' | 'invalid-record';

export type LifecycleOperationRead =
  | { readonly ok: true; readonly record: LifecycleOperationRecord }
  | { readonly ok: false; readonly error: LifecycleOperationReadError };

const RECORD_REQUIRED_KEYS: readonly string[] = [
  'version',
  'operationId',
  'kind',
  'scope',
  'reason',
  'startedAtIso',
  'steps',
  'status',
];
const RECORD_OPTIONAL_KEYS: readonly string[] = ['deadlineAtIso'];
const STEP_REQUIRED_KEYS: readonly string[] = ['name', 'intentAtIso'];
const STEP_OPTIONAL_KEYS: readonly string[] = ['result'];
const RESULT_REQUIRED_KEYS: readonly string[] = ['outcome', 'recordedAtIso'];
const RESULT_OPTIONAL_KEYS: readonly string[] = ['reason'];

const UNTRUSTED_INPUT: LifecycleOperationRead = Object.freeze({ ok: false, error: 'untrusted-input' });
const INVALID_RECORD: LifecycleOperationRead = Object.freeze({ ok: false, error: 'invalid-record' });

function isOutcome(value: unknown): value is LifecycleOperationStepOutcome {
  return typeof value === 'string' && (STEP_OUTCOMES as readonly string[]).includes(value);
}

function isKind(value: unknown): value is LifecycleOperationKind {
  return typeof value === 'string' && (LIFECYCLE_OPERATION_KINDS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is LifecycleOperationStatus {
  return typeof value === 'string' && (LIFECYCLE_OPERATION_STATUSES as readonly string[]).includes(value);
}

/** Validates a step result already read from a snapshot; a fresh frozen copy, or null. */
function readStepResultFromSnapshot(value: unknown): LifecycleOperationStepResult | null {
  const fields = readPlainRecordWithOptionalKeys(value, RESULT_REQUIRED_KEYS, RESULT_OPTIONAL_KEYS);
  if (fields === null) {
    return null;
  }
  const { outcome, recordedAtIso } = fields;
  if (!isOutcome(outcome) || !isZonedIsoDateTime(recordedAtIso)) {
    return null;
  }
  if (!Object.hasOwn(fields, 'reason')) {
    return Object.freeze({ outcome, recordedAtIso });
  }
  if (!isLifecycleReason(fields.reason)) {
    return null;
  }
  return Object.freeze({ outcome, recordedAtIso, reason: fields.reason });
}

function readStepFromSnapshot(value: unknown): LifecycleOperationStep | null {
  const fields = readPlainRecordWithOptionalKeys(value, STEP_REQUIRED_KEYS, STEP_OPTIONAL_KEYS);
  if (fields === null) {
    return null;
  }
  const { name, intentAtIso } = fields;
  if (!isLifecycleStepName(name) || !isZonedIsoDateTime(intentAtIso)) {
    return null;
  }
  if (!Object.hasOwn(fields, 'result')) {
    return Object.freeze({ name, intentAtIso });
  }
  const result = readStepResultFromSnapshot(fields.result);
  if (result === null) {
    return null;
  }
  return Object.freeze({ name, intentAtIso, result });
}

function readStepsFromSnapshot(value: unknown): readonly LifecycleOperationStep[] | null {
  const dense = readBoundedDenseArray(value, MAX_LIFECYCLE_OPERATION_STEPS);
  if (dense === null) {
    return null;
  }
  const steps: LifecycleOperationStep[] = [];
  const names = new Set<string>();
  for (const item of dense.array) {
    const step = readStepFromSnapshot(item);
    if (step === null || names.has(step.name)) {
      return null;
    }
    names.add(step.name);
    steps.push(step);
  }
  return Object.freeze(steps);
}

/**
 * Never throws, never echoes. The first operation is `snapshotPlainData`: a
 * Proxy at any depth, an accessor, a hole or an over-large structure is
 * `untrusted-input` before any reflection runs. Cost: bounded by the snapshot
 * limits, then O(steps) with steps capped at MAX_LIFECYCLE_OPERATION_STEPS.
 */
export function readLifecycleOperationRecord(input: unknown, isProxy: IsProxy): LifecycleOperationRead {
  try {
    const snapshot = snapshotPlainData(input, isProxy);
    if (!snapshot.ok) {
      return UNTRUSTED_INPUT;
    }
    const fields = readPlainRecordWithOptionalKeys(snapshot.value, RECORD_REQUIRED_KEYS, RECORD_OPTIONAL_KEYS);
    if (fields === null) {
      return INVALID_RECORD;
    }
    const { version, operationId, kind, scope, reason, startedAtIso, status } = fields;
    if (
      version !== LIFECYCLE_OPERATION_RECORD_VERSION ||
      !isLifecycleOperationId(operationId) ||
      !isKind(kind) ||
      !isLifecycleScope(scope) ||
      !isLifecycleReason(reason) ||
      !isZonedIsoDateTime(startedAtIso) ||
      !isStatus(status)
    ) {
      return INVALID_RECORD;
    }
    const steps = readStepsFromSnapshot(fields.steps);
    if (steps === null) {
      return INVALID_RECORD;
    }
    // A record that claims to be completed is terminal for recovery: it may
    // not carry a step without a result, because that would mark an
    // unresolved external action as done.
    if (status === 'completed' && steps.some((step) => step.result === undefined)) {
      return INVALID_RECORD;
    }
    if (!Object.hasOwn(fields, 'deadlineAtIso')) {
      return {
        ok: true,
        record: Object.freeze({
          version: LIFECYCLE_OPERATION_RECORD_VERSION,
          operationId,
          kind,
          scope,
          reason,
          startedAtIso,
          steps,
          status,
        }),
      };
    }
    if (!isZonedIsoDateTime(fields.deadlineAtIso)) {
      return INVALID_RECORD;
    }
    return {
      ok: true,
      record: Object.freeze({
        version: LIFECYCLE_OPERATION_RECORD_VERSION,
        operationId,
        kind,
        scope,
        reason,
        startedAtIso,
        deadlineAtIso: fields.deadlineAtIso,
        steps,
        status,
      }),
    };
  } catch {
    return INVALID_RECORD;
  }
}

export type LifecycleOperationTransitionRefusal =
  | 'operation-not-active'
  | 'invalid-input'
  | 'step-already-pending'
  | 'step-budget-exceeded'
  | 'step-not-found'
  | 'operation-already-abandoned'
  | 'operation-already-completed'
  | 'step-pending';

export type LifecycleOperationTransitionResult =
  | { readonly ok: true; readonly operation: LifecycleOperationRecord; readonly changed: boolean }
  | { readonly ok: false; readonly reason: LifecycleOperationTransitionRefusal };

function refuse(reason: LifecycleOperationTransitionRefusal): LifecycleOperationTransitionResult {
  return { ok: false, reason };
}

function unchanged(operation: LifecycleOperationRecord): LifecycleOperationTransitionResult {
  return { ok: true, operation, changed: false };
}

/** Appends a step intent. A step name that already has a result is a no-op replay. */
export function recordIntent(
  operation: LifecycleOperationRecord,
  stepName: unknown,
  intentAtIso: unknown,
): LifecycleOperationTransitionResult {
  if (operation.status !== 'started') {
    return refuse('operation-not-active');
  }
  if (!isLifecycleStepName(stepName) || !isZonedIsoDateTime(intentAtIso)) {
    return refuse('invalid-input');
  }
  const existing = operation.steps.find((step) => step.name === stepName);
  if (existing !== undefined) {
    return existing.result !== undefined ? unchanged(operation) : refuse('step-already-pending');
  }
  if (operation.steps.length >= MAX_LIFECYCLE_OPERATION_STEPS) {
    return refuse('step-budget-exceeded');
  }
  const step: LifecycleOperationStep = Object.freeze({ name: stepName, intentAtIso });
  return {
    ok: true,
    operation: Object.freeze({ ...operation, steps: Object.freeze([...operation.steps, step]) }),
    changed: true,
  };
}

/**
 * Sets the result of a pending step. `result` is untrusted: it is snapshotted
 * first and only the snapshot is read and stored, so the original object (a
 * Proxy whose `get` trap throws, a getter, a later mutation) is never read.
 */
export function recordResult(
  operation: LifecycleOperationRecord,
  stepName: unknown,
  result: unknown,
  isProxy: IsProxy,
): LifecycleOperationTransitionResult {
  if (operation.status !== 'started') {
    return refuse('operation-not-active');
  }
  let validated: LifecycleOperationStepResult | null = null;
  try {
    const snapshot = snapshotPlainData(result, isProxy);
    if (snapshot.ok) {
      validated = readStepResultFromSnapshot(snapshot.value);
    }
  } catch {
    validated = null;
  }
  if (!isLifecycleStepName(stepName) || validated === null) {
    return refuse('invalid-input');
  }
  const index = operation.steps.findIndex((step) => step.name === stepName);
  if (index < 0) {
    return refuse('step-not-found');
  }
  const current = operation.steps[index] as LifecycleOperationStep;
  if (current.result !== undefined) {
    return unchanged(operation);
  }
  const updated: LifecycleOperationStep = Object.freeze({ ...current, result: validated });
  const steps = operation.steps.map((step, position) => (position === index ? updated : step));
  return { ok: true, operation: Object.freeze({ ...operation, steps: Object.freeze(steps) }), changed: true };
}

export function complete(operation: LifecycleOperationRecord): LifecycleOperationTransitionResult {
  if (operation.status === 'completed') {
    return unchanged(operation);
  }
  if (operation.status === 'abandoned') {
    return refuse('operation-already-abandoned');
  }
  // A completed operation is terminal for recovery: every step must carry a
  // result, otherwise an interrupted external action would be treated as done.
  if (operation.steps.some((step) => step.result === undefined)) {
    return refuse('step-pending');
  }
  return { ok: true, operation: Object.freeze({ ...operation, status: 'completed' }), changed: true };
}

export function abandon(operation: LifecycleOperationRecord): LifecycleOperationTransitionResult {
  if (operation.status === 'abandoned') {
    return unchanged(operation);
  }
  if (operation.status === 'completed') {
    return refuse('operation-already-completed');
  }
  return { ok: true, operation: Object.freeze({ ...operation, status: 'abandoned' }), changed: true };
}

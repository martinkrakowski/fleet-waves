/**
 * The StopWhen rule record: a condition on an external merge that, when it
 * holds, stops either the driver or one run. The reader is pure: it never
 * throws, never runs an accessor, never echoes an input value and requires
 * exact keys at every level.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';
import { snapshotPlainDataRecord } from './plain-record-reads.js';

export const MAX_STOP_WHEN_RECORDS = 500;
export const DEFAULT_STOP_WHEN_CLAIM_TTL_MS = 5 * 60_000;
export const MAX_STOP_WHEN_CLAIM_TTL_MS = 24 * 60 * 60_000;

export type StopWhenTarget =
  | { readonly kind: 'driver' }
  | { readonly kind: 'run'; readonly runId: string };

export interface StopWhenCondition {
  readonly kind: 'pr-merged';
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly pullRequest: number;
}

export type StopWhenState = 'pending' | 'fired' | 'cancelled';

export interface StopWhenRecord {
  readonly version: 1;
  readonly id: string;
  readonly target: StopWhenTarget;
  readonly condition: StopWhenCondition;
  readonly state: StopWhenState;
  readonly createdAtIso: string;
  readonly firedAtIso: string | null;
  readonly claimedAtIso?: string | null;
}

export type StopWhenReadResult =
  | { readonly ok: true; readonly record: StopWhenRecord }
  | { readonly ok: false; readonly reason: string };

const RECORD_KEYS = [
  'version',
  'id',
  'target',
  'condition',
  'state',
  'createdAtIso',
  'firedAtIso',
] as const;
const TARGET_DRIVER_KEYS = ['kind'] as const;
const TARGET_RUN_KEYS = ['kind', 'runId'] as const;
const CONDITION_KEYS = ['kind', 'repository', 'pullRequest'] as const;
const REPOSITORY_KEYS = ['owner', 'repo'] as const;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPOSITORY_PART = /^[A-Za-z0-9_.-]{1,100}$/;

/** Exact enumerable data keys only; null for anything else, including reserved keys and accessors. */
function readExactDataRecord(
  value: unknown,
  expectedKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | null {
  const snapshot = snapshotPlainDataRecord(value);
  if (snapshot === null) {
    return null;
  }
  const keys = Object.keys(snapshot);
  const allowed = [...expectedKeys, ...optionalKeys];
  if (keys.length < expectedKeys.length || keys.length > allowed.length) {
    return null;
  }
  for (const key of keys) {
    if (!allowed.includes(key)) {
      return null;
    }
  }
  for (const key of expectedKeys) {
    if (!Object.hasOwn(snapshot, key)) {
      return null;
    }
  }
  return snapshot;
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value);
}

type TargetRead = { ok: true; target: StopWhenTarget } | { ok: false; reason: string };

function readTarget(raw: unknown): TargetRead {
  const snapshot = snapshotPlainDataRecord(raw);
  if (snapshot === null) {
    return { ok: false, reason: 'StopWhen target must be a plain record' };
  }
  if (snapshot.kind === 'driver') {
    if (readExactDataRecord(raw, TARGET_DRIVER_KEYS) === null) {
      return { ok: false, reason: 'StopWhen driver target must have only kind' };
    }
    return { ok: true, target: { kind: 'driver' } };
  }
  if (snapshot.kind === 'run') {
    const exact = readExactDataRecord(raw, TARGET_RUN_KEYS);
    if (exact === null) {
      return { ok: false, reason: 'StopWhen run target must have only kind and runId' };
    }
    if (!isSafeId(exact.runId)) {
      return { ok: false, reason: 'StopWhen run target runId must be a safe id' };
    }
    return { ok: true, target: { kind: 'run', runId: exact.runId } };
  }
  return { ok: false, reason: 'StopWhen target kind must be driver or run' };
}

function readRepository(
  raw: unknown,
  allowDotRepositoryParts: boolean,
): StopWhenCondition['repository'] | null {
  const exact = readExactDataRecord(raw, REPOSITORY_KEYS);
  if (exact === null) {
    return null;
  }
  if (
    typeof exact.owner !== 'string' ||
    !REPOSITORY_PART.test(exact.owner) ||
    (!allowDotRepositoryParts && (exact.owner === '.' || exact.owner === '..'))
  ) {
    return null;
  }
  if (
    typeof exact.repo !== 'string' ||
    !REPOSITORY_PART.test(exact.repo) ||
    (!allowDotRepositoryParts && (exact.repo === '.' || exact.repo === '..'))
  ) {
    return null;
  }
  return { owner: exact.owner, repo: exact.repo };
}

function readCondition(
  raw: unknown,
  allowDotRepositoryParts: boolean,
): StopWhenCondition | null {
  const exact = readExactDataRecord(raw, CONDITION_KEYS);
  if (exact === null || exact.kind !== 'pr-merged') {
    return null;
  }
  const repository = readRepository(exact.repository, allowDotRepositoryParts);
  if (repository === null) {
    return null;
  }
  if (
    typeof exact.pullRequest !== 'number' ||
    !Number.isSafeInteger(exact.pullRequest) ||
    exact.pullRequest < 1
  ) {
    return null;
  }
  return { kind: 'pr-merged', repository, pullRequest: exact.pullRequest };
}

function isStopWhenState(value: unknown): value is StopWhenState {
  return value === 'pending' || value === 'fired' || value === 'cancelled';
}

function isValidFiredAt(state: StopWhenState, firedAtIso: unknown): boolean {
  return state === 'fired' ? isZonedIsoDateTime(firedAtIso) : firedAtIso === null;
}

/** Never throws: exact keys, valid target and condition, safe id, states and timestamps. */
function readStopWhenRecordWithPolicy(
  raw: unknown,
  allowDotRepositoryParts: boolean,
): StopWhenReadResult {
  try {
    const exact = readExactDataRecord(raw, RECORD_KEYS, ['claimedAtIso']);
    if (exact === null) {
      return {
        ok: false,
        reason: 'StopWhen record must have the seven required fields and only an optional claimedAtIso',
      };
    }
    if (exact.version !== 1) {
      return { ok: false, reason: 'StopWhen version must be 1' };
    }
    if (!isSafeId(exact.id)) {
      return { ok: false, reason: 'StopWhen id must be a safe id' };
    }
    const targetRead = readTarget(exact.target);
    if (!targetRead.ok) {
      return targetRead;
    }
    const condition = readCondition(exact.condition, allowDotRepositoryParts);
    if (condition === null) {
      return { ok: false, reason: 'StopWhen condition is invalid' };
    }
    if (!isStopWhenState(exact.state)) {
      return { ok: false, reason: 'StopWhen state is invalid' };
    }
    if (!isZonedIsoDateTime(exact.createdAtIso)) {
      return { ok: false, reason: 'StopWhen createdAtIso must be a zoned ISO time' };
    }
    if (!isValidFiredAt(exact.state, exact.firedAtIso)) {
      return { ok: false, reason: 'StopWhen firedAtIso does not match state' };
    }
    const hasClaim = Object.hasOwn(exact, 'claimedAtIso');
    if (hasClaim && exact.claimedAtIso !== null && !isZonedIsoDateTime(exact.claimedAtIso)) {
      return { ok: false, reason: 'StopWhen claimedAtIso must be null or a zoned ISO time' };
    }
    return {
      ok: true,
      record: {
        version: 1,
        id: exact.id,
        target: targetRead.target,
        condition,
        state: exact.state,
        createdAtIso: exact.createdAtIso,
        firedAtIso: exact.firedAtIso as string | null,
        ...(hasClaim ? { claimedAtIso: exact.claimedAtIso as string | null } : {}),
      },
    };
  } catch {
    return { ok: false, reason: 'StopWhen input could not be read' };
  }
}

/** Read a rule offered for storage, where dot repository parts are refused. */
export function readStopWhenRecord(raw: unknown): StopWhenReadResult {
  return readStopWhenRecordWithPolicy(raw, false);
}

/** Read a rule already stored, where dot repository parts stay readable. */
export function readStoredStopWhenRecord(raw: unknown): StopWhenReadResult {
  return readStopWhenRecordWithPolicy(raw, true);
}

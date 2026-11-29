/**
 * The KILLALL drill contract (lane KA3a, plan §6 "Live drill"): the pure record
 * shape of the drill record and the board/CLI status derivation. Until a
 * passing drill record matching the current stop path version exists, the
 * report and the board say "stop not drilled"; when it has passed, they say
 * "drilled" with the date and the version it passed on. Pure: no I/O, no
 * clock, never throws, never echoes an input value.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import {
  readRecordSchemaVersion,
  type VersionedRecordRead,
} from './record-schema-version.js';

/** The stored drill record's schema version. */
export const KILLALL_DRILL_RECORD_VERSION = 1 as const;

/** The scenario list a drill may pass; no other scenario exists. */
export const KILLALL_DRILL_SCENARIOS = [
  'partial-failure',
  'late-start',
  'two-clean-sweeps',
  'unreadable-marker',
  'merge-raced-against-marker',
  'lift',
  'notification-delivery',
] as const;
export type KillallDrillScenario = (typeof KILLALL_DRILL_SCENARIOS)[number];

/** The drill record's own bounded limits: a record holds at most 16 scenarios and short strings. */
export const MAX_DRILL_SCENARIOS = 16;
export const MAX_STOP_PATH_VERSION_LENGTH = 128;
export const MAX_DRILL_REASON_LENGTH = 128;
export const KILLALL_DRILL_LIMITS = {
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: MAX_DRILL_SCENARIOS,
  maxNodes: 64,
  maxStringLength: MAX_STOP_PATH_VERSION_LENGTH,
} as const;

/** One drill record: the drill's own result, written only after a run. */
export interface KillallDrillRecord {
  readonly schemaVersion: typeof KILLALL_DRILL_RECORD_VERSION;
  readonly passed: boolean;
  /** When the drill ran; a zoned ISO time. */
  readonly drilledAtIso: string;
  /** The stop path version the drill ran against. */
  readonly stopPathVersion: string;
  /** The scenarios that passed, in declared order. */
  readonly scenariosPassed: readonly KillallDrillScenario[];
  /** The scenario that failed; null when the drill passed. */
  readonly failedScenario: KillallDrillScenario | null;
  /** A bounded reason code when the drill failed; null when it passed. */
  readonly reasonCode: string | null;
}

/** The board/CLI status: "stop not drilled" until a matching passing record exists. */
export type KillallDrillStatus =
  | {
      readonly status: 'stop-not-drilled';
      readonly label: 'stop not drilled';
      readonly reason: 'no-record' | 'unreadable' | 'failed-drill' | 'version-mismatch';
    }
  | {
      readonly status: 'drilled';
      readonly label: 'drilled';
      readonly drilledAtIso: string;
      readonly stopPathVersion: string;
    };

const RECORD_KEYS: readonly string[] = [
  'schemaVersion',
  'passed',
  'drilledAtIso',
  'stopPathVersion',
  'scenariosPassed',
  'failedScenario',
  'reasonCode',
];

/** A bounded, non-empty version label: the stored `stopPathVersion` shape. */
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function isKillallDrillScenario(value: unknown): value is KillallDrillScenario {
  return typeof value === 'string' && (KILLALL_DRILL_SCENARIOS as readonly string[]).includes(value);
}

/**
 * Read one drill record from untrusted input. `isProxy` is a required, trusted
 * detector (production: `types.isProxy`); the input is snapshotted first
 * through `snapshotPlainData` bounded by `KILLALL_DRILL_LIMITS`, so a Proxy,
 * a getter, an array hole, a sparse array and a prototype-polluting key are
 * refused before any property access and no trap or getter ever runs. Cost:
 * one `Reflect.ownKeys` enumeration inside the snapshot plus a linear walk
 * capped by `KILLALL_DRILL_LIMITS`. Never throws, never echoes a value.
 */
export function readKillallDrillRecord(
  input: unknown,
  isProxy: IsProxy,
): VersionedRecordRead<KillallDrillRecord> {
  const snap = snapshotPlainData(input, isProxy, KILLALL_DRILL_LIMITS);
  if (!snap.ok) {
    return { ok: false, reason: 'malformed' };
  }
  const version = readRecordSchemaVersion(snap.value, KILLALL_DRILL_RECORD_VERSION);
  if (!version.ok) {
    return version;
  }
  const record = readRecordFields(snap.value);
  if (record === null) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, record };
}

/** Field validation from the snapshot: exact keys, then each field, then consistency. */
function readRecordFields(value: unknown): KillallDrillRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== RECORD_KEYS.length) {
    return null;
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !RECORD_KEYS.includes(key)) {
      return null;
    }
  }
  const record = value as Record<string, unknown>;
  if (typeof record['passed'] !== 'boolean') {
    return null;
  }
  const drilledAtIso = record['drilledAtIso'];
  if (!isZonedIsoDateTime(drilledAtIso)) {
    return null;
  }
  const stopPathVersion = readBoundedVersion(record['stopPathVersion']);
  if (stopPathVersion === null) {
    return null;
  }
  const scenariosPassed = readScenarioList(record['scenariosPassed']);
  if (scenariosPassed === null) {
    return null;
  }
  const failedScenario = record['failedScenario'];
  if (failedScenario !== null && !isKillallDrillScenario(failedScenario)) {
    return null;
  }
  const reasonCode = readReasonCode(record['reasonCode']);
  if (reasonCode === undefined) {
    return null;
  }
  if (record['passed']) {
    if (failedScenario !== null || reasonCode !== null) {
      return null;
    }
  } else if (failedScenario === null && reasonCode === null) {
    return null;
  }
  return {
    schemaVersion: KILLALL_DRILL_RECORD_VERSION,
    passed: record['passed'],
    drilledAtIso,
    stopPathVersion,
    scenariosPassed,
    failedScenario,
    reasonCode,
  };
}

/** A non-empty bounded string matching `VERSION_PATTERN`; null otherwise. */
function readBoundedVersion(value: unknown): string | null {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    return null;
  }
  return value;
}

/** A bounded reason code, `null` for a passing record, or `undefined` when the value is invalid. */
function readReasonCode(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    return undefined;
  }
  return value;
}

/** A dense array of unique valid scenarios, each once, at most `MAX_DRILL_SCENARIOS`; null otherwise. */
function readScenarioList(value: unknown): readonly KillallDrillScenario[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const scenarios: KillallDrillScenario[] = [];
  for (const entry of value) {
    if (!isKillallDrillScenario(entry) || scenarios.includes(entry)) {
      return null;
    }
    scenarios.push(entry);
  }
  return scenarios;
}

/**
 * The board/CLI status derivation (plan §6): only a passing record whose
 * `stopPathVersion` matches the current stop path version is "drilled"; a
 * missing, unreadable, failed or version-mismatched record is always
 * "stop not drilled", never a guess.
 */
export function deriveKillallDrillStatus(
  record: KillallDrillRecord | null | 'unreadable',
  currentStopPathVersion: string,
): KillallDrillStatus {
  if (record === 'unreadable') {
    return { status: 'stop-not-drilled', label: 'stop not drilled', reason: 'unreadable' };
  }
  if (record === null) {
    return { status: 'stop-not-drilled', label: 'stop not drilled', reason: 'no-record' };
  }
  if (!record.passed) {
    return { status: 'stop-not-drilled', label: 'stop not drilled', reason: 'failed-drill' };
  }
  if (record.stopPathVersion !== currentStopPathVersion) {
    return { status: 'stop-not-drilled', label: 'stop not drilled', reason: 'version-mismatch' };
  }
  return {
    status: 'drilled',
    label: 'drilled',
    drilledAtIso: record.drilledAtIso,
    stopPathVersion: record.stopPathVersion,
  };
}

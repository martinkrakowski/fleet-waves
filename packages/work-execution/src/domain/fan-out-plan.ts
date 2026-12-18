/**
 * Versioned auto-split fan-out plans. The plan is a pure domain fact: it
 * names a chain, its two or three work-order parts and the dependency edges
 * between them. Every reader is total, runs no accessor and never echoes an
 * untrusted value.
 */

import {
  containsSecretShape,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
} from '@fleet/shared';
import { parseChainName } from './chain-records.js';
import { isZonedIsoDateTime } from './conductor-halt.js';
import {
  INITIAL_RECORD_SCHEMA_VERSION,
  readRecordSchemaVersion,
  type ReadRecordSchemaOptions,
  type VersionedRecordRead,
} from './record-schema-version.js';

export const FAN_OUT_PLAN_RECORD_VERSION = 1 as const;
export const FAN_OUT_PLAN_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;
export const FAN_OUT_PLAN_MIN_PARTS = 2 as const;
export const FAN_OUT_PLAN_MAX_PARTS = 3 as const;

/** The bounded plain-data shape of one fan-out plan. */
export const FAN_OUT_PLAN_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: 16,
  maxNodes: 128,
  maxStringLength: 512,
});

export interface FanOutPlanPartRecord {
  readonly partId: string;
  readonly workOrderId: string;
  readonly landsAfter: readonly string[];
}

export interface FanOutPlanRecord {
  readonly version: typeof FAN_OUT_PLAN_RECORD_VERSION;
  readonly schemaVersion: typeof FAN_OUT_PLAN_SCHEMA_VERSION;
  readonly planId: string;
  readonly chainName: string;
  readonly parts: readonly FanOutPlanPartRecord[];
  readonly createdAtIso: string;
}

export type FanOutPlanFailureReason =
  | 'invalid-input'
  | 'invalid-plan-id'
  | 'invalid-chain-name'
  | 'invalid-parts'
  | 'duplicate-part-id'
  | 'duplicate-work-order-id'
  | 'unknown-lands-after'
  | 'cycle'
  | 'invalid-created-at';

export type CreateFanOutPlanResult =
  | { readonly ok: true; readonly record: FanOutPlanRecord }
  | { readonly ok: false; readonly reason: FanOutPlanFailureReason };

interface ParsedPlanPart {
  readonly partId: string;
  readonly workOrderId: string;
  readonly landsAfter: readonly string[];
}

type FanOutPlanValidation =
  | {
      readonly ok: true;
      readonly planId: string;
      readonly chainName: string;
      readonly parts: readonly FanOutPlanPartRecord[];
      readonly createdAtIso: string;
    }
  | { readonly ok: false; readonly reason: FanOutPlanFailureReason };

const CREATE_REQUIRED_KEYS: readonly string[] = ['planId', 'chainName', 'parts', 'createdAtIso'];
const READ_REQUIRED_KEYS: readonly string[] = [
  'version',
  'planId',
  'chainName',
  'parts',
  'createdAtIso',
];
const PART_REQUIRED_KEYS: readonly string[] = ['partId', 'workOrderId', 'landsAfter'];
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PART_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WORK_ORDER_ID_MAX_BYTES = 256;
const FAN_OUT_PLAN_MAX_LANDS_AFTER = 2;

function invalidPlan(reason: FanOutPlanFailureReason): CreateFanOutPlanResult {
  return { ok: false, reason };
}

/**
 * True when a snapshot has exactly the required keys and only the allowed
 * optional keys. The snapshot is already bounded, so this is O(own keys).
 */
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  if (keys.length < required.length || keys.length > required.length + optional.length) {
    return false;
  }
  for (const key of keys) {
    if (
      POLLUTING_KEYS.includes(key) ||
      (!required.includes(key) && !optional.includes(key))
    ) {
      return false;
    }
  }
  return required.every((key) => Object.hasOwn(value, key));
}

function isValidPlanId(value: unknown): value is string {
  return typeof value === 'string' && PLAN_ID_PATTERN.test(value) && !containsSecretShape(value);
}

function isValidPartId(value: unknown): value is string {
  return typeof value === 'string' && PART_ID_PATTERN.test(value) && !containsSecretShape(value);
}

function isValidWorkOrderId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).byteLength <= WORK_ORDER_ID_MAX_BYTES &&
    !containsSecretShape(value)
  );
}

/** A dependency list is at most two distinct, declared part ids. */
function isValidLandsAfter(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= FAN_OUT_PLAN_MAX_LANDS_AFTER &&
    value.every((partId) => isValidPartId(partId)) &&
    new Set(value).size === value.length
  );
}

/** Parse and validate the bounded parts array. */
function parsePlanParts(value: unknown): {
  ok: true;
  parts: readonly ParsedPlanPart[];
} | { ok: false; reason: FanOutPlanFailureReason } {
  if (
    !Array.isArray(value) ||
    value.length < FAN_OUT_PLAN_MIN_PARTS ||
    value.length > FAN_OUT_PLAN_MAX_PARTS
  ) {
    return { ok: false, reason: 'invalid-parts' };
  }

  const parsed: ParsedPlanPart[] = [];
  const partIds = new Set<string>();
  const workOrderIds = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      return { ok: false, reason: 'invalid-parts' };
    }
    const part = candidate as Record<string, unknown>;
    if (!hasExactKeys(part, PART_REQUIRED_KEYS)) {
      return { ok: false, reason: 'invalid-parts' };
    }
    if (!isValidPartId(part.partId) || !isValidWorkOrderId(part.workOrderId)) {
      return { ok: false, reason: 'invalid-parts' };
    }
    if (!isValidLandsAfter(part.landsAfter)) {
      return { ok: false, reason: 'invalid-parts' };
    }
    if (partIds.has(part.partId)) {
      return { ok: false, reason: 'duplicate-part-id' };
    }
    if (workOrderIds.has(part.workOrderId)) {
      return { ok: false, reason: 'duplicate-work-order-id' };
    }
    partIds.add(part.partId);
    workOrderIds.add(part.workOrderId);
    parsed.push({
      partId: part.partId,
      workOrderId: part.workOrderId,
      landsAfter: [...part.landsAfter],
    });
  }
  return { ok: true, parts: parsed };
}

/**
 * A bounded DFS over at most three parts. A repeated active node is a cycle,
 * including a self-edge. Cost: O(K^2), at most 9 edge visits for K <= 3.
 */
function hasPlanCycle(parts: readonly ParsedPlanPart[]): boolean {
  const byId = new Map(parts.map((part) => [part.partId, part]));
  const active = new Set<string>();
  const complete = new Set<string>();

  const visit = (partId: string): boolean => {
    if (active.has(partId)) {
      return true;
    }
    if (complete.has(partId)) {
      return false;
    }
    active.add(partId);
    const part = byId.get(partId);
    if (part !== undefined) {
      for (const dependency of part.landsAfter) {
        if (visit(dependency)) {
          return true;
        }
      }
    }
    active.delete(partId);
    complete.add(partId);
    return false;
  };

  return parts.some((part) => visit(part.partId));
}

/** Validate the shared plan body and build its deeply frozen record parts. */
function validateFanOutPlanSnapshot(snap: Record<string, unknown>): FanOutPlanValidation {
  if (!isValidPlanId(snap.planId)) {
    return { ok: false, reason: 'invalid-plan-id' };
  }
  const chainName = parseChainName(snap.chainName);
  if (chainName === undefined) {
    return { ok: false, reason: 'invalid-chain-name' };
  }
  if (!isZonedIsoDateTime(snap.createdAtIso)) {
    return { ok: false, reason: 'invalid-created-at' };
  }
  const parsed = parsePlanParts(snap.parts);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const knownPartIds = new Set(parsed.parts.map((part) => part.partId));
  for (const part of parsed.parts) {
    if (part.landsAfter.some((dependency) => !knownPartIds.has(dependency))) {
      return { ok: false, reason: 'unknown-lands-after' };
    }
  }
  if (hasPlanCycle(parsed.parts)) {
    return { ok: false, reason: 'cycle' };
  }

  const parts = parsed.parts.map((part) =>
    Object.freeze({
      partId: part.partId,
      workOrderId: part.workOrderId,
      landsAfter: Object.freeze([...part.landsAfter]),
    }),
  );
  return {
    ok: true,
    planId: snap.planId,
    chainName,
    parts: Object.freeze(parts),
    createdAtIso: new Date(snap.createdAtIso).toISOString(),
  };
}

function detectorOf(isProxy: unknown): IsProxy {
  return typeof isProxy === 'function' ? (isProxy as IsProxy) : () => false;
}

/** Run the injected Proxy check before any reflection or body read. */
function proxyRefused(isProxy: unknown, input: unknown): boolean {
  if (isProxy === undefined) {
    return false;
  }
  if (typeof isProxy !== 'function') {
    return true;
  }
  try {
    return (isProxy as IsProxy)(input) !== false;
  } catch {
    return true;
  }
}

/** Create a version-1 fan-out plan. Never throws and never echoes its input. */
export function createFanOutPlanRecord(input: unknown, isProxy?: IsProxy): CreateFanOutPlanResult {
  try {
    if (proxyRefused(isProxy, input)) {
      return invalidPlan('invalid-input');
    }
    const snapshot = snapshotPlainData(input, detectorOf(isProxy), FAN_OUT_PLAN_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return invalidPlan('invalid-input');
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return invalidPlan('invalid-input');
    }
    const snap = value as Record<string, unknown>;
    if (!hasExactKeys(snap, CREATE_REQUIRED_KEYS)) {
      return invalidPlan('invalid-input');
    }
    const validated = validateFanOutPlanSnapshot(snap);
    if (!validated.ok) {
      return invalidPlan(validated.reason);
    }
    return {
      ok: true,
      record: Object.freeze({
        version: FAN_OUT_PLAN_RECORD_VERSION,
        schemaVersion: FAN_OUT_PLAN_SCHEMA_VERSION,
        planId: validated.planId,
        chainName: validated.chainName,
        parts: validated.parts,
        createdAtIso: validated.createdAtIso,
      }),
    };
  } catch {
    return invalidPlan('invalid-input');
  }
}

/**
 * Read a stored version-1 fan-out plan. The schema-version decision runs
 * before body checks, so a newer schema is never mistaken for malformed data.
 */
export function readFanOutPlanRecord(
  input: unknown,
  options?: ReadRecordSchemaOptions,
  isProxy?: IsProxy,
): VersionedRecordRead<FanOutPlanRecord> {
  try {
    if (proxyRefused(isProxy, input)) {
      return { ok: false, reason: 'malformed' };
    }
    const versionRead = readRecordSchemaVersion(
      input,
      options?.currentVersion ?? FAN_OUT_PLAN_SCHEMA_VERSION,
    );
    if (!versionRead.ok) {
      return { ok: false, reason: versionRead.reason };
    }
    const snapshot = snapshotPlainData(input, detectorOf(isProxy), FAN_OUT_PLAN_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return { ok: false, reason: 'malformed' };
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { ok: false, reason: 'malformed' };
    }
    const snap = value as Record<string, unknown>;
    if (!hasExactKeys(snap, READ_REQUIRED_KEYS, ['schemaVersion'])) {
      return { ok: false, reason: 'malformed' };
    }
    if (snap.version !== FAN_OUT_PLAN_RECORD_VERSION) {
      return { ok: false, reason: 'malformed' };
    }
    const validated = validateFanOutPlanSnapshot(snap);
    if (!validated.ok) {
      return { ok: false, reason: 'malformed' };
    }
    return {
      ok: true,
      record: Object.freeze({
        version: FAN_OUT_PLAN_RECORD_VERSION,
        schemaVersion: versionRead.schemaVersion as typeof FAN_OUT_PLAN_SCHEMA_VERSION,
        planId: validated.planId,
        chainName: validated.chainName,
        parts: validated.parts,
        createdAtIso: validated.createdAtIso,
      }),
    };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

/**
 * The work-order ids that the part owning `workOrderId` lists in
 * `landsAfter`. Missing or invalid input reads as `[]`. Cost: O(K^2), with
 * K <= 3 parts, and never throws.
 */
export function pendingLandsAfterWorkOrderIds(
  plan: FanOutPlanRecord,
  workOrderId: string,
  isProxy?: IsProxy,
): readonly string[] {
  try {
    if (typeof workOrderId !== 'string' || proxyRefused(isProxy, plan)) {
      return [];
    }
    // The plan is read once, as own data only: an inherited property or a
    // getter is never honoured, and a Proxy is refused before any trap runs.
    const snapshot = snapshotPlainData(plan, detectorOf(isProxy), FAN_OUT_PLAN_SNAPSHOT_LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null) {
      return [];
    }
    const parts = (snapshot.value as Record<string, unknown>).parts;
    if (!Array.isArray(parts) || parts.length > FAN_OUT_PLAN_MAX_PARTS) {
      return [];
    }
    const records = parts.filter(
      (part): part is Record<string, unknown> =>
        typeof part === 'object' && part !== null && !Array.isArray(part),
    );
    const owner = records.find((part) => part.workOrderId === workOrderId);
    if (owner === undefined) {
      return [];
    }
    const landsAfter = owner.landsAfter;
    if (!Array.isArray(landsAfter) || landsAfter.length > FAN_OUT_PLAN_MAX_LANDS_AFTER) {
      return [];
    }
    const pending: string[] = [];
    for (const partId of landsAfter) {
      const target = records.find((part) => part.partId === partId);
      if (target !== undefined && typeof target.workOrderId === 'string') {
        pending.push(target.workOrderId);
      }
    }
    return pending;
  } catch {
    return [];
  }
}

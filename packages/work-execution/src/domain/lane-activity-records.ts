/**
 * The pure, serializable records of lane activity (work-board plan §3.5, §3.6):
 * a lane's step declarations ("declared, not observed"; a declaration never
 * clears any guard) and its brief reads (the guard is clear while the latest
 * read is present). Ids, enums, bounded plain text and canonical times only,
 * never a credential or client content. Lapse is judged by the board
 * (`isDeclarationLapsed`); a record carries the deadline, nothing more.
 */

import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import type { LaneRef } from './work-board-facts.js';
import {
  isAllowedDeclarationOutcome,
  isDeclarationStep,
  type BoardDeclarationStep,
} from './work-board-facts.js';
import {
  CANONICAL_ISO_PATTERN,
  PLAN_ID_PATTERN,
  PLAN_PROJECT_ID_PATTERN,
  PLANNED_LANE_ID_PATTERN,
  SHA256_HEX_PATTERN,
} from './lane-plan-records.js';

export const LANE_DECLARATION_RECORD_VERSION = 1 as const;
export const LANE_BRIEF_READ_RECORD_VERSION = 1 as const;

/** seatRole and model are single-line plain text, 1–120 code points; all single-line fields refuse C0, DEL, C1, U+2028 and U+2029. */
export const LANE_DECLARATION_TEXT_LIMIT = 120;
/** The brief path cap, 256 UTF-8 bytes, the same `pathBytes` bound lane-plan-records uses. */
export const BRIEF_READ_PATH_LIMIT = 256;

/** One `plan declare` record. The store keeps every declaration; the board applies lapse. */
export interface LaneDeclarationRecord {
  readonly version: typeof LANE_DECLARATION_RECORD_VERSION;
  readonly lane: LaneRef;
  readonly step: BoardDeclarationStep;
  readonly seatRole: string;
  readonly model: string;
  readonly declaredAtIso: string;
  readonly lapsesAtIso: string;
  /** LB4: the optional typed outcome token; absent reads as `null`, so a pre-LB4 record stays valid. */
  readonly outcome?: string | null;
}

/** One `plan brief-check` record; mirrors `BoardBriefReadFact`. */
export interface BriefReadRecord {
  readonly version: typeof LANE_BRIEF_READ_RECORD_VERSION;
  readonly lane: LaneRef;
  readonly path: string;
  readonly outcome: 'read' | 'failed';
  readonly sha256: string | null;
  readonly bytes: number | null;
  readonly readAtIso: string;
}

export type LaneDeclarationParseResult =
  | { readonly ok: true; readonly record: LaneDeclarationRecord }
  | {
      readonly ok: false;
      readonly code: 'refused' | 'unknown-step' | 'unknown-outcome';
      readonly error: string;
    };

export type BriefReadParseResult =
  | { readonly ok: true; readonly record: BriefReadRecord }
  | { readonly ok: false; readonly error: string };

const DECLARATION_KEYS = ['lane', 'step', 'seatRole', 'model'] as const;
const DECLARATION_BODY_KEYS = ['lane', 'step', 'seatRole', 'model', 'outcome'] as const;
const DECLARATION_RECORD_KEYS = [
  'version', 'lane', 'step', 'seatRole', 'model', 'declaredAtIso', 'lapsesAtIso',
] as const;
const DECLARATION_RECORD_ALL_KEYS = [
  'version', 'lane', 'step', 'seatRole', 'model', 'declaredAtIso', 'lapsesAtIso', 'outcome',
] as const;
const BRIEF_READ_KEYS = ['lane', 'path', 'outcome', 'sha256', 'bytes'] as const;

/** The declaration body and record snapshot bounds (LB4): the widest shape is
 * the record itself, 8 keys deep 2, every string bounded at 512. */
export const LANE_DECLARATION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 512,
});

/** Prototype-polluting keys are refused by name, never matched dynamically. */
const POLLUTING_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

function isPollutingKey(key: string): boolean {
  return (POLLUTING_KEYS as readonly string[]).includes(key);
}

/**
 * A declaration body's key set: every required key present, only the
 * optional `outcome` beyond it, and no prototype-polluting key. The value
 * is the frozen plain snapshot, so one `Object.keys` over it is
 * O(own keys) and reads nothing but the copy.
 */
function keysMatch(
  value: Record<string, unknown>,
  required: readonly string[],
  all: readonly string[],
): boolean {
  const own = Object.keys(value);
  for (const key of own) {
    if (isPollutingKey(key) || !all.includes(key)) {
      return false;
    }
  }
  for (const key of required) {
    if (!own.includes(key)) {
      return false;
    }
  }
  return true;
}

/** Refuses C0, DEL, C1, U+2028 and U+2029: single-line plain text or refused. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactlyKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isRecordObject(value)) {
    return false;
  }
  return hasExactlyKeysOf(value, keys);
}

function hasExactlyKeysOf(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

function isBoundedPlain(value: unknown, limit: number): value is string {
  if (typeof value !== 'string' || CONTROL_CHARACTER_PATTERN.test(value)) {
    return false;
  }
  const codePoints = [...value].length;
  return codePoints >= 1 && codePoints <= limit;
}

function isBoundedPlainBytes(value: unknown, limitBytes: number): value is string {
  if (typeof value !== 'string' || CONTROL_CHARACTER_PATTERN.test(value)) {
    return false;
  }
  const bytes = utf8ByteLength(value);
  return bytes >= 1 && bytes <= limitBytes;
}

export function isCanonicalIso(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_ISO_PATTERN.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  // Date.parse rolls some impossible calendar dates (for example, an
  // out-of-range day) over into a later instant instead of refusing them,
  // so only a timestamp that round-trips exactly is canonical.
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

const LAN_REF_PLAN_KEYS = ['kind', 'projectId', 'planId', 'laneId'] as const;
const LAN_REF_WORK_ORDER_KEYS = ['kind', 'projectId', 'workOrderId'] as const;

function isLaneRef(value: unknown): value is LaneRef {
  if (!isRecordObject(value)) {
    return false;
  }
  if (hasExactlyKeysOf(value, LAN_REF_PLAN_KEYS)) {
    return (
      value.kind === 'plan' &&
      typeof value.projectId === 'string' && PLAN_PROJECT_ID_PATTERN.test(value.projectId) &&
      typeof value.planId === 'string' && PLAN_ID_PATTERN.test(value.planId) &&
      typeof value.laneId === 'string' && PLANNED_LANE_ID_PATTERN.test(value.laneId)
    );
  }
  if (hasExactlyKeysOf(value, LAN_REF_WORK_ORDER_KEYS)) {
    return (
      value.kind === 'work-order' &&
      typeof value.projectId === 'string' && PLAN_PROJECT_ID_PATTERN.test(value.projectId) &&
      typeof value.workOrderId === 'string' && value.workOrderId.length > 0 &&
      isBoundedPlainBytes(value.workOrderId, BRIEF_READ_PATH_LIMIT)
    );
  }
  return false;
}

/** A fresh lane reference holding exactly the validated fields, never the body's own object. */
function laneRefOf(record: Record<string, unknown>): LaneRef {
  if (record.kind === 'plan') {
    return {
      kind: 'plan',
      projectId: record.projectId as string,
      planId: record.planId as string,
      laneId: record.laneId as string,
    };
  }
  return {
    kind: 'work-order',
    projectId: record.projectId as string,
    workOrderId: record.workOrderId as string,
  };
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isTtlMinutes(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

/** The maximum date value `toISOString` accepts (±100 million days in ms). */
const MAX_DATE_MS = 8.64e15;

function isoAfter(iso: string, milliseconds: number): string | null {
  const base = Date.parse(iso);
  const target = base + milliseconds;
  if (!Number.isFinite(base) || !Number.isFinite(target) || Math.abs(target) > MAX_DATE_MS) {
    return null;
  }
  const result = new Date(target).toISOString();
  if (!CANONICAL_ISO_PATTERN.test(result)) {
    return null;
  }
  return result;
}

/**
 * Validate one declaration body against the fresh clock read. The declared
 * and lapse times are always clock values, never body fields; every refusal
 * is a fixed string that names the field only. The body is untrusted: it is
 * read exactly once through `snapshotPlainData` bounded by
 * `LANE_DECLARATION_SNAPSHOT_LIMITS`, so a Proxy, a getter, a non-plain
 * prototype, a sparse array, an over-limit input or a prototype-polluting
 * key is refused without running any getter or trap.
 */
export function parseLaneDeclarationBody(
  body: unknown,
  nowIso: string,
  ttlMinutes: number,
  isProxy: IsProxy,
): LaneDeclarationParseResult {
  if (!isCanonicalIso(nowIso)) {
    return { ok: false, code: 'refused', error: 'invalid nowIso' };
  }
  if (!isTtlMinutes(ttlMinutes)) {
    return { ok: false, code: 'refused', error: 'invalid ttlMinutes' };
  }
  const snap = snapshotPlainData(body, isProxy, LANE_DECLARATION_SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return { ok: false, code: 'refused', error: 'the declaration body is not plain data' };
  }
  const value = snap.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      ok: false,
      code: 'refused',
      error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
    };
  }
  const record = value as Record<string, unknown>;
  if (!keysMatch(record, DECLARATION_KEYS, DECLARATION_BODY_KEYS)) {
    return {
      ok: false,
      code: 'refused',
      error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
    };
  }
  if (!isLaneRef(record.lane)) {
    return { ok: false, code: 'refused', error: 'invalid lane' };
  }
  if (!isDeclarationStep(record.step)) {
    return { ok: false, code: 'unknown-step', error: 'unknown declaration step' };
  }
  const outcome = record.outcome === undefined ? null : record.outcome;
  if (!isAllowedDeclarationOutcome(record.step, outcome)) {
    return {
      ok: false,
      code: 'unknown-outcome',
      error: 'unknown or disallowed declaration outcome',
    };
  }
  if (!isBoundedPlain(record.seatRole, LANE_DECLARATION_TEXT_LIMIT)) {
    return { ok: false, code: 'refused', error: 'invalid seatRole' };
  }
  if (!isBoundedPlain(record.model, LANE_DECLARATION_TEXT_LIMIT)) {
    return { ok: false, code: 'refused', error: 'invalid model' };
  }
  const lapsesAtIso = isoAfter(nowIso, ttlMinutes * 60_000);
  if (lapsesAtIso === null) {
    return { ok: false, code: 'refused', error: 'invalid ttlMinutes' };
  }
  return {
    ok: true,
    record: {
      version: LANE_DECLARATION_RECORD_VERSION,
      lane: laneRefOf(record.lane as Record<string, unknown>),
      step: record.step,
      seatRole: record.seatRole,
      model: record.model,
      declaredAtIso: nowIso,
      lapsesAtIso,
      outcome,
    },
  };
}

/**
 * Validate one brief-read body against the fresh clock read. A `read` needs a
 * sha256 hex digest and a byte count; a `failed` read stores null for both
 * whatever the body carried, and echoes nothing.
 */
export function parseBriefReadBody(body: unknown, nowIso: string): BriefReadParseResult {
  if (!isCanonicalIso(nowIso)) {
    return { ok: false, error: 'invalid nowIso' };
  }
  if (!hasExactlyKeys(body, BRIEF_READ_KEYS)) {
    return { ok: false, error: 'body must have exactly the keys lane, path, outcome, sha256 and bytes' };
  }
  const record = body as Record<string, unknown>;
  if (!isLaneRef(record.lane)) {
    return { ok: false, error: 'invalid lane' };
  }
  if (!isBoundedPlainBytes(record.path, BRIEF_READ_PATH_LIMIT)) {
    return { ok: false, error: 'invalid path' };
  }
  if (record.outcome !== 'read' && record.outcome !== 'failed') {
    return { ok: false, error: 'invalid outcome' };
  }
  if (record.outcome === 'read') {
    if (typeof record.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(record.sha256)) {
      return { ok: false, error: 'invalid sha256' };
    }
    if (!isNonNegativeInteger(record.bytes)) {
      return { ok: false, error: 'invalid bytes' };
    }
    return {
      ok: true,
      record: {
        version: LANE_BRIEF_READ_RECORD_VERSION,
        lane: laneRefOf(record.lane as Record<string, unknown>),
        path: record.path,
        outcome: 'read',
        sha256: record.sha256,
        bytes: record.bytes,
        readAtIso: nowIso,
      },
    };
  }
  return {
    ok: true,
    record: {
      version: LANE_BRIEF_READ_RECORD_VERSION,
      lane: laneRefOf(record.lane as Record<string, unknown>),
      path: record.path,
      outcome: 'failed',
      sha256: null,
      bytes: null,
      readAtIso: nowIso,
    },
  };
}

/**
 * The structural check the declaration store's reader applies to each record.
 * The record is untrusted: it is read exactly once through
 * `snapshotPlainData` bounded by `LANE_DECLARATION_SNAPSHOT_LIMITS`, so a
 * Proxy, a getter, a non-plain prototype, a sparse array, an over-limit
 * input or a prototype-polluting key is refused without running any getter
 * or trap. A pre-LB4 record without an `outcome` key is accepted; when the
 * key is present the outcome must be allowed for the step.
 */
export function isLaneDeclarationRecord(value: unknown, isProxy: IsProxy): value is LaneDeclarationRecord {
  const snap = snapshotPlainData(value, isProxy, LANE_DECLARATION_SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return false;
  }
  const record = snap.value;
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return false;
  }
  const fields = record as Record<string, unknown>;
  if (!keysMatch(fields, DECLARATION_RECORD_KEYS, DECLARATION_RECORD_ALL_KEYS)) {
    return false;
  }
  if (fields.version !== LANE_DECLARATION_RECORD_VERSION) {
    return false;
  }
  if (!isLaneRef(fields.lane)) {
    return false;
  }
  if (!isDeclarationStep(fields.step)) {
    return false;
  }
  if (fields.outcome !== undefined && !isAllowedDeclarationOutcome(fields.step, fields.outcome)) {
    return false;
  }
  return (
    isBoundedPlain(fields.seatRole, LANE_DECLARATION_TEXT_LIMIT) &&
    isBoundedPlain(fields.model, LANE_DECLARATION_TEXT_LIMIT) &&
    isCanonicalIso(fields.declaredAtIso) &&
    isCanonicalIso(fields.lapsesAtIso)
  );
}

/** The structural check the brief-read store's reader applies to each record. */
export function isBriefReadRecord(value: unknown): value is BriefReadRecord {
  if (!isRecordObject(value) || value.version !== LANE_BRIEF_READ_RECORD_VERSION) {
    return false;
  }
  if (!isLaneRef(value.lane) || !isBoundedPlainBytes(value.path, BRIEF_READ_PATH_LIMIT)) {
    return false;
  }
  if (value.outcome !== 'read' && value.outcome !== 'failed') {
    return false;
  }
  if (value.outcome === 'read') {
    // A `read` carries both the digest and the byte count, always.
    if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
      return false;
    }
    return isNonNegativeInteger(value.bytes) && isCanonicalIso(value.readAtIso);
  }
  // A `failed` read carries neither, forced null at parse time.
  return value.sha256 === null && value.bytes === null && isCanonicalIso(value.readAtIso);
}

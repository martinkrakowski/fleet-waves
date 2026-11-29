/**
 * FC7G: the pure webhook wake record reader and conductor wake mapper. The
 * record arrives from the accepted webhook delivery shape
 * `{ organizationId, eventType, deliveryId, receivedAtIso }` by value — a
 * local type, never a `@fleet/tenancy` import. Untrusted input is read only
 * through `snapshotPlainData` bounded by `WEBHOOK_WAKE_LIMITS` and the
 * descriptor-based `readExactPlainRecord`, so no getter and no Proxy `get`
 * trap ever runs; every refusal is a named reason that never echoes a
 * rejected value, and every check is O(1) against the snapshot bounds.
 */

import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import { isCalendarDateTime, readExactPlainRecord } from './plain-record-reads.js';

/**
 * The wake signal the domain produces, structurally identical to the
 * application's `ChangeSignal` (domain code never imports an application
 * port): fixed `'work-order'` kind, the delivery id as the id, and nulls
 * for the file-stat fields — the record is not a save and carries no
 * payload field.
 */
export interface ConductorWakeSignal {
  readonly kind: 'work-order';
  readonly id: string;
  readonly stateFile: null;
  readonly before: null;
  readonly written: null;
}

/** The accepted webhook wake record, held by value. */
export interface WebhookWakeRecord {
  readonly organizationId: string;
  readonly eventType: string;
  readonly deliveryId: string;
  readonly receivedAtIso: string;
}

/** Field-naming refusal reasons; none ever echoes a rejected value. */
export type WebhookWakeRefusalReason =
  | 'invalid-wake-record'
  | 'unexpected-payload-field'
  | 'invalid-organization-id'
  | 'invalid-event-type'
  | 'invalid-delivery-id'
  | 'invalid-received-at';

export type ParseWebhookWakeResult =
  | { readonly ok: true; readonly record: WebhookWakeRecord }
  | { readonly ok: false; readonly reason: WebhookWakeRefusalReason };

/**
 * Domain-sized snapshot limits: the flat four-key record has depth 1;
 * `maxKeys: 5` admits the record plus one extra key (e.g. `payload`) so the
 * `unexpected-payload-field` refusal can be diagnosed specifically after
 * snapshotting while still bounding object width; no arrays; 1 root object
 * plus up to 5 values fits under 8 nodes; strings bound at 256 to match the
 * `deliveryId` cap. Frozen so a caller cannot widen the bounds at runtime.
 */
export const WEBHOOK_WAKE_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 5,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: 256,
});

/** `1..63` chars, lowercase alphanumerics and inner dashes. O(1). */
const ORGANIZATION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** `1..128` chars; event types are dotted, slash- and colon-tolerant. O(1). */
const EVENT_TYPE_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;
/** `1..256` chars; identifiers may carry dots, colons and dashes. O(1). */
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
/** Zoned ISO-8601 with `Z` or `±HH:MM`; the calendar fields are verified by `isCalendarDateTime`. O(1). */
const RECEIVED_AT_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The exact four keys the record carries; an own `payload` or `kind` key is refused. */
const WAKE_RECORD_KEYS = ['organizationId', 'eventType', 'deliveryId', 'receivedAtIso'] as const;

/**
 * Parses one untrusted webhook wake record. Reads only the bounded snapshot
 * and the exact-plain-record reader: `snapshotPlainData` refuses Proxies,
 * accessors, cycles and over-wide or over-deep input without running a trap
 * or getter (costs bounded by `WEBHOOK_WAKE_LIMITS`); the root check is O(1);
 * `readExactPlainRecord` runs the one accepted `O(K)` `Reflect.ownKeys`
 * enumeration over at most 5 own keys; each field check is one O(1) regex
 * test over a string of at most 256 characters (plus the O(1) calendar and
 * offset checks on `receivedAtIso`).
 *
 * `isProxy` is a required, separate positional parameter with no default and
 * no fallback detector (the same posture as `decideWebhookDelivery`): with a
 * missing, `undefined` or otherwise non-function detector a Proxy over
 * otherwise-valid input would be snapshotted as plain data and its reflection
 * traps could run during snapshotting, so a non-function detector is refused
 * as `invalid-wake-record` before any snapshot is attempted.
 */
export function parseWebhookWakeRecord(input: unknown, isProxy: IsProxy): ParseWebhookWakeResult {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-wake-record' };
  }
  const snap = snapshotPlainData(input, isProxy, WEBHOOK_WAKE_LIMITS);
  if (!snap.ok) {
    // `too-many-nodes` is checked before any path-based mapping: the node
    // bound is the shape refusal that dominates every path-specific one.
    if (snap.reason === 'too-many-nodes') {
      return { ok: false, reason: 'invalid-wake-record' };
    }
    return { ok: false, reason: refusalForPath(snap.path) };
  }
  const value = snap.value;
  // The snapshot accepts null, primitives and arrays at the root and copies
  // an own `__proto__` key as data, so the exact-key reader is the authority:
  // it refuses `__proto__`, missing keys and any extra key (including
  // `payload` or `kind`). O(1) root shape check first.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-wake-record' };
  }
  // Check `payload` before `readExactPlainRecord` so a record carrying a
  // payload field is diagnosed as `unexpected-payload-field` rather than as
  // a generic extra-key refusal. O(1).
  if (Object.hasOwn(value, 'payload')) {
    return { ok: false, reason: 'unexpected-payload-field' };
  }
  const record = readExactPlainRecord(value, WAKE_RECORD_KEYS);
  if (record === null) {
    return { ok: false, reason: 'invalid-wake-record' };
  }
  if (!isOrganizationId(record['organizationId'])) {
    return { ok: false, reason: 'invalid-organization-id' };
  }
  if (!isEventType(record['eventType'])) {
    return { ok: false, reason: 'invalid-event-type' };
  }
  if (!isDeliveryId(record['deliveryId'])) {
    return { ok: false, reason: 'invalid-delivery-id' };
  }
  if (!isReceivedAtIso(record['receivedAtIso'])) {
    return { ok: false, reason: 'invalid-received-at' };
  }
  return {
    ok: true,
    record: {
      organizationId: record['organizationId'] as string,
      eventType: record['eventType'] as string,
      deliveryId: record['deliveryId'] as string,
      receivedAtIso: record['receivedAtIso'] as string,
    },
  };
}

/**
 * Maps a snapshot refusal's bounded path to the record's field-naming
 * reason. O(1): fixed prefix and equality checks over a path of at most 256
 * characters.
 */
function refusalForPath(path: string | null): WebhookWakeRefusalReason {
  if (path === 'payload' || path?.startsWith('payload.')) {
    return 'unexpected-payload-field';
  }
  if (path === 'organizationId') {
    return 'invalid-organization-id';
  }
  if (path === 'eventType') {
    return 'invalid-event-type';
  }
  if (path === 'deliveryId') {
    return 'invalid-delivery-id';
  }
  if (path === 'receivedAtIso') {
    return 'invalid-received-at';
  }
  return 'invalid-wake-record';
}

/** O(1): a type check plus one regex test over at most 256 characters. */
function isOrganizationId(value: unknown): value is string {
  return typeof value === 'string' && ORGANIZATION_ID_PATTERN.test(value);
}

/** O(1): a type check plus one regex test over at most 256 characters. */
function isEventType(value: unknown): value is string {
  return typeof value === 'string' && EVENT_TYPE_PATTERN.test(value);
}

/** O(1): a type check plus one regex test over at most 256 characters. */
function isDeliveryId(value: unknown): value is string {
  return typeof value === 'string' && DELIVERY_ID_PATTERN.test(value);
}

/**
 * O(1): a type check, one regex test over at most 256 characters, the
 * calendar check and the offset check (`HH <= 23 && MM <= 59`) on the
 * `±HH:MM` suffix. No clock read: the instant is an input.
 */
function isReceivedAtIso(value: unknown): value is string {
  if (typeof value !== 'string' || !RECEIVED_AT_ISO_PATTERN.test(value)) {
    return false;
  }
  const offset = value.slice(-6);
  if (offset !== undefined && /^[+-]\d{2}:\d{2}$/.test(offset)) {
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    if (hours > 23 || minutes > 59) {
      return false;
    }
  }
  return isCalendarDateTime(value);
}

/**
 * Maps a validated wake record to the one conductor wake signal it posts:
 * fixed `'work-order'` kind, the `deliveryId` as the id, and nulls for the
 * file-stat fields — the record is not a save and carries no payload. O(1).
 */
export function toConductorWakeSignal(record: WebhookWakeRecord): ConductorWakeSignal {
  return {
    kind: 'work-order',
    id: record.deliveryId,
    stateFile: null,
    before: null,
    written: null,
  };
}

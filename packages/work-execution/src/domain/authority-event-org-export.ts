/**
 * Per-organisation audit export of authority events (FC12F). Pure domain:
 * the request arrives as untrusted plain data, is deep-copied once through
 * `snapshotPlainData` (which refuses Proxies, accessors, symbol keys,
 * non-enumerable keys, cycles and every other hostile shape without running a
 * single trap or getter), and is validated, filtered, paged and serialized
 * into JSONL lines.
 *
 * The event shape mirrors FC12A's `AuthorityEvent` field for field, but the
 * supplier module is never imported across the seam (`@fleet/tenancy` and
 * `@fleet/operator-coordination` are not dependencies of this unit); the
 * constants are duplicated here on purpose.
 *
 * Cost bounds: snapshotting is `O(N)` bounded by `maxNodes`/`maxDepth`
 * (`isProxy` is `O(1)` per object/array, the `length` pre-gate is `O(1)`
 * before key enumeration, `Reflect.ownKeys` inside `snapshotPlainData` is the
 * accepted `O(own keys)` engine bound); validation, the duplicate-`eventId`
 * check, filtering, bounded selector validation, cursor lookup, serialization
 * and the leak guard are `O(n)` time and `O(n)` space for
 * `n <= MAX_AUTHORITY_ORG_EXPORT_EVENTS`.
 *
 * Hostile-input rule: nothing here throws, no getter ever runs, every refusal
 * is a typed reason, and no supplied value is ever echoed into a refusal.
 * Per the hostile-input ratchet this module adds no new `JSON.parse` /
 * hand-rolled reflection call site: the leak guard re-verifies each
 * serialized line at the string level (the key order is fixed, so the
 * `organizationId` field of the line is compared against the requested
 * organisation) instead of re-parsing.
 */

import {
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
} from '@fleet/shared';
import { isZonedIsoDateTime } from './conductor-halt.js';

/** The organisation an event with an omitted or `null` `organizationId` belongs to. */
export const DEFAULT_ORGANIZATION_ID = 'default';

/** The most events the export will even consider. */
export const MAX_AUTHORITY_ORG_EXPORT_EVENTS = 50_000;

/** The most events one page may return. */
export const MAX_AUTHORITY_ORG_EXPORT_LIMIT = 1000;

/** The most UTF-8 bytes one serialized JSONL line may occupy. */
export const MAX_AUTHORITY_ORG_EXPORT_LINE_BYTES = 4096;

/** The most characters any single event string field may occupy. */
export const MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH = 128;

/** The most characters `atIso` may occupy. */
export const MAX_AUTHORITY_ORG_EXPORT_AT_ISO_LENGTH = 64;

/** The exact event kinds an exportable event may carry. */
export const AUTHORITY_ORG_EVENT_KINDS = [
  'dispatch',
  'stop',
  'grant',
  'merge',
  'policy-change',
  'key-change',
  'membership-change',
  'operator-access',
] as const;

/** One of {@link AUTHORITY_ORG_EVENT_KINDS}. */
export type AuthorityOrgEventKind = (typeof AUTHORITY_ORG_EVENT_KINDS)[number];

/** The exact actor shape (mirrors FC12A's pattern character for character). */
export const AUTHORITY_ORG_ACTOR_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

/** Resource bounds for snapshotting the untrusted export request. */
export const AUTHORITY_ORG_EXPORT_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 6,
  maxKeys: 16,
  maxArrayLength: MAX_AUTHORITY_ORG_EXPORT_EVENTS,
  maxNodes: MAX_AUTHORITY_ORG_EXPORT_EVENTS * 9 + 16,
  maxStringLength: 1024,
});

/** Resource bounds for snapshotting a bounded selector's returned array. */
export const AUTHORITY_ORG_EXPORT_SELECTOR_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: MAX_AUTHORITY_ORG_EXPORT_EVENTS,
  maxNodes: MAX_AUTHORITY_ORG_EXPORT_EVENTS * 9 + 16,
  maxStringLength: 1024,
});

/** One validated, normalized exportable event (optional keys read as `null`). */
export interface AuthorityOrgExportEvent {
  readonly eventId: string;
  readonly kind: AuthorityOrgEventKind;
  readonly actor: string;
  /** `null` means the default organisation (FC12A's rule). */
  readonly organizationId: string | null;
  readonly atIso: string;
  readonly beforeRevision: string | null;
  readonly afterRevision: string | null;
}

/**
 * The bounded selector seam (internal, for defence-in-depth testing only):
 * given the validated event array and the requested organisation, returns the
 * raw events belonging to that organisation. Whatever it returns is
 * re-snapshot and re-validated; any refusal is `foreign-event-leak`.
 */
export type AuthorityOrgEventSelector = (
  validatedEvents: readonly AuthorityOrgExportEvent[],
  organizationId: string,
) => unknown;

/** Refusal codes `exportAuthorityEventsForOrg` returns; none echo any supplied value. */
export type ExportAuthorityEventsForOrgRefusal =
  | 'invalid-input'
  | 'unknown-cursor'
  | 'foreign-event-leak'
  | 'line-too-long';

/** The outcome of one `exportAuthorityEventsForOrg` call. */
export type ExportAuthorityEventsForOrgResult =
  | {
      readonly ok: true;
      readonly lines: readonly string[];
      /** The `eventId` of the last returned line, or `null` when no line was returned. */
      readonly nextCursor: string | null;
    }
  | { readonly ok: false; readonly reason: ExportAuthorityEventsForOrgRefusal };

/** Own keys whose presence marks an object as prototype-polluted. */
const PROTOTYPE_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** The exactly-four own keys a valid request root has. */
const ROOT_KEYS: readonly string[] = ['events', 'organizationId', 'afterCursor', 'limit'];

/** The exactly-seven own keys a valid event has (optional ones may be omitted). */
const EVENT_KEYS: readonly string[] = [
  'eventId',
  'kind',
  'actor',
  'organizationId',
  'atIso',
  'beforeRevision',
  'afterRevision',
];

const REQUIRED_EVENT_KEYS: readonly string[] = ['eventId', 'kind', 'actor', 'atIso'];

/** A required bounded text check: non-empty, at most `max` characters, no ASCII control character. */
function isBoundedRequiredText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/** Whether the frozen snapshot copy carries a prototype-polluting own key. */
function hasPrototypeKey(value: object): boolean {
  for (const key of PROTOTYPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      return true;
    }
  }
  return false;
}

/** The exactly-seven-key shape of one validated snapshot-copied event, or `null`. */
function validateEvent(value: unknown): AuthorityOrgExportEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (hasPrototypeKey(value)) {
    return null;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!EVENT_KEYS.includes(key)) {
      return null;
    }
  }
  for (const key of REQUIRED_EVENT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return null;
    }
  }
  const eventId = (value as Record<string, unknown>)['eventId'];
  if (!isBoundedRequiredText(eventId, MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH)) {
    return null;
  }
  const kind = (value as Record<string, unknown>)['kind'];
  if (
    typeof kind !== 'string'
    || !AUTHORITY_ORG_EVENT_KINDS.includes(kind as AuthorityOrgEventKind)
  ) {
    return null;
  }
  const actor = (value as Record<string, unknown>)['actor'];
  if (typeof actor !== 'string' || !AUTHORITY_ORG_ACTOR_PATTERN.test(actor)) {
    return null;
  }
  const atIso = (value as Record<string, unknown>)['atIso'];
  if (
    typeof atIso !== 'string'
    || atIso.length > MAX_AUTHORITY_ORG_EXPORT_AT_ISO_LENGTH
    || !isZonedIsoDateTime(atIso)
  ) {
    return null;
  }
  let organizationId: string | null = null;
  const rawOrganizationId = (value as Record<string, unknown>)['organizationId'];
  if (Object.prototype.hasOwnProperty.call(value, 'organizationId') && rawOrganizationId !== null) {
    if (!isBoundedRequiredText(rawOrganizationId, MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH)) {
      return null;
    }
    organizationId = rawOrganizationId;
  }
  const revisions: Array<string | null> = [];
  for (const key of ['beforeRevision', 'afterRevision'] as const) {
    const raw = (value as Record<string, unknown>)[key];
    if (Object.prototype.hasOwnProperty.call(value, key) && raw !== null) {
      if (!isBoundedRequiredText(raw, MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH)) {
        return null;
      }
      revisions.push(raw);
    } else {
      revisions.push(null);
    }
  }
  return Object.freeze({
    eventId: eventId,
    kind: kind as AuthorityOrgEventKind,
    actor: actor,
    organizationId: organizationId,
    atIso: atIso,
    beforeRevision: revisions[0],
    afterRevision: revisions[1],
  });
}

/** The organisation an event belongs to (`null` normalizes to the default org). */
function eventOrganizationId(event: AuthorityOrgExportEvent): string {
  return event.organizationId ?? DEFAULT_ORGANIZATION_ID;
}

/**
 * Serializes one frozen event with the fixed key order, escaping nothing but
 * what `JSON.stringify` escapes (line separators are escaped by the caller so
 * the leak guard can compare the raw encoding first).
 */
function serializeAuthorityOrgEvent(event: AuthorityOrgExportEvent): string {
  return JSON.stringify({
    eventId: event.eventId,
    kind: event.kind,
    actor: event.actor,
    organizationId: event.organizationId,
    atIso: event.atIso,
    beforeRevision: event.beforeRevision,
    afterRevision: event.afterRevision,
  });
}

/**
 * Validates the snapshotted request root into its parts, or `null`.
 * The snapshot copy is a fresh plain object, so every read below is a read of
 * trusted frozen data — no reflection beyond `Object.keys` is needed.
 */
function validateRequest(
  value: unknown,
): { events: readonly AuthorityOrgExportEvent[]; organizationId: string; afterCursor: string | null; limit: number } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (hasPrototypeKey(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== ROOT_KEYS.length) {
    return null;
  }
  for (const key of ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return null;
    }
  }
  const record = value as Record<string, unknown>;
  const organizationId = record['organizationId'];
  if (!isBoundedRequiredText(organizationId, MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH)) {
    return null;
  }
  const rawAfterCursor = record['afterCursor'];
  let afterCursor: string | null = null;
  if (rawAfterCursor !== null) {
    if (!isBoundedRequiredText(rawAfterCursor, MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH)) {
      return null;
    }
    afterCursor = rawAfterCursor;
  }
  const limit = record['limit'];
  if (
    typeof limit !== 'number'
    || !Number.isSafeInteger(limit)
    || Object.is(limit, -0)
    || limit < 1
    || limit > MAX_AUTHORITY_ORG_EXPORT_LIMIT
  ) {
    return null;
  }
  const rawEvents = record['events'];
  if (!Array.isArray(rawEvents)) {
    return null;
  }
  const events: AuthorityOrgExportEvent[] = [];
  for (let index = 0; index < rawEvents.length; index += 1) {
    const event = validateEvent(rawEvents[index]);
    if (event === null) {
      return null;
    }
    events.push(event);
  }
  return { events: events, organizationId: organizationId, afterCursor: afterCursor, limit: limit };
}

/**
 * The built-in selection: every event whose normalized organisation equals the
 * requested one, in input order. Index loop, `O(n)`.
 */
function builtInSelectForOrg(
  validatedEvents: readonly AuthorityOrgExportEvent[],
  organizationId: string,
): readonly AuthorityOrgExportEvent[] {
  const selected: AuthorityOrgExportEvent[] = [];
  for (let index = 0; index < validatedEvents.length; index += 1) {
    if (eventOrganizationId(validatedEvents[index]) === organizationId) {
      selected.push(validatedEvents[index]);
    }
  }
  return selected;
}

/**
 * Exports the JSONL audit lines for one organisation's authority-event stream.
 * Never throws, never reads a clock, never performs I/O, and never echoes a
 * rejected value into a refusal.
 */
export function exportAuthorityEventsForOrg(
  input: unknown,
  isProxy: IsProxy,
  selectForOrg?: AuthorityOrgEventSelector,
): ExportAuthorityEventsForOrgResult {
  // The detector is a required positional parameter on every path; a
  // non-function or throwing detector is a typed refusal, never a throw.
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-input' };
  }
  const snapshot = snapshotPlainData(input, isProxy, AUTHORITY_ORG_EXPORT_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    // Every snapshot refusal (proxy, accessor, sparse-array, symbol-key,
    // unsupported-type, non-finite-number, negative-zero, cycle, too-long,
    // detector-threw, ...) maps to the same typed reason.
    return { ok: false, reason: 'invalid-input' };
  }
  const request = validateRequest(snapshot.value);
  if (request === null) {
    return { ok: false, reason: 'invalid-input' };
  }
  const selection = selectForOrg
    ? selectSelected(request, isProxy, selectForOrg)
    : { ok: true, events: builtInSelectForOrg(request.events, request.organizationId) };
  if (!selection.ok) {
    return { ok: false, reason: 'foreign-event-leak' };
  }
  const selected = selection.events;
  // Duplicate ids are refused within the requested organisation's stream only,
  // checked after selection, in input order.
  const seen = new Set<string>();
  for (let index = 0; index < selected.length; index += 1) {
    const id = selected[index].eventId;
    if (seen.has(id)) {
      return { ok: false, reason: 'invalid-input' };
    }
    seen.add(id);
  }
  let startIndex = 0;
  if (request.afterCursor !== null) {
    let matched = -1;
    for (let index = 0; index < selected.length; index += 1) {
      if (selected[index].eventId === request.afterCursor) {
        matched = index;
        break;
      }
    }
    if (matched < 0) {
      // Includes a cursor naming another organisation's event: such an event
      // never appears in the selected stream and its id is not revealed.
      return { ok: false, reason: 'unknown-cursor' };
    }
    startIndex = matched + 1;
  }
  const encoder = new TextEncoder();
  // The encodings a line belonging to the requested organisation may carry:
  // its JSON string, and — when it is the default organisation — the `null`
  // an omitted or null `organizationId` normalizes to.
  const expectedOrgField = `"organizationId":${JSON.stringify(request.organizationId)}`;
  const expectedOrgFields = request.organizationId === DEFAULT_ORGANIZATION_ID
    ? [expectedOrgField, '"organizationId":null']
    : [expectedOrgField];
  const lines: string[] = [];
  let lastCursor: string | null = null;
  for (let index = startIndex; index < selected.length && lines.length < request.limit; index += 1) {
    const event = selected[index];
    // Defence-in-depth leak guard on the serialized line: the key order is
    // fixed, so the unescaped `"organizationId":<value>` fragment must equal
    // the requested organisation's encoding exactly. An unescaped `"` can
    // never occur inside a JSON string value, so this fragment can only be
    // the real key. No JSON.parse (hostile-input ratchet), no echo of input.
    const rawLine = serializeAuthorityOrgEvent(event);
    if (!expectedOrgFields.some((fragment) => rawLine.includes(fragment))) {
      return { ok: false, reason: 'foreign-event-leak' };
    }
    const line = rawLine
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    if (encoder.encode(line).length > MAX_AUTHORITY_ORG_EXPORT_LINE_BYTES) {
      return { ok: false, reason: 'line-too-long' };
    }
    lines.push(line);
    lastCursor = event.eventId;
  }
  return { ok: true, lines: lines, nextCursor: lines.length === 0 ? null : lastCursor };
}

/**
 * Runs the bounded selector seam: whatever it returns is snapshot once (never
 * iterated with `for...of`, so a hostile `[Symbol.iterator]` can never yield
 * forever) and fully re-validated; any failure is `foreign-event-leak`.
 */
function selectSelected(
  request: { events: readonly AuthorityOrgExportEvent[]; organizationId: string },
  isProxy: IsProxy,
  selectForOrg: AuthorityOrgEventSelector,
): { ok: true; events: readonly AuthorityOrgExportEvent[] } | { ok: false } {
  let selectedRaw: unknown;
  try {
    selectedRaw = selectForOrg(request.events, request.organizationId);
  } catch {
    // A throwing selector must not break the never-throws guarantee; treat
    // its failure as a potential foreign-event leak and refuse the export.
    return { ok: false };
  }
  const snapshot = snapshotPlainData(selectedRaw, isProxy, AUTHORITY_ORG_EXPORT_SELECTOR_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return { ok: false };
  }
  const snapshotArray = snapshot.value as readonly unknown[];
  const selected: AuthorityOrgExportEvent[] = [];
  for (let index = 0; index < snapshotArray.length; index += 1) {
    const event = validateEvent(snapshotArray[index]);
    if (event === null || eventOrganizationId(event) !== request.organizationId) {
      return { ok: false };
    }
    selected.push(event);
  }
  return { ok: true, events: selected };
}

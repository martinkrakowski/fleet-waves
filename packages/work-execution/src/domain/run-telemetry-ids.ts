/**
 * The pure domain of run telemetry ids (plan §3.2 "Ids", §3.3 dispositions,
 * §3.4 deterministic ids): everything sent to a telemetry route is derived,
 * never propagated. `v1` of the schema is in every hash input through
 * TELEMETRY_HASH_PREFIX. The domain never sees the installation's salt: the
 * HMAC-SHA256 function arrives as a `TelemetryHmac` built by infrastructure,
 * the domain builds every message string, slices the bytes, hex-encodes them
 * and applies the all-zero rule. Operator-chosen ids, journalled keys, trace
 * roots and span identities are opaque tokens (frozen empty objects whose text
 * lives in a module-private WeakMap), so nothing serialisable carries a raw id
 * out of this module. Every trace-root and span-identity text is built by
 * `identityText`: components are percent-encoded with `encodeURIComponent`
 * before being joined with `/`, so no two distinct component tuples collide.
 */

import { AGY_GUARD_CALL_POINTS, type AgyGuardCallPoint } from './agy-guard-check.js';
import { parseLaneRunKey, REQUEST_ID_PATTERN } from './lane-run-keys.js';
import { readExactPlainRecord } from './plain-record-reads.js';
import { LANE_RUN_ID_PATTERN, LANE_RUN_MAX_ROUND } from './lane-run-records.js';

/** `fleet.telemetry.schema`; a mapping change that must replace sent spans bumps it with the prefix (plan §3.4). */
export const TELEMETRY_SCHEMA_VERSION = 1 as const;
/** In every hash input (plan §3.4). */
export const TELEMETRY_HASH_PREFIX = 'fleet-telemetry/v1';

export const TELEMETRY_DIGEST_PATTERN = /^[0-9a-f]{16}$/;
export const TELEMETRY_TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
export const TELEMETRY_SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
export const TELEMETRY_FINGERPRINT_PATTERN = /^[0-9a-f]{8}$/;

/** The longest raw id or key a hash input accepts (UTF-16 code units). */
export const TELEMETRY_HASH_INPUT_MAX_LENGTH = 1024;

/**
 * HMAC-SHA256 keyed with the installation's telemetry salt (plan §3.2, D14), built by infrastructure.
 * It returns the 32-byte MAC of the UTF-8 bytes of `message`. The domain never sees the salt.
 * `message` contains raw operator ids and journalled keys: the implementation must never log,
 * retain or persist it, and must not memoise MACs to disk.
 */
export type TelemetryHmac = (message: string) => Uint8Array;

/** The `<kind>` of a digest's hash input (plan §3.2). A prior attempt uses `attempt`. */
export const TELEMETRY_DIGEST_KINDS = ['work-order', 'attempt', 'project', 'seat-label'] as const;
export type TelemetryDigestKind = (typeof TELEMETRY_DIGEST_KINDS)[number];

declare const HASH_INPUT_BRAND: unique symbol;
declare const TRACE_ROOT_BRAND: unique symbol;
declare const SPAN_IDENTITY_BRAND: unique symbol;

/** An operator-chosen id or a journalled key: hash input only, never serialisable (`JSON.stringify` gives `{}`). */
export type TelemetryHashInput = { readonly [HASH_INPUT_BRAND]: true };
/** `run/<runId>` or `attempt/<attemptId>` (plan §3.4 "Trace root"). */
export type TelemetryTraceRoot = { readonly [TRACE_ROOT_BRAND]: true };
/** One identity of the §3.4 table. */
export type TelemetrySpanIdentity = { readonly [SPAN_IDENTITY_BRAND]: true };

const HASH_INPUT_TEXT = new WeakMap<object, string>();
const TRACE_ROOT_TEXT = new WeakMap<object, string>();
const SPAN_IDENTITY_TEXT = new WeakMap<object, string>();

/** A frozen empty object registered with its text; the only way a token is made. */
function mint<T>(registry: WeakMap<object, string>, text: string): T {
  const token = Object.freeze({});
  registry.set(token, text);
  return token as unknown as T;
}

/** The registered text of a token, or null for anything this module did not mint. */
function readText(registry: WeakMap<object, string>, token: unknown): string | null {
  if (typeof token !== 'object' || token === null) {
    return null;
  }
  return registry.get(token) ?? null;
}

/** An unpaired UTF-16 surrogate: `encodeURIComponent` throws on it, so such a value is never a hash input. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Wrap a raw operator id or journalled key. No Unicode normalisation: the text is hashed exactly
 * as stored in the record, and normalising it would change every id derived from it.
 * Null unless a non-empty, well-formed string of at most 1024 code units.
 */
export function telemetryHashInput(value: unknown): TelemetryHashInput | null {
  try {
    if (typeof value !== 'string' || value.length === 0 || value.length > TELEMETRY_HASH_INPUT_MAX_LENGTH || LONE_SURROGATE.test(value)) {
      return null;
    }
    return mint(HASH_INPUT_TEXT, value);
  } catch {
    return null;
  }
}

/** Calls `hmac(message)`: null when it throws or the result is not a Uint8Array of at least 32 bytes. */
function macOf(hmac: TelemetryHmac, message: string): Uint8Array | null {
  try {
    const mac = hmac(message);
    if (!(mac instanceof Uint8Array) || mac.length < 32) {
      return null;
    }
    return mac;
  } catch {
    return null;
  }
}

/** The first `count` bytes as lowercase hex. */
function hexOf(bytes: Uint8Array, count: number): string {
  return Array.from(bytes.subarray(0, count), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The first `count` bytes as hex with the all-zero rule applied: when every
 * copied byte is 0, the last bit of the last byte flips, because an all-zero
 * id is invalid in OTLP (plan §3.4). Only trace and span ids use this rule;
 * digests and the fingerprint do not.
 */
function idHexOf(bytes: Uint8Array, count: number): string {
  const copy = new Uint8Array(bytes.subarray(0, count));
  let allZero = true;
  for (const byte of copy) {
    if (byte !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) {
    copy[count - 1] ^= 1;
  }
  return hexOf(copy, count);
}

/** First 16 hex of HMAC-SHA256(salt, kind + ':' + id) (plan §3.2, D14). Null on any bad input. */
export function telemetryDigest(
  hmac: TelemetryHmac,
  kind: TelemetryDigestKind,
  input: TelemetryHashInput,
): string | null {
  try {
    if (!(TELEMETRY_DIGEST_KINDS as readonly string[]).includes(kind)) {
      return null;
    }
    const text = readText(HASH_INPUT_TEXT, input);
    if (text === null) {
      return null;
    }
    const mac = macOf(hmac, kind + ':' + text);
    if (mac === null) {
      return null;
    }
    return hexOf(mac, 8);
  } catch {
    return null;
  }
}

/** First 8 hex of HMAC-SHA256(salt, 'fleet-telemetry/v1/fingerprint') (plan §3.2). */
export function telemetrySaltFingerprint(hmac: TelemetryHmac): string | null {
  try {
    const mac = macOf(hmac, TELEMETRY_HASH_PREFIX + '/fingerprint');
    if (mac === null) {
      return null;
    }
    return hexOf(mac, 4);
  } catch {
    return null;
  }
}

/**
 * The text of a trace root or a span identity: the literal `kind` word
 * followed by `/` + `encodeURIComponent(component)` for each component, so a
 * `/` inside a component becomes `%2F` and a `%` becomes `%25` and no two
 * distinct component tuples produce the same text. The kind word and any
 * fixed literal segment passed as a component (like `msg` or the `r` of a
 * round) are module constants, never encoded user input.
 */
function identityText(kind: string, ...components: readonly string[]): string {
  let text = kind;
  for (const component of components) {
    text += '/' + encodeURIComponent(component);
  }
  return text;
}

/** `run/<runId>`; null unless runId matches LANE_RUN_ID_PATTERN. */
export function runTraceRoot(runId: unknown): TelemetryTraceRoot | null {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return null;
    }
    return mint(TRACE_ROOT_TEXT, identityText('run', runId));
  } catch {
    return null;
  }
}

/** `attempt/<attemptId>` for a hand-run attempt (plan §3.1, §3.4). */
export function attemptTraceRoot(attemptId: TelemetryHashInput): TelemetryTraceRoot | null {
  try {
    const text = readText(HASH_INPUT_TEXT, attemptId);
    if (text === null) {
      return null;
    }
    return mint(TRACE_ROOT_TEXT, identityText('attempt', text));
  } catch {
    return null;
  }
}

/** `seat-call/<callId>` for one plan-billed seat call; callId is a minted opaque id, hash input only. */
export function seatCallTraceRoot(callId: TelemetryHashInput): TelemetryTraceRoot | null {
  try {
    const text = readText(HASH_INPUT_TEXT, callId);
    if (text === null) {
      return null;
    }
    return mint(TRACE_ROOT_TEXT, identityText('seat-call', text));
  } catch {
    return null;
  }
}

/** First 16 bytes (32 hex) of HMAC-SHA256(salt, 'fleet-telemetry/v1/trace/' + root), all-zero rule applied. */
export function telemetryTraceId(hmac: TelemetryHmac, root: TelemetryTraceRoot): string | null {
  try {
    const text = readText(TRACE_ROOT_TEXT, root);
    if (text === null) {
      return null;
    }
    const mac = macOf(hmac, TELEMETRY_HASH_PREFIX + '/trace/' + text);
    if (mac === null) {
      return null;
    }
    return idHexOf(mac, 16);
  } catch {
    return null;
  }
}

/** First 8 bytes (16 hex) of HMAC-SHA256(salt, 'fleet-telemetry/v1/span/' + root + '/' + identity), all-zero rule applied. */
export function telemetrySpanId(
  hmac: TelemetryHmac,
  root: TelemetryTraceRoot,
  identity: TelemetrySpanIdentity,
): string | null {
  try {
    const rootText = readText(TRACE_ROOT_TEXT, root);
    const identityText = readText(SPAN_IDENTITY_TEXT, identity);
    if (rootText === null || identityText === null) {
      return null;
    }
    const mac = macOf(hmac, TELEMETRY_HASH_PREFIX + '/span/' + rootText + '/' + identityText);
    if (mac === null) {
      return null;
    }
    return idHexOf(mac, 8);
  } catch {
    return null;
  }
}

// A span kind added later must name its durable source in plan §3.4's table
// and get its own builder here before it ships. Every builder routes its text
// through `identityText`, which percent-encodes each component with
// `encodeURIComponent` before joining with `/`.

/** `root`: the root span of a conducted run. */
export function runRootIdentity(): TelemetrySpanIdentity {
  return mint(SPAN_IDENTITY_TEXT, identityText('root'));
}

/** `seat-call`: the single root span of a seat-call trace. */
export function seatCallRootIdentity(): TelemetrySpanIdentity {
  return mint(SPAN_IDENTITY_TEXT, identityText('seat-call'));
}

/** `attempt/<attemptId>`: the attempt AGENT span (both trace kinds) and the root of a hand-run trace. */
export function attemptIdentity(attemptId: TelemetryHashInput): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, attemptId);
    if (text === null) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('attempt', text));
  } catch {
    return null;
  }
}

/** `round/r<round>`; round an integer 0..LANE_RUN_MAX_ROUND. */
export function roundIdentity(round: unknown): TelemetrySpanIdentity | null {
  try {
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > LANE_RUN_MAX_ROUND) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('round', 'r' + String(round)));
  } catch {
    return null;
  }
}

/** `key/<key>`: a keyed step or a stop request; only a key parseLaneRunKey reads as kind `step` or `stop`. */
export function journalKeyIdentity(key: TelemetryHashInput): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, key);
    if (text === null) {
      return null;
    }
    const parsed = parseLaneRunKey(text);
    if (parsed === null || (parsed.kind !== 'step' && parsed.kind !== 'stop')) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('key', text));
  } catch {
    return null;
  }
}

/** `usage/<attemptId>`: the usage aggregate. */
export function usageIdentity(attemptId: TelemetryHashInput): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, attemptId);
    if (text === null) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('usage', text));
  } catch {
    return null;
  }
}

/** `usage/<attemptId>/msg/<messageId>`: one per-call LLM span (OT6). */
export function usageCallIdentity(
  attemptId: TelemetryHashInput,
  messageId: TelemetryHashInput,
): TelemetrySpanIdentity | null {
  try {
    const attemptText = readText(HASH_INPUT_TEXT, attemptId);
    const messageText = readText(HASH_INPUT_TEXT, messageId);
    if (attemptText === null || messageText === null) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('usage', attemptText, 'msg', messageText));
  } catch {
    return null;
  }
}

/**
 * `agy-guard/<attemptId>/r<dispatchRevision>/<callPoint>/<ordinal>`: one guard check of one dispatch of the
 * attempt. The ordinal is the check's place among the recorded checks of the same call point, from 0.
 */
export function agyGuardIdentity(
  attemptId: TelemetryHashInput,
  dispatchRevision: number,
  callPoint: AgyGuardCallPoint,
  ordinal: number,
): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, attemptId);
    if (text === null || !Number.isSafeInteger(dispatchRevision) || !AGY_GUARD_CALL_POINTS.includes(callPoint) || !Number.isSafeInteger(ordinal)) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('agy-guard', text, `r${dispatchRevision}`, callPoint, String(ordinal)));
  } catch {
    return null;
  }
}

/** `ci/<entryId>`: the CI wait opened by a `watching-ci` conduct entry; entryId must match REQUEST_ID_PATTERN (a ULID). */
export function ciWaitIdentity(entryId: unknown): TelemetrySpanIdentity | null {
  try {
    if (typeof entryId !== 'string' || !REQUEST_ID_PATTERN.test(entryId)) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('ci', entryId));
  } catch {
    return null;
  }
}

/** `verification/<receiptId>`: a gate receipt of a hand-run trace. */
export function verificationReceiptIdentity(receiptId: TelemetryHashInput): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, receiptId);
    if (text === null) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('verification', text));
  } catch {
    return null;
  }
}

/** `review/<receiptId>`: a review receipt of a hand-run trace. */
export function reviewReceiptIdentity(receiptId: TelemetryHashInput): TelemetrySpanIdentity | null {
  try {
    const text = readText(HASH_INPUT_TEXT, receiptId);
    if (text === null) {
      return null;
    }
    return mint(SPAN_IDENTITY_TEXT, identityText('review', text));
  } catch {
    return null;
  }
}

export const TELEMETRY_ROUTES = ['collector', 'phoenix'] as const;
export type TelemetryRoute = (typeof TELEMETRY_ROUTES)[number];
/** Why a span was rejected: a class, never a value or a response body. */
export const TELEMETRY_REJECT_REASONS = ['invalid', 'too-large', 'partial-rejected', 'http-4xx'] as const;
export type TelemetryRejectReason = (typeof TELEMETRY_REJECT_REASONS)[number];
/** What a failed export records: never the endpoint, a header or a body (plan §3.2 test 6, §3.5). */
export const TELEMETRY_ERROR_KINDS = ['timeout', 'network', 'auth', 'http-4xx', 'http-5xx', 'partial', 'salt-mismatch'] as const;
export type TelemetryErrorKind = (typeof TELEMETRY_ERROR_KINDS)[number];

/**
 * `expired` is final: the span was recorded as pending, but nothing in the state directory yields it any
 * more, so it can never be sent. It is a stored state of its own so that giving a span up is counted.
 */
export type SpanDisposition =
  | { readonly state: 'pending' }
  | { readonly state: 'expired' }
  | { readonly state: 'exported'; readonly route: TelemetryRoute }
  | { readonly state: 'rejected'; readonly reason: TelemetryRejectReason };

/**
 * The one validator behind `spanDispositionText`, `isFinalSpanDisposition`
 * and the object path of dispositions: null unless `value` is a plain object
 * with exactly the keys of one known state and valid field values (`route` in
 * TELEMETRY_ROUTES, `reason` in TELEMETRY_REJECT_REASONS). It never echoes an
 * unvalidated string and never throws.
 */
function validateSpanDisposition(value: unknown): SpanDisposition | null {
  try {
    const bare = readExactPlainRecord(value, ['state']);
    if (bare?.state === 'pending' || bare?.state === 'expired') {
      return { state: bare.state };
    }
    const exported = readExactPlainRecord(value, ['state', 'route']);
    if (exported?.state === 'exported' && isOneOf(exported.route, TELEMETRY_ROUTES)) {
      return { state: 'exported', route: exported.route as TelemetryRoute };
    }
    const rejected = readExactPlainRecord(value, ['state', 'reason']);
    if (rejected?.state === 'rejected' && isOneOf(rejected.reason, TELEMETRY_REJECT_REASONS)) {
      return { state: 'rejected', reason: rejected.reason as TelemetryRejectReason };
    }
    return null;
  } catch {
    return null;
  }
}

function isOneOf(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === 'string' && allowed.includes(value);
}

/** `pending`, `expired`, `exported@<route>` or `rejected:<reason>`; null for anything that is not a valid disposition. */
export function spanDispositionText(disposition: unknown): string | null {
  try {
    const valid = validateSpanDisposition(disposition);
    if (valid === null) {
      return null;
    }
    if (valid.state === 'exported') {
      return 'exported@' + valid.route;
    }
    if (valid.state === 'rejected') {
      return 'rejected:' + valid.reason;
    }
    return valid.state;
  } catch {
    return null;
  }
}

/** The inverse; null for anything else (case-sensitive, no whitespace). */
export function parseSpanDispositionText(value: unknown): SpanDisposition | null {
  try {
    if (typeof value !== 'string') {
      return null;
    }
    if (value === 'pending' || value === 'expired') {
      return { state: value };
    }
    if (value.startsWith('exported@')) {
      const route = value.slice('exported@'.length);
      if ((TELEMETRY_ROUTES as readonly string[]).includes(route)) {
        return { state: 'exported', route: route as TelemetryRoute };
      }
      return null;
    }
    if (value.startsWith('rejected:')) {
      const reason = value.slice('rejected:'.length);
      if ((TELEMETRY_REJECT_REASONS as readonly string[]).includes(reason)) {
        return { state: 'rejected', reason: reason as TelemetryRejectReason };
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** True for a valid `exported`, `rejected` or `expired` disposition; false (never a throw) for anything else. */
export function isFinalSpanDisposition(disposition: unknown): boolean {
  const valid = validateSpanDisposition(disposition);
  return valid !== null && valid.state !== 'pending';
}

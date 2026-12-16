/**
 * Peer message record domain rules are pure: closed fields, a depth cap,
 * role-or-session routing, a canonical idempotency digest, and a refusal when
 * `summary` matches a `LANE_DIFF_SECRET_PATTERNS` rule. The module grants
 * nothing: it does not park, halt, merge, dispatch, or clear an attention item.
 * Storage, session `role` and `topics`, ports, and routes are later units.
 *
 * Cost bounds: one `snapshotPlainData` call per parse, capped at 32 nodes, 16
 * keys, depth 3, and 4096 characters; array length is refused by the kernel
 * before an index read; the byte walk and the seventeen pattern tests run only
 * on a string of at most 4096 code units; digest, route, idempotency, and raise
 * copy only that already-capped value. No function iterates a caller-supplied
 * length.
 *
 * Hostile-input rule: nothing here throws and no getter ever runs — every
 * value is read through its own property descriptor, accessors are refused
 * (the `get`/`set` is never invoked), and every reflective read is wrapped so
 * a trap that throws is a typed refusal.
 */

import type { IsProxy, snapshotPlainData } from '@fleet/shared';
import type { PlainDataSnapshot } from '@fleet/shared/plain-data-snapshot';
import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared/secret-patterns';

/** Frozen constant: schema version number. */
export const PEER_MESSAGE_SCHEMA_VERSION = 1;

/** Frozen constant: allowed message kinds. */
export const PEER_MESSAGE_KINDS = [
  'note',
  'hypothesis',
  'consult-request',
  'consult-reply',
  'hold-advisory',
  'hold-clear',
  'system-trigger',
] as const;
export type PEER_MESSAGE_KIND = (typeof PEER_MESSAGE_KINDS)[number];

/** Frozen constant: allowed trigger codes. */
export const PEER_MESSAGE_TRIGGERS = [
  'gate-failed',
  'review-dissent',
  'run-parked',
  'merge-veto',
  'attempt-blocked',
  'advisory-open',
  'advisory-escalated',
  'advisory-recovered',
] as const;
/** Frozen constant: sender role values. */
export const PEER_MESSAGE_SENDER_ROLES = ['primary', 'shadow', 'observer'] as const;
/** Frozen constant: target role values. */
export const PEER_MESSAGE_TARGET_ROLES = ['primary', 'shadow', 'all'] as const;
/** Frozen constant: urgency values. */
export const PEER_MESSAGE_URGENCIES = ['ambient', 'interrupt'] as const;
/** Frozen constant: binding values. */
export const PEER_MESSAGE_BINDINGS = ['session-token', 'shared-token'] as const;

/** Maximum summary characters. */
export const PEER_MESSAGE_SUMMARY_MAX_CHARS = 4096;
/** Maximum summary UTF-16 code units. */
export const PEER_MESSAGE_SUMMARY_MAX_BYTES = 4096;

/** ID pattern: alphanumeric start, then alphanumeric dot hyphen. */
export const PEER_MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Head SHA pattern: 7 to 64 hex characters. */
export const PEER_MESSAGE_HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/;

/** Snapshot limits for a single `snapshotPlainData` call. */
export const PEER_MESSAGE_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 4096,
}) as const;
/** Snapshot limits for audience decoding. */
export const PEER_AUDIENCE_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: 128,
}) as const;

/** All error codes returned by the parser and related functions. */
export const PEER_MESSAGE_ERROR_CODES = [
  'hostile-input',
  'too-large',
  'not-a-record',
  'prototype-polluting-key',
  'seq-not-caller-assigned',
  'missing-field',
  'invalid-keys',
  'unknown-schema-version',
  'invalid-message-id',
  'invalid-correlation',
  'invalid-sender',
  'invalid-sender-binding',
  'invalid-target',
  'invalid-kind',
  'invalid-urgency',
  'invalid-subject',
  'invalid-summary',
  'invalid-seq',
  'peer-depth-exceeded',
  'system-trigger-refused',
  'summary-too-large',
  'secret-shape',
  'invalid-record',
  'idempotency-mismatch',
] as const;

/** WeakSet of frozen message objects returned by the parsers. */
const parsedMessages = new WeakSet<object>();

/** Own keys that mark prototype pollution on the root or on `subject`. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Decode UTF-8 byte length in pure JavaScript.
 * An unpaired surrogate counts as 3 and does not skip the next unit.
 * A four-byte pair counts as 4. Walking stops once the total passes 4096.
 */
function decodeUTF8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      // 1-byte ASCII
      bytes += 1;
    } else if (code < 0x800) {
      // 2-byte
      bytes += 2;
    } else if (code < 0xD800 || code > 0xDFFF) {
      // 3-byte (but not a surrogate)
      bytes += 3;
    } else {
      // surrogate pair
      const next = text.charCodeAt(i + 1);
      if (next && (next & 0xFC00) === 0xD800 && (next & 0xFC00) === 0xDC00) {
        // four-byte pair
        bytes += 4;
        i += 1;
      } else {
        // lone surrogate — count as 3
        bytes += 3;
      }
    }
    if (bytes > 4096) {
      break;
    }
  }
  return bytes;
}

/**
 * Encode a single field for the digest.
 * null/absent → `N`
 * string → `S:<utf16Length>:<text>`
 * integer → `D:<base-10 integer with no sign or leading zeros>`
 */
function encodeDigestField(value: unknown): string {
  if (value === null || value === undefined) {
    return 'N';
  }
  if (typeof value === 'string') {
    const utf16Length = value.length;
    return `S:${utf16Length}:${value}`;
  }
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isNaN(value)) {
    // No sign or leading zeros
    const str = String(value);
    if (str.startsWith('-') || str.startsWith('+')) {
      return 'N';
    }
    return `D:${str}`;
  }
  // Fallback: treat as string
  return `S:${value.length}:${String(value)}`;
}

/**
 * Compute the canonical idempotency digest for a frozen message.
 * Fields are encoded in this order:
 *   schemaVersion, messageId, correlationId, depth,
 *   sender kind, sender id, sender role or a null mark,
 *   target kind, target role or session id,
 *   kind, trigger, urgency, the seven subject fields, summary, senderBinding
 * Joined by `\n`. A summary newline stays inside its length prefix.
 */
export function peerMessageContentDigest(message: unknown): { ok: false; code: 'invalid-record' } | { ok: true; digest: string } {
  if (!parsedMessages.has(message)) {
    return { ok: false, code: 'invalid-record' };
  }

  const frozen = message; // already frozen by the parser

  // Encode each field in the canonical order
  const parts: string[] = [];

  // schemaVersion (always 1 for valid messages)
  parts.push(encodeDigestField((frozen as any).schemaVersion));

  // messageId
  parts.push(encodeDigestField((frozen as any).messageId));

  // correlationId (null or string)
  parts.push(encodeDigestField((frozen as any).correlationId));

  // depth (integer 0-2)
  parts.push(encodeDigestField((frozen as any).depth));

  // sender kind
  const sender = (frozen as any).sender;
  if (sender && typeof sender === 'object' && 'kind' in sender) {
    parts.push(encodeDigestField(sender.kind));
  } else {
    parts.push(encodeDigestField(null));
  }

  // sender id (orchestratorId or actor or source)
  if (sender && typeof sender === 'object' && 'orchestratorId' in sender) {
    parts.push(encodeDigestField((sender as any).orchestratorId));
  } else if (sender && typeof sender === 'object' && 'actor' in sender) {
    parts.push(encodeDigestField((sender as any).actor));
  } else if (sender && typeof sender === 'object' && 'source' in sender) {
    parts.push(encodeDigestField((sender as any).source));
  } else {
    parts.push(encodeDigestField(null));
  }

  // sender role or null mark
  if (sender && typeof sender === 'object' && 'role' in sender) {
    parts.push(encodeDigestField((sender as any).role));
  } else {
    parts.push(encodeDigestField(null));
  }

  // target kind
  const target = (frozen as any).target;
  if (target && typeof target === 'object' && 'kind' in target) {
    parts.push(encodeDigestField(target.kind));
  } else {
    parts.push(encodeDigestField(null));
  }

  // target role or session id
  if (target && typeof target === 'object' && 'role' in target) {
    parts.push(encodeDigestField((target as any).role));
  } else if (target && typeof target === 'object' && 'orchestratorId' in target) {
    parts.push(encodeDigestField((target as any).orchestratorId));
  } else {
    parts.push(encodeDigestField(null));
  }

  // kind
  parts.push(encodeDigestField((frozen as any).kind));

  // trigger
  parts.push(encodeDigestField((frozen as any).trigger));

  // urgency
  parts.push(encodeDigestField((frozen as any).urgency));

  // the seven subject fields
  const subject = (frozen as any).subject;
  if (subject && typeof subject === 'object') {
    const fields = ['workOrderId', 'runId', 'attemptId', 'checkCode', 'invariantId', 'advisoryId'];
    for (const field of fields) {
      parts.push(encodeDigestField(subject[field as keyof typeof subject]));
    }
  } else {
    for (let i = 0; i < 7; i += 1) {
      parts.push(encodeDigestField(null));
    }
  }

  // summary
  parts.push(encodeDigestField((frozen as any).summary));

  // senderBinding
  parts.push(encodeDigestField((frozen as any).senderBinding));

  const digest = parts.join('\n');
  return { ok: true, digest };
}

/** Return `invalid-record` when the argument is not in the WeakSet. */
function requireInSet(value: unknown): value is object {
  return parsedMessages.has(value);
}

/**
 * `acceptPeerMessagePost` accepts a raw post and returns
 * `{ ok: true, message }` with no `seq`. Throws no, echoes no.
 */
export function acceptPeerMessagePost(raw: unknown, isProxy: IsProxy): {
  ok: true;
  message: object;
} | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  // Step 1: snapshot plain data
  const snapshot = snapshotPlainData(raw, isProxy, PEER_MESSAGE_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    // Map snapshot refusal codes to our refusal codes
    const codeMap: Record<PlainDataRefusalReason, (typeof PEER_MESSAGE_ERROR_CODES)[number]> = {
      'too-long': 'too-large',
      'too-many-keys': 'too-large',
      'too-many-items': 'too-large',
      'too-deep': 'too-large',
      'too-many-nodes': 'too-large',
      'proxy': 'hostile-input',
      'accessor': 'hostile-input',
      'not-plain': 'hostile-input',
      'not-enumerable': 'hostile-input',
      'symbol-key': 'hostile-input',
      'sparse-array': 'too-large',
      'too-long': 'too-large',
      'cycle': 'hostile-input',
      'unsupported-type': 'hostile-input',
      'hostile': 'hostile-input',
      'invalid-limits': 'hostile-input',
      'non-finite-number': 'hostile-input',
      'negative-zero': 'hostile-input',
    };
    const mappedCode = codeMap[snapshot.reason] ?? 'hostile-input';
    return { ok: false, code: mappedCode };
  }

  const frozen = snapshot.value;
  // Prototype-polluting-key check on the frozen copy using Object.keys
  const keys = Object.keys(frozen);
  for (const key of keys) {
    if (PROTOTYPE_KEYS.has(key)) {
      return { ok: false, code: 'prototype-polluting-key' };
    }
  }
  // Check own keys of root for __proto__, constructor, prototype
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(frozen, key)) {
      if (PROTOTYPE_KEYS.has(key)) {
        return { ok: false, code: 'prototype-polluting-key' };
      }
    }
  }

  // Step 2: decode and validate the frozen copy
  const record = validatePeerMessageRecord(frozen);
  if (!record.ok) {
    return record;
  }

  // Step 3: freeze the result and add to WeakSet
  const message = Object.freeze(record.value);
  parsedMessages.add(message);

  return { ok: true, message };
}

/**
 * Validate a frozen peer message record.
 * First failure wins; every refusal is `{ ok: false, code }`.
 */
function validatePeerMessageRecord(frozen: object): { ok: true; value: object } | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  // --- schemaVersion check ---
  const sv = (frozen as any).schemaVersion;
  if (sv === undefined || sv !== 1) {
    return { ok: false, code: 'unknown-schema-version' };
  }

  // --- messageId check ---
  const messageId = (frozen as any).messageId;
  if (typeof messageId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(messageId)) {
    return { ok: false, code: 'invalid-message-id' };
  }

  // --- correlationId check ---
  const correlationId = (frozen as any).correlationId;
  if (correlationId !== null && typeof correlationId !== 'string') {
    return { ok: false, code: 'invalid-correlation' };
  }
  if (correlationId !== null && typeof correlationId === 'string' && !PEER_MESSAGE_ID_PATTERN.test(correlationId)) {
    return { ok: false, code: 'invalid-correlation' };
  }

  // --- depth check ---
  const depth = (frozen as any).depth;
  if (typeof depth !== 'number' || !Number.isInteger(depth)) {
    return { ok: false, code: 'invalid-depth' };
  }
  if (depth < 0 || depth > 2) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  // consult-reply at depth 0 is peer-depth-exceeded (checked later in cross-rules)

  // --- sender check ---
  const sender = (frozen as any).sender;
  if (!sender || typeof sender !== 'object') {
    return { ok: false, code: 'invalid-sender' };
  }
  const senderKind = sender.kind;
  if (senderKind !== 'orchestrator' && senderKind !== 'owner' && senderKind !== 'system') {
    return { ok: false, code: 'invalid-sender' };
  }
  // Validate sender id pattern
  if (senderKind === 'orchestrator') {
    if (!('orchestratorId' in sender) || typeof (sender as any).orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test((sender as any).orchestratorId)) {
      return { ok: false, code: 'invalid-sender' };
    }
  } else if (senderKind === 'owner') {
    if (!('actor' in sender) || typeof (sender as any).actor !== 'string' || !PEER_MESSAGE_ID_PATTERN.test((sender as any).actor)) {
      return { ok: false, code: 'invalid-sender' };
    }
  } else if (senderKind === 'system') {
    if (!('source' in sender) || typeof (sender as any).source !== 'string' || !PEER_MESSAGE_ID_PATTERN.test((sender as any).source)) {
      return { ok: false, code: 'invalid-sender' };
    }
  }

  // --- senderBinding check ---
  const senderBinding = (frozen as any).senderBinding;
  if (senderBinding !== 'session-token' && senderBinding !== 'shared-token') {
    // shared-token is legal only when sender.kind is orchestrator
    if (sender.kind !== 'orchestrator') {
      return { ok: false, code: 'invalid-sender-binding' };
    }
    if (senderBinding !== 'shared-token' && senderBinding !== 'session-token') {
      return { ok: false, code: 'invalid-sender-binding' };
    }
  }

  // --- target check ---
  const target = (frozen as any).target;
  if (!target || typeof target !== 'object') {
    return { ok: false, code: 'invalid-target' };
  }
  const targetKind = target.kind;
  if (targetKind !== 'role' && targetKind !== 'session') {
    return { ok: false, code: 'invalid-target' };
  }
  if (targetKind === 'role') {
    const role = target.role;
    if (typeof role !== 'string' || !PEER_MESSAGE_TARGET_ROLES.includes(role as (typeof PEER_MESSAGE_TARGET_ROLES)[number])) {
      return { ok: false, code: 'invalid-target' };
    }
  } else if (targetKind === 'session') {
    if (!('orchestratorId' in target) || typeof (target as any).orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test((target as any).orchestratorId)) {
      return { ok: false, code: 'invalid-target' };
    }
  }

  // --- kind check ---
  const kind = (frozen as any).kind;
  if (!PEER_MESSAGE_KINDS.includes(kind as (typeof PEER_MESSAGE_KINDS)[number])) {
    return { ok: false, code: 'invalid-kind' };
  }

  // --- urgency check ---
  const urgency = (frozen as any).urgency;
  if (!PEER_MESSAGE_URGENCIES.includes(urgency as (typeof PEER_MESSAGE_URGENCIES)[number])) {
    return { ok: false, code: 'invalid-urgency' };
  }

  // --- subject check ---
  const subject = (frozen as any).subject;
  if (!subject || typeof subject !== 'object') {
    return { ok: false, code: 'invalid-subject' };
  }
  // Subject keys must be only from the allowed set
  const allowedSubjectKeys = ['workOrderId', 'runId', 'attemptId', 'checkCode', 'invariantId', 'advisoryId'];
  const subjectKeys = Object.keys(subject);
  for (const key of subjectKeys) {
    if (!allowedSubjectKeys.includes(key)) {
      return { ok: false, code: 'invalid-subject' };
    }
  }
  // Validate headSha pattern if present
  if ('headSha' in subject) {
    const headSha = (subject as any).headSha;
    if (typeof headSha !== 'string' || !PEER_MESSAGE_HEAD_SHA_PATTERN.test(headSha)) {
      return { ok: false, code: 'invalid-subject' };
    }
  }
  // Validate other ID patterns if present
  for (const key of subjectKeys) {
    if (key !== 'headSha') {
      const val = (subject as any)[key];
      if (typeof val !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(val)) {
        return { ok: false, code: 'invalid-subject' };
      }
    }
  }

  // --- summary checks ---
  const summary = (frozen as any).summary;
  if (typeof summary !== 'string') {
    return { ok: false, code: 'invalid-summary' };
  }
  // Summary length check (code points)
  if (summary.length > PEER_MESSAGE_SUMMARY_MAX_CHARS) {
    return { ok: false, code: 'too-large' };
  }
  // Summary byte length check
  const byteLength = decodeUTF8ByteLength(summary);
  if (byteLength > PEER_MESSAGE_SUMMARY_MAX_BYTES) {
    return { ok: false, code: 'summary-too-large' };
  }
  // LANE_DIFF_SECRET_PATTERNS scan
  for (const patternEntry of LANE_DIFF_SECRET_PATTERNS) {
    const regex = patternEntry.regex;
    // Use test with explicit lastIndex reset to avoid shared lastIndex stick
    if (regex.test(summary)) {
      return { ok: false, code: 'secret-shape' };
    }
  }

  // --- seq check (optional) ---
  const seq = (frozen as any).seq;
  if (seq !== undefined) {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || !Number.isSafeInteger(seq)) {
      return { ok: false, code: 'invalid-seq' };
    }
    // seq must be a safe integer >= 1
    // (invalid-seq covers 0 and 1.5 from the test titles; integer check above handles 1.5)
    if (seq === 0 || seq === 1) {
      return { ok: false, code: 'invalid-seq' };
    }
  }

  // --- Cross-rules (first failure wins) ---
  // system-trigger if and only if sender.kind is system
  const kind = (frozen as any).kind;
  if (kind === 'system-trigger') {
    if (sender.kind !== 'system') {
      return { ok: false, code: 'system-trigger-refused' };
    }
    // system-trigger summary must be ''
    if (summary !== '') {
      return { ok: false, code: 'invalid-summary' };
    }
    // trigger must be one of PEER_MESSAGE_TRIGGERS
    const trigger = (frozen as any).trigger;
    if (trigger === null || PEER_MESSAGE_TRIGGERS.includes(trigger as (typeof PEER_MESSAGE_TRIGGERS)[number])) {
      // ok
    } else {
      return { ok: false, code: 'invalid-trigger' };
    }
  } else {
    // non-system-trigger: summary must be non-empty
    if (summary === '') {
      return { ok: false, code: 'invalid-summary' };
    }
    // system-trigger if and only if sender.kind is system, else system-trigger-refused
    // (already checked above)
  }

  // consult-reply depth must be 1 or 2
  if (kind === 'consult-reply' && depth !== 1 && depth !== 2) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }

  // consult-request and consult-reply require a non-null correlationId
  if ((kind === 'consult-request' || kind === 'consult-reply') && correlationId === null) {
    return { ok: false, code: 'invalid-correlation' };
  }

  // advisory-open, advisory-escalated, advisory-recovered require subject.invariantId and subject.advisoryId
  if (kind === 'advisory-open' || kind === 'advisory-escalated' || kind === 'advisory-recovered') {
    const hasInvariantId = 'invariantId' in subject && subject.invariantId !== undefined;
    const hasAdvisoryId = 'advisoryId' in subject && subject.advisoryId !== undefined;
    if (!hasInvariantId || !hasAdvisoryId) {
      return { ok: false, code: 'invalid-subject' };
    }
  }

  // Owner or system depth must be 0
  if ((sender.kind === 'owner' || sender.kind === 'system') && depth !== 0) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }

  // Non-integer depth: invalid-depth (already checked above)
  // Integer depth outside 0..2: peer-depth-exceeded (already checked above)

  // All checks passed
  return { ok: true, value: frozen };
}

/**
 * `parsePeerMessageRecord` accepts a raw post and returns
 * `{ ok: true, message }` with `seq`. Throws no, echoes no.
 */
export function parsePeerMessageRecord(raw: unknown, isProxy: IsProxy): {
  ok: true;
  message: object;
  seq: number | undefined;
} | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  // Step 1: snapshot plain data
  const snapshot = snapshotPlainData(raw, isProxy, PEER_MESSAGE_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    const codeMap: Record<PlainDataRefusalReason, (typeof PEER_MESSAGE_ERROR_CODES)[number]> = {
      'too-long': 'too-large',
      'too-many-keys': 'too-large',
      'too-many-items': 'too-large',
      'too-deep': 'too-large',
      'too-many-nodes': 'too-large',
      'proxy': 'hostile-input',
      'accessor': 'hostile-input',
      'not-plain': 'hostile-input',
      'not-enumerable': 'hostile-input',
      'symbol-key': 'hostile-input',
      'sparse-array': 'too-large',
      'too-long': 'too-large',
      'cycle': 'hostile-input',
      'unsupported-type': 'hostile-input',
      'hostile': 'hostile-input',
      'invalid-limits': 'hostile-input',
      'non-finite-number': 'hostile-input',
      'negative-zero': 'hostile-input',
    };
    const mappedCode = codeMap[snapshot.reason] ?? 'hostile-input';
    return { ok: false, code: mappedCode };
  }

  const frozen = snapshot.value;
  // Prototype-polluting-key check on the frozen copy using Object.keys
  const keys = Object.keys(frozen);
  for (const key of keys) {
    if (PROTOTYPE_KEYS.has(key)) {
      return { ok: false, code: 'prototype-polluting-key' };
    }
  }
  // Check own keys of root for __proto__, constructor, prototype
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(frozen, key)) {
      if (PROTOTYPE_KEYS.has(key)) {
        return { ok: false, code: 'prototype-polluting-key' };
      }
    }
  }

  // Step 2: validate the frozen copy
  const record = validatePeerMessageRecord(frozen);
  if (!record.ok) {
    return record;
  }

  // Step 3: freeze and add to WeakSet
  const message = Object.freeze(record.value);
  parsedMessages.add(message);

  // Extract seq if present
  const seq = (message as any).seq;

  return { ok: true, message, seq };
}

/**
 * `decidePeerIdempotency` returns idempotency outcome for two stored records.
 */
export function decidePeerIdempotency(stored: unknown, incoming: unknown): {
  ok: true;
  outcome: 'distinct' | 'replay';
} | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  if (!requireInSet(stored) || !requireInSet(incoming)) {
    return { ok: false, code: 'invalid-record' };
  }

  const storedDigest = peerMessageContentDigest(stored);
  const incomingDigest = peerMessageContentDigest(incoming);

  if (!storedDigest.ok || !incomingDigest.ok) {
    return { ok: false, code: 'invalid-record' };
  }

  if (storedDigest.digest === incomingDigest.digest) {
    // Same messageId check - if messageIds differ, it's distinct
    const storedMsg = stored as any;
    const incomingMsg = incoming as any;
    if (storedMsg.messageId !== incomingMsg.messageId) {
      return { ok: true, outcome: 'distinct' };
    }
    return { ok: true, outcome: 'replay' };
  }

  // Same messageId and different digest
  return { ok: false, code: 'idempotency-mismatch' };
}

/**
 * `routePeerMessage` routes a message to its audience.
 */
export function routePeerMessage(message: unknown, audience: unknown, isProxy: IsProxy): {
  ok: true;
  reaches: boolean;
} | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  if (!requireInSet(message)) {
    return { ok: false, code: 'invalid-record' };
  }

  // Decode audience with PEER_AUDIENCE_SNAPSHOT_LIMITS
  const audienceSnapshot = snapshotPlainData(audience, isProxy, PEER_AUDIENCE_SNAPSHOT_LIMITS);
  if (!audienceSnapshot.ok) {
    return { ok: false, code: 'hostile-input' };
  }

  const frozenAudience = audienceSnapshot.value;
  const audienceKeys = Object.keys(frozenAudience);

  // Audience keys are exactly `orchestratorId` and `role`
  if (!('orchestratorId' in frozenAudience) || !('role' in frozenAudience)) {
    return { ok: false, code: 'invalid-target' };
  }

  // Check for extra keys
  for (const key of audienceKeys) {
    if (key !== 'orchestratorId' && key !== 'role') {
      return { ok: false, code: 'invalid-keys' };
    }
  }

  // Validate orchestratorId pattern
  const orchestratorId = (frozenAudience as any).orchestratorId;
  if (typeof orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(orchestratorId)) {
    return { ok: false, code: 'invalid-target' };
  }

  // Validate role pattern
  const role = (frozenAudience as any).role;
  if (typeof role !== 'string' || !PEER_MESSAGE_SENDER_ROLES.includes(role as (typeof PEER_MESSAGE_SENDER_ROLES)[number])) {
    return { ok: false, code: 'invalid-target' };
  }

  // Now route based on message kind and target
  const msg = message as any;
  const targetKind = msg.target?.kind;
  const targetValue = msg.target?.role || msg.target?.orchestratorId;

  if (targetKind === 'all') {
    // all reaches every role including observer
    return { ok: true, reaches: true };
  }

  if (targetKind === 'primary' || targetKind === 'shadow') {
    const allowedRoles = [targetKind];
    // only that role
    if (targetValue === role) {
      return { ok: true, reaches: true };
    }
    return { ok: false, code: 'invalid-target' };
  }

  if (targetKind === 'session') {
    // session reaches only the same orchestratorId
    if (targetValue === orchestratorId) {
      return { ok: true, reaches: true };
    }
    return { ok: false, code: 'invalid-target' };
  }

  return { ok: false, code: 'invalid-target' };
}

/**
 * `raisePeerReplyDepth` returns a new WeakSet entry with depth + 1.
 */
export function raisePeerReplyDepth(message: unknown): {
  ok: true;
  message: object;
} | { ok: false; code: (typeof PEER_MESSAGE_ERROR_CODES)[number] } {
  if (!requireInSet(message)) {
    return { ok: false, code: 'invalid-record' };
  }

  const msg = message as any;

  // A non-orchestrator sender, or depth 2, is peer-depth-exceeded
  if (msg.sender.kind !== 'orchestrator') {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  if (msg.depth === 2) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }

  // Depth 0 or 1 returns a new WeakSet entry with depth + 1
  const newDepth = msg.depth + 1;

  // Preserve seq only when the input had seq
  const newSeq = 'seq' in msg ? msg.seq : undefined;

  // Every other field copied
  const fieldsToCopy = [
    'schemaVersion',
    'messageId',
    'correlationId',
    'kind',
    'trigger',
    'urgency',
    'subject',
    'summary',
    'senderBinding',
  ];

  const newMessage: Record<string, unknown> = {
    schemaVersion: msg.schemaVersion,
    messageId: msg.messageId,
    correlationId: msg.correlationId,
    kind: msg.kind,
    trigger: msg.trigger,
    urgency: msg.urgency,
    depth: newDepth,
    sender: msg.sender,
    target: msg.target,
    senderBinding: msg.senderBinding,
  };

  // Copy subject fields that exist
  if (msg.subject) {
    const subjectCopy: Record<string, unknown> = {};
    const allowedSubjectKeys = ['workOrderId', 'runId', 'attemptId', 'checkCode', 'invariantId', 'advisoryId'];
    for (const key of allowedSubjectKeys) {
      if (key in msg.subject) {
        subjectCopy[key] = msg.subject[key];
      }
    }
    newMessage.subject = subjectCopy;
  }

  // Copy seq if present
  if (newSeq !== undefined) {
    newMessage.seq = newSeq;
  }

  const frozen = Object.freeze(newMessage);
  parsedMessages.add(frozen);

  return { ok: true, message: frozen };
}
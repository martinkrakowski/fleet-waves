/**
 * PB1: Peer message record, validators, depth cap, routing, and idempotency
 * digest.
 *
 * One peer message in `@fleet/operator-coordination`: closed fields, a depth
 * cap, role-or-session routing, a canonical idempotency digest, and a refusal
 * when `summary` matches a `LANE_DIFF_SECRET_PATTERNS` rule. This module
 * grants nothing: it does not park, halt, merge, dispatch, or clear an
 * attention item. Storage, session `role` and `topics`, ports, and routes are
 * later units.
 *
 * Cost bound: every caller-supplied value is decoded with ONE
 * `snapshotPlainData` call capped at 32 nodes, 16 keys, depth 3, and 4096
 * characters — an array length is refused by the kernel before any index is
 * read, so no function here ever iterates a caller-supplied length. The UTF-8
 * byte walk and the seventeen `LANE_DIFF_SECRET_PATTERNS` probes run only on a
 * string the snapshot already capped at 4096 code units, and the walk stops as
 * soon as the running total passes 4096 bytes. The digest, idempotency,
 * routing, and raise operations copy only that already-capped, already-frozen
 * value: O(1) bounded work per call, no reflection on the original input.
 *
 * Hostile-input rule: nothing here throws and no getter or Proxy trap ever
 * runs — the snapshot kernel refuses accessors, proxies, sparse arrays, and
 * lying lengths by descriptor without reading them, and every result is a
 * typed refusal value (`{ ok: false, code }`), never a thrown error. The
 * refusal never echoes input: only the fixed code comes out.
 */

import {
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataRefusalReason,
} from '@fleet/shared';

export const PEER_MESSAGE_SCHEMA_VERSION = 1;

export const PEER_MESSAGE_KINDS = Object.freeze([
  'note',
  'hypothesis',
  'consult-request',
  'consult-reply',
  'hold-advisory',
  'hold-clear',
  'system-trigger',
] as const);
export type PeerMessageKind = (typeof PEER_MESSAGE_KINDS)[number];

export const PEER_MESSAGE_TRIGGERS = Object.freeze([
  'gate-failed',
  'review-dissent',
  'run-parked',
  'merge-veto',
  'attempt-blocked',
  'advisory-open',
  'advisory-escalated',
  'advisory-recovered',
] as const);
export type PeerMessageTrigger = (typeof PEER_MESSAGE_TRIGGERS)[number];

export const PEER_MESSAGE_SENDER_ROLES = Object.freeze(['primary', 'shadow', 'observer'] as const);
export type PeerMessageSenderRole = (typeof PEER_MESSAGE_SENDER_ROLES)[number];

export const PEER_MESSAGE_TARGET_ROLES = Object.freeze(['primary', 'shadow', 'all'] as const);
export type PeerMessageTargetRole = (typeof PEER_MESSAGE_TARGET_ROLES)[number];

export const PEER_MESSAGE_URGENCIES = Object.freeze(['ambient', 'interrupt'] as const);
export type PeerMessageUrgency = (typeof PEER_MESSAGE_URGENCIES)[number];

export const PEER_MESSAGE_BINDINGS = Object.freeze(['session-token', 'shared-token'] as const);
export type PeerMessageBinding = (typeof PEER_MESSAGE_BINDINGS)[number];

export const PEER_MESSAGE_SUMMARY_MAX_CHARS = 4096;
export const PEER_MESSAGE_SUMMARY_MAX_BYTES = 4096;

/** Duplicated from `owner-item-records.ts` per the unit brief; do not import that file here. */
export const PEER_MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A git head abbreviation or full sha: 7–64 lowercase hex characters. */
export const PEER_MESSAGE_HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/;

export const PEER_MESSAGE_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 4096,
});

export const PEER_AUDIENCE_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: 128,
});

/** Every refusal code this module returns; a refusal is exactly `{ ok: false, code }`. */
export const PEER_MESSAGE_ERROR_CODES = Object.freeze([
  'hostile-input',
  'too-large',
  'not-a-record',
  'prototype-polluting-key',
  'seq-not-caller-assigned',
  'unknown-schema-version',
  'invalid-message-id',
  'invalid-correlation',
  'invalid-depth',
  'peer-depth-exceeded',
  'invalid-sender',
  'invalid-sender-binding',
  'invalid-target',
  'invalid-kind',
  'invalid-trigger',
  'invalid-urgency',
  'invalid-subject',
  'invalid-summary',
  'invalid-seq',
  'missing-field',
  'invalid-keys',
  'system-trigger-refused',
  'summary-too-large',
  'secret-shape',
  'idempotency-mismatch',
  'invalid-record',
] as const);
export type PeerMessageErrorCode = (typeof PEER_MESSAGE_ERROR_CODES)[number];

/** One parsed sender: closed shape, exactly one id field per kind. */
export type PeerMessageSenderRecord =
  | { readonly kind: 'orchestrator'; readonly orchestratorId: string; readonly role: PeerMessageSenderRole }
  | { readonly kind: 'owner'; readonly actor: string }
  | { readonly kind: 'system'; readonly source: string };

/** One parsed target: a broadcast role or exactly one session id. */
export type PeerMessageTargetRecord =
  | { readonly kind: 'role'; readonly role: PeerMessageTargetRole }
  | { readonly kind: 'session'; readonly orchestratorId: string };

/** One parsed subject; absent keys are omitted, present keys match the id patterns. */
export interface PeerMessageSubjectRecord {
  readonly workOrderId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly headSha?: string;
  readonly checkCode?: string;
  readonly invariantId?: string;
  readonly advisoryId?: string;
}

/** One parsed peer message record; `seq` exists only on a stored record, never on a fresh post. */
export interface PeerMessageRecord {
  readonly schemaVersion: typeof PEER_MESSAGE_SCHEMA_VERSION;
  readonly messageId: string;
  readonly correlationId: string | null;
  readonly depth: number;
  readonly sender: PeerMessageSenderRecord;
  readonly senderBinding: PeerMessageBinding;
  readonly target: PeerMessageTargetRecord;
  readonly kind: PeerMessageKind;
  readonly trigger: PeerMessageTrigger | null;
  readonly urgency: PeerMessageUrgency;
  readonly subject: PeerMessageSubjectRecord;
  readonly summary: string;
  readonly seq?: number;
}

/** A fresh post is a record without `seq`; `seq` is assigned by storage, never the caller. */
export type PeerMessagePost = Omit<PeerMessageRecord, 'seq'>;

/** Every refusal code one parse call may return. */
export type PeerMessageParseErrorCode =
  | 'hostile-input'
  | 'too-large'
  | 'not-a-record'
  | 'prototype-polluting-key'
  | 'seq-not-caller-assigned'
  | 'unknown-schema-version'
  | 'invalid-message-id'
  | 'invalid-correlation'
  | 'invalid-depth'
  | 'peer-depth-exceeded'
  | 'invalid-sender'
  | 'invalid-sender-binding'
  | 'invalid-target'
  | 'invalid-kind'
  | 'invalid-trigger'
  | 'invalid-urgency'
  | 'invalid-subject'
  | 'invalid-summary'
  | 'invalid-seq'
  | 'missing-field'
  | 'invalid-keys'
  | 'system-trigger-refused'
  | 'summary-too-large'
  | 'secret-shape';

export type PeerMessagePostResult =
  | { readonly ok: true; readonly message: PeerMessagePost }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode };

export type PeerMessageRecordResult =
  | { readonly ok: true; readonly message: PeerMessageRecord }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode };

/** The exact post key set, in result key order. */
const POST_KEYS: readonly string[] = [
  'schemaVersion',
  'messageId',
  'correlationId',
  'depth',
  'sender',
  'target',
  'kind',
  'trigger',
  'urgency',
  'subject',
  'summary',
  'senderBinding',
];

/** A stored record is a post plus `seq`, assigned by storage. */
const RECORD_KEYS: readonly string[] = [...POST_KEYS, 'seq'];

/** The seven closed subject keys, in digest and key order. */
const SUBJECT_KEYS: readonly string[] = [
  'workOrderId',
  'runId',
  'attemptId',
  'headSha',
  'checkCode',
  'invariantId',
  'advisoryId',
];

/** The advisory triggers that require both subject ids. */
const ADVISORY_TRIGGERS: readonly string[] = ['advisory-open', 'advisory-escalated', 'advisory-recovered'];

/** Own keys that mark a value as prototype-polluted. */
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** Snapshot kernel reasons that mean "the value was too big", not "hostile". */
const TOO_LARGE_REASONS: readonly PlainDataRefusalReason[] = [
  'too-long',
  'too-many-keys',
  'too-many-items',
  'too-deep',
  'too-many-nodes',
];

/**
 * The `WeakSet` of frozen records this module's parsers returned. Digest,
 * idempotency, routing, and depth raising accept only members, so a
 * hand-built plain object, a proxy, or a parser-refused value is always
 * `invalid-record`, never `replay`, `distinct`, or `reaches`.
 */
const parsedRecords: WeakSet<object> = new WeakSet();

/** Maps one snapshot-kernel refusal to this module's two coarse codes. */
function snapshotRefusalCode(reason: PlainDataRefusalReason): PeerMessageParseErrorCode {
  return TOO_LARGE_REASONS.includes(reason) ? 'too-large' : 'hostile-input';
}

/**
 * Decodes one caller-supplied value with the bounded snapshot kernel and
 * checks the record frame: not-a-record, prototype pollution, and the closed
 * key set. Returns the frozen snapshot copy on success.
 */
function decodeRecordFrame(
  raw: unknown,
  isProxy: IsProxy,
  expectSeq: boolean,
):
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode } {
  let snapshot;
  try {
    snapshot = snapshotPlainData(raw, isProxy, PEER_MESSAGE_SNAPSHOT_LIMITS);
  } catch {
    // The kernel never throws by contract; the wrap only fixes that contract.
    return { ok: false, code: 'hostile-input' };
  }
  if (!snapshot.ok) {
    return { ok: false, code: snapshotRefusalCode(snapshot.reason) };
  }
  const value: unknown = snapshot.value;
  // `null`, a string, a number, a boolean, or an array that survived the
  // snapshot (only an empty one can, `maxArrayLength` is 0) is not a record;
  // `undefined`, a function, a bigint, or a symbol never survives the kernel
  // (`unsupported-type`) and is already refused as `hostile-input`.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: 'not-a-record' };
  }
  const record = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(record);
  // Read only the frozen snapshot copy with `Object.keys`; the original input
  // is never touched again. A polluting own key is refused before any key-set
  // check, on the root and on `sender`, `target`, and `subject`.
  if (keys.some((key) => POLLUTING_KEYS.includes(key))) {
    return { ok: false, code: 'prototype-polluting-key' };
  }
  for (const key of ['sender', 'target', 'subject']) {
    const nested = record[key];
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedKeys = Object.keys(nested as Record<string, unknown>);
      if (nestedKeys.some((nestedKey) => POLLUTING_KEYS.includes(nestedKey))) {
        return { ok: false, code: 'prototype-polluting-key' };
      }
    }
  }
  // A post that carries `seq` is refused before any other key check: `seq`
  // belongs to storage, never to the caller.
  if (!expectSeq && keys.includes('seq')) {
    return { ok: false, code: 'seq-not-caller-assigned' };
  }
  const allowed = expectSeq ? RECORD_KEYS : POST_KEYS;
  for (const key of allowed) {
    if (!keys.includes(key)) {
      return { ok: false, code: 'missing-field' };
    }
  }
  for (const key of keys) {
    if (!allowed.includes(key)) {
      return { ok: false, code: 'invalid-keys' };
    }
  }
  return { ok: true, value: record };
}

/** Whether the value is a plain (non-null, non-array) frozen snapshot record. */
function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Parses and validates `sender`; the snapshot copy is already accessor-free. */
function parseSender(
  value: unknown,
): { readonly ok: true; readonly sender: PeerMessageSenderRecord } | { readonly ok: false; readonly code: 'invalid-sender' } {
  if (!isPlainRecord(value)) {
    return { ok: false, code: 'invalid-sender' };
  }
  const keys = Object.keys(value);
  const kind = value.kind;
  if (typeof kind !== 'string') {
    return { ok: false, code: 'invalid-sender' };
  }
  if (kind === 'orchestrator') {
    if (keys.length !== 3 || !keys.includes('orchestratorId') || !keys.includes('role')) {
      return { ok: false, code: 'invalid-sender' };
    }
    const orchestratorId = value.orchestratorId;
    const role = value.role;
    if (
      typeof orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(orchestratorId) ||
      typeof role !== 'string' || !(PEER_MESSAGE_SENDER_ROLES as readonly string[]).includes(role)
    ) {
      return { ok: false, code: 'invalid-sender' };
    }
    return {
      ok: true,
      sender: { kind: 'orchestrator', orchestratorId, role: role as PeerMessageSenderRole },
    };
  }
  if (kind === 'owner') {
    if (keys.length !== 2 || !keys.includes('actor')) {
      return { ok: false, code: 'invalid-sender' };
    }
    const actor = value.actor;
    if (typeof actor !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(actor)) {
      return { ok: false, code: 'invalid-sender' };
    }
    return { ok: true, sender: { kind: 'owner', actor } };
  }
  if (kind === 'system') {
    if (keys.length !== 2 || !keys.includes('source')) {
      return { ok: false, code: 'invalid-sender' };
    }
    const source = value.source;
    if (typeof source !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(source)) {
      return { ok: false, code: 'invalid-sender' };
    }
    return { ok: true, sender: { kind: 'system', source } };
  }
  return { ok: false, code: 'invalid-sender' };
}

/** Parses and validates `target`: a broadcast role or exactly one session id. */
function parseTarget(
  value: unknown,
): { readonly ok: true; readonly target: PeerMessageTargetRecord } | { readonly ok: false; readonly code: 'invalid-target' } {
  if (!isPlainRecord(value)) {
    return { ok: false, code: 'invalid-target' };
  }
  const keys = Object.keys(value);
  const kind = value.kind;
  if (kind === 'role') {
    if (keys.length !== 2 || !keys.includes('role')) {
      return { ok: false, code: 'invalid-target' };
    }
    const role = value.role;
    if (typeof role !== 'string' || !(PEER_MESSAGE_TARGET_ROLES as readonly string[]).includes(role)) {
      return { ok: false, code: 'invalid-target' };
    }
    return { ok: true, target: { kind: 'role', role: role as PeerMessageTargetRole } };
  }
  if (kind === 'session') {
    if (keys.length !== 2 || !keys.includes('orchestratorId')) {
      return { ok: false, code: 'invalid-target' };
    }
    const orchestratorId = value.orchestratorId;
    if (typeof orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(orchestratorId)) {
      return { ok: false, code: 'invalid-target' };
    }
    return { ok: true, target: { kind: 'session', orchestratorId } };
  }
  return { ok: false, code: 'invalid-target' };
}

/** Parses and validates `subject`: closed keys, every present id matching its pattern. */
function parseSubject(
  value: unknown,
): { readonly ok: true; readonly subject: PeerMessageSubjectRecord } | { readonly ok: false; readonly code: 'invalid-subject' } {
  if (!isPlainRecord(value)) {
    return { ok: false, code: 'invalid-subject' };
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!SUBJECT_KEYS.includes(key)) {
      return { ok: false, code: 'invalid-subject' };
    }
    const field = value[key];
    if (key === 'headSha') {
      if (typeof field !== 'string' || !PEER_MESSAGE_HEAD_SHA_PATTERN.test(field)) {
        return { ok: false, code: 'invalid-subject' };
      }
    } else if (typeof field !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(field)) {
      return { ok: false, code: 'invalid-subject' };
    }
  }
  // Absent keys are omitted; present keys keep the closed order below.
  const subject: Record<string, string> = {};
  for (const key of SUBJECT_KEYS) {
    if (keys.includes(key)) {
      subject[key] = value[key] as string;
    }
  }
  return { ok: true, subject: Object.freeze(subject) };
}

/**
 * The UTF-8 byte length of `summary`, walking at most
 * `PEER_MESSAGE_SUMMARY_MAX_CHARS` code units and stopping as soon as the
 * running total passes `PEER_MESSAGE_SUMMARY_MAX_BYTES`. An unpaired
 * surrogate counts as 3 bytes and does not skip the next unit; a four-byte
 * pair counts as 4. The snapshot already capped the string at 4096 code
 * units, so the walk is bounded regardless of what a caller supplied.
 */
function summaryByteLength(summary: string): number {
  const units = Math.min(summary.length, PEER_MESSAGE_SUMMARY_MAX_CHARS);
  let bytes = 0;
  for (let index = 0; index < units; index += 1) {
    const unit = summary.charCodeAt(index);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < units ? summary.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > PEER_MESSAGE_SUMMARY_MAX_BYTES) {
      return bytes;
    }
  }
  return bytes;
}

/**
 * An immutable copy of the `LANE_DIFF_SECRET_PATTERNS` rules (source and flags
 * only), taken once at module load. The shared registry is a plain array at
 * runtime, so a consumer that empties or edits it afterwards must not be able
 * to switch this module's secret refusal off.
 */
const SECRET_SHAPE_RULES: readonly Readonly<{ name: string; source: string; flags: string }>[] = Object.freeze(
  LANE_DIFF_SECRET_PATTERNS.map((pattern) =>
    Object.freeze({ name: pattern.name, source: pattern.regex.source, flags: pattern.regex.flags }),
  ),
);

/** One 32-bit FNV-1a pass over UTF-16 code units, from the given seed. */
function fnv1a32(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash;
}

/** Fingerprint of every rule's name, source and flags, in registry order. */
function secretShapeFingerprint(rules: readonly Readonly<{ name: string; source: string; flags: string }>[]): string {
  const text = rules.map((rule) => `${rule.name}\n${rule.source}\n${rule.flags}\n`).join('');
  const first = fnv1a32(text, 0x811c9dc5).toString(16).padStart(8, '0');
  const second = fnv1a32(text, 0x01000193).toString(16).padStart(8, '0');
  return `${first}${second}`;
}

/** The fingerprint of the canonical rule set this module was written against. */
const SECRET_SHAPE_RULES_FINGERPRINT = '1023052be2721ad9';

/**
 * False when the registry, as it stood when this module loaded, differs in any
 * rule's name, source or flags from the canonical set (emptied, truncated,
 * edited or replaced); every non-empty summary is then refused as secret-shaped.
 */
const SECRET_SHAPE_RULES_INTACT: boolean =
  secretShapeFingerprint(SECRET_SHAPE_RULES) === SECRET_SHAPE_RULES_FINGERPRINT;

/**
 * Whether any canonical `LANE_DIFF_SECRET_PATTERNS` rule matches `summary`.
 * Each probe is rebuilt from the load-time copy of its source and flags so no
 * shared `lastIndex` can stick between calls or between rules. Only the
 * boolean comes out — never the matched text.
 */
function summaryMatchesSecretShape(summary: string): boolean {
  if (!SECRET_SHAPE_RULES_INTACT) {
    // Fail closed: a registry that was emptied or truncated before this module
    // loaded must not switch the refusal off.
    return true;
  }
  for (const pattern of SECRET_SHAPE_RULES) {
    const probe = new RegExp(pattern.source, pattern.flags);
    if (probe.test(summary)) {
      return true;
    }
  }
  return false;
}

/** Schema version, message id, correlation id and depth, in that order. */
function parseIdentityFields(
  value: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly messageId: string; readonly correlationId: string | null; readonly depth: number }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode } {
  const schemaVersion = value.schemaVersion;
  if (typeof schemaVersion !== 'number' || schemaVersion !== PEER_MESSAGE_SCHEMA_VERSION) {
    return { ok: false, code: 'unknown-schema-version' };
  }
  const messageId = value.messageId;
  if (typeof messageId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(messageId)) {
    return { ok: false, code: 'invalid-message-id' };
  }
  const correlationId = value.correlationId;
  if (
    correlationId !== null &&
    (typeof correlationId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(correlationId))
  ) {
    return { ok: false, code: 'invalid-correlation' };
  }
  const depth = value.depth;
  if (typeof depth !== 'number' || !Number.isInteger(depth)) {
    return { ok: false, code: 'invalid-depth' };
  }
  if (depth < 0 || depth > 2) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  return { ok: true, messageId, correlationId, depth };
}

/** Kind, urgency and trigger, in that order. */
function parseClassification(
  value: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly kind: string; readonly urgency: string; readonly trigger: unknown }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode } {
  const kind = value.kind;
  if (typeof kind !== 'string' || !(PEER_MESSAGE_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, code: 'invalid-kind' };
  }
  const urgency = value.urgency;
  if (typeof urgency !== 'string' || !(PEER_MESSAGE_URGENCIES as readonly string[]).includes(urgency)) {
    return { ok: false, code: 'invalid-urgency' };
  }
  const trigger = value.trigger;
  if (kind === 'system-trigger') {
    if (typeof trigger !== 'string' || !(PEER_MESSAGE_TRIGGERS as readonly string[]).includes(trigger)) {
      return { ok: false, code: 'invalid-trigger' };
    }
  } else if (trigger !== null) {
    return { ok: false, code: 'invalid-trigger' };
  }
  return { ok: true, kind, urgency, trigger };
}

/** Cross-field rules, first failure wins; null when none applies. */
function checkCrossRules(
  kind: string,
  trigger: unknown,
  senderKind: string,
  depth: number,
  correlationId: string | null,
  subject: PeerMessageSubjectRecord,
): { readonly ok: false; readonly code: PeerMessageParseErrorCode } | null {
  if ((kind === 'system-trigger') !== (senderKind === 'system')) {
    return { ok: false, code: 'system-trigger-refused' };
  }
  if ((senderKind === 'owner' || senderKind === 'system') && depth !== 0) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  if (kind === 'consult-reply' && depth === 0) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  if ((kind === 'consult-request' || kind === 'consult-reply') && correlationId === null) {
    return { ok: false, code: 'invalid-correlation' };
  }
  if (
    typeof trigger === 'string' &&
    ADVISORY_TRIGGERS.includes(trigger) &&
    (subject.invariantId === undefined || subject.advisoryId === undefined)
  ) {
    return { ok: false, code: 'invalid-subject' };
  }
  return null;
}

/** Summary shape, record seq, byte size, then the secret-shape scan. */
function checkSummaryAndSeq(
  value: Readonly<Record<string, unknown>>,
  kind: string,
  expectSeq: boolean,
): { readonly ok: false; readonly code: PeerMessageParseErrorCode } | null {
  const summary = value.summary;
  if (typeof summary !== 'string') {
    return { ok: false, code: 'invalid-summary' };
  }
  if (kind === 'system-trigger') {
    if (summary !== '') {
      return { ok: false, code: 'invalid-summary' };
    }
  } else if (summary.length < 1) {
    return { ok: false, code: 'invalid-summary' };
  }
  if (expectSeq) {
    const seq = value.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      return { ok: false, code: 'invalid-seq' };
    }
  }
  if (summaryByteLength(summary) > PEER_MESSAGE_SUMMARY_MAX_BYTES) {
    return { ok: false, code: 'summary-too-large' };
  }
  if (summary.length > 0 && summaryMatchesSecretShape(summary)) {
    return { ok: false, code: 'secret-shape' };
  }
  return null;
}

/**
 * The shared parse core behind `acceptPeerMessagePost` and
 * `parsePeerMessageRecord`: decode, then validate, first failure wins.
 * Returns the frozen, WeakSet-tracked record on success.
 */
function parsePeerMessage(
  raw: unknown,
  isProxy: IsProxy,
  expectSeq: boolean,
):
  | { readonly ok: true; readonly record: PeerMessageRecord }
  | { readonly ok: false; readonly code: PeerMessageParseErrorCode } {
  const frame = decodeRecordFrame(raw, isProxy, expectSeq);
  if (!frame.ok) {
    return frame;
  }
  const value = frame.value;

  // Field checks, first failure wins.
  const identity = parseIdentityFields(value);
  if (!identity.ok) {
    return identity;
  }
  const { messageId, correlationId, depth } = identity;
  const sender = parseSender(value.sender);
  if (!sender.ok) {
    return sender;
  }
  const senderBinding = value.senderBinding;
  if (
    senderBinding !== 'session-token' && senderBinding !== 'shared-token'
  ) {
    return { ok: false, code: 'invalid-sender-binding' };
  }
  if (senderBinding === 'shared-token' && sender.sender.kind !== 'orchestrator') {
    return { ok: false, code: 'invalid-sender-binding' };
  }
  const target = parseTarget(value.target);
  if (!target.ok) {
    return target;
  }
  const classification = parseClassification(value);
  if (!classification.ok) {
    return classification;
  }
  const { kind, urgency, trigger } = classification;
  const subject = parseSubject(value.subject);
  if (!subject.ok) {
    return subject;
  }

  const crossRefusal = checkCrossRules(kind, trigger, sender.sender.kind, depth, correlationId, subject.subject);
  if (crossRefusal !== null) {
    return crossRefusal;
  }

  // Summary shape, then size, then the secret-shape scan — each runs only on
  // a value the snapshot already accepted and capped.
  const summaryRefusal = checkSummaryAndSeq(value, kind, expectSeq);
  if (summaryRefusal !== null) {
    return summaryRefusal;
  }
  const summary = value.summary as string;

  // Build the frozen result with the closed key order and track it.
  const senderOut: Record<string, unknown> = { kind: sender.sender.kind };
  if (sender.sender.kind === 'orchestrator') {
    senderOut.orchestratorId = sender.sender.orchestratorId;
    senderOut.role = sender.sender.role;
  } else if (sender.sender.kind === 'owner') {
    senderOut.actor = sender.sender.actor;
  } else {
    senderOut.source = sender.sender.source;
  }
  const targetOut: Record<string, unknown> =
    target.target.kind === 'role'
      ? { kind: 'role', role: target.target.role }
      : { kind: 'session', orchestratorId: target.target.orchestratorId };
  const record: Record<string, unknown> = {
    schemaVersion: PEER_MESSAGE_SCHEMA_VERSION,
    messageId,
    correlationId,
    depth,
    sender: Object.freeze(senderOut),
    target: Object.freeze(targetOut),
    kind,
    trigger: kind === 'system-trigger' ? (trigger as PeerMessageTrigger) : null,
    urgency,
    subject: subject.subject,
    summary,
    senderBinding,
  };
  if (expectSeq) {
    record.seq = value.seq;
  }
  const frozen = Object.freeze(record) as unknown as PeerMessageRecord;
  parsedRecords.add(frozen);
  return { ok: true, record: frozen };
}

/**
 * Parses one fresh peer message post. A post never carries `seq`; the result
 * message is frozen and has no `seq`. A refusal is exactly
 * `{ ok: false, code }` — no message, no path, no echoed input — and no call
 * ever throws or runs a getter or Proxy trap.
 */
export function acceptPeerMessagePost(raw: unknown, isProxy: IsProxy): PeerMessagePostResult {
  const parsed = parsePeerMessage(raw, isProxy, false);
  return parsed.ok ? { ok: true, message: parsed.record } : parsed;
}

/**
 * Parses one stored peer message record: the post shape plus the
 * storage-assigned `seq` (a safe integer >= 1). The result message is frozen
 * and WeakSet-tracked; a refusal is exactly `{ ok: false, code }`.
 */
export function parsePeerMessageRecord(raw: unknown, isProxy: IsProxy): PeerMessageRecordResult {
  const parsed = parsePeerMessage(raw, isProxy, true);
  return parsed.ok ? { ok: true, message: parsed.record } : parsed;
}

/** Whether the value is a frozen record this module's parsers returned. */
function isParsedRecord(value: unknown): value is PeerMessageRecord {
  return typeof value === 'object' && value !== null && parsedRecords.has(value);
}

/**
 * Encodes one digest field: null or absent as `N`, a string as
 * `S:<utf16Length>:<text>`, and an integer as `D:<base-10 integer with no
 * sign or leading zeros>`. A summary newline stays inside its length prefix.
 */
function encodeDigestField(value: unknown): string {
  if (typeof value === 'string') {
    return `S:${value.length}:${value}`;
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return `D:${value.toString(10)}`;
  }
  return 'N';
}

/**
 * The canonical content digest of one parsed record, excluding `seq`, so two
 * records differing only in storage order share a digest. Length-prefixes
 * every field in the fixed order: `schemaVersion`, `messageId`,
 * `correlationId`, `depth`, sender kind, sender id, sender role or a null
 * mark, target kind, target role or session id, `kind`, `trigger`,
 * `urgency`, the seven subject fields, `summary`, `senderBinding`. Anything
 * that did not come from this module's parsers is `invalid-record`.
 */
export function peerMessageContentDigest(
  message: unknown,
): { readonly ok: true; readonly digest: string } | { readonly ok: false; readonly code: 'invalid-record' } {
  if (!isParsedRecord(message)) {
    return { ok: false, code: 'invalid-record' };
  }
  const sender = message.sender;
  const senderId =
    sender.kind === 'orchestrator' ? sender.orchestratorId
    : sender.kind === 'owner' ? sender.actor
    : sender.source;
  const target =
    message.target.kind === 'role' ? message.target.role : message.target.orchestratorId;
  const fields: unknown[] = [
    message.schemaVersion,
    message.messageId,
    message.correlationId,
    message.depth,
    sender.kind,
    senderId,
    sender.kind === 'orchestrator' ? sender.role : null,
    message.target.kind,
    target,
    message.kind,
    message.trigger,
    message.urgency,
    message.subject.workOrderId ?? null,
    message.subject.runId ?? null,
    message.subject.attemptId ?? null,
    message.subject.headSha ?? null,
    message.subject.checkCode ?? null,
    message.subject.invariantId ?? null,
    message.subject.advisoryId ?? null,
    message.summary,
    message.senderBinding,
  ];
  return { ok: true, digest: fields.map(encodeDigestField).join('\n') };
}

/**
 * Idempotency for one stored and one incoming parsed record. Different
 * `messageId` is `distinct`; the same `messageId` with the same content
 * digest is `replay`; the same `messageId` with a different digest is
 * `idempotency-mismatch`, which is a refusal, never a success. Any argument
 * that did not come from this module's parsers is `invalid-record`.
 */
export function decidePeerIdempotency(
  stored: unknown,
  incoming: unknown,
):
  | { readonly ok: true; readonly outcome: 'replay' | 'distinct' }
  | { readonly ok: false; readonly code: 'idempotency-mismatch' | 'invalid-record' } {
  if (!isParsedRecord(stored) || !isParsedRecord(incoming)) {
    return { ok: false, code: 'invalid-record' };
  }
  if (stored.messageId !== incoming.messageId) {
    return { ok: true, outcome: 'distinct' };
  }
  const storedDigest = peerMessageContentDigest(stored);
  const incomingDigest = peerMessageContentDigest(incoming);
  if (!storedDigest.ok || !incomingDigest.ok) {
    return { ok: false, code: 'invalid-record' };
  }
  if (storedDigest.digest === incomingDigest.digest) {
    return { ok: true, outcome: 'replay' };
  }
  return { ok: false, code: 'idempotency-mismatch' };
}

/**
 * Routes one parsed message to one audience. The audience is decoded with the
 * bounded snapshot kernel; because an audience is the caller's claim about
 * who is listening, any malformed audience — including a hostile one — is a
 * bad target, so every decode or shape failure is `invalid-target`, never
 * `reaches`. A valid audience is exactly `{ orchestratorId, role }` with the
 * id pattern and a sender role. On success `reaches` is a boolean: an `all`
 * target reaches every role including `observer`, a `primary` or `shadow`
 * target reaches only that role, and a `session` target reaches only its own
 * `orchestratorId`.
 */
export function routePeerMessage(
  message: unknown,
  audience: unknown,
  isProxy: IsProxy,
):
  | { readonly ok: true; readonly reaches: boolean }
  | { readonly ok: false; readonly code: 'invalid-record' | 'invalid-target' } {
  if (!isParsedRecord(message)) {
    return { ok: false, code: 'invalid-record' };
  }
  let snapshot;
  try {
    snapshot = snapshotPlainData(audience, isProxy, PEER_AUDIENCE_SNAPSHOT_LIMITS);
  } catch {
    return { ok: false, code: 'invalid-target' };
  }
  if (!snapshot.ok) {
    return { ok: false, code: 'invalid-target' };
  }
  const decoded: unknown = snapshot.value;
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return { ok: false, code: 'invalid-target' };
  }
  const audienceRecord = decoded as Readonly<Record<string, unknown>>;
  const keys = Object.keys(audienceRecord);
  if (keys.length !== 2 || !keys.includes('orchestratorId') || !keys.includes('role')) {
    return { ok: false, code: 'invalid-target' };
  }
  const audienceId = audienceRecord.orchestratorId;
  const audienceRole = audienceRecord.role;
  if (
    typeof audienceId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(audienceId) ||
    typeof audienceRole !== 'string' ||
    !(PEER_MESSAGE_SENDER_ROLES as readonly string[]).includes(audienceRole)
  ) {
    return { ok: false, code: 'invalid-target' };
  }
  const target = message.target;
  if (target.kind === 'role') {
    return { ok: true, reaches: target.role === 'all' || target.role === audienceRole };
  }
  return { ok: true, reaches: target.orchestratorId === audienceId };
}

/**
 * Raises one parsed peer message's reply depth by one, up to the cap. A
 * non-orchestrator sender, or a record already at depth 2, is
 * `peer-depth-exceeded`. Depth 0 or 1 returns a fresh frozen WeakSet-tracked
 * record with `depth + 1` and every other field copied — the input record is
 * never mutated, and `seq` is preserved only when the input had one. A value
 * that did not come from this module's parsers is `invalid-record`.
 */
export function raisePeerReplyDepth(
  message: unknown,
):
  | { readonly ok: true; readonly message: PeerMessageRecord }
  | { readonly ok: false; readonly code: 'invalid-record' | 'peer-depth-exceeded' } {
  if (!isParsedRecord(message)) {
    return { ok: false, code: 'invalid-record' };
  }
  if (message.sender.kind !== 'orchestrator' || message.depth === 2) {
    return { ok: false, code: 'peer-depth-exceeded' };
  }
  const raised: Record<string, unknown> = {
    schemaVersion: message.schemaVersion,
    messageId: message.messageId,
    correlationId: message.correlationId,
    depth: message.depth + 1,
    sender: message.sender,
    target: message.target,
    kind: message.kind,
    trigger: message.trigger,
    urgency: message.urgency,
    subject: message.subject,
    summary: message.summary,
    senderBinding: message.senderBinding,
  };
  if (message.seq !== undefined) {
    raised.seq = message.seq;
  }
  const frozen = Object.freeze(raised) as unknown as PeerMessageRecord;
  parsedRecords.add(frozen);
  return { ok: true, message: frozen };
}

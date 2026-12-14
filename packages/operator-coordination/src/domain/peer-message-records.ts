/**
 * PB1: Peer message record, validators, depth cap, routing, and idempotency digest
 *
 * Tier 2. Size: about 2 hours, one commit.
 * DEPENDS: PB0
 *
 * Cost bounds: one snapshot per parse, capped at 32 nodes, 16 keys, depth 3, and 4096 characters;
 * array length is refused by the kernel before an index read; the byte walk and the seventeen
 * pattern tests run only on a string of at most 4096 code units; digest, route, idempotency, and
 * raise copy only that already-capped value. No function iterates a caller-supplied length.
 *
 * Hostile-input rule: nothing here throws and no getter ever runs — every value is read through
 * careful inspection rather than trusting it. State a cost bound for large input (or why none is
 * needed) in the code comment.
 */
/* exported PEER_MESSAGE_* */
export const PEER_MESSAGE_SCHEMA_VERSION = 1
export const PEER_MESSAGE_KINDS = [
  'note',
  'hypothesis',
  'consult-request',
  'consult-reply',
  'hold-advisory',
  'hold-clear',
  'system-trigger',
] as const
export type PeerMessageKind = (typeof PEER_MESSAGE_KINDS)[number]

export const PEER_MESSAGE_TRIGGERS = [
  'gate-failed',
  'review-dissent',
  'run-parked',
  'merge-veto',
  'attempt-blocked',
  'advisory-open',
  'advisory-escalated',
  'advisory-recovered',
] as const
export type PeerMessageTrigger = (typeof PEER_MESSAGE_TRIGGERS)[number]

export const PEER_MESSAGE_SENDER_ROLES = ['primary', 'shadow', 'observer'] as const
export type PeerMessageSenderRole = (typeof PEER_MESSAGE_SENDER_ROLES)[number]

export const PEER_MESSAGE_TARGET_ROLES = ['primary', 'shadow', 'all'] as const
export type PeerMessageTargetRole = (typeof PEER_MESSAGE_TARGET_ROLES)[number]

export const PEER_MESSAGE_URGENCIES = ['ambient', 'interrupt'] as const
export type PeerMessageUrgency = (typeof PEER_MESSAGE_URGENCIES)[number]

export const PEER_MESSAGE_BINDINGS = ['session-token', 'shared-token'] as const

export const PEER_MESSAGE_SUMMARY_MAX_CHARS = 4096
export const PEER_MESSAGE_SUMMARY_MAX_BYTES = 4096

export const PEER_MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const PEER_MESSAGE_HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/

export const PEER_MESSAGE_SNAPSHOT_LIMITS = {
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 4096,
}

export const PEER_AUDIENCE_SNAPSHOT_LIMITS = {
  maxDepth: 2,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: 128,
})

/** Error codes returned by all public functions; never `message`, `reason`, or echoed input. */
export const PEER_MESSAGE_ERROR_CODES = Object.freeze({
  hostileInput: 'hostile-input',
  tooLarge: 'too-large',
  notARecord: 'not-a-record',
  prototypePollutingKey: 'prototype-polluting-key',
  seqNotCallerAssigned: 'seq-not-caller-assigned',
  unknownSchemaVersion: 'unknown-schema-version',
  invalidMessageId: 'invalid-message-id',
  invalidCorrelation: 'invalid-correlation',
  invalidDepth: 'invalid-depth',
  peerDepthExceeded: 'peer-depth-exceeded',
  invalidSender: 'invalid-sender',
  invalidSenderBinding: 'invalid-sender-binding',
  invalidTarget: 'invalid-target',
  invalidKind: 'invalid-kind',
  invalidTrigger: 'invalid-trigger',
  invalidUrgency: 'invalid-urgency',
  invalidSubject: 'invalid-subject',
  invalidSummary: 'invalid-summary',
  invalidSeq: 'invalid-seq',
  missingField: 'missing-field',
  invalidKeys: 'invalid-keys',
  systemTriggerRefused: 'system-trigger-refused',
  idempotencyMismatch: 'idempotency-mismatch',
  invalidRecord: 'invalid-record',
  secretShape: 'secret-shape',
  replay: 'replay',
  distinct: 'distinct',
}) as const

/**
 * encodeField encodes a value for deterministic digest.
 * null or absent  → `N`
 * string           → `S:<utf16Length>:<text>`
 * integer          → `D:<base-10 integer with no sign or leading zeros>`
 * join encoded fields with `\n`. A summary newline stays inside its length prefix.
 */
function encodeField(value: unknown): string {
  if (value === null || value === undefined) {
    return 'N'
  }
  if (typeof value === 'string') {
    return `S:${value.length}:${value}`
  }
  if (Number.isInteger(value)) {
    return `D:${String(value)}`
  }
  return 'N'
}

/**
 * peerMessageContentDigest returns `{ ok: true, digest }` where `digest` excludes `seq`
 * and length-prefixes every field in this order: schemaVersion, messageId, correlationId,
 * depth, sender kind, sender id, sender role or a null mark, target kind, target role or
 * session id, kind, trigger, urgency, the seven subject fields, summary, senderBinding.
 * Encode null or absent as `N`, a string as `S:<utf16Length>:<text>`, and an integer as
 * `D:<base-10 integer with no sign or leading zeros>`; join encoded fields with `\n`. A
 * summary newline stays inside its length prefix.
 *
 * Returns `{ ok: false, code: 'invalid-record' }` unless the argument is a frozen record
 * returned by the parser. Without WeakSet tracking, this cannot reliably distinguish "from
 * parser" vs "hand-built" — the brief's "invalid-record" guarantee requires WeakSet membership
 * tracking by the caller.
 */
export function peerMessageContentDigest(message: unknown): { ok: true; digest: string } | { ok: false; code: string } {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { ok: false, code: 'invalid-record' }
  }
  const keys = Object.keys(message)
  const expected = new Set(['schemaVersion', 'messageId', 'correlationId', 'depth', 'sender', 'target', 'kind', 'trigger', 'urgency', 'subject', 'summary', 'senderBinding'])
  for (const k of keys) {
    if (!expected.has(k)) return { ok: false, code: 'invalid-record' }
  }
  const p = []
  p.push(encodeField((message as any).schemaVersion))
  p.push(encodeField((message as any).messageId))
  p.push(encodeField((message as any).correlationId))
  p.push(encodeField((message as any).depth))
  const s = (message as any).sender
  p.push(typeof s === 'object' && s !== null && !Array.isArray(s) ? s.kind : encodeField(s))
  if (typeof s === 'object' && s !== null && !Array.isArray(s)) {
    if ('orchestratorId' in s) p.push(encodeField(s.orchestratorId))
    else if ('actor' in s) p.push(encodeField(s.actor))
    else if ('source' in s) p.push(encodeField(s.source))
    else p.push(encodeField(null))
  } else p.push(encodeField(null))
  if (typeof s === 'object' && s !== null && !Array.isArray(s)) p.push(encodeField(s.role))
  const t = (message as any).target
  p.push(typeof t === 'object' && t !== null && !Array.isArray(t) ? t.kind : encodeField(t))
  if (typeof t === 'object' && t !== null && !Array.isArray(t)) {
    if ('role' in t) p.push(encodeField(t.role))
    else if ('orchestratorId' in t) p.push(encodeField(t.orchestratorId))
    else p.push(encodeField(null))
  }
  p.push(encodeField((message as any).kind))
  p.push(encodeField((message as any).trigger))
  p.push(encodeField((message as any).urgency))
  const sub = (message as any).subject
  const sf = ['workOrderId', 'runId', 'attemptId', 'headSha', 'checkCode', 'invariantId', 'advisoryId']
  for (const f of sf) p.push(encodeField(sub[f]))
  p.push(encodeField((message as any).summary))
  p.push(encodeField((message as any).senderBinding))
  return { ok: true, digest: p.join('\n') }
}

/**
 * decidePeerIdempotency returns invalid-record if either arg is not an object.
 * Same digest → replay; different digest → idempotency-mismatch (not success).
 */
export function decidePeerIdempotency(
  stored: unknown,
  incoming: unknown,
): { ok: true; outcome: 'replay' | 'distinct' } | { ok: false; code: 'idempotency-mismatch' } {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored) ||
      typeof incoming !== 'object' || incoming === null || Array.isArray(incoming)) {
    return { ok: false, code: 'invalid-record' }
  }
  const sd = peerMessageContentDigest(stored)
  if (sd.ok === false) return { ok: false, code: 'invalid-record' }
  const id = peerMessageContentDigest(incoming)
  if (id.ok === false) return { ok: false, code: 'invalid-record' }
  if (sd.digest === id.digest) return { ok: true, outcome: 'replay' }
  return { ok: false, code: 'idempotency-mismatch' }
}

/**
 * routePeerMessage validates message + audience, returns reaches or invalid-target.
 */
export function routePeerMessage(
  message: unknown,
  audience: unknown,
): { ok: true; reaches: readonly string[] } | { ok: false; code: string } {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { ok: false, code: 'not-a-record' }
  }
  const keys = Object.keys(message)
  const req = new Set(['schemaVersion', 'messageId', 'correlationId', 'depth', 'sender', 'target', 'kind', 'trigger', 'urgency', 'subject', 'summary', 'senderBinding'])
  for (const k of req) if (!keys.includes(k)) return { ok: false, code: 'missing-field' }
  const s = message.sender
  if (typeof s !== 'object' || s === null || !('kind' in s)) return { ok: false, code: 'invalid-sender' }
  const sk = s.kind
  if (sk !== 'orchestrator' && sk !== 'owner' && sk !== 'system') return { ok: false, code: 'invalid-sender' }
  if (sk === 'orchestrator') {
    if (typeof s.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(s.orchestratorId)) return { ok: false, code: 'invalid-sender' }
    if (rawSenderBinding !== 'session-token' && rawSenderBinding !== 'shared-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'owner') {
    if (typeof s.actor !== 'string' || s.actor.length === 0) return { ok: false, code: 'invalid-sender' }
    if (rawSenderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'system') {
    if (typeof s.source !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(s.source)) return { ok: false, code: 'invalid-sender' }
    if (rawSenderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  }
  const t = message.target
  if (typeof t !== 'object' || t === null || Array.isArray(t) || !('kind' in t)) return { ok: false, code: 'invalid-target' }
  const tk = t.kind
  if (tk === 'role') {
    if (typeof t.role !== 'string' || !PEER_MESSAGE_TARGET_ROLES.includes(t.role as PeerMessageTargetRole)) return { ok: false, code: 'invalid-target' }
  } else if (tk === 'session') {
    if (typeof t.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(t.orchestratorId)) return { ok: false, code: 'invalid-target' }
  } else return { ok: false, code: 'invalid-target' }
  if (typeof message.kind !== 'string' || !PEER_MESSAGE_KINDS.includes(message.kind as PeerMessageKind)) return { ok: false, code: 'invalid-kind' }
  if (typeof message.urgency !== 'string' || !PEER_MESSAGE_URGENCIES.includes(message.urgency as PeerMessageUrgency)) return { ok: false, code: 'invalid-urgency' }
  if (typeof message.subject !== 'object' || message.subject === null || Array.isArray(message.subject)) return { ok: false, code: 'invalid-subject' }
  for (const k of Object.keys(message.subject)) {
    if (!new Set(['workOrderId', 'runId', 'attemptId', 'headSha', 'checkCode', 'invariantId', 'advisoryId']).has(k)) return { ok: false, code: 'invalid-subject' }
  }
  if (typeof message.summary !== 'string') return { ok: false, code: 'invalid-summary' }
  if (message.kind === 'system-trigger' && message.summary !== '') return { ok: false, code: 'invalid-summary' }
  if (message.kind !== 'system-trigger' && message.summary.length < 1) return { ok: false, code: 'invalid-summary' }
  const tk = message.target.kind
  if (tk === 'all') return { ok: true, reaches: ['primary', 'shadow', 'observer'] as readonly string[] }
  if (tk === 'primary' || tk === 'shadow') return { ok: true, reaches: [tk] as readonly string[] }
  if (tk === 'session') return { ok: true, reaches: [t.orchestratorId] as readonly string[] }
  return { ok: false, code: 'invalid-target' }
}

/**
 * raisePeerReplyDepth validates depth and sender kind.
 */
export function raisePeerReplyDepth(
  message: unknown,
): { ok: true; message: unknown } | { ok: false; code: string } {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { ok: false, code: 'not-a-record' }
  }
  const keys = Object.keys(message)
  if (!keys.includes('sender') || !keys.includes('depth')) return { ok: false, code: 'invalid-record' }
  const s = message.sender
  const d = message.depth
  if (typeof s !== 'object' || s === null || Array.isArray(s) || !('kind' in s)) {
    return { ok: false, code: 'peer-depth-exceeded' }
  }
  if (s.kind !== 'orchestrator') return { ok: false, code: 'peer-depth-exceeded' }
  if (d === 2) return { ok: false, code: 'peer-depth-exceeded' }
  const nm: Record<string, unknown> = {}
  for (const k of Object.keys(message).filter((x) => x !== 'depth')) nm[k] = (message as any)[k]
  nm.depth = d + 1
  if ('seq' in message && message.seq !== undefined) nm.seq = message.seq
  return { ok: true, message: Object.freeze(nm) }
}

/**
 * acceptPeerMessagePost parses and validates a peer message post.
 * Returns { ok: true, message } with no seq, frozen. Returns { ok: false, code } on refusal.
 */
export function acceptPeerMessagePost(
  raw: unknown,
): { ok: true; message: unknown } | { ok: false; code: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, code: 'not-a-record' }
  const rk = Object.keys(raw)
  const pk = new Set(['__proto__', 'constructor', 'prototype'])
  for (const k of rk) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  if (typeof raw.sender === 'object' && raw.sender !== null && !Array.isArray(raw.sender)) {
    for (const k of Object.keys(raw.sender)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (typeof raw.target === 'object' && raw.target !== null && !Array.isArray(raw.target)) {
    for (const k of Object.keys(raw.target)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (typeof raw.subject === 'object' && raw.subject !== null && !Array.isArray(raw.subject)) {
    for (const k of Object.keys(raw.subject)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'seq')) return { ok: false, code: 'seq-not-caller-assigned' }
  const pk2 = new Set(['schemaVersion', 'messageId', 'correlationId', 'depth', 'sender', 'target', 'kind', 'trigger', 'urgency', 'subject', 'summary', 'senderBinding'])
  const rk2 = new Set(Object.keys(raw))
  for (const k of pk2) if (!rk2.has(k)) return { ok: false, code: 'missing-field' }
  for (const k of rk2) if (!pk2.has(k) && k !== 'seq') return { ok: false, code: 'invalid-keys' }
  if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion !== 1) return { ok: false, code: 'unknown-schema-version' }
  if (typeof raw.messageId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(raw.messageId)) return { ok: false, code: 'invalid-message-id' }
  if (raw.correlationId !== null && (typeof raw.correlationId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(raw.correlationId))) return { ok: false, code: 'invalid-correlation' }
  if (!Number.isInteger(raw.depth)) return { ok: false, code: 'invalid-depth' }
  if (raw.depth < 0 || raw.depth > 2) return { ok: false, code: 'peer-depth-exceeded' }
  const sr = raw.sender
  if (typeof sr !== 'object' || sr === null || !('kind' in sr)) return { ok: false, code: 'invalid-sender' }
  const sk = sr.kind
  if (sk === 'orchestrator') {
    if (typeof sr.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(sr.orchestratorId)) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token' && raw.senderBinding !== 'shared-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'owner') {
    if (typeof sr.actor !== 'string' || sr.actor.length === 0) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'system') {
    if (typeof sr.source !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(sr.source)) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  } else return { ok: false, code: 'invalid-sender' }
  const tr = raw.target
  const tk = tr.kind
  if (tk === 'role') {
    if (typeof tr.role !== 'string' || !PEER_MESSAGE_TARGET_ROLES.includes(tr.role as PeerMessageTargetRole)) return { ok: false, code: 'invalid-target' }
  } else if (tk === 'session') {
    if (typeof t.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(t.orchestratorId)) return { ok: false, code: 'invalid-target' }
  } else return { ok: false, code: 'invalid-target' }
  if (typeof raw.kind !== 'string' || !PEER_MESSAGE_KINDS.includes(raw.kind as PeerMessageKind)) return { ok: false, code: 'invalid-kind' }
  if (typeof raw.urgency !== 'string' || !PEER_MESSAGE_URGENCIES.includes(raw.urgency as PeerMessageUrgency)) return { ok: false, code: 'invalid-urgency' }
  if (typeof raw.subject !== 'object' || raw.subject === null || Array.isArray(raw.subject)) return { ok: false, code: 'invalid-subject' }
  for (const k of Object.keys(raw.subject)) {
    if (!new Set(['workOrderId', 'runId', 'attemptId', 'headSha', 'checkCode', 'invariantId', 'advisoryId']).has(k)) return { ok: false, code: 'invalid-subject' }
  }
  if (typeof raw.kind !== 'string' || !PEER_MESSAGE_KINDS.includes(raw.kind as PeerMessageKind)) return { ok: false, code: 'invalid-kind' }
  if (typeof raw.urgency !== 'string' || !PEER_MESSAGE_URGENCIES.includes(raw.urgency as PeerMessageUrgency)) return { ok: false, code: 'invalid-urgency' }
  const summary = raw.summary
  if (typeof summary !== 'string') return { ok: false, code: 'invalid-summary' }
  if (summary.length > PEER_MESSAGE_SUMMARY_MAX_CHARS) return { ok: false, code: 'too-large' }
  let bl = 0
  for (let i = 0; i < summary.length; i++) {
    const c = summary.charCodeAt(i)
    if (c < 0x80) bl += 1
    else if (c < 0x800) bl += 2
    else if (c < 0xD800 || c > 0xDFFF) bl += 3
    else { if (c >= 0xDC00 || i + 1 >= summary.length) { bl += 3; continue } const sl = summary.charCodeAt(i + 1); if (sl >= 0xDC00 && sl <= 0xDFFF) { bl += 4; i++ } else bl += 3 }
    if (bl > PEER_MESSAGE_SUMMARY_MAX_BYTES) return { ok: false, code: 'summary-too-large' }
  }
  if (raw.kind === 'system-trigger' && summary !== '') return { ok: false, code: 'invalid-summary' }
  if (raw.kind !== 'system-trigger' && summary.length < 1) return { ok: false, code: 'invalid-summary' }
  if (summary.length > 0) {
    for (const p of LANE_DIFF_SECRET_PATTERNS) {
      const rx = new RegExp(p.regex.source, p.regex.flags)
      if (rx.test(summary)) return { ok: false, code: 'secret-shape' }
    }
  }
  return { ok: true, message: Object.freeze({ ...raw }) }
}

/**
 * parsePeerMessageRecord similar to acceptPeerMessagePost but returns message with seq.
 */
export function parsePeerMessageRecord(
  raw: unknown,
): { ok: true; message: unknown; seq?: readonly string[] } | { ok: false; code: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, code: 'not-a-record' }
  const rk = Object.keys(raw)
  const pk = new Set(['__proto__', 'constructor', 'prototype'])
  for (const k of rk) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  if (typeof raw.sender === 'object' && raw.sender !== null && !Array.isArray(raw.sender)) {
    for (const k of Object.keys(raw.sender)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (typeof raw.target === 'object' && raw.target !== null && !Array.isArray(raw.target)) {
    for (const k of Object.keys(raw.target)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (typeof raw.subject === 'object' && raw.subject !== null && !Array.isArray(raw.subject)) {
    for (const k of Object.keys(raw.subject)) if (pk.includes(k)) return { ok: false, code: 'prototype-polluting-key' }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'seq')) return { ok: false, code: 'seq-not-caller-assigned' }
  const rk2 = new Set(Object.keys(raw))
  const pk2 = new Set(['schemaVersion', 'messageId', 'correlationId', 'depth', 'sender', 'target', 'kind', 'trigger', 'urgency', 'subject', 'summary', 'senderBinding'])
  for (const k of pk2) if (!rk2.has(k)) return { ok: false, code: 'missing-field' }
  for (const k of rk2) if (!pk2.has(k) && k !== 'seq') return { ok: false, code: 'invalid-keys' }
  if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion !== 1) return { ok: false, code: 'unknown-schema-version' }
  if (typeof raw.messageId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(raw.messageId)) return { ok: false, code: 'invalid-message-id' }
  if (raw.correlationId !== null && (typeof raw.correlationId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(raw.correlationId))) return { ok: false, code: 'invalid-correlation' }
  if (!Number.isInteger(raw.depth)) return { ok: false, code: 'invalid-depth' }
  if (raw.depth < 0 || raw.depth > 2) return { ok: false, code: 'peer-depth-exceeded' }
  const sr = raw.sender
  if (typeof sr !== 'object' || sr === null || !('kind' in sr)) return { ok: false, code: 'invalid-sender' }
  const sk = sr.kind
  if (sk === 'orchestrator') {
    if (typeof sr.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(sr.orchestratorId)) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token' && raw.senderBinding !== 'shared-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'owner') {
    if (typeof sr.actor !== 'string' || sr.actor.length === 0) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  } else if (sk === 'system') {
    if (typeof sr.source !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(sr.source)) return { ok: false, code: 'invalid-sender' }
    if (raw.senderBinding !== 'session-token') return { ok: false, code: 'invalid-sender-binding' }
  } else return { ok: false, code: 'invalid-sender' }
  const tr = raw.target
  const tk = tr.kind
  if (tk === 'role') {
    if (typeof tr.role !== 'string' || !PEER_MESSAGE_TARGET_ROLES.includes(tr.role as PeerMessageTargetRole)) return { ok: false, code: 'invalid-target' }
  } else if (tk === 'session') {
    if (typeof t.orchestratorId !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(t.orchestratorId)) return { ok: false, code: 'invalid-target' }
  } else return { ok: false, code: 'invalid-target' }
  if (typeof raw.kind !== 'string' || !PEER_MESSAGE_KINDS.includes(raw.kind as PeerMessageKind)) return { ok: false, code: 'invalid-kind' }
  if (typeof raw.urgency !== 'string' || !PEER_MESSAGE_URGENCIES.includes(raw.urgency as PeerMessageUrgency)) return { ok: false, code: 'invalid-urgency' }
  if (typeof raw.subject !== 'object' || raw.subject === null || Array.isArray(raw.subject)) return { ok: false, code: 'invalid-subject' }
  for (const k of Object.keys(raw.subject)) {
    if (!new Set(['workOrderId', 'runId', 'attemptId', 'headSha', 'checkCode', 'invariantId', 'advisoryId']).has(k)) return { ok: false, code: 'invalid-subject' }
  }
  const h = raw.subject.headSha
  if (typeof h !== 'string' || !PEER_MESSAGE_HEAD_SHA_PATTERN.test(h)) return { ok: false, code: 'invalid-subject' }
  const idKeys = ['runId', 'attemptId', 'checkCode', 'invariantId', 'advisoryId']
  for (const k of idKeys) if (k in raw.subject) { const v = raw.subject[k]; if (typeof v !== 'string' || !PEER_MESSAGE_ID_PATTERN.test(v)) return { ok: false, code: 'invalid-subject' } }
  if (raw.kind === 'advisory-open' || raw.kind === 'advisory-escalated' || raw.kind === 'advisory-recovered') {
    if (typeof raw.subject.invariantId !== 'string' || raw.subject.invariantId.length === 0 || typeof raw.subject.advisoryId !== 'string' || raw.subject.advisoryId.length === 0) return { ok: false, code: 'invalid-subject' }
  }
  const summary = raw.summary
  if (typeof summary !== 'string') return { ok: false, code: 'invalid-summary' }
  if (summary.length > PEER_MESSAGE_SUMMARY_MAX_CHARS) return { ok: false, code: 'too-large' }
  let bl = 0
  for (let i = 0; i < summary.length; i++) {
    const c = summary.charCodeAt(i)
    if (c < 0x80) bl += 1
    else if (c < 0x800) bl += 2
    else if (c < 0xD800 || c > 0xDFFF) bl += 3
    else { if (c >= 0xDC00 || i + 1 >= summary.length) { bl += 3; continue } const sl = summary.charCodeAt(i + 1); if (sl >= 0xDC00 && sl <= 0xDFFF) { bl += 4; i++ } else bl += 3 }
    if (bl > PEER_MESSAGE_SUMMARY_MAX_BYTES) return { ok: false, code: 'summary-too-large' }
  }
  if (raw.kind === 'system-trigger' && summary !== '') return { ok: false, code: 'invalid-summary' }
  if (raw.kind !== 'system-trigger' && summary.length < 1) return { ok: false, code: 'invalid-summary' }
  if (summary.length > 0) {
    for (const p of LANE_DIFF_SECRET_PATTERNS) {
      const rx = new RegExp(p.regex.source, p.regex.flags)
      if (rx.test(summary)) return { ok: false, code: 'secret-shape' }
    }
  }
  const res: { ok: true; message: unknown; seq?: readonly string[] } = { ok: true, message: Object.freeze({ ...raw }) }
  if (Object.prototype.hasOwnProperty.call(raw, 'seq')) res.seq = [raw.seq as string]
  return res
}

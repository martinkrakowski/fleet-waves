/**
 * The pure domain of the agent handoff channel: the typed `handoff` / `assign`
 * / `inbox` request, its `<runId>/handoff/<n>` key, the admission caps and the
 * keyed append decision.
 *
 * Everything here is a pure function of its arguments: no I/O, no clock, no
 * store and no `node:` import. The facts the admission needs (how many
 * messages the run and the window already hold, whether the target is busy)
 * are supplied by the caller; this module never counts and never reads a
 * store.
 *
 * A payload carries data only. There is no field anywhere in this module for a
 * grant, a decision, an instruction or a permission, and no function here
 * returns one: a handoff is never an authority.
 *
 * Untrusted input is read once through `snapshotPlainData` with the frozen
 * domain limits and then through `readExactPlainRecord`, so no getter and no
 * proxy trap ever runs. Every refusal is a typed reason token that names no
 * rejected value, no field and no path, and no refusal carries a detail.
 */

import type { IsProxy, PlainDataLimits, PlainDataRefusalReason } from '@fleet/shared';
import { containsSecretShape, snapshotPlainData } from '@fleet/shared';

import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import { readExactPlainRecord } from './plain-record-reads.js';

/** The three modes of the channel. */
export const AGENT_HANDOFF_KINDS = ['handoff', 'assign', 'inbox'] as const;
export type AgentHandoffKind = (typeof AGENT_HANDOFF_KINDS)[number];

/** Every refusal reason of the channel; none of them names a value. */
export const AGENT_HANDOFF_REFUSALS = [
  'handoff-invalid-request',
  'handoff-payload-oversized',
  'handoff-depth-exceeded',
  'handoff-cap-exceeded',
  'handoff-rate-limited',
  'handoff-target-busy',
  'handoff-timeout',
  'handoff-duplicate-key',
  'handoff-result-without-intent',
  'handoff-result-after-final',
  'handoff-digest-mismatch',
] as const;
export type AgentHandoffRefusal = (typeof AGENT_HANDOFF_REFUSALS)[number];

/**
 * The caps of the channel. `syncTimeoutMs` is carried for the unit that
 * implements the synchronous mode; nothing here enforces it.
 */
export const AGENT_HANDOFF_LIMITS = Object.freeze({
  maxDepth: 2,
  maxTextBytes: 8_192,
  maxSubjectIds: 16,
  maxIdBytes: 128,
  maxMessagesPerRun: 64,
  maxMessagesPerWindow: 8,
  rateWindowMs: 60_000,
  syncTimeoutMs: 600_000,
});

/** The payload of a request: data only, never an instruction. */
export interface AgentHandoffPayload {
  readonly senderId: string;
  readonly targetId: string;
  readonly subjectIds: readonly string[];
  readonly text: string;
}

/** One request of the channel, as read from an untrusted input. */
export interface AgentHandoffRequest {
  readonly kind: AgentHandoffKind;
  readonly runId: string;
  readonly depth: number;
  readonly payload: AgentHandoffPayload;
}

/** The outcome of reading one request: a refusal carries its reason only. */
export type AgentHandoffRequestRead =
  | { readonly ok: true; readonly request: AgentHandoffRequest }
  | { readonly ok: false; readonly reason: AgentHandoffRefusal };

/** The outcome of building one key. */
export type AgentHandoffKeyResult =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly error: string };

/** The parts of one handoff key. */
export interface AgentHandoffKeyParts {
  readonly runId: string;
  readonly ordinal: number;
}

/** The facts the admission needs; the caller counts them, never this module. */
export interface AgentHandoffAdmissionFacts {
  readonly messagesInRun: number;
  readonly messagesInWindow: number;
  readonly targetBusy: boolean;
}

/** The outcome of one admission decision. */
export type AgentHandoffAdmission =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AgentHandoffRefusal };

/** The version of one journal entry. */
export const AGENT_HANDOFF_ENTRY_VERSION = 1 as const;

/** Whether an entry records the intent or the result of a handoff. */
export type AgentHandoffEntryKind = 'intent' | 'result';

/** The outcome a result entry records. */
export type AgentHandoffOutcome = 'completed' | 'refused' | 'ambiguous' | 'timeout';

/** One journal entry of the channel. */
export interface AgentHandoffEntryRecord {
  readonly version: typeof AGENT_HANDOFF_ENTRY_VERSION;
  readonly entryId: string;
  readonly kind: AgentHandoffEntryKind;
  readonly key: string;
  readonly runId: string;
  readonly recordedAtIso: string;
  readonly mode: AgentHandoffKind;
  readonly depth: number;
  readonly payload: AgentHandoffPayload | null;
  readonly outcome: AgentHandoffOutcome | null;
  readonly reasonCode: string | null;
  readonly requestDigest: string | null;
}

/** The outcome of one append decision; a refusal carries no detail. */
export type AgentHandoffAppendDecision =
  | { readonly ok: true; readonly entry: AgentHandoffEntryRecord }
  | { readonly ok: false; readonly reason: AgentHandoffRefusal; readonly detail: null };

/**
 * The snapshot limits of one request. The root object and the payload carry
 * four keys each, the subject ids are at most the cap above, and the deepest
 * value is a string of the payload cap: the bounds admit the accepted shape
 * and refuse everything wider, deeper, longer or more numerous. Frozen, so a
 * caller cannot widen them at runtime.
 */
const AGENT_HANDOFF_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 8,
  maxArrayLength: AGENT_HANDOFF_LIMITS.maxSubjectIds,
  maxNodes: 64,
  maxStringLength: AGENT_HANDOFF_LIMITS.maxTextBytes,
});

/** The exact keys of the request record. */
const REQUEST_KEYS = ['kind', 'runId', 'depth', 'payload'] as const;

/** The exact keys of the payload record. */
const PAYLOAD_KEYS = ['senderId', 'targetId', 'subjectIds', 'text'] as const;

/** The declared modes, as a set for one membership test. */
const HANDOFF_KINDS: ReadonlySet<string> = new Set(AGENT_HANDOFF_KINDS);

/**
 * One identifier: a leading alphanumeric, then alphanumerics, dot, underscore,
 * colon or dash, up to the byte cap. The pattern is ASCII-only, so the byte
 * cap and the character count agree for every accepted value.
 */
const HANDOFF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The ordinal of a key: a positive integer without a leading zero. */
const HANDOFF_ORDINAL_PATTERN = /^[1-9][0-9]*$/;

/** The longest key the channel writes. */
const MAX_HANDOFF_KEY_LENGTH = 256;

/** The one message every refused key carries; it names no value. */
const INVALID_HANDOFF_KEY_ERROR = 'invalid handoff key';

/** The outcome of reading one field of a request. */
type FieldRead<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: AgentHandoffRefusal };

/**
 * Reads one untrusted handoff request.
 *
 * The request is read once through `snapshotPlainData` with the frozen domain
 * limits (which refuses a proxy, an accessor, a cycle, a sparse array and
 * every over-wide, over-deep, over-long or over-numerous input without
 * running a trap or a getter) and then through `readExactPlainRecord` (which
 * refuses a missing, an extra or a prototype-polluting key). Every field check
 * below is O(1) against those bounds, except the byte count of the text.
 *
 * `isProxy` is a required, separate positional parameter with no default and
 * no fallback detector: a missing or throwing detector is refused by the
 * snapshot itself, which this reader maps to `handoff-invalid-request`.
 *
 * A depth above the cap is not refused here: the read succeeds and the
 * admission decision refuses the request with `handoff-depth-exceeded`.
 */
export function readAgentHandoffRequest(input: unknown, isProxy: IsProxy): AgentHandoffRequestRead {
  const snap = snapshotPlainData(input, isProxy, AGENT_HANDOFF_SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return { ok: false, reason: snapshotRefusal(snap.reason) };
  }
  const value = snap.value;
  if (!isRecordValue(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const record = readExactPlainRecord(value, REQUEST_KEYS);
  if (record === null) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const kind = readHandoffKind(record['kind']);
  if (!kind.ok) {
    return { ok: false, reason: kind.reason };
  }
  const runId = readRunId(record['runId']);
  if (!runId.ok) {
    return { ok: false, reason: runId.reason };
  }
  const depth = readDepth(record['depth']);
  if (!depth.ok) {
    return { ok: false, reason: depth.reason };
  }
  const payload = readHandoffPayload(record['payload']);
  if (!payload.ok) {
    return { ok: false, reason: payload.reason };
  }
  return {
    ok: true,
    request: Object.freeze({
      kind: kind.value,
      runId: runId.value,
      depth: depth.value,
      payload: payload.value,
    }),
  };
}

/**
 * Builds the key of one handoff of a run: `<runId>/handoff/<ordinal>`.
 *
 * A run id that is not a lane run id and an ordinal that is not an integer of
 * one or more are refused with one fixed message that names no value. The key
 * is at most 256 characters long.
 */
export function agentHandoffKey(runId: string, ordinal: number): AgentHandoffKeyResult {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return { ok: false, error: INVALID_HANDOFF_KEY_ERROR };
  }
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1) {
    return { ok: false, error: INVALID_HANDOFF_KEY_ERROR };
  }
  const key = `${runId}/handoff/${ordinal}`;
  if (key.length > MAX_HANDOFF_KEY_LENGTH) {
    return { ok: false, error: INVALID_HANDOFF_KEY_ERROR };
  }
  return { ok: true, key };
}

/**
 * Parses one handoff key. Only the exact shape the builder writes is
 * accepted: a lane run id, the `handoff` segment and a positive ordinal
 * without a leading zero, in a key of at most 256 characters. Everything else
 * is null.
 */
export function parseAgentHandoffKey(key: unknown): AgentHandoffKeyParts | null {
  if (typeof key !== 'string' || key.length > MAX_HANDOFF_KEY_LENGTH) {
    return null;
  }
  const parts = key.split('/');
  if (parts.length !== 3) {
    return null;
  }
  const [runId, segment, ordinalText] = parts;
  if (segment !== 'handoff' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  if (!HANDOFF_ORDINAL_PATTERN.test(ordinalText)) {
    return null;
  }
  const ordinal = Number(ordinalText);
  if (!Number.isSafeInteger(ordinal)) {
    return null;
  }
  return { runId, ordinal };
}

/**
 * Decides whether one request is admitted, in this order: the depth cap, the
 * per-run message cap, the rate window cap and the busy target. The facts are
 * the caller's: this module never counts, never reads a store and never uses a
 * clock.
 */
export function evaluateAgentHandoffAdmission(
  request: AgentHandoffRequest,
  facts: AgentHandoffAdmissionFacts,
): AgentHandoffAdmission {
  if (request.depth > AGENT_HANDOFF_LIMITS.maxDepth) {
    return { ok: false, reason: 'handoff-depth-exceeded' };
  }
  if (facts.messagesInRun >= AGENT_HANDOFF_LIMITS.maxMessagesPerRun) {
    return { ok: false, reason: 'handoff-cap-exceeded' };
  }
  if (facts.messagesInWindow >= AGENT_HANDOFF_LIMITS.maxMessagesPerWindow) {
    return { ok: false, reason: 'handoff-rate-limited' };
  }
  if (facts.targetBusy === true) {
    return { ok: false, reason: 'handoff-target-busy' };
  }
  return { ok: true };
}

/**
 * Decides whether one entry is appended to the journal of its run.
 *
 * The function is pure and does not throw for typed entries; the adapter
 * validates a stored entry before it calls this, so no hostile input is read
 * here. The rules are:
 * - an intent whose key already holds an intent is refused: with another
 *   digest as `handoff-digest-mismatch` (a replay of a changed request, before
 *   anything is written) and with the same digest as `handoff-duplicate-key`
 *   (already recorded, so the caller replays the recorded outcome);
 * - a result whose key holds no intent is refused as
 *   `handoff-result-without-intent`;
 * - a result whose key already holds a final result (an outcome other than
 *   `ambiguous`) is refused as `handoff-result-after-final`;
 * - an intent without a result is a legal, reconcilable state and is not
 *   refused.
 */
export function decideAgentHandoffAppend(
  existing: readonly AgentHandoffEntryRecord[],
  entry: AgentHandoffEntryRecord,
): AgentHandoffAppendDecision {
  const sameKey = existing.filter((record) => record.key === entry.key);
  if (entry.kind === 'intent') {
    return decideIntentAppend(sameKey, entry);
  }
  if (!sameKey.some((record) => record.kind === 'intent')) {
    return refuseAppend('handoff-result-without-intent');
  }
  if (sameKey.some((record) => record.kind === 'result' && record.outcome !== 'ambiguous')) {
    return refuseAppend('handoff-result-after-final');
  }
  return { ok: true, entry };
}

/** The refusal of one append; it carries a reason and no detail. */
function refuseAppend(reason: AgentHandoffRefusal): AgentHandoffAppendDecision {
  return { ok: false, reason, detail: null };
}

/** The decision for an intent whose key may already hold one. */
function decideIntentAppend(
  sameKey: readonly AgentHandoffEntryRecord[],
  entry: AgentHandoffEntryRecord,
): AgentHandoffAppendDecision {
  const recorded = sameKey.find((record) => record.kind === 'intent');
  if (recorded === undefined) {
    return { ok: true, entry };
  }
  if (!sameDigest(recorded.requestDigest, entry.requestDigest)) {
    return refuseAppend('handoff-digest-mismatch');
  }
  return refuseAppend('handoff-duplicate-key');
}

/**
 * Whether two digests are the same. They are equal only when both are
 * strings and equal; a digest that is absent on either side is never equal.
 */
function sameDigest(left: string | null, right: string | null): boolean {
  return typeof left === 'string' && typeof right === 'string' && left === right;
}

/**
 * Maps a snapshot refusal to a reason of the channel. A string that is too
 * long and an array with too many items are over-sized; every other refusal
 * (a proxy, an accessor, a cycle, a sparse array, a non-plain value, an
 * over-wide, over-deep or over-numerous input, a missing or throwing
 * detector) is an invalid request.
 */
function snapshotRefusal(reason: PlainDataRefusalReason): AgentHandoffRefusal {
  if (reason === 'too-long' || reason === 'too-many-items') {
    return 'handoff-payload-oversized';
  }
  return 'handoff-invalid-request';
}

/** Whether a value is a record the exact-key reader accepts. */
function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads the mode of a request. */
function readHandoffKind(value: unknown): FieldRead<AgentHandoffKind> {
  if (typeof value !== 'string' || !HANDOFF_KINDS.has(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  return { ok: true, value: value as AgentHandoffKind };
}

/** Reads the run id of a request. */
function readRunId(value: unknown): FieldRead<string> {
  if (typeof value !== 'string' || !LANE_RUN_ID_PATTERN.test(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  return { ok: true, value };
}

/** Reads the depth of a request: a whole number of zero or more. */
function readDepth(value: unknown): FieldRead<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  return { ok: true, value };
}

/** Reads the payload of a request and returns it frozen. */
function readHandoffPayload(value: unknown): FieldRead<AgentHandoffPayload> {
  if (!isRecordValue(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const fields = readExactPlainRecord(value, PAYLOAD_KEYS);
  if (fields === null) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const senderId = readHandoffId(fields['senderId']);
  if (senderId === null) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const targetId = readHandoffId(fields['targetId']);
  if (targetId === null) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  const subjectIds = readSubjectIds(fields['subjectIds']);
  if (!subjectIds.ok) {
    return { ok: false, reason: subjectIds.reason };
  }
  const text = readHandoffText(fields['text']);
  if (!text.ok) {
    return { ok: false, reason: text.reason };
  }
  return {
    ok: true,
    value: Object.freeze({
      senderId,
      targetId,
      subjectIds: Object.freeze(subjectIds.value),
      text: text.value,
    }),
  };
}

/**
 * Reads the subject ids of a payload. The field must be a dense array: the
 * kernel refuses a hole and this reader refuses an array-like object whose
 * length lies. More ids than the cap is over-sized, and every id is read like
 * every other identifier.
 */
function readSubjectIds(value: unknown): FieldRead<readonly string[]> {
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  if (value.length > AGENT_HANDOFF_LIMITS.maxSubjectIds) {
    return { ok: false, reason: 'handoff-payload-oversized' };
  }
  const subjectIds: string[] = [];
  for (const subjectId of value) {
    if (!isHandoffId(subjectId)) {
      return { ok: false, reason: 'handoff-invalid-request' };
    }
    subjectIds.push(subjectId);
  }
  return { ok: true, value: subjectIds };
}

/**
 * Reads the text of a payload. A text over the byte cap is over-sized; a
 * secret-shaped text is an invalid request, because a handoff never carries a
 * credential.
 */
function readHandoffText(value: unknown): FieldRead<string> {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  if (utf8ByteLength(value) > AGENT_HANDOFF_LIMITS.maxTextBytes) {
    return { ok: false, reason: 'handoff-payload-oversized' };
  }
  if (containsSecretShape(value)) {
    return { ok: false, reason: 'handoff-invalid-request' };
  }
  return { ok: true, value };
}

/** Reads one identifier of a payload; null when it is not one. */
function readHandoffId(value: unknown): string | null {
  if (!isHandoffId(value)) {
    return null;
  }
  return value;
}

/**
 * Whether a value is one identifier: a string of at most the byte cap that
 * matches the identifier pattern and carries no secret shape.
 */
function isHandoffId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (utf8ByteLength(value) > AGENT_HANDOFF_LIMITS.maxIdBytes) {
    return false;
  }
  if (!HANDOFF_ID_PATTERN.test(value)) {
    return false;
  }
  return !containsSecretShape(value);
}

/** The UTF-8 byte length of a string. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

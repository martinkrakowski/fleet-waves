/**
 * FC8I: pure run-claim arbitration domain (plan FC-8.8). Types, hostile-input
 * readers and the `SKIP LOCKED` selection rules shared by the RunClaimPort
 * and its adapters: multiple concurrent claimers contend for queued runs
 * without double-claiming, and there is no designated-dispatcher assumption.
 *
 * Domain-only: no port, no adapter, no persistence, no clock read (`nowIso`
 * is an explicit input), no randomness (`claimId`, `claimerId` and `runId`
 * are explicit inputs), no network, no I/O, no shell command.
 *
 * Hostile-input rule: every reader runs the mandatory injected `isProxy`
 * detector (a separate positional parameter, never a field of an options
 * object) before any reflection, reads untrusted input exactly once through
 * `snapshotPlainData` with domain-sized limits, and never invokes a getter
 * or a Proxy `get` trap. No rejected value is ever echoed into a refusal,
 * an error or a log. Every refusal is a typed reason; an unknown state is
 * never a pass.
 */

import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { isCalendarDateTime } from './plain-record-reads.js';

/** Hard cap on how many queued runs one enqueue may carry. */
export const MAX_CLAIM_QUEUE_RUNS = 10_000;

/** Bounded claim/lease TTL; `0`, negative, non-integer or larger is refused. */
export const MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** One run waiting in the claim queue. */
export interface QueuedRunCandidate {
  readonly runId: string;
  readonly queuePosition: number;
}

/** The claim request: who claims, with which claim id, when, for how long. */
export interface RunClaimRequest {
  readonly claimerId: string;
  readonly claimId: string;
  readonly nowIso: string;
  readonly ttlMs: number;
}

/** The release request: which claim, by which owner, when. */
export interface ReleaseClaimRequest {
  readonly claimId: string;
  readonly claimerId: string;
  readonly nowIso: string;
}

/** The durable record of one granted claim. */
export interface RunClaimRecord {
  readonly claimId: string;
  readonly runId: string;
  readonly claimerId: string;
  readonly queuePosition: number;
  readonly claimedAtIso: string;
  readonly expiresAtIso: string;
}

/** The adapter-facing shape of one active claim, with its expiry in ms. */
export interface ActiveRunClaim {
  readonly claimId: string;
  readonly runId: string;
  readonly expiresAtMs: number;
}

export type RunClaimRefusalReason =
  | 'invalid-request'
  | 'invalid-timestamp'
  | 'invalid-ttl'
  | 'invalid-run'
  | 'too-many-runs'
  | 'duplicate-claim-id';

export type ReleaseClaimRefusalReason = 'invalid-request' | 'invalid-timestamp';

export type ClaimResult =
  | { readonly outcome: 'claimed'; readonly claim: RunClaimRecord }
  | { readonly outcome: 'empty' }
  | { readonly outcome: 'refused'; readonly reason: RunClaimRefusalReason };

export type ReleaseClaimResult =
  | { readonly outcome: 'released'; readonly claimId: string; readonly runId: string }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'expired' }
  | { readonly outcome: 'refused'; readonly reason: ReleaseClaimRefusalReason };

export type RunClaimRequestRead =
  | { readonly ok: true; readonly request: RunClaimRequest }
  | { readonly ok: false; readonly reason: RunClaimRefusalReason };

export type ReleaseClaimRequestRead =
  | { readonly ok: true; readonly request: ReleaseClaimRequest }
  | { readonly ok: false; readonly reason: ReleaseClaimRefusalReason };

export type QueuedRunsRead =
  | { readonly ok: true; readonly runs: readonly QueuedRunCandidate[] }
  | { readonly ok: false; readonly reason: 'invalid-run' | 'too-many-runs' };

export type QueuedRunRead =
  | { readonly ok: true; readonly run: QueuedRunCandidate }
  | { readonly ok: false; readonly reason: 'invalid-run' };

/** Snapshot limits for one claim/release request object (O(1) bounded traversal). */
const REQUEST_LIMITS = {
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: 512,
} as const;

/** Snapshot limits for one run record (O(1) bounded traversal). */
const RUN_LIMITS = {
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: 512,
} as const;

/**
 * Snapshot limits for the whole queued-run list: an O(MAX_CLAIM_QUEUE_RUNS)
 * traversal bound plus the accepted O(K) engine bound for
 * `[[OwnPropertyKeys]]` on the list and its entries.
 */
const QUEUE_LIMITS = {
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: MAX_CLAIM_QUEUE_RUNS,
  maxNodes: MAX_CLAIM_QUEUE_RUNS * 3 + 8,
  maxStringLength: 512,
} as const;

const CLAIM_REQUEST_KEYS: readonly string[] = ['claimerId', 'claimId', 'nowIso', 'ttlMs'];
const RELEASE_REQUEST_KEYS: readonly string[] = ['claimId', 'claimerId', 'nowIso'];
const RUN_KEYS: readonly string[] = ['runId', 'queuePosition'];

/** The own data keys a prototype-polluting input would carry. */
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Code-unit string comparison; deterministic across engines. */
function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A non-empty trimmed string of at most 256 UTF-8 bytes without a secret shape. */
function isValidId(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    return false;
  }
  if (new TextEncoder().encode(value).byteLength > 256) {
    return false;
  }
  return !containsSecretShape(value);
}

/** Zoned ISO-8601 naming a real calendar instant that `Date.parse` accepts. */
function isZonedIso(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_PATTERN.test(value) &&
    isCalendarDateTime(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

/**
 * True when the frozen snapshot copy carries a prototype-polluting own key.
 * The shared snapshot copies an own `__proto__` key as data
 * (`defineProperty` keeps it an own data property of the fresh null-prototype
 * copy), so the copy's key list is checked explicitly. O(1) over the bounded
 * key list.
 */
function hasPrototypePollutingKey(record: Record<string, unknown>): boolean {
  for (const key of POLLUTING_KEYS) {
    if (Object.hasOwn(record, key)) {
      return true;
    }
  }
  return false;
}

/**
 * True when the snapshot's root value is a plain record with exactly the
 * allowed keys (no missing key, no extra key, no polluting key).
 */
function isExactPlainRecord(
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== allowed.length || hasPrototypePollutingKey(record)) {
    return false;
  }
  for (const key of keys) {
    if (!allowed.includes(key)) {
      return false;
    }
  }
  return true;
}

/**
 * O(1) pre-gate for the raw queued-run array: run before any key
 * enumeration, so a `length > MAX_CLAIM_QUEUE_RUNS` or `>= 2**32 - 1` list
 * is refused as `'too-many-runs'` without `ownKeys` or traversal. Checks the
 * injected `isProxy` detector, `Array.isArray`, the prototype and the own
 * `length` property descriptor (a Proxy throwing on any of these reads is
 * not overlong; the caller's later reads refuse it). Never throws.
 */
function isOverlongRunList(value: unknown, isProxy: IsProxy): boolean {
  try {
    if (isProxy(value) || !Array.isArray(value)) {
      return false;
    }
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      lengthDescriptor === undefined ||
      lengthDescriptor.get !== undefined ||
      lengthDescriptor.set !== undefined ||
      typeof lengthDescriptor.value !== 'number'
    ) {
      return false;
    }
    const length = lengthDescriptor.value;
    if (!Number.isSafeInteger(length) || length < 0) {
      return false;
    }
    return length > MAX_CLAIM_QUEUE_RUNS || length >= 2 ** 32 - 1;
  } catch {
    return false;
  }
}

/** Map a snapshot refusal on a claim request to its field-specific reason. */
function mapClaimRequestSnapshotFailure(
  path: string | null,
): RunClaimRefusalReason {
  if (path === 'nowIso' || path?.startsWith('nowIso.') === true || path?.startsWith('nowIso[') === true) {
    return 'invalid-timestamp';
  }
  if (path === 'ttlMs' || path?.startsWith('ttlMs.') === true || path?.startsWith('ttlMs[') === true) {
    return 'invalid-ttl';
  }
  return 'invalid-request';
}

/** Map a snapshot refusal on a release request to its field-specific reason. */
function mapReleaseRequestSnapshotFailure(
  path: string | null,
): ReleaseClaimRefusalReason {
  if (path === 'nowIso' || path?.startsWith('nowIso.') === true || path?.startsWith('nowIso[') === true) {
    return 'invalid-timestamp';
  }
  return 'invalid-request';
}

/**
 * Read one untrusted claim request once through `snapshotPlainData` with
 * domain-sized limits (`isProxy` is a separate positional parameter, never
 * an options field). Cost: O(1) bounded traversal (maxNodes 16), plus the
 * accepted O(K) engine bound for the `Reflect.ownKeys` of the root object.
 * Missing `nowIso` and an invalid calendar ISO are both `'invalid-timestamp'`;
 * missing `ttlMs` and an exhausted or invalid TTL budget are both
 * `'invalid-ttl'`. Never throws, never echoes a rejected value.
 */
export function readRunClaimRequest(
  request: unknown,
  isProxy: IsProxy = () => false,
): RunClaimRequestRead {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-request' };
  }
  let snapshot: ReturnType<typeof snapshotPlainData>;
  try {
    snapshot = snapshotPlainData(request, isProxy, REQUEST_LIMITS);
  } catch {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!snapshot.ok) {
    return { ok: false, reason: mapClaimRequestSnapshotFailure(snapshot.path) };
  }
  if (!isExactPlainRecord(snapshot.value, CLAIM_REQUEST_KEYS)) {
    // A missing or extra key: name the field when the key set says which one
    // is missing, else the generic request refusal.
    return { ok: false, reason: missingClaimRequestKeyReason(snapshot.value) };
  }
  const record = snapshot.value;
  if (!isValidId(record.claimerId) || !isValidId(record.claimId)) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!isZonedIso(record.nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  const ttlMs = record.ttlMs;
  if (
    typeof ttlMs !== 'number' ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > MAX_CLAIM_TTL_MS
  ) {
    // `0`, negative, non-integer, NaN, Infinity and -0 all land here.
    return { ok: false, reason: 'invalid-ttl' };
  }
  return {
    ok: true,
    request: {
      claimerId: record.claimerId as string,
      claimId: record.claimId as string,
      nowIso: record.nowIso as string,
      ttlMs: ttlMs as number,
    },
  };
}

/** Name the missing key of a claim-request-shaped root, else the generic reason. */
function missingClaimRequestKeyReason(value: unknown): RunClaimRefusalReason {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return 'invalid-request';
  }
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, 'nowIso')) {
    return 'invalid-timestamp';
  }
  if (!Object.hasOwn(record, 'ttlMs')) {
    return 'invalid-ttl';
  }
  return 'invalid-request';
}

/**
 * Read one untrusted release request once through `snapshotPlainData`.
 * Same cost bounds and hostile-input guarantees as `readRunClaimRequest`.
 */
export function readReleaseClaimRequest(
  request: unknown,
  isProxy: IsProxy = () => false,
): ReleaseClaimRequestRead {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-request' };
  }
  let snapshot: ReturnType<typeof snapshotPlainData>;
  try {
    snapshot = snapshotPlainData(request, isProxy, REQUEST_LIMITS);
  } catch {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!snapshot.ok) {
    return { ok: false, reason: mapReleaseRequestSnapshotFailure(snapshot.path) };
  }
  if (!isExactPlainRecord(snapshot.value, RELEASE_REQUEST_KEYS)) {
    if (snapshot.value !== null && typeof snapshot.value === 'object' && !Array.isArray(snapshot.value)) {
      const record = snapshot.value as Record<string, unknown>;
      if (!Object.hasOwn(record, 'nowIso')) {
        return { ok: false, reason: 'invalid-timestamp' };
      }
    }
    return { ok: false, reason: 'invalid-request' };
  }
  const record = snapshot.value;
  if (!isValidId(record.claimerId) || !isValidId(record.claimId)) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!isZonedIso(record.nowIso)) {
    return { ok: false, reason: 'invalid-timestamp' };
  }
  return {
    ok: true,
    request: {
      claimId: record.claimId as string,
      claimerId: record.claimerId as string,
      nowIso: record.nowIso as string,
    },
  };
}

/** Read one untrusted run record (`{ runId, queuePosition }`). */
function readQueuedRunRecord(run: unknown, isProxy: IsProxy): QueuedRunRead {
  let snapshot: ReturnType<typeof snapshotPlainData>;
  try {
    snapshot = snapshotPlainData(run, isProxy, RUN_LIMITS);
  } catch {
    return { ok: false, reason: 'invalid-run' };
  }
  if (!snapshot.ok || !isExactPlainRecord(snapshot.value, RUN_KEYS)) {
    return { ok: false, reason: 'invalid-run' };
  }
  const record = snapshot.value;
  if (!isValidId(record.runId)) {
    return { ok: false, reason: 'invalid-run' };
  }
  const queuePosition = record.queuePosition;
  if (typeof queuePosition !== 'number' || !Number.isSafeInteger(queuePosition) || queuePosition < 0) {
    return { ok: false, reason: 'invalid-run' };
  }
  return {
    ok: true,
    run: { runId: record.runId as string, queuePosition: queuePosition as number },
  };
}

/**
 * Read one untrusted queued run through `snapshotPlainData` with the run
 * limits; a non-record, a getter, a Proxy or an invalid field is
 * `'invalid-run'`. Never throws.
 */
export function readQueuedRun(run: unknown, isProxy: IsProxy = () => false): QueuedRunRead {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-run' };
  }
  return readQueuedRunRecord(run, isProxy);
}

/**
 * Read the whole untrusted queued-run list. The O(1) pre-gate refuses an
 * overlong `length` (including `>= 2**32 - 1`) with `'too-many-runs'` before
 * any key enumeration; the shared snapshot then copies the list once with
 * the queue limits, where `too-many-items` maps to `'too-many-runs'` and any
 * other refusal (non-array root, sparse hole, accessor, Proxy, symbol key,
 * cycle, over-deep entry) maps to `'invalid-run'`. Each entry is validated as
 * a plain `{ runId, queuePosition }` record. Cost: O(MAX_CLAIM_QUEUE_RUNS)
 * traversal bound plus the accepted O(K) engine bound for the
 * `Reflect.ownKeys` calls. Never throws, never echoes a rejected value.
 */
export function readQueuedRuns(runs: unknown, isProxy: IsProxy = () => false): QueuedRunsRead {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-run' };
  }
  if (isOverlongRunList(runs, isProxy)) {
    return { ok: false, reason: 'too-many-runs' };
  }
  let snapshot: ReturnType<typeof snapshotPlainData>;
  try {
    snapshot = snapshotPlainData(runs, isProxy, QUEUE_LIMITS);
  } catch {
    return { ok: false, reason: 'invalid-run' };
  }
  if (!snapshot.ok) {
    return {
      ok: false,
      reason: snapshot.reason === 'too-many-items' ? 'too-many-runs' : 'invalid-run',
    };
  }
  const value = snapshot.value;
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'invalid-run' };
  }
  const list = value as readonly unknown[];
  const out: QueuedRunCandidate[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const read = readQueuedRunRecord(list[index], isProxy);
    if (!read.ok) {
      return { ok: false, reason: 'invalid-run' };
    }
    out.push(read.run);
  }
  return { ok: true, runs: out };
}

/**
 * The pure `SKIP LOCKED` selection: deterministically pick the first queued
 * run holding no unexpired active claim. An active claim is held iff
 * `claim.expiresAtMs > nowMs`; `expiresAtMs <= nowMs` is expired and the run
 * is claimable again. Candidates are ordered by `queuePosition` ascending,
 * then `runId` ascending in code-unit order. O(n log n) over the queued
 * runs n <= MAX_CLAIM_QUEUE_RUNS, O(1) over each active claim via the set.
 * Pure: neither input is mutated, no clock is read.
 */
export function selectNextClaimableRun(
  runs: readonly QueuedRunCandidate[],
  activeClaims: readonly ActiveRunClaim[],
  nowMs: number,
): QueuedRunCandidate | null {
  const heldRunIds = new Set<string>();
  for (const claim of activeClaims) {
    if (claim.expiresAtMs > nowMs) {
      heldRunIds.add(claim.runId);
    }
  }
  const candidates = [...runs].sort((a, b) => {
    if (a.queuePosition !== b.queuePosition) {
      return a.queuePosition < b.queuePosition ? -1 : 1;
    }
    return compareCodeUnit(a.runId, b.runId);
  });
  for (const candidate of candidates) {
    if (!heldRunIds.has(candidate.runId)) {
      return candidate;
    }
  }
  return null;
}

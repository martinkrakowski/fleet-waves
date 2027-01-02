/**
 * Pure record transitions for the merge pass (plan §3.3, §3.6; lane DT9c):
 * the builders that turn a decider decision into the next entry record, the
 * durable audit fields, the successor entry, the notification vocabulary and
 * the compare-and-set decision the queue store applies. No clock, id minting,
 * I/O or throwing: every builder validates its record with
 * `readMergeQueueEntryRecord` and answers a typed refusal otherwise.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import {
  MERGE_DROP_REASONS,
  MERGE_PARK_REASONS,
  createUpdateSuccessorEntry,
  isMergeHex40,
  isMergeQueueEntryLive,
  isMergeSafeId,
  readMergeQueueEntryRecord,
  sameMergeQueueIdentity,
  settleMergeQueueEntry,
  compareMergeQueueEntries,
} from './merge-queue-records.js';
import type {
  MergeDropReason,
  MergeParkReason,
  MergeQueueEntryRecord,
  MergeQueueVetoRecord,
  MergeVerifiedBy,
} from './merge-queue-records.js';
import { isZonedIsoDateTime } from './conductor-halt.js';

export type MergeEntryBuild =
  | { readonly ok: true; readonly record: MergeQueueEntryRecord }
  | { readonly ok: false; readonly reason: 'invalid-entry' | 'invalid-input' | 'terminal-entry' | 'audit-incomplete' };

export type MergeSupersessionBuild =
  | {
      readonly ok: true;
      readonly predecessor: MergeQueueEntryRecord;
      readonly successor: MergeQueueEntryRecord;
    }
  | { readonly ok: false; readonly reason: 'invalid-entry' | 'invalid-input' | 'terminal-entry' };

/** The notification events of the merge pass (plan §3.4: ids and codes only). */
export const MERGE_NOTIFICATION_EVENTS = [
  'merged', 'dropped', 'parked', 'forge-error-exhausted', 'veto-hold', 'paused', 'halted',
] as const;
export type MergeNotificationEvent = (typeof MERGE_NOTIFICATION_EVENTS)[number];

/** The idempotence key of one notification: one per (event, id). */
export function mergeNotificationKey(event: MergeNotificationEvent, id: string): string {
  return `${event}:${id}`;
}

export function isMergeNotificationEvent(value: unknown): value is MergeNotificationEvent {
  return typeof value === 'string' && (MERGE_NOTIFICATION_EVENTS as readonly string[]).includes(value);
}

/** The event a drop raises: `forge-error-exhausted` has its own line. */
export function dropNotificationEvent(reason: MergeDropReason): MergeNotificationEvent {
  return reason === 'forge-error-exhausted' ? 'forge-error-exhausted' : 'dropped';
}

/** The event a park raises: a veto hold and an exhausted forge both have their own line. */
export function parkNotificationEvent(reason: MergeParkReason): MergeNotificationEvent {
  if (reason === 'veto-hold') {
    return 'veto-hold';
  }
  return reason === 'forge-refused' ? 'forge-error-exhausted' : 'parked';
}

export function isMergeParkReason(value: unknown): value is MergeParkReason {
  return (MERGE_PARK_REASONS as readonly unknown[]).includes(value);
}

function terminal(entry: MergeQueueEntryRecord): boolean {
  return !isMergeQueueEntryLive(entry);
}

function validated(entry: unknown): MergeQueueEntryRecord | null {
  const read = readMergeQueueEntryRecord(entry);
  return read.ok ? read.record : null;
}

/**
 * Refuse a Proxy stand-in: the structured-clone serializer refuses any Proxy
 * exotic object — root or nested — the clone probe rejects the Proxy itself
 * (full trap-free refusal arrives with the shared snapshotPlainData (PX1)
 * adoption). Called
 * only AFTER `readMergeQueueEntryRecord`'s descriptor walk has proved the
 * raw entry plain and bounded: every accessor is refused from its own
 * descriptor (so the probe reads no getter), and arrays, sparse arrays,
 * array-like objects, extra keys and prototype-polluting keys are refused
 * pre-traversal (so the serializer never materializes unbounded input). On
 * that proved-bounded data the probe costs a constant walk.
 */
function isCloneableEntry(raw: unknown): boolean {
  try {
    structuredClone(raw);
    return true;
  } catch {
    return false;
  }
}

function next(entry: MergeQueueEntryRecord, changes: Partial<MergeQueueEntryRecord>): MergeEntryBuild {
  const read = readMergeQueueEntryRecord({ ...entry, ...changes, revision: entry.revision + 1 });
  return read.ok ? { ok: true, record: read.record } : { ok: false, reason: 'invalid-entry' };
}

/** Whether two records carry the same content apart from the revision. */
export function sameMergeEntryContent(left: MergeQueueEntryRecord, right: MergeQueueEntryRecord): boolean {
  try {
    return JSON.stringify({ ...left, revision: 0 }) === JSON.stringify({ ...right, revision: 0 });
  } catch {
    return false;
  }
}

export interface ReadyAuditInput {
  readonly verifiedHeadOid: string;
  readonly verifiedBy: MergeVerifiedBy;
  readonly policyRevision: string;
  /** The head the poster's `premerge` status was read at; null keeps what the entry has. */
  readonly premergeReceiptHeadOid: string | null;
}

/** `ready` plus the verification audit fields (§3.3 effective verified head). */
export function buildReadyEntry(entry: unknown, input: ReadyAuditInput): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (
      !isMergeHex40(input.verifiedHeadOid) ||
      (input.verifiedBy !== 'contexts' && input.verifiedBy !== 'procedure') ||
      !isMergeSafeId(input.policyRevision) ||
      (input.premergeReceiptHeadOid !== null && !isMergeHex40(input.premergeReceiptHeadOid))
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, {
      state: 'ready',
      reason: null,
      verifiedHeadOid: input.verifiedHeadOid,
      verifiedBy: input.verifiedBy,
      policyRevision: input.policyRevision,
      premergeReceiptHeadOid: input.premergeReceiptHeadOid ?? current.premergeReceiptHeadOid,
    });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

export interface ParkInput {
  readonly reason: MergeParkReason;
  readonly nextAttempt: number;
  readonly notBeforeIso: string | null;
}

export function buildParkedEntry(entry: unknown, input: ParkInput): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (
      !(MERGE_PARK_REASONS as readonly unknown[]).includes(input.reason) ||
      !Number.isSafeInteger(input.nextAttempt) ||
      (input.notBeforeIso !== null && !isZonedIsoDateTime(input.notBeforeIso))
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, {
      state: 'parked',
      reason: input.reason,
      attempt: input.nextAttempt,
      notBeforeIso: input.notBeforeIso,
    });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/**
 * Release one shadow-parked entry back to `queued` at `cutover switch`
 * (SH24a): the attempt history is preserved, the park reason and
 * `notBeforeIso` are cleared, and the revision moves exactly one. An ordinary
 * park only — a `veto-hold` never persists under shadow, so it is never
 * released here. The entry is read through own data-property descriptors
 * FIRST (`readMergeQueueEntryRecord`): arrays, sparse arrays, array-like
 * objects, extra keys, prototype-polluting keys and any accessor are refused
 * pre-traversal from their descriptors, so a throwing or tracked getter is
 * never invoked (its call count stays 0) and no unbounded input is ever
 * materialized. Only after that walk has proved the entry plain and bounded
 * does the structured-clone probe run (`isCloneableEntry`), refusing a
 * supplied root or nested Proxy as a stand-in while the clone probe rejects
 * the Proxy itself (full trap-free refusal arrives with the shared
 * snapshotPlainData (PX1) adoption). Cost bound: linear in a constant — one validated read
 * of the fixed-shape entry record and one rebuilt record.
 */
export function buildReleasedParkEntry(entry: unknown): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    // Probe second: after the descriptor walk proved the entry plain and
    // bounded, the structured-clone probe refuses a Proxy stand-in (its
    // serializer rejects the Proxy before reading through it), and reads no
    // getter (accessors were refused from their descriptors). Full trap-free
    // refusal arrives with the shared snapshotPlainData (PX1) adoption.
    if (!isCloneableEntry(entry)) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (current.state !== 'parked' || current.reason === null || current.reason === 'veto-hold') {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, { state: 'queued', reason: null, notBeforeIso: null });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

export function buildDroppedEntry(entry: unknown, reason: MergeDropReason): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (!(MERGE_DROP_REASONS as readonly unknown[]).includes(reason)) {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, { state: 'dropped', reason });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/**
 * The predecessor ends `superseded`; the successor takes the live head,
 * inherits the predecessor's position (`enqueuedAtIso`) and run links, and is
 * `enqueuedBy: 'update'` (§3.3). Ids enter as a parameter, never minted here.
 */
export function buildSupersession(
  entry: unknown,
  liveHeadOid: unknown,
  successorEntryId: unknown,
): MergeSupersessionBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (!isMergeHex40(liveHeadOid) || liveHeadOid === current.headOid) {
      return { ok: false, reason: 'invalid-input' };
    }
    const successor = createUpdateSuccessorEntry(current, { entryId: successorEntryId as string, headOid: liveHeadOid });
    if (!successor.ok) {
      return { ok: false, reason: 'invalid-input' };
    }
    const predecessor = next(current, { state: 'superseded', reason: null });
    if (!predecessor.ok) {
      return { ok: false, reason: 'invalid-entry' };
    }
    return { ok: true, predecessor: predecessor.record, successor: successor.record };
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/** Record the Jev veto answer with its decision receipt id (§3.3); never invents one. */
export function buildVetoEntry(entry: unknown, veto: MergeQueueVetoRecord): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    return next(current, { veto });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

export interface MergedInput {
  readonly mergeCommitOid: string;
  readonly mergedAtIso: string;
}

/**
 * The merged entry (§3.6 audit trail). Refused unless the entry already holds
 * the verification audit (`policyRevision`, `verifiedHeadOid`, `verifiedBy`)
 * and the verified head is the entry's own head, so a merge can never be
 * recorded without its audit; the premerge receipt head and the veto stay as
 * recorded (null when the tier or the policy did not need them).
 */
export function buildMergedEntry(entry: unknown, input: MergedInput): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (!isMergeHex40(input.mergeCommitOid) || !isZonedIsoDateTime(input.mergedAtIso)) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (
      current.policyRevision === null ||
      current.verifiedBy === null ||
      current.verifiedHeadOid !== current.headOid
    ) {
      return { ok: false, reason: 'audit-incomplete' };
    }
    return next(current, {
      state: 'merged',
      reason: null,
      mergeCommitOid: input.mergeCommitOid,
      mergedAtIso: input.mergedAtIso,
    });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/**
 * Mark an entry as `merging`: from any live state except `parked` and
 * `merging`, only with the audit for its own head (`policyRevision`,
 * `verifiedBy` and `verifiedHeadOid` equal to the entry's own head), to
 * `merging` with reason `null`. The revision moves exactly one. An entry
 * the switch released from a park is `queued` with its audit, so `ready`
 * alone is not enough.
 */
export function buildMergingEntry(entry: unknown): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (current.state === 'parked' || current.state === 'merging') {
      return { ok: false, reason: 'invalid-input' };
    }
    if (
      current.policyRevision === null ||
      current.verifiedBy === null ||
      current.verifiedHeadOid !== current.headOid
    ) {
      return { ok: false, reason: 'audit-incomplete' };
    }
    return next(current, { state: 'merging', reason: null });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/**
 * Return a marked entry to `ready`: only from `merging`, to `ready`, with
 * reason `null`, every other field as it is.
 */
export function buildMergeReturnedEntry(entry: unknown): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    if (current.state !== 'merging') {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, { state: 'ready', reason: null });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

/** Ten minutes: the same limit the rollback idle rule uses. */
export const MERGE_SETTLE_MS = 10 * 60 * 1000;

/**
 * True while a write sent for an intent may still take effect at the forge: for ten minutes after the intent. A time
 * that cannot be read or lies in the future answers true.
 */
export function mergeWriteMayStillLand(intentAtIso: string, nowIso: string): boolean {
  const ageMs = Date.parse(nowIso) - Date.parse(intentAtIso);
  return Number.isNaN(ageMs) || ageMs < MERGE_SETTLE_MS;
}

export type MergeSettlePr =
  | { readonly status: 'open' | 'closed' | 'merged'; readonly headOid: string }
  | { readonly status: 'unknown' };

export type MergeSettleDecision = 'record-merge' | 'return-to-ready' | 'wait';

export interface MergeSettleInput {
  readonly entry: MergeQueueEntryRecord;
  readonly pr: MergeSettlePr;
  readonly lastIntentAtIso: string | null | 'unreadable';
  readonly nowIso: string;
}

/**
 * Decide how a `merging` entry settles (pure). The pull request is read first:
 * a merged, closed or moved-head pull request settles at once, so an unreadable
 * intent never holds it back. A merged pull request records a merge only when
 * its head is the entry's own head. A merge of another head is not this entry's
 * merge: back in `ready`, the entry is superseded by the merged head, and the
 * merge is recorded there. Only an open pull request at the
 * same head looks at the intent's age.
 */
export function decideMergingSettle(input: MergeSettleInput): MergeSettleDecision {
  const { entry, pr, lastIntentAtIso, nowIso } = input;
  if (pr.status === 'merged') {
    return pr.headOid === entry.headOid ? 'record-merge' : 'return-to-ready';
  }
  if (pr.status === 'closed') {
    return 'return-to-ready';
  }
  if (pr.status === 'open' && pr.headOid !== entry.headOid) {
    return 'return-to-ready';
  }
  if (pr.status === 'unknown') {
    return 'wait';
  }
  // Open with the same head: the intent age decides.
  if (lastIntentAtIso === null) {
    return 'return-to-ready';
  }
  return lastIntentAtIso === 'unreadable' || mergeWriteMayStillLand(lastIntentAtIso, nowIso) ? 'wait' : 'return-to-ready';
}

/** The bounded snapshot limits for the two-field external-merge input. */
const EXTERNAL_MERGE_INPUT_LIMITS = {
  maxDepth: 1,
  maxKeys: 4,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: 128,
} as const;

/** The only keys the external-merge input may carry, sorted for the exact-set check. */
/** UTF-16 code-unit order, identical to the default sort for these string keys. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

const EXTERNAL_MERGE_INPUT_KEYS = ['mergeCommitOid', 'mergedAtIso'] as const;

/**
 * Record a merge the FORGE performed (the external-merge reconciliation):
 * the entry had no verification audit of its own, so it moves to `merged`
 * with the forge-reported merge-commit oid and time and keeps every other
 * field as stored (the audit fields, the premerge receipt head and the veto
 * stay null when they were null). Unlike `buildMergedEntry` it does not
 * require the audit — the forge merge is its own receipt — but it refuses the
 * same hostile input with the same typed reasons. Cost bound: one validated
 * read of the fixed-shape entry record, one bounded `snapshotPlainData` pass
 * over the two-field input and one rebuilt record, O(1).
 *
 * The input is read ONLY through `snapshotPlainData` under the unit's own
 * limits: the required `isProxy` detector (production `types.isProxy`) runs
 * BEFORE any reflection, so a transparent or revoked Proxy is refused without
 * a trap running; accessors are refused from their own descriptors; a
 * non-plain value, an array and a plain array-like object (an extra `length`
 * or index key) are refused by the exact-key check; and a hostile object with
 * unbounded extra keys is refused by the `maxKeys` bound before any walk.
 * Every failure, including a throwing trap, is a typed `invalid-input`
 * refusal, never a throw and never an entry refusal.
 */
export function buildExternallyMergedEntry(entry: unknown, input: unknown, isProxy: IsProxy): MergeEntryBuild {
  try {
    const current = validated(entry);
    if (current === null) {
      return { ok: false, reason: 'invalid-entry' };
    }
    // Probe second: after the descriptor walk proved the entry plain and
    // bounded, the structured-clone probe refuses a Proxy stand-in (see
    // `buildReleasedParkEntry`). No new clone or reflection call site: the
    // same shared helper.
    if (!isCloneableEntry(entry)) {
      return { ok: false, reason: 'invalid-entry' };
    }
    if (terminal(current)) {
      return { ok: false, reason: 'terminal-entry' };
    }
    // The input is hostile in its own right and is read exactly once, through
    // the bounded snapshot: any throw while reading it (a throwing getter, a
    // Proxy trap) is a typed input refusal, never the entry refusal.
    const snapshot = snapshotPlainData(input, isProxy, EXTERNAL_MERGE_INPUT_LIMITS);
    if (!snapshot.ok) {
      return { ok: false, reason: 'invalid-input' };
    }
    const read = snapshot.value;
    if (typeof read !== 'object' || read === null || Array.isArray(read)) {
      return { ok: false, reason: 'invalid-input' };
    }
    // Exactly the two known keys: an extra key (an array-like `length`, an
    // index, a polluted or arbitrary extra key) is a refusal, so the snapshot
    // is never trusted beyond its two declared fields. The snapshot's key
    // list is bounded by maxKeys, so this walk is O(1).
    const keys = Object.keys(read).sort(compareCodeUnits);
    if (
      keys.length !== EXTERNAL_MERGE_INPUT_KEYS.length ||
      keys.some((key, index) => key !== EXTERNAL_MERGE_INPUT_KEYS[index])
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    const fields = read as { mergeCommitOid: unknown; mergedAtIso: unknown };
    if (!isMergeHex40(fields.mergeCommitOid) || !isZonedIsoDateTime(fields.mergedAtIso)) {
      return { ok: false, reason: 'invalid-input' };
    }
    return next(current, {
      state: 'merged',
      reason: null,
      mergeCommitOid: fields.mergeCommitOid,
      mergedAtIso: fields.mergedAtIso,
    });
  } catch {
    return { ok: false, reason: 'invalid-entry' };
  }
}

export interface MergeTransition {
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly next: MergeQueueEntryRecord;
  /** Appended with the transition when the next state is `superseded`. */
  readonly successor: MergeQueueEntryRecord | null;
}

export type MergeTransitionRefusal =
  | 'unknown-entry'
  | 'revision-conflict'
  | 'terminal-entry'
  | 'invalid-record'
  | 'invalid-successor';

export type MergeTransitionDecision =
  | {
      readonly outcome: 'applied';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
      readonly successor: MergeQueueEntryRecord | null;
    }
  | { readonly outcome: 'refused'; readonly reason: MergeTransitionRefusal | 'invalid-deadline' };

const IMMUTABLE_KEYS = [
  'version', 'entryId', 'repoDigest', 'pullRequest', 'headOid', 'enqueuedAtIso', 'enqueuedBy',
  'supersedes', 'runId', 'attemptId', 'workOrderId', 'tier',
] as const;

function sameRepository(left: MergeQueueEntryRecord, right: MergeQueueEntryRecord): boolean {
  return (
    left.repository.owner === right.repository.owner &&
    left.repository.repo === right.repository.repo &&
    left.repoDigest === right.repoDigest &&
    left.pullRequest === right.pullRequest
  );
}

/** The next record keeps the stored entry's identity and moves exactly one revision. */
function validNextRecord(target: MergeQueueEntryRecord, raw: unknown): MergeQueueEntryRecord | null {
  const read = readMergeQueueEntryRecord(raw);
  if (!read.ok || read.record.revision !== target.revision + 1 || !sameRepository(read.record, target)) {
    return null;
  }
  return IMMUTABLE_KEYS.every((key) => read.record[key] === target[key]) ? read.record : null;
}

function validSuccessor(
  entries: readonly MergeQueueEntryRecord[],
  target: MergeQueueEntryRecord,
  next: MergeQueueEntryRecord,
  raw: unknown,
): MergeQueueEntryRecord | null {
  const read = readMergeQueueEntryRecord(raw);
  if (
    next.state !== 'superseded' ||
    !read.ok ||
    read.record.supersedes !== target.entryId ||
    read.record.revision !== 1 ||
    read.record.headOid === target.headOid ||
    !sameRepository(read.record, target) ||
    read.record.enqueuedBy !== 'update' ||
    read.record.enqueuedAtIso !== target.enqueuedAtIso ||
    read.record.runId !== target.runId ||
    read.record.attemptId !== target.attemptId ||
    read.record.workOrderId !== target.workOrderId ||
    read.record.tier !== target.tier
  ) {
    return null;
  }
  const candidate = read.record;
  return entries.some((other) => other.entryId === candidate.entryId) ? null : candidate;
}

/**
 * A live entry of the successor's identity already exists (a retry that
 * minted another id, or an enqueue that raced the pass). It is adopted as the
 * successor and, in the same write, takes the earlier of the two queue
 * positions, the supersedes link, the predecessor's run links where it has
 * none and the higher tier, so the update never loses the PR its place.
 */
function adoptExistingSuccessor(
  existing: MergeQueueEntryRecord,
  target: MergeQueueEntryRecord,
): MergeQueueEntryRecord | null {
  const links = ['runId', 'attemptId', 'workOrderId'] as const;
  if (links.some((key) => existing[key] !== null && target[key] !== null && existing[key] !== target[key])) {
    return null; // two different runs claim the pull request: not adopted, never merged blindly
  }
  const earlier = compareMergeQueueEntries(target, existing) < 0 ? target.enqueuedAtIso : existing.enqueuedAtIso;
  const read = readMergeQueueEntryRecord({
    ...existing,
    enqueuedAtIso: earlier,
    supersedes: existing.supersedes ?? target.entryId,
    runId: existing.runId ?? target.runId,
    attemptId: existing.attemptId ?? target.attemptId,
    workOrderId: existing.workOrderId ?? target.workOrderId,
    tier: Math.max(existing.tier, target.tier),
    revision: existing.revision + 1,
  });
  if (!read.ok) {
    return null;
  }
  return sameMergeEntryContent(read.record, existing) ? existing : read.record;
}

/**
 * Compare-and-set one entry. The write applies only when the stored revision
 * is the expected one, the next record is valid, differs by exactly one
 * revision and keeps the entry's identity, and a terminal entry never moves.
 * A successor whose identity is already live is not appended twice (the crash
 * between intent and result recovers by replay).
 */
export function decideMergeTransition(
  entries: readonly MergeQueueEntryRecord[],
  transition: MergeTransition,
): MergeTransitionDecision {
  try {
    const target = entries.find((candidate) => candidate.entryId === transition.entryId);
    if (target === undefined) {
      return { outcome: 'refused', reason: 'unknown-entry' };
    }
    if (target.revision !== transition.expectedRevision) {
      return { outcome: 'refused', reason: 'revision-conflict' };
    }
    if (terminal(target)) {
      return { outcome: 'refused', reason: 'terminal-entry' };
    }
    const record = validNextRecord(target, transition.next);
    if (record === null) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    if (transition.successor === null) {
      return record.state === 'superseded'
        ? { outcome: 'refused', reason: 'invalid-successor' }
        : applied(entries, target, record, null, null);
    }
    const candidate = validSuccessor(entries, target, record, transition.successor);
    if (candidate === null) {
      return { outcome: 'refused', reason: 'invalid-successor' };
    }
    // The successor search compares the exact names, as the duplicate check of
    // the stored list does: the pass of one name never hands its place to an
    // entry of the other, and no second row of the same exact identity is appended.
    const existing = entries.find(
      (other) =>
        isMergeQueueEntryLive(other) &&
        other.repository.owner === candidate.repository.owner &&
        other.repository.repo === candidate.repository.repo &&
        sameMergeQueueIdentity(other, candidate),
    );
    if (existing === undefined) {
      return applied(entries, target, record, candidate, candidate);
    }
    const adopted = adoptExistingSuccessor(existing, target);
    return adopted === null
      ? { outcome: 'refused', reason: 'invalid-successor' }
      : applied(entries, target, record, adopted, null, adopted);
  } catch {
    return { outcome: 'refused', reason: 'invalid-record' };
  }
}

function applied(
  entries: readonly MergeQueueEntryRecord[],
  target: MergeQueueEntryRecord,
  record: MergeQueueEntryRecord,
  successor: MergeQueueEntryRecord | null,
  append: MergeQueueEntryRecord | null,
  replace?: MergeQueueEntryRecord,
): MergeTransitionDecision {
  const replaced = entries.map((other) => {
    if (other.entryId === target.entryId) {
      return record;
    }
    return replace !== undefined && other.entryId === replace.entryId ? replace : other;
  });
  const settled = record.state === 'dropped' || record.state === 'superseded';
  const placed = settled ? settleMergeQueueEntry(replaced, record) : replaced;
  return { outcome: 'applied', entries: append === null ? placed : [...placed, append], record, successor };
}

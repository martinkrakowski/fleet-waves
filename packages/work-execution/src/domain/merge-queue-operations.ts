/**
 * Pure merge-queue operations over validated record lists (plan §3.3, DT4):
 * enqueue, drop and retry decisions. Ids, digests and clocks enter as
 * parameters, never minted here. Every constructed record is validated with
 * `readMergeQueueEntryRecord`; a non-ok read refuses without writing.
 */

import { containsSecretShape } from '@fleet/shared';
import { DEFAULT_BASE_BRANCH, parseBaseBranch } from './base-branch.js';
import type { BaseBranchValue } from './base-branch.js';
import { isZonedIsoDateTime } from './conductor-halt.js';
import { REQUEST_ID_PATTERN } from './lane-run-keys.js';
import {
  MERGE_QUEUE_ENTRY_VERSION,
  MERGE_QUEUE_ENTRY_V2_VERSION,
  MERGE_QUEUE_ORDER_CAP,
  MERGE_QUEUE_TIERS,
  isMergeHex40,
  isMergeQueueEntryLive,
  orderMergeQueue,
  readMergeQueueEntryRecord,
  sameMergeQueueIdentity,
  settleMergeQueueEntry,
} from './merge-queue-records.js';
import type {
  MergeQueueEnqueuedBy,
  MergeQueueEntryRecord,
  MergeQueueRepositoryRef,
  MergeQueueTier,
} from './merge-queue-records.js';

export type MergeEnqueueRefusal =
  | 'invalid-head'
  | 'invalid-repository'
  | 'invalid-entry-id'
  | 'invalid-tier'
  | 'invalid-enqueued-at'
  | 'invalid-deadline'
  | 'invalid-base'
  | 'halted'
  | 'adopted-live'
  | 'queue-full';

export interface MergeEnqueueInput {
  readonly repository: MergeQueueRepositoryRef;
  readonly pullRequest: number;
  readonly headOid: unknown;
  readonly tier: unknown;
  readonly enqueuedBy: MergeQueueEnqueuedBy;
  readonly runId: string | null;
  readonly entryId: unknown;
  readonly successorEntryId: unknown;
  readonly enqueuedAtIso: string;
  readonly repoDigest: string;
  readonly baseBranch?: unknown;
}

export type MergeEnqueueDecision =
  | {
      readonly outcome: 'duplicate';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
    }
  | {
      readonly outcome: 'created';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
    }
  | {
      readonly outcome: 'supersedes';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
      readonly supersededEntryId: string;
    }
  | { readonly outcome: 'refused'; readonly reason: MergeEnqueueRefusal };

export type MergeDropDecision =
  | {
      readonly outcome: 'dropped';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'unknown-entry' | 'invalid-deadline' | 'merge-in-progress';
    };

export type MergeRetryDecision =
  | {
      readonly outcome: 'retried';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
    }
  | {
      readonly outcome: 'duplicate';
      readonly entries: readonly MergeQueueEntryRecord[];
      readonly record: MergeQueueEntryRecord;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'unknown-entry' | 'not-dropped' | 'invalid-deadline' | 'invalid-entry';
    };

function isMergeQueueTier(value: unknown): value is MergeQueueTier {
  return typeof value === 'number' && (MERGE_QUEUE_TIERS as readonly unknown[]).includes(value);
}

function isUlid(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

/** The entry-list guard: a non-array, a non-safe-integer length or an
 * over-cap list is refused before any element is read. */
function isQueueListValid(entries: readonly MergeQueueEntryRecord[]): boolean {
  return Array.isArray(entries) && Number.isSafeInteger(entries.length) && entries.length <= MERGE_QUEUE_ORDER_CAP;
}

interface TerminalPruneCandidate {
  readonly index: number;
  readonly preserved: boolean;
  readonly settledMs: number;
}

/** Oldest settled first, the preserved row last; equal times fall back to the place in the list. */
function compareTerminalCandidates(left: TerminalPruneCandidate, right: TerminalPruneCandidate): number {
  if (left.preserved !== right.preserved) {
    return left.preserved ? 1 : -1;
  }
  return left.settledMs === right.settledMs ? left.index - right.index : left.settledMs - right.settledMs;
}

/**
 * The evictable rows with the time each one settled. A merged row records it. A dropped or
 * superseded row does not, but it moved to the end of the list when it settled
 * (`settleMergeQueueEntry`), so it settled no earlier than the newest `enqueuedAtIso` up to and
 * including its own place: that lower bound stands in. Its own `enqueuedAtIso` would not do,
 * because a row that waited for long and settled a moment ago would read as the oldest.
 */
function terminalPruneCandidates(
  entries: readonly MergeQueueEntryRecord[],
  preserveEntryId?: string,
): TerminalPruneCandidate[] {
  const candidates: TerminalPruneCandidate[] = [];
  let newestEnqueuedMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < entries.length; index += 1) {
    if (!Object.hasOwn(entries, index)) {
      continue;
    }
    const read = readMergeQueueEntryRecord(entries[index]);
    if (!read.ok) {
      continue;
    }
    const record = read.record;
    newestEnqueuedMs = Math.max(newestEnqueuedMs, Date.parse(record.enqueuedAtIso));
    if (isMergeQueueEntryLive(record)) {
      continue;
    }
    candidates.push({
      index,
      preserved: preserveEntryId !== undefined && record.entryId === preserveEntryId,
      settledMs: record.mergedAtIso === null ? newestEnqueuedMs : Date.parse(record.mergedAtIso),
    });
  }
  return candidates;
}

/**
 * Deterministic oldest-first eviction of terminal rows when an entry list is
 * over `maxLength`. Live rows, malformed elements and holes are never evicted;
 * every surviving element keeps its original shape and relative order.
 */
export function pruneTerminalMergeQueueEntries(
  entries: readonly MergeQueueEntryRecord[],
  maxLength: number = MERGE_QUEUE_ORDER_CAP,
  preserveEntryId?: string,
): readonly MergeQueueEntryRecord[] {
  try {
    if (
      !Array.isArray(entries) ||
      !Number.isSafeInteger(entries.length) ||
      !Number.isSafeInteger(maxLength) ||
      maxLength < 0 ||
      entries.length <= maxLength
    ) {
      return entries;
    }
    const candidates = terminalPruneCandidates(entries, preserveEntryId);
    const evictCount = Math.min(entries.length - maxLength, candidates.length);
    if (evictCount === 0) {
      return entries;
    }
    candidates.sort(compareTerminalCandidates);
    const evicted = new Set<number>();
    for (let i = 0; i < evictCount; i += 1) {
      evicted.add(candidates[i]!.index);
    }
    const result = entries.slice();
    for (const index of [...evicted].sort((left, right) => right - left)) {
      result.splice(index, 1);
    }
    return result;
  } catch {
    return entries;
  }
}

/** Read the enqueue input's selected base without invoking any getter.
 * Absent reads as `main` (v1); a present accessor, secret-shaped value or
 * unparsable value returns undefined so the caller refuses `invalid-base`. */
function readInputBase(input: MergeEnqueueInput): BaseBranchValue | undefined {
  const descriptor = Reflect.getOwnPropertyDescriptor(input, 'baseBranch');
  if (descriptor === undefined) {
    return DEFAULT_BASE_BRANCH;
  }
  if ('get' in descriptor || 'set' in descriptor) {
    return undefined;
  }
  if (typeof descriptor.value === 'string' && containsSecretShape(descriptor.value)) {
    return undefined;
  }
  return parseBaseBranch(descriptor.value);
}

/** The fresh record shape a created or superseding enqueue writes. A v1
 * write (no supplied base) carries no `baseBranch` key; a supplied base
 * writes a v2 record with that base. */
function buildCreatedRecord(
  input: MergeEnqueueInput,
  supersedes: string | null,
  base: BaseBranchValue | undefined,
): MergeQueueEntryRecord {
  const common: MergeQueueEntryRecord = {
    version: base === undefined ? MERGE_QUEUE_ENTRY_VERSION : MERGE_QUEUE_ENTRY_V2_VERSION,
    entryId: input.entryId as string,
    repository: input.repository,
    repoDigest: input.repoDigest,
    pullRequest: input.pullRequest,
    headOid: input.headOid as string,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: input.enqueuedAtIso,
    enqueuedBy: input.enqueuedBy,
    supersedes,
    runId: input.runId,
    attemptId: null,
    workOrderId: null,
    tier: input.tier as MergeQueueTier,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
  };
  return base === undefined ? common : { ...common, baseBranch: base };
}

/** The successor of a superseded entry: inherits the predecessor's position,
 * version and base. */
function buildSuccessorRecord(predecessor: MergeQueueEntryRecord, input: MergeEnqueueInput): MergeQueueEntryRecord {
  const common: MergeQueueEntryRecord = {
    version: predecessor.version,
    entryId: input.successorEntryId as string,
    repository: predecessor.repository,
    repoDigest: predecessor.repoDigest,
    pullRequest: predecessor.pullRequest,
    headOid: input.headOid as string,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: predecessor.enqueuedAtIso,
    enqueuedBy: input.enqueuedBy,
    supersedes: predecessor.entryId,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: input.tier as MergeQueueTier,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
  };
  return predecessor.version === MERGE_QUEUE_ENTRY_V2_VERSION
    ? { ...common, baseBranch: predecessor.baseBranch }
    : common;
}

function findDuplicateLiveEntry(
  ordered: readonly MergeQueueEntryRecord[],
  input: MergeEnqueueInput,
): MergeQueueEntryRecord | undefined {
  const targetIdentity = {
    repository: input.repository,
    pullRequest: input.pullRequest,
    headOid: input.headOid as string,
  };
  return ordered.find((entry) => sameMergeQueueIdentity(entry, targetIdentity));
}

export function isSupersedablePredecessor(
  predecessor: MergeQueueEntryRecord,
  input: Pick<MergeEnqueueInput, 'repository' | 'pullRequest' | 'headOid'>,
): boolean {
  try {
    if (predecessor.headOid === input.headOid) {
      return false;
    }
    if (predecessor.pullRequest !== input.pullRequest) {
      return false;
    }
    return (
      predecessor.repository.owner === input.repository.owner &&
      predecessor.repository.repo === input.repository.repo
    );
  } catch {
    return false;
  }
}

function trySupersedeEnqueue(
  entries: readonly MergeQueueEntryRecord[],
  ordered: readonly MergeQueueEntryRecord[],
  input: MergeEnqueueInput,
): MergeEnqueueDecision | null {
  const predecessor = ordered.find((candidate) => isSupersedablePredecessor(candidate, input));
  if (predecessor === undefined) {
    return null;
  }
  const successorRead = readMergeQueueEntryRecord(buildSuccessorRecord(predecessor, input));
  if (!successorRead.ok) {
    return { outcome: 'refused', reason: 'invalid-entry-id' };
  }
  const supersededRead = readMergeQueueEntryRecord({
    ...predecessor,
    state: 'superseded',
    reason: null,
    revision: predecessor.revision + 1,
  });
  if (!supersededRead.ok) {
    return { outcome: 'refused', reason: 'invalid-entry-id' };
  }
  const next = [...settleMergeQueueEntry(entries, supersededRead.record), successorRead.record];
  const bounded = pruneTerminalMergeQueueEntries(next, MERGE_QUEUE_ORDER_CAP, predecessor.entryId);
  if (bounded.length > MERGE_QUEUE_ORDER_CAP) {
    return { outcome: 'refused', reason: 'queue-full' };
  }
  return {
    outcome: 'supersedes',
    entries: bounded,
    record: successorRead.record,
    supersededEntryId: predecessor.entryId,
  };
}

export function decideMergeEnqueue(
  entries: readonly MergeQueueEntryRecord[],
  input: MergeEnqueueInput,
): MergeEnqueueDecision {
  try {
    if (!isQueueListValid(entries)) {
      return { outcome: 'refused', reason: 'invalid-entry-id' };
    }
    if (!isMergeHex40(input.headOid)) {
      return { outcome: 'refused', reason: 'invalid-head' };
    }
    if (!isUlid(input.entryId) || !isUlid(input.successorEntryId)) {
      return { outcome: 'refused', reason: 'invalid-entry-id' };
    }
    if (!isMergeQueueTier(input.tier)) {
      return { outcome: 'refused', reason: 'invalid-tier' };
    }
    if (!isZonedIsoDateTime(input.enqueuedAtIso)) {
      return { outcome: 'refused', reason: 'invalid-enqueued-at' };
    }
    const selectedBase = readInputBase(input);
    if (selectedBase === undefined) {
      return { outcome: 'refused', reason: 'invalid-base' };
    }

    // Duplicate and supersede matching is partitioned by the selected base;
    // `orderMergeQueue` already filters live entries.
    const ordered = orderMergeQueue(entries, undefined, selectedBase);

    const duplicate = findDuplicateLiveEntry(ordered, input);
    if (duplicate !== undefined) {
      return { outcome: 'duplicate', entries, record: duplicate };
    }

    const supersedeResult = trySupersedeEnqueue(entries, ordered, input);
    if (supersedeResult !== null) {
      return supersedeResult;
    }

    const createdRead = readMergeQueueEntryRecord(
      buildCreatedRecord(input, null, selectedBase === DEFAULT_BASE_BRANCH && !Object.hasOwn(input, 'baseBranch') ? undefined : selectedBase),
    );
    if (!createdRead.ok) {
      return { outcome: 'refused', reason: 'invalid-entry-id' };
    }
    const base = pruneTerminalMergeQueueEntries(entries, MERGE_QUEUE_ORDER_CAP - 1);
    if (base.length >= MERGE_QUEUE_ORDER_CAP) {
      return { outcome: 'refused', reason: 'queue-full' };
    }
    return { outcome: 'created', entries: [...base, createdRead.record], record: createdRead.record };
  } catch {
    return { outcome: 'refused', reason: 'invalid-entry-id' };
  }
}

export function decideMergeDrop(
  entries: readonly MergeQueueEntryRecord[],
  entryId: unknown,
): MergeDropDecision {
  try {
    if (!isQueueListValid(entries)) {
      return { outcome: 'refused', reason: 'unknown-entry' };
    }
    // A bounded scan over every live entry so chain-based entries are found
    // regardless of their base.
    for (const element of entries) {
      const read = readMergeQueueEntryRecord(element);
      if (!read.ok || !isMergeQueueEntryLive(read.record) || read.record.entryId !== entryId) {
        continue;
      }
      const entry = read.record;
      if (entry.state === 'merging') {
        // A drop could fall between the decision and the merge: the merge
        // owns the write, so a marked entry is never dropped.
        return { outcome: 'refused', reason: 'merge-in-progress' };
      }
      const droppedRead = readMergeQueueEntryRecord({
        ...entry,
        state: 'dropped',
        reason: 'operator-dropped',
        revision: entry.revision + 1,
      });
      if (!droppedRead.ok) {
        return { outcome: 'refused', reason: 'unknown-entry' };
      }
      return {
        outcome: 'dropped',
        entries: settleMergeQueueEntry(entries, droppedRead.record),
        record: droppedRead.record,
      };
    }
    return { outcome: 'refused', reason: 'unknown-entry' };
  } catch {
    return { outcome: 'refused', reason: 'unknown-entry' };
  }
}

/**
 * Retry works in two ways. A dropped entry is queued again as a fresh record
 * with the command's new entry id and `enqueuedBy: 'operator'`. An entry held
 * for `forge-refused` is lifted in place: it keeps its id, its `enqueuedBy`,
 * its run and its audit, and moves one revision on.
 */
export function decideMergeRetry(
  entries: readonly MergeQueueEntryRecord[],
  entryId: unknown,
  retry: { readonly entryId: unknown; readonly enqueuedAtIso: string },
): MergeRetryDecision {
  try {
    if (!isQueueListValid(entries)) {
      return { outcome: 'refused', reason: 'unknown-entry' };
    }
    let target: MergeQueueEntryRecord | undefined = undefined;
    let targetIndex = -1;
    for (const [index, element] of entries.entries()) {
      const read = readMergeQueueEntryRecord(element);
      if (!read.ok) {
        // A malformed record whose entry id matches the request is not
        // silently skipped or rebuilt: retry refuses it.
        if (element.entryId === entryId) {
          return { outcome: 'refused', reason: 'invalid-entry' };
        }
        continue;
      }
      if (read.record.entryId === entryId) {
        target = read.record;
        targetIndex = index;
        break;
      }
    }
    if (target === undefined) {
      return { outcome: 'refused', reason: 'unknown-entry' };
    }
    if (target.state === 'parked' && target.reason === 'forge-refused') {
      const liftedRead = readMergeQueueEntryRecord({
        ...target,
        state: 'queued',
        reason: null,
        notBeforeIso: null,
        attempt: 0,
        revision: target.revision + 1,
      });
      if (!liftedRead.ok) {
        return { outcome: 'refused', reason: 'invalid-entry' };
      }
      const liftedEntries = entries.map((entry, index) => (index === targetIndex ? liftedRead.record : entry));
      return { outcome: 'retried', entries: liftedEntries, record: liftedRead.record };
    }
    if (target.state !== 'dropped') {
      return { outcome: 'refused', reason: 'not-dropped' };
    }
    // Duplicate detection is partitioned by the target's effective base: a
    // live main entry must not block retrying a dropped chain entry, and a
    // live chain entry must not block retrying a dropped main entry. Only
    // validated records participate in the duplicate scan.
    const targetBase =
      target.version === MERGE_QUEUE_ENTRY_V2_VERSION ? target.baseBranch : DEFAULT_BASE_BRANCH;
    for (const element of entries) {
      const read = readMergeQueueEntryRecord(element);
      if (!read.ok || !isMergeQueueEntryLive(read.record)) {
        continue;
      }
      const entry = read.record;
      const entryBase =
        entry.version === MERGE_QUEUE_ENTRY_V2_VERSION ? entry.baseBranch : DEFAULT_BASE_BRANCH;
      if (entryBase !== targetBase || !sameMergeQueueIdentity(entry, target)) {
        continue;
      }
      return { outcome: 'duplicate', entries, record: entry };
    }
    // A v1 target retries as v1 with no base; a v2 target keeps its base.
    const retryBase: { baseBranch?: BaseBranchValue } =
      target.version === MERGE_QUEUE_ENTRY_V2_VERSION ? { baseBranch: target.baseBranch } : {};
    const record: MergeQueueEntryRecord = {
      ...retryBase,
      version: target.version,
      entryId: retry.entryId as string,
      repository: target.repository,
      repoDigest: target.repoDigest,
      pullRequest: target.pullRequest,
      headOid: target.headOid,
      state: 'queued',
      reason: null,
      attempt: target.attempt + 1,
      notBeforeIso: null,
      enqueuedAtIso: retry.enqueuedAtIso,
      enqueuedBy: 'operator',
      supersedes: null,
      runId: null,
      attemptId: null,
      workOrderId: null,
      tier: target.tier,
      verifiedHeadOid: null,
      verifiedBy: null,
      policyRevision: null,
      premergeReceiptHeadOid: null,
      veto: null,
      mergeCommitOid: null,
      mergedAtIso: null,
      revision: 1,
    };
    const read = readMergeQueueEntryRecord(record);
    if (!read.ok) {
      return { outcome: 'refused', reason: 'invalid-entry' };
    }
    const base = pruneTerminalMergeQueueEntries(entries, MERGE_QUEUE_ORDER_CAP - 1, target.entryId);
    if (base.length >= MERGE_QUEUE_ORDER_CAP) {
      return { outcome: 'refused', reason: 'invalid-entry' };
    }
    return { outcome: 'retried', entries: [...base, read.record], record: read.record };
  } catch {
    return { outcome: 'refused', reason: 'invalid-entry' };
  }
}

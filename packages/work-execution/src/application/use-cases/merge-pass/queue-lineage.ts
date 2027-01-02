/**
 * The `supersedes` chain of a merge queue entry, nearest predecessor first,
 * and the pure origin answer built on it.
 */

import { sameRepositoryRef } from '@fleet/shared';
import { readMergeQueueEntryRecord, type MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';

const ULID_DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The `supersedes` chain of a merge queue entry, nearest predecessor first.
 * Pure: builds the id map once and yields each record exactly as it appears in
 * the given list, with `null` for an id whose origin is not known. A predecessor
 * that is not in the list, and a loop, give `null` and end the walk; a
 * `supersedes` that is no text ends it without a `null`, like a true end, so a
 * caller that must tell the two apart reads each record.
 */
export function* predecessorsOf(
  entry: MergeQueueEntryRecord,
  records: readonly MergeQueueEntryRecord[],
): Generator<MergeQueueEntryRecord | null, void, undefined> {
  const byId = new Map<string, MergeQueueEntryRecord>();
  for (const record of records) {
    if (record !== null && typeof record === 'object' && typeof record.entryId === 'string') {
      byId.set(record.entryId, record);
    }
  }

  const visited = new Set<string>([entry.entryId]);
  let cursor: unknown = entry.supersedes;
  while (typeof cursor === 'string') {
    if (visited.has(cursor)) {
      yield null;
      return;
    }
    const record = byId.get(cursor);
    if (record === undefined) {
      yield null;
      return;
    }
    visited.add(cursor);
    yield record;
    cursor = record.supersedes;
  }
}

/** The time in the first ten base-32 characters of a ULID, or null when it cannot be read. */
function madeMs(entryId: string): number | null {
  if (typeof entryId !== 'string' || entryId.length < 10) return null;
  let total = 0;
  for (let index = 0; index < 10; index += 1) {
    const digit = ULID_DIGITS.indexOf(entryId[index]);
    if (digit < 0) return null;
    total = total * 32 + digit;
  }
  return total;
}

function timeMs(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Whether `operator` was made after `adopt` without contradicting either entry or now. */
function liftedBy(operator: MergeQueueEntryRecord, adopt: MergeQueueEntryRecord, nowIso: string): boolean {
  const now = timeMs(nowIso);
  const operatorMade = madeMs(operator.entryId);
  const adoptMade = madeMs(adopt.entryId);
  const operatorEnqueued = timeMs(operator.enqueuedAtIso);
  const adoptEnqueued = timeMs(adopt.enqueuedAtIso);
  const operatorMerged = operator.mergedAtIso === null ? 0 : timeMs(operator.mergedAtIso);
  const adoptMerged = adopt.mergedAtIso === null ? 0 : timeMs(adopt.mergedAtIso);
  if (now === null || operatorMade === null || adoptMade === null || operatorEnqueued === null || adoptEnqueued === null) return false;
  if (operatorMade > now || operatorMade < operatorEnqueued || operatorEnqueued < adoptEnqueued || operatorMade <= adoptMade) return false;
  if (operator.mergedAtIso !== null && (operatorMerged === null || operatorMade > operatorMerged)) return false;
  if (adopt.mergedAtIso !== null && (adoptMerged === null || operatorMade <= adoptMerged)) return false;
  return true;
}

/** The first rule: one pass, reading the entry's whole queue list once per record. */
function hasLiftingOperator(
  entry: MergeQueueEntryRecord,
  records: readonly MergeQueueEntryRecord[],
  nowIso: string,
  byId: Map<string, MergeQueueEntryRecord>,
): boolean {
  const adopted: MergeQueueEntryRecord[] = [];
  const operators: MergeQueueEntryRecord[] = [];
  for (const raw of records) {
    const parsed = readMergeQueueEntryRecord(raw);
    if (!parsed.ok) return false;
    const record = parsed.record;
    byId.set(record.entryId, record);
    if (record.pullRequest !== entry.pullRequest || !sameRepositoryRef(record.repository, entry.repository)) continue;
    if (record.enqueuedBy === 'adopt') adopted.push(record);
    else if (record.enqueuedBy === 'operator') operators.push(record);
  }
  return adopted.every((adopt) => operators.some((operator) => liftedBy(operator, adopt, nowIso)));
}

/**
 * Whether a queue entry has an ordinary origin and no adoption blocking it.
 * Two pure rules, and both must allow it. First, one pass over the entry and
 * every record of `records` (which must be the whole queue list, under every
 * name of the repository): a record the reader refuses gives false, and every
 * `adopt` entry of the same pull request and repository in any state needs an
 * `operator` entry made after it without contradicting the times of either
 * entry or now. An explicit `operator` command is the only way out of an
 * adoption; `conductor` and `cli` entries alone never lift one, because a run
 * or an import replaces an adopted entry without anyone asking for it.
 * Second, over the entry itself and then the `supersedes` chain: a `null`, a
 * record of another `repoDigest` or `pullRequest`, or `adopt` gives false;
 * `operator` ends the walk with true; `conductor`, `cli` and `update` go on
 * until the chain ends without an adopted entry. `records` must be the whole
 * queue list: an empty or stale list that does not contain the entry itself
 * gives false, rather than assuming there is no adoption.
 */
export function hasOrdinaryOrigin(
  entry: MergeQueueEntryRecord,
  records: readonly MergeQueueEntryRecord[],
  nowIso: string,
): boolean {
  const current = readMergeQueueEntryRecord(entry);
  if (!current.ok) return false;
  const first = current.record;
  const byId = new Map<string, MergeQueueEntryRecord>();
  if (!hasLiftingOperator(first, records, nowIso, byId)) return false;
  if (!byId.has(first.entryId)) return false;
  for (const value of [first, ...predecessorsOf(first, [...byId.values()])]) {
    if (value === null) return false;
    const record = byId.get(value.entryId) ?? value;
    if (record.repoDigest !== first.repoDigest || record.pullRequest !== first.pullRequest) return false;
    if (record.enqueuedBy === 'operator') return true;
    if (record.enqueuedBy === 'adopt') return false;
  }
  return true;
}

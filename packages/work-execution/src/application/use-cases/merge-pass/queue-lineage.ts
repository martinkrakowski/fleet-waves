/**
 * The `supersedes` chain of a merge queue entry, nearest predecessor first.
 * Pure: builds the id map once and yields each record exactly as it appears in
 * the given list, with `null` for an id whose origin is not known.
 */

import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';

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

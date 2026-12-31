/**
 * Pure settlement decider for live merge-queue rows whose pull request is
 * proven `merged` or `closed` on the forge. Never throws, reads no clock and
 * performs no I/O: every input is validated at the boundary before a record
 * can move.
 */

import type { IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import {
  MERGE_QUEUE_ORDER_CAP,
  compareMergeQueueEntries,
  isMergeHex40,
  isMergeQueueEntryLive,
  readMergeQueueEntryRecord,
} from './merge-queue-records.js';
import type { MergeQueueEntryRecord } from './merge-queue-records.js';
import { buildDroppedEntry, buildExternallyMergedEntry } from './merge-pass-transitions.js';

export const DEFAULT_SETTLE_READS_PER_PASS = 5;
export const MAX_SETTLE_READS_PER_PASS = 20;

export type MergeQueuePrObservation =
  | {
      readonly kind: 'merged';
      /** The head that was merged: a row for another head is never recorded as merged. */
      readonly headOid: string;
      readonly mergeCommitOid: string | null;
      readonly mergedAtIso: string | null;
    }
  | { readonly kind: 'closed' }
  | { readonly kind: 'open' }
  | { readonly kind: 'unread' };

export type MergeQueueSettlementDecision =
  | {
      readonly action: 'settle';
      readonly nextRecord: MergeQueueEntryRecord;
      readonly targetState: 'merged' | 'dropped';
    }
  | { readonly action: 'keep'; readonly reason: 'open' | 'unread' | 'missing-merge-audit' | 'not-live' | 'invalid-entry' };

/**
 * A clock value spread over 32 bits. The passes come at a fixed distance, and counted straight through,
 * their turns can meet the same few starting places for ever (every 30 minutes, 5 of 60 rows: two places).
 */
export function spreadTurn(clockValue: number): number {
  if (!Number.isSafeInteger(clockValue) || clockValue < 0) {
    return 0;
  }
  let mixed = (clockValue ^ Math.floor(clockValue / 2 ** 32)) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x45d9f3b) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x45d9f3b) >>> 0;
  return (mixed ^ (mixed >>> 16)) >>> 0;
}

/**
 * Select up to `maxReads` oldest live entries, clamped to
 * `MAX_SETTLE_READS_PER_PASS`. The clock-derived `turn` rotates the starting
 * place so open rows do not starve the rows behind them; no cursor is stored.
 */
export function selectLiveEntriesForSettlement(
  entries: readonly MergeQueueEntryRecord[],
  maxReads: number = DEFAULT_SETTLE_READS_PER_PASS,
  turn = 0,
): readonly MergeQueueEntryRecord[] {
  try {
    if (
      !Array.isArray(entries) ||
      entries.length > MERGE_QUEUE_ORDER_CAP ||
      typeof maxReads !== 'number' ||
      !Number.isFinite(maxReads)
    ) {
      return [];
    }
    const limit = Math.min(Math.max(0, Math.floor(maxReads)), MAX_SETTLE_READS_PER_PASS);
    if (limit <= 0) {
      return [];
    }
    const live: MergeQueueEntryRecord[] = [];
    for (const element of entries) {
      const read = readMergeQueueEntryRecord(element);
      if (read.ok && isMergeQueueEntryLive(read.record)) {
        live.push(read.record);
      }
    }
    if (live.length === 0) {
      return [];
    }
    live.sort(compareMergeQueueEntries);
    const safeTurn = Number.isSafeInteger(turn) && turn >= 0 ? turn : 0;
    const count = Math.min(limit, live.length);
    const start = ((safeTurn % live.length) * (limit % live.length)) % live.length;
    const selected: MergeQueueEntryRecord[] = [];
    for (let index = 0; index < count; index += 1) {
      selected.push(live[(start + index) % live.length]);
    }
    return selected;
  } catch {
    return [];
  }
}

function dropped(record: MergeQueueEntryRecord): MergeQueueSettlementDecision {
  const built = buildDroppedEntry(record, 'closed');
  return built.ok
    ? { action: 'settle', nextRecord: built.record, targetState: 'dropped' }
    : { action: 'keep', reason: 'invalid-entry' };
}

/** Decide whether one validated live row moves to `merged` or `dropped`, or stays untouched. */
export function decideLiveQueueSettlement(
  entry: MergeQueueEntryRecord,
  observation: MergeQueuePrObservation,
  isProxy: IsProxy,
): MergeQueueSettlementDecision {
  try {
    const read = readMergeQueueEntryRecord(entry);
    if (!read.ok || isProxy(entry)) {
      return { action: 'keep', reason: 'invalid-entry' };
    }
    const record = read.record;
    if (!isMergeQueueEntryLive(record)) {
      return { action: 'keep', reason: 'not-live' };
    }
    if (observation === null || typeof observation !== 'object') {
      return { action: 'keep', reason: 'unread' };
    }
    switch (observation.kind) {
      case 'open':
        return { action: 'keep', reason: 'open' };
      case 'unread':
        return { action: 'keep', reason: 'unread' };
      case 'closed':
        return dropped(record);
      case 'merged': {
        if (!isMergeHex40(observation.mergeCommitOid) || !isZonedIsoDateTime(observation.mergedAtIso)) {
          return { action: 'keep', reason: 'missing-merge-audit' };
        }
        if (!isMergeHex40(observation.headOid)) {
          return { action: 'keep', reason: 'unread' };
        }
        if (observation.headOid !== record.headOid) {
          // The pull request is finished, but this row's head is not what was merged.
          return dropped(record);
        }
        const built = buildExternallyMergedEntry(
          record,
          { mergeCommitOid: observation.mergeCommitOid, mergedAtIso: observation.mergedAtIso },
          isProxy,
        );
        return built.ok
          ? { action: 'settle', nextRecord: built.record, targetState: 'merged' }
          : { action: 'keep', reason: 'invalid-entry' };
      }
      default:
        return { action: 'keep', reason: 'unread' };
    }
  } catch {
    return { action: 'keep', reason: 'invalid-entry' };
  }
}

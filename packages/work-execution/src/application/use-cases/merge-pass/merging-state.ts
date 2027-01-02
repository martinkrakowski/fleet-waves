/**
 * Mark and release the `merging` state on a queue entry.
 * Pure orchestration over the queue port: no clock, no minting, no I/O beyond
 * the port. A store throw or refusal becomes a typed refusal, never a throw.
 */

import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { buildMergeKey, head12Of, LANE_RUN_MAX_RETRY } from '../../../domain/lane-run-keys.js';
import {
  buildMergeReturnedEntry,
  buildMergingEntry,
} from '../../../domain/merge-pass-transitions.js';

export type MergingMarkResult =
  | { readonly outcome: 'marked'; readonly entry: MergeQueueEntryRecord }
  | { readonly outcome: 'refused' };

type QueueWriter = Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>;

interface MarkDeps {
  readonly queueWriter: QueueWriter;
}

async function applyMark(
  deps: MarkDeps,
  entry: MergeQueueEntryRecord,
  deadlineIso: string,
  build: typeof buildMergingEntry | typeof buildMergeReturnedEntry,
): Promise<MergingMarkResult> {
  try {
    const built = build(entry);
    if (!built.ok) {
      return { outcome: 'refused' };
    }
    const decision = await deps.queueWriter.applyMergeTransition({
      entryId: entry.entryId,
      expectedRevision: entry.revision,
      next: built.record,
      successor: null,
      deadlineIso,
    });
    if (decision.outcome !== 'applied') {
      return { outcome: 'refused' };
    }
    return { outcome: 'marked', entry: decision.record };
  } catch {
    return { outcome: 'refused' };
  }
}

/** Mark a live, audited entry as `merging`. Never throws. */
export async function markEntryMerging(
  deps: MarkDeps,
  entry: MergeQueueEntryRecord,
  deadlineIso: string,
): Promise<MergingMarkResult> {
  return await applyMark(deps, entry, deadlineIso, buildMergingEntry);
}

/** Return a `merging` entry to `ready`. Never throws. */
export async function releaseEntryMerging(
  deps: MarkDeps,
  entry: MergeQueueEntryRecord,
  deadlineIso: string,
): Promise<MergingMarkResult> {
  return await applyMark(deps, entry, deadlineIso, buildMergeReturnedEntry);
}

type IntentJournal = Pick<LaneRunJournalPort, 'listForKey'>;

function parseRecordedAtMs(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Newest `recordedAtIso` of an intent of `action` for this entry's head, across
 * the base key and its retry keys `/r1`..`/r9`. `null` when there is none.
 * `unreadable` when a read throws or a time cannot be parsed.
 */
export async function readLastMergeIntentAt(
  journal: IntentJournal,
  entry: Pick<MergeQueueEntryRecord, 'repoDigest' | 'pullRequest' | 'headOid'>,
  action: 'merge-pr' | 'update-branch' = 'merge-pr',
): Promise<string | null | 'unreadable'> {
  try {
    const head12 = head12Of(entry.headOid);
    if (head12 === null) {
      return 'unreadable';
    }
    const built = buildMergeKey({
      repoDigest: entry.repoDigest,
      pullRequest: entry.pullRequest,
      head12,
      action,
      attemptOrdinal: null,
      retry: null,
    });
    if (!built.ok) {
      return 'unreadable';
    }
    let newestMs: number | null = null;
    let newestIso: string | null = null;
    for (let retry = 0; retry <= LANE_RUN_MAX_RETRY; retry += 1) {
      const key = retry === 0 ? built.key : `${built.key}/r${retry}`;
      const records = await journal.listForKey(key);
      for (const record of records) {
        if (record.kind !== 'intent') {
          continue;
        }
        const ms = parseRecordedAtMs(record.recordedAtIso);
        if (ms === null) {
          return 'unreadable';
        }
        if (newestMs === null || ms > newestMs) {
          newestMs = ms;
          newestIso = record.recordedAtIso;
        }
      }
    }
    return newestIso;
  } catch {
    return 'unreadable';
  }
}

/**
 * LaneRunStatusIndexPort is the typed contract between work-execution and the
 * regenerable status-projection store: `status-events.jsonl` plus the compact
 * snapshot index. It appends versioned `StatusEventRecord` batches (at most
 * STATUS_REDUCE_MAX_EVENTS_PER_CHUNK per batch) and folds them into the atomic
 * snapshot index under the store's lock, reads the index or one run's entry
 * read-only, and atomically replaces the index on rebuild. The index is never a
 * source of truth: an absent store is `absent`, an unreadable or invalid store
 * is `unreadable` with a typed reason (never an empty index), and a write that
 * did not complete is `refused`, never `appended` or `replaced`.
 *
 * `parseLaneRunStatusRunId` and `parseStatusEventBatch` decode untrusted input
 * once at the boundary through `snapshotPlainData`, never throw and never echo
 * an input value. `isProxy` is the trusted detector (`types.isProxy` in
 * infrastructure and tests), injected so this layer carries no `node:*` import.
 */
import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { LANE_RUN_ID_PATTERN } from '../../../domain/lane-run-records.js';
import { STATUS_REDUCE_MAX_EVENTS_PER_CHUNK, readStatusEvent } from '../../../domain/status-projection.js';
import type {
  StatusEventRecord,
  StatusSnapshotEntry,
  StatusSnapshotIndex,
  StatusValidationReason,
} from '../../../domain/status-projection.js';

export type LaneRunStatusAppendRefusalReason =
  | StatusValidationReason
  | 'read-only'
  | 'store-unreadable'
  | 'write-failed'
  | 'lock-busy'
  | 'index-missing';

export type LaneRunStatusAppendResult =
  | {
      readonly outcome: 'appended';
      readonly applied: number;
      readonly ignored: number;
      readonly indexRevision: number;
      readonly updatedAtMs: number;
    }
  | { readonly outcome: 'refused'; readonly reason: LaneRunStatusAppendRefusalReason };

export type LaneRunStatusReadUnreadableReason = StatusValidationReason | 'io-error';

export type LaneRunStatusIndexReadResult =
  | { readonly outcome: 'read'; readonly index: StatusSnapshotIndex }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unreadable'; readonly reason: LaneRunStatusReadUnreadableReason };

export type LaneRunStatusRunReadResult =
  | {
      readonly outcome: 'found';
      readonly entry: StatusSnapshotEntry;
      readonly indexRevision: number;
      readonly updatedAtMs: number;
    }
  | { readonly outcome: 'not-found'; readonly indexRevision: number; readonly updatedAtMs: number }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-detector' | 'invalid-run-id' }
  | { readonly outcome: 'unreadable'; readonly reason: LaneRunStatusReadUnreadableReason };

export type LaneRunStatusReplaceRefusalReason =
  | StatusValidationReason
  | 'read-only'
  | 'store-unreadable'
  | 'write-failed'
  | 'lock-busy'
  | 'revision-conflict';

export type LaneRunStatusReplaceResult =
  | {
      readonly outcome: 'replaced';
      readonly indexRevision: number;
      readonly updatedAtMs: number;
      readonly runCount: number;
    }
  | { readonly outcome: 'refused'; readonly reason: LaneRunStatusReplaceRefusalReason };

export interface LaneRunStatusIndexPort {
  /**
   * Appends one validated batch (at most STATUS_REDUCE_MAX_EVENTS_PER_CHUNK
   * events) to the event log and folds it into the snapshot index under the
   * store's lock; the batch is accepted or refused as a whole. Only events that
   * change the index are logged; an ignored one uses no revision. Events the log
   * holds above the index's revisions (a write cut short) are folded in first,
   * so their revisions are never used again. A missing index beside a log that
   * holds events is `index-missing`: only a replace may create it. A run id is
   * used once, so an event for a run that is gone (no entry, and a tombstone or
   * a log line names it) is a late one: it is left out and counted as ignored.
   * An update for a run that nothing names refuses the batch as `malformed`.
   */
  appendEvents(events: readonly StatusEventRecord[]): Promise<LaneRunStatusAppendResult>;
  /** The compact snapshot index, read-only; an unreadable store is never an empty index. */
  readIndex(): Promise<LaneRunStatusIndexReadResult>;
  /** One run's snapshot entry, read-only; `runId` is the output of `parseLaneRunStatusRunId`. */
  readRun(runId: string): Promise<LaneRunStatusRunReadResult>;
  /**
   * Atomically replaces the snapshot index on rebuild; a failed write leaves the
   * old index in place. `expectedIndexRevision` is the revision the rebuild read
   * before it started, or `null` when it found no readable index. It is
   * `revision-conflict` when the store has moved on since, or when `index` does
   * not carry a higher revision. No kept run's revision is lowered, and a dropped
   * run gets a tombstone while there is room. Tombstones `index` leaves out are
   * shed, and events logged before the replace are not folded again.
   */
  replaceIndex(
    index: StatusSnapshotIndex,
    expectedIndexRevision: number | null,
  ): Promise<LaneRunStatusReplaceResult>;
}

export type ParseLaneRunStatusRunIdResult =
  | { readonly ok: true; readonly runId: string }
  | { readonly ok: false; readonly reason: 'invalid-detector' | 'invalid-run-id' };

export type ParseStatusEventBatchResult =
  | { readonly ok: true; readonly events: readonly StatusEventRecord[] }
  | { readonly ok: false; readonly reason: StatusValidationReason };

const RUN_ID_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1,
  maxKeys: 0,
  maxArrayLength: 0,
  maxNodes: 1,
  maxStringLength: 256,
});

// One batch of at most STATUS_REDUCE_MAX_EVENTS_PER_CHUNK records of at most 12 nodes each.
const EVENT_BATCH_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  maxNodes: 16_384,
  maxStringLength: 256,
});

/**
 * Parses an untrusted `runId`. The detector is checked before `raw` is touched;
 * the result never echoes `raw`. Cost is O(1): one string of at most 256
 * characters, one node, one fixed-length pattern test.
 */
export function parseLaneRunStatusRunId(raw: unknown, isProxy: IsProxy): ParseLaneRunStatusRunIdResult {
  if (typeof isProxy !== 'function') {
    return Object.freeze({ ok: false as const, reason: 'invalid-detector' as const });
  }
  const snap = snapshotPlainData(raw, isProxy, RUN_ID_LIMITS);
  if (!snap.ok) {
    if (snap.reason === 'detector-threw' || snap.reason === 'invalid-limits') {
      return Object.freeze({ ok: false as const, reason: 'invalid-detector' as const });
    }
    return Object.freeze({ ok: false as const, reason: 'invalid-run-id' as const });
  }
  if (typeof snap.value !== 'string' || !LANE_RUN_ID_PATTERN.test(snap.value)) {
    return Object.freeze({ ok: false as const, reason: 'invalid-run-id' as const });
  }
  return Object.freeze({ ok: true as const, runId: snap.value });
}

/**
 * The element reader's `too-large` refusal can only be a field that is not a
 * primitive: the batch snapshot already bounded every element, so a size
 * failure that is left is the shape of a field, not the size of the batch.
 */
function elementRefusalReason(reason: StatusValidationReason): StatusValidationReason {
  return reason === 'too-large' ? 'malformed' : reason;
}

/**
 * Parses an untrusted event batch; one refused element refuses the whole batch,
 * so no partial batch is ever returned. The detector is checked before `raw` is
 * touched, and the result never echoes an input value.
 *
 * The refusal precedence of the hostile class does not depend on the order the
 * elements arrive in: a hostile element answers the whole batch as
 * `hostile-input`, whatever the other elements carry, so a batch that carries
 * a prototype-polluting key or a Proxy is never answered with another
 * element's refusal. An element field that is not a primitive is `malformed`,
 * never `too-large`.
 *
 * Cost: the one batch snapshot (at most 16_384 nodes of at most 256
 * characters) plus one bounded element read (at most 64 nodes) per element,
 * for E <= STATUS_REDUCE_MAX_EVENTS_PER_CHUNK elements.
 */
export function parseStatusEventBatch(raw: unknown, isProxy: IsProxy): ParseStatusEventBatchResult {
  if (typeof isProxy !== 'function') {
    return Object.freeze({ ok: false as const, reason: 'missing-detector' as const });
  }
  if (raw === null || raw === undefined || typeof raw === 'string' || typeof raw === 'boolean') {
    return Object.freeze({ ok: false as const, reason: 'malformed' as const });
  }
  const snap = snapshotPlainData(raw, isProxy, EVENT_BATCH_LIMITS);
  if (!snap.ok) {
    if (snap.reason === 'detector-threw' || snap.reason === 'invalid-limits') {
      return Object.freeze({ ok: false as const, reason: 'missing-detector' as const });
    }
    if (
      snap.reason === 'too-many-items' ||
      snap.reason === 'too-many-keys' ||
      snap.reason === 'too-many-nodes'
    ) {
      return Object.freeze({ ok: false as const, reason: 'too-large' as const });
    }
    return Object.freeze({ ok: false as const, reason: 'hostile-input' as const });
  }
  const list: unknown = snap.value;
  if (!Array.isArray(list)) {
    return Object.freeze({ ok: false as const, reason: 'malformed' as const });
  }
  const parsed: StatusEventRecord[] = [];
  let refusal: StatusValidationReason | undefined;
  for (const element of list as readonly unknown[]) {
    const read = readStatusEvent(element, isProxy);
    if (read.ok) {
      parsed.push(read.value);
      continue;
    }
    // A hostile element answers the whole batch, never another element's
    // refusal: the batch is hostile in every order its elements arrive in.
    if (read.reason === 'hostile-input') {
      return Object.freeze({ ok: false as const, reason: 'hostile-input' as const });
    }
    refusal ??= elementRefusalReason(read.reason);
  }
  if (refusal !== undefined) {
    return Object.freeze({ ok: false as const, reason: refusal });
  }
  return Object.freeze({ ok: true as const, events: Object.freeze(parsed) });
}

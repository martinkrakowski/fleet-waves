/**
 * Waiting start store: the units that are waiting to be started, one record per
 * work order, with the start request kept beside it as a payload. A store that
 * cannot be read is `unreadable`, never an empty list, and no method throws.
 */

export type WaitingStartStatus = 'waiting' | 'dropped';

export interface WaitingStartRecord {
  readonly workOrderId: string;
  readonly projectId: string;
  readonly tier: 1 | 2;
  readonly runId: string;
  readonly attemptId: string;
  readonly holdCode: string | null;
  readonly releasedAtIso: string;
  readonly payloadSha256: string;
  readonly status: WaitingStartStatus;
  readonly lastCode: string | null;
  readonly lastCheckedAtIso: string | null;
  readonly startCalledAtIso: string | null;
  readonly settledAtIso: string | null;
  readonly noticedAtIso: string | null;
}

/**
 * The store itself could not be used. `unreadable`: nothing was written.
 * `unavailable`: the records were not changed, though a payload file may be left
 * for a later write to delete. One exception: when the list was replaced but the
 * state directory could not be synced, the list may already show the change, so
 * list again before deciding.
 */
export type WaitingStartStoreFailure = { readonly outcome: 'unreadable' } | { readonly outcome: 'unavailable' };

export type WaitingStartListResult =
  | { readonly outcome: 'ok'; readonly records: readonly WaitingStartRecord[] }
  | WaitingStartStoreFailure;

export type WaitingStartReleaseResult =
  | { readonly outcome: 'released' | 'replaced' | 'hold-cleared' | 'unchanged'; readonly record: WaitingStartRecord }
  | {
      readonly outcome:
        | 'conflict'
        | 'drop-pending'
        | 'store-full'
        | 'invalid-record'
        | 'invalid-payload'
        | 'payload-mismatch'
        | 'payload-too-large';
    }
  | WaitingStartStoreFailure;

export type WaitingStartPayloadResult =
  | { readonly outcome: 'ok'; readonly payload: unknown }
  | {
      readonly outcome:
        | 'not-found'
        | 'payload-missing'
        | 'payload-mismatch'
        | 'payload-too-large'
        | 'invalid-payload';
    }
  | WaitingStartStoreFailure;

export type WaitingStartUpdateResult =
  | { readonly outcome: 'updated' | 'unchanged'; readonly record: WaitingStartRecord }
  | { readonly outcome: 'not-found' | 'run-mismatch' | 'not-waiting' | 'held' | 'not-dropped' | 'invalid-input' }
  | WaitingStartStoreFailure;

export type WaitingStartRemoveResult =
  /** The status and `lastCode` the record had when it was removed. */
  | { readonly outcome: 'removed'; readonly status: WaitingStartStatus; readonly reason: string | null }
  | { readonly outcome: 'not-found' | 'run-mismatch' }
  | WaitingStartStoreFailure;

export interface WaitingStartStorePort {
  list(): Promise<WaitingStartListResult>;
  /**
   * A waiting held record released again without its hold keeps its ids and
   * loses the hold. A drop that is not settled refuses with `drop-pending`, and
   * a waiting record of another project, payload or tier with `conflict`.
   */
  release(record: WaitingStartRecord, payloadText: string): Promise<WaitingStartReleaseResult>;
  readPayload(workOrderId: string): Promise<WaitingStartPayloadResult>;
  /*
   * Every write below names the run it was decided for and changes nothing when
   * the stored record is gone (`not-found`) or is another run (`run-mismatch`).
   */
  /** Records what the last check found on a waiting record. */
  note(workOrderId: string, runId: string, lastCode: string, atIso: string): Promise<WaitingStartUpdateResult>;
  /** Waiting records with no hold only; the first time is kept. */
  markStartCalled(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult>;
  drop(workOrderId: string, runId: string, code: string, atIso: string): Promise<WaitingStartUpdateResult>;
  /** Dropped records only; the first time is kept. */
  settle(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult>;
  /** Dropped records only; the first time is kept. */
  markNoticed(workOrderId: string, runId: string, atIso: string): Promise<WaitingStartUpdateResult>;
  remove(workOrderId: string, runId: string): Promise<WaitingStartRemoveResult>;
}

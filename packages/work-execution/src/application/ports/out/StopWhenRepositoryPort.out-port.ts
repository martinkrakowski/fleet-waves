import type { StopWhenRecord } from '../../../domain/stop-when-records.js';

export type StopWhenWriteResult =
  | {
      readonly outcome: 'saved';
      readonly record: StopWhenRecord;
      readonly claimToken?: string;
    }
  | { readonly outcome: 'duplicate'; readonly record: StopWhenRecord }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-record'
        | 'id-conflict'
        | 'store-full'
        | 'read-only'
        | 'not-found'
        | 'already-terminal'
        | 'already-claimed';
    };

export interface StopWhenRepositoryPort {
  list(): Promise<readonly StopWhenRecord[]>;
  add(record: StopWhenRecord): Promise<StopWhenWriteResult>;
  claim(id: string, nowIso: string, claimTtlMs?: number): Promise<StopWhenWriteResult>;
  /**
   * Compare-and-set on the claim itself: in one atomic step, start the claim's
   * window again at `nowIso`, but only while the rule is pending and the claim
   * named by `claimToken` is still its current, unexpired claim. Otherwise it
   * refuses and writes nothing. The token stays the same.
   */
  renewClaim(
    id: string,
    claimToken: string,
    nowIso: string,
    claimTtlMs?: number,
  ): Promise<StopWhenWriteResult>;
  releaseClaim(id: string, claimToken: string): Promise<StopWhenWriteResult>;
  markFired(id: string, firedAtIso: string): Promise<StopWhenWriteResult>;
  cancel(id: string, nowIso?: string): Promise<StopWhenWriteResult>;
}

/**
 * Waiting start pass: a lock that shows whether a start or an abandon is in
 * flight in any process on the state directory, and the stored report of what
 * the last pass did and skipped. No method throws for the lock or the file
 * itself; an error of the guarded work is passed on.
 */

export type StartLockResult<T> =
  | { readonly outcome: 'ran'; readonly value: T }
  | { readonly outcome: 'busy'; readonly reason: 'start-lock-busy' | 'start-lock-stale-guard' }
  | { readonly outcome: 'unavailable'; readonly reason: 'start-lock-unavailable' };

export interface WaitingStartPassEntry {
  readonly workOrderId: string;
  readonly code: string;
}

export interface WaitingStartPassReport {
  readonly atIso: string;
  readonly outcome: 'ran' | 'unreadable';
  /** A code, or null. `report-truncated` when entries were cut on saving. */
  readonly reason: string | null;
  readonly entries: readonly WaitingStartPassEntry[];
}

export type WaitingStartPassSaveResult = { readonly outcome: 'saved' | 'invalid-report' | 'unavailable' };

export type WaitingStartPassReadResult =
  | { readonly outcome: 'ok'; readonly report: WaitingStartPassReport }
  | { readonly outcome: 'none' | 'unreadable' };

export interface WaitingStartPassPort {
  /** Runs `fn` while holding the start lock; never waits for another holder. */
  withStartLock<T>(fn: () => Promise<T>): Promise<StartLockResult<T>>;
  /** Replaces the stored report. Entries beyond the stored limits are cut. */
  saveReport(report: WaitingStartPassReport): Promise<WaitingStartPassSaveResult>;
  readReport(): Promise<WaitingStartPassReadResult>;
}

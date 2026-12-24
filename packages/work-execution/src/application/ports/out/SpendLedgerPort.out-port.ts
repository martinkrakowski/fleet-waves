// Outbound contract: the monthly spend ledger (CL1). Refined from the spend
// ledger row format in the domain; the store is a versioned JSONL file under
// `<stateDir>/telemetry/` or an in-memory hold. No result carries a path, file
// content or an error message.
/**
 * SpendLedgerPort: append one spend row and read one month's rows back. An
 * append is atomic under the store's lock, deduplicates by `attemptId` and
 * enforces the store's row and byte budget. A read returns the month's rows
 * in append order; a month it cannot validate, or a file whose header or
 * lines it cannot validate, is unreadable, and the first bad line is named by
 * its line number. Port implementations never throw: every failure is a
 * typed refusal.
 */

import type { SpendLedgerRow } from '../../../domain/spend-ledger.js';

export type SpendLedgerAppendRefusal =
  | 'invalid-row'
  | 'lock-timeout'
  | 'ledger-budget-exhausted'
  | 'store-unreadable';

export type SpendLedgerAppendResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'duplicate' }
  | { readonly outcome: 'refused'; readonly reason: SpendLedgerAppendRefusal };

export type SpendLedgerReadMonthResult =
  | { readonly outcome: 'read'; readonly rows: readonly SpendLedgerRow[] }
  | {
      readonly outcome: 'unreadable';
      readonly reason: 'invalid-month' | 'invalid-header' | 'malformed-row' | 'store-unreadable';
      readonly lineNumber?: number;
    };

/** One append still marked as pending. */
export interface SpendLedgerPendingEntry {
  /** The entry's opaque name; `clearPending` takes it. */
  readonly marker: string;
  /** Whether a stored row belongs to it; `null` when the month cannot be read. */
  readonly recorded: boolean | null;
}

export type SpendLedgerPendingRefusal =
  | 'invalid-month'
  | 'invalid-marker'
  | 'recent-marker'
  | 'unrecorded-row'
  | 'no-state-directory'
  | 'store-unreadable';

export type SpendLedgerListPendingResult =
  | {
      readonly outcome: 'listed';
      readonly entries: readonly SpendLedgerPendingEntry[];
      /** Entries that are not markers and cannot be cleared through the port. */
      readonly otherEntries: number;
      readonly truncated: boolean;
    }
  | { readonly outcome: 'refused'; readonly reason: SpendLedgerPendingRefusal };

export type SpendLedgerClearPendingResult =
  | { readonly outcome: 'cleared' }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'refused'; readonly reason: SpendLedgerPendingRefusal };

export interface SpendLedgerClearPendingOptions {
  /** Also remove a marker with no stored row, or whose month cannot be read. */
  readonly allowUnrecorded?: boolean;
}

export interface SpendLedgerPort {
  append(row: SpendLedgerRow): Promise<SpendLedgerAppendResult>;
  readMonth(month: string): Promise<SpendLedgerReadMonthResult>;
  /**
   * Whether the month may be missing a row of an attempt that is not in
   * `settledAttemptIds`. Never throws; what cannot be established is `true`.
   */
  hasGap?(month: string, settledAttemptIds: readonly string[]): Promise<boolean>;
  /** The month's pending entries. Never throws and changes nothing. */
  listPending?(month: string): Promise<SpendLedgerListPendingResult>;
  /**
   * Remove one pending entry, by operator decision: the month then counts only
   * the stored rows for it. An entry without a stored row is kept unless
   * `allowUnrecorded` is set, and every removal is recorded durably first.
   * Never throws.
   */
  clearPending?(
    month: string,
    marker: string,
    options?: SpendLedgerClearPendingOptions,
  ): Promise<SpendLedgerClearPendingResult>;
}

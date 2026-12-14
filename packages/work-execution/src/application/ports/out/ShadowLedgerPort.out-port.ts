// @generated outbound contract scaffold — refined for lane SSHR-L5a.
/**
 * ShadowLedgerPort: the append-only shadow-pull ledger, one JSONL file per state
 * directory. Each operation takes one file lock, validates the whole ledger
 * before it writes, and returns a typed result; it never throws and never
 * treats an unreadable or malformed ledger as empty.
 *
 * `appendPending` allocates the ledger-global `epoch` (max of the recorded
 * epochs + 1, starting at 1) and the per-attempt sequence `n`, so
 * `jobId = <attemptId>.s<n>` and `leaseId = <jobId>.l1`. The `repository` on a
 * pending entry is not carried by StartRunnerSessionRequest: the composition
 * root takes it from the run's work order and supplies it to the shadow runner.
 * The `worktree`, `briefRef`, `seat` and `timeoutSeconds` come from the same
 * started request, so the observer can build the job without another read.
 */
import type { ShadowAdmissionRefusalCode } from './ShadowAdmissionPort.out-port.js';

export const SHADOW_JOB_STATES = [
  'pending',
  'submitted',
  'picked-up',
  'refused',
  'completed',
  'timeout',
  'lost',
  'unknown',
] as const;

export type ShadowJobState = (typeof SHADOW_JOB_STATES)[number];

export interface ShadowSeat {
  readonly agent: string | null;
  readonly model: string | null;
  readonly variant: string | null;
}

export interface ShadowPendingEntry {
  readonly kind: 'shadow-pending';
  readonly attemptId: string;
  /** The dispatch run that produced the attempt; the observer joins on it. */
  readonly runId: string;
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly baseCommit: string;
  readonly sshSessionId: string;
  readonly at: string;
  readonly repository: string;
  readonly worktree: string;
  readonly briefRef: string;
  readonly seat: ShadowSeat;
  readonly timeoutSeconds: number;
}

export interface ShadowSkippedEntry {
  readonly kind: 'shadow-skipped';
  readonly attemptId: string;
  readonly reason: ShadowAdmissionRefusalCode;
  readonly sshSessionId: string;
  readonly at: string;
}

export interface ShadowSubmittedEntry {
  readonly kind: 'shadow-submitted';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly at: string;
}

export interface ShadowResultEntry {
  readonly kind: 'shadow-result';
  readonly jobId: string;
  readonly state: ShadowJobState;
  readonly outcome: string;
  readonly reason: string;
  readonly at: string;
}

export type ShadowLedgerEntry =
  | ShadowPendingEntry
  | ShadowSkippedEntry
  | ShadowSubmittedEntry
  | ShadowResultEntry;

export type ShadowLedgerPendingInput = Omit<
  ShadowPendingEntry,
  'kind' | 'jobId' | 'leaseId' | 'epoch'
>;
export type ShadowLedgerSkippedInput = Omit<ShadowSkippedEntry, 'kind'>;
export type ShadowLedgerSubmittedInput = Omit<ShadowSubmittedEntry, 'kind'>;
export type ShadowLedgerResultInput = Omit<ShadowResultEntry, 'kind'>;

export type ShadowLedgerRefusalReason =
  | 'invalid-request'
  | 'ledger-unreadable'
  | 'ledger-malformed'
  | 'lock-timeout'
  | 'epoch-exhausted'
  | 'write-failed';

export type ShadowLedgerAppendResult<E extends ShadowLedgerEntry> =
  | { readonly ok: true; readonly entry: E }
  | { readonly ok: false; readonly reason: ShadowLedgerRefusalReason };

export type ShadowLedgerEntriesResult =
  | { readonly ok: true; readonly entries: readonly ShadowLedgerEntry[] }
  | { readonly ok: false; readonly reason: 'ledger-unreadable' | 'lock-timeout' }
  | { readonly ok: false; readonly reason: 'ledger-malformed'; readonly line: number };

export interface ShadowLedgerPort {
  appendPending(input: unknown): Promise<ShadowLedgerAppendResult<ShadowPendingEntry>>;
  appendSkipped(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSkippedEntry>>;
  appendSubmitted(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSubmittedEntry>>;
  appendResult(input: unknown): Promise<ShadowLedgerAppendResult<ShadowResultEntry>>;
  readEntries(): Promise<ShadowLedgerEntriesResult>;
}

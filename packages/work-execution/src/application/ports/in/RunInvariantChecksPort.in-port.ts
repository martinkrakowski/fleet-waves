// @generated inbound contract scaffold — refined for the invariant checks unit (IS2).
/**
 * RunInvariantChecksPort: one bounded read-only pass of the sentinel
 * invariants INV1..INV9 and INV11..INV13. Exit code 0 only when every verdict are `ok`; a
 * `fail` or an `unknown` is exit code 1. A refusal never reports `ok`, and
 * when the evaluation ran before the refusal its results are returned.
 */

import type { BlindCheck } from '../../../domain/invariant-blindness.js';
import type { InvariantId, InvariantResult, InvariantThresholds, InvariantVerdict } from '../../../domain/invariant-checks.js';

export interface RunInvariantChecksRequest {
  readonly nowIso: string;
  /** The time budget in milliseconds: an integer from 1 to 3,600,000. */
  readonly deadlineMs: number;
  readonly thresholds?: Partial<InvariantThresholds>;
  /** Consecutive unknown runs before a check is reported blind: an integer from 2 to 64, default 6. */
  readonly blindAfterRuns?: number;
}

export type RunInvariantChecksRefusalReason =
  | 'invalid-request'
  | 'invalid-deadline'
  | 'snapshot-unavailable'
  | 'snapshot-unreadable'
  | 'snapshot-timeout'
  | 'snapshot-malformed'
  | 'evaluation-malformed'
  | 'journal-unwritable'
  | 'journal-malformed';

export type RunInvariantChecksResult =
  | {
      readonly outcome: 'ok';
      readonly exitCode: 0 | 1;
      readonly results: readonly InvariantResult[];
      /** Checks unknown for `blindAfterRuns` consecutive runs; absent when none. */
      readonly blind?: readonly BlindCheck[];
      /** Each check's last verdicts, oldest first (latest run included), codes only; absent when the journal could not be read. */
      readonly verdictHistory?: Readonly<Partial<Record<InvariantId, readonly InvariantVerdict[]>>>;
    }
  | {
      readonly outcome: 'refused';
      readonly exitCode: 1;
      readonly reason: RunInvariantChecksRefusalReason;
      readonly results: readonly InvariantResult[] | null;
    };

export interface RunInvariantChecksPort {
  runInvariantChecks(request: RunInvariantChecksRequest): Promise<RunInvariantChecksResult>;
}

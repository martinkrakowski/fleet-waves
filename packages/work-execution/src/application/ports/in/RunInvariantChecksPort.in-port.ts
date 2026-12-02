// @generated inbound contract scaffold — refined for the invariant checks unit (IS2).
/**
 * RunInvariantChecksPort: one bounded read-only pass of the sentinel
 * invariants INV1..INV9. Exit code 0 only when all nine verdicts are `ok`; a
 * `fail` or an `unknown` is exit code 1. A refusal never reports `ok`, and
 * when the evaluation ran before the refusal its results are returned.
 */

import type { InvariantResult, InvariantThresholds } from '../../../domain/invariant-checks.js';

export interface RunInvariantChecksRequest {
  readonly nowIso: string;
  /** The time budget in milliseconds: an integer from 1 to 3,600,000. */
  readonly deadlineMs: number;
  readonly thresholds?: Partial<InvariantThresholds>;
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
  | { readonly outcome: 'ok'; readonly exitCode: 0 | 1; readonly results: readonly InvariantResult[] }
  | {
      readonly outcome: 'refused';
      readonly exitCode: 1;
      readonly reason: RunInvariantChecksRefusalReason;
      readonly results: readonly InvariantResult[] | null;
    };

export interface RunInvariantChecksPort {
  runInvariantChecks(request: RunInvariantChecksRequest): Promise<RunInvariantChecksResult>;
}

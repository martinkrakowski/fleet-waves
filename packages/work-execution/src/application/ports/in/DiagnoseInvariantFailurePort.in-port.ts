/**
 * DiagnoseInvariantFailurePort: one bounded, suggest-only Lane Doctor pass over a set of
 * invariant results. Only `fail` verdicts are diagnosed; `unknown` is counted and never treated
 * as `ok`. A debounced failure makes no diagnosis call. An unreadable findings log, a failed or
 * timed-out diagnosis and an unparseable or out-of-menu answer are escalations with action
 * `none`, never an action. No code path of this port changes run state or a process. Ids,
 * codes and counts only.
 */
import type { InvariantResult } from '../../../domain/invariant-checks.js';

export interface DiagnoseInvariantFailureRequest {
  readonly projectId: string;
  readonly results: readonly InvariantResult[];
  readonly deadlineIso: string;
  /** Default 30; a whole number of minutes from 0 to 10080. */
  readonly debounceMinutes?: number;
  /** Quiet period for a check whose evidence digest is unchanged: 30 to 1440 minutes, default 360. */
  readonly unchangedDebounceMinutes?: number;
  /** Each check's recent verdicts, oldest first, codes only (at most 12 each). */
  readonly verdictHistoryByInvariant?: Readonly<Record<string, readonly string[]>>;
  /** Extra bounded excerpts per invariant id (journal tail, gate meta); redacted before use. */
  readonly excerptsByInvariant?: Readonly<Record<string, readonly string[]>>;
}

export type DiagnoseInvariantFailureRefusalReason =
  | 'invalid-request'
  | 'invalid-clock'
  | 'invalid-deadline'
  /** Another pass holds the doctor's lock; the caller serialises passes so the debounce holds. */
  | 'doctor-busy';

export interface DiagnoseInvariantFailureCounts {
  /** Diagnoses that parsed and were recorded with their suggested action. */
  readonly diagnosed: number;
  /** Failures skipped because the same evidence was recorded inside the debounce window. */
  readonly debounced: number;
  /** Failures escalated with action `none`. */
  readonly escalated: number;
  /** Results with verdict `unknown`: never diagnosed and never read as `ok`. */
  readonly unknownCount: number;
  readonly attentionFailures: number;
  readonly findingsFailures: number;
  readonly notifyFailures: number;
  /** True when recent findings could not be read, so the debounce could not be applied. */
  readonly findingsLogUnavailable: boolean;
  /** Advisories recovered after three consecutive ok verdicts. */
  readonly recovered?: number;
  /** True when the advisory store could not be read or written, so the advisory flow failed closed. */
  readonly advisoryStoreUnavailable?: boolean;
}

export type DiagnoseInvariantFailureResult =
  | ({ readonly outcome: 'completed'; readonly exitCode: 0 | 1 } & DiagnoseInvariantFailureCounts)
  | ({ readonly outcome: 'budget-exhausted'; readonly exitCode: 1 } & DiagnoseInvariantFailureCounts)
  | {
      readonly outcome: 'refused';
      readonly exitCode: 1;
      readonly reasonCode: DiagnoseInvariantFailureRefusalReason;
    };

export interface DiagnoseInvariantFailurePort {
  /** `request` is untrusted and is read once. */
  diagnoseInvariantFailures(request: unknown): Promise<DiagnoseInvariantFailureResult>;
}

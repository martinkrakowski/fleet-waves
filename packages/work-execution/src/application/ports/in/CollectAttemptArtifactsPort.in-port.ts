// @generated inbound contract scaffold — refined for migration step 1.
/**
 * CollectAttemptArtifactsPort: after matching runner completion, inspect the
 * commit delta and collect identity-bound artifacts; explicitly record missing
 * notes. Only a matching ended observation permits collection.
 */

import type {
  CollectedAttemptArtifacts,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';

export interface CollectAttemptArtifactsRequest {
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly worktreePath?: string;
  readonly baseCommit?: string;
  readonly expectedArtifacts: readonly string[];
  readonly completionReceipt: CommandCompletionReceipt;
}

/** The collection of an attempt that was stopped at its limit after it had committed. */
export interface CollectStoppedAttemptArtifactsRequest extends CollectAttemptArtifactsRequest {
  /** The full id of the commit the caller verified in the worktree; any other collected head is refused. */
  readonly expectedHeadCommit: string;
}

export type CollectAttemptArtifactsResult =
  | { readonly outcome: 'collected'; readonly artifacts: CollectedAttemptArtifacts }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface CollectAttemptArtifactsPort {
  /** Collect artifacts only for an attempt whose runner session ended authoritatively. */
  collectAttemptArtifacts(
    request: CollectAttemptArtifactsRequest,
  ): Promise<CollectAttemptArtifactsResult>;
  /**
   * Collect a cancelled attempt whose stop recorded the authoritative end of its session. For the
   * conductor only, which first verifies the commit: `collectAttemptArtifacts` still refuses every
   * cancelled attempt. The attempt is saved `collected`.
   */
  collectStoppedAttemptArtifacts?(
    request: CollectStoppedAttemptArtifactsRequest,
  ): Promise<CollectAttemptArtifactsResult>;
  /**
   * Record the usage of an ended attempt whose collection is refused before
   * `collectAttemptArtifacts` is asked; that call records its own refusals.
   * Does nothing for an attempt in any other state, may be repeated, and never throws.
   */
  recordEndedAttemptUsage?(attemptId: string): Promise<void>;
}

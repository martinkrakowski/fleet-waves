// @generated inbound contract scaffold — refined for FANOUT-7a.
/**
 * CancelFanOutCandidatePort: cancel one losing best-of-N candidate attempt
 * safely. Stops the candidate's session, releases its capacity reservation,
 * removes its worktree, and deletes its sibling branch. Never deletes
 * `fleet/<runId>`, never touches the winner or a non-fan-out run, and
 * refuses without side effects when `run.fanOut !== 'best-of-n'`.
 */

export interface CancelFanOutCandidateRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly nowIso: string;
  readonly round?: number;
  readonly seatIndex?: number;
  readonly gracePeriodSeconds?: number;
}

export type CancelFanOutCandidateRefusal =
  | 'invalid-request'
  | 'run-not-found'
  | 'not-fan-out-run'
  | 'attempt-not-in-run'
  | 'attempt-missing'
  | 'cannot-cancel-winner'
  | 'not-fan-out-candidate'
  | 'winner-unreadable'
  | 'candidate-branch-unrecorded'
  | 'candidate-path-unrecorded'
  | 'candidate-shares-winner-or-primary'
  | 'worktree-has-unsaved-work'
  | 'stop-refused'
  | 'attempt-redispatched'
  | 'no-recorded-host'
  | 'clone-not-found'
  | 'worktree-refused'
  | 'branch-delete-refused'
  | 'journal-refused'
  | 'not-configured';

export type CancelFanOutCandidateResult =
  | {
      readonly outcome: 'cancelled';
      readonly attemptId: string;
      readonly capacityReleased: boolean;
      readonly worktreeRemoved: boolean;
      readonly branchDeleted: boolean;
      readonly deletedBranch: string | null;
    }
  | { readonly outcome: 'still-running'; readonly attemptId: string; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly attemptId: string; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: CancelFanOutCandidateRefusal };

export interface CancelFanOutCandidatePort {
  cancelFanOutCandidate(request: CancelFanOutCandidateRequest): Promise<CancelFanOutCandidateResult>;
}

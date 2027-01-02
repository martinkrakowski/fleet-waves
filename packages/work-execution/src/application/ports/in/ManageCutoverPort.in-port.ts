/**
 * ManageCutoverPort reads and moves the cutover record v1 (lanes CO30a and
 * CO30b): `status` is read-only, `rollback` pauses the daemon and lifts only
 * the train pause the cutover itself set, `switch` is the one-way door through
 * the shadow criteria, and `retire` closes the record after the rollback
 * window. `execute` accepts `unknown` and never throws; ids and codes only.
 */
import type { CutoverRecord, CutoverState } from '../../../domain/cutover-records.js';
import type { UnsettledMerge } from '../../../domain/unsettled-merges.js';

export interface ManageCutoverStatusRequest {
  readonly move: 'status';
  readonly nowIso?: string;
  readonly deadlineIso?: string;
}

export interface ManageCutoverRollbackRequest {
  readonly move: 'rollback';
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly nowIso: string;
  readonly deadlineIso?: string;
}

export interface ManageCutoverSwitchRequest {
  readonly move: 'switch';
  /** The revision the caller believes is stored; 0 is allowed when no record exists yet. */
  readonly expectedRevision: number;
  readonly operationId: string;
  /** 64 lowercase hex characters naming the relaunch plan the switch commits to. */
  readonly relaunchPlanDigest: string;
  readonly nowIso: string;
  readonly deadlineIso?: string;
}

export interface ManageCutoverRetireRequest {
  readonly move: 'retire';
  /** At least 1: a retire only follows a recorded switch. */
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly nowIso: string;
  readonly deadlineIso?: string;
}

/** Gives merging back to the shell train from every state; it has no operation id, because repeating it changes nothing. */
export interface ManageCutoverReleaseShellRequest {
  readonly move: 'release-shell';
  /** The revision the caller believes is stored; 0 is allowed when no record exists yet. */
  readonly expectedRevision: number;
  readonly nowIso: string;
  readonly deadlineIso?: string;
}

export type ManageCutoverRequest =
  | ManageCutoverStatusRequest
  | ManageCutoverRollbackRequest
  | ManageCutoverSwitchRequest
  | ManageCutoverRetireRequest
  | ManageCutoverReleaseShellRequest;

export interface ManageCutoverStatusResult {
  readonly outcome: 'completed';
  readonly move: 'status';
  readonly state: CutoverState;
  readonly revision: number;
  readonly record: CutoverRecord | null;
  readonly daemonStatus: 'present' | 'missing';
  readonly daemonLastTickOutcome: string | null;
  readonly daemonPause: 'paused' | 'clear';
  readonly trainPause: 'paused' | 'clear';
  readonly withinRollbackWindow: boolean | null;
  /** Each live merge whose result the forge has not settled, in order; absent when no reader is bound. */
  readonly unsettledMerges?: readonly UnsettledMerge[];
  /** `unreadable` when the live merges could not be read in time, never an empty list. */
  readonly unsettledMergesRead?: 'ok' | 'unreadable';
}

export interface ManageCutoverRollbackCompleted {
  readonly outcome: 'completed';
  readonly move: 'rollback';
  readonly key: string;
  readonly replayed: boolean;
  readonly state: 'rolled-back';
  readonly revision: number;
  readonly record: CutoverRecord;
}

export interface ManageCutoverSwitchCompleted {
  readonly outcome: 'completed';
  readonly move: 'switch';
  readonly key: string;
  readonly replayed: boolean;
  readonly state: 'switched';
  readonly revision: number;
  readonly record: CutoverRecord;
  /** Shadow parks released by this switch (SW2b2 replaces the placeholder `0`). */
  readonly releasedParks: number;
  /** Shadow parks held back by a veto at switch time (SW2b2 replaces the placeholder `0`). */
  readonly vetoHoldParks: number;
}

export interface ManageCutoverRetireCompleted {
  readonly outcome: 'completed';
  readonly move: 'retire';
  readonly key: string;
  readonly replayed: boolean;
  readonly state: 'retired';
  readonly revision: number;
  readonly record: CutoverRecord;
}

export interface ManageCutoverReleaseShellCompleted {
  readonly outcome: 'completed';
  readonly move: 'release-shell';
  /** `unknown-version`: the stored record belongs to a newer build and was left as it is. */
  readonly state: 'shadow' | 'unknown-version';
  readonly revision: number | null;
  readonly record: CutoverRecord | null;
  /**
   * Not null only when a kill-all pause was set, or could no longer be read, after the release had found it clear. The
   * shell train does not read that pause, so the operator has to decide about both.
   */
  readonly nextStep: 'lift-kill-all-pause' | 'check-kill-all-pause' | null;
}

export type ManageCutoverRefusalReason =
  | 'invalid-request'
  | 'secret-shaped'
  | 'move-not-implemented'
  | 'not-switched'
  | 'revision-conflict'
  | 'invalid-clock'
  | 'intent-digest-mismatch'
  | 'journal-refused'
  | 'not-shadow'
  | 'shadow-evidence-absent'
  | 'shadow-criteria-failed'
  | 'unrecorded-lanes'
  | 'conductor-driver-live'
  | 'inside-rollback-window'
  | 'retirement-ledger-absent'
  | 'retirement-ledger-failed'
  | 'daemon-not-paused'
  | 'merge-queue-absent'
  | 'merge-policy-absent'
  | 'invalid-park-record'
  | 'too-many-shadow-parks'
  | 'journal-capacity-exceeded'
  | 'park-digest-mismatch'
  | 'park-journal-append-failed'
  | 'park-release-conflict'
  | 'shell-not-stopped'
  | 'platform-not-stopped'
  | 'shell-stop-mixed'
  | 'shell-stop-not-bound'
  | 'platform-merges'
  | 'kill-all-pause-set'
  | 'merge-result-unknown';

export type ManageCutoverUnknownReason =
  | 'deadline-exceeded'
  | 'cutover-record-unknown-version'
  | 'cutover-record-unreadable'
  | 'daemon-status-unreadable'
  | 'daemon-pause-unreadable'
  | 'train-pause-unreadable'
  | 'journal-unreadable'
  | 'journal-append-failed'
  | 'daemon-pause-write-failed'
  | 'train-pause-write-failed'
  | 'cutover-record-write-failed'
  | 'shadow-evidence-unreadable'
  | 'shadow-evidence-unknown-version'
  | 'unrecorded-lanes-unknown'
  | 'retirement-ledger-unreadable'
  | 'retirement-ledger-unknown-version'
  | 'merge-policy-unreadable'
  | 'merge-queue-unreadable'
  | 'merge-queue-write-failed'
  | 'shell-stop-write-failed'
  | 'shell-stop-unreadable'
  | 'platform-state-unreadable'
  | 'merge-results-unreadable';

export type ManageCutoverResult =
  | ManageCutoverStatusResult
  | ManageCutoverRollbackCompleted
  | ManageCutoverSwitchCompleted
  | ManageCutoverRetireCompleted
  | ManageCutoverReleaseShellCompleted
  | {
      readonly outcome: 'refused';
      readonly reason: ManageCutoverRefusalReason;
      /** The shadow criterion codes or `pull-<n>` texts a refusal names; ids and codes only. */
      readonly failed?: readonly string[];
    }
  | { readonly outcome: 'unknown'; readonly reason: ManageCutoverUnknownReason };

export interface ManageCutoverPort {
  execute(request: unknown): Promise<ManageCutoverResult>;
}

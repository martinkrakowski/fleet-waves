// Implemented for lane K7-5b (owner decision K7-D7, "Start reserves first").
/**
 * StartLaneRunPort: start a lane run in the owner's order — reserve capacity
 * for the first attempt (the reserve chooses host and worktree path),
 * prepare the worktree at that path, prepare and place the brief there, then
 * record the first attempt `intent-recorded` and the run. It runs no model
 * and dispatches nothing. A retry with the same ids continues where a crash
 * or refusal stopped; `abandonStart` releases what an unfinished start
 * holds. The CLI wiring is K7-7 (`conductor start`).
 */

import type { LaneRunTier } from '../../../domain/lane-run-records.js';
import type { PrepareBriefPackageRequest } from './PrepareBriefPackagePort.in-port.js';
import type { LaneRunAdmissionBlockers } from '../out/LaneRunAdmissionPort.out-port.js';

export interface StartLaneRunRequest {
  /** 'run-' + ULID; the same id on a retry. */
  readonly runId: string;
  /** 'attempt-' + id; the same id on a retry. */
  readonly attemptId: string;
  readonly tier: LaneRunTier;
  readonly runPolicyRevision: string;
  /**
   * The payload `brief prepare` takes; `worktreePath` and `attemptId` are set
   * by the use case, never by the caller.
   */
  readonly brief: PrepareBriefPackageRequest;
  readonly nowIso: string;
  /**
   * Salvage-resume: the branch, head and handover a resumed attempt starts
   * from. Absent for an ordinary start.
   */
  readonly resume?: StartLaneRunResumeRequest;
}

/**
 * The handover a resumed attempt reads: the previous attempt's notes, or the
 * closed fact that they could not be read. Never prose of any other kind.
 */
export type StartLaneRunResumeHandover =
  | { readonly status: 'read'; readonly markdown: string }
  | { readonly status: 'unreadable' };

/** Where a resumed attempt continues from. */
export interface StartLaneRunResumeRequest {
  readonly fromBranch: string;
  readonly fromHead: string;
  readonly handover: StartLaneRunResumeHandover;
}

export type StartLaneRunStep = 'reserve' | 'worktree' | 'brief' | 'attempt' | 'run';

export type StartLaneRunResult =
  | {
      readonly outcome: 'started';
      readonly runId: string;
      readonly attemptId: string;
      readonly hostName: string;
      readonly worktreePath: string;
    }
  /**
   * Nothing was written: no reservation is held. This call itself acquired
   * no reservation, though a reservation held by an earlier incomplete start
   * may remain held and `abandonStart` releases it. The conductor's halt
   * marker reads halted or unreadable; checked before any write, so nothing
   * was written.
   */
  | {
      readonly outcome: 'refused';
      readonly reason: StartLaneRunRefusal;
      /**
       * Set with `no-project-host`: names the project and `hosts.<name>.runner.projects`. Set with
       * `no-seat-plan` when the brief names another plan than the saved attempt froze, or that attempt
       * has no plan or no seat of it (abandon the start, then start with new ids). Set with
       * `lane-repository-not-built`: names the setting to change.
       */
      readonly detail?: string;
    }
  | {
      readonly outcome: 'no-capacity';
      /** Closed code for why admission refused; absent when the use case cannot name one. */
      readonly reason?: 'dependency-pending' | 'path-overlap' | 'base-red';
      readonly blockedBy?: LaneRunAdmissionBlockers;
    }
  /**
   * A step after the reserve did not finish: the reservation stays held;
   * retry with the same ids, or abandon. A brief rejected after the reserve (`step: 'brief'`,
   * reason class `brief-rejected` or `brief-acceptance-spec-shell`) is the
   * exception: it releases the reservation and keeps the worktree.
   */
  | {
      readonly outcome: 'incomplete';
      readonly runId: string;
      readonly attemptId: string;
      readonly step: StartLaneRunStep;
      readonly reason: string;
    };

export type StartLaneRunRefusal =
  | 'invalid-request'
  | 'work-order-missing'
  | 'work-order-not-open'
  | 'run-active-for-work-order'
  | 'project-not-active'
  | 'no-seat-plan'
  | 'no-acceptance-spec'
  | 'pr-notes-missing'
  | 'no-first-pass-seat'
  | 'no-active-seat'
  /** CB17: every first-pass seat is a free seat and the project's profile does not allow free seats. */
  | 'free-seats-not-allowed-for-project'
  | 'run-exists'
  | 'no-host'
  | 'no-review-route'
  | 'no-project-host'
  | 'reserve-refused'
  | 'base-branch-missing'
  | 'unsupported-base-branch'
  /** The saved attempt of these ids could not be read; nothing was written, retry with the same ids. */
  | 'attempt-unreadable'
  | 'halted'
  /** `policy.conductor.laneRepository` asks for a lane repository of its own, which this start cannot make: it starts from an existing branch. */
  | 'lane-repository-not-built'
  /** Salvage-resume: the branch to resume from is not a conductor-owned branch. */
  | 'branch-not-conductor'
  /** Salvage-resume: the branch to resume from is held by another run. */
  | 'branch-held'
  /** Salvage-resume: the branch head is not the head the resume names. */
  | 'head-mismatch'
  /** Salvage-resume: the worktree to resume in carries uncommitted changes. */
  | 'worktree-dirty'
  /** Salvage-resume: the handover could not be read. */
  | 'handover-unreadable'
  /** Salvage-resume: the handover carries a secret-shaped value. */
  | 'handover-secret-shaped'
  /** Salvage-resume: the seat plan names no fix seat for the assignment. */
  | 'no-fix-seat'
  /** Salvage-resume: the same ids were already started with another resume request. */
  | 'idempotency-conflict';

export interface AbandonStartRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly nowIso: string;
}

export type AbandonStartResult =
  | {
      readonly outcome: 'abandoned';
      readonly capacity: 'released' | 'none-held' | 'held';
      readonly attemptCancelled: boolean;
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'run-exists' | 'attempt-not-prepared' | 'attempt-unreadable' };

export interface StartLaneRunPort {
  startLaneRun(request: StartLaneRunRequest): Promise<StartLaneRunResult>;
  /** Release what an unfinished start holds; never touches the worktree or the brief (D15: no removal). */
  abandonStart(request: AbandonStartRequest): Promise<AbandonStartResult>;
}

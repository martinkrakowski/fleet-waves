// @generated inbound contract scaffold — refined for lane K7-2.
/**
 * InspectLaneRunsPort: a read-only status view of one lane run or every run,
 * plus the state directory's halt marker and the driver lease (plan §3.7,
 * §3.8). It writes nothing.
 */

import type { ParkCausesView } from '../../../domain/park-causes.js';
import type { LaneRunKeyStep, LaneRunTier } from '../../../domain/lane-run-records.js';
import type { LaneRunParkRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunParkFindingView } from '../../../domain/park-findings-view.js';
import type { ParkLabelView } from '../../../domain/park-label.js';
import type { RunStopMode } from '../../../domain/lane-run-transitions.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { BaseBranchValue } from '../../../domain/base-branch.js';
import type { SEAT_ESCALATION_MODE } from '../../../domain/park-escalation.js';
import type { StageSeconds, StageTimingAggregate } from '../../../domain/stage-timings.js';

/**
 * The grace, in minutes, before a held reservation is reported as a crashed
 * start: the reaper's grace default (conductor plan §3.9.2, decision D13) —
 * a start that is still running is not a crashed start. It is a constant
 * here; the policy key `policy.conductor.reaper.graceMinutes` belongs to a
 * later unit (KWp), and is not read from the installation.
 */
export const CRASHED_START_GRACE_MINUTES = 5;

/**
 * The age, in minutes, a crashed-start reservation must reach before a start raises a stored attention item for it
 * (AD-2 pre-merge). A reservation is made before the worktree and the brief are prepared, and the attempt and run are
 * recorded after, so a live start that is still preparing looks like a crashed one; the status view lists it after
 * CRASHED_START_GRACE_MINUTES as a candidate, but a durable notice waits until no start's preparation could still be
 * running.
 */
export const CRASHED_START_NOTICE_MINUTES = 60;

/**
 * One held reservation left by a crashed start: a capacity reservation whose
 * attempt id no run lists, held for at least `CRASHED_START_GRACE_MINUTES`
 * (the ListLaneRunsPort rule: no worktree path, ssh alias, port or transport
 * crosses the view).
 */
export interface CrashedStartView {
  readonly attemptId: string;
  readonly workOrderId: string | null;
  readonly hostName: string | null;
  readonly slotIndex: number;
  readonly reservedAtIso: string;
  /** Whole minutes held; null when the recorded time cannot be read. */
  readonly heldMinutes: number | null;
}

/**
 * The seat escalation of a run (R7b3): `spent` is false while the escalation
 * seat is still to be dispatched (the seat is then named) and true once the
 * escalation has been spent (no seat is named).
 */
export interface LaneRunSeatEscalationView {
  readonly mode: typeof SEAT_ESCALATION_MODE;
  readonly seat: string | null;
  readonly spent: boolean;
}

/** The command a gating run is waiting on, read from the gate's progress entry. */
export interface LaneRunGatingView {
  readonly commandNumber: number;
  readonly commandCount: number;
  readonly name: string;
  readonly startedAtIso: string;
  readonly state: 'pending';
  readonly line: string;
}

/** What the reviews of a run kept for later, read from their stored receipts. */
export interface LaneRunFollowUpsView {
  /** All of them, also those over the limit of `findings`. */
  readonly total: number;
  /** False when a review could not be read or its receipt and the journal disagree: there may be more. */
  readonly complete: boolean;
  /** At most 50, oldest first, each with bounded text; one that cannot be shown is redacted. */
  readonly findings: readonly LaneRunParkFindingView[];
}

export interface LaneRunStatusView {
  readonly runId: string;
  readonly workOrderId: string;
  /** The base branch the run was started against (lane CB1). */
  readonly baseBranch: BaseBranchValue;
  readonly tier: LaneRunTier;
  /** The state of the run's last conduct entry (laneRunJournalState). */
  readonly state: LaneRunStateValue;
  readonly round: number;
  readonly revision: number;
  readonly parked: LaneRunParkRecord | null;
  /** Bounded findings of the failed code review at the parked head; null unless parked blocker-after-round-2. */
  readonly reviewFindings: readonly LaneRunParkFindingView[] | null;
  /**
   * The fixed refusal detail of a `step-refused` park (e.g. `worktree-uncommitted`); absent when none.
   */
  readonly parkDetail?: string;
  /**
   * The causes of the current park read from the run's journal (closed codes only, newest first, at most
   * three), plus the refused seat escalation's closed token. Present for a parked run of a reason that carries
   * causes; its `state` tells a listed cause from none recorded, an unreadable journal and an unwired reader.
   */
  readonly parkCauses?: ParkCausesView;
  readonly parkCount: number;
  /** CRI C8: the label of the current park (`unlabelled` until the code or the operator sets one); present only while the run is parked. */
  readonly parkLabel?: ParkLabelView;
  /** CRI C8: the park's identity for `conductor park label --park`: the entry id of the run's latest conduct entry while it is `parked`; present only while parked and journalled. */
  readonly parkId?: string;
  /** The strongest stop intent's mode (laneRunJournalStopFacts); null when none. */
  readonly stopMode: RunStopMode | null;
  readonly stopRequestedAtIso: string | null;
  readonly pendingIntent: {
    readonly key: string;
    readonly step: LaneRunKeyStep;
    readonly reconciliation: 'unread' | 'ambiguous';
  } | null;
  readonly latestAttemptId: string | null;
  readonly attemptCount: number;
  readonly prNumber: number | null;
  /** The run's own lease (the driver's), lapsed when its leaseUntilIso is at or before nowIso. */
  readonly lease: {
    readonly holderId: string;
    readonly fence: number;
    readonly leaseUntilIso: string;
    readonly lapsed: boolean;
  } | null;
  /** The run's seat escalation; null when none is recorded or the recorded one is unreadable. */
  readonly escalation: LaneRunSeatEscalationView | null;
  /** Whole seconds the run spent in each stage (journal conduct entries; parked time excluded); null for a stage never entered. */
  readonly stageSeconds: StageSeconds;
  /** Absent unless the run is gating and the gate has recorded a running-command progress entry. */
  readonly gating?: LaneRunGatingView;
  /** Present when the journal says that a review of the run passed with follow-ups; no receipt is read for it. */
  readonly hasFollowUps?: true;
  /** Only when this run was asked for by id: absent when it has no follow-ups and every review could be read. */
  readonly followUpFindings?: LaneRunFollowUpsView;
}

/** CB52: a stale run-less approved work order, by id and age only. */
export interface StaleApprovedWorkOrderView {
  readonly workOrderId: string;
  readonly ageMinutes: number;
}

export interface InspectLaneRunsRequest {
  readonly runId?: string;
  readonly nowIso: string;
  /**
   * Live-only listing (`conductor status --live`): with no `runId`, every run
   * whose journal-projected state is not terminal (`stopped`, `merged`) is
   * listed and terminal runs are omitted. Ignored when `runId` is given, so
   * `status <runId>` is unchanged.
   */
  readonly live?: boolean;
}

export type InspectLaneRunsResult =
  | {
      readonly outcome: 'listed';
      /** 'unreadable' is reported as such; the driver treats it as halted. */
      readonly halt: 'clear' | 'halted' | 'unreadable';
      readonly driver: {
        readonly holderId: string;
        readonly fence: number;
        readonly leaseUntilIso: string;
        readonly lapsed: boolean;
      } | null;
      readonly runs: readonly LaneRunStatusView[];
      /** Held reservations left by crashed starts; an empty array when there are none. */
      readonly crashedStarts: readonly CrashedStartView[];
      /** Median and p90 seconds per stage over the runs merged in the last 24 hours (a whole-run listing only; the newest runs, bounded). */
      readonly stageTimings?: StageTimingAggregate;
      /**
       * Present only when a crashed-start read failed: the reservations store
       * or an attempt read threw, so the array may be missing crashed starts
       * and an empty array must not be read as "none". A wired caller that
       * read cleanly, and an unwired one, carry no flag.
       */
      readonly crashedStartsIncomplete?: true;
      /**
       * CB52: approved work orders with no run past the grace. They no longer block owned-path
       * overlap and can be closed. Absent when there are none.
       */
      readonly staleApprovedWorkOrders?: readonly StaleApprovedWorkOrderView[];
    }
  | { readonly outcome: 'not-found'; readonly runId: string };

export interface InspectLaneRunsPort {
  inspectLaneRuns(request: InspectLaneRunsRequest): Promise<InspectLaneRunsResult>;
}

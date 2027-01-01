// @generated outbound contract scaffold — refined for K6-3.
/**
 * LaneRunParkNoticePort: raise one attention item per parked run and reason,
 * and ask one keyed owner question where the owner must choose; ids and
 * reason codes, plus, for the blocker park, the bounded findings view; a
 * repeat returns the existing notice.
 */

import type { AgyGuardCheckRecord } from '../../../domain/agy-guard-check.js';
import type { ParkCause, ParkCausesState } from '../../../domain/park-causes.js';
import type { LaneRunParkFindingView } from '../../../domain/park-findings-view.js';

/** One parked run's coordinates. `reason` and `qualifier` are codes, never free text. */
export interface LaneRunParkRequest {
  /** Stable idempotency key of the notice, per (project, work order, reason). */
  readonly key: string;
  readonly projectId: string;
  readonly workOrderId: string;
  readonly runId: string;
  readonly reason: string;
  /** The run's park ordinal; names the park occurrence in the item summary. */
  readonly parkCount?: number;
  readonly qualifier?: string;
  /** Bounded, sanitized by the caller; the adapter re-checks the caps. */
  readonly findings?: readonly LaneRunParkFindingView[];
  /** The park's causes read from the journal at raise time, closed codes only; the adapter re-checks them. */
  readonly causes?: readonly ParkCause[];
  /** How the causes read; a value outside the closed set is shown as unreadable, never as none. Absent with no causes: today's text. */
  readonly causesState?: ParkCausesState;
  /** The closed code of a refused seat escalation journalled for this park (present on a re-raise); the adapter re-checks it. */
  readonly escalation?: string;
  /** The last guard check of the run's newest attempt, when it was not clean; the adapter re-checks it. */
  readonly agyGuardCheck?: AgyGuardCheckRecord;
  /**
   * The merge owner item that must exist beside the notice when a run parks for the owner to merge. The
   * park only makes sure that it exists; the forge sync alone closes and reopens it.
   */
  readonly mergeItem?: {
    readonly repository: string;
    readonly number: number;
    readonly laneId: string;
    readonly planId: string | null;
  };
}

/**
 * One Tier 2 run waiting at `premerge-pending` on one exact head. `prNumber`
 * is the run record's own number (null while unknown) and must stay the same
 * for the whole (run, head) occurrence: the summary names it.
 */
export interface LaneRunPremergeWaitRequest {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly runId: string;
  readonly prNumber: number | null;
  /** The full 40-lowercase-hex head the pending `premerge` status is pinned to. */
  readonly headSha: string;
}

/** The run whose premerge-wait notice a terminal premerge outcome resolves. */
export interface LaneRunPremergeWaitClearRequest {
  readonly projectId: string;
  readonly runId: string;
}

export type LaneRunParkNoticeResult = (
  | { readonly outcome: 'recorded'; readonly questionId?: string }
  | { readonly outcome: 'exists'; readonly questionId?: string }
  | { readonly outcome: 'refused'; readonly reason: string }
) & {
  /** Present only when the requested merge item could not be recorded; the notice must be raised again. */
  readonly mergeItem?: 'failed';
};

/** Lifecycle state of the asked park question, as the conductor may read it. */
export type LaneRunParkQuestionState = 'open' | 'answered' | 'expired';

export type LaneRunParkFindResult =
  | { readonly outcome: 'found'; readonly questionId: string; readonly state: LaneRunParkQuestionState }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable' };

export interface LaneRunParkNoticePort {
  /** Raise the run's attention item; a repeat of the same park occurrence writes nothing; a new park of the run refreshes or reopens it. */
  recordParkAttention(request: LaneRunParkRequest): Promise<LaneRunParkNoticeResult>;
  /** Ask the keyed owner question for reasons the owner must decide; a repeat returns the stored question. */
  askParkQuestion(request: LaneRunParkRequest): Promise<LaneRunParkNoticeResult>;
  /** Read the question previously asked under the key; reads write nothing. */
  findParkQuestion(request: { readonly key: string }): Promise<LaneRunParkFindResult>;
  /**
   * Raise the durable `conductor-premerge-wait` attention item of a Tier 2 run
   * waiting at `premerge-pending`: one per (run, head); a repeat at the same
   * head writes nothing, even after the item was cleared. Optional so a port
   * built before it stays valid; an unbound port raises nothing.
   */
  recordPremergeWaitAttention?(request: LaneRunPremergeWaitRequest): Promise<LaneRunParkNoticeResult>;
  /** Resolve the run's premerge-wait item once a terminal premerge outcome ends the wait; a missing or cleared item is `exists`. */
  clearPremergeWaitAttention?(request: LaneRunPremergeWaitClearRequest): Promise<LaneRunParkNoticeResult>;
}

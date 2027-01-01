// @generated inbound contract scaffold — refined for lane K4-4a.
/**
 * AdvanceLaneRunPort: one driver step of the conductor (plan §3.1). The
 * advance loads the run, checks the caller's run lease, gathers the facts
 * (the lane's end from the runner, seats, gate, stops and parks from the
 * keyed journal), asks the pure decider, and performs at most one external
 * action with its keyed intent before it and its result after it; an intent
 * without a result is reconciled and a one-way action is never repeated
 * (§3.5). Time enters only through `nowIso`; ids come from the injected
 * ULID supplier.
 */

import type { LaneRunWaitReason } from '../../../domain/lane-run-decider.js';
import type { LaneRunJournalOutcome, LaneRunJournalRefusal } from '../../../domain/lane-run-journal.js';
import type { LaneRunAdmissionBlockers } from '../out/LaneRunAdmissionPort.out-port.js';
import type { LaneRunKeyStep, LaneRunParkReason } from '../../../domain/lane-run-records.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';

/**
 * The session-start gate (KF-34a1): one ask before any one-way intent that
 * starts a lane session. A denial answers the ms until the run's reserved
 * turn; when absent, nothing is gated.
 */
export interface SessionStartGate {
  tryStart(runId: string, nowIso: string): { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number };
  /**
   * CO13: the per-runner-endpoint dispatch stagger. Optional: a gate without
   * it spaces no endpoint, so the existing fakes and the review path are
   * unchanged.
   */
  tryStartForEndpoint?(
    runId: string,
    nowIso: string,
    endpointKey: string,
    lastStartIso: string | null,
  ): { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number };
  /**
   * CO13: drop the run's endpoint start that `tryStartForEndpoint` granted
   * and held, when no runner was contacted after all (another gate waited,
   * the intent or the round raise was refused, or the runner refused), so a
   * start that never happened delays no later start. Optional: a gate without
   * it holds nothing, so the existing fakes and the review path are unchanged.
   */
  releaseStartForEndpoint?(runId: string): void;
}

export interface AdvanceLaneRunRequest {
  readonly runId: string;
  /** The run lease the driver holds (K3); every write checks it first. */
  readonly lease: { readonly holderId: string; readonly fence: number };
  /** The halt marker (§3.7), read by the driver. */
  readonly halted: boolean;
  /**
   * With `halted`: the halt comes from the credit floor alone, so attempts that already run are still
   * stopped at their limits and collected. Absent or false: `halted` stops every action.
   */
  readonly creditHold?: boolean;
  /**
   * Whether a halt marker is set now, for a step that waited on something slow since `halted` was read: an
   * acceptance asks right before it records its result. A failed read counts as halted. Absent: only `halted` counts.
   */
  readonly haltedNow?: () => Promise<boolean>;
  /**
   * With `halted` false: the halt in force holds new model work only. A run whose next step needs a lane, a fix
   * round or a review waits where it is; every other step goes on. Absent or false: nothing is held.
   */
  readonly newModelWorkHeld?: boolean;
  /** Whether such a halt began since `newModelWorkHeld` was read, asked right before a model is started. */
  readonly newModelWorkHeldNow?: () => Promise<boolean>;
  readonly nowIso: string;
  /**
   * The time now, for a step that waited on something slow since `nowIso` was read: the code review that follows
   * a brief check in one step asks for its session start with it. Absent: `nowIso` counts.
   */
  readonly currentNowIso?: () => string;
  /** The session-start gate to consult before a dispatch or review intent; when absent nothing is gated. */
  readonly startGate?: SessionStartGate;
  /**
   * PF2: the conductor pass probed this run's worktree and decided the run is a
   * phantom (absent on its recorded host, or never recorded past the grace
   * window). The decider then parks the run `no-worktree` when it is in an
   * active state with no pending intent. Absent or false: no finding.
   */
  readonly worktreePhantom?: boolean;
}

export type AdvanceLaneRunRefusal =
  | 'invalid-request' | 'run-not-found' | 'lease-not-held' | 'lease-expired'
  | 'journal-refused' | 'save-refused' | 'illegal-transition';

export type AdvanceLaneRunResult =
  | { readonly outcome: 'entered'; readonly state: LaneRunStateValue }
  | { readonly outcome: 'parked'; readonly reason: LaneRunParkReason; readonly qualifier: string | null }
  | { readonly outcome: 'repaired'; readonly state: LaneRunStateValue }
  | { readonly outcome: 'waiting'; readonly reason: LaneRunWaitReason;
      /** On an `admission` wait: the runs and reservations that blocked the admit, when the port named them. */
      readonly blockedBy?: LaneRunAdmissionBlockers;
      /** On an `admission` wait: capacity was reserved by this very step; the run may take its next step in the same turn. Absent reads as today. */
      readonly admitted?: true }
  | { readonly outcome: 'done' }
  | { readonly outcome: 'acted'; readonly step: LaneRunKeyStep; readonly key: string;
      readonly result: LaneRunJournalOutcome; readonly reasonCode: LaneRunResultReasonCode | null;
      /** KF-33b2: the journalled result detail, for the conductor pass's attention. */
      readonly detail?: string | null }
  | { readonly outcome: 'not-built'; readonly decision: 'act' | 'reconcile' | 'cancel'; readonly step: LaneRunKeyStep }
  | { readonly outcome: 'not-wired'; readonly step: LaneRunKeyStep }
  | { readonly outcome: 'refused'; readonly reason: AdvanceLaneRunRefusal;
      /** When the refusal came from the journal: the journal's typed refusal reason. */
      readonly journalRefusal?: LaneRunJournalRefusal;
      /** When the refusal came from the journal: the journal's detail (may be null). */
      readonly detail?: string | null };

export interface AdvanceLaneRunPort {
  /** One driver step: at most one external action, keyed intent before it, result after it. */
  advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult>;
}

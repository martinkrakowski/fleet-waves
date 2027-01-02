/**
 * AdvanceLaneRunUseCase: the conductor's advance, one driver step of plan
 * §3.1. It loads the run, checks the caller's run lease, repairs a park the
 * record and the journal disagree on (K4-4a step 3), reads the journal-derived
 * and attempt-record facts, asks the pure decider (`nextLaneRunAction`) and
 * performs the record-only decisions: `enter`, `park`, `wait` and `done`.
 *
 * The facts that need the runner, the frozen manifest, reservations, costs or
 * seat selection are read in full (K4-4b), including the lane's end from the
 * runner through reconcile and the one `admit` call on the decider's wait for
 * admission, never while halted. Three acts are performed here (K4-5): `act
 * prepare` (a fresh round-0 attempt on the selected first-pass seat, the seat
 * pivot), `act dispatch` (through `DispatchAttemptPort`, with the pivot's
 * conductor seat override) and the G4e `cancel` (through
 * `CancelPreparedAttemptPort`). Each writes its keyed intent first, performs
 * the one action, saves the record it needs, then appends the result entry;
 * both acting steps re-check the cost ceiling before writing anything. The
 * acts `stop`, `collect` and `gate` are performed here too (K4-6): stop
 * handles a timeout and a forced run stop through `StopAttemptPort` mapped by
 * the plan's §3.8 table, collect runs the edit-only commit step first for an
 * agy attempt then collects through `CollectAttemptArtifactsPort`, and gate
 * reads the typed verdict from `EvaluateAttemptGatePort`. The `reconcile`
 * decisions are performed here too (K4-7, §3.5): an intent without a result
 * is reconciled, never repeated. Prepare and dispatch are one-way, so their
 * reconcile only reads and records — a dispatch reads the attempt record,
 * then the runner by worktree, and an idle worktree under an untouched
 * record is `not-started` with the attempt cancelled so its key is never
 * re-sent; a stop reads the record; collect and gate, which are not
 * one-way, are completed. The G4j force reconcile (a fresh
 * `…/reconcile/<seat>` key) moves a prepared attempt to reconciling so it
 * can be stopped; any other step stays `not-built` and writes nothing.
 *
 * The acts live in `advance-lane-run/` (step-context, frozen-manifest,
 * prepare-dispatch, stop-cancel, collect-gate, reconcile, facts); the
 * class keeps the decision switch. A new act gets its own module here and
 * one branch in `performDecision`.
 */

import type { ParkCausesReader } from '../../domain/park-causes.js';
import type {
  AdvanceLaneRunPort,
  AdvanceLaneRunRefusal,
  AdvanceLaneRunRequest,
  AdvanceLaneRunResult,
} from '../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRunAdmissionPort } from '../ports/out/LaneRunAdmissionPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRepositoryPort } from '../ports/out/LaneRepositoryPort.out-port.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';
import { SeatBarUnreadableError } from './free-seat-eligibility.js';
import type { FreeSeatBarResolver, SeatBarRole } from './free-seat-eligibility.js';
import type { BudgetRestingResolver } from './budget-preference.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import type { ReconcileAttemptPort } from '../ports/in/ReconcileAttemptPort.in-port.js';
import type { ReconcileAttemptDependencies } from './ReconcileAttemptUseCase.use-case.js';
import type { DispatchAttemptPort } from '../ports/in/DispatchAttemptPort.in-port.js';
import type { CancelPreparedAttemptPort } from '../ports/in/CancelPreparedAttemptPort.in-port.js';
import type { StopAttemptPort } from '../ports/in/StopAttemptPort.in-port.js';
import type { ExecuteAuthorizedForgeActionPort } from '../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { CollectAttemptArtifactsPort } from '../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { CommitEditOnlyAttemptPort } from '../ports/in/CommitEditOnlyAttemptPort.in-port.js';
import type { EvaluateAttemptGatePort } from '../ports/in/EvaluateAttemptGatePort.in-port.js';
import type { ReceiptCarryEvidencePort } from '../ports/out/ReceiptCarryEvidencePort.out-port.js';
import type { EvidenceArchivePort, ReviewEmbedLimits } from '@fleet/evidence-and-acceptance';
import type { AttemptDiffFactsPort } from '../ports/out/AttemptDiffFactsPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
import type { ConductorForgeGrantPort } from '../ports/out/ConductorForgeGrantPort.out-port.js';
import type { ReviewJobPort } from '../ports/out/ReviewJobPort.out-port.js';
import type { ReviewRequestPort } from '../ports/out/ReviewRequestPort.out-port.js';
import type { PrepareFixAttemptPort } from '../ports/in/PrepareFixAttemptPort.in-port.js';
import type { PrepareBriefPackagePort } from '../ports/in/PrepareBriefPackagePort.in-port.js';
import type { ReviewAssessmentPort } from '../ports/out/ReviewAssessmentPort.out-port.js';
import type { AcceptanceAssessmentPort } from '../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { CiFailureDetailsPort } from '../ports/out/CiFailureDetailsPort.out-port.js';
import type { CiStatePort, ReadHeadCiStateRequest } from '../ports/out/CiStatePort.out-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type { ForgeAncestryPort } from '../ports/out/ForgeAncestryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { EnqueueMergePort } from '../ports/in/EnqueueMergePort.in-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { LaneRunParkNoticePort } from '../ports/out/LaneRunParkNoticePort.out-port.js';
import type { GateReceiptPort } from '../ports/out/GateReceiptPort.out-port.js';
import type { GateFailingFilePort } from '../ports/out/GateFailingFilePort.out-port.js';
import type { GatePredicateResult } from '../ports/out/GatePredicatePort.out-port.js';
import type { SameModelFamily } from '../../domain/seat-selection.js';
import type { PremergeMode } from '../../domain/lane-run-transitions.js';
import { checkLeaseHeld } from '../../domain/lane-run-lease.js';
import type { LeaseRefusal } from '../../domain/lane-run-lease.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { SavedEditsSteps } from './advance-lane-run/take-edits-out.js';
import type { MergeTrainPartnerOptions } from './advance-lane-run/merge-train-partner.js';
import { laneRunParkedConductCount } from '../../domain/lane-run-step-facts.js';
import { isCalendarDateTime } from '../../domain/plain-record-reads.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunDecision, LaneRunFacts } from '../../domain/lane-run-decider.js';
import { nextLaneRunAction, nextLaneRunActionUnderCreditHold } from '../../domain/lane-run-decider.js';
import { holdNewModelWork } from '../../domain/new-model-work-hold.js';
import { ciUnreadableExhausted } from '../../domain/lane-run-records.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './advance-lane-run/step-context.js';
import { OUTSIDE_OWNED_REPLACED_PARKS, outsideOwnedGateOf, parkFailingOutsideOwned } from './advance-lane-run/outside-owned.js';
import {
  appendConduct,
  performEnter,
  performPark,
  trackCiUnreadable,
  raiseParkNotice,
  recordAutoParkLabel,
  refusedResult,
  saveOrRefuse,
  tryEscalatePark,
} from './advance-lane-run/step-context.js';
import {
  performDispatch,
  performPrepare,
} from './advance-lane-run/prepare-dispatch.js';
import { abandonAmbiguousIntentForStop, performAbandonGate, performCancel, performStop } from './advance-lane-run/stop-cancel.js';
import { finishCollectSizeDecision, performCollect, performGate } from './advance-lane-run/collect-gate.js';
import { performReceive } from './advance-lane-run/receive.js';
import { performReconcile } from './advance-lane-run/reconcile.js';
import { parkOnProductChange, performReview, reconcileReview, startCodeReviewBesideBriefCheck, startTestsOnlyRound } from './advance-lane-run/review-fix.js';
import { performAccept, performOpenPr, performPush } from './advance-lane-run/merge.js';
import { dropHeldMergeEntryForForceStop, performMergeEnqueue } from './advance-lane-run/merge-enqueue.js';
import { performCiFailure, performPremerge } from './advance-lane-run/premerge.js';
import { gatherFacts, performAdmissionWait, worktreeCleanOf } from './advance-lane-run/facts.js';
import { conductedRunnerOf } from './advance-lane-run/conducted-host.js';
import { latestKeyResultIsUncertain } from './advance-lane-run/uncertain-guard.js';
import type { IsProxy } from '@fleet/shared';

/**
 * GT2b: one targeted rerun of the test files a conducted gate failed on
 * outside the owned paths (or quarantined), resuming the commands the gate
 * skipped. Contract:
 * - idempotent per `gateKey`: a second call with the same `gateKey` (an act and
 *   a later reconcile of the same gate) returns the first stored outcome and
 *   re-runs no command;
 * - on `passed`, the host leaves a stored passing gate run for the same
 *   `gateKey` (attempt and candidate head), so a later `accept` re-reading the
 *   stored latest gate run sees a pass; `results` is the full ordered predicate
 *   list (commit, diff-check, every command) with the rerun's verdicts;
 * - `unknown` covers a timeout or any answer the host cannot prove; it is never
 *   a pass. A thrown error is treated the same way.
 * Wiring `targetedGateRerun` into the `apps/cli` composition is a later unit.
 */
export interface TargetedGateRerunRequest {
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly gateKey: string;
  /** Repo-relative test files to rerun, deduplicated, in first-seen order. */
  readonly failingFiles: readonly string[];
  /** Commands the gate skipped, to resume after the targeted files pass. */
  readonly skippedCommands: readonly GatePredicateResult[];
}

export type TargetedGateRerunResult =
  | { readonly verdict: 'passed'; readonly results: readonly GatePredicateResult[] }
  | { readonly verdict: 'failed'; readonly results?: readonly GatePredicateResult[] }
  | { readonly verdict: 'unknown' };

export interface TargetedGateRerunPort {
  targetedGateRerun(request: TargetedGateRerunRequest): Promise<TargetedGateRerunResult>;
}

/**
 * Runs the failing test files on the commit of the base and on the head, on the attempt's recorded host. Asked again
 * with the same values while it answers `pending`, it starts nothing new.
 */
export interface FailingTestsOnBaseRequest {
  readonly attemptId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  /** Repo-relative test files to run, each once. */
  readonly failingFiles: readonly string[];
}

export interface FailingTestsOnBaseFile {
  readonly file: string;
  /** Every failing test name on that side; null when it gave no list (the file does not load, or the run was stopped). */
  readonly onBase: readonly string[] | null | 'absent';
  readonly onHead: readonly string[] | null;
}

export type FailingTestsOnBaseResult =
  | { readonly state: 'pending' }
  | { readonly state: 'judged'; readonly files: readonly FailingTestsOnBaseFile[] }
  | { readonly state: 'unknown' };

export interface FailingTestsOnBasePort {
  failingTestsOnBase(request: FailingTestsOnBaseRequest): Promise<FailingTestsOnBaseResult>;
}

export interface AdvanceLaneRunDependencies {
  /** Reads a park's causes from the run's journal for the notice; optional so unwired callers keep today's notice (no causes). */
  readonly parkCauses?: ParkCausesReader;
  readonly runRepo: LaneRunRepositoryPort;
  readonly runJournal: LaneRunJournalPort;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations' | 'listJournalEntriesForAttempt'> &
    {
      /**
       * GB3: the recovery intent and its completing entry are journaled through
       * this method. Absent (a fake without it), recovery is unwired and keeps
       * today's park.
       */
      readonly appendJournalEntry?: ExecutionJournalPort['appendJournalEntry'];
    };
  readonly artifactPort: Pick<AttemptArtifactPort, 'readBriefManifest' | 'verifyArtifactManifest' | 'readBriefFile' | 'readChangedPaths' | 'readChangedLineRanges' | 'readTrackedPaths' | 'readFileLineCount'>;
  /**
   * Digest used to verify a prior attempt's frozen brief prose against its
   * manifest when filling a fix handover (KF-21b); default
   * `simpleDeterministicHexDigest` so existing callers keep working.
   */
  readonly computeDigest?: (content: string) => string;
  readonly reconcileAttempt: ReconcileAttemptPort;
  /**
   * Reads the late result of the start of a `reconciling` attempt without a session; a definite one is reconciled in
   * the same pass. Absent, throwing or without a definite result → the run waits as before.
   */
  readonly readLateStart?: ReconcileAttemptDependencies['readLateStart'];
  readonly admission: LaneRunAdmissionPort;
  /** A fresh ULID per call (journal entry ids, attempt ids). */
  readonly newUlid: () => string;
  /** policy.conductor.stopGraceMinutes (D12); default 45. */
  readonly stopGraceMinutes?: number;
  /** CB42: policy.conductor.fixNoProgressCapMinutes; default 25. */
  readonly fixNoProgressCapMinutes?: number;
  /** policy.conductor.reviewSeatUnavailableWindowMinutes (CB43); default 120. */
  readonly reviewSeatUnavailableWindowMinutes?: number;
  /**
   * `policy.conductor.codeReviewBesideBriefCheck`: when `true`, a head's code review runs in the step that got
   * its brief-check verdict. Absent or `false`: it runs from its own state, only after a passed brief check.
   * With `detachedReviews` it starts while the brief check's job still runs.
   */
  readonly codeReviewBesideBriefCheck?: boolean;
  /**
   * `policy.conductor.convergingReviews`: `true` lets a code review after a fix round keep new findings on lines the
   * fix did not touch for later. Absent or `false`: every review is asked and judged without that rule.
   */
  readonly convergingReviews?: boolean;
  /** Waits for the second review's session start; absent → a real timer. Tests inject a fake. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** policy.perLaneCostCeiling; absent = no ceiling. */
  readonly perLaneCostCeiling?: number;
  /** Dispatch a prepared attempt (K4-5); absent → `not-wired dispatch`. */
  readonly dispatchAttempt?: DispatchAttemptPort;
  /** The record-only cancel of a never-dispatched attempt (K4-1, K4-5); absent → `not-wired stop`. */
  readonly cancelPreparedAttempt?: CancelPreparedAttemptPort;
  /**
   * GB3: save a refused dispatch's uncommitted worktree edits as a patch
   * outside the worktree and take them out with it (needs `savedEdits` too);
   * absent → today's park (the recovery is never attempted).
   */
  readonly worktreeRecovery?: Pick<WorkspacePort, 'preserveWorktreeEdits'> &
    Partial<Pick<WorkspacePort, 'resetWorktreeToHead' | 'removeUntrackedFiles' | 'verifySavedPatchExact'>>;
  /** Takes a saved patch's edits out of a worktree again; absent → the edits stay. */
  readonly savedEdits?: SavedEditsSteps;
  /**
   * The size of a collected head's review diff. With `reviewEmbedLimits` it lets the collect step
   * park a head that a required reviewer role cannot take; absent → no check.
   */
  readonly attemptDiffFacts?: AttemptDiffFactsPort;
  /**
   * `policy.conductor.maxDiffLines`: changed lines a collected head's diff may have; a head past it
   * parks `diff-too-large` right after collect. Absent or invalid → 1500.
   */
  readonly maxDiffLines?: number;
  /**
   * `policy.conductor.maxDiffFiles`: changed files a collected head's diff may touch; a head past it
   * parks `diff-too-large` right after collect. Absent or invalid → 30.
   */
  readonly maxDiffFiles?: number;
  /**
   * What each required reviewer role's seats can embed in a review prompt, built from the
   * installation's seats and chains; absent → no check (today's behaviour).
   */
  readonly reviewEmbedLimits?: ReviewEmbedLimits;
  /** Stop a running attempt (K4-6); absent → `not-wired stop`. */
  readonly stopAttempt?: StopAttemptPort;
  /** Collect an ended attempt's artifacts (K4-6); absent → `not-wired collect`. */
  readonly collectAttemptArtifacts?: CollectAttemptArtifactsPort;
  /** The edit-only commit step (AG-4), run first at collect for an agy attempt (K4-6); absent → `not-wired collect` only for agy. */
  readonly commitEditOnlyAttempt?: CommitEditOnlyAttemptPort;
  /** The frozen gate verdict (K4-2, K4-6); absent → `not-wired gate`. */
  readonly evaluateAttemptGate?: EvaluateAttemptGatePort;
  /**
   * Two-phase gate (GATEPHASE): when `true` the gate step asks for the fast phase and the accept step runs the
   * slow phase. Absent or `false`: the gate runs whole and the accept step never asks for a second phase.
   */
  readonly gatePhases?: boolean;
  /**
   * With `gatePhases`: a run of this platform's own repository whose first gate starts now takes the test suites from
   * CI's `gate` on its pull request instead of running them on the lane host. The run's first gate intent records the
   * choice, so a later change of this value never moves a started run. Absent or `false`: today's order.
   */
  readonly slowSuitesInCi?: boolean;
  /** Open a lane pull request as a merge train candidate when a partner is in sight; absent → never. */
  readonly mergeTrainPartner?: MergeTrainPartnerOptions;
  /** The conductor's review request (K5); absent → `not-wired`. */
  readonly reviewRequest?: ReviewRequestPort;
  /** Open the evidence assessment before a review (K5); absent → `not-wired`. */
  readonly reviewAssessment?: ReviewAssessmentPort;
  /** Model-family comparison for review seat selection (K5); absent → reviewSeat `{ ok: false }`. */
  readonly sameModelFamily?: SameModelFamily;
  /** Read the work order for its project id (K5); absent → `not-wired`. */
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  /** KF-36a: release the work order when the run ends; absent → the work order is left as it is. */
  readonly workOrderRelease?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'saveWorkOrder'>;
  /** K5-5: prepares a fix-round attempt from numbered findings (plan §3.3 Fix row). */
  readonly prepareFixAttempt?: PrepareFixAttemptPort;
  /** KF-6: places the fix round's brief package from the prior attempt's frozen manifest before dispatch. */
  readonly prepareBrief?: PrepareBriefPackagePort;
  /**
   * Resolve the runner that addresses a host for the dispatch reconcile's
   * worktree read (K4-7); absent → a dispatch reconcile that needs the
   * worktree read records `ambiguous` / `worktree-unknown`.
   */
  readonly runnerForAttempt?: RunnerForAttemptPort;
  /** The installation schema version the dispatching root runs under (H9a2). */
  readonly installationSchemaVersion?: number;
  /** Assess the candidate head's acceptance (K6-5); absent → `not-wired accept`. */
  readonly acceptanceAssessment?: AcceptanceAssessmentPort;
  /** Read the CI state of one exact head (K6-5); absent → the facts keep `ci: 'unknown'`. */
  readonly ciState?: CiStatePort;
  /** Read one pull request's state, read-only (K6-5); absent → the facts keep `pr: null`. */
  readonly forgeRead?: ForgeReadPort;
  /** Issue the conductor's own forge push grants under `policy:conductor@<rev>` (K6-6); absent → `not-wired`. */
  readonly conductorForgeGrant?: ConductorForgeGrantPort;
  /** Execute an authorized forge action under a conductor grant (K6-6); absent → `not-wired`. */
  readonly executeForgeAction?: ExecuteAuthorizedForgeActionPort;
  /** KS7b: enqueue the accepted head on the daemon's merge queue; absent → `not-wired merge-enqueue`. */
  readonly enqueueMerge?: EnqueueMergePort;
  /**
   * KS7b: read ALL the merge queue's entries, terminal ones included (the in-port's list shows only live
   * entries, and a merged or dropped entry is exactly what the run must read), read-only; absent →
   * `not-wired merge-enqueue`. A force stop drops the run's live entry through `dropMergeEntry`;
   * without it a force stop with a live entry waits.
   */
  readonly mergeQueue?: Pick<MergeQueueRepositoryPort, 'listMergeEntries'> &
    Partial<Pick<MergeQueueRepositoryPort, 'dropMergeEntry'>>;
  /** Where an `open-pr` settled by a forge read records the pull request's lane; absent → no link. */
  readonly lanePlanRepo?: LanePlanRepositoryPort;
  /** KS7b: the forge repository the queue keys its entries by; absent → `not-wired merge-enqueue`. */
  readonly forgeRepository?: { readonly owner: string; readonly repo: string };
  /** Raise one attention item / keyed owner question per park (K6-3/7); absent → parks raise nothing. */
  readonly parkNotice?: LaneRunParkNoticePort;
  /** Whether `policy.autoMerge` is enabled (K6-7); absent → the merge fact `policyGrant` is false. */
  readonly autoMergeEnabled?: boolean;
  /**
   * AP1: controls whether a verified released Tier 2 pre-merge receipt
   * auto-posts commit status `'success'` (`'auto-attest'`) or holds at
   * `'pending'` (`'human-gate'`). Defaults fail-closed to `'human-gate'` when
   * omitted or unknown.
   */
  readonly premergeMode?: PremergeMode;
  /** Answer whether a merged PR head contains the lane head (CT-2b); absent → `containsLaneHead` stays head equality. */
  readonly forgeAncestry?: ForgeAncestryPort;
  /** Record the conducted gate's verification receipts (KF-13a); absent → the gate records nothing. */
  readonly gateReceipts?: GateReceiptPort;
  /** PT1a: read the file the failing gate check named, to class a gate park; absent → a gate park classes `other`. */
  readonly gateFailingFile?: GateFailingFilePort;
  /**
   * GT2b: rerun only the unrelated failing test files of a conducted gate once
   * per gate key; absent → a failing gate keeps today's `gate-failed` path.
   * Wiring this into the `apps/cli` composition is a later unit (GT4), not this one.
   */
  readonly targetedGateRerun?: TargetedGateRerunPort;
  /**
   * BASE1b: resolve the forge tip of `main` so a gate that failed only outside the
   * owned paths while main moved parks `base-refresh-needed` instead of `gate-failed`;
   * absent (with `profileRead`) → the ordinary `gate-failed` path. Wiring this into
   * the `apps/cli` composition is a later unit (BASE1c), not this one.
   */
  readonly resolveBaseTip?: Pick<WorkspacePort, 'resolveBaseTip'>;
  /** BASE1b: the project profile read that names the clone to resolve the base tip against; absent → no refresh park. */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /**
   * When it is present together with `failingTestsOnBase`, a run whose slow checks failed only in tests that fail on
   * the base too is replayed onto a newer `main` once per round, and is checked and reviewed again; absent means off.
   */
  readonly acceptanceBaseUpdate?: Pick<WorkspacePort, 'refreshFromMain' | 'resolveBaseTip'>;
  /**
   * Tells `acceptanceBaseUpdate` whether the unit broke the failing tests; it also tells the park for failing tests
   * outside the unit whether the unit broke them. Absent means off.
   */
  readonly failingTestsOnBase?: FailingTestsOnBasePort;
  /**
   * When it is present, a run that is about to be accepted and conflicts with `main` only in generated lists is
   * replayed onto `main` once per round and is checked and reviewed again; absent means off.
   */
  readonly listConflictUpdate?: Pick<WorkspacePort, 'readMainConflict' | 'refreshFromMain'>;
  /**
   * When it is present, the brief of a fix round that a CI failure opened names the merged tree the checks ran on;
   * absent means off. The brief only gains a section: no tree, head or base changes.
   */
  readonly pullRequestMerge?: Pick<WorkspacePort, 'readPullRequestMerge'>;
  /**
   * CB17: the free seat ids the run's project may not use (`allowFreeSeats` is not true). The seat
   * fact, the escalation seat and the next-seat advance skip them as they skip an unhealthy seat.
   * Absent: nothing is barred here and the dispatch check is the only guard.
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
  /**
   * The seats over their daily request budget. Soft: a derived implementer seat passes over them
   * while another allowed seat exists and uses them when none does. Absent: no seat rests for budget.
   */
  readonly budgetResting?: BudgetRestingResolver;
  /** A role's chain and the seats of it the installation has turned off at `nowIso`. */
  readonly turnedOffSeats?: (
    role: SeatBarRole,
    nowIso: string,
  ) => { readonly off: readonly string[]; readonly unreadable?: true };
  /**
   * AB-CB17B (fix): the trusted Proxy detector the gate-infrastructure
   * classifier requires (production: `types.isProxy` from `node:util`,
   * injected from the composition root — the domain layer refuses node
   * builtins). Absent → every gate-failure read fails closed to the
   * ordinary `gate-failed` path, never to a `gate-infrastructure` park.
   */
  readonly isProxy?: IsProxy;
  /**
   * GD1: read a fix attempt's worktree clean/dirty state (read-only) so a
   * clean gate-driven fix round may be re-gated once; absent → the fix round
   * is never clean and keeps today's `fix-no-progress` park. The ancestry
   * probe tells whether a stopped seat left a new commit; absent → the
   * next seat is prepared.
   */
  readonly worktreeInspect?: Pick<WorkspacePort, 'inspectWorktree' | 'isStrictDescendant'>;
  /**
   * Compares a round's head with the head the run last published and rebuilds an amended commit on it;
   * absent → a round of a run that has published is not collected.
   */
  readonly publishedHead?: Pick<WorkspacePort, 'keepPublishedHead'>;
  /**
   * Receives the collected head of a lane repository of its own into the project's clone (with `worktreeInspect`,
   * `workOrderRepo` and `profileRead`); absent → such a run goes no further than its collection.
   */
  readonly laneRepository?: Pick<LaneRepositoryPort, 'receiveLaneCommit' | 'readLaneFolder'>;
  /**
   * GD2: the evidence archive a fix handover reads a failed gate's archived
   * output tail from (read-only); absent → the handover renders without the
   * tail and keeps the predicate name and exit code.
   */
  readonly evidenceArchive?: EvidenceArchivePort;
  /**
   * U6: the git evidence that lets a Tier 2 premerge release carry across a
   * base-merge head move (read-only bare mirror); absent → such a move keeps
   * waiting `premerge-pending`, as before.
   */
  readonly receiptCarryEvidence?: ReceiptCarryEvidencePort;
  /** U6: the 12-hex digest naming the bare mirror of the forge repository; absent → no carry. */
  readonly repositoryDigest?: string;
  /**
   * CB41: why a failed CI failed (quality-only or not) and the quality issues, read from the forge. Absent
   * → a CI failure after the review rounds are spent parks `ci-failed-no-rounds` as before.
   */
  readonly ciFailureDetails?: CiFailureDetailsPort;
  /**
   * `policy.conductor.attestAllowOldQualityFindings`: only when `true` may a premerge release carry to a head with a red
   * quality check whose findings are all on old lines, as for the owner attestation, and a signed-off head like that reach
   * the merge queue; absent → such a head parks or is dropped.
   */
  readonly attestAllowOldQualityFindings?: boolean;
  /**
   * The checks that must have passed, as the owner attestation reads them from the merge policy. Absent → a red
   * quality check never lets a premerge release carry to a new head.
   */
  readonly readCiRule?: () => Promise<NonNullable<ReadHeadCiStateRequest['attestation']>>;
  /** CB41: the CI-fix round budget (`policy.conductor.ciFixRounds`); absent → 1, 0 turns the round off. */
  readonly ciFixRounds?: number;
  /**
   * `policy.conductor.testsOnlyFixRound`: when `true`, a run whose rounds are spent gets one more round when only its
   * tests are criticised; absent or `false` parks it as before.
   */
  readonly testsOnlyFixRound?: boolean;
  /**
   * `policy.conductor.ciRerunFailedOnce`: when `true`, the failed jobs of a watched head's required workflow are
   * rerun once through `CiFailureDetailsPort` (`ciRerunFactOf` in `watching-ci`) while the CI fact reads pending.
   * Wired by `buildLiveConductorDriver`; absent or `false` leaves reruns off.
   */
  readonly ciRerunFailedOnce?: boolean;
  /** `policy.conductor.maxSeatParks`: after this many seat-unavailable parks a run escalates (owner question, no automatic resume); absent → 3. */
  readonly maxSeatParks?: number;
  /** `policy.conductor.detachedReviews`: `true` with `reviewJobs` wired runs each review as a detached job; else reviews run inline. */
  readonly detachedReviews?: boolean;
  /** Starts a detached review and reads its state; never its verdict, which is only the recorded receipt. */
  readonly reviewJobs?: ReviewJobPort;
}

/** The CI read the unreadable streak counts: in `merging`, that of the moved pull request head, which a readable one ends. */
function ciReadOf(
  decision: LaneRunDecision,
  facts: LaneRunFacts,
): { readonly state: LaneRunStateValue; readonly ci: string; readonly head12: string | null } {
  if (facts.state !== 'merging') {
    return facts;
  }
  const unreadable = decision.kind === 'wait' && decision.reason === 'quality-check-unreadable';
  return { state: 'watching-ci', ci: unreadable ? 'unknown' : 'passed', head12: facts.pr?.head12 ?? null };
}

/** The request shape the pure readers take for granted; anything else is a usage error. */
function requestShapeError(request: AdvanceLaneRunRequest): AdvanceLaneRunRefusal | null {
  try {
    // F96 (1): null, primitives, arrays and non-plain objects are typed
    // refusals, never throws; own data properties only, so a throwing or
    // accessor-shaped getter reads as absent.
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      return 'invalid-request';
    }
    const read = (key: string): unknown => Object.getOwnPropertyDescriptor(request, key)?.value;
    const runId = read('runId');
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return 'invalid-request';
    }
    // The port is reached from the CLI and the driver; a missing lease is refused, never thrown on.
    const lease: unknown = read('lease');
    if (typeof lease !== 'object' || lease === null || Array.isArray(lease)) {
      return 'invalid-request';
    }
    const readLease = (key: string): unknown => Object.getOwnPropertyDescriptor(lease, key)?.value;
    const holderId = readLease('holderId');
    if (typeof holderId !== 'string' || holderId.trim().length === 0) {
      return 'invalid-request';
    }
    const fence = readLease('fence');
    if (!Number.isSafeInteger(fence) || (fence as number) < 1) {
      return 'invalid-request';
    }
    const halted = read('halted');
    if (halted !== undefined && typeof halted !== 'boolean') {
      return 'invalid-request';
    }
    const creditHold = read('creditHold');
    if (creditHold !== undefined && typeof creditHold !== 'boolean') {
      return 'invalid-request';
    }
    const haltedNow = read('haltedNow');
    if (haltedNow !== undefined && typeof haltedNow !== 'function') {
      return 'invalid-request';
    }
    const newModelWorkHeld = read('newModelWorkHeld');
    if (newModelWorkHeld !== undefined && typeof newModelWorkHeld !== 'boolean') {
      return 'invalid-request';
    }
    const newModelWorkHeldNow = read('newModelWorkHeldNow');
    if (newModelWorkHeldNow !== undefined && typeof newModelWorkHeldNow !== 'function') {
      return 'invalid-request';
    }
    const currentNowIso = read('currentNowIso');
    if (currentNowIso !== undefined && typeof currentNowIso !== 'function') {
      return 'invalid-request';
    }
    const phantom = read('worktreePhantom');
    if (phantom !== undefined && typeof phantom !== 'boolean') {
      return 'invalid-request';
    }
    const nowIso = read('nowIso');
    if (typeof nowIso !== 'string' || !isCalendarDateTime(nowIso)) {
      return 'invalid-request';
    }
    return null;
  } catch {
    return 'invalid-request';
  }
}

/** `checkLeaseHeld`'s three outcomes mapped onto the advance refusals. */
function leaseRefusalOf(refusal: LeaseRefusal | null): AdvanceLaneRunRefusal | null {
  if (refusal === null) {
    return null;
  }
  if (refusal === 'lease-expired') {
    return 'lease-expired';
  }
  if (refusal === 'lease-not-held') {
    return 'lease-not-held';
  }
  return 'invalid-request';
}

export class AdvanceLaneRunUseCase implements AdvanceLaneRunPort {
  private readonly ctx: AdvanceStepContext;

  constructor(private readonly deps: AdvanceLaneRunDependencies) {
    this.ctx = { deps };
  }

  async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
    const invalid = requestShapeError(request);
    if (invalid !== null) {
      return { outcome: 'refused', reason: invalid };
    }
    // A run record that cannot be read leaves the run's facts unknown: the pass waits for them
    // instead of ending, so a stop that is pending still lands on a later pass.
    let record: LaneRunRecord | null;
    try {
      record = await this.deps.runRepo.get(request.runId);
    } catch {
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }
    if (record === null) {
      return { outcome: 'refused', reason: 'run-not-found' };
    }
    const leaseRefusal = leaseRefusalOf(
      checkLeaseHeld(record.lease, {
        holderId: request.lease.holderId,
        fence: request.lease.fence,
        nowIso: request.nowIso,
      }),
    );
    if (leaseRefusal !== null) {
      return { outcome: 'refused', reason: leaseRefusal };
    }

    // The same for the journal: an unreadable one never reads as "nothing is pending", and only this
    // run waits, not every run of the pass.
    let entries: Awaited<ReturnType<typeof this.deps.runJournal.listForRun>>;
    try {
      entries = await this.deps.runJournal.listForRun(request.runId);
    } catch {
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }
    const journalState = laneRunJournalState(entries, request.runId);
    const parkedConducts = laneRunParkedConductCount(entries, request.runId);

    // Park repair (K4-4a step 3): one write, then return `repaired`.
    if (record.parked !== null && journalState !== 'parked') {
      if (parkedConducts === record.parkCount - 1) {
        const appended = await appendConduct(this.ctx, request, 'parked');
        if (!appended.ok) {
          return refusedResult(appended);
        }
        // A crash before the park's label landed is repaired the same way (it never rewrites an existing label).
        await recordAutoParkLabel(this.ctx, request, record.parked.reason);
        // A crash before the notice landed is repaired here too: re-raise the
        // saved park's notice under its key before returning `repaired`.
        await raiseParkNotice(this.ctx,
          record,
          record.parked.reason,
          record.parked.qualifier,
          request,
        );
        return { outcome: 'repaired', state: 'parked' };
      }
      if (parkedConducts === record.parkCount) {
        const saved = await saveOrRefuse(this.ctx,
          { ...record, parked: null, revision: record.revision + 1 },
          request,
        );
        if (!saved.ok) {
          return { outcome: 'refused', reason: saved.reason };
        }
        return { outcome: 'repaired', state: journalState };
      }
    } else if (record.parked === null && journalState === 'parked') {
      // Never written by this use case; the owner reconciles it.
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }

    // With the seat catalogue unreadable, which seats are off is not known: wait, without parking.
    if (record.parked === null && this.ctx.deps.turnedOffSeats?.('implementer', request.nowIso).unreadable) {
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }

    // The pass's own time rides on the context of this advance, for the merged-list window and its memo.
    const passCtx: AdvanceStepContext & { readonly nowIso: string } = { ...this.ctx, nowIso: request.nowIso };
    let gathered: Awaited<ReturnType<typeof gatherFacts>>;
    try {
      gathered = await gatherFacts(passCtx, record, entries, request, journalState);
    } catch (error) {
      if (!(error instanceof SeatBarUnreadableError)) {
        throw error;
      }
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }
    let decisionRecord: LaneRunRecord = record;
    // A parked run with no saved question id raises its notice again under its
    // saved park key on every advance. For most owner-question reasons the id is
    // saved once the question lands, which turns this condition off. A
    // `one-way-door` park and an attention-only park never save one: the
    // idempotent re-raise answers `exists` and costs one call per advance.
    if (
      record.parked !== null &&
      journalState === 'parked' &&
      record.parked.questionId === null &&
      this.deps.parkNotice !== undefined
    ) {
      await raiseParkNotice(this.ctx,
        record,
        record.parked.reason,
        record.parked.qualifier,
        request,
      );
      // KF-9: the re-raise may have saved the question id at revision + 1; the
      // decision below must not save with the already-loaded record at the
      // stale revision or its write is refused once as `save-refused`. One
      // read, no other behaviour change; the same refusal as a vanished run
      // above.
      let fresh: LaneRunRecord | null;
      try {
        fresh = await this.deps.runRepo.get(request.runId);
      } catch {
        return { outcome: 'waiting', reason: 'facts-inconsistent' };
      }
      if (fresh === null) {
        return { outcome: 'refused', reason: 'run-not-found' };
      }
      decisionRecord = fresh;
    }
    const decideFreely = request.halted === true && request.creditHold === true
      ? nextLaneRunActionUnderCreditHold
      : nextLaneRunAction;
    const decide: typeof nextLaneRunAction = (...input) =>
      request.newModelWorkHeld === true ? holdNewModelWork(decideFreely(...input)) : decideFreely(...input);
    let decision = decide(decisionRecord, gathered.facts, request.nowIso);
    const abandoned = await abandonAmbiguousIntentForStop(this.ctx, decisionRecord, gathered, decision, request);
    if (abandoned.kind === 'refused') {
      return abandoned.result;
    }
    if (abandoned.kind === 'resolved') {
      gathered = abandoned.gathered;
      decision = decide(decisionRecord, gathered.facts, request.nowIso);
    }
    const sizePark = await finishCollectSizeDecision(this.ctx, decisionRecord, gathered, decision, entries, request);
    const earlyPark = sizePark ?? (await parkOnProductChange(this.ctx, decisionRecord, gathered, decision, entries, request));
    return earlyPark ?? this.performDecision(decisionRecord, gathered, decision, request, entries);
  }

  private async performDecision(
    recordIn: LaneRunRecord,
    gathered: GatheredLaneRunFacts,
    decision: LaneRunDecision,
    request: AdvanceLaneRunRequest,
    entries: readonly LaneRunJournalEntryRecord[],
  ): Promise<AdvanceLaneRunResult> {
    const facts = gathered.facts;
    // CB16: count this pass's `unknown` CI read (or clear the count on a known read) before acting.
    // A deciding park skips the count: the park itself clears it.
    // A pending `ci` intent reconciled while CI reads unknown is the same wait and counts (and parks) the same.
    const reconcilingUnknownCi =
      decision.kind === 'reconcile' && decision.step === 'ci' && facts.ci === 'unknown' && facts.state === 'watching-ci';
    if (reconcilingUnknownCi && ciUnreadableExhausted(recordIn, facts.head12, Date.parse(request.nowIso))) {
      return performPark(this.ctx, recordIn, 'ci-unreadable', null, facts.state, request);
    }
    const tracked = decision.kind === 'park'
      ? { ok: true as const, record: recordIn }
      : await trackCiUnreadable(
        this.ctx, recordIn, ciReadOf(decision, facts),
        reconcilingUnknownCi || (decision.kind === 'wait' && (decision.reason === 'ci-unknown' || decision.reason === 'quality-check-unreadable')),
        request,
      );
    if (!tracked.ok) {
      return tracked.result;
    }
    const record = tracked.record;
    if (decision.kind === 'done') {
      return { outcome: 'done' };
    }
    if (decision.kind === 'wait' && decision.reason === 'admission') {
      return performAdmissionWait(this.ctx, record, facts, gathered.latestAttempt, request);
    }
    if (decision.kind === 'wait' && decision.reason === 'lane-running' && gathered.deadlineUnknown) {
      return performPark(this.ctx, record, 'ambiguous', 'stop', facts.state, request);
    }
    // CE1w: a parked fix-no-progress run with tracked uncommitted edits
    // escalates once into fixing. Every refusal stays `waiting/parked`.
    if (decision.kind === 'wait' && decision.reason === 'parked') {
      return tryEscalatePark(this.ctx, record, gathered, request);
    }
    if (decision.kind === 'wait') {
      return { outcome: 'waiting', reason: decision.reason };
    }
    if (decision.kind === 'act') {
      // Q2a-2 act guard: an act on an attempt without a recorded host parks
      // `step-refused` with the step as qualifier — a missing host is never
      // read through the local executor. `prepare` creates the next attempt,
      // `stop` must always be possible, and `ci` (GB4) reads the forge, not
      // the attempt's host, so none of the three is parked.
      const latestAttempt = gathered.latestAttempt;
      if (
        latestAttempt !== null &&
        decision.step !== 'prepare' &&
        decision.step !== 'stop' &&
        decision.step !== 'ci' &&
        conductedRunnerOf(latestAttempt) === null
      ) {
        return performPark(this.ctx, record, 'step-refused', decision.step, facts.state, request);
      }
      if (decision.step === 'prepare') {
        return performPrepare(this.ctx, record, gathered, decision, request);
      }
      // UN2: a one-way forge step whose key family's latest result is
      // `uncertain` is never executed again, even when the decider asks for
      // it: the uncertainty forbids the retry, and the run parks for the
      // owner. A journal listing that cannot be read safely leaves the step's
      // state unestablishable — the step is parked there too, never executed
      // on a guess that no uncertain result exists. No acting port is called
      // and no new intent is appended in either case.
      if (decision.step === 'push' || decision.step === 'merge-enqueue' || decision.step === 'premerge') {
        if ((await latestKeyResultIsUncertain(this.ctx, decision.key)) !== 'clear') {
          return performPark(this.ctx, record, 'step-refused', decision.step, facts.state, request);
        }
      }
      if (decision.step === 'dispatch') {
        return performDispatch(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'accept') {
        return performAccept(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'open-pr') {
        return performOpenPr(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'push') {
        return performPush(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'merge-enqueue') {
        return performMergeEnqueue(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'premerge') {
        return performPremerge(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'ci') {
        return performCiFailure(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'stop') {
        return performStop(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'collect') {
        return performCollect(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'receive') {
        return performReceive(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'gate') {
        return performGate(this.ctx, record, gathered, decision, request);
      }
      if (decision.step === 'brief-check' || decision.step === 'code-review' || decision.step === 'pre-merge') {
        const reviewed = await performReview(this.ctx, record, gathered, decision, request);
        // A passed brief check needs no early start: the run enters `code-review` next. A detached one is still running.
        const failed = reviewed.outcome === 'acted' && reviewed.reasonCode === 'review-failed';
        const running = reviewed.outcome === 'waiting' && reviewed.reason === 'review-pending';
        if (facts.state === 'brief-check' && decision.step === 'brief-check' && (failed || running)) {
          await startCodeReviewBesideBriefCheck(this.ctx, record, gathered, request, reviewed);
        }
        return reviewed;
      }
      return { outcome: 'not-built', decision: 'act', step: decision.step };
    }
    if (decision.kind === 'reconcile') {
      if (decision.step === 'pre-merge') {
        return reconcileReview(this.ctx, record, gathered, decision, request);
      }
      return performReconcile(this.ctx, record, gathered, decision, request);
    }
    if (decision.kind === 'abandon-gate') {
      return performAbandonGate(this.ctx, decision, request);
    }
    if (decision.kind === 'cancel') {
      return performCancel(this.ctx, decision, request);
    }
    if (decision.kind === 'enter') {
      if (decision.to === 'stopped' && facts.stopMode === 'force' && facts.mergeEnqueue === 'held') {
        const blocked = await dropHeldMergeEntryForForceStop(this.ctx, record, gathered, request);
        if (blocked !== null) {
          return blocked;
        }
      }
      return performEnter(this.ctx, record, facts.state, decision.to, request, decision.detail);
    }
    const testsOnly = await startTestsOnlyRound(this.ctx, record, gathered, decision, entries, request);
    if (testsOnly !== null) {
      return testsOnly;
    }
    // The one round for unowned failing tests ended without clearing them: the park names them.
    // Uncommitted files, or a worktree that could not be inspected, keep the park's own reason.
    if (
      OUTSIDE_OWNED_REPLACED_PARKS.includes(decision.reason) &&
      gathered.latestAttempt !== null &&
      (await worktreeCleanOf(this.ctx, gathered.latestAttempt))
    ) {
      const outside = await outsideOwnedGateOf(this.ctx, record, gathered.latestAttempt, gathered.attemptRecords);
      const unrelated = await parkFailingOutsideOwned(this.ctx, record, outside, decision.parkedFrom, request);
      if (unrelated !== null) {
        return unrelated;
      }
    }
    return performPark(this.ctx, record, decision.reason, decision.qualifier, decision.parkedFrom, request, decision.detail);
  }

}

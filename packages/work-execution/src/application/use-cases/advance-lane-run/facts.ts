/** The facts readers and admission hook of AdvanceLaneRunUseCase (AL-2). */
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { parseSeatTool, type AttemptRecord } from '../../../domain/execution-records.js';
import type { ArtifactManifestVerdict } from '../../../domain/artifact-manifest.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import {
  laneRunJournalPendingIntent,
  laneRunJournalStopFacts,
} from '../../../domain/lane-run-journal.js';
import {
  laneRunAttemptDispatchResult,
  laneRunAttemptPlacement,
  laneRunCiFailureRecorded,
  laneRunCiFixRoundsUsed,
  laneRunCollectRefusalNormalized,
  laneRunDispatchedAtIso,
  laneRunGateCongestion,
  laneRunGateFailed,
  laneRunGateFact,
  laneRunGateLatestRound,
  laneRunGateUnknown,
  laneRunPushRetry,
  laneRunFixRoundGateDriven,
  laneRunMergeEnqueueFact,
  laneRunPremergePost,
  laneRunPrepareRefusedAtRound,
  laneRunRecordedSeatAdvance,
  laneRunRefusedStep,
  laneRunSeatEscalated,
  laneRunStopsIssued,
  laneRunTimedOut,
} from '../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey, head12Of } from '../../../domain/lane-run-keys.js';
import { readBoundedDenseArray, readDataProperty } from '../../../domain/plain-record-reads.js';
import { DEFAULT_CI_FIX_ROUNDS, LANE_RUN_MAX_ROUND, type LaneRunRecord } from '../../../domain/lane-run-records.js';
import type {
  LaneRunAttemptFact,
  LaneRunFacts,
  LaneRunSeatFact,
} from '../../../domain/lane-run-decider.js';
import { laneRunAttemptPhaseOf } from '../../../domain/lane-run-decider.js';
import { implementerRoleFor } from '../../../domain/lane-run-transitions.js';
import { stopReasonOf, type SameModelFamily } from '../../../domain/seat-selection.js';
import { fixRoundSpentOf, noOpFixSeatIndexesOf, runSeatPlanOf, selectImplementerSeatFromLane } from '../gather-seat-selection-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, performPark } from './step-context.js';
import { conductorTimeLimitSeconds, manifestTimeLimitSeconds, readVerifiedFrozenManifest } from './frozen-manifest.js';
import { conductedRunnerOf } from './conducted-host.js';
import { reviewFactsOf } from './review-fix.js';
import { acceptanceFactsOf } from './merge.js';
import { premergeCarryFactsOf } from './carry.js';
import { runAssignmentOfManifest, type RunAssignment } from './prepare-dispatch.js';
import { fixSeatExpressible } from '../../../domain/fix-seat-expressibility.js';
import type { IsProxy } from '@fleet/shared';

export type { RunAssignment } from './prepare-dispatch.js';

/** The manifest verdict of a collected attempt: the port's outcome, `missing` when absent or unreadable. */
export async function manifestVerdictOf(
  latest: AttemptRecord,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'],
): Promise<Extract<ArtifactManifestVerdict, { readonly outcome: 'sealed' | 'missing' | 'mismatch' }>['outcome']> {
  // Called on the port, never copied off it: an adapter method reads `this` (KF-11).
  if (artifactPort.verifyArtifactManifest === undefined) {
    return 'missing';
  }
  // Q2a-2: a conducted attempt's read goes through its recorded host or is not
  // made; a missing host never falls back to the local executor.
  const recordedHost = conductedRunnerOf(latest);
  if (recordedHost === null) {
    return 'missing';
  }
  try {
    const verdict = await artifactPort.verifyArtifactManifest({
      attemptId: latest.id,
      worktreePath: latest.worktreePath,
      recordedHost,
      manifestPath: latest.artifacts?.manifestPath,
      expectedManifestSha256: latest.artifacts?.manifestSha256,
    });
    return verdict.outcome;
  } catch {
    return 'missing';
  }
}

/** CB42: the default no-progress cap for a running fix attempt, in minutes. */
export const FIX_NO_PROGRESS_CAP_DEFAULT_MINUTES = 25;

// A commit id is 40 lowercase hex (SHA-1) or 64 (SHA-256); the start head and the checked-out head must be
// equal strings, so ids of different lengths never read as the same commit.
const NO_PROGRESS_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * CB42: whether a running FIX attempt has run past the no-progress cap with no new
 * commit. True only when the cap has elapsed since the dispatch anchor AND the worktree's
 * checked-out commit provably equals the head the fix started from (the prior attempt's
 * collected head). Every unknown (no anchor, no prior head, an unwired inspect port, a
 * missing recorded host, a throw, a malformed commit) reads false, so a seat is never
 * ended on a guess. At most one worktree read, made only once the cap has elapsed.
 */
export async function fixAttemptNoProgress(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  prior: AttemptRecord | null,
  anchorMs: number | null,
  nowIso: string,
): Promise<boolean> {
  if (latest.seatSelection?.role !== 'fix' || anchorMs === null || prior === null) {
    return false;
  }
  const capMinutes = ctx.deps.fixNoProgressCapMinutes ?? FIX_NO_PROGRESS_CAP_DEFAULT_MINUTES;
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs) || !Number.isFinite(capMinutes) || capMinutes <= 0 || nowMs < anchorMs + capMinutes * 60_000) {
    return false;
  }
  const startHead = prior.artifacts?.headCommit;
  const port = ctx.deps.worktreeInspect;
  const recordedHost = conductedRunnerOf(latest);
  if (typeof startHead !== 'string' || !NO_PROGRESS_HEAD_PATTERN.test(startHead) || port?.inspectWorktree === undefined || recordedHost === null) {
    return false;
  }
  try {
    const inspection: unknown = await port.inspectWorktree({
      worktreePath: latest.worktreePath,
      baseCommit: latest.baseCommit,
      expectedArtifactPaths: [],
      recordedHost,
    });
    if (typeof inspection !== 'object' || inspection === null) {
      return false;
    }
    const isProxy = ctx.deps.isProxy ?? (() => false);
    const checkedOutRead = readDataProperty(inspection, 'checkedOutCommit', isProxy);
    const checkedOut = checkedOutRead.ok && checkedOutRead.found ? checkedOutRead.value : undefined;
    const dirty = (key: string): number | null => {
      const prop = readDataProperty(inspection, key, isProxy);
      if (!prop.ok || !prop.found) {
        return null;
      }
      const list = readBoundedDenseArray(prop.value, 4096);
      return list === null ? null : list.array.length;
    };
    // Progress is a moved HEAD OR any uncommitted work: an edit-only seat never commits (the
    // conductor commits at collect), so a worktree with tracked or untracked changes is working.
    // Only a clean tree at the start head reads as no progress; an unreadable list reads unknown.
    const tracked = dirty('uncommittedPaths');
    const untracked = dirty('untrackedPaths');
    return (
      typeof checkedOut === 'string' && NO_PROGRESS_HEAD_PATTERN.test(checkedOut) && checkedOut === startHead &&
      tracked === 0 && untracked === 0
    );
  } catch {
    return false;
  }
}

/**
 * CB42: whether a STOPPED fix attempt had made no progress (restart-safe: derived from the
 * journal and the worktree alone, so a crash between the stop and its result, or a replayed
 * reconcile, still records `seat-no-progress`). The anchor is the attempt's dispatch time, else
 * its creation time; the cap read is the same `fixAttemptNoProgress` the running check uses,
 * evaluated at `nowIso`, which is never earlier than the stop.
 */
export async function stoppedFixAttemptNoProgress(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  runId: string,
  nowIso: string,
): Promise<boolean> {
  const latest = gathered.latestAttempt;
  if (latest === null || latest.priorAttemptId === null) {
    return false;
  }
  const entries = await ctx.deps.runJournal.listForRun(runId);
  const dispatchedAt = laneRunDispatchedAtIso(entries, runId, latest.id);
  const anchor = dispatchedAt !== null && Number.isFinite(Date.parse(dispatchedAt)) ? dispatchedAt : latest.createdAtIso;
  const anchorMs = typeof anchor === 'string' && anchor !== '' ? Date.parse(anchor) : Number.NaN;
  const prior = gathered.attemptRecords.find((candidate) => candidate?.id === latest.priorAttemptId) ?? null;
  return fixAttemptNoProgress(ctx, latest, prior, Number.isFinite(anchorMs) ? anchorMs : null, nowIso);
}

/** The collection fact of a collected attempt with artifacts; null before collection. */
export async function collectionFactOf(
  latest: AttemptRecord,
  prior: AttemptRecord | null,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'] | null,
): Promise<LaneRunAttemptFact['collection']> {
  if (latest.state !== 'collected' || latest.artifacts === null) {
    return null;
  }
  return {
    commits: latest.artifacts.commitsSinceBase.length,
    // PF8: a null port skips the remote verify (parked run, no pending intent):
    // the verdict reads `missing`, which no parked-state rule consults.
    manifest: artifactPort === null ? 'missing' : await manifestVerdictOf(latest, artifactPort),
    // A fix attempt collected at its prior's head made no change: never park on a guess,
    // so a missing prior (null) reads false.
    headUnchanged:
      latest.kind === 'fix' &&
      prior !== null &&
      prior.artifacts !== null &&
      prior.artifacts.headCommit === latest.artifacts.headCommit,
  };
}

/** The decider's attempt fact of the run's latest attempt (a burned ordinal reads `cancelled`). */
export async function attemptFactOf(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latestId: string,
  latest: AttemptRecord | null,
  prior: AttemptRecord | null,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'] | null,
  deadlineIso: string | null,
): Promise<LaneRunAttemptFact> {
  const placement = laneRunAttemptPlacement(entries, record.runId, latestId);
  if (latest === null) {
    return {
      attemptId: latestId,
      round: placement?.round ?? record.round,
      seatIndex: placement?.seatIndex ?? 0,
      phase: 'cancelled',
      stopReason: 'none',
      deadlineIso: null,
      stopsIssued: 0,
      dispatchResult: 'none',
      collection: null,
    };
  }
  const placementOfRecord = placement ?? {
    round: 0,
    seatIndex: latest.seatSelection?.seatIndex ?? 0,
  };
  const timedOut = laneRunTimedOut(entries, record.runId, placementOfRecord.round, placementOfRecord.seatIndex);
  return {
    attemptId: latest.id,
    round: placementOfRecord.round,
    seatIndex: placementOfRecord.seatIndex,
    phase: laneRunAttemptPhaseOf(latest.state),
    stopReason: timedOut ? 'timeout' : stopReasonOf(latest),
    deadlineIso,
    stopsIssued: laneRunStopsIssued(entries, record.runId, placementOfRecord.round, placementOfRecord.seatIndex),
    dispatchResult: laneRunAttemptDispatchResult(entries, record.runId, latest.id),
    collection: await collectionFactOf(latest, prior, artifactPort),
  };
}

/**
 * The facts the decider reads (K4-4b). Journal-derived and attempt-record
 * fields come from the pure readers; the lane's end is read from the runner
 * through reconcile when the latest attempt is running or reconciling with a
 * session, the deadline from the frozen time limit, admission from held
 * reservations, the cost ceiling from recorded usage, and the implementer
 * seat by selectSeat over the run's attempts with their timeouts.
 */
export async function gatherFacts(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  request: AdvanceLaneRunRequest,
  journalState: LaneRunStateValue,
): Promise<GatheredLaneRunFacts> {
  let deadlineUnknown = false;

  const attemptRecords = await Promise.all(
    record.attemptIds.map((attemptId) => ctx.deps.attemptRepo.findAttemptById(attemptId)),
  );
  const latestId = record.attemptIds.length > 0 ? record.attemptIds[record.attemptIds.length - 1] : null;
  let latest: AttemptRecord | null =
    latestId === null ? null : attemptRecords[attemptRecords.length - 1] ?? null;

  // Lane end from the runner: reconcile a running or reconciling attempt with a session.
  if (
    latest !== null &&
    (latest.state === 'running' || latest.state === 'reconciling') &&
    latest.sessionId !== null
  ) {
    const reconciled = await reconcileLatest(ctx, latest, request.nowIso);
    if (reconciled !== null) {
      latest = reconciled;
    }
  }

  const state = journalState;
  const phase = latest === null ? null : laneRunAttemptPhaseOf(latest.state);

  let deadlineIso: string | null = null;
  let noProgressAnchorMs: number | null = null;
  if (phase === 'running' && latest !== null) {
    const dispatchedAt = laneRunDispatchedAtIso(entries, record.runId, latest.id);
    // SEC-5c: the deadline comes from the limit dispatch recorded on the
    // attempt, otherwise from a verified frozen manifest, otherwise from the
    // conductor-owned fallback. The recorded limit wins: when it is a
    // positive safe integer the manifest is not read at all, so there is no
    // remote read, and an edited manifest cannot extend the deadline. When
    // the recorded limit is absent, the manifest read stays as SEC-5a left
    // it: a verified read only while running, and no remote read otherwise.
    const recorded = latest.dispatchedTimeLimitSeconds;
    const manifest =
      typeof recorded === 'number' && Number.isSafeInteger(recorded) && recorded > 0
        ? null
        : await readVerifiedFrozenManifest(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
    const { seconds } = conductorTimeLimitSeconds(recorded, manifestTimeLimitSeconds(manifest));
    // RM-D: no recorded dispatch intent (or one that does not parse) falls
    // back to the attempt's own creation time. `createdAtIso` is fixed, so the
    // fallback can only stop a lane earlier than the true limit, never later;
    // `updatedAtIso` is never used because reconcile refreshes it. Only a
    // missing or unparseable anchor leaves the deadline unknown, and the
    // `ambiguous` park remains for that case alone.
    const primary =
      dispatchedAt !== null && Number.isFinite(Date.parse(dispatchedAt)) ? dispatchedAt : null;
    const anchor = primary ?? latest.createdAtIso;
    const anchorMs = typeof anchor === 'string' && anchor !== '' ? Date.parse(anchor) : Number.NaN;
    if (Number.isFinite(anchorMs)) {
      noProgressAnchorMs = anchorMs;
      deadlineIso = new Date(anchorMs + seconds * 1000).toISOString();
    } else {
      deadlineUnknown = true;
    }
  }

  const baseAttempt: LaneRunAttemptFact | null =
    latestId === null
      ? null
      : await attemptFactOf(
          record,
          entries,
          latestId,
          latest,
          // The prior attempt by the latest attempt's own `priorAttemptId` (KF-21c):
          // read through the same repository path as every other attempt record;
          // a missing prior reads as no unchanged head (never park on a guess).
          latest !== null && latest.priorAttemptId !== null
            ? await ctx.deps.attemptRepo.findAttemptById(latest.priorAttemptId)
            : null,
          // PF8: a parked run with a pending intent keeps the verify: G3a
          // reconciles an unread gate intent in any state, and its pre-check
          // reads the verdict.
          state !== 'parked' || laneRunJournalPendingIntent(entries, record.runId) !== null
            ? ctx.deps.artifactPort
            : null,
          deadlineIso,
        );

  // CB42: a running fix attempt past the no-progress cap with no new commit.
  const noProgress =
    baseAttempt !== null && baseAttempt.phase === 'running' && latest !== null && latest.priorAttemptId !== null
      ? await fixAttemptNoProgress(
          ctx,
          latest,
          attemptRecords.find((candidate) => candidate?.id === latest?.priorAttemptId) ?? null,
          noProgressAnchorMs,
          request.nowIso,
        )
      : false;
  const attempt: LaneRunAttemptFact | null =
    baseAttempt !== null && noProgress ? { ...baseAttempt, fixNoProgress: true } : baseAttempt;

  const stopFacts = laneRunJournalStopFacts(entries, record.runId);
  // Fix round 2: the lane's full head sha travels with `head12` so the decider
  // can compare the PR head at full sha precision; absent when the attempt
  // carries no artifacts or a non-hex head.
  const headCommit = latest === null ? null : latest.artifacts?.headCommit ?? null;
  const head12 = head12Of(headCommit);
  const headSha = head12 === null ? null : headCommit;
  const acceptance = await acceptanceFactsOf(ctx, record, state, entries, latest, head12, request.halted);

  // U6: a PR head moved by a clean base merge carries the Tier 2 release; the
  // `premerge` post is then read at the PR head's key (the carried head).
  const carryRead = await premergeCarryFactsOf(
    ctx, record, state, entries, latest, attemptRecords, acceptance, request.halted, request.nowIso,
  );
  const premergeHead12 = carryRead.carry === null ? head12 : head12Of(carryRead.carry.toHeadSha);

  const reservations = await ctx.deps.executionJournal.listActiveReservations();
  const admitted = latestId !== null && reservations.some((reservation) => reservation.attemptId === latestId);

  let costCeilingReached = false;
  const ceiling = ctx.deps.perLaneCostCeiling;
  if (ceiling !== undefined) {
    let totalCostUsd = 0;
    for (const attemptRecord of attemptRecords) {
      const costUsd = attemptRecord?.usage?.costUsd;
      if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
        totalCostUsd += costUsd;
      }
    }
    costCeilingReached = totalCostUsd >= ceiling;
  }

  const roundSeatIndexes: number[] = [];
  for (const attemptRecord of attemptRecords) {
    if (attemptRecord === null) {
      continue;
    }
    const placement = laneRunAttemptPlacement(entries, record.runId, attemptRecord.id);
    if (placement !== null && placement.round === record.round) {
      roundSeatIndexes.push(placement.seatIndex);
    }
  }

  const review = reviewFactsOf(ctx, record, state, entries, head12, attemptRecords);

  // GD1: the gate facts a re-gate of a clean gate-driven fix round reads.
  const gateLatestRound = laneRunGateLatestRound(entries, record.runId, head12);
  const gateFailed = laneRunGateFailed(entries, record.runId, head12);
  const fixRoundGateDriven = laneRunFixRoundGateDriven(entries, record.runId);
  // The worktree read is made exactly once, only for a collecting fix round the
  // gate drove at an unchanged head that has not already been re-gated this
  // round, and only when the attempt has collected artifacts to gate.
  const reGateCandidate =
    state === 'collecting' &&
    attempt !== null &&
    attempt.round >= 1 &&
    attempt.collection?.headUnchanged === true &&
    fixRoundGateDriven &&
    (gateLatestRound === null || gateLatestRound < attempt.round) &&
    latest !== null &&
    latest.artifacts !== null;
  const worktreeCleanForReGate = reGateCandidate && latest !== null
    ? await worktreeCleanOf(ctx, latest)
    : false;

  // The refusal reason alone never proves the worktree was normalized (the cleanup after the journal write
  // is best effort), so the retry fact is a live read made only for a normalized fix-round collect refusal.
  const collectRefusalNormalized = laneRunCollectRefusalNormalized(entries, record.runId, record.round);
  const worktreeCleanForCollectRetry =
    state === 'collecting' && collectRefusalNormalized && latest !== null
      ? await worktreeCleanOf(ctx, latest)
      : false;

  const freeSeatBar = ctx.deps.freeSeatBar === undefined ? [] : await ctx.deps.freeSeatBar(record.workOrderId);
  const runAssignment = runAssignmentOf(attemptRecords);

  const facts: LaneRunFacts = {
    state,
    halted: request.halted,
    stopMode: stopFacts.stopMode,
    stopRequestedAtIso: stopFacts.stopRequestedAtIso,
    stopGraceMinutes: ctx.deps.stopGraceMinutes ?? 45,
    ...(ctx.deps.reviewSeatUnavailableWindowMinutes === undefined ? {} : { reviewBusyWindowMinutes: ctx.deps.reviewSeatUnavailableWindowMinutes }),
    pendingIntent: laneRunJournalPendingIntent(entries, record.runId),
    admission: admitted ? 'admitted' : 'no-capacity',
    costCeilingReached,
    implementerSeat: implementerSeatOf(
      record,
      state,
      entries,
      attemptRecords,
      ctx.deps.sameModelFamily,
      ctx.deps.escalationSeat,
      freeSeatBar,
      runAssignment,
      ctx.deps.isProxy ?? (() => false),
    ),
    ...(state === 'fixing' && laneRunSeatEscalated(entries, record.runId) ? { seatEscalated: true } : {}),
    reviewSeat: review.reviewSeat,
    secondReviewSeat: review.secondReviewSeat,
    secondReviewReassess: acceptance.secondReviewReassess,
    slowGateRetry: acceptance.slowGateRetry,
    acceptUnknownRetry: acceptance.acceptUnknownRetry,
    roundSeatIndexes,
    attempt,
    head12,
    headSha,
    acceptedHead12: acceptance.acceptedHead12,
    gate: laneRunGateFact(entries, record.runId, head12),
    gateCongestion: laneRunGateCongestion(entries, record.runId, head12),
    gateUnknown: laneRunGateUnknown(entries, record.runId, head12),
    gateLatestRound,
    gateFailed,
    fixRoundGateDriven,
    worktreeCleanForReGate,
    worktreePhantom: worktreePhantomOf(ctx, request),
    briefCheck: review.briefCheck,
    codeReview: review.codeReview,
    ...(review.freshReview === undefined ? {} : { freshReview: review.freshReview }),
    preMergeReview: review.preMergeReview,
    preMergeReviewWired:
      ctx.deps.sameModelFamily !== undefined &&
      ctx.deps.reviewRequest !== undefined &&
      ctx.deps.reviewAssessment !== undefined &&
      ctx.deps.workOrderRepo !== undefined,
    preMerge: acceptance.preMerge,
    premergePost: laneRunPremergePost(entries, record.runId, premergeHead12),
    premergeCarry: carryRead.carry,
    premergeCarryRefused: carryRead.refused,
    mergeEnqueue: laneRunMergeEnqueueFact(entries, record.runId, record.round, head12),
    acceptance: acceptance.acceptance,
    acceptanceRetry: acceptance.acceptanceRetry,
    acceptanceRejection: acceptance.acceptanceRejection,
    ci: acceptance.ci,
    ciFailureRecorded: laneRunCiFailureRecorded(entries, record.runId, record.round, head12),
    ...ciFixFactsOf(record, state, entries),
    ...(await ciFixAvailableOf(ctx, record, state, entries, acceptance.ci, headSha, head12)),
    ...pushRetryFactOf(entries, record.runId, state, attempt, head12),
    pr: acceptance.pr,
    refusedStep: laneRunRefusedStep(entries, record.runId, record.round),
    collectRefusalNormalized,
    worktreeCleanForCollectRetry,
    prepareRefusedAtFixRound: prepareRefusedAtFixRoundOf(entries, record),
    merge: acceptance.merge,
  };
  return { facts, deadlineUnknown, latestAttempt: latest, attemptRecords, freeSeatBar, runAssignment };
}

/** CB49: the push retry ordinal, read only in `pushing` (see `laneRunPushRetry`); absent otherwise. */
function pushRetryFactOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  state: LaneRunStateValue,
  attempt: { readonly round: number } | null,
  head12: string | null,
): { readonly pushRetry?: number } {
  if (state !== 'pushing' || attempt === null) {
    return {};
  }
  const retry = laneRunPushRetry(entries, runId, attempt.round, head12);
  return retry === null ? {} : { pushRetry: retry };
}

/**
 * A fix-round prepare is keyed at the round it builds, and the record's round is raised only at dispatch:
 * the prepare of round `n + 1` runs while `record.round` is still `n`. The refusal is read at both rounds,
 * so a refused prepare is seen whether or not the round was already raised.
 */
function prepareRefusedAtFixRoundOf(
  entries: readonly LaneRunJournalEntryRecord[],
  record: LaneRunRecord,
): boolean {
  return (
    laneRunPrepareRefusedAtRound(entries, record.runId, record.round + 1) ||
    laneRunPrepareRefusedAtRound(entries, record.runId, record.round)
  );
}

/** CB41: the `fixing` state of a run that has already recorded a CI-fix round's CI failure is the CI-fix round. */
function ciFixFactsOf(
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
): { readonly ciFixRound?: true } {
  return state === 'fixing' && laneRunCiFixRoundsUsed(entries, record.runId) > 0 ? { ciFixRound: true } : {};
}

/**
 * CB41: whether a quality-only CI failure may take a CI-fix round. The forge is read only when every
 * other condition already holds: `watching-ci`, a failed head at the last review round, no CI result
 * recorded for the head yet, and a budget (`policy.conductor.ciFixRounds`, default 1) not yet used.
 * An unwired port, a throw or an unclear answer reads as unavailable, so the run parks as before.
 */
async function ciFixAvailableOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  ci: LaneRunFacts['ci'],
  headSha: string | null,
  head12: string | null,
): Promise<{ readonly ciFixAvailable?: true }> {
  const port = ctx.deps.ciFailureDetails;
  const budget = ctx.deps.ciFixRounds ?? DEFAULT_CI_FIX_ROUNDS;
  if (
    port === undefined ||
    state !== 'watching-ci' ||
    ci !== 'failed' ||
    headSha === null ||
    record.round < LANE_RUN_MAX_ROUND ||
    !Number.isSafeInteger(budget) ||
    laneRunCiFixRoundsUsed(entries, record.runId) >= budget ||
    laneRunCiFailureRecorded(entries, record.runId, record.round, head12)
  ) {
    return {};
  }
  try {
    const details = await port.readHeadCiFailureDetails({ headSha });
    return details.headSha === headSha && details.failureClass === 'quality-only' ? { ciFixAvailable: true } : {};
  } catch {
    return {};
  }
}

/** PF2: the pass's phantom finding, read as a data property only; anything but `true` is no finding. */
function worktreePhantomOf(ctx: AdvanceStepContext, request: AdvanceLaneRunRequest): boolean {
  const read = readDataProperty(request, 'worktreePhantom', ctx.deps.isProxy ?? (() => false));
  return read.ok && read.value === true;
}

/**
 * GD1 (re-gate) and the collect retry: whether the attempt's worktree is clean — no uncommitted and no
 * untracked paths — read through the `worktreeInspect` port. Fail closed:
 * an unwired port, a legacy attempt with no recorded host, a throwing read,
 * a non-object answer, or a non-array or non-empty path list all read dirty,
 * so neither a re-gate nor a retry ever fires on a guess.
 */
async function worktreeCleanOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
): Promise<boolean> {
  const port = ctx.deps.worktreeInspect;
  if (port?.inspectWorktree === undefined) {
    return false;
  }
  // Q2a-2: a conducted attempt's read goes through its recorded host or is
  // not made; a missing host never falls back to the local executor.
  const recordedHost = conductedRunnerOf(latest);
  if (recordedHost === null) {
    return false;
  }
  let inspection: unknown;
  try {
    inspection = await port.inspectWorktree({
      worktreePath: latest.worktreePath,
      baseCommit: latest.baseCommit,
      expectedArtifactPaths: [],
      recordedHost,
    });
  } catch {
    return false;
  }
  if (typeof inspection !== 'object' || inspection === null) {
    return false;
  }
  // The property reads themselves are untrusted: they go through own data
  // descriptors only (no getter or `get` trap runs, so a proxy cannot report
  // a shorter list than its target holds), and a throwing or exotic read must
  // read dirty, not escape this function as a rejection.
  try {
    const isProxy = ctx.deps.isProxy ?? (() => false);
    const uncommitted = readDataProperty(inspection, 'uncommittedPaths', isProxy);
    const untracked = readDataProperty(inspection, 'untrackedPaths', isProxy);
    return (
      uncommitted.ok && uncommitted.found && readBoundedDenseArray(uncommitted.value, 0) !== null &&
      untracked.ok && untracked.found && readBoundedDenseArray(untracked.value, 0) !== null
    );
  } catch {
    return false;
  }
}

/**
 * The journal-derived fields of already gathered facts, recomputed over fresh
 * `entries` after the driver appended a result (F171). Pure and synchronous:
 * no port is called, and the attempt, acceptance, reservation and cost facts
 * the gather read from the stores stay as they were.
 */
export function refreshGatheredJournalFacts(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  gathered: GatheredLaneRunFacts,
): GatheredLaneRunFacts {
  const state = gathered.facts.state;
  const head12 = gathered.facts.head12;
  const runAssignment = gathered.runAssignment === undefined
    ? runAssignmentOf(gathered.attemptRecords)
    : gathered.runAssignment;
  const stopFacts = laneRunJournalStopFacts(entries, record.runId);
  const review = reviewFactsOf(ctx, record, state, entries, head12, gathered.attemptRecords);
  const attempt: LaneRunAttemptFact | null =
    gathered.facts.attempt !== null && gathered.latestAttempt !== null
      ? {
          ...gathered.facts.attempt,
          stopsIssued: laneRunStopsIssued(entries, record.runId, gathered.facts.attempt.round, gathered.facts.attempt.seatIndex),
          dispatchResult: laneRunAttemptDispatchResult(entries, record.runId, gathered.latestAttempt.id),
        }
      : gathered.facts.attempt;
  return {
    ...gathered,
    facts: {
      ...gathered.facts,
      stopMode: stopFacts.stopMode,
      stopRequestedAtIso: stopFacts.stopRequestedAtIso,
      pendingIntent: laneRunJournalPendingIntent(entries, record.runId),
      implementerSeat: implementerSeatOf(
        record,
        state,
        entries,
        gathered.attemptRecords,
        ctx.deps.sameModelFamily,
        ctx.deps.escalationSeat,
        gathered.freeSeatBar ?? [],
        runAssignment,
        ctx.deps.isProxy ?? (() => false),
      ),
      ...(state === 'fixing' && laneRunSeatEscalated(entries, record.runId) ? { seatEscalated: true } : {}),
      reviewSeat: review.reviewSeat,
      secondReviewSeat: review.secondReviewSeat,
      attempt,
      gate: laneRunGateFact(entries, record.runId, head12),
      gateCongestion: laneRunGateCongestion(entries, record.runId, head12),
      gateUnknown: laneRunGateUnknown(entries, record.runId, head12),
      gateLatestRound: laneRunGateLatestRound(entries, record.runId, head12),
      gateFailed: laneRunGateFailed(entries, record.runId, head12),
      fixRoundGateDriven: laneRunFixRoundGateDriven(entries, record.runId),
      briefCheck: review.briefCheck,
      codeReview: review.codeReview,
      ...(review.freshReview === undefined ? {} : { freshReview: review.freshReview }),
      preMergeReview: review.preMergeReview,
      premergePost: laneRunPremergePost(
        entries,
        record.runId,
        gathered.facts.premergeCarry === null || gathered.facts.premergeCarry === undefined
          ? head12
          : head12Of(gathered.facts.premergeCarry.toHeadSha),
      ),
      mergeEnqueue: laneRunMergeEnqueueFact(entries, record.runId, record.round, head12),
      ...pushRetryFactOf(entries, record.runId, state, attempt, head12),
      ciFailureRecorded: laneRunCiFailureRecorded(entries, record.runId, record.round, head12),
      ...ciFixFactsOf(record, state, entries),
      refusedStep: laneRunRefusedStep(entries, record.runId, record.round),
      collectRefusalNormalized: laneRunCollectRefusalNormalized(entries, record.runId, record.round),
      prepareRefusedAtFixRound: prepareRefusedAtFixRoundOf(entries, record),
    },
  };
}

/** Reconcile the latest running attempt; `refused` / `not-found` keep the record as read. */
export async function reconcileLatest(ctx: AdvanceStepContext, latest: AttemptRecord, nowIso: string): Promise<AttemptRecord | null> {
  const result = await ctx.deps.reconcileAttempt.reconcileAttempt({ attemptId: latest.id, nowIso });
  switch (result.outcome) {
    case 'active':
    case 'ended':
    case 'unknown':
    case 'cancelled':
      return result.attempt;
    default:
      return null;
  }
}

function fixSelectionRound(
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
): number {
  if (state !== 'fixing') {
    return record.round;
  }
  const latest = attemptRecords.length > 0 ? attemptRecords[attemptRecords.length - 1] : null;
  if (latest !== null && record.round >= 1) {
    const placement = laneRunAttemptPlacement(entries, record.runId, latest.id);
    const latestRound = placement?.round ?? record.round;
    const dispatchResult = laneRunAttemptDispatchResult(entries, record.runId, latest.id);
    const phase = laneRunAttemptPhaseOf(latest.state);
    const raisedUnrun =
      latestRound === record.round &&
      (phase === 'prepared' ||
        (phase === 'cancelled' && dispatchResult !== 'none') ||
        (dispatchResult === 'started' &&
          (phase === 'dispatching' || phase === 'running' || phase === 'blocked')));
    if (raisedUnrun) {
      return record.round;
    }
  }
  if (laneRunSeatEscalated(entries, record.runId) || ciFixFactsOf(record, state, entries).ciFixRound === true) {
    return LANE_RUN_MAX_ROUND;
  }
  return record.round + 1;
}

/**
 * The run's tool and agent, read from its first attempt. A readable latest
 * manifest must agree with those values; a disagreement is unknown.
 */
export function runAssignmentOf(
  attemptRecords: readonly (AttemptRecord | null)[],
  manifest?: Record<string, unknown> | null,
): RunAssignment | null {
  const first = attemptRecords[0] ?? null;
  if (first === null) {
    return null;
  }
  const selection = first.seatSelection ?? null;
  const runner = first.runner ?? null;
  const rawTool = selection === null ? runner?.kind ?? null : selection.tool;
  if (typeof rawTool !== 'string') {
    return null;
  }
  const rawAgent = selection === null ? runner?.agent ?? null : selection.agent;
  const fromRecords: RunAssignment = {
    tool: rawTool.trim() === '' ? 'opencode' : rawTool.trim(),
    agent: typeof rawAgent === 'string' ? rawAgent.trim() : '',
  };
  if (manifest === undefined || manifest === null) {
    return fromRecords;
  }
  const fromManifest = runAssignmentOfManifest(manifest);
  return fromRecords.tool === fromManifest.tool && fromRecords.agent === fromManifest.agent
    ? fromRecords
    : null;
}

/** The plan's fix seats this run cannot express. */
function inexpressibleFixSeatIds(
  plan: NonNullable<ReturnType<typeof runSeatPlanOf>>,
  assignment: RunAssignment | null,
  isProxy: IsProxy,
): string[] {
  if (assignment === null || plan === null) {
    return [];
  }
  const ids: string[] = [];
  for (const seat of plan.getSeats('fix')) {
    const result = fixSeatExpressible(
      assignment,
      { tool: seat.tool ?? null, agent: seat.agent ?? null },
      isProxy,
    );
    if (result.kind === 'refused') {
      ids.push(seat.id);
    }
  }
  return ids;
}

/** The already-escalated run's own seat, when that branch applies. */
function escalatedSeatFact(input: {
  readonly record: LaneRunRecord;
  readonly state: LaneRunStateValue;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runPlan: NonNullable<ReturnType<typeof runSeatPlanOf>>;
  readonly escalationSeat?: string | null;
  readonly freeSeatBar: readonly string[];
  readonly inexpressibleSeatIds: readonly string[];
}): LaneRunSeatFact | null {
  if (!laneRunSeatEscalated(input.entries, input.record.runId)) {
    return null;
  }
  // R7b2a: a failed escalation attempt never pivots to another fix seat.
  if (input.state === 'seat-failed') {
    return { ok: false };
  }
  if (input.state !== 'fixing') {
    return null;
  }
  const configured = typeof input.escalationSeat === 'string' ? input.escalationSeat.trim() : '';
  // The seat the decision recorded wins, but only while it is still configured.
  const recorded = input.record.seatEscalation?.seat;
  const wanted = recorded === undefined || recorded === configured ? configured : '';
  const barred = input.freeSeatBar.includes(wanted) || input.inexpressibleSeatIds.includes(wanted);
  const seatIndex = wanted === '' || barred
    ? -1
    : input.runPlan.getSeats('fix').findIndex((seat) => seat.id === wanted);
  return seatIndex >= 0 ? { ok: true, seatIndex } : { ok: false, escalation: true };
}

/** The recorded G11a advance's seat, when it decides the round. */
function recordedSeatFact(input: {
  readonly recorded: ReturnType<typeof laneRunRecordedSeatAdvance>;
  readonly role: ReturnType<typeof implementerRoleFor>;
  readonly runPlan: NonNullable<ReturnType<typeof runSeatPlanOf>>;
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runId: string;
  readonly selectionRound: number;
  readonly freeSeatBar: readonly string[];
  readonly inexpressibleSeatIds: readonly string[];
  readonly exhausted: LaneRunSeatFact;
}): LaneRunSeatFact | null {
  if (input.recorded.kind === 'none') {
    return null;
  }
  if (input.recorded.kind === 'exhausted') {
    return input.exhausted;
  }
  if (input.recorded.kind !== 'seat') {
    return null;
  }
  const index = input.recorded.seatIndex;
  const inPlan = Number.isSafeInteger(index) &&
    index >= 0 &&
    index < input.runPlan.getSeats(input.role).length;
  const alreadyNoOp = inPlan &&
    input.role === 'fix' &&
    noOpFixSeatIndexesOf(input.attemptRecords, input.entries, input.runId, input.selectionRound).includes(index);
  if (alreadyNoOp) {
    return null;
  }
  const recordedSeat = input.runPlan.getSeats(input.role)[index];
  if (recordedSeat === undefined) {
    return { ok: false };
  }
  if (input.role === 'fix' && input.inexpressibleSeatIds.includes(recordedSeat.id)) {
    return { ok: false };
  }
  if (input.freeSeatBar.includes(recordedSeat.id)) {
    return { ok: false, transient: true };
  }
  return { ok: true, seatIndex: index };
}

/** The no-seat fact for a spent fix round. */
function exhaustedSeatFact(input: {
  readonly role: ReturnType<typeof implementerRoleFor>;
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runId: string;
  readonly selectionRound: number;
}): LaneRunSeatFact {
  const transient = input.role === 'fix' &&
    fixRoundSpentOf(input.attemptRecords, input.entries, input.runId, input.selectionRound).transientOnly;
  return transient ? { ok: false, transient: true } : { ok: false };
}

/** The implementer seat (K4): the run's first attempt's plan, selected over its history. */
export function implementerSeatOf(
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
  sameFamily?: SameModelFamily,
  escalationSeat?: string | null,
  freeSeatBar: readonly string[] = [],
  runAssignment?: RunAssignment | null,
  isProxy: IsProxy = () => false,
): LaneRunSeatFact {
  const runPlan = runSeatPlanOf(attemptRecords);
  if (runPlan === null) {
    return { ok: false };
  }
  const assignment = runAssignment === undefined ? runAssignmentOf(attemptRecords) : runAssignment;
  const inexpressibleSeatIds = inexpressibleFixSeatIds(runPlan, assignment, isProxy);
  const escalated = escalatedSeatFact({
    record,
    state,
    entries,
    runPlan,
    escalationSeat,
    freeSeatBar,
    inexpressibleSeatIds,
  });
  if (escalated !== null) {
    return escalated;
  }
  const selectionRound = fixSelectionRound(record, state, entries, attemptRecords);
  const recorded = laneRunRecordedSeatAdvance(entries, record.runId, selectionRound);
  const role = implementerRoleFor(selectionRound, state);
  const roleInexpressibleSeatIds = role === 'fix' ? inexpressibleSeatIds : [];
  const exhausted = exhaustedSeatFact({
    role,
    attemptRecords,
    entries,
    runId: record.runId,
    selectionRound,
  });
  const recordedFact = recordedSeatFact({
    recorded,
    role,
    runPlan,
    attemptRecords,
    entries,
    runId: record.runId,
    selectionRound,
    freeSeatBar,
    inexpressibleSeatIds: roleInexpressibleSeatIds,
    exhausted,
  });
  if (recordedFact !== null) {
    return recordedFact;
  }
  if (runPlan.getSeats('review').length > 0 && sameFamily === undefined) {
    return { ok: false, transient: true };
  }
  // The history assembly and the pure selection are the shared gathering's
  // (SR4a2): the preview derives the same seat from the same records.
  const selected = selectImplementerSeatFromLane({
    plan: runPlan,
    role,
    attemptRecords,
    entries,
    runId: record.runId,
    ineligibleSeatIds: [...new Set([...freeSeatBar, ...roleInexpressibleSeatIds])],
    round: selectionRound,
  });
  if (selected.ok) {
    return { ok: true, seatIndex: selected.seatIndex };
  }
  if (freeSeatBar.length > 0) {
    const withoutFreeBar = selectImplementerSeatFromLane({
      plan: runPlan,
      role,
      attemptRecords,
      entries,
      runId: record.runId,
      ineligibleSeatIds: roleInexpressibleSeatIds,
      round: selectionRound,
    });
    if (withoutFreeBar.ok) {
      return { ok: false, transient: true };
    }
  }
  return exhausted;
}

/**
 * CB2b: a refused admission for a project no host serves is recorded as a
 * refused result on the attempt's dispatch key, where the park detail reads
 * it, so an operator sees `no-project-host` and not only `step-refused
 * dispatch`. The key is the one the decider mints for this attempt's
 * dispatch; on resume the refused result takes the same pivot as any refused
 * dispatch. Any other refusal keeps its shape (nothing is written). Best
 * effort: a journal that cannot take the entries never blocks the park.
 */
async function recordAdmissionRefusal(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  attempt: LaneRunAttemptFact,
  reason: string,
  request: AdvanceLaneRunRequest,
): Promise<void> {
  if (!reason.startsWith('no-project-host')) {
    return;
  }
  try {
    const built = buildLaneRunStepKey({
      runId: record.runId,
      round: attempt.round,
      step: 'dispatch',
      seatIndex: attempt.seatIndex,
      attemptOrdinal: record.attemptIds.indexOf(attempt.attemptId) + 1,
      head12: null,
      retry: null,
    });
    if (!built.ok) {
      return;
    }
    if ((await appendRunIntent(ctx, request, built.key, null)) !== null) {
      return;
    }
    await appendRunResult(ctx, request, built.key, 'refused', 'dispatch-refused', 'no-project-host');
  } catch {
    // The park below still records the refusal.
  }
}

/**
 * The `wait admission` hook: reserve once for a prepared attempt, never
 * while halted. A refused admit parks `step-refused dispatch` (the dispatch
 * refusal's park) so the owner sees it. No capacity waits `admission`. An
 * admitted answer also reports `waiting admission`, marked `admitted: true`:
 * the reservation was written by this very step, so the run's turn may take
 * its next step (the dispatch) in the same pass instead of waiting for the
 * next one. The mark changes no journal row and no state.
 */
export async function performAdmissionWait(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  facts: LaneRunFacts,
  latest: AttemptRecord | null,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const attempt = facts.attempt;
  if (!request.halted && attempt !== null && attempt.phase === 'prepared' && latest !== null) {
    const admission = await ctx.deps.admission.admit({
      attemptId: attempt.attemptId,
      workOrderId: record.workOrderId,
      seatTool: parseSeatTool(latest.seatSelection?.tool) ?? 'opencode',
      worktreePath: latest.worktreePath,
      nowIso: request.nowIso,
    });
    if (admission.outcome === 'refused') {
      await recordAdmissionRefusal(ctx, record, attempt, admission.reason, request);
      return performPark(ctx, record, 'step-refused', 'dispatch', facts.state, request);
    }
    if (admission.outcome === 'no-capacity' && admission.blockedBy !== undefined) {
      return { outcome: 'waiting', reason: 'admission', blockedBy: admission.blockedBy };
    }
    if (admission.outcome === 'admitted') {
      return { outcome: 'waiting', reason: 'admission', admitted: true };
    }
  }
  return { outcome: 'waiting', reason: 'admission' };
}

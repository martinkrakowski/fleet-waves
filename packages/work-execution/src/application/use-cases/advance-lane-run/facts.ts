/** The facts readers and admission hook of AdvanceLaneRunUseCase (AL-2). */
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { agyLaneJobId } from '../../../domain/agy-lane-job.js';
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
  laneRunCiWatchedSinceIso,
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
  laneRunMergeEnqueueRetryOf,
  laneRunPremergePost,
  laneRunPrepareRefusedAtRound,
  laneRunRecordedSeatAdvance,
  laneRunRefusedStep,
  laneRunSeatEscalated,
  laneRunReceiveFact,
  laneRunStoppedHead,
  laneRunStopsIssued,
  laneRunTimedOut,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunReceiveFact } from '../../../domain/lane-run-step-facts.js';
import { buildLaneRunStepKey, head12Of } from '../../../domain/lane-run-keys.js';
import { readBoundedDenseArray, readDataProperty } from '../../../domain/plain-record-reads.js';
import { attemptStartHead, isStoppedWithReceipt } from '../../../domain/stopped-attempt.js';
import { DEFAULT_CI_FIX_ROUNDS, LANE_RUN_MAX_ROUND, laneRunFixRoundLimitOf, type LaneRunRecord } from '../../../domain/lane-run-records.js';
import type {
  LaneRunAttemptFact,
  LaneRunFacts,
  LaneRunSeatFact,
} from '../../../domain/lane-run-decider.js';
import { laneRunAttemptPhaseOf } from '../../../domain/lane-run-decider.js';
import { implementerRoleFor } from '../../../domain/lane-run-transitions.js';
import type { ImplementerSeatRole } from '../../../domain/value-objects/SeatPlan.vo.js';
import { stopReasonOf, type SameModelFamily } from '../../../domain/seat-selection.js';
import { fixRoundSpentOf, runSeatPlanOf, selectImplementerSeatFromLane, spentImplementerSeatIndexesOf } from '../gather-seat-selection-facts.js';
import { withinBudget } from '../budget-preference.js';
import type { BudgetRestingResolver } from '../budget-preference.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { HeadCiFailureDetails } from '../../ports/out/CiFailureDetailsPort.out-port.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, performPark } from './step-context.js';
import { conductorTimeLimitSeconds, manifestTimeLimitSeconds, readVerifiedFrozenManifest } from './frozen-manifest.js';
import { screenRepoRelativePath } from '../../../domain/held-work-order.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import { conductedRunnerOf } from './conducted-host.js';
import { inexpressibleFixSeatIdsOf } from './run-assignment.js';
import { reviewFactsOf, testsOnlyMarkOf } from './review-fix.js';
import { acceptanceFactsOf } from './merge.js';
import { laneDiffBaseOf } from './slow-gate-base-update.js';
import { premergeCarryFactsOf, readCarryCi } from './carry.js';
import { signedOffAt } from './premerge.js';
import { unownedSlowRerunOf } from './outside-owned.js';
import {
  definiteLateStartForAttempt,
  journalHasUncertainSessionlessDispatch,
} from '../ReconcileAttemptUseCase.use-case.js';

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
 * ended on a guess. A fix attempt whose session id is the job id of its own dispatch
 * is exempt before the worktree read: it works on a copy. At most one worktree read,
 * made only once the cap has elapsed.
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
  // A lane that runs as its own job works on a copy, so a clean worktree here says nothing about it; its time limit still ends it.
  const ownJobId = agyLaneJobId(latest.id, latest.dispatchRevision);
  if (ownJobId !== null && ownJobId === latest.sessionId) {
    return false;
  }
  const capMinutes = ctx.deps.fixNoProgressCapMinutes ?? FIX_NO_PROGRESS_CAP_DEFAULT_MINUTES;
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs) || !Number.isFinite(capMinutes) || capMinutes <= 0 || nowMs < anchorMs + capMinutes * 60_000) {
    return false;
  }
  const startHead = prior.artifacts?.headCommit;
  if (typeof startHead !== 'string' || !NO_PROGRESS_HEAD_PATTERN.test(startHead)) {
    return false;
  }
  // Progress is a moved HEAD OR any uncommitted work: an edit-only seat never commits (the
  // conductor commits at collect), so a worktree with tracked or untracked changes is working.
  // Only a clean tree at the start head reads as no progress; an unreadable list reads unknown.
  const worktree = await cleanWorktreeHeadOf(ctx, latest);
  return worktree === startHead;
}

/**
 * The commit checked out in the attempt's worktree when the tree is clean (no uncommitted and no untracked
 * path), else null. Every unknown (an unwired inspect port, a missing recorded host, a throw, a malformed
 * commit, an unreadable list) reads null. One worktree read.
 */
async function cleanWorktreeHeadOf(ctx: AdvanceStepContext, attempt: AttemptRecord): Promise<string | null> {
  const port = ctx.deps.worktreeInspect;
  const recordedHost = conductedRunnerOf(attempt);
  if (port?.inspectWorktree === undefined || recordedHost === null) {
    return null;
  }
  try {
    const inspection: unknown = await port.inspectWorktree({
      worktreePath: attempt.worktreePath,
      baseCommit: attempt.baseCommit,
      expectedArtifactPaths: [],
      recordedHost,
    });
    if (typeof inspection !== 'object' || inspection === null) {
      return null;
    }
    const isProxy = ctx.deps.isProxy ?? (() => false);
    const empty = (key: string): boolean => {
      const prop = readDataProperty(inspection, key, isProxy);
      return prop.ok && prop.found && readBoundedDenseArray(prop.value, 0) !== null;
    };
    const head = readDataProperty(inspection, 'checkedOutCommit', isProxy);
    return head.ok && typeof head.value === 'string' && NO_PROGRESS_HEAD_PATTERN.test(head.value) &&
      empty('uncommittedPaths') && empty('untrackedPaths')
      ? head.value
      : null;
  } catch {
    return null;
  }
}

/**
 * The full id of the new commit a stopped attempt left on a clean worktree, else null. The commit must be
 * a strict descendant of the head the attempt started from, without a merge from elsewhere: the rule by
 * which the next seat's dispatch adopts such a head, so no other commit is accepted here. Only an
 * opencode seat commits for itself; an agy seat's commits are the conductor's. Every unknown reads null.
 */
export async function stoppedAttemptAdvancedHead(
  ctx: AdvanceStepContext,
  attempt: AttemptRecord,
  records: readonly (AttemptRecord | null)[],
): Promise<string | null> {
  const recordedHost = conductedRunnerOf(attempt);
  const startHead = attemptStartHead(attempt, records);
  const port = ctx.deps.worktreeInspect;
  if (
    !isStoppedWithReceipt(attempt) || recordedHost?.kind !== 'opencode' ||
    startHead === null || !NO_PROGRESS_HEAD_PATTERN.test(startHead) || port?.isStrictDescendant === undefined
  ) {
    return null;
  }
  const head = await cleanWorktreeHeadOf(ctx, attempt);
  if (head === null || head === startHead) {
    return null;
  }
  try {
    const answer: unknown = await port.isStrictDescendant({
      worktreePath: attempt.worktreePath,
      ancestorCommit: startHead,
      descendantCommit: head,
      recordedHost,
    });
    if (typeof answer !== 'object' || answer === null) {
      return null;
    }
    const outcome = readDataProperty(answer, 'outcome', ctx.deps.isProxy ?? (() => false));
    return outcome.ok && outcome.value === 'strict-descendant' ? head : null;
  } catch {
    return null;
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
    // A no-commit outcome may still list commits that change nothing: they are no result.
    commits: latest.outcome === 'no-commit' ? 0 : latest.artifacts.commitsSinceBase.length,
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

/**
 * Whether a fix attempt collected at a new head left the tree of its prior's head unchanged: an empty commit is the
 * same no progress as no commit. One read of the changed paths; every unknown (no prior head, a port that cannot
 * compare, a failed read) reads false, so the round is gated and reviewed as any other.
 */
async function fixCommitChangedNothing(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  prior: AttemptRecord | null,
): Promise<boolean> {
  const head = latest.artifacts?.headCommit;
  const priorHead = prior?.artifacts?.headCommit;
  if (latest.kind !== 'fix' || head === undefined || priorHead === undefined || head === priorHead) {
    return false;
  }
  try {
    const changed = await ctx.deps.artifactPort.readChangedPaths?.(latest.worktreePath, priorHead, head, latest.runner ?? null);
    return Array.isArray(changed) && changed.length === 0;
  } catch {
    return false;
  }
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
  const stoppedHead = isStoppedWithReceipt(latest) ? laneRunStoppedHead(entries, record.runId, latest.id) : null;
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
    ...(stoppedHead === null ? {} : { stoppedHead }),
  };
}

/** What the journal says about receiving the attempt's collected head, or null when its clone needs nothing from it. */
function receiveFactOf(
  record: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[], latest: AttemptRecord,
): LaneRunReceiveFact | null {
  const head = latest.artifacts?.headCommit ?? null;
  const head12 = head12Of(head);
  if (latest.state !== 'collected' || latest.laneFolder?.form !== 'own' || head12 === null || latest.laneFolder.receivedHead === head) {
    return null;
  }
  return laneRunReceiveFact(entries, record.runId, record.attemptIds.indexOf(latest.id) + 1, head12);
}

/** The longest lane diff the re-gate decision reads; a longer list counts as unreadable. */
const MAX_LANE_DIFF_PATHS = 10_000;

/**
 * The changed paths when the answer is a whole list, else null. Paths are compared exactly, so each must be in its plain
 * repository-relative form. An empty list is refused too: a lane with a commit always has a changed file.
 */
function wholePathListOf(answer: unknown): readonly string[] | null {
  if (!Array.isArray(answer) || answer.length === 0 || answer.length > MAX_LANE_DIFF_PATHS) {
    return null;
  }
  const paths: readonly unknown[] = Array.from(answer);
  return paths.every((path): path is string => typeof path === 'string' && screenRepoRelativePath(path) === path) ? paths : null;
}

/**
 * The lane's whole diff between the run's first attempt's base and the latest attempt's head, read through the
 * latest attempt's recorded host. Once the run's journal holds a completed refresh of an accept key, the latest
 * attempt's base is read instead, so the diff never holds what `main` changed. Undefined when `readChangedPaths`
 * is not wired; null when anything of it is missing, malformed or cannot be read.
 */
async function laneDiffForReGate(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
  attemptRecords: readonly (AttemptRecord | null)[],
): Promise<readonly string[] | null | undefined> {
  const port = ctx.deps.artifactPort;
  if (port.readChangedPaths === undefined) {
    return undefined;
  }
  const read = port.readChangedPaths.bind(port);
  const firstId = record.attemptIds[0];
  const first = attemptRecords[0] ?? null;
  const head = latest.artifacts?.headCommit ?? null;
  const host = conductedRunnerOf(latest);
  if (
    firstId === undefined || first === null || first.id !== firstId ||
    head === null || host === null || head12Of(first.baseCommit) === null
  ) {
    return null;
  }
  const base = laneDiffBaseOf(entries, latest, first.baseCommit);
  if (base === null) {
    return null;
  }
  try {
    return wholePathListOf(await read(latest.worktreePath, base, head, host));
  } catch {
    return null;
  }
}

/** Whether an unchanged fix round owes its one more slow-gate run and no reported failing file lies in the lane diff. */
async function unownedSlowRerunAllowed(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
  attemptRecords: readonly (AttemptRecord | null)[],
): Promise<boolean> {
  const rerun = await unownedSlowRerunOf(ctx, record, entries, latest);
  if (rerun === null) {
    return false;
  }
  const diff = await laneDiffForReGate(ctx, record, entries, latest, attemptRecords);
  if (diff === null) {
    return false;
  }
  if (diff === undefined) {
    return true;
  }
  return !rerun.some((report) => isOwnedPath(report.file, diff));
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

  // Lane end from the runner: reconcile a running or reconciling attempt with a session, or one
  // without a session once the late result of its start is there.
  if (latest !== null && (await reconcilesLatest(ctx, latest))) {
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

  // The prior attempt by the latest attempt's own `priorAttemptId` (KF-21c):
  // read through the same repository path as every other attempt record;
  // a missing prior reads as no unchanged head (never park on a guess).
  const prior = latest !== null && latest.priorAttemptId !== null
    ? await ctx.deps.attemptRepo.findAttemptById(latest.priorAttemptId)
    : null;
  const readAttempt: LaneRunAttemptFact | null =
    latestId === null
      ? null
      : await attemptFactOf(
          record,
          entries,
          latestId,
          latest,
          prior,
          // PF8: a parked run with a pending intent keeps the verify: G3a
          // reconciles an unread gate intent in any state, and its pre-check
          // reads the verdict.
          state !== 'parked' || laneRunJournalPendingIntent(entries, record.runId) !== null
            ? ctx.deps.artifactPort
            : null,
          deadlineIso,
        );
  const collection = readAttempt?.collection ?? null;
  const receive = state === 'collecting' && latest !== null ? receiveFactOf(record, entries, latest) : null;
  let baseAttempt = readAttempt;
  if (readAttempt !== null && receive !== null) {
    // Whether the round changed anything is read once the head is received.
    baseAttempt = { ...readAttempt, receive };
  } else if (
    state === 'collecting' && readAttempt !== null && collection !== null && latest !== null &&
    (await fixCommitChangedNothing(ctx, latest, prior))
  ) {
    baseAttempt = { ...readAttempt, collection: { ...collection, headUnchanged: true } };
  }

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
  const premergePost = laneRunPremergePost(entries, record.runId, premergeHead12);
  const mergeEnqueue = laneRunMergeEnqueueFact(entries, record.runId, record.round, head12);
  // A signed-off head in `merging` whose red checks pass by the rule of its sign-off is not failed: the one reader of that
  // rule is asked again at this exact head, so the merge step never drops what the sign-off passed. Only with the setting
  // on, the release standing at the pull request's head, the sign-off on record there and no drop for a failure recorded;
  // any other answer, and a release the conductor gave by itself (Tier 1), changes nothing.
  const releasedRedHead =
    ctx.deps.attestAllowOldQualityFindings === true && state === 'merging' && acceptance.ci === 'failed' &&
    premergePost === 'success' && mergeEnqueue !== 'dropped-fixable' && headSha !== null && acceptance.pr?.headSha === headSha;
  const passesSignOffRule =
    releasedRedHead && (await signedOffAt(ctx, latest, headSha, record)) &&
    (await readCarryCi(ctx.deps, headSha, record.prNumber)) === 'passed';
  const ci = passesSignOffRule ? 'passed' : acceptance.ci;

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

  // A resumed run's round-0 seat comes from the fix chain, so the bar is asked
  // for that chain: a seat turned off only for fixes is never picked.
  const freeSeatBar = ctx.deps.freeSeatBar === undefined
    ? []
    : await ctx.deps.freeSeatBar(
        record.workOrderId,
        implementerRoleOf(fixSelectionRound(record, state, entries, attemptRecords), state, attemptRecords) === 'fix'
          ? 'fix'
          : 'implementer',
      );
  const restingSeatIds = await restingSeatIdsOf(ctx.deps.budgetResting);
  const inexpressibleSeatIds = await inexpressibleSeatIdsOf(ctx, record, state, entries, attemptRecords);
  // Turned-off review seats only: a seat that is merely unreachable is the review's own backoff to handle.
  const turnedOffReviewSeats = ctx.deps.turnedOffSeats?.('reviewer', request.nowIso).off ?? [];
  const review = reviewFactsOf(ctx, record, state, entries, head12, attemptRecords, turnedOffReviewSeats);

  // GD1: the gate facts a re-gate of a clean gate-driven fix round reads.
  const gateLatestRound = laneRunGateLatestRound(entries, record.runId, head12);
  const gateFailed = laneRunGateFailed(entries, record.runId, head12);
  const fixRoundGateDriven = laneRunFixRoundGateDriven(entries, record.runId);
  // A round handed only unowned slow-gate failures is re-gated too: the slow gate then runs once more.
  const reGateDriven = fixRoundGateDriven || (
    state === 'collecting' && attempt?.collection?.headUnchanged === true &&
    latest !== null &&
    await unownedSlowRerunAllowed(ctx, record, entries, latest, attemptRecords)
  );
  // The worktree read is made exactly once, only for a collecting fix round the
  // gate drove at an unchanged head that has not already been re-gated this
  // round, and only when the attempt has collected artifacts to gate.
  const reGateCandidate =
    state === 'collecting' &&
    attempt !== null &&
    attempt.round >= 1 &&
    attempt.collection?.headUnchanged === true &&
    reGateDriven &&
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
    implementerSeat: implementerSeatOf(record, state, entries, attemptRecords, ctx.deps.sameModelFamily, freeSeatBar, inexpressibleSeatIds, restingSeatIds),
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
    fixRoundGateDriven: reGateDriven,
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
    premergePost,
    premergeCarry: carryRead.carry,
    premergeCarryRefused: carryRead.refused,
    ...(carryRead.qualityUnreadable === true ? { premergeCarryQualityUnreadable: true } : {}),
    mergeEnqueue,
    mergeEnqueueRetry: laneRunMergeEnqueueRetryOf(entries, record.runId, record.round, head12),
    acceptance: acceptance.acceptance,
    acceptanceRetry: acceptance.acceptanceRetry,
    acceptanceRejection: acceptance.acceptanceRejection,
    ciOwedAccept: acceptance.ciOwedAccept,
    ci,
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
  return {
    facts, deadlineUnknown, latestAttempt: latest, attemptRecords, freeSeatBar, restingSeatIds, inexpressibleSeatIds, turnedOffReviewSeats,
    ...(acceptance.ciRerunRefusal === undefined ? {} : { ciRerunRefusal: acceptance.ciRerunRefusal }),
  };
}

/** The seats over their daily budget, read once; an absent or failing resolver rests no seat. */
async function restingSeatIdsOf(resolver: BudgetRestingResolver | undefined): Promise<readonly string[]> {
  if (resolver === undefined) {
    return [];
  }
  try {
    const resting = await resolver();
    return Array.isArray(resting) ? resting : [];
  } catch {
    return [];
  }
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

/**
 * CB41: the `fixing` state of a run that has already recorded a CI-fix round's CI failure is the CI-fix round. A
 * tests-only round that was entered is placed the same way.
 */
function ciFixFactsOf(
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
): { readonly ciFixRound?: true } {
  const extraRound =
    state === 'fixing' &&
    (laneRunCiFixRoundsUsed(entries, record.runId, laneRunFixRoundLimitOf(record)) > 0 ||
      testsOnlyMarkOf(entries, record.runId)?.entered === true);
  return extraRound ? { ciFixRound: true } : {};
}

type CiFixFacts = {
  readonly ciFixAvailable?: true;
  readonly ciFixPending?: true;
  readonly ciWatchedSinceIso?: string | null;
  readonly ciQualityUnchangedPass?: true;
};

/** Judge one exact-head failure read: a non-required quality check with no findings on changed lines passes. */
function ciFixFactsOfDetails(
  details: HeadCiFailureDetails,
  canUseCiFixRound: boolean,
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): CiFixFacts {
  if (details.failureClass === 'quality-only') {
    if (details.qualityOnChangedLines === 'none') {
      return details.qualityCheckRequired === false ? { ciQualityUnchangedPass: true } : {};
    }
    return canUseCiFixRound ? { ciFixAvailable: true } : {};
  }
  if (details.failureClass === 'pending') {
    const unchangedPass = details.qualityOnChangedLines === 'none' && details.qualityCheckRequired === false;
    if (unchangedPass || canUseCiFixRound) {
      return { ciFixPending: true, ciWatchedSinceIso: laneRunCiWatchedSinceIso(entries, runId) };
    }
  }
  return {};
}

/**
 * CB41: read a failed head's CI failure details once in every round, with the pull request number when known.
 * A non-required quality check with no findings on the pull request's changed lines passes straight to merging.
 * Otherwise a quality-only failure may take a CI-fix round at the last review round within its budget, and
 * while other checks still run the answer is `ciFixPending` so the run waits up to the journal's wait limit.
 * An unwired port, a throw or an answer for another head reads as unavailable, behaving as before.
 */
async function ciFixAvailableOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  ci: LaneRunFacts['ci'],
  headSha: string | null,
  head12: string | null,
): Promise<CiFixFacts> {
  const port = ctx.deps.ciFailureDetails;
  if (
    port === undefined ||
    state !== 'watching-ci' ||
    ci !== 'failed' ||
    headSha === null ||
    laneRunCiFailureRecorded(entries, record.runId, record.round, head12)
  ) {
    return {};
  }
  let details: HeadCiFailureDetails;
  try {
    details = await port.readHeadCiFailureDetails({
      headSha,
      ...(record.prNumber === null ? {} : { pullRequestNumber: record.prNumber }),
    });
  } catch {
    return {};
  }
  if (details.headSha !== headSha) {
    return {};
  }
  const budget = ctx.deps.ciFixRounds ?? DEFAULT_CI_FIX_ROUNDS;
  const limit = laneRunFixRoundLimitOf(record);
  const canUseCiFixRound =
    record.round >= limit &&
    Number.isSafeInteger(budget) &&
    laneRunCiFixRoundsUsed(entries, record.runId, limit) < budget;
  return ciFixFactsOfDetails(details, canUseCiFixRound, entries, record.runId);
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
export async function worktreeCleanOf(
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
  const stopFacts = laneRunJournalStopFacts(entries, record.runId);
  const review = reviewFactsOf(ctx, record, state, entries, head12, gathered.attemptRecords, gathered.turnedOffReviewSeats);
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
      implementerSeat: implementerSeatOf(record, state, entries, gathered.attemptRecords, ctx.deps.sameModelFamily, gathered.freeSeatBar ?? [], gathered.inexpressibleSeatIds ?? [], gathered.restingSeatIds ?? []),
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
      mergeEnqueueRetry: laneRunMergeEnqueueRetryOf(entries, record.runId, record.round, head12),
      ...pushRetryFactOf(entries, record.runId, state, attempt, head12),
      ciFailureRecorded: laneRunCiFailureRecorded(entries, record.runId, record.round, head12),
      ...ciFixFactsOf(record, state, entries),
      refusedStep: laneRunRefusedStep(entries, record.runId, record.round),
      collectRefusalNormalized: laneRunCollectRefusalNormalized(entries, record.runId, record.round),
      prepareRefusedAtFixRound: prepareRefusedAtFixRoundOf(entries, record),
    },
  };
}

/**
 * Whether this pass reconciles the latest attempt: a running or reconciling one with a session on every pass, and a
 * reconciling one without a session only when the late result of its start is definite. A `dispatching` attempt is
 * never asked about: its start may still be in progress, and the dispatch reconcile covers a restart.
 */
async function reconcilesLatest(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<boolean> {
  if (latest.state !== 'running' && latest.state !== 'reconciling') {
    return false;
  }
  if (latest.sessionId !== null) {
    return true;
  }
  return latest.state === 'reconciling' && (await hasDefiniteLateStart(ctx, latest));
}

/**
 * Whether the optional reader has a definite late result that both the fact
 * gathering and the reconcile accept: only when the attempt's journal holds an
 * uncertain session-less dispatch entry, and the reader's answer is one the
 * shared validator settles (a start with its session id, a refused or
 * unavailable one with its reason) that names the host the attempt recorded at
 * its dispatch. No reader, a reader that throws, a journal read that fails and
 * every refusal read `false`, never an error, so the run waits as before: a
 * reconcile on every pass could add a journal entry each time.
 */
async function hasDefiniteLateStart(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<boolean> {
  const read = ctx.deps.readLateStart;
  if (read === undefined) {
    return false;
  }
  // The same journal gate the reconcile applies before it asks its reader: an
  // attempt whose dispatch did not end uncertain is not asked about at all.
  let uncertainDispatchPending: boolean;
  try {
    uncertainDispatchPending = await journalHasUncertainSessionlessDispatch(
      ctx.deps.executionJournal,
      latest.id,
    );
  } catch {
    return false;
  }
  if (!uncertainDispatchPending) {
    return false;
  }
  try {
    const late = await read(latest);
    return definiteLateStartForAttempt(late, latest.runner) !== null;
  } catch {
    return false;
  }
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

/**
 * The implementer role due for one seat selection: a resumed run's round 0
 * takes its seat from the fix chain, because its first attempt is a fix
 * attempt; every other selection keeps the round-and-state rule.
 */
function implementerRoleOf(
  selectionRound: number,
  state: LaneRunStateValue,
  attemptRecords: readonly (AttemptRecord | null)[],
): ImplementerSeatRole {
  if (selectionRound === 0 && attemptRecords[0]?.kind === 'fix') {
    return 'fix';
  }
  return implementerRoleFor(selectionRound, state);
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
 * The fix seats this run cannot express, read only when a fix seat is about to be chosen. An
 * escalated run runs on its configured seat alone, so nothing is skipped for it here.
 */
async function inexpressibleSeatIdsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
): Promise<readonly string[]> {
  if ((state !== 'fixing' && state !== 'seat-failed') || laneRunSeatEscalated(entries, record.runId)) {
    return [];
  }
  const plan = runSeatPlanOf(attemptRecords);
  if (plan === null || implementerRoleOf(fixSelectionRound(record, state, entries, attemptRecords), state, attemptRecords) !== 'fix') {
    return [];
  }
  return inexpressibleFixSeatIdsOf(
    plan,
    attemptRecords,
    (latest) => readVerifiedFrozenManifest(latest, ctx.deps.artifactPort, ctx.deps.computeDigest),
    ctx.deps.isProxy,
  );
}

/** A recorded advance onto a seat: a seat the run cannot express is final, a barred free seat may free up. */
function recordedSeatFact(
  seatId: string | undefined,
  seatIndex: number,
  freeSeatBar: readonly string[],
  inexpressibleSeatIds: readonly string[],
): LaneRunSeatFact {
  if (seatId === undefined || inexpressibleSeatIds.includes(seatId)) {
    return { ok: false };
  }
  return freeSeatBar.includes(seatId) ? { ok: false, transient: true } : { ok: true, seatIndex };
}

/** The implementer seat (K4): the run's first attempt's plan, selected over its history. */
export function implementerSeatOf(
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
  sameFamily?: SameModelFamily,
  freeSeatBar: readonly string[] = [],
  inexpressibleSeatIds: readonly string[] = [],
  restingSeatIds: readonly string[] = [],
): LaneRunSeatFact {
  const runPlan = runSeatPlanOf(attemptRecords);
  if (runPlan === null) {
    return { ok: false };
  }
  // A run journalled as escalated to a named seat (written by older builds) has no
  // seat to run on: it parks `escalation-seat-unavailable`, again after every resume.
  if (laneRunSeatEscalated(entries, record.runId)) {
    // R7b2a: a failed escalation attempt never pivots to another fix seat: the
    // park that follows is final (`seat-plan-exhausted`).
    if (state === 'seat-failed') {
      return { ok: false };
    }
    if (state === 'fixing') {
      return { ok: false, escalation: true };
    }
  }
  const selectionRound = fixSelectionRound(record, state, entries, attemptRecords);
  // G11a: a recorded advance for this round IS the next seat — the decider
  // never re-derives a second choice over the history. An exhausted advance
  // (a `next-seat-<outcome>-none` token, recorded for a plan with no allowed
  // seat or fail closed without a family comparator) reads as no seat, which
  // parks below.
  const recorded = laneRunRecordedSeatAdvance(entries, record.runId, selectionRound);
  const role = implementerRoleOf(selectionRound, state, attemptRecords);
  // CB53: a fix round spent only by transient runner failures (agy busy, runner unavailable) is not
  // final: it parks `seat-plan-exhausted`, which a resume or the one automatic retry can recover.
  const exhausted: LaneRunSeatFact =
    role === 'fix' && fixRoundSpentOf(attemptRecords, entries, record.runId, selectionRound).transientOnly
      ? { ok: false, transient: true }
      : { ok: false };
  if (recorded.kind === 'exhausted') {
    return exhausted;
  }
  if (recorded.kind === 'seat') {
    const inPlan = Number.isSafeInteger(recorded.seatIndex) &&
      recorded.seatIndex >= 0 &&
      recorded.seatIndex < runPlan.getSeats(role).length;
    const alreadyNoOp =
      inPlan &&
      spentImplementerSeatIndexesOf(role, attemptRecords, entries, record.runId, selectionRound).includes(recorded.seatIndex);
    if (!alreadyNoOp) {
      const recordedSeat = inPlan ? runPlan.getSeats(role)[recorded.seatIndex] : undefined;
      return recordedSeatFact(recordedSeat?.id, recorded.seatIndex, freeSeatBar, inexpressibleSeatIds);
    }
  }
  if (runPlan.getSeats('review').length > 0 && sameFamily === undefined) {
    return { ok: false, transient: true };
  }
  // The history assembly and the pure selection are the shared gathering's
  // (SR4a2): the preview derives the same seat from the same records.
  const hardBar = [...freeSeatBar, ...inexpressibleSeatIds];
  if (restingSeatIds.length > 0) {
    const preferred = selectImplementerSeatFromLane({
      plan: runPlan,
      role,
      attemptRecords,
      entries,
      runId: record.runId,
      ineligibleSeatIds: withinBudget(hardBar, restingSeatIds, runPlan.getSeats(role)),
      round: selectionRound,
    });
    if (preferred.ok) {
      return { ok: true, seatIndex: preferred.seatIndex };
    }
  }
  const selected = selectImplementerSeatFromLane({
    plan: runPlan,
    role,
    attemptRecords,
    entries,
    runId: record.runId,
    ineligibleSeatIds: hardBar,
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
      ineligibleSeatIds: inexpressibleSeatIds,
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

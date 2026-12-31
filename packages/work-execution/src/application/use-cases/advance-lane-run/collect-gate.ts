/** The `act collect` and `act gate` steps of AdvanceLaneRunUseCase (AL-2). */
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { CollectAttemptArtifactsRequest, CollectAttemptArtifactsResult } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import { classifyGateCommandInfrastructureFailure, type GateInfrastructureCheckResult } from '../../../domain/lane-run-decider.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { GatePredicateResult } from '../../ports/out/GatePredicatePort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import type { AttemptDiffFactsResult } from '../../ports/out/AttemptDiffFactsPort.out-port.js';
import type { ProjectProfileReadPort } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { TargetedGateRerunResult } from '../AdvanceLaneRunUseCase.use-case.js';
import { REVIEW_PROMPT_FRAMING_RESERVE_BYTES, screenFailingFile } from '@fleet/evidence-and-acceptance';
import type { ReviewEmbedLimits, ReviewRoleEmbedLimits } from '@fleet/evidence-and-acceptance';
import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';
import { LANE_RUN_GATE_FAILURE_TAIL_MAX_BYTES, laneRunJournalState, readLaneRunGateFailure } from '../../../domain/lane-run-journal.js';
import type { LaneRunGateFailure, LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { classifyQuarantinedGateFailure } from '../../../domain/gate-flake-quarantine.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import { BASE_REFRESH_REASON_CODE, decideBaseRefresh } from '../../../domain/base-refresh.js';
import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { diffCheckRefusalOf } from '../../../domain/lane-diff-check.js';
import { isPlatformRepository } from '../../../domain/ci-gate-parity.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import { gitFolderChangeDetail } from '../../../domain/git-folder-change.js';
import { isStoppedHead, type LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, performPark, refusedResult } from './step-context.js';
import {
  classifyCollectManifestRead, FROZEN_MANIFEST_UNREADABLE_DETAIL, frozenManifestUnreadableRetryOf, INTENT_KEY_SPENT_DETAIL,
  INTENT_KEY_SPENT_MAX_REFUSALS, INTENT_KEY_SPENT_RESET_DETAIL, intentKeySpentCountOf, manifestExpectedArtifacts,
  readFrozenBriefVerified, readFrozenManifestVerified,
} from './frozen-manifest.js';
import { historyEntryOf } from '../../../domain/seat-selection.js';
import { stoppedAttemptAdvancedHead } from './facts.js';
import { startReviewsInFlight } from './review-fix.js';
import { conductedRunnerOf } from './conducted-host.js';
import { worktreeRecoveryPatchInputsValid } from './prepare-dispatch.js';
import { keepPublishedHead, PUBLISHED_HEAD_KEPT_DETAIL } from './published-head.js';
import { takeEditsOut } from './take-edits-out.js';
import { editOnlyUnknownDetail } from '../CommitEditOnlyAttemptUseCase.use-case.js';

/**
 * The `act collect` decision (K4-6): collect an ended attempt's artifacts
 * through `CollectAttemptArtifactsPort`, running the edit-only commit step
 * (`CommitEditOnlyAttemptPort`) first when the attempt ran under agy. A
 * commit refusal parks for the owner on the next advance, unknown parks as
 * ambiguous, and a collect refusal journals `collect-refused`.
 */
export async function performCollect(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const result = await performCollectPass(ctx, record, gathered, decision, request);
  // CB26: the spent-key streak is structural. Whatever path the pass took (an
  // early wait, a refusal, a collect), only a duplicate-key refusal of the key
  // (or the park it ends in) continues the streak; any other outcome resets it.
  const spent = (result.outcome === 'refused' && result.journalRefusal === 'duplicate-key') ||
    (result.outcome === 'parked' && result.reason === 'intent-key-spent');
  const latest = gathered.latestAttempt;
  if (!spent && latest !== null) {
    await journalSpentKeyEntry(ctx, record, latest, decision.key, request, 'reset');
  }
  return result;
}

async function performCollectPass(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const collect = ctx.deps.collectAttemptArtifacts;
  if (collect === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const commitEditOnlyAttempt = ctx.deps.commitEditOnlyAttempt;
  // SN1: the commit step runs for every runner now — a not-edit-only seat
  // with a dirty worktree at its dispatch head is normalized here too — so a
  // missing port is a wiring failure for every attempt.
  if (commitEditOnlyAttempt === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  // RSTPARK1b: an unreadable frozen manifest is transient. Wait (bounded, per
  // collect key) BEFORE the intent, so an initial wait appends no run-journal
  // intent; the same wait runs again in `runCollectBody` for a reconciled key.
  if (isCollectable(gathered, latest)) {
    const early = await classifyCollectManifestRead(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
    if (early.kind === 'manifest-unreadable' && early.unresolvableHost !== true) {
      const waited = await waitOnUnreadableCollectManifest(ctx, record, latest, decision.key, request);
      if (waited !== null) {
        return waited;
      }
    }
  }
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
  if (intentRefusal !== null) {
    if (intentRefusal.journalRefusal === 'duplicate-key') {
      const parked = await parkOnSpentCollectKey(ctx, record, gathered, latest, decision.key, request);
      if (parked !== null) {
        return parked;
      }
    }
    return refusedResult(intentRefusal);
  }
  return runCollectBody(ctx, record, gathered, decision, request, decision.key);
}

/** An ended attempt, or one stopped at its limit whose stop recorded a new commit, with a completion receipt. */
function isCollectable(gathered: GatheredLaneRunFacts, latest: AttemptRecord): boolean {
  return latest.completionReceipt !== null &&
    (latest.state === 'ended' || (latest.state === 'cancelled' && gathered.facts.attempt?.stoppedHead !== undefined));
}

/** Collect a stopped attempt at the commit its stop recorded; a worktree that is not clean at that commit is refused. */
async function collectStoppedAttempt(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  collectRequest: CollectAttemptArtifactsRequest,
): Promise<CollectAttemptArtifactsResult> {
  const collect = ctx.deps.collectAttemptArtifacts;
  const stoppedHead = gathered.facts.attempt?.stoppedHead;
  if (collect?.collectStoppedAttemptArtifacts === undefined || stoppedHead === undefined) {
    return { outcome: 'refused', reason: 'The stopped attempt has no new commit to collect' };
  }
  const expectedHeadCommit = await stoppedAttemptAdvancedHead(ctx, latest, gathered.attemptRecords);
  if (expectedHeadCommit === null || !isStoppedHead(expectedHeadCommit, stoppedHead)) {
    return { outcome: 'refused', reason: 'The worktree is no longer clean at the commit the stop recorded' };
  }
  return collect.collectStoppedAttemptArtifacts({ ...collectRequest, expectedHeadCommit });
}

/**
 * Record what an ended attempt used when its collection is refused before the
 * collect port is asked (the port records its own refusals). It runs before the
 * refusal is journalled: a crash in between repeats this body, and the
 * recording may be repeated. It never changes the refusal.
 */
async function recordRefusedAttemptUsage(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<void> {
  try {
    await ctx.deps.collectAttemptArtifacts?.recordEndedAttemptUsage?.(latest.id);
  } catch {
    // Best effort: the refusal is already decided.
  }
}

/**
 * The collect body after its intent (K4-6): the frozen artifact list is
 * read before any write, the edit-only commit step runs first for an agy
 * attempt, then the collection. Both steps are safe to repeat — the commit
 * reads `already-committed`, a collected record is not collected twice —
 * so the collect reconcile (K4-7) runs this same body under the pending
 * key instead of appending a second intent.
 */
export async function runCollectBody(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>,
  request: AdvanceLaneRunRequest,
  key: string,
): Promise<AdvanceLaneRunResult> {
  const collect = ctx.deps.collectAttemptArtifacts;
  if (collect === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  // Shared by the act and the reconcile: no attempt is collected without its
  // edit-only commit step (SN1: for every runner, not only agy).
  if (ctx.deps.commitEditOnlyAttempt === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const receipt = latest.completionReceipt;
  if (receipt === null || !isCollectable(gathered, latest)) {
    await recordRefusedAttemptUsage(ctx, latest);
    const resultRefusal = await appendRunResult(ctx, request, key, 'refused', 'no-completion-receipt');
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'refused', reasonCode: 'no-completion-receipt' };
  }
  // The frozen artifact list is read before any write: an absent or unreadable
  // manifest, a manifest that does not verify against the attempt's recorded
  // digest (SEC-5b), or an unreadable expectedArtifacts refuses the collect
  // before the edit-only commit touches git.
  const classified = await classifyCollectManifestRead(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
  // RSTPARK1b: wait (bounded, per collect key) before the refusal below. An
  // unresolvable recorded host is permanent and never waits.
  if (classified.kind === 'manifest-unreadable' && classified.unresolvableHost !== true) {
    const waited = await waitOnUnreadableCollectManifest(ctx, record, latest, key, request);
    if (waited !== null) {
      return waited;
    }
  }
  // Only a throwing or null read (`manifest-unreadable`) is transient and
  // resumable; a digest mismatch is permanent. The detail token tells the
  // resume which, and the digest check is never weakened.
  const expectedArtifacts = classified.kind === 'verified' ? manifestExpectedArtifacts(classified.manifest) : null;
  if (expectedArtifacts === null) {
    const refusalDetail =
      classified.kind === 'manifest-unreadable' || classified.kind === 'digest-mismatch' ? classified.kind : null;
    await recordRefusedAttemptUsage(ctx, latest);
    const resultRefusal = await appendRunResult(ctx, request, key, 'refused', 'collect-refused', refusalDetail);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'refused', reasonCode: 'collect-refused' };
  }
  const commitEditOnlyAttempt = ctx.deps.commitEditOnlyAttempt;
  // A stopped attempt is collected only for a new commit on a clean worktree, where this step has
  // nothing to commit; `collectStoppedAttempt` reads both again.
  const stopped = latest.state === 'cancelled';
  let collectedDetail: string | null = null;
  if (!stopped) {
    const committed = await commitEditOnlyAttempt.commitEditOnlyAttempt({
      attemptId: latest.id,
      nowIso: request.nowIso,
    });
    if (committed.outcome === 'refused') {
      // SN1 / CB8: edits outside the owned paths, diff-check findings and
      // staged-content findings each carry their own reason code now, and
      // all three preserve and normalize the worktree before the refusal is
      // journalled, so the next attempt starts from a clean worktree; other
      // refusals keep `edit-only-refused`.
      const reasonCode: LaneRunResultReasonCode =
        committed.reason === 'outside-allowed-paths'
          ? 'edits-outside-owned-paths'
          : committed.reason === 'diff-findings'
            ? 'edit-only-diff-findings'
            : committed.reason === 'staged-content-findings'
              ? 'staged-content-findings'
              : 'edit-only-refused';
      await recordRefusedAttemptUsage(ctx, latest);
      const normalize = reasonCode !== 'edit-only-refused';
      // SN1: the refused result is journaled BEFORE anything is reset or
      // cleaned. If the append fails, the worktree is untouched, so a re-run
      // reads the same refusal and parks; it can never see a clean tree and
      // collect over a refusal that was never recorded.
      // The commit's own closed refusal (never a finding text) is the detail of a result that has no code of its own.
      const resultRefusal = await appendRunResult(
        ctx, request, key, 'refused', reasonCode, reasonCode === 'edit-only-refused' ? committed.reason : null,
      );
      if (resultRefusal !== null) {
        return refusedResult(resultRefusal);
      }
      if (normalize) {
        await normalizeRefusedWorktree(ctx, latest);
      }
      return { outcome: 'acted', step: decision.step, key, result: 'refused', reasonCode };
    }
    if (committed.outcome === 'unknown') {
      await recordRefusedAttemptUsage(ctx, latest);
      const resultRefusal = await appendRunResult(
        ctx,
        request,
        key,
        'ambiguous',
        'edit-only-unknown',
        editOnlyUnknownDetail(committed.step, committed.code),
      );
      if (resultRefusal !== null) {
        return refusedResult(resultRefusal);
      }
      return { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'edit-only-unknown' };
    }
    // A head without the published one can never be pushed: it is known here, before the gate and the reviews.
    // A stopped attempt's head is a strict descendant of the head it started from, so it needs no check.
    const published = await keepPublishedHead(ctx, record, gathered, latest, request);
    if (published.kind === 'refused' || published.kind === 'unknown') {
      await recordRefusedAttemptUsage(ctx, latest);
      const [result, reasonCode] = published.kind === 'refused'
        ? (['refused', 'collect-refused'] as const)
        : (['ambiguous', 'edit-only-unknown'] as const);
      const resultRefusal = await appendRunResult(ctx, request, key, result, reasonCode, published.detail);
      if (resultRefusal !== null) {
        return refusedResult(resultRefusal);
      }
      return { outcome: 'acted', step: decision.step, key, result, reasonCode };
    }
    collectedDetail = published.kind === 'rebuilt' ? PUBLISHED_HEAD_KEPT_DETAIL : null;
  }
  const collectRequest: CollectAttemptArtifactsRequest = {
    attemptId: latest.id,
    workOrderId: record.workOrderId,
    expectedArtifacts,
    completionReceipt: receipt,
  };
  const collected = stopped
    ? await collectStoppedAttempt(ctx, gathered, latest, collectRequest)
    : await collect.collectAttemptArtifacts(collectRequest);
  if (collected.outcome === 'collected') {
    // Refuse early: a head that a required reviewer role cannot take, or one past the policy's
    // line/file limits, parks here, before the gate and the review spend time. Unreadable facts or
    // absent wiring never park (the review refuses later, as today). The facts are read at most once
    // for this collect step; both checks use that one read.
    // A head the clone has not received yet is measured by the receive step.
    const head = collected.artifacts.headCommit;
    const oversize = cloneHoldsHead(latest, head) ? await oversizeDetailToPark(ctx, record, gathered, latest, head) : null;
    if (oversize !== null) {
      const parkRefusal = await appendRunResult(ctx, request, key, 'completed', 'diff-too-large', oversize);
      if (parkRefusal !== null) {
        return refusedResult(parkRefusal);
      }
      return performPark(ctx, record, 'diff-too-large', null, gathered.facts.state, request);
    }
    return journalCollected(ctx, request, key, decision, collectedDetail);
  }
  const resultRefusal = await appendRunResult(ctx, request, key, 'refused', 'collect-refused');
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key, result: 'refused', reasonCode: 'collect-refused' };
}

/** Whether the project's clone has `headCommit`: always for a worktree of it, else once it was received. */
function cloneHoldsHead(attempt: AttemptRecord, headCommit: string): boolean {
  return attempt.laneFolder?.form !== 'own' || attempt.laneFolder.receivedHead === headCommit;
}

/**
 * The journalled detail of a head too large for the policy or for a required reviewer role, or null when it fits, cannot
 * be measured, or was already parked for its size and resumed. One read of the head's diff facts.
 */
export async function oversizeDetailToPark(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  headCommit: string,
): Promise<string | null> {
  const facts = await attemptDiffFactsOnce(ctx, latest, headCommit);
  const oversize = policyOversizeDetailOf(ctx, facts) ?? (await oversizeDetailOf(ctx, record, latest, facts));
  if (oversize === null) {
    return null;
  }
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  return wasOversizeHeadResumed(entries, gathered.attemptRecords, headCommit) ? null : oversize;
}

/** Journal a within-limits (or already-parked-and-resumed) collect as `collected`. */
async function journalCollected(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  key: string,
  decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>,
  collectedDetail: string | null,
): Promise<AdvanceLaneRunResult> {
  const resultRefusal = await appendRunResult(ctx, request, key, 'completed', 'collected', collectedDetail);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'collected' };
}

/**
 * Whether `headCommit` belongs to a `diff-too-large` result that was parked and
 * then resumed in this run: a `result` with `reasonCode: 'diff-too-large'`,
 * directly followed by a `conduct` into `parked`. The journal does not say why a run parked, so a
 * `collected` result or any other state in between means the park was not the size park.
 * The result's step key gives the attempt ordinal whose recorded head is the
 * candidate. A null ordinal or a missing attempt record proves nothing.
 */
function wasOversizeHeadResumed(
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
  headCommit: string,
): boolean {
  let pendingOrdinal: number | null = null;
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.reasonCode === 'diff-too-large') {
      const parsed = parseLaneRunKey(entry.key);
      pendingOrdinal = parsed?.kind === 'step' ? parsed.attemptOrdinal : null;
      continue;
    }
    if (entry.kind === 'result' && entry.reasonCode === 'collected') {
      pendingOrdinal = null;
      continue;
    }
    if (entry.kind !== 'conduct' || pendingOrdinal === null) {
      continue;
    }
    const head = attemptRecords[pendingOrdinal - 1]?.artifacts?.headCommit ?? null;
    if (entry.state === 'parked' && head === headCommit) {
      return true;
    }
    pendingOrdinal = null;
  }
  return false;
}

/** The most digits a size shows in the journalled detail, so the whole token fits the journal's 64-character detail pattern. */
const OVERSIZE_DETAIL_MAX = 9_999_999;

function detailNumber(value: number): string {
  return String(Math.min(OVERSIZE_DETAIL_MAX, Math.max(0, Math.floor(value))));
}

/** `policy.conductor.maxDiffLines` default for the collect-step size park. */
const DEFAULT_MAX_DIFF_LINES = 1500;
/** `policy.conductor.maxDiffFiles` default for the collect-step size park. */
const DEFAULT_MAX_DIFF_FILES = 30;

/**
 * The park's journalled detail: a lowercase token of digits and a closed role name,
 * `p<patch>-g<generated>-b<brief>-l<limit>-<role>` (the journal accepts only such tokens; each size is
 * capped at seven digits, so the longest token is 54 characters).
 */
function oversizeDetail(
  sizes: { readonly patch: number; readonly generated: number },
  brief: number,
  limit: number,
  role: ReviewRoleEmbedLimits['role'],
): string {
  return `p${detailNumber(sizes.patch)}-g${detailNumber(sizes.generated)}-b${detailNumber(brief)}-l${detailNumber(limit)}-${role}`;
}

/** What one role can take of a head: the largest diff any of its seats embeds, given the brief it carries. */
function roleDiffCapacity(role: ReviewRoleEmbedLimits, briefBytes: number): number {
  let best = Number.NEGATIVE_INFINITY;
  for (const seat of role.seats) {
    const promptRoom = seat.promptBytes === null ? Infinity : seat.promptBytes - briefBytes - REVIEW_PROMPT_FRAMING_RESERVE_BYTES;
    const capacity = Math.min(seat.diffBytes ?? Infinity, promptRoom);
    best = Math.max(best, capacity);
  }
  // Never clamped at zero: a brief that alone exceeds a prompt cap leaves a negative room, and then even an empty
  // diff does not fit (patch 0 is above a negative capacity).
  return best;
}

/** The UTF-8 length of the frozen brief a brief-check prompt carries, or null when it cannot be read and verified. */
async function frozenBriefBytesOf(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<number | null> {
  try {
    const frozen = await readFrozenBriefVerified(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
    return frozen.kind === 'verified' ? new TextEncoder().encode(frozen.prose).length : null;
  } catch {
    return null;
  }
}

/**
 * The single read of the collected head's diff facts for one collect step. A port that is not
 * wired, a throwing read and every `unavailable` answer are the port's own answers; the caller
 * decides what each means. Never throws.
 */
async function attemptDiffFactsOnce(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  headCommit: string,
): Promise<AttemptDiffFactsResult | null> {
  const port = ctx.deps.attemptDiffFacts;
  if (port === undefined) {
    return null;
  }
  try {
    return await port.readAttemptDiffFacts({ attemptId: latest.id, headCommit });
  } catch {
    return null;
  }
}

/** A safe positive-integer bound, or the fallback when the value is absent or invalid. */
function positiveIntBound(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * The journalled detail when the changed lines or the changed files pass the policy's limits, else null.
 * A value at its limit passes, and a head without counts (`unavailable`) is never over a limit here.
 */
function policyOversizeDetailOf(ctx: AdvanceStepContext, facts: AttemptDiffFactsResult | null): string | null {
  if (facts === null || facts.outcome !== 'read') {
    return null;
  }
  const maxLines = positiveIntBound(ctx.deps.maxDiffLines, DEFAULT_MAX_DIFF_LINES);
  const maxFiles = positiveIntBound(ctx.deps.maxDiffFiles, DEFAULT_MAX_DIFF_FILES);
  const lines = facts.changedLines;
  const files = facts.files.length;
  if (lines <= maxLines && files <= maxFiles) {
    return null;
  }
  return `l${detailNumber(lines)}-max${detailNumber(maxLines)}-f${detailNumber(files)}-max${detailNumber(maxFiles)}`;
}

/**
 * Finish the size decision of a collect that a stopped process left open; null when nothing is open.
 * A head collected without a journalled result is measured now. A journalled `diff-too-large` whose
 * park never followed parks before the run enters the gate or takes another park in `collecting`;
 * once a park followed, an operator resume continues without another check, unless a new head is
 * measured again. `entries` is the journal this pass was decided on: a journal that cannot be read
 * ends the pass before any decision, so it never reads as "not too large".
 */
export async function finishCollectSizeDecision(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: LaneRunDecision,
  entries: readonly LaneRunJournalEntryRecord[],
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const { latestAttempt: latest, facts: { state } } = gathered;
  if (
    state === 'collecting' && sizeParkIsOpen(entries) &&
    (decision.kind === 'park' || (decision.kind === 'enter' && decision.to === 'gating'))
  ) {
    return performPark(ctx, record, 'diff-too-large', null, state, request);
  }
  if (decision.kind !== 'reconcile' || decision.step !== 'collect' || latest?.state !== 'collected' || latest.artifacts === null) {
    return null;
  }
  if (
    !cloneHoldsHead(latest, latest.artifacts.headCommit) ||
    wasOversizeHeadResumed(entries, gathered.attemptRecords, latest.artifacts.headCommit)
  ) {
    return null;
  }
  const oversize = policyOversizeDetailOf(ctx, await attemptDiffFactsOnce(ctx, latest, latest.artifacts.headCommit));
  if (oversize === null) {
    return null;
  }
  const refusal = await appendRunResult(ctx, request, decision.key, 'reconciled', 'diff-too-large', oversize);
  return refusal === null ? performPark(ctx, record, 'diff-too-large', null, state, request) : refusedResult(refusal);
}

/** Whether the run's latest collect decision or park is a `diff-too-large` result that no park followed. */
function sizeParkIsOpen(entries: readonly LaneRunJournalEntryRecord[]): boolean {
  const latest = entries
    .filter((entry) => entry.kind === 'result'
      ? entry.reasonCode === 'diff-too-large' || entry.reasonCode === 'collected'
      : entry.kind === 'conduct' && entry.state === 'parked')
    .at(-1);
  return latest?.reasonCode === 'diff-too-large';
}

/** What the diff-facts read answered about the head: its sizes, a diff past the port's own measuring limits, or nothing usable. */
type CollectedPatchSizes =
  | { readonly kind: 'sized'; readonly patch: number; readonly generated: number }
  | { readonly kind: 'over-measuring-limit' };

/**
 * The journalled detail of a head too large to even measure (over the port's line, file or buffer
 * limit): such a head exceeds every review seat, so it parks as too large with this fixed token.
 */
const OVER_MEASURING_LIMIT_DETAIL = 'over-measuring-limit';

/**
 * The review diff's byte size and its generated-barrel share, from the facts already read for this
 * collect step. A head past the port's measuring limits (`unavailable` for being too large) is its
 * own answer; a real read failure, an unconfigured port or facts without a usable size read as
 * null (no park, as today).
 */
function collectedPatchSizes(facts: AttemptDiffFactsResult | null): CollectedPatchSizes | null {
  if (facts === null || facts.outcome !== 'read') {
    return facts !== null && facts.reason === 'too-large' ? { kind: 'over-measuring-limit' } : null;
  }
  const patch = facts.patchBytes;
  if (patch === undefined || !Number.isSafeInteger(patch) || patch < 0) {
    return null;
  }
  const generated = facts.generatedPatchBytes;
  return { kind: 'sized', patch, generated: generated !== undefined && Number.isSafeInteger(generated) && generated >= 0 ? generated : 0 };
}

/** The required reviewer roles' limits: `reviewer` always, `high-risk-reviewer` for a Tier 2 run. */
function requiredRoleLimits(limits: ReviewEmbedLimits, tier: number): readonly ReviewRoleEmbedLimits[] {
  return limits.roles.filter((role) => role.role === 'reviewer' || tier === 2);
}

/**
 * The journalled detail (digits and a closed role name only) when some required reviewer role has no
 * seat that can take the collected head's review prompt, else null. The `reviewer` role serves the
 * brief-check, which carries the frozen brief; the high-risk role's pre-merge carries none. A role
 * whose brief cannot be read is not checked. Generated barrel bytes are reported, never subtracted.
 * The facts were already read once for this collect step; nothing reads them again here.
 */
async function oversizeDetailOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  facts: AttemptDiffFactsResult | null,
): Promise<string | null> {
  const limits = ctx.deps.reviewEmbedLimits;
  if (limits === undefined) {
    return null;
  }
  const roles = requiredRoleLimits(limits, record.tier);
  if (roles.length === 0) {
    return null;
  }
  const sizes = collectedPatchSizes(facts);
  if (sizes === null) {
    return null;
  }
  if (sizes.kind === 'over-measuring-limit') {
    return OVER_MEASURING_LIMIT_DETAIL;
  }
  for (const role of roles) {
    const brief = role.role === 'reviewer' ? await frozenBriefBytesOf(ctx, latest) : 0;
    if (brief === null) {
      continue;
    }
    const capacity = roleDiffCapacity(role, brief);
    if (sizes.patch > capacity) {
      return oversizeDetail(sizes, brief, capacity, role.role);
    }
  }
  return null;
}

/**
 * CB26: journals one entry of the spent-key count under a deterministic id: a
 * refusal (`<prefix><n>`) or, when a pass ends in any other outcome, a reset
 * marker (`<prefix>reset:<total>`) so the count stays consecutive. A reset never
 * throws; a refusal that cannot be listed or written propagates to the caller.
 */
async function journalSpentKeyEntry(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  key: string,
  request: AdvanceLaneRunRequest,
  kind: 'refusal' | 'reset',
): Promise<void> {
  const journal = ctx.deps.executionJournal;
  if (journal.appendJournalEntry === undefined) {
    return;
  }
  try {
    const prefix = `${latest.id}:collect:${key}:${INTENT_KEY_SPENT_DETAIL}:`;
    const count = intentKeySpentCountOf(await journal.listJournalEntriesForAttempt(latest.id), ctx.deps.isProxy ?? (() => false), prefix);
    if (kind === 'reset' && count.sinceReset === 0) {
      return;
    }
    await journal.appendJournalEntry({
      id: kind === 'reset' ? `${prefix}reset:${count.total}` : `${prefix}${count.total + 1}`,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'collect',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'refused',
      sessionId: null,
      detail: kind === 'reset' ? INTENT_KEY_SPENT_RESET_DETAIL : INTENT_KEY_SPENT_DETAIL,
    });
  } catch (error) {
    if (kind === 'refusal') {
      throw error;
    }
    // A reset marker is advisory: a journal that cannot be written leaves the collected result as it was.
  }
}

/**
 * CB26: a collect intent refused `duplicate-key` means its key is spent and the
 * decider rebuilt it. Each such refusal is journalled; the third consecutive one
 * (a pass ending in any other outcome resets the count) parks the run
 * `intent-key-spent` instead of looping silently. An unreadable attempt journal
 * fails closed: the count reads at the bound and the run parks on the first
 * refusal. Null only under the bound after a recorded refusal; a list or
 * refusal-write failure parks, and so does a journal without `appendJournalEntry`.
 * A park that cannot be saved, or whose save throws, is a typed `save-refused` refusal (never `journal-refused`). Never throws.
 */
async function parkOnSpentCollectKey(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  key: string,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const journal = ctx.deps.executionJournal;
  const park = async (): Promise<AdvanceLaneRunResult> => {
    try {
      return await performPark(ctx, record, 'intent-key-spent', null, gathered.facts.state, request);
    } catch {
      return { outcome: 'refused', reason: 'save-refused' };
    }
  };
  if (journal.appendJournalEntry === undefined) {
    return park();
  }
  let underBound: boolean;
  try {
    const prefix = `${latest.id}:collect:${key}:${INTENT_KEY_SPENT_DETAIL}:`;
    const count = intentKeySpentCountOf(await journal.listJournalEntriesForAttempt(latest.id), ctx.deps.isProxy ?? (() => false), prefix);
    underBound = count.sinceReset + 1 < INTENT_KEY_SPENT_MAX_REFUSALS;
    if (underBound) {
      await journalSpentKeyEntry(ctx, record, latest, key, request, 'refusal');
    }
  } catch {
    return park();
  }
  return underBound ? null : park();
}

/**
 * Journals one counted wait for an unreadable frozen manifest at collect and
 * returns the waiting result, or null when the collect must proceed to its
 * refusal (budget spent for this collect key, journal unreadable or
 * unwritable). The count is per collect key, so a resume's `/retry<n>` key
 * restarts the bound. Never throws.
 */
async function waitOnUnreadableCollectManifest(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  key: string,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const journal = ctx.deps.executionJournal;
  if (journal.appendJournalEntry === undefined) {
    return null;
  }
  try {
    const entries: unknown = await journal.listJournalEntriesForAttempt(latest.id);
    const prefix = `${latest.id}:collect:${key}:${FROZEN_MANIFEST_UNREADABLE_DETAIL}:`;
    const retry = frozenManifestUnreadableRetryOf(entries, 'collect', ctx.deps.isProxy ?? (() => false), prefix);
    if (retry.kind !== 'wait') {
      return null;
    }
    await journal.appendJournalEntry({
      id: `${prefix}${retry.count + 1}`,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'collect',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'refused',
      sessionId: null,
      detail: FROZEN_MANIFEST_UNREADABLE_DETAIL,
    });
    return { outcome: 'waiting', reason: 'manifest-unreadable' };
  } catch {
    return null;
  }
}

/**
 * SN1 / CB8: after a `diff-findings`, `outside-allowed-paths` or
 * `staged-content-findings` commit refusal the worktree keeps edits outside
 * the owned paths. They are saved as a patch outside the worktree
 * (deterministic path `<worktree>.<attempt>.outside-owned.patch`) and then
 * taken out with the reverse of that patch, so only what the patch holds
 * leaves the worktree. A missing port, invalid patch inputs, an attempt
 * without a conducted runner, or a step that cannot be done leaves the
 * worktree as it is and never blocks the refusal: the refused journal result
 * (the refusal's own reason code) and the `step-refused` / `collect` park
 * happen regardless.
 */
async function normalizeRefusedWorktree(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
): Promise<void> {
  const { worktreeRecovery, savedEdits } = ctx.deps;
  if (worktreeRecovery === undefined) {
    return;
  }
  const runner = conductedRunnerOf(latest);
  if (runner === null || !worktreeRecoveryPatchInputsValid(latest.worktreePath, latest.id)) {
    return;
  }
  await takeEditsOut(
    { worktreeRecovery, savedEdits },
    {
      worktreePath: latest.worktreePath,
      patchPath: latest.worktreePath + '.' + latest.id + '.outside-owned.patch',
      recordedHost: runner,
    },
  );
}

/** `acceptanceChecks` of a frozen manifest: a non-empty array of non-empty strings, else null. */
export function manifestAcceptanceChecks(manifest: Record<string, unknown> | null): readonly string[] | null {
  if (manifest === null) {
    return null;
  }
  const value = manifest.acceptanceChecks;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)
  ) {
    return null;
  }
  return value as readonly string[];
}

/**
 * KF-13a: record one verification receipt per acceptance check of the frozen
 * brief at the collected head before the gate's run-result is appended. The
 * frozen manifest is read digest-verified here (SEC-5b): an absent manifest
 * (nothing recorded to read) keeps today's skip; anything read but not
 * verified fails closed. When wiring or manifest checks are absent nothing
 * is recorded; every other failure fails closed — `false` makes the gate
 * `ambiguous` / `gate-unknown`, never a throw: acceptance is never attempted
 * without the gate's evidence.
 */
/** The `gate-passed` detail of a gate that covered only its fast phase (GATEPHASE). */
export const PHASED_GATE_PASS_DETAIL = 'phased';

/** The same, for a fast phase that passed only on its targeted rerun. */
export const PHASED_RERUN_GATE_PASS_DETAIL = 'phased-after-targeted-rerun';

/** The id a gate intent carries when the run takes its test suites from CI; a gate intent has none otherwise. */
export const SUITES_IN_CI_ID = 'suites-in-ci';

/**
 * Whether this run takes its test suites from CI. The run's first gate intent decides for its whole life; before one
 * exists, the setting does, and only for a work order of this platform's own repository, whose `gate` runs those suites.
 */
export async function suitesInCiOf(ctx: AdvanceStepContext, record: LaneRunRecord): Promise<boolean> {
  for (const entry of await ctx.deps.runJournal.listForRun(record.runId)) {
    const parsed = entry.kind === 'intent' && entry.key !== null ? parseLaneRunKey(entry.key) : null;
    if (parsed !== null && parsed.kind === 'step' && parsed.step === 'gate') {
      return entry.mintedId === SUITES_IN_CI_ID;
    }
  }
  if (ctx.deps.gatePhases !== true || ctx.deps.slowSuitesInCi !== true || ctx.deps.workOrderRepo === undefined) {
    return false;
  }
  const workOrder = await ctx.deps.workOrderRepo.findWorkOrderById(record.workOrderId);
  return workOrder !== null && isPlatformRepository(workOrder.repository);
}

export async function recordGateReceipts(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  key: string,
  request: AdvanceLaneRunRequest,
  results: readonly GatePredicateResult[],
  commandIndexes?: readonly number[],
): Promise<string | null> {
  const gateReceipts = ctx.deps.gateReceipts;
  if (gateReceipts === undefined) {
    return null;
  }
  // Every read and write below is guarded: a throw is a fixed detail code (gate-unknown),
  // never an exception out of the gate step.
  try {
    return await recordGateReceiptsGuarded(ctx, record, latest, key, request, results, gateReceipts, commandIndexes);
  } catch {
    return 'receipt-store-error';
  }
}

async function recordGateReceiptsGuarded(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  key: string,
  request: AdvanceLaneRunRequest,
  results: readonly GatePredicateResult[],
  gateReceipts: NonNullable<AdvanceStepContext['deps']['gateReceipts']>,
  commandIndexes?: readonly number[],
): Promise<string | null> {
  // The manifest read verifies the digest itself (SEC-5b): the gate receipts
  // never depend on a check made in another step. An absent manifest (nothing
  // recorded to read) keeps today's skip; anything read but not verified
  // fails closed, never trusting a changed manifest.
  const read = await readFrozenManifestVerified(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
  if (read.kind === 'absent') {
    return null;
  }
  if (read.kind === 'unverified') {
    return 'manifest-unverified';
  }
  const manifest = read.manifest;
  const checks = manifestAcceptanceChecks(manifest);
  if (checks === null || latest.artifacts === null) {
    return null;
  }
  const reviewAssessment = ctx.deps.reviewAssessment;
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (reviewAssessment === undefined || workOrderRepo === undefined) {
    return 'receipt-store-not-wired';
  }
  const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
  if (workOrder === null) {
    return 'work-order-missing';
  }
  // The implementer of an attempt is the model that ran it — the same value
  // the review step opens the evidence assessment with — so a fix attempt
  // from another seat opens the assessment its review reopens, never a
  // `head-mismatch`.
  const runnerModel = historyEntryOf(latest).model;
  const modelAssignment = manifest.modelAssignment;
  const manifestModel =
    modelAssignment !== null && typeof modelAssignment === 'object'
      ? (modelAssignment as { readonly model?: unknown }).model
      : null;
  // The manifest's model names only a first-pass writer: a fix attempt with no
  // recorded model has an unknown writer, so the gate fails closed (as the
  // review step refuses it) rather than name the first-pass seat.
  const recorded = runnerModel !== null && runnerModel.trim().length > 0 ? runnerModel : null;
  const implementerModel = recorded ?? (latest.kind === 'fix' ? null : manifestModel);
  if (typeof implementerModel !== 'string' || implementerModel.trim().length === 0) {
    return 'implementer-unknown';
  }
  const commandResults = results.filter((result) => result.kind === 'command');
  // One result per check, and distinct names: a repeated name would let one
  // recorded receipt stand for two checks in the assessment.
  // A phase of a two-phase gate covers only its own commands: the receipts of those checks are recorded here,
  // while the assessment below still requires every check.
  const covered = commandIndexes ?? checks.map((_, index) => index);
  if (
    commandResults.length !== covered.length ||
    new Set(checks).size !== checks.length ||
    covered.some((index) => !Number.isInteger(index) || index < 0 || index >= checks.length)
  ) {
    return 'receipt-checks-mismatch';
  }
  const opened = await reviewAssessment.openReviewAssessment({
    attemptId: latest.id,
    projectId: workOrder.projectId,
    candidateHeadSha: latest.artifacts.headCommit,
    policyRevision: record.runPolicyRevision,
    implementerModel: implementerModel.trim(),
    requiredChecks: checks,
  });
  if (opened.outcome !== 'open') {
    return opened.reason === 'unreadable' ? 'assessment-store-unreadable' : 'assessment-' + opened.reason;
  }
  const diffRefusal =
    ctx.deps.isProxy === undefined ? null : diffCheckRefusalOf(results, ctx.deps.isProxy);
  const hasDiffCheckSkip =
    diffRefusal !== null && commandResults.some((result) => result.detail === 'skipped (diff-check)');
  const outcome = await gateReceipts.recordGateReceipts({
      attemptId: latest.id,
      projectId: workOrder.projectId,
      candidateHeadSha: latest.artifacts.headCommit,
      hostId: latest.runner?.hostName ?? 'unknown',
      policyRevision: record.runPolicyRevision,
      completedAtIso: request.nowIso,
      evidenceRef: hasDiffCheckSkip
        ? 'run-journal:' + key + '#skipped-diff-check:' + diffRefusal.code
        : 'run-journal:' + key,
      receipts: covered.map((checkIndex, position) => ({
        procedureName: checks[checkIndex]!,
        result: commandResults[position]!.verdict,
        exitCode: commandResults[position]!.exitCode,
        ...(commandResults[position]!.coverage !== undefined
          ? { coverage: commandResults[position]!.coverage }
          : {}),
        ...(diffRefusal !== null && commandResults[position]!.detail === 'skipped (diff-check)'
          ? { failingFile: screenFailingFile(diffRefusal.findings[0]!.path) }
          : commandResults[position]!.failingFile !== undefined
            ? { failingFile: commandResults[position]!.failingFile }
            : {}),
      })),
    });
  // A recorded answer counts only when every check got its receipt.
  return outcome.outcome === 'recorded' && outcome.count === covered.length ? null : 'receipt-unrecorded';
}

/**
 * The `act gate` decision (K4-6): evaluate the frozen acceptance spec at the
 * collected head through `EvaluateAttemptGatePort`; only the typed verdict
 * decides, never a reason string.
 */
export async function performGate(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const preCheck = await gatePreCheck(ctx, record, gathered, decision, request);
  if (preCheck !== null) {
    return preCheck;
  }
  // GU1: a retry run closes its ambiguous predecessor key first (`overtaken` /
  // `gate-unknown-retried`), so the lost read's key never becomes pending again
  // after the retry passes. A predecessor with a final result is left alone (a
  // congested predecessor is already `completed` / `gate-congested`; a resumed
  // predecessor is already `overtaken` / `intent-abandoned-by-operator`).
  if (decision.step === 'gate' && typeof decision.retry === 'number' && decision.retry >= 1) {
    const previous = buildLaneRunStepKey({
      runId: record.runId,
      round: decision.round,
      step: 'gate',
      seatIndex: decision.seatIndex,
      attemptOrdinal: null,
      head12: decision.head12,
      retry: decision.retry === 1 ? null : decision.retry - 1,
    });
    if (!previous.ok) {
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }
    const previousEntries = await ctx.deps.runJournal.listForKey(previous.key);
    const hasIntent = previousEntries.some((entry) => entry.kind === 'intent');
    const hasFinal = previousEntries.some((entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous');
    if (hasIntent && !hasFinal) {
      const closeRefusal = await appendRunResult(ctx, request, previous.key, 'overtaken', 'gate-unknown-retried');
      if (closeRefusal !== null) {
        return refusedResult(closeRefusal);
      }
    }
  }
  const inCi = await suitesInCiOf(ctx, record);
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, inCi ? SUITES_IN_CI_ID : null);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  return runGateBody(ctx, record, gathered, decision, request, decision.key, true);
}

/** The gate's pre-checks before its intent (K4-6): the wiring, the attempt's artifacts, the sealed collection. */
export async function gatePreCheck(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  if (ctx.deps.evaluateAttemptGate === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  // Only a sealed collection is gated: a missing or mismatched C1 manifest parks first.
  if (gathered.facts.attempt?.collection?.manifest !== 'sealed') {
    return performPark(ctx, record, 'artifacts-unsealed', null, gathered.facts.state, request);
  }
  return null;
}

/**
 * The run record as it is after the reviews started beside the gate, which may
 * have saved it. Null when it cannot be read, or the run is no longer in the
 * same state and round.
 */
async function recordAfterReviews(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
): Promise<LaneRunRecord | null> {
  try {
    const current = await ctx.deps.runRepo.get(record.runId);
    if (current === null || current.round !== record.round || current.parked !== null) {
      return null;
    }
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    return laneRunJournalState(entries, record.runId) === state ? current : null;
  } catch {
    return null;
  }
}

/**
 * The gate body after its intent (K4-6): evaluate the frozen acceptance
 * spec at the collected head and record the typed verdict's mapping. The
 * decision key's retry names the gate run (`/retry<n>`; none = run 0) and
 * is passed to the evaluation, so a congested run journals under its own
 * prefix and never seals the head against a later run (KF-30c2). A second
 * evaluation returns the first's stored outcome (S2b journals it once), so
 * the gate reconcile (K4-7) runs this same body under the pending key
 * instead of appending a second intent.
 */
export async function runGateBody(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>,
  request: AdvanceLaneRunRequest,
  key: string,
  startReview = false,
): Promise<AdvanceLaneRunResult> {
  const gate = ctx.deps.evaluateAttemptGate;
  if (gate === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const parsedKey = parseLaneRunKey(key);
  const gateRun = parsedKey !== null && parsedKey.kind === 'step' ? (parsedKey.retry ?? undefined) : undefined;
  // KS6: the evaluation is launched without being awaited, so the brief-check
  // starts beside it (the review runs while the gate runs; code-review is not
  // part of this lane). The settled outcome keeps a throwing port behaving
  // exactly as today — the throw leaves the advance — and leaves no rejection
  // unhandled.
  const gateOutcome = gate.evaluateAttemptGate({
    attemptId: latest.id,
    candidateHeadSha: latest.artifacts.headCommit,
    ...(gateRun === undefined ? {} : { gateRun }),
    // GATEPHASE: the gate before review is the fast phase; the slow phase runs in the accept step.
    ...(ctx.deps.gatePhases === true ? { phase: 'fast' as const } : {}),
    ...(await suitesInCiOf(ctx, record) ? { slowInCi: true as const } : {}),
    // ASYNC-GATE: the gate's commands run as detached host jobs, so this call
    // answers `pending` instead of holding the pass while they run.
    allowPending: true,
  }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (startReview) {
    // The reconcile must never start a second review, so only the act starts
    // them; the reviews' intents and results are appended between the gate's
    // intent and the gate's result.
    await startReviewsInFlight(ctx, record, gathered, request);
  }
  const settled = await gateOutcome;
  if (!settled.ok) {
    throw settled.error;
  }
  const verdict = settled.value;
  if (verdict.verdict === 'pending') {
    // Nothing is journalled: the intent stays pending, so the next pass
    // reconciles this gate by polling the same jobs (never a second run).
    return { outcome: 'waiting', reason: 'gate-pending' };
  }
  if (startReview) {
    const current = await recordAfterReviews(ctx, record, gathered.facts.state);
    if (current === null) {
      return { outcome: 'refused', reason: 'save-refused' };
    }
    record = current;
  }
  // AB-CB17B (fix round 2): the infrastructure classifier runs BEFORE any
  // receipt is recorded. The receipts inspect `verdict.results` as given,
  // so a malformed results array (a throwing Proxy above all) used to make
  // the receipt recording fail first and fail the whole gate to
  // `ambiguous` / `gate-unknown`; the required path for malformed results
  // is the ordinary `gate-failed`, and nothing trustworthy can be
  // receipted from them. A failed verdict with an unwired `isProxy`
  // detector cannot be told apart from a malformed one, so it takes the
  // same ordinary `gate-failed` path and no receipts are read from it.
  const isProxy = ctx.deps.isProxy;
  const infra: GateInfrastructureCheckResult | null = verdict.verdict !== 'failed'
    ? null
    : isProxy === undefined
      ? { ok: false, error: 'invalid-input' }
      : classifyGateCommandInfrastructureFailure(verdict.results ?? [], isProxy);
  if (verdict.verdict === 'passed' || verdict.verdict === 'failed') {
    if (infra !== null && !infra.ok) {
      // Results the classifier could not read safely (a Proxy, a throwing
      // getter, a non-array) are never read here either: only a plain-data
      // snapshot is used, and an unusable one records no gateFailure.
      const snapshot = isProxy === undefined ? null : snapshotPlainData(verdict.results ?? [], isProxy);
      const malformedFailure = snapshot !== null && snapshot.ok && Array.isArray(snapshot.value)
        ? await firstGateFailureOf(ctx, snapshot.value as readonly GatePredicateResult[], latest.artifacts.headCommit)
        : null;
      const malformedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-failed', null, malformedFailure);
      if (malformedRefusal !== null) {
        return refusedResult(malformedRefusal);
      }
      return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-failed' };
    }
    // KF-13a: record one verification receipt per acceptance check before the
    // run-result is appended; any failure fails closed to `gate-unknown`.
    const recorded = await recordGateReceipts(ctx, record, latest, key, request, verdict.results ?? [], verdict.commandIndexes);
    if (recorded !== null) {
      const resultRefusal = await appendRunResult(ctx, request, key, 'ambiguous', 'gate-unknown', recorded);
      if (resultRefusal !== null) {
        return refusedResult(resultRefusal);
      }
      return { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'gate-unknown' };
    }
  }
  if (verdict.verdict === 'failed' && infra !== null && infra.ok && !infra.infrastructureFailure) {
    const targeted = await runTargetedRerun(
      ctx, record, latest, decision, request, gathered, key, verdict.results ?? [], verdict.commandIndexes,
    );
    if (targeted !== null) {
      return targeted;
    }
  }
  if (verdict.verdict === 'passed') {
    // GATEPHASE: a pass that covered only the fast phase says so, so the accept step can tell that the slow
    // phase is still owed whatever the switch reads by then.
    const phasedDetail = verdict.commandIndexes !== undefined ? PHASED_GATE_PASS_DETAIL : null;
    const resultRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-passed', phasedDetail);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-passed' };
  }
  if (verdict.verdict === 'failed') {
    // AB-CB17B: an exit-127 gate failure is a missing gate toolchain, not a
    // code failure. When the first acceptance command (the install step)
    // exited 127, or every command exited 127, the run parks immediately
    // from `gating` without advancing round or cursors; a later command's
    // 127 after an earlier command passed stays an ordinary `gate-failed`.
    // A malformed results array (`!infra.ok`) already took the ordinary
    // path above — unknown is never treated as infrastructure failure.
    if (infra !== null && infra.ok && infra.infrastructureFailure) {
      const infraRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-failed', 'command-not-found',
        await firstGateFailureOf(ctx, verdict.results, latest.artifacts.headCommit));
      if (infraRefusal !== null) {
        return refusedResult(infraRefusal);
      }
      return performPark(ctx, record, 'gate-infrastructure', null, gathered.facts.state, request);
    }
    // BASE1b: a failure only outside the owned paths while main moved parks for a refresh from main.
    if (infra !== null && infra.ok && isProxy !== undefined) {
      const refreshPark = await tryBaseRefreshPark(ctx, record, latest, gathered, request, key, verdict.results ?? [], isProxy);
      if (refreshPark !== null) {
        return refreshPark;
      }
    }
    const diffRefusal = isProxy === undefined ? null : diffCheckRefusalOf(verdict.results ?? [], isProxy);
    const gateFailure = await firstGateFailureOf(ctx, verdict.results, latest.artifacts.headCommit);
    const resultRefusal = await appendRunResult(
      ctx, request, key, 'completed', 'gate-failed', diffRefusal === null ? null : diffRefusal.code, gateFailure,
    );
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-failed' };
  }
  // The `.git` folder changed during a check: a completed result without a verdict, which the decider parks at once.
  if (verdict.verdict === 'unknown' && typeof verdict.gitFolderChanged === 'string') {
    const changedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-run-refused', gitFolderChangeDetail(verdict.gitFolderChanged));
    if (changedRefusal !== null) {
      return refusedResult(changedRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-run-refused' };
  }
  // KF-30c2: the typed congestion signal turns only an `unknown` into a
  // completed `gate-congested` run (never a pass); any other `unknown` stays
  // exactly as today (`ambiguous` / `gate-unknown`).
  if (verdict.verdict === 'unknown' && verdict.congested === true) {
    const congestedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-congested');
    if (congestedRefusal !== null) {
      return refusedResult(congestedRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-congested' };
  }
  // The gate's job records could not be journalled over repeated passes, so
  // polling again cannot track the jobs: park for an operator. (This path and
  // `failures-exhausted` below have no command results to read, so they record
  // no gateFailure; their reason code stays the only detail.)
  if (verdict.verdict === 'unknown' && verdict.recordsUnwritable === true) {
    const unwritableRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-failed', 'gate-record-unwritable');
    if (unwritableRefusal !== null) {
      return refusedResult(unwritableRefusal);
    }
    return performPark(ctx, record, 'gate-infrastructure', null, gathered.facts.state, request);
  }
  // GC2: a refused explicit run ran nothing. Two stored failures take the
  // failure path (the stored runs are real failures); any other refusal gets its
  // own reason code, which is no unknown retry and burns no retry budget.
  if (verdict.verdict === 'unknown' && verdict.refused !== undefined) {
    if (verdict.refused === 'failures-exhausted') {
      const exhaustedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-failed', 'gate-failures-exhausted');
      if (exhaustedRefusal !== null) {
        return refusedResult(exhaustedRefusal);
      }
      return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-failed' };
    }
    const refusedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-run-refused', 'prior-run-ineligible');
    if (refusedRefusal !== null) {
      return refusedResult(refusedRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-run-refused' };
  }
  const resultRefusal = await appendRunResult(ctx, request, key, 'ambiguous', 'gate-unknown', gateDetailCode(verdict));
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'gate-unknown' };
}

/**
 * GATEDETAIL: the first failing gate predicate as the bounded structured
 * detail of a `gate-failed` result: its id, exit code or cause, duration, the
 * evidence-archive digest of its (already redacted) output tail and the last
 * 512 bytes of that tail. Never throws; any unreadable field omits the whole
 * record (null), because the reason code alone is still a valid result.
 */
async function firstGateFailureOf(
  ctx: AdvanceStepContext,
  results: readonly GatePredicateResult[] | undefined,
  headCommit: string,
): Promise<LaneRunGateFailure | null> {
  try {
    const first = (results ?? []).find((result) => result.verdict === 'fail');
    if (first === undefined || typeof first.name !== 'string') {
      return null;
    }
    let fullTail = typeof first.outputTail === 'string' && first.outputTail.length > 0 ? first.outputTail : null;
    let outputDigest: string | null = null;
    const archive = ctx.deps.evidenceArchive;
    const ref = typeof first.outputEvidenceRef === 'string' ? first.outputEvidenceRef : null;
    if (fullTail === null && ref !== null) {
      // A verdict replayed from the execution journal carries the archive
      // reference instead of the tail: the digest is the reference's suffix.
      const suffix = /@([0-9a-f]{64})$/.exec(ref);
      outputDigest = suffix === null ? null : suffix[1]!;
      if (archive !== undefined) {
        try {
          const read = await archive.readArchivedEvidence(ref);
          fullTail = typeof read === 'string' && read.length > 0 ? read : null;
        } catch {
          fullTail = null;
        }
      }
    } else if (fullTail !== null && archive !== undefined) {
      try {
        const archived = await archive.archiveEvidence({
          artifactId: 'gate-failure:output-tail',
          candidateHeadSha: headCommit,
          content: fullTail,
        });
        outputDigest = typeof archived?.digest === 'string' && /^[0-9a-f]{64}$/.test(archived.digest) ? archived.digest : null;
      } catch {
        outputDigest = null;
      }
    }
    const tail = fullTail === null || containsSecretShape(fullTail)
      ? null
      // eslint-disable-next-line no-control-regex
      : lastBytesOf(fullTail.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' '), LANE_RUN_GATE_FAILURE_TAIL_MAX_BYTES);
    const candidate: LaneRunGateFailure = {
      name: first.name.slice(0, 160),
      exitCode: typeof first.exitCode === 'number' && Number.isInteger(first.exitCode) ? first.exitCode : null,
      cause: typeof first.cause === 'string' ? first.cause : null,
      durationMs: typeof first.durationMs === 'number' && Number.isFinite(first.durationMs) && first.durationMs >= 0
        ? Math.trunc(first.durationMs)
        : 0,
      outputDigest,
      outputTail: tail,
    };
    return readLaneRunGateFailure(candidate);
  } catch {
    return null;
  }
}

/** The last `maxBytes` UTF-8 bytes of `text`, cut on a character boundary. */
function lastBytesOf(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) {
    return text;
  }
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString('utf8');
}

/**
 * BASE1b: the park `base-refresh-needed`, or `null` when the ordinary
 * `gate-failed` path must run. Fail-closed: only the first round of a run
 * that has pushed nothing, on a `main` base with every port wired, a moved
 * tip of `main`, one refresh decision per round and a failure that names
 * only files outside the owned paths parks here; any unreadable fact, a
 * throwing port or a refusal of the pure decision is `null`. The gate key
 * closes `completed` / `base-refresh-needed`, so no fix round is consumed.
 */
async function tryBaseRefreshPark(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
  key: string,
  results: readonly GatePredicateResult[],
  isProxy: IsProxy,
): Promise<AdvanceLaneRunResult | null> {
  const { resolveBaseTip, profileRead, workOrderRepo } = ctx.deps;
  if (
    resolveBaseTip === undefined || profileRead === undefined || workOrderRepo === undefined
    || record.round !== 0 || resolveLaneRunBaseBranch(record) !== 'main'
    || typeof resolveBaseTip.resolveBaseTip !== 'function'
  ) {
    return null;
  }
  let inputs: Record<string, unknown> | null;
  try {
    inputs = await baseRefreshInputs(ctx, record, latest, results, resolveBaseTip, profileRead, workOrderRepo);
  } catch {
    return null;
  }
  if (inputs === null || decideBaseRefresh(inputs, isProxy).kind !== 'refresh') {
    return null;
  }
  const closed = await appendRunResult(ctx, request, key, 'completed', 'base-refresh-needed');
  if (closed !== null) {
    return refusedResult(closed);
  }
  return performPark(ctx, record, 'base-refresh-needed', null, gathered.facts.state, request);
}

/** The input of `decideBaseRefresh` for a failed gate, or `null` when any fact is unreadable or the run is not eligible. */
async function baseRefreshInputs(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  results: readonly GatePredicateResult[],
  resolveBaseTip: Pick<WorkspacePort, 'resolveBaseTip'>,
  profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'>,
  workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>,
): Promise<Record<string, unknown> | null> {
  const failing = results.filter((result) => result.verdict === 'fail');
  if (failing.length === 0 || failing.some((result) => result.kind !== 'command')) {
    return null;
  }
  const failingFiles = [...new Set(failing.flatMap((result) => result.failingFiles ?? []))];
  const truncated = failing.some((result) => result.failingFilesTruncated === true);
  // The journal: no refresh once a push or a pull request exists (the rewrite would make the next
  // push non-fast-forward), and one refresh park per round (the resume key carries no round).
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  const history: { readonly kind: string; readonly key: string; readonly reasonCode: string }[] = [];
  for (const entry of entries) {
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'step') {
      if (parsed.step === 'push' || parsed.step === 'open-pr') {
        return null;
      }
      if (parsed.step === 'gate' && parsed.round === record.round && entry.kind === 'result' && entry.reasonCode === 'base-refresh-needed') {
        return null;
      }
    }
    if (entry.kind === 'result' && entry.reasonCode === BASE_REFRESH_REASON_CODE && entry.key !== null) {
      history.push({ kind: 'result', key: entry.key, reasonCode: BASE_REFRESH_REASON_CODE });
    }
  }
  const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
  const recordedHost = conductedRunnerOf(latest);
  const hostName = recordedHost?.hostName;
  if (workOrder === null || recordedHost === null || typeof hostName !== 'string') {
    return null;
  }
  const profile = await profileRead.readProjectProfile(workOrder.projectId);
  const clone = profile?.clones[hostName];
  if (profile === null || clone === undefined) {
    return null;
  }
  const tip = await resolveBaseTip.resolveBaseTip!({
    clonePath: clone.path,
    baseBranch: 'main',
    recordedHost,
    expectedRepository: profile.repository,
  });
  if (tip.outcome !== 'resolved') {
    return null;
  }
  return {
    trigger: 'gate-failed',
    runId: record.runId,
    round: record.round,
    history,
    runBaseSha: latest.baseCommit,
    currentMainSha: tip.tip,
    failingFiles,
    failingFilesTruncated: truncated,
    ownedPaths: [...workOrder.ownedPaths],
  };
}

/**
 * GT2b: the targeted rerun of a failed gate whose failing test files are all
 * outside the owned paths (or actively quarantined per GT3). Returns `null`
 * whenever the gate is not provably unrelated, so today's `gate-failed` path
 * runs unchanged. One rerun per gate key: the port answers a second call with
 * the first stored outcome, so a reconcile never re-runs the commands.
 */
async function runTargetedRerun(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>,
  request: AdvanceLaneRunRequest,
  gathered: GatheredLaneRunFacts,
  key: string,
  results: readonly GatePredicateResult[],
  commandIndexes: readonly number[] | undefined,
): Promise<AdvanceLaneRunResult | null> {
  const rerun = ctx.deps.targetedGateRerun;
  if (rerun === undefined || latest.artifacts === null) {
    return null;
  }
  const plan = await unrelatedRerunPlan(ctx, record, request, results);
  if (plan === null) {
    return null;
  }
  const unknown = async (detail: string | null = null): Promise<AdvanceLaneRunResult> => {
    const unknownRefusal = await appendRunResult(ctx, request, key, 'ambiguous', 'gate-unknown', detail);
    if (unknownRefusal !== null) {
      return refusedResult(unknownRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'gate-unknown' };
  };
  const isProxy = ctx.deps.isProxy;
  let answer: TargetedGateRerunResult;
  try {
    const raw: unknown = await rerun.targetedGateRerun({
      attemptId: latest.id,
      candidateHeadSha: latest.artifacts.headCommit,
      gateKey: key,
      failingFiles: plan.failingFiles,
      skippedCommands: plan.skipped,
    });
    // The answer is host data: it is snapshotted once, inside the guard, so a
    // null, a non-object or a Proxy that throws on a later read is `unknown`
    // and every later read is of a plain copy.
    const screened = screenRerunAnswer(raw, isProxy);
    if (screened === null) {
      return unknown();
    }
    answer = screened;
  } catch {
    return unknown();
  }
  const rerunResults = answer.verdict === 'unknown' ? null : answer.results;
  const wellFormed = rerunResults !== undefined && rerunResults !== null && isWellFormedRerunResults(rerunResults, results);
  if (answer.verdict === 'unknown') {
    return unknown();
  }
  if (answer.verdict === 'passed' && wellFormed && rerunResults.every((result) => result.verdict === 'pass')) {
    const recorded = await recordGateReceipts(ctx, record, latest, key, request, rerunResults, commandIndexes);
    if (recorded !== null) {
      return unknown(recorded);
    }
    // Without command numbers the phase is unclear while phases are on: the slow commands then count as owed.
    const owed = commandIndexes !== undefined || ctx.deps.gatePhases === true;
    const detail = owed ? PHASED_RERUN_GATE_PASS_DETAIL : 'passed-after-targeted-rerun';
    const passedRefusal = await appendRunResult(ctx, request, key, 'completed', 'gate-passed', detail);
    if (passedRefusal !== null) {
      return refusedResult(passedRefusal);
    }
    return { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: 'gate-passed' };
  }
  if (wellFormed && rerunResults.some((result) => result.verdict === 'unknown')) {
    return unknown();
  }
  if (wellFormed && !allFailuresUnrelated(request, rerunResults, plan.owned, ctx.deps.isProxy)) {
    return null;
  }
  const failedRefusal = await appendRunResult(
    ctx, request, key, 'completed', 'gate-failed', null,
    await firstGateFailureOf(ctx, wellFormed ? rerunResults : results, latest.artifacts.headCommit),
  );
  if (failedRefusal !== null) {
    return refusedResult(failedRefusal);
  }
  return performPark(ctx, record, 'gate-unrelated', null, gathered.facts.state, request);
}

/**
 * GT2b: the plain snapshot of a targeted rerun answer, or `null` when the
 * answer is not a plain object (a null, a non-object, an array or a value the
 * snapshot refuses).
 */
function screenRerunAnswer(raw: unknown, isProxy: IsProxy | undefined): TargetedGateRerunResult | null {
  const snapshot = isProxy === undefined ? null : snapshotPlainData(raw, isProxy);
  if (snapshot === null || !snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  return hasRerunAnswerShape(snapshot.value) ? snapshot.value : null;
}

/**
 * GT4a: the port contract on the snapshotted answer: a known verdict, and a
 * `results` field that is an array when the verdict is `passed` and either
 * absent or an array when it is `failed`. Anything else is not an answer.
 */
function hasRerunAnswerShape(value: object): value is TargetedGateRerunResult {
  const candidate = value as { readonly verdict?: unknown; readonly results?: unknown };
  switch (candidate.verdict) {
    case 'unknown':
      return true;
    case 'passed':
      return Array.isArray(candidate.results);
    case 'failed':
      return candidate.results === undefined || Array.isArray(candidate.results);
    default:
      return false;
  }
}

/**
 * GT2b: the failing files and skipped commands to hand the targeted rerun, or
 * `null` when the gate is not provably unrelated: no owned paths readable, a
 * failing predicate that is not a command or names no (or truncated) files, or
 * an owned failing file that is not actively quarantined.
 */
async function unrelatedRerunPlan(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  request: AdvanceLaneRunRequest,
  results: readonly GatePredicateResult[],
): Promise<{ readonly failingFiles: readonly string[]; readonly skipped: readonly GatePredicateResult[]; readonly owned: readonly string[] } | null> {
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (workOrderRepo === undefined || !isWellFormedRerunResults(results, results)) {
    return null;
  }
  let owned: unknown;
  try {
    owned = (await workOrderRepo.findWorkOrderById(record.workOrderId))?.ownedPaths;
  } catch {
    return null;
  }
  if (!Array.isArray(owned) || owned.length === 0 || !owned.every((path) => typeof path === 'string' && path.length > 0)) {
    return null;
  }
  const failing = results.filter((result) => result.verdict === 'fail');
  if (failing.length === 0 || !results.every((result) => result.verdict !== 'unknown')) {
    return null;
  }
  if (!allFailuresUnrelated(request, failing, owned as readonly string[], ctx.deps.isProxy)) {
    return null;
  }
  const failingFiles = [...new Set(failing.flatMap((result) => result.failingFiles ?? []))];
  const skipped = results.filter((result) => result.verdict === 'skipped');
  return { failingFiles, skipped, owned: owned as readonly string[] };
}

/**
 * GT2b: whether every failing predicate is a command that names its failing
 * files (not truncated) and every named file is outside `owned` or actively
 * quarantined. An expired quarantine is not a pass: it stays loud (GT3).
 */
function allFailuresUnrelated(
  request: AdvanceLaneRunRequest,
  results: readonly GatePredicateResult[],
  owned: readonly string[],
  isProxy: IsProxy | undefined,
): boolean {
  const today = request.nowIso.slice(0, 10);
  return results
    .filter((result) => result.verdict === 'fail')
    .every((result) => {
      if (result.kind !== 'command' || result.failingFilesTruncated === true) {
        return false;
      }
      const files = result.failingFiles;
      if (!Array.isArray(files) || files.length === 0) {
        return false;
      }
      return files.every((file) => {
        if (typeof file !== 'string') {
          return false;
        }
        if (!isOwnedPath(file, owned)) {
          return true;
        }
        return classifyQuarantinedGateFailure(file, today, isProxy)?.outcome === 'active';
      });
    });
}

/**
 * GT2b: the rerun's predicate list is well formed only when it is the gate's
 * full ordered predicate list: each entry is a well-formed predicate result
 * carrying the same name and kind, at the same position, as the gate's own
 * results (`expected`), and the full required shape of a predicate result —
 * an `exitCode` (`null` for the non-command kinds), a finite non-negative
 * `durationMs`, and a non-empty `detail`. A list that omits or reorders a
 * predicate, such as a command the gate skipped and the rerun did not
 * resume, or one whose entries are missing required fields, is never
 * trusted: receipts and a `gate-passed` can never be recorded from it.
 */
function isWellFormedRerunResults(
  value: unknown,
  expected: readonly GatePredicateResult[],
): value is readonly GatePredicateResult[] {
  try {
    if (!Array.isArray(value) || value.length === 0 || value.length !== expected.length) {
      return false;
    }
    return value.every((result: unknown, index) => {
      if (typeof result !== 'object' || result === null) {
        return false;
      }
      const candidate = result as Partial<GatePredicateResult>;
      return typeof candidate.name === 'string'
        && candidate.name === expected[index]!.name
        && candidate.kind === expected[index]!.kind
        && (candidate.kind === 'commit' || candidate.kind === 'diff-check' || candidate.kind === 'command')
        && (candidate.verdict === 'pass' || candidate.verdict === 'fail' || candidate.verdict === 'unknown' || candidate.verdict === 'skipped')
        && (candidate.kind === 'command' || candidate.exitCode === null)
        && (candidate.exitCode === null || typeof candidate.exitCode === 'number')
        && (candidate.verdict !== 'pass' || candidate.kind !== 'command' || candidate.exitCode === 0)
        && typeof candidate.durationMs === 'number'
        && Number.isFinite(candidate.durationMs)
        && candidate.durationMs >= 0
        && typeof candidate.detail === 'string'
        && candidate.detail.length > 0;
    });
  } catch {
    return false;
  }
}

const GATE_DETAIL_CODES: readonly (readonly [RegExp, string])[] = [
  [/unfinished intent/i, 'gate-intent-unfinished'],
  [/requires a stored/i, 'prior-run-ineligible'],
  [/out of range/i, 'run-out-of-range'],
  [/slot wait|congest/i, 'gate-slot-wait'],
  [/\bjob-unauthenticated\b/, 'job-unauthenticated'],
  [/\bjob-output-overrun\b/, 'job-output-overrun'],
  [/\bjob-lost\b/, 'job-lost'],
  [/\bjob-timeout\b/, 'job-timeout'],
  [/\bjob-died-no-exit\b/, 'job-died-no-exit'],
  [/time(?:d)? ?out/i, 'gate-timeout'],
  [/diff-check/i, 'diff-check'],
  [/\bssh\b/i, 'ssh'],
  [/exit code/i, 'command-exit'],
  [/receipt|assessment/i, 'receipt-unavailable'],
];

/**
 * GC2: the journal detail for an unknown gate verdict. The free text reason can
 * carry paths or values, so it is never copied: it is mapped to a fixed code
 * from this allow-list, and anything unrecognised is `gate-reason-unclassified`.
 */
export function gateDetailCode(verdict: { readonly verdict: string; readonly reason?: unknown }): string {
  const reason = typeof verdict.reason === 'string' ? verdict.reason : '';
  for (const [pattern, code] of GATE_DETAIL_CODES) {
    if (pattern.test(reason)) {
      return code;
    }
  }
  return 'gate-reason-unclassified';
}

/** The conductor's acceptance, PR, push and merge acts and facts (K6). */

import { sameRepositoryRef } from '@fleet/shared';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ExecuteAuthorizedForgeActionResult, ExecuteAuthorizedForgeActionRequest } from '../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { CiStatePort } from '../../ports/out/CiStatePort.out-port.js';
import type { ConductorForgeGrantResult } from '../../ports/out/ConductorForgeGrantPort.out-port.js';
import type { ForgeReadPort, PullRequestRef, PullRequestSnapshot, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import type { ForgeAncestryPort } from '../../ports/out/ForgeAncestryPort.out-port.js';
import type { ReviewRequestPort, FindReviewReceiptResult, FindLatestReceiptOfKindResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { conductedOpenPullRequestTitle, screenRepoRelativePath } from '../../../domain/held-work-order.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { laneRunJournalPendingIntent, laneRunJournalStopFacts } from '../../../domain/lane-run-journal.js';
import { matchLaneRunBaseBranch, resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { pullRequestTierLabel } from '../../../domain/pull-request-tier-label.js';
import { head12Of, LANE_RUN_MAX_RETRY, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunPrBodyFrozen, LaneRunCarriedMinor, LaneRunFollowUpCount, RenderPrBodyInput, RenderPrBodyResult } from '../../../domain/lane-run-pr-body.js';
import { renderPrBody } from '../../../domain/lane-run-pr-body.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunDecision, MergeQueueRowForHead } from '../../../domain/lane-run-decider.js';
import { mayConfirmMergeConflict, mergeEnqueueStateOf, parkedForConflictAtLaneHead } from '../../../domain/lane-run-decider.js';
import { decideStoredReviewOutcome } from '../../../domain/stored-review-outcome.js';
import { gitFolderChangeDetail, isGitFolderChangeDetail } from '../../../domain/git-folder-change.js';
import { laneRunMergeEnqueueFact } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { preMergeOutcomeOf } from '../../../domain/pre-merge-outcome.js';
import { withMergeTrainCode } from '../../../domain/merge-train-candidate.js';
import { mergeTrainPartnerInSight } from './merge-train-partner.js';
import type { AdvanceStepContext, CiRerunRefusal, GatheredLaneRunFacts } from './step-context.js';
import { SECOND_RUN_PASS_DETAIL, recordSecondRunPass, slowRunKindOf, unownedSlowRerunOf } from './outside-owned.js';
import type { SlowRunKind } from './outside-owned.js';
import { appendRunIntent, appendRunResult, intentMintedIdOf, performPark, refusedResult, saveOrRefuse } from './step-context.js';
import { acceptBaseUpdateOf, laneDiffBaseOf } from './slow-gate-base-update.js';
import { begunReplayOf, listConflictUpdateOf } from './list-conflict-update.js';
import { readVerifiedFrozenManifest } from './frozen-manifest.js';
import { runFollowUpsOf } from './run-follow-ups.js';
import { manifestAcceptanceChecks, PHASED_GATE_PASS_DETAIL, PHASED_RERUN_GATE_PASS_DETAIL, recordGateReceipts, suitesInCiOf } from './collect-gate.js';
import { isCiCoveredSuite } from '../../../domain/gate-phases.js';
import { ACCEPTANCE_REFUSAL_DETAILS, CI_OWED_DETAIL } from '../../../domain/park-causes.js';
import { nonPassingGatePredicatesOf, nonPassingSlowGatePredicatesOfRun, hasUnreadableGateRow, storedDetailOf } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import { conductedRunnerOf } from './conducted-host.js';
import { normalizeWorkOrderRepository, recordPullRequestLink } from '../ExecuteAuthorizedForgeActionUseCase.use-case.js';

/** The `acceptance-rejected` detail of a head whose slow gate phase failed (GATEPHASE). */
export const SLOW_GATE_REJECTION_DETAIL = 'slow-gate';

/**
 * The `acceptance-rejected` detail of a head whose slow gate phase gave no verdict because of infrastructure (no gate
 * slot, a killed command, an unreadable host). It is final, so the decider can retry it; it never reaches a fix round.
 */
export const SLOW_GATE_INFRA_DETAIL = 'slow-gate-infra';

/** How many infrastructure answers of the slow gate at one head are retried without a resume; they never use up the one retry of a real failure. */
export const SLOW_GATE_INFRA_RETRIES = 2;

type ActDecision = Extract<LaneRunDecision, { kind: 'act' }>;
type ReconcileDecision = Extract<LaneRunDecision, { kind: 'reconcile' }>;

/** The states where the read-only facts are read from the ports (K6-5): after acceptance, before the merge. */
const FACT_READ_STATES: readonly LaneRunStateValue[] = [
  'awaiting-premerge', 'opening-pr', 'pushing', 'watching-ci', 'merging',
];

/** The merge facts the decider reads in `merging` (K6-7). */
export interface MergeFacts {
  readonly oneWayDoor: boolean;
  readonly policyGrant: boolean;
}

/** The acceptance and read-only PR/CI/merge facts one advance gathers (K6-5/7). */
export interface AcceptanceFacts {
  readonly acceptance: 'none' | 'accepted' | 'rejected' | 'unknown';
  readonly acceptedHead12: string | null;
  /** KF-23: the accept retry ordinal at `head12`, or null when no retry is due. */
  readonly acceptanceRetry: number | null;
  /** AR1: why the head's acceptance was rejected; `review-findings` only for the review-blocked rejection. */
  readonly acceptanceRejection: 'review-findings' | 'second-review-required' | 'review-owed' | 'slow-gate' | 'slow-gate-infra' | 'git-folder-changed' | 'ci-owed' | 'other';
  /** The accept retry ordinal of a `ci-owed` head that is on its pull request; null until then and otherwise. */
  readonly ciOwedAccept: number | null;
  /**
   * CB21: the accept retry ordinal for a re-assessment of a head rejected only
   * because it needs a second review, or null when none is due. It is due when
   * the run was resumed since the rejection, or when a code-review at the head
   * has produced a final result since.
   */
  readonly secondReviewReassess: number | null;
  /**
   * SLOWGATE: the accept retry ordinal that re-runs the slow gate phase at this head (only the commands that did not pass),
   * or null when none is due: a failure gets one retry unless it names a file the lane owns, an infrastructure answer
   * gets at most `SLOW_GATE_INFRA_RETRIES`, then one more per resume.
   */
  readonly slowGateRetry: number | null;
  /**
   * An accept that ended `acceptance-unknown` (no verdict) at this head gets a new acceptance under the next accept key,
   * the old result staying in the journal: once automatically before the first park, and once more for each operator
   * resume since. Null when none is due.
   */
  readonly acceptUnknownRetry: number | null;
  readonly preMerge: 'none' | 'passed' | 'failed' | 'unknown';
  readonly ci: 'pending' | 'passed' | 'failed' | 'unknown';
  /** Why the wanted rerun of the failed CI jobs was not done; absent when none was wanted or it is in progress. */
  readonly ciRerunRefusal?: CiRerunRefusal;
  readonly pr: {
    readonly state: 'open' | 'merged' | 'closed';
    readonly head12: string;
    /** The snapshot's full head sha, as the forge reported it (fix round 1: the 12-char prefix alone cannot distinguish heads). */
    readonly headSha?: string;
    /** U6: the forge's base branch of the PR (a carry qualifies only against the run's own base). */
    readonly baseRef?: string;
    /** The forge's conflict answer at this exact PR head; absent reads as unknown, never as a conflict. */
    readonly conflicted?: boolean;
    /** Two reads of this pass agreed on the conflict at the lane head, and the merge queue never had it. */
    readonly prConflictConfirmed?: boolean;
    /** Set after a conflict park when the PR left the lane head and the queue has no row for that lane head; `unknown`: the queue could not be read. */
    readonly solvedByOtherHead?: 'yes' | 'unknown';
    readonly containsLaneHead: boolean;
    /** REM-MERGEDRUN: the forge confirmed this PR merged by a read at the run's own branch and base. */
    readonly mergedConfirmed?: boolean;
    /** With `mergedConfirmed`: whether the PR carries the newest collected head. */
    readonly carry?: 'carried' | 'answered-false' | 'unavailable';
    /**
     * The forge confirmed by this pass's reads that the PR was closed without a merge:
     * a close at least five minutes before the pass, at the run's own branch and base,
     * not a fork's, and still closed on a fresh read before the decision. The read's
     * age replaces any stored "seen twice" state.
     */
    readonly closedConfirmed?: boolean;
  } | null;
  readonly merge: MergeFacts;
}

/** The PR read kept for the merge facts: the decider's `pr` plus the snapshot's merge state. */
interface PrReadResult {
  readonly pr: AcceptanceFacts['pr'];
  /** The forge's own snapshot of the same read; null whenever `pr` is. */
  readonly snapshot: PullRequestSnapshot | null;
}

/** The key's final (non-ambiguous) result, or null when it has none. */
function finalResultOfKey(
  entries: readonly LaneRunJournalEntryRecord[],
  key: string,
): LaneRunJournalEntryRecord | null {
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key === key && entry.outcome !== 'ambiguous') {
      return entry;
    }
  }
  return null;
}

/**
 * A spent one-way key never loops: the decider re-acting on it parks
 * `step-refused <step>` for the owner. An unread intent would have been routed
 * to the reconcile by the decider's G3a, so an intent here has a final result.
 */
export async function parkSpentOneWayKey(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const entries = await ctx.deps.runJournal.listForKey(decision.key);
  if (!entries.some((entry) => entry.kind === 'intent')) {
    return null;
  }
  return performPark(ctx, record, 'step-refused', decision.step, gathered.facts.state, request);
}

/**
 * The acceptance fact at `head12`: the latest accept intent at the head decides
 * (`accepted` → accepted, `acceptance-rejected` → rejected, any other final or
 * an intent without a final → unknown); none without one, and none at a missing
 * head. An earlier intent's final never overrides a later intent (KF-23).
 */
function acceptanceOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): AcceptanceFacts['acceptance'] {
  if (head12 === null) {
    return 'none';
  }
  let sawIntent = false;
  let latestIntentKey: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'accept' || parsed.head12 !== head12) {
      continue;
    }
    sawIntent = true;
    latestIntentKey = entry.key;
  }
  if (latestIntentKey === null) {
    return sawIntent ? 'unknown' : 'none';
  }
  const final = finalResultOfKey(entries, latestIntentKey);
  if (final === null) {
    return 'unknown';
  }
  if (final.reasonCode === 'accepted') {
    return 'accepted';
  }
  return final.reasonCode === 'acceptance-rejected' ? 'rejected' : 'unknown';
}

/**
 * The accept retry ordinal at `head12` (KF-23): non-null only when the latest
 * accept result at the head is `acceptance-rejected` AND a `parked` conduct
 * entry comes after that result in the run journal (the run has since been
 * resumed back to `accepting`); its value is the number of accept intents
 * already journalled at this head (1 → retry 1, …).
 */
function acceptanceRetryOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): number | null {
  if (head12 === null) {
    return null;
  }
  const { latestIntentKey, acceptIntentsAtHead } = acceptIntentsOf(entries, runId, head12);
  if (latestIntentKey === null) {
    return null;
  }
  const final = finalResultOfKey(entries, latestIntentKey);
  if (final === null || final.reasonCode !== 'acceptance-rejected') {
    return null;
  }
  const resultIndex = entries.indexOf(final);
  if (resultIndex === -1) {
    return null;
  }
  for (let index = resultIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state === 'parked') {
      return acceptIntentsAtHead;
    }
  }
  return null;
}

/** The latest accept intent key at `head12` and how many accept intents the run journalled there. */
function acceptIntentsOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string,
): { readonly latestIntentKey: string | null; readonly acceptIntentsAtHead: number } {
  let latestIntentKey: string | null = null;
  let acceptIntentsAtHead = 0;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'accept' || parsed.head12 !== head12) {
      continue;
    }
    acceptIntentsAtHead += 1;
    latestIntentKey = entry.key;
  }
  return { latestIntentKey, acceptIntentsAtHead };
}

/**
 * CB21: the accept retry ordinal (1..9) for re-assessing a head whose latest
 * accept rejected, or null when none is due. It is due when the run was
 * resumed since that result (a `parked` conduct entry follows it) or when a
 * `code-review` intent at the head has a final result (other than a busy seat)
 * recorded after it; the ordinal is the number of accept intents at the head.
 */
function secondReviewReassessOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): number | null {
  if (head12 === null) {
    return null;
  }
  const { latestIntentKey, acceptIntentsAtHead } = acceptIntentsOf(entries, runId, head12);
  if (latestIntentKey === null || acceptIntentsAtHead > LANE_RUN_MAX_RETRY) {
    return null;
  }
  const final = finalResultOfKey(entries, latestIntentKey);
  if (final === null || final.reasonCode !== 'acceptance-rejected') {
    return null;
  }
  for (let index = entries.indexOf(final) + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.runId !== runId) {
      continue;
    }
    if (entry.kind === 'conduct' && entry.state === 'parked') {
      return acceptIntentsAtHead;
    }
    if (entry.kind === 'result' && entry.key !== null && entry.outcome !== 'ambiguous') {
      const parsed = parseLaneRunKey(entry.key);
      if (
        parsed !== null &&
        parsed.kind === 'step' &&
        parsed.step === 'code-review' &&
        parsed.head12 === head12 &&
        (entry.reasonCode === 'review-passed' || entry.reasonCode === 'review-failed' || entry.reasonCode === 'review-unknown')
      ) {
        return acceptIntentsAtHead;
      }
    }
  }
  return null;
}

/**
 * Why the latest accept result at `head12` rejected, read from the journal only
 * (F61): `'review-findings'` when that final result is `acceptance-rejected`
 * with detail `review-findings` (AR1), `'unclassified'` when it is
 * `acceptance-rejected` with any other detail (`null` for a pre-AR1 result),
 * and `'none'` when there is no final `acceptance-rejected` result at the head.
 */
function acceptanceRejectionOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): 'none' | 'review-findings' | 'second-review-required' | 'review-missing' | 'slow-gate' | 'slow-gate-infra' | 'git-folder-changed' | 'ci-owed' | 'unclassified' {
  if (head12 === null) {
    return 'none';
  }
  let latestIntentKey: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'accept' || parsed.head12 !== head12) {
      continue;
    }
    latestIntentKey = entry.key;
  }
  if (latestIntentKey === null) {
    return 'none';
  }
  const final = finalResultOfKey(entries, latestIntentKey);
  if (final === null || final.reasonCode !== 'acceptance-rejected') {
    return 'none';
  }
  if (final.detail === 'second-review-required') {
    return 'second-review-required';
  }
  if (final.detail === 'review-missing') {
    return 'review-missing';
  }
  if (final.detail === CI_OWED_DETAIL) {
    return 'ci-owed';
  }
  if (final.detail === SLOW_GATE_REJECTION_DETAIL) {
    return 'slow-gate';
  }
  if (final.detail === SLOW_GATE_INFRA_DETAIL) {
    return 'slow-gate-infra';
  }
  if (isGitFolderChangeDetail(final.detail)) {
    return 'git-folder-changed';
  }
  return final.detail === 'review-findings' ? 'review-findings' : 'unclassified';
}

/**
 * F61: whether the review evidence at the exact head names review work — a
 * found `brief-check` or `code-review` receipt that still blocks
 * (`decideStoredReviewOutcome`: an unresolved blocking finding, RV3). A
 * minor-only receipt, or one the step passed by its scope, is a pass and
 * never names review work. A missing port, a `not-found`/
 * `unavailable` receipt or a throwing lookup contributes nothing; a throwing
 * lookup skips that kind.
 */
async function reviewFindingsAtHead(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptId: string,
  headSha: string,
): Promise<boolean> {
  const reviewRequest = ctx.deps.reviewRequest;
  if (reviewRequest === undefined) {
    return false;
  }
  for (const kind of ['brief-check', 'code-review'] as const) {
    try {
      const found = await reviewRequest.findLatestReceiptOfKind({ attemptId, candidateHeadSha: headSha, kind });
      if (found.outcome === 'found' && decideStoredReviewOutcome(found.receipt, { runId: record.runId, round: record.round, entries }) === 'failed') {
        return true;
      }
    } catch {
      // An unreadable receipt lookup skips that kind; it never fails the read.
    }
  }
  return false;
}

/**
 * Whether a rejection's blockers may be routed by the review evidence at the
 * head: every blocker is `other`, or `second-review-required`, or (only beside
 * a second-review blocker) `review-missing`. Kinds only; texts are never read.
 */
function blockersAllowReviewRouting(
  blockers: readonly { readonly kind: string }[],
  needsSecondReview: boolean,
): boolean {
  return blockers.every(
    (blocker) =>
      blocker.kind === 'other' ||
      blocker.kind === 'second-review-required' ||
      (needsSecondReview && blocker.kind === 'review-missing'),
  );
}

/**
 * Whether the head's assessment, refused only for having no review, is owed one: a fix round that changed nothing.
 * The head's passed reviews are then filed under an earlier attempt, and the decider reads them as done. They are
 * never counted for this attempt (its brief and implementer differ); the review is asked for again. A failed
 * review of the head in an earlier round, a failing receipt on an earlier attempt's assessment (one recorded from
 * outside is in no journal), a missing assessment the journal does not explain, a passed review whose receipt no
 * earlier assessment holds, or anything unreadable, owes nothing: the run parks. This round's
 * reviews are not read here: the one asked for stays owed until the head is assessed again, whatever it said.
 */
async function reviewOwedAt(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord | null,
): Promise<boolean> {
  const head = latest?.artifacts?.headCommit;
  if (latest === null || head === undefined) {
    return false;
  }
  const head12 = head12Of(head);
  let passed = false;
  const passedKeys: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== record.runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.head12 !== head12 || parsed.round >= record.round) {
      continue;
    }
    if (parsed.step !== 'brief-check' && parsed.step !== 'code-review') {
      continue;
    }
    if (entry.reasonCode === 'review-failed') {
      return false;
    }
    if (entry.reasonCode === 'review-passed') {
      passedKeys.push(entry.key);
      passed ||= parsed.step === 'code-review';
    }
  }
  if (!passed) {
    return false;
  }
  try {
    let unchanged = false;
    for (const attemptId of record.attemptIds) {
      if (attemptId === latest.id) {
        continue;
      }
      const standing = await ctx.deps.reviewRequest?.readReviewStandingAt?.({ attemptId, candidateHeadSha: head });
      if (standing?.outcome !== 'clear' && !(standing?.outcome === 'missing' && neverAssessed(record, entries, attemptId))) {
        return false;
      }
      unchanged ||= (await ctx.deps.attemptRepo.findAttemptById(attemptId))?.artifacts?.headCommit === head;
    }
    const earlier = record.attemptIds.filter((attemptId) => attemptId !== latest.id);
    return unchanged && (await passedReviewsOnFile(ctx, passedKeys, earlier, head));
  } catch {
    return false;
  }
}

/**
 * Whether every passed review step still has its receipt, by the request id its intent recorded, on one of these
 * attempts' assessments. One that is gone means the evidence is incomplete, so what else is missing is unknown.
 */
async function passedReviewsOnFile(
  ctx: AdvanceStepContext,
  keys: readonly string[],
  attemptIds: readonly string[],
  head: string,
): Promise<boolean> {
  for (const key of keys) {
    const requestId = await intentMintedIdOf(ctx, key);
    if (requestId === null) {
      return false;
    }
    let found = false;
    for (const attemptId of attemptIds) {
      const read = await ctx.deps.reviewRequest?.findReviewReceipt({ attemptId, requestId, candidateHeadSha: head });
      found ||= read?.outcome === 'found';
    }
    if (!found) {
      return false;
    }
  }
  return true;
}

/**
 * Whether the journal shows that the attempt never came as far as an assessment: its own prepare entry and the next
 * attempt's are there, exactly once and in this order, and no gate, review or accept entry lies before the second
 * one (for a later attempt: between the two). A missing or repeated prepare entry, or an entry that cannot be read,
 * proves nothing.
 */
function neverAssessed(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptId: string,
): boolean {
  const own = entries.filter((entry) => entry.runId === record.runId);
  const preparedAt = (id: string | undefined): number => {
    const found = own.flatMap((entry, at) => {
      const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
      return id !== undefined && entry.mintedId === id && parsed?.kind === 'step' && parsed.step === 'prepare' ? [at] : [];
    });
    return found.length === 1 ? (found[0] ?? -1) : -1;
  };
  const index = record.attemptIds.indexOf(attemptId);
  const from = preparedAt(attemptId);
  const to = preparedAt(record.attemptIds[index + 1]);
  if (index < 0 || from < 0 || to < from) {
    return false;
  }
  return own.slice(index === 0 ? 0 : from, to).every((entry) => {
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    return parsed !== null && !(parsed.kind === 'step' && ASSESSED_STEPS.has(parsed.step));
  });
}

const ASSESSED_STEPS: ReadonlySet<string> = new Set(['gate', 'brief-check', 'code-review', 'accept']);

/**
 * F61: classify a pre-AR1 (null-detail) acceptance rejection from the
 * assessment at the head. The receipts-only assessment is read again at the
 * exact head (it never stores acceptance and never reads the forge); every
 * failure path — absent port, a throw, any outcome other than `rejected`,
 * absent or empty blockers, any blocker kind other than `other` — fails closed
 * to `'other'`. Only when every blocker is `other` does the review evidence at
 * the head decide: review work there makes the rejection `review-findings`.
 * Blocker and finding texts are never read or compared.
 */
async function classifyRejectionFromAssessment(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<AcceptanceFacts['acceptanceRejection']> {
  const assessment = ctx.deps.acceptanceAssessment;
  if (assessment === undefined || latest.artifacts === null) {
    return 'other';
  }
  let outcome: Awaited<ReturnType<typeof assessment.assessHeadReceipts>>;
  try {
    outcome = await assessment.assessHeadReceipts({
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      candidateHeadSha: latest.artifacts.headCommit,
      policyRevision: record.runPolicyRevision,
    });
  } catch {
    return 'other';
  }
  if (outcome.outcome !== 'rejected') {
    return 'other';
  }
  const blockers = outcome.blockerDetails;
  if (blockers === undefined || blockers.length === 0) {
    return 'other';
  }
  // `review-missing` names a refusal only when it holds no other blocker.
  if (outcome.blockerCode === 'review-missing' && (await reviewOwedAt(ctx, record, entries, latest))) {
    return 'review-owed';
  }
  // CB21: a second-review blocker never hides a failed review; the fix round
  // wins when one exists, else the second-review classification is kept.
  const needsSecondReview = blockers.some((blocker) => blocker.kind === 'second-review-required');
  if (!blockersAllowReviewRouting(blockers, needsSecondReview)) {
    return 'other';
  }
  const reviewFindings = await reviewFindingsAtHead(ctx, record, entries, latest.id, latest.artifacts.headCommit);
  if (reviewFindings) {
    return 'review-findings';
  }
  return needsSecondReview ? 'second-review-required' : 'other';
}

/**
 * Whether the head left for its pull request before its suites ran (a `ci-owed` accept result) and has reached
 * `watching-ci` since, which the run enters only with an open pull request at the head.
 */
function onPullRequestBeforeAcceptance(entries: readonly LaneRunJournalEntryRecord[], runId: string, head12: string | null): boolean {
  const owedAt = entries.findIndex((entry) => {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.key === null || entry.detail !== CI_OWED_DETAIL) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed !== null && parsed.kind === 'step' && parsed.step === 'accept' && parsed.head12 === head12;
  });
  return (
    owedAt !== -1 &&
    entries.slice(owedAt + 1).some((entry) => entry.kind === 'conduct' && entry.runId === runId && entry.state === 'watching-ci')
  );
}

/**
 * The head12 the run may leave `accepting` with: that of the LATEST `accepted` or `ci-owed` accept result over all heads;
 * null without one. A `ci-owed` head is not accepted; it may only reach its pull request.
 */
function acceptedHead12Of(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): string | null {
  let accepted: string | null = null;
  for (const entry of entries) {
    if (
      entry.kind !== 'result' ||
      entry.runId !== runId ||
      entry.key === null ||
      entry.outcome === 'ambiguous' ||
      (entry.reasonCode !== 'accepted' && entry.detail !== CI_OWED_DETAIL)
    ) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'accept') {
      continue;
    }
    accepted = parsed.head12;
  }
  return accepted;
}

/**
 * The run's PR head branch: its recorded `branchName`, else the latest
 * attempt's worktreePath last segment (the same decision K5-5 takes).
 */
function branchRefOf(record: LaneRunRecord, latest: AttemptRecord): Extract<PullRequestRef, { readonly kind: 'branch' }> {
  if (record.branchName !== undefined) {
    return { kind: 'branch', branchName: record.branchName };
  }
  const segments = latest.worktreePath.split('/');
  return { kind: 'branch', branchName: segments[segments.length - 1] };
}

/**
 * The PR is read by number when `record.prNumber` is set, else by the run's
 * recorded branch (`record.branchName`, KF-5b); old records without the field
 * fall back to the last path segment of the latest attempt's worktreePath
 * (the same decision K5-5 takes).
 */
function pullRequestRefOf(record: LaneRunRecord, latest: AttemptRecord): PullRequestRef {
  if (record.prNumber !== null) {
    return { kind: 'number', number: record.prNumber };
  }
  return branchRefOf(record, latest);
}

/**
 * The pre-merge receipt fact (D3, RV3): the receipt's severity-derived
 * outcome; unreadable → unknown, absent → none. A minor-only `failed`
 * receipt reads `passed` (see `preMergeOutcomeOf` for the one exception); a
 * 0-finding `failed` receipt reads `unknown`.
 */
async function preMergeFactOf(
  port: ReviewRequestPort,
  attemptId: string,
  headSha: string,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<AcceptanceFacts['preMerge']> {
  try {
    const read = await port.findLatestReceiptOfKind({ attemptId, candidateHeadSha: headSha, kind: 'pre-merge' });
    if (read.outcome === 'found') {
      return preMergeOutcomeOf(read.receipt, record, entries);
    }
    return read.outcome === 'not-found' ? 'none' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The CI fact at the exact head: the state passes through only when the answer names the asked head. */
async function ciFactOf(
  port: CiStatePort,
  headSha: string,
): Promise<AcceptanceFacts['ci']> {
  try {
    const read = await port.readHeadCiState({ headSha });
    return read.headSha === headSha ? read.state : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The failed jobs of a watched head's required workflow are rerun once at the forge while the CI fact reads
 * pending, so a single slow or flaky job costs no fix round. The call is made only when the dependency is on,
 * the state is `watching-ci`, the fact reads `failed`, the run is not halted and no stop is recorded. A rerun
 * in progress (`rerunning`) or one the forge refuses until its first attempt ends (`still-running`) reads the
 * fact `pending`; every other answer, an absent port method and a throw keep `failed`, so no fix or review
 * round is spent by a rerun, and names why no rerun was done.
 */
async function ciRerunFactOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  headSha: string,
  ci: AcceptanceFacts['ci'],
): Promise<Pick<AcceptanceFacts, 'ci' | 'ciRerunRefusal'>> {
  const port = ctx.deps.ciFailureDetails;
  if (ctx.deps.ciRerunFailedOnce !== true || state !== 'watching-ci' || ci !== 'failed' || port?.rerunFailedJobsOnce === undefined) {
    return { ci };
  }
  if (laneRunJournalStopFacts(entries, record.runId).stopMode !== null) {
    return { ci };
  }
  try {
    const answer = await port.rerunFailedJobsOnce({ headSha });
    if (answer.outcome === 'rerunning' || answer.outcome === 'still-running') {
      return { ci: 'pending' };
    }
    return { ci, ciRerunRefusal: answer.outcome === 'not-eligible' ? 'ci-rerun-not-eligible' : 'ci-rerun-unknown' };
  } catch {
    return { ci, ciRerunRefusal: 'ci-rerun-unknown' };
  }
}

/**
 * The ancestry answer as a boolean (CT-2b): only an `answered` true is true;
 * unavailable or a throwing port is false, and the PR snapshot is kept so the
 * decider parks `ambiguous merge` rather than waiting on inconsistent facts.
 */
async function containsLaneHeadOf(ancestry: ForgeAncestryPort, ancestorSha: string, descendantSha: string): Promise<boolean> {
  try {
    const answer = await ancestry.containsCommit({ ancestorSha, descendantSha });
    return answer.outcome === 'answered' && answer.contains;
  } catch {
    return false;
  }
}

/** The PR read: the snapshot's state and head plus its merge state; anything but a found snapshot reads null. */
async function prFactOf(
  port: ForgeReadPort,
  ref: PullRequestRef,
  laneHead12: string | null,
  laneHeadSha: string | null,
  ancestry: ForgeAncestryPort | undefined,
  expectedBaseBranch: string,
  expectedHeadRef: string | null = null,
): Promise<PrReadResult> {
  try {
    const read = await port.readPullRequest({ ref });
    if (read.outcome !== 'found') {
      return { pr: null, snapshot: null };
    }
    const head12 = head12Of(read.pullRequest.headSha);
    if (head12 === null) {
      return { pr: null, snapshot: null };
    }
    if (expectedHeadRef !== null && read.pullRequest.headRef !== expectedHeadRef) {
      return { pr: null, snapshot: null };
    }
    if (read.pullRequest.state === 'merged' && read.pullRequest.baseRef !== expectedBaseBranch) {
      return { pr: null, snapshot: null };
    }
    let containsLaneHead = head12 === laneHead12;
    if (!containsLaneHead && read.pullRequest.state === 'merged' && ancestry !== undefined && laneHeadSha !== null) {
      // CT-2b: a merged PR's head is rarely the lane's collected head (the
      // merge train adds a merge commit), so ancestry answers it from the
      // forge. No answer is false: the run parks ambiguous merge or stays
      // parked for the owner; it never enters merged on a guess.
      containsLaneHead = await containsLaneHeadOf(ancestry, laneHeadSha, read.pullRequest.headSha);
    }
    const conflicted =
      read.pullRequest.conflicted === true ? true : read.pullRequest.conflicted === false ? false : undefined;
    return {
      pr: {
        state: read.pullRequest.state,
        head12,
        headSha: read.pullRequest.headSha,
        baseRef: read.pullRequest.baseRef,
        containsLaneHead,
        ...(conflicted === undefined ? {} : { conflicted }),
      },
      snapshot: read.pullRequest,
    };
  } catch {
    return { pr: null, snapshot: null };
  }
}

/** How long the queue read before a conflict confirmation may take, from the pass's own clock. */
const QUEUE_READ_BUDGET_MS = 60_000;

/** The fields of one queue row that decide whether it is for this head; null when the row cannot be read. */
function queueRowOf(raw: unknown): { readonly repository: unknown; readonly pullRequest: number; readonly headOid: string } | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const { repository, pullRequest, headOid } = raw as Record<string, unknown>;
  return typeof repository === 'object' && repository !== null &&
    typeof pullRequest === 'number' && typeof headOid === 'string'
    ? { repository, pullRequest, headOid }
    : null;
}

/**
 * What the merge queue holds for this pull request at this head. A row counts in
 * any state, a dropped one included: the queue had the head then. A queue that is not wired holds nothing; one that cannot be read, or a row
 * that cannot be told apart, answers `unreadable`. Never throws.
 */
async function queueRowForHeadOf(
  ctx: AdvanceStepContext,
  pullRequest: number,
  headSha: string,
): Promise<MergeQueueRowForHead> {
  const { mergeQueue, forgeRepository } = ctx.deps;
  if (mergeQueue === undefined) {
    return 'none';
  }
  const now = passTimeMsOf(ctx);
  if (forgeRepository === undefined || now === null) {
    return 'unreadable';
  }
  try {
    const deadlineIso = new Date(now + QUEUE_READ_BUDGET_MS).toISOString();
    const rows: unknown = await mergeQueue.listMergeEntries({ repository: forgeRepository, deadlineIso });
    if (!Array.isArray(rows)) {
      return 'unreadable';
    }
    let found: MergeQueueRowForHead = 'none';
    for (const raw of rows) {
      const row = queueRowOf(raw);
      if (row === null) {
        return 'unreadable';
      }
      if (row.pullRequest === pullRequest && row.headOid === headSha && sameRepositoryRef(row.repository, forgeRepository)) {
        found = 'row';
      }
    }
    return found;
  } catch {
    return 'unreadable';
  }
}

/**
 * Confirm a `conflicted === true` open PR at the exact lane head with a
 * second read of the same pull request in this pass. A single wrong answer from
 * the forge never parks the run: anything other than another open, conflicted
 * read at the same head — a differing answer, unknown conflict state,
 * unavailable or a throw — leaves the fact out and keeps today's behaviour. The
 * queue is read first, and only for such a pull request: `mayConfirmMergeConflict` decides whether
 * the conflict is the run's to judge.
 */
async function confirmPrConflictOf(
  ctx: AdvanceStepContext,
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  forge: ForgeReadPort,
  ref: PullRequestRef,
  pr: AcceptanceFacts['pr'],
  firstSnapshot: PullRequestSnapshot | null,
  laneHeadSha: string,
  laneHead12: string | null,
  ancestry: ForgeAncestryPort | undefined,
  expectedBaseBranch: string,
): Promise<AcceptanceFacts['pr']> {
  if (pr === null || pr.state !== 'open' || firstSnapshot === null) {
    return pr;
  }
  if (pr.headSha !== laneHeadSha) {
    // The conflict of an earlier park was solved by another head: the old one must not reach the queue any more.
    if (!parkedForConflictAtLaneHead(entries, runId) || mergeEnqueueStateOf(entries, runId, laneHead12) === 'answered') {
      return pr;
    }
    const row = await queueRowForHeadOf(ctx, firstSnapshot.number, laneHeadSha);
    return row === 'row' ? pr : { ...pr, solvedByOtherHead: row === 'none' ? 'yes' : 'unknown' };
  }
  if (
    pr.conflicted !== true ||
    !mayConfirmMergeConflict(mergeEnqueueStateOf(entries, runId, laneHead12), await queueRowForHeadOf(ctx, firstSnapshot.number, laneHeadSha))
  ) {
    return pr;
  }
  try {
    const second = await prFactOf(
      forge,
      confirmRefOf(ref, firstSnapshot),
      laneHead12,
      laneHeadSha,
      ancestry,
      expectedBaseBranch,
    );
    if (
      second.pr !== null &&
      second.pr.state === 'open' &&
      second.pr.conflicted === true &&
      second.pr.headSha === laneHeadSha &&
      samePullRequest(firstSnapshot, second.snapshot)
    ) {
      return { ...pr, prConflictConfirmed: true };
    }
  } catch {
    // An unreadable second read never confirms a conflict.
  }
  return pr;
}

/** The merged-list window and the memo life; the list only nominates candidates, every merge is confirmed by a read. */
const MERGED_LIST_WINDOW_MS = 24 * 3_600_000;
const MERGED_LIST_MEMO_MS = 60_000;
const MERGED_LIST_LIMIT = 200;
const PRIOR_ATTEMPT_WALK_MAX = 8;
/** The states the confirmed-merge read serves (every acting state; `ready` and the terminal states never read). */
const MERGED_READ_STATES: readonly LaneRunStateValue[] = [
  'dispatching', 'running', 'seat-failed', 'collecting', 'gating', 'brief-check', 'code-review', 'fixing', 'accepting', 'parked',
  ...FACT_READ_STATES,
];
type MergedListSince = NonNullable<ForgeReadPort['listMergedPullRequestsSince']>;
type MergedCandidates = Awaited<ReturnType<MergedListSince>>;
const mergedListMemo = new WeakMap<object, { readonly atMs: number; readonly read: Promise<MergedCandidates> }>();

/** The pass's own time (`request.nowIso`, handed on by the use case); absent or unreadable is no merged read at all. */
function passTimeMsOf(ctx: AdvanceStepContext): number | null {
  const nowIso = (ctx as { readonly nowIso?: unknown }).nowIso;
  const nowMs = typeof nowIso === 'string' ? Date.parse(nowIso) : Number.NaN;
  return Number.isFinite(nowMs) ? nowMs : null;
}

/** A close this much older than the pass is confirmed; a younger one may still be undone. */
const CLOSED_CONFIRM_AGE_MS = 5 * 60_000;

/**
 * Whether one read confirms the pull request was closed unmerged: `closed`, no
 * merge time, a parseable close time at least five minutes before the pass, the
 * run's own head and base branch, and not a fork's. Anything else — a young or
 * unreadable close, another branch, base or repository, no pass time — is not
 * confirmed.
 */
function closedConfirmedOf(pull: PullRequestSnapshot, nowMs: number, branchName: string, baseBranch: string): boolean {
  if (
    pull.state !== 'closed' ||
    pull.mergedAtIso !== null ||
    pull.headRef !== branchName ||
    pull.baseRef !== baseBranch ||
    pull.isCrossRepository
  ) {
    return false;
  }
  const closedMs = Date.parse(pull.closedAtIso ?? '');
  return Number.isFinite(closedMs) && nowMs - closedMs >= CLOSED_CONFIRM_AGE_MS;
}

/**
 * The ref of the confirming read: the very pull request the first read found,
 * by its number. A branch lookup names the pull request the forge picks for
 * that branch, and that pick may be another one than the first read made; the
 * number names exactly one pull request, so the confirming read always answers
 * about the pull request whose close is in question.
 */
function confirmRefOf(ref: PullRequestRef, snapshot: PullRequestSnapshot | null): PullRequestRef {
  if (ref.kind === 'number' || snapshot === null) {
    return ref;
  }
  return { kind: 'number', number: snapshot.number };
}

/**
 * Whether two reads answered about the same pull request. A confirmation is
 * about the pull request the first read found; an answer about another one
 * (whatever the forge names for the same branch) confirms nothing.
 */
function samePullRequest(first: PullRequestSnapshot | null, second: PullRequestSnapshot | null): boolean {
  return first !== null && second !== null && first.number === second.number;
}

/**
 * Whether this pass is in the one place the decider would end a merging run on
 * a confirmed close: an unread `premerge` or `merge-enqueue` intent whose queue
 * entry did not already merge the head.
 */
function closedStopIsPending(
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  record: LaneRunRecord,
  head12: string | null,
): boolean {
  if (state !== 'merging') {
    return false;
  }
  const pending = laneRunJournalPendingIntent(entries, record.runId);
  if (pending === null || pending.reconciliation !== 'unread') {
    return false;
  }
  if (pending.step !== 'premerge' && pending.step !== 'merge-enqueue') {
    return false;
  }
  return laneRunMergeEnqueueFact(entries, record.runId, record.round, head12) !== 'merged';
}

/**
 * One memoized list read per forge object per minute of pass time (a pass time before the memo's renews it); an
 * unavailable or throwing read is no signal, never an empty list.
 */
function mergedListOf(forge: ForgeReadPort, nowMs: number, fresh: boolean = false): Promise<MergedCandidates> | null {
  const list = forge.listMergedPullRequestsSince;
  if (list === undefined) {
    return null;
  }
  const memo = mergedListMemo.get(forge);
  if (!fresh && memo !== undefined && nowMs >= memo.atMs && nowMs - memo.atMs < MERGED_LIST_MEMO_MS) {
    return memo.read;
  }
  const read = Promise.resolve()
    .then(() => list.call(forge, { sinceIso: new Date(nowMs - MERGED_LIST_WINDOW_MS).toISOString(), limit: MERGED_LIST_LIMIT }))
    .catch((): MergedCandidates => ({ outcome: 'unavailable', reason: 'unreadable-pull-requests' }));
  mergedListMemo.set(forge, { atMs: nowMs, read });
  return read;
}

/** The newest collected head: the nearest attempt with artifacts, walking `priorAttemptId` from `latest` (at most 8). */
async function collectedHeadOf(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<string | null> {
  let attempt: AttemptRecord | null = latest;
  for (let step = 0; step < PRIOR_ATTEMPT_WALK_MAX && attempt !== null; step += 1) {
    if (attempt.artifacts !== null) {
      return attempt.artifacts.headCommit;
    }
    const prior: string | null = attempt.priorAttemptId;
    attempt = prior === null ? null : await ctx.deps.attemptRepo.findAttemptById(prior);
  }
  return null;
}

/** Reads of the ancestry per merged PR: one plus two retries for a transient forge error. */
const ANCESTRY_READS_MAX = 3;

/**
 * Three-valued ancestry of the collected head in the merged head: carried, answered-false or unavailable. An
 * unavailable answer (a transient error, or a head the forge does not know because it was never pushed) is read
 * at most three times; the decider parks on what remains.
 */
async function carryOf(
  ancestry: ForgeAncestryPort | undefined,
  collectedHead: string | null,
  mergedHead: string,
): Promise<NonNullable<NonNullable<AcceptanceFacts['pr']>['carry']>> {
  if (collectedHead === null) {
    return 'answered-false';
  }
  if (collectedHead === mergedHead) {
    return 'carried';
  }
  if (ancestry === undefined) {
    return 'unavailable';
  }
  for (let read = 0; read < ANCESTRY_READS_MAX; read += 1) {
    try {
      const answer = await ancestry.containsCommit({ ancestorSha: collectedHead, descendantSha: mergedHead });
      if (answer.outcome === 'answered') {
        return answer.contains ? 'carried' : 'answered-false';
      }
    } catch {
      // read again, up to the bound
    }
  }
  return 'unavailable';
}

/**
 * REM-MERGEDRUN: the PR of a run in any acting state, confirmed merged. The memoized recent-merge list only
 * nominates a candidate (its head ref equals the run's branch, its base the run's base, its number the recorded one);
 * ONE read of that number, at the run's branch and base, must say `merged` before anything is set. Any other answer,
 * a missing method, an unavailable list or a throw reads null: no signal, never a merge.
 */
async function confirmedMergedPrOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  forge: ForgeReadPort,
): Promise<AcceptanceFacts['pr']> {
  const read = await confirmedMergedPrReadOf(ctx, record, latest, forge);
  return read.kind === 'confirmed' ? read.pr : null;
}

/**
 * The merged-PR read's four answers. `confirmed` is one confirmed merged pull request; `none` is a usable
 * list without any merge of the run's own branch and base; `unwired` is a port without the list method; `unknown` is
 * an answer that could not be read (no pass time, an unavailable or throwing list, or an unreadable candidate).
 */
type ConfirmedMergedPrRead =
  | { readonly kind: 'confirmed'; readonly pr: NonNullable<AcceptanceFacts['pr']> }
  | { readonly kind: 'none' }
  | { readonly kind: 'unwired' }
  | { readonly kind: 'unknown' };

/**
 * The merged-PR read behind `confirmedMergedPrOf`, never throwing. Every matching candidate in the list
 * (oldest first) is confirmed by one read of its number; a merge carrying the lane head wins at once, while a
 * confirmed merge that does not carry it is kept only as a fallback so a later candidate carrying the head is not
 * shadowed. An unreadable sibling candidate (`unknown`) outranks the fallback: it could have carried the head, so
 * neither a stop nor a park may rest on the fallback.
 */
async function confirmedMergedPrReadOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  forge: ForgeReadPort,
  freshList: boolean = false,
): Promise<ConfirmedMergedPrRead> {
  try {
    if (forge.listMergedPullRequestsSince === undefined) {
      return { kind: 'unwired' };
    }
    const nowMs = passTimeMsOf(ctx);
    if (nowMs === null) {
      return { kind: 'unknown' };
    }
    const pending = mergedListOf(forge, nowMs, freshList);
    const list = pending === null ? null : await pending;
    if (list === null) {
      return { kind: 'unwired' };
    }
    if (list.outcome !== 'listed') {
      return { kind: 'unknown' };
    }
    const branch = branchRefOf(record, latest).branchName;
    const base = resolveLaneRunBaseBranch(record);
    const candidates = list.pullRequests.filter(
      (entry) => entry.headRef === branch && entry.baseRefName === base && (record.prNumber === null || entry.number === record.prNumber),
    );
    if (candidates.length === 0) {
      return { kind: 'none' };
    }
    // The confirmation read of each candidate: a merged PR of this repository (never a fork's same-named branch) at
    // the run's own branch and base. Anything else is no signal.
    const collectedHead = await collectedHeadOf(ctx, latest);
    let fallbackConfirmed: NonNullable<AcceptanceFacts['pr']> | null = null;
    let sawUnknown = false;
    for (const candidate of candidates) {
      let read: ReadPullRequestResult | null = null;
      try {
        read = await forge.readPullRequest({ ref: { kind: 'number', number: candidate.number } });
      } catch {
        read = null;
      }
      if (read === null || read.outcome === 'unavailable') {
        sawUnknown = true;
        continue;
      }
      if (read.outcome === 'not-found') {
        continue;
      }
      const pull = read.pullRequest;
      const head12 = head12Of(pull.headSha);
      const confirmed =
        pull.state === 'merged' && pull.headRef === branch && pull.baseRef === base && pull.isCrossRepository === false &&
        pull.number === candidate.number;
      if (!confirmed) {
        continue;
      }
      if (head12 === null) {
        sawUnknown = true;
        continue;
      }
      const carry = await carryOf(ctx.deps.forgeAncestry, collectedHead, pull.headSha);
      const confirmedPr: NonNullable<AcceptanceFacts['pr']> = { state: 'merged', head12, headSha: pull.headSha, baseRef: pull.baseRef, containsLaneHead: carry === 'carried', mergedConfirmed: true, carry };
      if (carry === 'carried') {
        return { kind: 'confirmed', pr: confirmedPr };
      }
      // A merge that may carry the head is not replaced by one that certainly does not.
      if (fallbackConfirmed?.carry !== 'unavailable') {
        fallbackConfirmed = confirmedPr;
      }
    }
    if (sawUnknown) {
      return { kind: 'unknown' };
    }
    return fallbackConfirmed !== null ? { kind: 'confirmed', pr: fallbackConfirmed } : { kind: 'none' };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * The close confirmation: this pass's own read, at the run's own branch and
 * base, of a close old enough that no undo is expected. Nothing prevents a
 * reopen at any age, so before the decider may end the run on that snapshot
 * a second read must confirm that the very same pull request is still
 * closed; a reopen, another pull request or any other answer leaves the
 * fact unconfirmed. Anything else leaves the fact absent and the rules as
 * today.
 */
async function confirmClosedPrOf(
  ctx: AdvanceStepContext,
  forge: ForgeReadPort,
  ref: PullRequestRef,
  prRead: PrReadResult,
  head12: string | null,
  latest: AttemptRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  record: LaneRunRecord,
): Promise<AcceptanceFacts['pr']> {
  const nowMs = passTimeMsOf(ctx);
  const readPull = prRead.pr;
  const branchName = branchRefOf(record, latest).branchName;
  const baseBranch = resolveLaneRunBaseBranch(record);
  const closedCandidate =
    readPull !== null &&
    readPull.state === 'closed' &&
    nowMs !== null &&
    prRead.snapshot !== null &&
    closedConfirmedOf(prRead.snapshot, nowMs, branchName, baseBranch);
  if (!closedCandidate || !closedStopIsPending(state, entries, record, head12)) {
    return readPull;
  }
  const freshRead = await prFactOf(forge, confirmRefOf(ref, prRead.snapshot), head12, latest.artifacts?.headCommit ?? null, ctx.deps.forgeAncestry, baseBranch);
  if (freshRead.pr === null) {
    return readPull;
  }
  if (
    freshRead.pr.state === 'closed' &&
    freshRead.snapshot !== null &&
    samePullRequest(prRead.snapshot, freshRead.snapshot) &&
    closedConfirmedOf(freshRead.snapshot, nowMs, branchName, baseBranch)
  ) {
    return { ...freshRead.pr, closedConfirmed: true };
  }
  return freshRead.pr;
}

/**
 * The branch-closed resolution. The merged list is read before any close is confirmed: a confirmed merge
 * of the run's own branch and base wins outright (the decider ends `merged` on a carried head or parks for a person,
 * never `stopped`), an unreadable answer leaves the close unconfirmed so the merging run keeps reconciling, and only
 * a list without such a merge falls through to the close-confirming read. A requested stop wins over a merge of
 * another head: that merge is not returned, and the close-confirming read decides the run as it would without it.
 */
async function branchClosedPrOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  head12: string | null,
  ref: PullRequestRef,
  prRead: PrReadResult,
  forge: ForgeReadPort,
): Promise<AcceptanceFacts['pr']> {
  const stopRequested = laneRunJournalStopFacts(entries, record.runId).stopMode !== null;
  // A fresh list only when a stop can follow: a close that may end the run, or a stop a person asked for.
  const freshList = closedStopIsPending(state, entries, record, head12) || stopRequested;
  const mergedRead = await confirmedMergedPrReadOf(ctx, record, latest, forge, freshList);
  if (mergedRead.kind === 'unknown') {
    return prRead.pr;
  }
  if (mergedRead.kind === 'confirmed') {
    // A merge of another head is no answer to a requested stop: the close decides the run.
    const unrelatedMerge = stopRequested && mergedRead.pr.carry === 'answered-false';
    if (!unrelatedMerge) {
      return mergedRead.pr;
    }
  }
  return confirmClosedPrOf(ctx, forge, ref, prRead, head12, latest, state, entries, record);
}

/**
 * The acceptance, read-only PR/CI facts of one advance (K6-5) and the merge
 * facts (K6-7). The acceptance journal facts are read always; the port reads
 * run only past acceptance — a state inside the PR/CI window, a collected head
 * to read at, a bound port, and never while halted — otherwise the hard-coded
 * defaults stand (`preMerge: 'none'`, `ci: 'unknown'`, `pr: null`). The PR is
 * read once; its snapshot's merge state feeds the merge facts. CG1: any parked
 * run reads its PR — by number when one is recorded, else by branch — keeping
 * only a merged PR, for the merged-PR rule only.
 */
/**
 * The accept retry ordinal for an acceptance that ended `acceptance-unknown` at `head12`, or null. The latest accept
 * intent at the head must hold an ambiguous `acceptance-unknown` result and no final one. Due when it is the only
 * accept at the head that ended unknown (one automatic retry before the first park), or when the run was resumed
 * since that result (a `parked` conduct entry follows it: one more per resume); never past `LANE_RUN_MAX_RETRY`.
 */
function acceptUnknownRetryOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): number | null {
  if (head12 === null) {
    return null;
  }
  const { latestIntentKey, acceptIntentsAtHead } = acceptIntentsOf(entries, runId, head12);
  if (latestIntentKey === null || acceptIntentsAtHead > LANE_RUN_MAX_RETRY || finalResultOfKey(entries, latestIntentKey) !== null) {
    return null;
  }
  const unknownIndex = entries.findIndex(
    (entry) => entry.kind === 'result' && entry.key === latestIntentKey && entry.outcome === 'ambiguous' && entry.reasonCode === 'acceptance-unknown',
  );
  if (unknownIndex === -1) {
    return null;
  }
  let unknownIntents = 0;
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.key === null || entry.outcome !== 'ambiguous' || entry.reasonCode !== 'acceptance-unknown') {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'step' && parsed.step === 'accept' && parsed.head12 === head12) {
      unknownIntents += 1;
    }
  }
  if (unknownIntents === 1) {
    return acceptIntentsAtHead;
  }
  for (let index = unknownIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state === 'parked') {
      return acceptIntentsAtHead;
    }
  }
  return null;
}

/** The longest lane diff the retry decision reads; a longer list counts as unreadable. */
const MAX_LANE_DIFF_PATHS = 10_000;

/**
 * The changed paths when the answer is a whole list, else null. Paths are compared exactly, so each must be in its plain
 * repository-relative form. An empty list is refused too: a lane with a commit always has a changed file.
 */
function wholePathListOf(answer: unknown): readonly string[] | null {
  if (!Array.isArray(answer) || answer.length === 0 || answer.length > MAX_LANE_DIFF_PATHS) {
    return null;
  }
  // A copy without holes: `every` would skip them.
  const paths: readonly unknown[] = Array.from(answer);
  return paths.every((path): path is string => typeof path === 'string' && screenRepoRelativePath(path) === path) ? paths : null;
}

/** Whether a stored gate row of the attempt's head contradicts itself about its failing files, so that one may be missing. */
function hasContradictoryFileList(
  journal: Awaited<ReturnType<NonNullable<AdvanceStepContext['deps']['executionJournal']>['listJournalEntriesForAttempt']>>,
  attemptId: string,
  headCommit: string,
): boolean {
  return journal.some((entry) => {
    if (entry.action !== 'accept' || entry.attemptId !== attemptId || !entry.id.startsWith(`${attemptId}:accept:${headCommit}`)) {
      return false;
    }
    const { failingFiles, failingFile, truncated } = storedDetailOf(entry) ?? {};
    const listed: readonly unknown[] | null = Array.isArray(failingFiles) ? failingFiles : null;
    return (
      (failingFiles !== undefined && listed === null) ||
      (failingFile !== undefined && failingFile !== null && listed?.includes(failingFile) !== true) ||
      (truncated !== undefined && truncated !== false && (truncated !== true || listed === null))
    );
  });
}

/**
 * The lane's whole diff between the run's FIRST attempt's base (a fix round's own base covers only that
 * round) and the latest attempt's head, read through the latest attempt's recorded host. Once the run's
 * journal holds a completed refresh of an accept key, the latest attempt's base is read instead, so the
 * diff never holds what `main` changed. Undefined when `readChangedPaths` is not wired; null when anything
 * of it is missing, malformed or cannot be read, which the caller treats as unknown and never retries on.
 */
async function laneDiffOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
): Promise<readonly string[] | null | undefined> {
  const port = ctx.deps.artifactPort;
  if (port.readChangedPaths === undefined) {
    return undefined;
  }
  const read = port.readChangedPaths.bind(port);
  const firstId = record.attemptIds[0];
  const head = latest.artifacts?.headCommit ?? null;
  const host = conductedRunnerOf(latest);
  if (firstId === undefined || head === null || host === null) {
    return null;
  }
  const first = await ctx.deps.attemptRepo.findAttemptById(firstId);
  if (first === null || first.id !== firstId || head12Of(first.baseCommit) === null) {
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

/**
 * The files each failed check of the latest gate run at the attempt's head names; null when no check failed. A file
 * that is not listed may be the lane's own, so a cut short list or an unreadable row is null too.
 */
async function reportedFailingFilesOf(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<readonly (readonly string[])[] | null> {
  if (ctx.deps.executionJournal === undefined || latest.artifacts === null) {
    return null;
  }
  const { headCommit } = latest.artifacts;
  const journal = await ctx.deps.executionJournal.listJournalEntriesForAttempt(latest.id);
  const failing = nonPassingGatePredicatesOf(journal, latest.id, headCommit);
  if (
    failing.length === 0 || failing.some((predicate) => predicate.failingFilesTruncated === true) ||
    hasUnreadableGateRow(journal, latest.id, headCommit) || hasContradictoryFileList(journal, latest.id, headCommit)
  ) {
    return null;
  }
  return failing.map((predicate) => predicate.failingFiles ?? []);
}

/**
 * The files of the slow failure a base update may answer: the latest slow result at the head is a real failure (an
 * accept that ended unknown is no result) and every failed check names a file. A later run that was started and has no
 * result yet reads as no failure, so the branch never moves under it.
 */
async function filesOfLatestSlowFailure(
  ctx: AdvanceStepContext,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
): Promise<readonly string[] | null> {
  const head12 = head12Of(latest.artifacts?.headCommit ?? null);
  const result = entries.filter((entry) => {
    const parsed = entry.kind !== 'result' || entry.key === null ? null : parseLaneRunKey(entry.key);
    return parsed?.kind === 'step' && parsed.step === 'accept' && parsed.head12 === head12 && entry.reasonCode !== 'acceptance-unknown';
  }).at(-1);
  if (result?.reasonCode !== 'acceptance-rejected' || result.detail !== SLOW_GATE_REJECTION_DETAIL) {
    return null;
  }
  const files = await reportedFailingFilesOf(ctx, latest);
  return files === null || files.some((named) => named.length === 0) ? null : [...new Set(files.flat())];
}

/**
 * The accept retry ordinal for the slow gate phase, or null. Read from the journal alone, except for the one
 * question a failure needs answered: does it name a file of the lane? The latest accept result at the head must be the
 * slow-gate rejection or the slow-gate unknown. A real failure is retried once, only when no failing file the gate
 * named is one of the lane's owned paths and no failing file lies in the lane's own diff since its first attempt's
 * base; a failure that names no file is retried once too, and one that cannot be read — an unreadable gate row, a cut
 * short file list, or an unreadable diff — is never retried (it goes to the fix round as before).
 * After a fix round that changed nothing, `unownedSlowRerunOf` decides whether the head is owed one more run.
 * An infrastructure answer is retried up to `SLOW_GATE_INFRA_RETRIES` times without using up that one retry. Once those
 * are spent the run parks, and a resume since the last answer gives one more run; never past `LANE_RUN_MAX_RETRY`.
 */
async function slowGateRetryOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
  head12: string | null,
): Promise<number | null> {
  if (head12 === null || latest.artifacts === null) {
    return null;
  }
  const { latestIntentKey, acceptIntentsAtHead } = acceptIntentsOf(entries, record.runId, head12);
  if (latestIntentKey === null || acceptIntentsAtHead > LANE_RUN_MAX_RETRY) {
    return null;
  }
  let failed = 0;
  let infra = 0;
  let latestKind: 'failed' | 'infra' | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== record.runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'accept' || parsed.head12 !== head12) {
      continue;
    }
    const final = finalResultOfKey(entries, entry.key);
    latestKind = null;
    if (final !== null && final.reasonCode === 'acceptance-rejected' && final.detail === SLOW_GATE_REJECTION_DETAIL) {
      failed += 1;
      latestKind = 'failed';
    } else if (final !== null && final.reasonCode === 'acceptance-rejected' && final.detail === SLOW_GATE_INFRA_DETAIL) {
      infra += 1;
      latestKind = 'infra';
    }
  }
  if (latestKind === 'infra') {
    // The bounded retries ran out and the run parked: a resume since then is worth one more run.
    return infra <= SLOW_GATE_INFRA_RETRIES ? acceptIntentsAtHead : acceptanceRetryOf(entries, record.runId, head12);
  }
  if (latestKind === null || failed > 2 || ctx.deps.executionJournal === undefined || ctx.deps.workOrderRepo === undefined) {
    return null;
  }
  // CI ran a known flake again itself, so a red `gate` is final.
  if (await suitesInCiOf(ctx, record)) {
    return null;
  }
  try {
    // A fix round that changed nothing at this head after failures only in unowned tests: run it once more — unless
    // one of its reported files is the lane's own change, or the lane's diff cannot be read.
    const rerun = await unownedSlowRerunOf(ctx, record, entries, latest);
    if (rerun !== null) {
      const rerunDiff = await laneDiffOf(ctx, record, entries, latest);
      if (rerunDiff === null || (rerunDiff !== undefined && rerun.some((report) => isOwnedPath(report.file, rerunDiff)))) {
        return null;
      }
      return acceptIntentsAtHead;
    }
    if (failed !== 1) {
      return null;
    }
    const workOrder = await ctx.deps.workOrderRepo.findWorkOrderById(record.workOrderId);
    if (workOrder === null) {
      return null;
    }
    const owned = [...workOrder.ownedPaths];
    const files = (await reportedFailingFilesOf(ctx, latest))?.flat();
    if (files === undefined) {
      return null;
    }
    const diff = files.length === 0 ? undefined : await laneDiffOf(ctx, record, entries, latest);
    for (const file of files) {
      if (isOwnedPath(file, owned)) {
        return null;
      }
      if (diff !== undefined && (diff === null || isOwnedPath(file, diff))) {
        return null;
      }
    }
    return acceptIntentsAtHead;
  } catch {
    return null;
  }
}

export async function acceptanceFactsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord | null,
  head12: string | null,
  halted: boolean,
): Promise<AcceptanceFacts> {
  const acceptance = acceptanceOf(entries, record.runId, head12);
  const acceptanceRetry = acceptanceRetryOf(entries, record.runId, head12);
  // F61: the journal-only read is three-valued; a pre-AR1 (`unclassified`)
  // rejection is classified from the assessment at the head, only in
  // `accepting` — the only state whose decider rule reads this fact — and
  // never while halted. Every failed read parks as today (`other`).
  const rejectionRead = acceptanceRejectionOf(entries, record.runId, head12);
  let acceptanceRejection: AcceptanceFacts['acceptanceRejection'] = 'other';
  if (rejectionRead === 'review-findings' || rejectionRead === 'second-review-required' || rejectionRead === 'slow-gate' || rejectionRead === 'slow-gate-infra' || rejectionRead === 'git-folder-changed' || rejectionRead === 'ci-owed') {
    acceptanceRejection = rejectionRead;
  } else if (
    rejectionRead === 'unclassified' &&
    state === 'accepting' &&
    !halted &&
    latest !== null &&
    latest.artifacts !== null
  ) {
    acceptanceRejection = await classifyRejectionFromAssessment(ctx, record, latest, entries);
  } else if (rejectionRead === 'review-missing' && state === 'accepting' && !halted && (await reviewOwedAt(ctx, record, entries, latest))) {
    acceptanceRejection = 'review-owed';
  }
  const secondReviewReassess =
    (acceptanceRejection === 'second-review-required' || acceptanceRejection === 'review-owed') &&
    acceptance === 'rejected' && state === 'accepting' && !halted
      ? secondReviewReassessOf(entries, record.runId, head12)
      : null;
  const slowGateRetry =
    state === 'accepting' && !halted && ctx.deps.gatePhases === true && latest !== null && latest.artifacts !== null &&
    acceptance === 'rejected' && (acceptanceRejection === 'slow-gate' || acceptanceRejection === 'slow-gate-infra')
      ? await slowGateRetryOf(ctx, record, entries, latest, head12)
      : state === 'accepting' && !halted && acceptanceRejection === 'git-folder-changed' ? acceptanceRetry : null;
  const acceptIntents = head12 === null ? 0 : acceptIntentsOf(entries, record.runId, head12).acceptIntentsAtHead;
  const ciOwedAccept =
    state === 'accepting' && acceptanceRejection === 'ci-owed' && acceptIntents <= LANE_RUN_MAX_RETRY &&
    onPullRequestBeforeAcceptance(entries, record.runId, head12)
      ? acceptIntents
      : null;
  const acceptUnknownRetry =
    state === 'accepting' && !halted && acceptance === 'unknown' ? acceptUnknownRetryOf(entries, record.runId, head12) : null;
  const acceptedHead12 = acceptedHead12Of(entries, record.runId);
  let preMerge: AcceptanceFacts['preMerge'] = 'none';
  let ciFact: Pick<AcceptanceFacts, 'ci' | 'ciRerunRefusal'> = { ci: 'unknown' };
  let pr: AcceptanceFacts['pr'] = null;
  const canRead = !halted && latest !== null && latest.artifacts !== null && FACT_READ_STATES.includes(state);
  if (canRead) {
    const headSha = latest.artifacts.headCommit;
    if (ctx.deps.reviewRequest !== undefined) {
      preMerge = await preMergeFactOf(ctx.deps.reviewRequest, latest.id, headSha, record, entries);
    }
    if (ctx.deps.ciState !== undefined) {
      ciFact = await ciRerunFactOf(ctx, record, state, entries, headSha, await ciFactOf(ctx.deps.ciState, headSha));
    }
  }
  // CT-2a: an owner-merge park reads the PR so G5 can leave once the PR merges
  // with the lane head; R4a adds the parked `branch-behind` and `ambiguous`/`open-pr`
  // reads (by branch, even when `prNumber` is set) so the decider's G3b0 can leave
  // the settled open-pr park; every other park keeps reading nothing.
  const parkedPrRead =
    state === 'parked' &&
    record.parked !== null &&
    (record.parked.reason === 'branch-behind' ||
      (record.parked.reason === 'ambiguous' && record.parked.qualifier === 'open-pr'));
  const canReadPr =
    !halted &&
    latest !== null &&
    latest.artifacts !== null &&
    (FACT_READ_STATES.includes(state) ||
      (state === 'parked' && record.parked?.reason === 'owner-merge') ||
      parkedPrRead);
  if (canReadPr && ctx.deps.forgeRead !== undefined) {
    const ref = parkedPrRead ? branchRefOf(record, latest) : pullRequestRefOf(record, latest);
    const prRead = await prFactOf(
      ctx.deps.forgeRead,
      ref,
      head12,
      latest.artifacts.headCommit,
      ctx.deps.forgeAncestry,
      resolveLaneRunBaseBranch(record),
    );
    pr = prRead.pr;
    // A branch read without a recorded pull request number returns the forge's
    // newest pull request on the branch, which can be a newer closed one shadowing an
    // earlier merge of the same branch. Before any close is confirmed, the merged list
    // is consulted; only a list without a merge of the run's own branch and base lets
    // the close-confirming read run.
    const branchClosed =
      ref.kind === 'branch' && record.prNumber === null && prRead.pr !== null && prRead.pr.state === 'closed';
    if (branchClosed) {
      pr = await branchClosedPrOf(ctx, record, latest, state, entries, head12, ref, prRead, ctx.deps.forgeRead);
    } else {
      pr = await confirmClosedPrOf(ctx, ctx.deps.forgeRead, ref, prRead, head12, latest, state, entries, record);
    }
    if (state === 'merging') {
      pr = await confirmPrConflictOf(
        ctx,
        entries,
        record.runId,
        ctx.deps.forgeRead,
        ref,
        pr,
        prRead.snapshot,
        latest.artifacts.headCommit,
        head12,
        ctx.deps.forgeAncestry,
        resolveLaneRunBaseBranch(record),
      );
    }
  }
  // CG1: any parked run, with or without a recorded PR number, reads its PR —
  // by number when one is recorded, else by the run's own branch; the lookup
  // keeps only a merged PR — never an open one — and is for the merged-PR rule
  // only. It does not write the record, save a prNumber, or feed the merge facts.
  if (
    !halted &&
    !canReadPr &&
    state === 'parked' &&
    record.parked !== null &&
    latest !== null &&
    latest.artifacts !== null &&
    ctx.deps.forgeRead !== undefined
  ) {
    const ref = pullRequestRefOf(record, latest);
    const lookup = await prFactOf(
      ctx.deps.forgeRead,
      ref,
      head12,
      latest.artifacts.headCommit,
      ctx.deps.forgeAncestry,
      resolveLaneRunBaseBranch(record),
      branchRefOf(record, latest).branchName,
    );
    if (lookup.pr !== null && lookup.pr.state === 'merged') {
      pr = lookup.pr;
    }
  }
  if (pr === null && !halted && latest !== null && ctx.deps.forgeRead !== undefined && MERGED_READ_STATES.includes(state)) {
    pr = await confirmedMergedPrOf(ctx, record, latest, ctx.deps.forgeRead);
  }
  const merge = mergeFactsOf(acceptance, ctx.deps.autoMergeEnabled);
  return { acceptance, acceptanceRetry, acceptanceRejection, ciOwedAccept, secondReviewReassess, slowGateRetry, acceptUnknownRetry, acceptedHead12, preMerge, ...ciFact, pr, merge };
}

/**
 * The merge facts (K6-7, KS7b): `oneWayDoor` is false exactly when the head is
 * accepted (the acceptance assessment already blocks on an open one-way door
 * with blocker kind `door`; anything else, including unreadable, is true), and
 * `policyGrant` is the dependency's `autoMergeEnabled` boolean. KS7b removed
 * `branchBehind` and `trainFree`: the daemon's merge queue updates the branch
 * and serialises the merges, so the run no longer reads either.
 */
function mergeFactsOf(acceptance: AcceptanceFacts['acceptance'], autoMergeEnabled: boolean | undefined): MergeFacts {
  return { oneWayDoor: acceptance !== 'accepted', policyGrant: autoMergeEnabled === true };
}

/**
 * AR1: the journalled accept result's detail token for a rejected assessment.
 * `'review-findings'` only when every blocker is kind `other` AND a
 * `brief-check` or `code-review` receipt at the exact head still blocks with
 * at least one finding. Never reads or journals any blocker or finding text.
 */
async function reviewFindingsDetailOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  attemptId: string,
  headSha: string,
  blockers: readonly { readonly kind: string }[] | undefined,
): Promise<'review-findings' | 'second-review-required' | null> {
  if (blockers === undefined || blockers.length === 0) {
    return null;
  }
  // CB21: a second-review blocker is recorded whenever it applies, unless a
  // failed review at the head routes the run to the normal fix round.
  const needsSecondReview = blockers.some((blocker) => blocker.kind === 'second-review-required');
  if (!blockersAllowReviewRouting(blockers, needsSecondReview)) {
    return needsSecondReview ? 'second-review-required' : null;
  }
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  if (await reviewFindingsAtHead(ctx, record, entries, attemptId, headSha)) {
    return 'review-findings';
  }
  return needsSecondReview ? 'second-review-required' : null;
}

/** The accept body after its intent (K6-5): one assessment at the exact head, mapped by reason code only. */
async function runAcceptBody(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision | ReconcileDecision,
  request: AdvanceLaneRunRequest,
  key: string,
): Promise<AdvanceLaneRunResult> {
  const assessment = ctx.deps.acceptanceAssessment;
  if (assessment === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const headSha = latest.artifacts.headCommit;
  // Before the base update, the checks and the assessment: a replay that an earlier pass began is settled whatever they would say.
  const begunReplay = await begunReplayOf({ ctx, record, gathered, decision, request, key });
  if (begunReplay !== null) {
    return begunReplay;
  }
  const baseUpdate = await acceptBaseUpdateOf(
    { ctx, record, gathered, decision, request, key }, (entries) => filesOfLatestSlowFailure(ctx, entries, latest),
  );
  if (baseUpdate !== null) {
    return baseUpdate;
  }
  let result: 'completed' | 'ambiguous';
  let reasonCode: LaneRunResultReasonCode;
  let detail: string | null = null;
  // A run that takes its suites from CI needs its pull request first: until the head is on it, everything else is
  // assessed here and the suites' checks are left open. Nothing is accepted by that.
  const inCi = ctx.deps.gatePhases === true && (await suitesInCiOf(ctx, record));
  let owed: readonly string[] = [];
  if (inCi && !onPullRequestBeforeAcceptance(await ctx.deps.runJournal.listForRun(record.runId), record.runId, head12Of(headSha))) {
    const checks = await checksOwedToCi(ctx, latest);
    if (checks === null) {
      const refusal = await appendRunResult(ctx, request, key, 'ambiguous', 'acceptance-unknown');
      return refusal !== null
        ? refusedResult(refusal)
        : { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'acceptance-unknown' };
    }
    owed = checks;
  }
  // GATEPHASE: the slow half of a two-phase gate runs here, after the reviews passed and before the
  // assessment. A gate that is not two-phase has nothing left to run and passes at once.
  // Read before the slow gate runs: a later failed read can then neither be lost nor leave a plain `accepted`.
  const run: SlowRunKind = owed.length > 0 ? { kind: 'usual' } : await slowRunKindOf(ctx, record, latest, request.nowIso);
  const slow = owed.length > 0 ? 'passed'
    : run.kind === 'spent' ? 'failed'
    : run.kind === 'unknown' ? 'unknown'
    : await runSlowGatePhase(ctx, record, latest, request, key, inCi, run);
  if (slow === 'pending') {
    return { outcome: 'waiting', reason: 'gate-pending' };
  }
  if (slow !== 'passed') {
    const changed = typeof slow === 'object' ? gitFolderChangeDetail(slow.gitFolderChanged) : null;
    const rejected = slow === 'failed' || slow === 'infra' || changed !== null;
    const slowReason: LaneRunResultReasonCode = rejected ? 'acceptance-rejected' : 'acceptance-unknown';
    const slowDetail = slow === 'failed' ? SLOW_GATE_REJECTION_DETAIL : slow === 'infra' ? SLOW_GATE_INFRA_DETAIL : changed;
    const slowResult = rejected ? 'completed' : 'ambiguous';
    const slowRefusal = await appendRunResult(ctx, request, key, slowResult, slowReason, slowDetail);
    if (slowRefusal !== null) {
      return refusedResult(slowRefusal);
    }
    return {
      outcome: 'acted', step: decision.step, key, result: slowResult, reasonCode: slowReason,
      ...(slowDetail !== null ? { detail: slowDetail } : {}),
    };
  }
  try {
    // The conductor's pre-PR accept uses the receipts-only assessment: no
    // acceptance is stored, but a `passed` answer at the exact head accepts.
    const outcome = await assessment.assessHeadReceipts({
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      candidateHeadSha: headSha,
      policyRevision: record.runPolicyRevision,
      ...(owed.length > 0 ? { deferredChecks: owed } : {}),
    });
    if (outcome.outcome === 'passed') {
      if (outcome.assessedHeadSha === headSha) {
        result = 'completed';
        reasonCode = owed.length > 0 ? 'acceptance-rejected' : 'accepted';
        detail = owed.length > 0 ? CI_OWED_DETAIL : null;
      } else {
        result = 'ambiguous';
        reasonCode = 'acceptance-unknown';
      }
    } else if (outcome.outcome === 'rejected') {
      result = 'completed';
      reasonCode = 'acceptance-rejected';
      const code = outcome.blockerCode;
      detail =
        (await reviewFindingsDetailOf(ctx, record, latest.id, headSha, outcome.blockerDetails)) ??
        (code !== undefined && ACCEPTANCE_REFUSAL_DETAILS.includes(code) ? code : null);
    } else {
      result = 'ambiguous';
      reasonCode = 'acceptance-unknown';
    }
  } catch {
    // A thrown assessment leaves the intent unread (mirror performReview's
    // pendingReview shape): append no result; the next advance's G3a routes the
    // key to reconcileAccept, which re-runs the assessment. An `unknown`
    // OUTCOME from the port (not a throw) keeps the ambiguous result below.
    return { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'acceptance-unknown' };
  }
  // The suites and the assessment took time. Under a halt that began since, the intent stays open and is
  // reconciled when the halt ends.
  if (await haltBegan(request)) {
    return { outcome: 'waiting', reason: 'halted' };
  }
  // After the assessment, so that a rejected head is not moved, and before the result, so that no pull request exists yet.
  if (reasonCode === 'accepted' || detail === CI_OWED_DETAIL) {
    const listUpdate = await listConflictUpdateOf({ ctx, record, gathered, decision, request, key });
    if (listUpdate !== null) {
      return listUpdate;
    }
  }
  const secondPass = reasonCode === 'accepted' && run.kind === 'second' ? run.failedFirst : null;
  if (secondPass !== null) {
    detail = SECOND_RUN_PASS_DETAIL;
  }
  const resultRefusal = await appendRunResult(ctx, request, key, result, reasonCode, detail);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  if (secondPass !== null) {
    await recordSecondRunPass(ctx, record, latest, secondPass, request.nowIso);
  }
  return { outcome: 'acted', step: decision.step, key, result, reasonCode, ...(detail !== null ? { detail } : {}) };
}

async function haltBegan(request: AdvanceLaneRunRequest): Promise<boolean> {
  try {
    return (await request.haltedNow?.()) ?? false;
  } catch {
    return true;
  }
}

/** The acceptance checks of the frozen brief whose commands are suites CI runs; null when the brief cannot be read. */
async function checksOwedToCi(ctx: AdvanceStepContext, latest: AttemptRecord): Promise<readonly string[] | null> {
  const manifest = await readVerifiedFrozenManifest(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
  const checks = manifestAcceptanceChecks(manifest);
  const spec = manifest?.acceptanceSpec as { readonly commands?: unknown } | null | undefined;
  const commands = spec?.commands;
  if (checks === null || !Array.isArray(commands) || commands.length !== checks.length) {
    return null;
  }
  return checks.filter((_, index) => {
    const argv = (commands[index] as { readonly argv?: unknown } | null)?.argv;
    return Array.isArray(argv) && isCiCoveredSuite(argv);
  });
}

/** Whether the run's gate at this head passed with only its fast phase (a `phased` gate-passed detail). */
async function gatePassedFastOnly(ctx: AdvanceStepContext, record: LaneRunRecord, headSha: string): Promise<boolean> {
  try {
    const head12 = head12Of(headSha);
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    return entries.some((entry) => {
      const fastOnly = entry.detail === PHASED_GATE_PASS_DETAIL || entry.detail === PHASED_RERUN_GATE_PASS_DETAIL;
      if (entry.kind !== 'result' || entry.reasonCode !== 'gate-passed' || !fastOnly) {
        return false;
      }
      const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
      return parsed !== null && parsed.kind === 'step' && parsed.step === 'gate' && parsed.head12 === head12;
    });
  } catch {
    return true;
  }
}

/**
 * Whether the slow gate run just evaluated (journal run `gateRun`, 0 for the first accept key) holds a command that
 * definitely failed (`fail`). Only that run is read: an `unknown` that stored no rows must not re-read an earlier failed
 * run and spend the retry again. Unreadable reads as no.
 */
async function slowRunHasDefiniteFailure(ctx: AdvanceStepContext, latest: AttemptRecord, gateRun: number): Promise<boolean> {
  if (ctx.deps.executionJournal === undefined || latest.artifacts === null) {
    return false;
  }
  try {
    const entries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(latest.id);
    return nonPassingSlowGatePredicatesOfRun(entries, latest.id, latest.artifacts.headCommit, gateRun).some((predicate) => predicate.verdict === 'fail');
  } catch {
    return false;
  }
}

/**
 * GATEPHASE: evaluate the slow half of the frozen gate at the accepted head, under the accept key's retry.
 * `passed` also covers a gate that is not two-phase (nothing deferred) and an unwired gate port (today's
 * path); `pending` leaves the accept intent unread, so the next pass polls the same jobs again; a failure of
 * the slow commands is `failed`; every other answer, a throw and a receipt that cannot be recorded are
 * `unknown`, never a pass.
 */
async function runSlowGatePhase(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
  key: string,
  inCi: boolean,
  run: SlowRunKind,
): Promise<'passed' | 'failed' | 'pending' | 'infra' | 'unknown' | { readonly gitFolderChanged: string }> {
  const gate = ctx.deps.evaluateAttemptGate;
  if (latest.artifacts === null) {
    return 'passed';
  }
  if (ctx.deps.gatePhases !== true) {
    // Switched off: no second phase is asked for, as before. A gate that passed only its fast phase while the
    // switch was on still owes the slow phase, so it fails closed instead of reading as a full pass.
    return (await gatePassedFastOnly(ctx, record, latest.artifacts.headCommit)) ? 'unknown' : 'passed';
  }
  if (gate === undefined) {
    return 'passed';
  }
  const parsedKey = parseLaneRunKey(key);
  // The one re-run names no run number, so a retry or a restart reads or continues it and never starts another.
  // One that already passed is read under the attempt that ran it; its receipts are recorded for this attempt.
  const gatedAttemptId = run.kind === 'second' && run.storedIn !== undefined ? run.storedIn : latest.id;
  const gateRun = run.kind !== 'second' && parsedKey !== null && parsedKey.kind === 'step' ? (parsedKey.retry ?? undefined) : undefined;
  try {
    const verdict = await gate.evaluateAttemptGate({
      attemptId: gatedAttemptId,
      candidateHeadSha: latest.artifacts.headCommit,
      ...(gateRun === undefined ? {} : { gateRun }),
      phase: 'slow',
      ...(inCi ? { slowInCi: true as const } : {}),
      allowPending: true,
    });
    if (verdict.verdict === 'pending') {
      return 'pending';
    }
    if (verdict.verdict === 'failed') {
      return 'failed';
    }
    if (verdict.verdict === 'unknown' && typeof verdict.gitFolderChanged === 'string') {
      return { gitFolderChanged: verdict.gitFolderChanged };
    }
    if (verdict.verdict === 'unknown' && (verdict as { refused?: unknown }).refused === undefined) {
      // The gate answered but gave no verdict (no slot, a killed command, an unreachable host): infrastructure,
      // unless a command of the same run definitely failed. The gate's verdict is decided by the FIRST non-pass in
      // declared order, so a killed command before a failed one hides the failure behind `unknown`; the definite
      // failure wins here, so it takes the failure path with its ownership check and its fix round.
      return (await slowRunHasDefiniteFailure(ctx, latest, gateRun ?? 0)) ? 'failed' : 'infra';
    }
    if (verdict.verdict !== 'passed') {
      return 'unknown';
    }
    if (verdict.commandIndexes !== undefined && verdict.commandIndexes.length > 0) {
      const recorded = await recordGateReceipts(
        ctx, record, latest, key, request, verdict.results ?? [], verdict.commandIndexes,
      );
      if (recorded !== null) {
        return 'unknown';
      }
    }
    return 'passed';
  } catch {
    return 'unknown';
  }
}

/**
 * The `act accept` step (K6-5): assess the collected head through
 * `AcceptanceAssessmentPort` under the keyed intent. Only reason codes are
 * journalled — the receipt id is not (acceptance is idempotent per head; the
 * merge reads it again through AM4a), never a reason or blocker text. A
 * thrown assessment stays `ambiguous` with no result for the reconcile; an
 * `unknown` outcome journals ambiguous.
 */
export async function performAccept(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const preCheck = acceptPreCheck(ctx, gathered, decision);
  if (preCheck !== null) {
    return preCheck;
  }
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  return runAcceptBody(ctx, record, gathered, decision, request, decision.key);
}

/** The accept's pre-checks before its intent (K6-5): the wiring and the collected head. */
function acceptPreCheck(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision | ReconcileDecision,
): AdvanceLaneRunResult | null {
  if (ctx.deps.acceptanceAssessment === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  return null;
}

/**
 * The accept reconcile (K6-5): acceptance is not one-way, so the reconcile
 * re-runs the assessment body under the pending key — no second intent, the
 * result appended under `decision.key`.
 */
export async function reconcileAccept(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const preCheck = acceptPreCheck(ctx, gathered, decision);
  if (preCheck !== null) {
    return preCheck;
  }
  return runAcceptBody(ctx, record, gathered, decision, request, decision.key);
}

/** The frozen D7 note sections of the brief manifest: three non-empty strings; null when absent or malformed. */
function frozenPrNotesOf(manifest: Record<string, unknown> | null): LaneRunPrBodyFrozen | null {
  const notes = manifest?.prNotes;
  if (typeof notes !== 'object' || notes === null || Array.isArray(notes)) {
    return null;
  }
  const record = notes as Record<string, unknown>;
  const text = (field: string): string => (typeof record[field] === 'string' ? (record[field] as string) : '');
  const hardToUndo = text('hardToUndo');
  const assumptions = text('assumptions');
  const challengeThis = text('challengeThis');
  if (hardToUndo.trim().length === 0 || assumptions.trim().length === 0 || challengeThis.trim().length === 0) {
    return null;
  }
  return { hardToUndo, assumptions, challengeThis };
}

/**
 * GB1/RV3: the run's latest review-step intent key (`step`: `brief-check` or
 * `code-review`) at the accepted head, or null. Read from the journal entries
 * in reverse; only step keys of exactly `step` whose head12 matches the
 * accepted head count.
 */
function latestReviewStepIntentKeyOf(
  entries: readonly LaneRunJournalEntryRecord[],
  step: 'brief-check' | 'code-review',
  headSha: string,
): string | null {
  const head12 = head12Of(headSha);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== 'intent') {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== step || parsed.head12 !== head12) {
      continue;
    }
    return entry.key;
  }
  return null;
}

/**
 * GB1 (correction 3): the key carries minors only when its final journal
 * result is the minor-only override itself — `review-passed` with the fixed
 * detail `minor-only-findings`. Any other result, or none, carries nothing.
 */
function hasMinorOnlyOverrideResult(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  return entries.some(
    (entry) =>
      entry.kind === 'result' &&
      entry.key === key &&
      entry.outcome !== 'ambiguous' &&
      entry.reasonCode === 'review-passed' &&
      entry.detail === 'minor-only-findings',
  );
}

/** Two remarks with the same file, line and text are the same remark from two reviews. */
function remarkIdentityOf({ filePath, line, summary }: {
  readonly filePath: string | null; readonly line: number | null; readonly summary: string;
}): string {
  return JSON.stringify([filePath, line, summary]);
}

/**
 * How many remarks the reviews of the run kept for later, for the text of its pull request. Only a run after a fix
 * round can have some. A journal that cannot be read gives an incomplete count, so the text is never silent.
 */
async function followUpCountOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
): Promise<LaneRunFollowUpCount | undefined> {
  if (record.round < 1) {
    return undefined;
  }
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    const { findings, complete } = await runFollowUpsOf({
      reviewRequest: ctx.deps.reviewRequest,
      entries,
      attempts: gathered.attemptRecords,
      runId: record.runId,
    });
    return { total: new Set(findings.map(remarkIdentityOf)).size, complete };
  } catch {
    return { total: 0, complete: false };
  }
}

/**
 * Receipt findings map onto the carried shape; only `minor` and `nit` are
 * carried. An entry with exactly the file, line and text of one already
 * carried is the same entry from another review and is kept once.
 */
function carryMinorsOfReceipt(carried: Map<string, LaneRunCarriedMinor>, receipt: {
  readonly findings: readonly { readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
    readonly summary: string; readonly filePath: string | null; readonly line: number | null }[];
}): void {
  for (const { severity, summary, filePath, line } of receipt.findings) {
    if (severity !== 'minor' && severity !== 'nit') {
      continue;
    }
    const identity = remarkIdentityOf({ filePath, line, summary });
    if (!carried.has(identity)) {
      carried.set(identity, { severity, filePath, line });
    }
  }
}

/**
 * GB1/RV3: the minors the open-PR body carries from the passing review
 * receipts at the accepted head — the minor-only override receipts of
 * `brief-check` and `code-review`, plus the latest `pre-merge` receipt when
 * it reads as `passed` at the head (`decideStoredReviewOutcome`). Display only and bounded at
 * `CARRIED_MINORS_MAX` items: a missing read, no intent, no override result,
 * no request id, an absent dep, a non-found or throwing receipt read
 * contributes no lines — the PR still opens.
 */
const CARRIED_MINORS_MAX = 50;

async function carriedMinorsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  headSha: string,
): Promise<LaneRunCarriedMinor[]> {
  const port = ctx.deps.reviewRequest;
  if (port === undefined) {
    return [];
  }
  let entries: readonly LaneRunJournalEntryRecord[];
  try {
    entries = await ctx.deps.runJournal.listForRun(record.runId);
  } catch {
    return [];
  }
  const carried = new Map<string, LaneRunCarriedMinor>();
  // The minor-only override receipts of the two review steps: the key carries
  // minors only when its final journal result is the override itself —
  // `review-passed` with the fixed detail `minor-only-findings`.
  for (const step of ['brief-check', 'code-review'] as const) {
    if (carried.size >= CARRIED_MINORS_MAX) {
      break;
    }
    const key = latestReviewStepIntentKeyOf(entries, step, headSha);
    if (key === null || !hasMinorOnlyOverrideResult(entries, key)) {
      continue;
    }
    let requestId: string | null;
    try {
      requestId = await intentMintedIdOf(ctx, key);
    } catch {
      continue;
    }
    let found: FindReviewReceiptResult | FindLatestReceiptOfKindResult;
    try {
      found =
        requestId === null
          ? await port.findLatestReceiptOfKind({ attemptId: latest.id, candidateHeadSha: headSha, kind: step })
          : await port.findReviewReceipt({
              attemptId: latest.id,
              requestId,
              candidateHeadSha: headSha,
            });
    } catch {
      continue;
    }
    if (found.outcome === 'found') {
      carryMinorsOfReceipt(carried, found.receipt);
    }
  }
  // The pre-merge receipt at the exact head: when it reads as `passed`, its
  // own step's scope included, its minors join the Challenge section too.
  if (carried.size < CARRIED_MINORS_MAX) {
    try {
      const preMerge = await port.findLatestReceiptOfKind({
        attemptId: latest.id,
        candidateHeadSha: headSha,
        kind: 'pre-merge',
      });
      if (
        preMerge.outcome === 'found' &&
        preMerge.receipt.candidateHeadSha === headSha &&
        decideStoredReviewOutcome(preMerge.receipt, { runId: record.runId, round: record.round, entries }) === 'passed'
      ) {
        carryMinorsOfReceipt(carried, preMerge.receipt);
      }
    } catch {
      // Display only: an unavailable pre-merge receipt contributes no lines.
    }
  }
  return [...carried.values()].slice(0, CARRIED_MINORS_MAX);
}

/** The open-pr/push act pre-checks (K6-6): the wiring and the collected head. */
function prPushPreCheck(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision | ReconcileDecision,
): AdvanceLaneRunResult | null {
  if (
    ctx.deps.conductorForgeGrant === undefined ||
    ctx.deps.executeForgeAction === undefined ||
    ctx.deps.acceptanceAssessment === undefined ||
    ctx.deps.workOrderRepo === undefined
  ) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  return null;
}

/** Append the keyed intent (mintedId null) then a refused result for a pre-execution refusal; nothing external is called. */
async function refuseKeyed(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  decision: ActDecision,
  reasonCode: Extract<LaneRunResultReasonCode, 'forge-refused' | 'grant-refused'>,
  detail: string | null = null,
): Promise<AdvanceLaneRunResult> {
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode };
}

/** The two conductor push grant kinds (K6-6): open a PR, or push to an existing one. */
type ForgePushKind = 'push-and-open-pr' | 'push-to-pr';

/**
 * The shared open-pr/push body (K6-6): the frozen D7 notes and `renderPrBody`
 * (open-pr only) before any intent, the acceptance receipt id read again at
 * the exact head, then the keyed intent minting the forge action id, the
 * conductor push grant, and the authorized forge action. A missing or invalid
 * note or a missing receipt refuses before the intent (no minted id, no forge
 * call); a refused or thrown grant refuses under the keyed intent's minted id
 * with no forge call; an ambiguous or thrown forge outcome leaves the intent
 * pending for the reconcile. Reason strings are never journalled.
 */
async function runPrPushBody(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
  kind: ForgePushKind,
): Promise<AdvanceLaneRunResult> {
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const conductorForgeGrant = ctx.deps.conductorForgeGrant;
  const executeForgeAction = ctx.deps.executeForgeAction;
  const acceptanceAssessment = ctx.deps.acceptanceAssessment;
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (
    conductorForgeGrant === undefined ||
    executeForgeAction === undefined ||
    acceptanceAssessment === undefined ||
    workOrderRepo === undefined
  ) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const headSha = latest.artifacts.headCommit;
  const beforeSuites = gathered.facts.acceptance === 'rejected' && gathered.facts.acceptanceRejection === 'ci-owed';
  const gate = beforeSuites ? 'fast-passed' : 'passed';

  // CB-D2 (CB2): open-pr opens against the run's recorded base branch; the
  // same string names the base on the result's detail. Push-to-pr keeps a null
  // detail; its forge request names the base the pull request must be on.
  const baseBranch = kind === 'push-and-open-pr' ? resolveLaneRunBaseBranch(record) : null;

  // The work order carries the project id; a null one is facts-inconsistent.
  let workOrder: WorkOrderRecord | null;
  try {
    workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
  } catch {
    workOrder = null;
  }
  if (workOrder === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }

  // PR bodies come from records only (§5): the frozen D7 notes and renderPrBody.
  // Only push-and-open-pr renders; a missing or invalid note (or an unrenderable
  // body) refuses before any intent, grant or forge call.
  let rendered: RenderPrBodyResult | null = null;
  if (kind === 'push-and-open-pr') {
    const manifest = await readVerifiedFrozenManifest(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
    const frozen = frozenPrNotesOf(manifest);
    // GB1: the minors-only brief-check override receipt's findings join the
    // Challenge section. Display only — an unavailable receipt contributes
    // no lines and never blocks the open-pr.
    const carriedMinors = await carriedMinorsOf(ctx, record, latest, headSha);
    const chosenTitle = conductedOpenPullRequestTitle(workOrder, record.workOrderId);
    if (!chosenTitle.ok) {
      return refuseKeyed(ctx, request, decision, 'forge-refused', baseBranch);
    }
    const followUps = await followUpCountOf(ctx, record, gathered);
    const input: Omit<RenderPrBodyInput, 'frozen'> = {
      workOrderId: record.workOrderId,
      title: chosenTitle.title,
      tier: record.tier,
      runId: record.runId,
      rounds: record.round,
      gate,
      reviews: [],
      ...(followUps === undefined ? {} : { followUps }),
    };
    rendered = frozen === null ? null : renderPrBody({
      ...input,
      frozen,
      ...(carriedMinors.length > 0 ? { carriedMinors } : {}),
    });
    // Carried minors are display only and must never block an open-pr:
    // when the render with carried minors is not ok, render again without
    // carriedMinors and refuse only if that second render also fails. The
    // follow-ups stay in both, so the text is never silent about them.
    if (frozen !== null && carriedMinors.length > 0 && (rendered === null || !rendered.ok)) {
      rendered = renderPrBody({ ...input, frozen });
    }
    if (rendered === null || !rendered.ok) {
      return refuseKeyed(ctx, request, decision, 'forge-refused', baseBranch);
    }
  }

  // Part of the title at creation, so the `opened` event already carries it; the body keeps the plain title.
  const trainCandidate = kind === 'push-and-open-pr' && (await mergeTrainPartnerInSight(ctx, record, workOrder.repository));

  // The grant's acceptance receipt id is the receipts-only pass read again at
  // the exact head (K6-5): never journalled, idempotent per head; anything
  // else refuses the grant.
  let receiptId: string | null = null;
  try {
    const owed = beforeSuites ? await checksOwedToCi(ctx, latest) : null;
    const assessment = await acceptanceAssessment.assessHeadReceipts({
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      candidateHeadSha: headSha,
      policyRevision: record.runPolicyRevision,
      ...(owed === null ? {} : { deferredChecks: owed }),
    });
    if (assessment.outcome === 'passed' && assessment.assessedHeadSha === headSha) {
      receiptId = assessment.receiptsId;
    }
  } catch {
    // fall through: no receipt.
  }
  if (receiptId === null) {
    return refuseKeyed(ctx, request, decision, 'grant-refused', baseBranch);
  }

  // Mint the forge action id under the keyed intent BEFORE any grant is issued:
  // a crash or a journal refusal between them must never leave an issued,
  // unconsumed conductor grant with no journal trace. A grant refusal or throw
  // then appends `refused` / `grant-refused` under the same key — one result,
  // no second intent.
  const actionId = 'forge-' + ctx.deps.newUlid();
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, actionId);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  const refuseGrant = async (): Promise<AdvanceLaneRunResult> => {
    const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', 'grant-refused', baseBranch);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode: 'grant-refused' };
  };

  // The conductor's own push grant under `policy:conductor@<revision>`; a
  // refusal or a throw refuses under the keyed intent before the forge call.
  let grant: ConductorForgeGrantResult;
  try {
    grant = await conductorForgeGrant.issueConductorForgeGrant({
      projectId: workOrder.projectId,
      workOrderId: record.workOrderId,
      attemptId: latest.id,
      forgeKind: kind,
      expectedHeadSha: headSha,
      policyRevision: record.runPolicyRevision,
      acceptanceReceiptId: receiptId,
    });
  } catch {
    return refuseGrant();
  }
  if (grant.outcome !== 'issued') {
    return refuseGrant();
  }
  let forgeRequest: ExecuteAuthorizedForgeActionRequest;
  const recordedBranch = record.branchName === undefined ? {} : { branchName: record.branchName };
  if (kind === 'push-and-open-pr' && rendered !== null) {
    const tierLabel = pullRequestTierLabel(record.tier);
    forgeRequest = {
      actionId,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      kind: 'push-and-open-pr',
      expectedHeadSha: headSha,
      authorizationGrantId: grant.grantId,
      authorizedBy: grant.decisionRevision,
      title: trainCandidate ? withMergeTrainCode(rendered.title) : rendered.title,
      body: rendered.body,
      ...recordedBranch,
      baseBranch: resolveLaneRunBaseBranch(record),
      ...(tierLabel.ok ? { tierLabel: tierLabel.label } : {}),
    };
  } else {
    forgeRequest = {
      actionId,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      kind: 'push-to-pr',
      expectedHeadSha: headSha,
      authorizationGrantId: grant.grantId,
      authorizedBy: grant.decisionRevision,
      ...recordedBranch,
      baseBranch: resolveLaneRunBaseBranch(record),
    };
  }
  let forged: ExecuteAuthorizedForgeActionResult;
  try {
    forged = await executeForgeAction.executeAuthorizedForgeAction(forgeRequest);
  } catch {
    // Ambiguous: the intent stays pending for the reconcile; nothing more is written.
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'ambiguous', reasonCode: 'forge-ambiguous' };
  }
  if (forged.outcome === 'executed') {
    if (kind === 'push-and-open-pr') {
      const saved = await saveOrRefuse(ctx,
        { ...record, prNumber: forged.pullRequestNumber ?? record.prNumber, revision: record.revision + 1 },
        request,
      );
      if (!saved.ok) {
        return { outcome: 'refused', reason: saved.reason };
      }
    }
    const reasonCode = kind === 'push-and-open-pr' ? 'pr-opened' : 'pushed';
    const resultRefusal = await appendRunResult(ctx, request, decision.key, 'completed', reasonCode, baseBranch);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'completed', reasonCode };
  }
  if (forged.forgeAmbiguous === true) {
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'ambiguous', reasonCode: 'forge-ambiguous' };
  }
  const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', 'forge-refused', baseBranch);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode: 'forge-refused' };
}

/**
 * The `act open-pr` step (K6-6): open the branch's PR through a conductor push
 * grant (`push-and-open-pr`) and the authorized forge action, with the PR
 * title and body rendered from records only. One-way: an intent that exists is
 * never re-sent; the reconcile decides from the forge.
 */
export async function performOpenPr(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const preCheck = prPushPreCheck(ctx, gathered, decision);
  if (preCheck !== null) {
    return preCheck;
  }
  const spent = await parkSpentOneWayKey(ctx, record, gathered, decision, request);
  if (spent !== null) {
    return spent;
  }
  return runPrPushBody(ctx, record, gathered, decision, request, 'push-and-open-pr');
}

/**
 * The `act push` step (K6-6): push the head to the branch's existing PR
 * through a conductor push grant (`push-to-pr`); no title, body or prNumber
 * write. One-way like open-pr.
 */
export async function performPush(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const preCheck = prPushPreCheck(ctx, gathered, decision);
  if (preCheck !== null) {
    return preCheck;
  }
  const spent = await parkSpentOneWayKey(ctx, record, gathered, decision, request);
  if (spent !== null) {
    return spent;
  }
  return runPrPushBody(ctx, record, gathered, decision, request, 'push-to-pr');
}

/** Append the reconcile result under the pending key and return the acted outcome. */
async function appendReconcileResult(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  decision: ReconcileDecision,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
): Promise<AdvanceLaneRunResult> {
  const resultRefusal = await appendRunResult(ctx, request, decision.key, outcome, reasonCode);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: outcome, reasonCode };
}

const HEX_40_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Whether a read pull request is from this repository and both its head and the
 * collected head are full commit SHAs. Without that the two cannot be compared.
 */
function headsAreComparable(
  snapshot: Extract<ReadPullRequestResult, { outcome: 'found' }>['pullRequest'],
  collectedHead: unknown,
): boolean {
  return (
    snapshot.isCrossRepository === false &&
    typeof collectedHead === 'string' &&
    HEX_40_PATTERN.test(collectedHead) &&
    typeof snapshot.headSha === 'string' &&
    HEX_40_PATTERN.test(snapshot.headSha)
  );
}

/**
 * Record the lane of a pull request that an `open-pr` reconcile found. The pull
 * request was read from the forge port's repository and the link is stored
 * under the work order's, so both must name the same one. The link is board
 * data: a failure here never changes the reconcile result.
 */
async function linkReconciledPullRequest(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  decision: ReconcileDecision,
  number: number,
  linkedAtIso: string,
): Promise<void> {
  const { lanePlanRepo, workOrderRepo, forgeRepository } = ctx.deps;
  if (decision.step !== 'open-pr' || lanePlanRepo === undefined || workOrderRepo === undefined || forgeRepository === undefined) {
    return;
  }
  try {
    const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
    const repository = normalizeWorkOrderRepository(workOrder?.repository);
    const readFrom = normalizeWorkOrderRepository(`${forgeRepository.owner}/${forgeRepository.repo}`);
    if (workOrder === null || repository === null || repository !== readFrom) {
      return;
    }
    await recordPullRequestLink(lanePlanRepo, workOrder, repository, number, linkedAtIso);
  } catch {
    // A missing link is only missing board data.
  }
}

/**
 * The open-pr/push reconcile (§3.5): both are one-way, so the reconcile only
 * reads the forge and records — never re-sends the action. The PR is read by
 * number when `record.prNumber` is set, else by the branch name (the last path
 * segment of the latest attempt's worktreePath). A found same-repository open
 * or merged PR at the full head SHA, on the run's resolved base branch,
 * reconciles and fills a missing `prNumber`; another head, another base,
 * another state or not-found is refused. An unreadable or cross-repository PR,
 * one that names no base, or a head that is not a full SHA on either side, is
 * ambiguous.
 */
export async function reconcilePrPush(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const forgeRead = ctx.deps.forgeRead;
  if (forgeRead === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  let read: ReadPullRequestResult;
  try {
    read = await forgeRead.readPullRequest({ ref: pullRequestRefOf(record, latest) });
  } catch {
    return appendReconcileResult(ctx, request, decision, 'ambiguous', 'forge-ambiguous');
  }
  if (read.outcome === 'found') {
    const snapshot = read.pullRequest;
    const base = matchLaneRunBaseBranch(record, snapshot.baseRef);
    if (!headsAreComparable(snapshot, gathered.facts.headSha) || base === 'unreadable') {
      return appendReconcileResult(ctx, request, decision, 'ambiguous', 'forge-ambiguous');
    }
    const adoptable =
      (snapshot.state === 'open' || snapshot.state === 'merged') &&
      snapshot.headSha === gathered.facts.headSha &&
      base === 'run-base';
    if (adoptable) {
      if (record.prNumber === null) {
        const saved = await saveOrRefuse(ctx,
          { ...record, prNumber: snapshot.number, revision: record.revision + 1 },
          request,
        );
        if (!saved.ok) {
          return { outcome: 'refused', reason: saved.reason };
        }
      }
      await linkReconciledPullRequest(ctx, record, decision, snapshot.number, request.nowIso);
      const reasonCode = decision.step === 'open-pr' ? 'pr-opened' : 'pushed';
      return appendReconcileResult(ctx, request, decision, 'reconciled', reasonCode);
    }
    return appendReconcileResult(ctx, request, decision, 'refused', 'forge-refused');
  }
  if (read.outcome === 'not-found') {
    return appendReconcileResult(ctx, request, decision, 'refused', 'forge-refused');
  }
  return appendReconcileResult(ctx, request, decision, 'ambiguous', 'forge-ambiguous');
}

/**
 * The reconcile of a pre-KS7b `merge` intent (K6-7): merge is one-way, so the reconcile only reads the
 * PR at the head through `forgeRead` and records — never a second
 * `autoMergeAttempt` under the key. A merged same-repository PR at the run's
 * full head SHA and on its base branch completes; an open one is refused (`merge-not-merged`, the
 * decider acts again); a cross-repository PR, a head that is not a full SHA, any
 * other head, base or state, `unavailable` or a throw is ambiguous.
 */
export async function reconcileMerge(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const forgeRead = ctx.deps.forgeRead;
  if (forgeRead === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  let read: ReadPullRequestResult;
  try {
    read = await forgeRead.readPullRequest({ ref: pullRequestRefOf(record, latest) });
  } catch {
    return appendReconcileResult(ctx, request, decision, 'ambiguous', 'forge-ambiguous');
  }
  if (
    read.outcome === 'found' &&
    headsAreComparable(read.pullRequest, gathered.facts.headSha) &&
    read.pullRequest.headSha === gathered.facts.headSha &&
    matchLaneRunBaseBranch(record, read.pullRequest.baseRef) === 'run-base'
  ) {
    const snapshot = read.pullRequest;
    if (snapshot.state === 'merged') {
      return appendReconcileResult(ctx, request, decision, 'completed', 'merged');
    }
    if (snapshot.state === 'open') {
      return appendReconcileResult(ctx, request, decision, 'refused', 'merge-not-merged');
    }
  }
  return appendReconcileResult(ctx, request, decision, 'ambiguous', 'forge-ambiguous');
}

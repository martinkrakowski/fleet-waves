/** The conductor's review and fix-round acts (K5). */

import { resolveShellTestRunner } from '../shell-test-runner-opt-in.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { PrepareFixAttemptRequest, PrepareFixAttemptResult } from '../../ports/in/PrepareFixAttemptPort.in-port.js';
import type { PrepareBriefPackageResult } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import type {
  FindLatestReceiptOfKindResult,
  FindReviewReceiptResult,
  ReReviewContext,
  ReReviewPriorFinding,
  ReviewRequest,
  ReviewRequestFinding,
  ReviewRequestKind,
  ReviewRequestResult,
  ReviewVerdict,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import { REVIEW_JOB_DEADLINE_MAX_SECONDS } from '../../ports/out/ReviewJobPort.out-port.js';
import type { ReviewJobExit, ReviewJobPort, ReviewJobStatusResult } from '../../ports/out/ReviewJobPort.out-port.js';
import type { AttemptRecord, AttemptRunnerRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { HandoverFinding, RenderHandoverBriefInput } from '../../../domain/lane-run-handover.js';
import { ciIssueFindingsOf, isRenderableHandoverPath, originalBriefOf, renderHandoverBrief } from '../../../domain/lane-run-handover.js';
import { diffCheckRefusalOf } from '../../../domain/lane-diff-check.js';
import { fixProofCommandsOf } from '../../../domain/fix-proof-commands.js';
import type { FixProofCommands } from '../../../domain/fix-proof-commands.js';
import { isOutsideMinorPreMergeFail } from '../../../domain/pre-merge-outcome.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunReviewKind } from '../../../domain/lane-run-review-facts.js';
import {
  isLaneRunReviewUnreachableDetail,
  LANE_RUN_STALE_BASE_MAX_ATTEMPTS,
  laneRunFreshReviewFact,
  laneRunReviewGenerationIntentCount,
  laneRunReviewKeyCitationRequested,
  laneRunReviewKeyFailed,
  laneRunReviewKeyFinalized,
  LANE_RUN_REVIEW_GENERATION_KEY_BUDGET,
  laneRunReviewFact,
  laneRunReviewIntentIgnored,
  laneRunReviewSeatAvailability,
  laneRunReviewSeatUsage,
} from '../../../domain/lane-run-review-facts.js';
import { buildLaneRunStepKey, head12Of, LANE_RUN_MAX_REVIEW_RETRY, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { ParsedLaneRunKey } from '../../../domain/lane-run-keys.js';
import {
  decideConductorReviewOutcome,
  REVIEW_SEAT_UNAVAILABLE_WINDOW_MINUTES_DEFAULT,
  reviewBusyWindowElapsed,
  reviewTransportBusyBackoffMs,
} from '../../../domain/lane-run-decider.js';
import type { LaneRunRecord, LaneRunReviewRetryStep } from '../../../domain/lane-run-records.js';
import type { LaneRunDecision, LaneRunFacts, LaneRunReviewFact, LaneRunSeatFact } from '../../../domain/lane-run-decider.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { AbortWorktreeRunResult, WorktreeRunState } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptResult } from '../../../application/ports/out/RunnerForAttemptPort.out-port.js';
import { partitionFindingsByScope } from '../../../domain/review-finding-scope.js';
import { partitionReReview, resolvedPriorIdsOf } from '../../../domain/re-review-scope.js';
import { reviewReservedScopeOf, type ReviewReservedScope } from '../../../domain/review-reserved-scope.js';
import { historyEntryOf, selectReviewSeat } from '../../../domain/seat-selection.js';
import {
  implementerModelsOfRecords,
  latestSeatPlanOf,
  laneReviewSeatOf,
  noOpFixSeatIndexesOf,
} from '../gather-seat-selection-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { AcceptanceSpec } from '../../../domain/value-objects/AcceptanceSpec.vo.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import { citationDecisionOf } from './review-citation.js';
import { REVIEW_CITATION_INVALID_DETAIL, REVIEW_CITATION_STANDS_DETAIL } from '../../../domain/review-citation.js';
import { readFrozenBriefVerified } from './frozen-manifest.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { AdvanceStepContext, AdvanceStepRefusal, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, intentMintedIdOf, performPark, refusedResult, saveOrRefuse } from './step-context.js';
import { lastDispatchLeftDirtyWorktree } from './dirty-handover.js';
import { nonPassingGatePredicatesOf } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { prepareBriefRejectionDetail, simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

type ReviewKind = 'brief-check' | 'code-review' | 'pre-merge';
type ActDecision = Extract<LaneRunDecision, { kind: 'act' }>;

export interface ReviewFacts {
  readonly reviewSeat: LaneRunSeatFact;
  /** CB21: in `accepting`, the next eligible seat for a second code review; `{ ok: false }` elsewhere. */
  readonly secondReviewSeat: LaneRunSeatFact;
  readonly briefCheck: LaneRunReviewFact;
  readonly codeReview: LaneRunReviewFact;
  readonly preMergeReview: LaneRunReviewFact;
  /** CB30: in `collecting` only, the fresh-review fact of the head; absent elsewhere. */
  readonly freshReview?: LaneRunFacts['freshReview'];
}

/**
 * The review seat for `kind` (plan §3.4): D10 first, RM2 skipping, PMR1
 * pre-merge re-checks. The derivations are the shared gathering's (SR4a2),
 * so the preview answers the same seat from the same records.
 */
function reviewSeatOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  kind: ReviewKind,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
  head12: string | null = null,
  turnedOffSeatIds: readonly string[] = [],
): LaneRunSeatFact {
  const plan = latestSeatPlanOf(attemptRecords);
  if (plan === null) {
    return { ok: false };
  }
  return laneReviewSeatOf({
    plan,
    kind,
    entries,
    runId: record.runId,
    round: record.round,
    attemptRecords,
    head12,
    sameFamily: ctx.deps.sameModelFamily,
    turnedOffSeatIds,
  });
}

/**
 * RM2: the fact with the seat-usage fields added, only when some seat is
 * exhausted at this head; every other fact is returned as read, so the journal
 * fact's shape is untouched when no seat has given two unparseable verdicts.
 */
function withSeatUsage(
  fact: LaneRunReviewFact,
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: 'brief-check' | 'code-review',
  head12: string | null,
): LaneRunReviewFact {
  const usage = laneRunReviewSeatUsage(entries, runId, kind, head12);
  if (usage.exhaustedSeatIndexes.length === 0) {
    return fact;
  }
  return { ...fact, latestSeatIntents: usage.latestSeatIntents, exhaustedSeatIndexes: usage.exhaustedSeatIndexes };
}

/**
 * The review facts of one advance (K5, plan §3.4): the per-kind journal facts
 * (`briefCheck`, `codeReview`) plus the review seat for the kind due. Pure
 * except `ctx.deps.sameModelFamily`; nothing throws.
 */
export function reviewFactsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  head12: string | null,
  attemptRecords: readonly (AttemptRecord | null)[],
  turnedOffSeatIds: readonly string[] = [],
): ReviewFacts {
  const briefCheck = withSeatUsage(laneRunReviewFact(entries, record.runId, 'brief-check', head12), entries, record.runId, 'brief-check', head12);
  const codeReview = withSeatUsage(laneRunReviewFact(entries, record.runId, 'code-review', head12), entries, record.runId, 'code-review', head12);
  const preMergeReview = laneRunReviewFact(entries, record.runId, 'pre-merge', head12);
  const freshReview = state === 'collecting' ? laneRunFreshReviewFact(entries, record.runId, head12) : null;
  const reviewSeat: LaneRunSeatFact =
    state === 'brief-check' || state === 'code-review'
      ? reviewSeatOf(ctx, record, state, entries, attemptRecords, head12, turnedOffSeatIds)
      : freshReview !== null
        ? reviewSeatOf(ctx, record, freshReview.kind, entries, attemptRecords, head12, turnedOffSeatIds)
      : state === 'awaiting-premerge' || state === 'merging'
        ? reviewSeatOf(ctx, record, 'pre-merge', entries, attemptRecords, head12, turnedOffSeatIds)
        : { ok: false };
  const secondReviewSeat: LaneRunSeatFact =
    state === 'accepting'
      ? secondReviewSeatOf(ctx, record, entries, attemptRecords, head12, turnedOffSeatIds)
      : { ok: false };
  return {
    reviewSeat, secondReviewSeat, briefCheck, codeReview, preMergeReview,
    ...(freshReview === null ? {} : { freshReview }),
  };
}

/** Re-requests one seat may take at a head after a busy or unparseable result (keys `/retry1`..); past it the seat is spent. */
export const SECOND_REVIEW_SEAT_RETRY_LIMIT = 3;

/** Final results that leave a review seat without a verdict: the seat may be asked again under the next key. */
const SECOND_REVIEW_INCONCLUSIVE_FINALS: ReadonlySet<string> = new Set([
  'seat-busy', 'review-unknown', 'review-no-receipt', 'review-superseded',
]);

/**
 * CB21: the seat for the second code review of a head whose acceptance needs
 * one. Only a seat that returned a verdict (or whose review is still in
 * flight or was refused), or whose seat no longer exists, is used up at this
 * head. A seat whose reviews were busy, unparseable or without a receipt may
 * be asked again under the next free retry key, up to
 * `SECOND_REVIEW_SEAT_RETRY_LIMIT` re-requests; past it the seat is spent.
 * The seat passes the plan's independence rule against the lane's
 * implementer models, and its model is of a different family than every
 * reviewer that gave a verdict at the head. No plan, no family comparison or
 * no such seat reads `{ ok: false }`.
 */
function secondReviewSeatOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  attemptRecords: readonly (AttemptRecord | null)[],
  head12: string | null,
  turnedOffSeatIds: readonly string[] = [],
): LaneRunSeatFact {
  const plan = latestSeatPlanOf(attemptRecords);
  const sameFamily = ctx.deps.sameModelFamily;
  if (plan === null || sameFamily === undefined || head12 === null) {
    return { ok: false };
  }
  const seats = plan.getSeats('review');
  const excluded = new Set<number>(
    laneRunReviewSeatAvailability(entries, record.runId, 'code-review', head12).seatNoneSeatIndexes,
  );
  const finalReasonByKey = new Map<string, string | null>();
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key !== null && entry.outcome !== 'ambiguous') {
      finalReasonByKey.set(entry.key, entry.reasonCode);
    }
  }
  const usedModels: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== record.runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'code-review' || parsed.head12 !== head12) {
      continue;
    }
    const final = finalReasonByKey.get(entry.key);
    if (final !== undefined && final !== null && SECOND_REVIEW_INCONCLUSIVE_FINALS.has(final)) {
      continue;
    }
    excluded.add(parsed.seatIndex);
    const used = seats[parsed.seatIndex];
    if (used !== undefined) {
      usedModels.push(used.model);
    }
  }
  for (const [index, seat] of seats.entries()) {
    if (turnedOffSeatIds.includes(seat.id)) {
      excluded.add(index);
    }
  }
  const implementerModels = implementerModelsOfRecords(attemptRecords);
  for (let attemptNo = 0; attemptNo <= seats.length; attemptNo += 1) {
    const selected = selectReviewSeat({
      plan,
      round: record.round,
      implementerModels,
      sameFamily,
      excludedSeatIndexes: excluded,
    });
    if (!selected.ok) {
      return { ok: false };
    }
    const model = seats[selected.seatIndex]?.model;
    if (model !== undefined && !usedModels.some((used) => sameFamily(model, used))) {
      const retry = nextSecondReviewRetryOf(entries, record, selected.seatIndex, head12);
      if (retry !== undefined) {
        return retry === null ? { ok: true, seatIndex: selected.seatIndex } : { ok: true, seatIndex: selected.seatIndex, retry };
      }
    }
    excluded.add(selected.seatIndex);
  }
  return { ok: false };
}

/**
 * The lowest free code-review key of `seatIndex` at `head12` for a second review: `null` (no
 * `/retry` segment) when the base key has no intent, else `1..SECOND_REVIEW_SEAT_RETRY_LIMIT`;
 * `undefined` when every key up to the limit is taken (the seat is spent).
 */
function nextSecondReviewRetryOf(
  entries: readonly LaneRunJournalEntryRecord[],
  record: LaneRunRecord,
  seatIndex: number,
  head12: string,
): number | null | undefined {
  for (let retry: number | null = null; retry === null || retry <= SECOND_REVIEW_SEAT_RETRY_LIMIT; retry = (retry ?? 0) + 1) {
    const built = buildLaneRunStepKey({
      runId: record.runId, round: record.round, step: 'code-review', seatIndex, attemptOrdinal: null, head12, retry,
    });
    if (!built.ok) {
      return undefined;
    }
    if (!entries.some((entry) => entry.kind === 'intent' && entry.key === built.key)) {
      return retry;
    }
  }
  return undefined;
}

/** `acceptanceChecks` of a frozen manifest: a non-empty array of non-empty strings, else null. */
function manifestAcceptanceChecks(manifest: Record<string, unknown> | null): readonly string[] | null {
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

/** Append the step's result under its key and report the act; a journal refusal is the advance's refusal. */
async function finishReview(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  decision: ActDecision,
  result: 'completed' | 'refused',
  reasonCode: LaneRunResultReasonCode,
  detail: string | null = null,
): Promise<AdvanceLaneRunResult> {
  const resultRefusal = await appendRunResult(ctx, request, decision.key, result, reasonCode, detail);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  // KF-33b2: the acted result carries a non-null journalled detail so the
  // conductor pass can report an `out-of-scope-findings` attention item.
  return {
    outcome: 'acted',
    step: decision.step,
    key: decision.key,
    result,
    reasonCode,
    ...(detail !== null ? { detail } : {}),
  };
}

/** Nothing is established: the intent stays pending for the review reconcile (K5-4b); no result entry. */
function pendingReview(decision: ActDecision): AdvanceLaneRunResult {
  return { outcome: 'acted', step: decision.step, key: decision.key, result: 'ambiguous', reasonCode: 'review-unknown' };
}

/**
 * RV3: the journal result of one receipt, derived from its severity outcome
 * (`decideConductorReviewOutcome`) instead of the raw verdict word:
 *
 * - `passed` (a `pass` receipt, or a `fail` receipt whose remaining in-scope
 *   findings are only `minor`/`nit`) journals `review-passed` with the
 *   decision's detail (`minor-only-findings` when findings are carried).
 * - `unknown` (a `verdict: 'unknown'` receipt, or a `failed` receipt with zero
 *   findings — the RV2 `no-findings-on-fail` shape) journals `review-unknown`
 *   with the sanitized reason code, so the decider retries once and parks
 *   `ambiguous` — never `fixing`, never `passed`.
 * - `failed` (an unresolved `blocker`/`major` finding, whatever the verdict
 *   word) journals `review-failed` (the scope disposition may still convert
 *   it in `performReview`).
 */
function reviewResultOfReceiptDecision(receipt: {
  readonly verdict: ReviewVerdict;
  readonly unknownReason?: string | null;
  readonly findings: readonly ReviewRequestFinding[];
}): { readonly result: 'completed'; readonly reasonCode: LaneRunResultReasonCode; readonly detail: string | null } {
  const decision = decideConductorReviewOutcome(receipt);
  if (decision.outcome === 'passed') {
    return { result: 'completed', reasonCode: 'review-passed', detail: decision.detail };
  }
  if (decision.outcome === 'unknown') {
    return { result: 'completed', reasonCode: 'review-unknown', detail: decision.detail };
  }
  return { result: 'completed', reasonCode: 'review-failed', detail: null };
}

/**
 * KF-33a: the lane's changed-path set between the run's original base (the
 * FIRST non-null attempt record's baseCommit; a fix attempt's own base is not
 * the lane base) and `prior`'s collected head, read through the prior's
 * recorded host. One helper shared by the review step and the fix prepare;
 * they never duplicate the read. An absent method, a null host, a throw or a
 * null answer fail closed: the set is null (unknown), which keeps every
 * finding in scope, exactly as before the rule existed.
 */
async function changedPathsOf(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  prior: AttemptRecord,
  headCommit: string,
): Promise<readonly string[] | null> {
  const laneBase = gathered.attemptRecords.find((entry) => entry !== null)?.baseCommit ?? null;
  const priorHost = conductedRunnerOf(prior);
  if (laneBase === null || priorHost === null) {
    return null;
  }
  try {
    return (
      (await ctx.deps.artifactPort.readChangedPaths?.(prior.worktreePath, laneBase, headCommit, priorHost)) ?? null
    );
  } catch {
    return null;
  }
}

/** One out-of-scope recording through the port; false on any refusal or throw. */
async function recordOutOfScopeFindings(
  ctx: AdvanceStepContext,
  attemptId: string,
  candidateHeadSha: string,
  findingIds: readonly string[],
): Promise<boolean> {
  const port = ctx.deps.reviewRequest;
  if (port?.recordOutOfScope === undefined) {
    return false;
  }
  try {
    return (await port.recordOutOfScope({ attemptId, candidateHeadSha, findingIds })).outcome === 'recorded';
  } catch {
    return false;
  }
}

/**
 * KF-33b2 (RV3): a severity-`failed` receipt is checked against the lane's
 * changed set before it fails the run — over its BLOCKING (`blocker`/`major`)
 * findings only; the receipt's `minor`/`nit` findings never block and are
 * never dispositioned. An unknown changed set or no out-of-scope blocking
 * finding leaves the `review-failed` mapping unchanged. When every blocking
 * finding is out of scope and the dispositions are recorded through the port,
 * the receipt journals `review-passed` with the fixed detail
 * `minor-only-findings` when in-scope minors remain on the receipt, else
 * `out-of-scope-findings` — a `refused` recording keeps `review-failed` (fail
 * closed). The detail is a fixed token; reviewer text is never copied into the
 * journal. A minor-only receipt never reaches this helper at all: it is
 * already `review-passed` and `recordOutOfScope` is never called for it.
 */
async function reviewScopeDispositionOf(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  head: string,
  receipt: { readonly findings: readonly ReviewRequestFinding[] },
  mapped: { readonly result: 'completed' | 'refused'; readonly reasonCode: LaneRunResultReasonCode; readonly detail: string | null },
): Promise<typeof mapped> {
  const blocking = receipt.findings.filter(
    (finding) => finding.severity === 'blocker' || finding.severity === 'major',
  );
  const changed = await changedPathsOf(ctx, gathered, latest, head);
  const partition = partitionFindingsByScope(
    blocking.map((finding) => ({ findingId: finding.findingId, filePath: finding.filePath })),
    changed,
    latest.worktreePath,
    await trackedPathsOf(ctx, latest, head),
  );
  if (changed === null || partition.outOfScope.length === 0) {
    return mapped;
  }
  const recorded = await recordOutOfScopeFindings(
    ctx,
    latest.id,
    head,
    partition.outOfScope.map((finding) => finding.findingId),
  );
  if (partition.outOfScope.length < blocking.length) {
    return mapped;
  }
  if (!recorded) {
    return mapped;
  }
  const remainingMinors = receipt.findings.filter(
    (finding) => finding.severity === 'minor' || finding.severity === 'nit',
  ).length;
  return {
    result: 'completed',
    reasonCode: 'review-passed',
    detail: remainingMinors > 0 ? 'minor-only-findings' : 'out-of-scope-findings',
  };
}

/**
 * Owner decision 2026-12-15: a code-review at round >= 1 after a failed
 * code-review is a re-review. It checks only the previous round's blocking
 * findings and the regressions of the fix diff (the previously reviewed head
 * to this head); any other defect it finds is a follow-up, never a failure,
 * unless it is a blocker (a security or data-loss defect included).
 *
 * This is the re-review context of the request: the nearest earlier attempt
 * with a different collected head is the previously reviewed head, and the
 * latest `code-review` receipt there must be a failed one, whose in-scope
 * blocking findings are the previous round's findings. Anything else — no
 * earlier head, no failed code-review receipt, an unreadable lookup — is
 * `undefined`: the review is then unscoped, exactly as at round 0 (fail
 * closed). Never throws.
 */
/** The re-review context sent to the reviewer plus the fix-diff files the conductor read from git. */
interface ReReviewScope {
  readonly kind: 'scoped';
  readonly context: ReReviewContext;
  readonly fixFiles: readonly string[];
}

/**
 * The closed answer of the re-review scope decision. `none`: round 0, or a
 * first review with no failed code-review before it (the pre-existing path,
 * out-of-path disposition included). `scoped`: the re-review. `strict`: any
 * error, unknown or unreadable fact; the receipt's own verdict stands and no
 * disposition runs. The reason is a fixed kebab token, journalled as the detail.
 */
type ReReviewDecision =
  | { readonly kind: 'none' }
  | ReReviewScope
  | { readonly kind: 'strict'; readonly reason: 'prior-findings-over-cap' | 'fix-files-unreadable' | 'prior-receipt-unreadable' | 're-review-context-error' };

const STRICT = (reason: Extract<ReReviewDecision, { kind: 'strict' }>['reason']): ReReviewDecision => ({ kind: 'strict', reason });

/** At most this many prior findings are scoped; more means the strict verdict. */
const MAX_RE_REVIEW_PRIOR_FINDINGS = 50;

type EarlierReceipt = {
  readonly receiptId: string;
  readonly verdict: string;
  readonly findings: readonly ReviewRequestFinding[];
};
type EarlierReceiptAt = { readonly segment: AttemptRecord; readonly receipt: EarlierReceipt };

/** Every earlier head of this run, newest first: the newest attempt of each distinct head. Null on a missing record. */
function earlierHeadSegmentsOf(
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  head: string,
): AttemptRecord[] | null {
  const latestIndex = gathered.attemptRecords.findIndex((entry) => entry !== null && entry.id === latest.id);
  const segments: AttemptRecord[] = [];
  const seenHeads = new Set<string>();
  for (let index = latestIndex - 1; index >= 0; index -= 1) {
    const earlier = gathered.attemptRecords[index];
    if (earlier === null || earlier === undefined) {
      return null;
    }
    if (earlier.artifacts !== null && earlier.artifacts.headCommit !== head && !seenHeads.has(earlier.artifacts.headCommit)) {
      seenHeads.add(earlier.artifacts.headCommit);
      segments.push(earlier);
    }
  }
  return segments;
}

/** The code-review receipts of one earlier head: journalled requests first, then the head's latest. Null when unreadable. */
async function receiptsAtHeadOf(
  ctx: AdvanceStepContext,
  entries: readonly LaneRunJournalEntryRecord[],
  gathered: GatheredLaneRunFacts,
  segment: AttemptRecord,
  seenMinted: Set<string>,
): Promise<EarlierReceipt[] | null> {
  const reviewRequest = ctx.deps.reviewRequest!;
  if (segment.artifacts === null) {
    return [];
  }
  const segmentHead = segment.artifacts.headCommit;
  const segmentHead12 = head12Of(segmentHead);
  const owners = sameHeadAttemptsOf(segment, gathered.attemptRecords);
  const atHead: EarlierReceipt[] = [];
  const seenReceipts = new Set<string>();
  const add = (receipt: EarlierReceipt): void => {
    if (!seenReceipts.has(receipt.receiptId)) {
      seenReceipts.add(receipt.receiptId);
      atHead.push(receipt);
    }
  };
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.key === null || entry.mintedId === null || seenMinted.has(entry.mintedId)) {
      continue;
    }
    const parsedKey = parseLaneRunKey(entry.key);
    if (parsedKey === null || parsedKey.kind !== 'step' || parsedKey.step !== 'code-review' || parsedKey.head12 !== segmentHead12) {
      continue;
    }
    seenMinted.add(entry.mintedId);
    for (const owner of owners) {
      const found = await reviewRequest.findReviewReceipt({
        attemptId: owner.id,
        requestId: entry.mintedId,
        candidateHeadSha: segmentHead,
      });
      if (found.outcome === 'found') {
        add(found.receipt);
        break;
      }
      if (found.outcome !== 'not-found') {
        return null;
      }
    }
  }
  for (const owner of owners) {
    const found = await reviewRequest.findLatestReceiptOfKind({
      attemptId: owner.id,
      candidateHeadSha: segmentHead,
      kind: 'code-review',
    });
    if (found.outcome === 'found') {
      add(found.receipt);
      break;
    }
    if (found.outcome !== 'not-found') {
      return null;
    }
  }
  return atHead;
}

/** The cumulative open findings, in receipt order: resolved ids leave, a failed receipt's in-scope blocking findings enter. */
async function openFindingsOf(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  receipts: readonly EarlierReceiptAt[],
): Promise<ReReviewPriorFinding[]> {
  const open = new Map<string, ReReviewPriorFinding>();
  for (const entry of receipts) {
    for (const id of resolvedPriorIdsOf(entry.receipt.findings, [...open.values()], entry.segment.worktreePath)) {
      open.delete(id);
    }
    if (entry.receipt.verdict !== 'failed' || entry.segment.artifacts === null) {
      continue;
    }
    const segmentHead = entry.segment.artifacts.headCommit;
    const blocking = entry.receipt.findings.filter(
      (finding) => finding.severity === 'blocker' || finding.severity === 'major',
    );
    const changed = await changedPathsOf(ctx, gathered, entry.segment, segmentHead);
    for (const finding of await inScopeFindingsOf(ctx, entry.segment, segmentHead, blocking, changed)) {
      if ((finding.severity === 'blocker' || finding.severity === 'major') && !open.has(finding.findingId)) {
        open.set(finding.findingId, {
          findingId: finding.findingId,
          severity: finding.severity,
          filePath: finding.filePath,
          line: finding.line,
          summary: finding.summary,
        });
      }
    }
  }
  return [...open.values()];
}

async function reReviewContextOf(
  ctx: AdvanceStepContext,
  runId: string,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  head: string,
  round: number,
): Promise<ReReviewDecision> {
  if (round < 1) {
    return { kind: 'none' };
  }
  if (ctx.deps.reviewRequest === undefined) {
    return STRICT('re-review-context-error');
  }
  try {
    const segments = earlierHeadSegmentsOf(gathered, latest, head);
    if (segments === null) {
      return STRICT('re-review-context-error');
    }
    // EVERY code-review receipt of the run at an earlier head, in journal order; heads oldest first.
    const entries = await ctx.deps.runJournal.listForRun(runId);
    const receipts: EarlierReceiptAt[] = [];
    const seenMinted = new Set<string>();
    for (const segment of [...segments].reverse()) {
      const atHead = await receiptsAtHeadOf(ctx, entries, gathered, segment, seenMinted);
      if (atHead === null) {
        return STRICT('prior-receipt-unreadable');
      }
      for (const receipt of atHead) {
        receipts.push({ segment, receipt });
      }
    }
    if (!receipts.some((entry) => entry.receipt.verdict === 'failed')) {
      return { kind: 'none' };
    }
    const priorFindings = await openFindingsOf(ctx, gathered, receipts);
    // Never truncate: more open findings than the cap means no scoping at all.
    if (priorFindings.length > MAX_RE_REVIEW_PRIOR_FINDINGS) {
      return STRICT('prior-findings-over-cap');
    }
    // The fix-diff base is the most recent head that had a code-review receipt (the head whose
    // findings are re-checked), so every intermediate fix, gate-failed heads included, is in the diff.
    const baseHead = receipts[receipts.length - 1]!.segment.artifacts?.headCommit;
    if (baseHead === undefined) {
      return STRICT('re-review-context-error');
    }
    // The fix-diff files come from git through the artifact port, never from
    // the reviewer. An unreadable set leaves the review unscoped (fail closed).
    const host = conductedRunnerOf(latest);
    const fixFiles =
      host === null
        ? null
        : ((await ctx.deps.artifactPort.readChangedPaths?.(latest.worktreePath, baseHead, head, host)) ?? null);
    if (fixFiles === null) {
      return STRICT('fix-files-unreadable');
    }
    return { kind: 'scoped', context: { fixBaseSha: baseHead, priorFindings }, fixFiles };
  } catch {
    return STRICT('re-review-context-error');
  }
}

/** One follow-up recording through the port; false on any refusal or throw. */
async function recordFollowUpFindings(
  ctx: AdvanceStepContext,
  attemptId: string,
  candidateHeadSha: string,
  findingIds: readonly string[],
): Promise<boolean> {
  const port = ctx.deps.reviewRequest;
  if (port?.recordOutOfScope === undefined) {
    return false;
  }
  try {
    return (
      (await port.recordOutOfScope({ attemptId, candidateHeadSha, findingIds, basis: 'follow-up' })).outcome === 'recorded'
    );
  } catch {
    return false;
  }
}

/**
 * The journal result of a re-review receipt (owner decision 2026-12-15).
 * Deterministic: a prior finding id without an explicit resolved verdict is
 * unresolved; a blocker, a finding without a file, and a finding in a prior
 * finding's file or in a fix-diff file stay blocking; only a major outside
 * all of those is a follow-up (severity kept, recorded as a disposition,
 * detail `follow-up-findings`). Unresolved ids with nothing to fix journal
 * `review-unknown` (the reviewer gave no verdict) so the decider retries and
 * then parks; with blocking findings the receipt fails as usual. A refused
 * recording keeps the unscoped mapping (fail closed).
 *
 * Follow-up dispositions are recorded before the receipt is downgraded to
 * `review-unknown` / `prior-verdict-missing`: an unrecorded follow-up stays
 * open in the assessment, so the head is blocked by a finding the reviewer
 * already answered. A refused or failed recording fails closed to
 * `review-failed` rather than downgrading the receipt.
 */
async function reReviewDispositionOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  head: string,
  receipt: { readonly findings: readonly ReviewRequestFinding[] },
  mapped: { readonly result: 'completed' | 'refused'; readonly reasonCode: LaneRunResultReasonCode; readonly detail: string | null },
  scope: ReReviewScope,
): Promise<typeof mapped> {
  const partition = partitionReReview({
    findings: receipt.findings,
    prior: scope.context.priorFindings,
    fixFiles: scope.fixFiles,
    worktreePath: latest.worktreePath,
    trackedPaths: await trackedPathsOf(ctx, latest, head),
  });
  const failed = { result: 'completed' as const, reasonCode: 'review-failed' as LaneRunResultReasonCode, detail: null };
  if (partition.unresolvedPriorIds.length > 0) {
    if (partition.blocking.length > 0) {
      return failed;
    }
    // Record the follow-ups of a receipt that leaves a prior finding
    // unresolved before downgrading it: an unrecorded follow-up stays open in
    // the assessment and blocks the head indefinitely. A refused or failed
    // recording fails closed to `review-failed`.
    if (partition.followUps.length > 0) {
      const recorded = await recordFollowUpFindings(
        ctx,
        latest.id,
        head,
        partition.followUps.map((finding) => finding.findingId),
      );
      if (!recorded) {
        return failed;
      }
    }
    return { result: 'completed', reasonCode: 'review-unknown', detail: 'prior-verdict-missing' };
  }
  // A scoped re-review's verdict comes solely from the deterministic partition:
  // the out-of-path disposition (`reviewScopeDispositionOf`) never runs here.
  if (partition.followUps.length === 0) {
    return mapped;
  }
  const followUpIds = partition.followUps.map((finding) => finding.findingId);
  if (partition.blocking.length === 0) {
    const recorded = await recordFollowUpFindings(ctx, latest.id, head, followUpIds);
    return recorded ? { result: 'completed', reasonCode: 'review-passed', detail: 'follow-up-findings' } : failed;
  }
  return failed;
}

interface ReviewInputs {
  readonly latest: AttemptRecord;
  readonly head: string;
  readonly workOrder: WorkOrderRecord;
  readonly reviewerSeatId: string;
  readonly reviewerModel: string;
  readonly implementerModel: string;
}

type ReviewInputsRead =
  | { readonly ok: true; readonly inputs: ReviewInputs }
  | { readonly ok: false; readonly result: AdvanceLaneRunResult }
  | { readonly ok: false; readonly refuse: LaneRunResultReasonCode };

/** The act's inputs before any write: wiring, the collected head, the work order, the two models. */
async function reviewInputsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
): Promise<ReviewInputsRead> {
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (ctx.deps.reviewRequest === undefined || ctx.deps.reviewAssessment === undefined || workOrderRepo === undefined) {
    return { ok: false, result: { outcome: 'not-wired', step: decision.step } };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { ok: false, result: { outcome: 'waiting', reason: 'facts-inconsistent' } };
  }
  const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
  if (workOrder === null) {
    return { ok: false, result: { outcome: 'waiting', reason: 'facts-inconsistent' } };
  }
  const planResult = SeatPlan.create(latest.seatPlan);
  const reviewerSeat = planResult.value?.getSeats('review')[decision.seatIndex];
  if (reviewerSeat === undefined) {
    return { ok: false, refuse: 'review-seat-unavailable' };
  }
  const implementerModel = historyEntryOf(latest).model;
  if (implementerModel === null) {
    return { ok: false, refuse: 'review-refused' };
  }
  return {
    ok: true,
    inputs: {
      latest,
      head: latest.artifacts.headCommit,
      workOrder,
      reviewerSeatId: reviewerSeat.id,
      reviewerModel: reviewerSeat.model,
      implementerModel,
    },
  };
}

/**
 * RV4: the lowest free review retry key for a parsed review step — `null`
 * (no `/retry` segment) first, then `/retry1`..`/retry99` — that has no
 * intent in `entries`. `null` when every key is taken (the caller parks, never waits). Pure; never throws.
 */
function nextFreeReviewRetryKey(
  entries: readonly LaneRunJournalEntryRecord[],
  parsed: Extract<ParsedLaneRunKey, { readonly kind: 'step' }>,
): string | null {
  const retries: Array<number | null> = [null, ...Array.from({ length: LANE_RUN_MAX_REVIEW_RETRY }, (_, index) => index + 1)];
  for (const retry of retries) {
    const built = buildLaneRunStepKey({
      runId: parsed.runId,
      round: parsed.round,
      step: parsed.step,
      seatIndex: parsed.seatIndex,
      attemptOrdinal: parsed.attemptOrdinal,
      head12: parsed.head12,
      retry,
    });
    if (!built.ok) {
      continue;
    }
    const taken = entries.some((entry) => entry.kind === 'intent' && entry.key === built.key);
    if (!taken) {
      return built.key;
    }
  }
  return null;
}

/**
 * The `act brief-check` and `act code-review` steps (K5, plan §3.3, §3.4):
 * one review through `ReviewRequestPort` under a journalled request id, after
 * opening the evidence assessment through `ReviewAssessmentPort` with the
 * frozen brief's required checks. Order: the intent (minted id = the request
 * id) before any port call, then the assessment, then the request, then one
 * result entry. Only reason codes are journalled, never reply text or
 * findings; an `unknown` outcome or a throw leaves the intent pending
 * (`ambiguous`), which K5-4b reconciles by request id.
 */
export async function performReview(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
  inFlight = false,
): Promise<AdvanceLaneRunResult> {
  // AB-TP4B: a final (non-busy) review result ends any outstanding
  // review-transport retry before its journal result is appended — a pass, a
  // fail, a non-busy no-receipt or a refusal all clear the retry state (an
  // in-flight start never writes the record at all).
  const finishReviewCleared = async (
    act: ActDecision,
    result: 'completed' | 'refused',
    reasonCode: LaneRunResultReasonCode,
    detail: string | null = null,
  ): Promise<AdvanceLaneRunResult> => {
    if (!inFlight && record.reviewTransportRetry !== undefined && record.reviewTransportRetry !== null) {
      const saved = await saveOrRefuse(ctx,
        { ...record, reviewTransportRetry: null, revision: record.revision + 1 },
        request,
      );
      if (!saved.ok) {
        return { outcome: 'refused', reason: saved.reason };
      }
    }
    return finishReview(ctx, request, act, result, reasonCode, detail);
  };
  const read = await reviewInputsOf(ctx, record, gathered, decision);
  if (!read.ok) {
    if ('result' in read) {
      return read.result;
    }
    const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
    return intentRefusal === null ? finishReviewCleared(decision, 'refused', read.refuse) : refusedResult(intentRefusal);
  }
  const { latest, head, workOrder, reviewerSeatId, reviewerModel, implementerModel } = read.inputs;
  const reviewJobs = detachedReviewJobsOf(ctx);
  // The wait sits before the one-way intent, so a crash during the wait spends no key. A detached review asks
  // after its reservation, so one that waits for a slot takes no start from another session.
  const staggered = (): boolean =>
    request.startGate !== undefined && !request.startGate.tryStart(request.runId, request.nowIso).ok;
  if (reviewJobs === null && staggered()) {
    return { outcome: 'waiting', reason: 'session-stagger' };
  }

  // RV4: pick the review key before any write. A journal read throw is
  // facts-inconsistent and writes nothing. If the decider's base key already
  // has an intent this generation must skip (a seat-busy or superseded review,
  // or one predating the latest review-retry resume), open the lowest free
  // retry key; when every key is taken, park `review-seat-unavailable` (CB43;
  // a wait with no timer would never end).
  let key = decision.key;
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    // CB43: one generation (since the latest review-retry resume) spends at most a fixed key
    // budget across every seat and key, checked before any dispatch (a seat moved by the
    // fall-through gets no fresh budget), so a resume always starts with keys left.
    if (
      !inFlight &&
      laneRunReviewGenerationIntentCount(entries, record.runId, decision.step as LaneRunReviewKind, head12Of(head)) >=
        LANE_RUN_REVIEW_GENERATION_KEY_BUDGET
    ) {
      return performPark(ctx, record, 'review-seat-unavailable', null, gathered.facts.state, request);
    }
    const existingIntent = entries.find(
      (entry) => entry.kind === 'intent' && entry.key === decision.key,
    );
    // CB30: a key whose review already ended `review-failed` is spent (the escalation round repeats
    // the failed review's round), so a fresh review opens the next free retry key. So is any key with a
    // final result: the decider may name a used `/retry<n>` again, and a duplicate refusal would repeat for ever.
    if (
      existingIntent !== undefined &&
      (laneRunReviewKeyFinalized(entries, decision.key) ||
        laneRunReviewKeyFailed(entries, decision.key) ||
        laneRunReviewKeyCitationRequested(entries, decision.key) ||
        laneRunReviewIntentIgnored(entries, record.runId, decision.key, existingIntent.recordedAtIso))
    ) {
      const parsed = parseLaneRunKey(decision.key);
      if (parsed === null || parsed.kind !== 'step') {
        return { outcome: 'waiting', reason: 'facts-inconsistent' };
      }
      const next = nextFreeReviewRetryKey(entries, parsed);
      if (next === null) {
        // CB43: every review key of this step and head is spent. Waiting would never end, so the
        // run parks with the reviewer-unavailable reason; a resume then has a plain, visible cause.
        // An in-flight start (beside the gate) never parks: it waits and the state's own pass decides.
        if (inFlight) {
          return { outcome: 'waiting', reason: 'review-pending' };
        }
        return performPark(ctx, record, 'review-seat-unavailable', null, gathered.facts.state, request);
      }
      key = next;
    }
  } catch {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }

  // RV4: resolve the recorded runner and inspect the worktree before the
  // intent. A missing runnerForAttempt or a runner without inspectWorktreeRun
  // skips the inspection (the transport --wait covers busy state). An unknown
  // status is facts-inconsistent and does not abort or dispatch; a running
  // session whose id equals the collected attempt's session is aborted by
  // directory (the commit is already on latest.artifacts), and any non-aborted
  // outcome waits `review-pending` with nothing written. A different session id
  // is not aborted.
  const runnerForAttempt = ctx.deps.runnerForAttempt;
  if (runnerForAttempt !== undefined) {
    let resolved: RunnerForAttemptResult;
    try {
      resolved = runnerForAttempt.runnerForAttempt({ runner: latest.runner ?? null });
    } catch {
      return { outcome: 'waiting', reason: 'facts-inconsistent' };
    }
    if (resolved.ok && resolved.runner.inspectWorktreeRun !== undefined) {
      let inspected: WorktreeRunState;
      try {
        inspected = await resolved.runner.inspectWorktreeRun({
          attemptId: latest.id,
          worktreePath: latest.worktreePath,
          runner: latest.runner ?? null,
        });
      } catch {
        return { outcome: 'waiting', reason: 'facts-inconsistent' };
      }
      if (inspected.state === 'unknown') {
        return { outcome: 'waiting', reason: 'facts-inconsistent' };
      }
      if (
        inspected.state === 'running' &&
        latest.sessionId !== null &&
        inspected.sessionId === latest.sessionId
      ) {
        if (resolved.runner.abortWorktreeRun === undefined) {
          return { outcome: 'waiting', reason: 'review-pending' };
        }
        let aborted: AbortWorktreeRunResult;
        try {
          aborted = await resolved.runner.abortWorktreeRun({
            attemptId: latest.id,
            worktreePath: latest.worktreePath,
            runner: latest.runner ?? null,
            gracePeriodSeconds: 10,
          });
        } catch {
          return { outcome: 'waiting', reason: 'review-pending' };
        }
        if (aborted.outcome !== 'aborted') {
          return { outcome: 'waiting', reason: 'review-pending' };
        }
      }
    }
  }

  const reviewDecision = key === decision.key ? decision : { ...decision, key };
  const requestId = reviewJobs === null ? 'review-' + ctx.deps.newUlid() : detachedRequestIdOf(ctx, reviewDecision.key);
  if (reviewJobs !== null) {
    const wait = await detachedReviewWaitOf(reviewJobs, reviewerSeatId, requestId, staggered);
    if (wait !== null) {
      return wait;
    }
  }
  const intentRefusal = await appendRunIntent(ctx, request, reviewDecision.key, requestId);
  if (intentRefusal !== null) {
    // A key picked free in this very pass that the journal calls a duplicate means the journal moved under us:
    // never a silent repeat. The run parks with the typed reason; a resume starts a fresh generation.
    if (intentRefusal.journalRefusal === 'duplicate-key' && !inFlight) {
      return performPark(ctx, record, 'intent-key-spent', null, gathered.facts.state, request);
    }
    return refusedResult(intentRefusal);
  }
  // The frozen brief is read ONCE, digest-verified here (SEC-3b): the
  // required checks come from its manifest and a brief check's reviewer text
  // is exactly the prose the digest covered. A read that does not verify
  // against the attempt's recorded digest refuses before the assessment is
  // opened and before any reviewer runs; an absent read (nothing recorded to
  // read) keeps today's unavailable refusal.
  const frozen = await readFrozenBriefVerified(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
  if (frozen.kind === 'unverified') {
    return finishReviewCleared(reviewDecision, 'refused', 'assessment-unavailable');
  }
  const requiredChecks = manifestAcceptanceChecks(frozen.kind === 'verified' ? frozen.manifest : null);
  if (requiredChecks === null) {
    return finishReviewCleared(reviewDecision, 'refused', 'assessment-unavailable');
  }
  const opened = await ctx.deps.reviewAssessment!.openReviewAssessment({
    attemptId: latest.id,
    projectId: workOrder.projectId,
    candidateHeadSha: head,
    policyRevision: record.runPolicyRevision,
    implementerModel,
    requiredChecks,
  });
  if (opened.outcome !== 'open') {
    return finishReviewCleared(reviewDecision, 'refused', 'assessment-unavailable');
  }
  // BL04: a brief-check binds the digest-verified frozen brief — the prose,
  // the raw manifest bytes and the attempt's recorded digest — so the adapter
  // recomputes the package digest before any reviewer is called. A recorded
  // digest that is missing or blank refuses `assessment-unavailable` before
  // the request is made, in place of the former non-null assertion.
  let briefText: string | undefined;
  let briefManifestRaw: string | undefined;
  let briefPackageDigest: string | undefined;
  if (decision.step === 'brief-check' && frozen.kind === 'verified') {
    if (typeof latest.briefDigest !== 'string' || latest.briefDigest.trim().length === 0) {
      return finishReviewCleared(reviewDecision, 'refused', 'assessment-unavailable');
    }
    briefText = frozen.prose;
    briefManifestRaw = frozen.manifestRaw;
    briefPackageDigest = latest.briefDigest;
  }
  // The other two kinds never see the brief: they are told only what it leaves to other units and
  // what it owns. A fix attempt's text is a handover, so its original brief is read instead; a
  // handover without one yields no extract.
  let reservedScope: ReviewReservedScope | undefined;
  if (decision.step !== 'brief-check' && frozen.kind === 'verified') {
    const original = latest.kind === 'fix' ? originalBriefOf(frozen.prose) : frozen.prose;
    reservedScope = original === null ? undefined : reviewReservedScopeOf(original, frozen.manifest);
  }
  // Owner decision 2026-12-15: a code-review at round >= 1 is scoped.
  const scopeDecision: ReReviewDecision =
    decision.step === 'code-review'
      ? await reReviewContextOf(ctx, record.runId, gathered, latest, head, decision.round)
      : { kind: 'none' };
  // Under `strict` the receipt's own verdict stands: no out-of-path disposition may
  // turn a failure into a pass. The out-of-path disposition runs only under `none`.
  const strictReason = scopeDecision.kind === 'strict' ? scopeDecision.reason : null;
  const reReview: ReReviewScope | undefined = scopeDecision.kind === 'scoped' ? scopeDecision : undefined;
  const reviewRequest: ReviewRequest = {
    requestId,
    kind: decision.step as ReviewRequestKind,
    attemptId: latest.id,
    projectId: workOrder.projectId,
    candidateHeadSha: head,
    policyRevision: record.runPolicyRevision,
    implementerModel,
    reviewerModel,
    ...(briefText !== undefined ? { briefText, briefManifestRaw, briefPackageDigest } : {}),
    ...(reReview !== undefined ? { reReview: reReview.context } : {}),
    ...(reservedScope !== undefined ? { reservedScope } : {}),
    nowIso: request.nowIso,
  };
  if (reviewJobs !== null) {
    return startDetachedReview(reviewJobs, requestId, reviewRequest);
  }
  let outcome: ReviewRequestResult;
  try {
    outcome = await ctx.deps.reviewRequest!.requestReview(reviewRequest);
  } catch {
    return pendingReview(reviewDecision);
  }
  if (outcome.outcome === 'no-receipt' && isLaneRunReviewUnreachableDetail(outcome.detail)) {
    return finishUnreachableReview(ctx, record, gathered, reviewDecision, request, head, outcome.detail, inFlight);
  }
  // RV3: the receipt's severity outcome decides the journal result, whatever
  // the raw verdict word. A severity-`failed` receipt (an unresolved
  // blocker/major finding) is scoped before it fails the run; a passed or
  // unknown receipt never records any out-of-scope disposition.
  let mapped:
    | { readonly result: 'completed' | 'refused'; readonly reasonCode: LaneRunResultReasonCode; readonly detail: string | null }
    | null = null;
  if (outcome.outcome === 'receipt') {
    mapped = reviewResultOfReceiptDecision(outcome.receipt);
  } else if (outcome.outcome === 'no-receipt') {
    // RV4 / U3: a seat-busy or transport no-receipt proves the reviewer seat
    // was never reached; journal `completed` / `seat-busy` with the same
    // detail — never `review-no-receipt` — so the decider treats it as no
    // second verdict (no retry budget spent). Timeout, route-no-auth-file and
    // null still journal `review-no-receipt` and spend budget.
    mapped = isLaneRunReviewUnreachableDetail(outcome.detail)
      ? { result: 'completed', reasonCode: 'seat-busy', detail: outcome.detail }
      : { result: 'completed', reasonCode: 'review-no-receipt', detail: outcome.detail };
  } else if (outcome.outcome === 'refused') {
    mapped = { result: 'refused', reasonCode: 'review-refused', detail: outcome.detail };
  }
  if (mapped === null) {
    return pendingReview(reviewDecision);
  }
  // CRI C7: a blocking finding that cites a file or line the head does not have gets one automatic
  // re-review of the head (journalled as an unreadable review, which the decider retries once); a repeat
  // keeps the finding and the run proceeds as before.
  const citationDecision =
    outcome.outcome === 'receipt'
      ? await citationDecisionOf(ctx, record.runId, decision.step, latest, head, outcome.receipt, mapped.reasonCode, key)
      : { reReview: false, stands: false };
  if (citationDecision.reReview) {
    return finishReviewCleared(reviewDecision, 'completed', 'review-unknown', REVIEW_CITATION_INVALID_DETAIL);
  }
  const citationStands = citationDecision.stands;
  const resolved =
    outcome.outcome === 'receipt' &&
    reReview !== undefined &&
    (mapped.reasonCode === 'review-failed' || mapped.reasonCode === 'review-passed')
      ? await reReviewDispositionOf(ctx, latest, head, outcome.receipt, mapped, reReview)
      : outcome.outcome === 'receipt' && mapped.reasonCode === 'review-failed' && scopeDecision.kind === 'none'
        ? await reviewScopeDispositionOf(ctx, gathered, latest, head, outcome.receipt, mapped)
        : mapped;
  // An unscoped (strict) verdict because the prior findings exceeded the cap says so.
  const detail =
    strictReason !== null && resolved.detail === null
      ? strictReason
      : citationStands && resolved.reasonCode === 'review-failed' && resolved.detail === null
        ? REVIEW_CITATION_STANDS_DETAIL
        : resolved.detail;
  return finishReviewCleared(reviewDecision, resolved.result, resolved.reasonCode, detail);
}

/**
 * AB-TP4B: a seat-busy or transport no-receipt proves the seat was never
 * reached. The result is journalled `completed` / `seat-busy` (never
 * `review-no-receipt`), then the retry state is recorded with the capped
 * backoff — or the run parks directly on the cap. An in-flight start also
 * records the retry state (it counts toward the cap); it never parks
 * itself: the state rules park on the next pass.
 */
async function finishUnreachableReview(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
  head: string,
  detail: string,
  inFlight: boolean,
): Promise<AdvanceLaneRunResult> {
  const busyHead12 = head12Of(head);
  if (busyHead12 === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const busyRefusal = await appendRunResult(ctx, request, decision.key, 'completed', 'seat-busy', detail);
  if (busyRefusal !== null) {
    return refusedResult(busyRefusal);
  }
  // AB-TP4B round 2: an in-flight busy attempt counts toward the retry cap
  // and records the backoff state too, so a busy start beside the gate can
  // neither bypass the backoff window nor dodge the four-attempt cap. Only
  // the final park stays exclusive to the state-driven pass: an in-flight
  // start reports the busy wait and lets the state's own rules park.
  const priorRetry = record.reviewTransportRetry;
  const priorCount =
    priorRetry !== undefined && priorRetry !== null &&
    priorRetry.step === decision.step && priorRetry.head12 === busyHead12
      ? priorRetry.count
      : 0;
  const nextCount = priorCount + 1;
  // CRI C6: a workspace base that is not the run's recorded base cannot heal by waiting. Two
  // consecutive mismatches on the same head park `stale-base`, so the retry-budget exemption
  // never loops, whichever transport raised it.
  if (detail === 'review-base-mismatch' && nextCount >= LANE_RUN_STALE_BASE_MAX_ATTEMPTS && !inFlight) {
    return performPark(ctx, record, 'stale-base', null, gathered.facts.state, request);
  }
  // CB43: the streak starts at the first busy result of this step and head and
  // is read from the stored record, so a restart resumes the same schedule. An
  // older record without a start reads as starting now.
  const firstBusyAtIso =
    priorCount > 0 && priorRetry?.firstBusyAtIso !== undefined && Number.isFinite(Date.parse(priorRetry.firstBusyAtIso))
      ? priorRetry.firstBusyAtIso
      : request.nowIso;
  if (
    !inFlight &&
    reviewBusyWindowElapsed(
      firstBusyAtIso,
      Date.parse(request.nowIso),
      ctx.deps.reviewSeatUnavailableWindowMinutes ?? REVIEW_SEAT_UNAVAILABLE_WINDOW_MINUTES_DEFAULT,
    )
  ) {
    return performPark(ctx, record, 'review-seat-unavailable', null, gathered.facts.state, request);
  }
  // An in-flight start never parks itself; it records the streak, and the
  // next state-driven pass applies the window.
  // PF7: when the seat just journalled unavailable has a next chain entry that
  // the seat choice now picks, the fall-through is immediate (no backoff wait);
  // the count still advances, so the run's retry budget is unchanged.
  const delayMs = (await reviewFallsThroughTo(ctx, record, gathered, decision, busyHead12))
    ? 0
    : reviewTransportBusyBackoffMs(nextCount);
  const nextRetryAtIso = new Date(Date.parse(request.nowIso) + delayMs).toISOString();
  const saved = await saveOrRefuse(ctx,
    {
      ...record,
      // A review act's step is always one of the three review kinds; the
      // retry record's narrower step type is satisfied at runtime.
      reviewTransportRetry: {
        step: decision.step as LaneRunReviewRetryStep,
        head12: busyHead12,
        count: nextCount,
        nextRetryAtIso,
        firstBusyAtIso,
      },
      revision: record.revision + 1,
    },
    request,
  );
  if (!saved.ok) {
    return { outcome: 'refused', reason: saved.reason };
  }
  return { outcome: 'waiting', reason: 'review-seat-unavailable' };
}

/** The detached review jobs, or null when `policy.conductor.detachedReviews` is off or no port is wired (reviews run inline). */
function detachedReviewJobsOf(ctx: AdvanceStepContext): ReviewJobPort | null {
  return ctx.deps.detachedReviews === true ? (ctx.deps.reviewJobs ?? null) : null;
}

/**
 * The request id of a detached review, derived from its step key: a review that waits for a slot asks again
 * under the same id on every pass, and a key has one intent, so an id has one too.
 */
function detachedRequestIdOf(ctx: AdvanceStepContext, key: string): string {
  const digest = ctx.deps.computeDigest?.(key) ?? '';
  return 'review-' + (/^[0-9a-f]{64}$/.test(digest) ? digest.slice(0, 26).toUpperCase() : ctx.deps.newUlid());
}

/** Null when the review holds a slot and may open its session now; else the wait. A throwing port is a full one. */
async function detachedReviewWaitOf(
  jobs: ReviewJobPort,
  seatKey: string,
  requestId: string,
  staggered: () => boolean,
): Promise<AdvanceLaneRunResult | null> {
  let reserved = false;
  try {
    reserved = (await jobs.reserve({ seatKey, requestId })).outcome === 'reserved';
  } catch {
    // As `full`.
  }
  if (!reserved) {
    return { outcome: 'waiting', reason: 'review-pending' };
  }
  return staggered() ? { outcome: 'waiting', reason: 'session-stagger' } : null;
}

/**
 * Starts the journalled review as a detached job instead of awaiting it. Whatever the port answers, the intent
 * stays pending and nothing is written: a refused or throwing start leaves no job, which the next pass's
 * reconcile reads as `lost` and closes like any review without a receipt.
 */
async function startDetachedReview(jobs: ReviewJobPort, requestId: string, review: ReviewRequest): Promise<AdvanceLaneRunResult> {
  try {
    await jobs.start({
      requestId,
      attemptId: review.attemptId,
      candidateHeadSha: review.candidateHeadSha,
      kind: review.kind,
      deadlineSeconds: REVIEW_JOB_DEADLINE_MAX_SECONDS,
      request: review,
    });
  } catch {
    // Nothing started: as a refusal.
  }
  return { outcome: 'waiting', reason: 'review-pending' };
}

/**
 * PF7: true when, with the seat of `decision` journalled unavailable, the
 * review seat choice now names a different seat of the plan. In `accepting`,
 * a second code review uses the second-review selector, so the same busy seat
 * under its next retry key is not mistaken for a fall-through. A journal read
 * failure reads as false (the backoff applies). Never throws.
 */
async function reviewFallsThroughTo(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  head12: string,
): Promise<boolean> {
  if (decision.step !== 'brief-check' && decision.step !== 'code-review') {
    return false;
  }
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    const isSecondReview = gathered.facts.state === 'accepting' && decision.step === 'code-review';
    const seat = isSecondReview
      ? secondReviewSeatOf(ctx, record, entries, gathered.attemptRecords, head12, gathered.turnedOffReviewSeats)
      : reviewSeatOf(ctx, record, decision.step, entries, gathered.attemptRecords, head12, gathered.turnedOffReviewSeats);
    return seat.ok && seat.seatIndex !== decision.seatIndex;
  } catch {
    return false;
  }
}

/**
 * KS6: one review starts beside the gate. The gate body calls this for the
 * brief-check only, so it is requested on the sealed diff (the collected
 * head) while the gate runs, and the brief-check state later reads the
 * recorded receipt instead of requesting a second review. Failure-tolerant by design — an unwired port, missing facts, an
 * existing intent of the kind, an unavailable seat or a built-key failure
 * starts nothing, and a throw from the journal read or `performReview` is
 * swallowed — because a review that cannot start must never block or change
 * the gate's own result: the state keeps behaving exactly as it does without
 * the in-flight start. The session-start gate inside `performReview` still
 * sits before its one-way intent, so a staggered refusal writes nothing here.
 */
async function startReviewInFlight(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
  kind: ReviewKind,
  startOf: (request: AdvanceLaneRunRequest) => Promise<AdvanceLaneRunRequest | null> = async (own) => own,
): Promise<AdvanceLaneRunResult | null> {
  if (
    ctx.deps.reviewRequest === undefined ||
    ctx.deps.reviewAssessment === undefined ||
    ctx.deps.workOrderRepo === undefined
  ) {
    return null;
  }
  const head12 = gathered.facts.head12;
  if (gathered.latestAttempt === null || gathered.latestAttempt.artifacts === null || head12 === null) {
    return null;
  }
  const fact = kind === 'brief-check' ? gathered.facts.briefCheck : gathered.facts.codeReview;
  if (fact.verdict !== 'none') {
    return null;
  }
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    const seat = reviewSeatOf(ctx, record, kind, entries, gathered.attemptRecords, null, gathered.turnedOffReviewSeats);
    if (!seat.ok) {
      return null;
    }
    const key = buildLaneRunStepKey({
      runId: record.runId,
      round: record.round,
      step: kind,
      seatIndex: seat.seatIndex,
      attemptOrdinal: null,
      head12,
      retry: null,
    });
    if (!key.ok) {
      return null;
    }
    const decision: ActDecision = {
      kind: 'act',
      step: kind,
      key: key.key,
      round: record.round,
      seatIndex: seat.seatIndex,
      head12,
      retry: null,
    };
    const started = await startOf(request);
    return started === null ? null : await performReview(ctx, record, gathered, decision, started, true);
  } catch {
    // A review that cannot start — a journal read, a seat, a key or the
    // request itself — never blocks the gate.
    return null;
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The session start of the second review of one step. The first review took the run's turn, so the
 * second waits for its own (the same spacing as every session start) and then goes on without the
 * gate, because its turn is already spent. Null when the turn is still refused: nothing starts.
 */
async function secondReviewStartOf(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunRequest | null> {
  const { startGate, ...admitted } = request;
  if (startGate === undefined) {
    return request;
  }
  const asked = startGate.tryStart(request.runId, request.nowIso);
  if (asked.ok) {
    return admitted;
  }
  await (ctx.deps.sleep ?? defaultSleep)(asked.retryAfterMs);
  const turnIso = new Date(Date.parse(request.nowIso) + asked.retryAfterMs).toISOString();
  return startGate.tryStart(request.runId, turnIso).ok ? admitted : null;
}

/**
 * `policy.conductor.codeReviewBesideBriefCheck`: once the brief check has a verdict, passed or failed,
 * the code review of the same head runs in the same step, so one fix brief can carry both reviews'
 * findings. Off by default: a head that fails its brief check then gets a review it would not have had.
 * The two run one after the other, never at the same time, because they share the attempt's worktree and
 * its evidence assessment. A brief check without a verdict starts nothing, and a code review that cannot
 * start or gives no verdict counts as nothing: its own state asks for it, as without the key.
 */
export async function startCodeReviewBesideBriefCheck(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
  briefCheck: AdvanceLaneRunResult | null,
): Promise<void> {
  if (
    ctx.deps.codeReviewBesideBriefCheck !== true ||
    briefCheck === null ||
    briefCheck.outcome !== 'acted' ||
    briefCheck.step !== 'brief-check' ||
    (briefCheck.reasonCode !== 'review-passed' && briefCheck.reasonCode !== 'review-failed')
  ) {
    return;
  }
  try {
    // The brief check may have saved the run record: a busy code review writes its retry state on the stored one.
    const current = await ctx.deps.runRepo.get(record.runId);
    if (current !== null) {
      await startReviewInFlight(ctx, current, gathered, request, 'code-review', (own) => secondReviewStartOf(ctx, own));
    }
  } catch {
    // As above: a review that cannot start here never changes the step's own result.
  }
}

/**
 * KS6: the brief-check starts beside the gate. It runs on the sealed diff
 * while the gate evaluates. The code-review starts from its own state, or
 * right after the brief-check when `codeReviewBesideBriefCheck` is on. A
 * review that cannot start here starts later from its own state too.
 */
export async function startReviewsInFlight(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
): Promise<void> {
  const briefCheck = await startReviewInFlight(ctx, record, gathered, request, 'brief-check');
  await startCodeReviewBesideBriefCheck(ctx, record, gathered, request, briefCheck);
}

type MappedReceipt = Awaited<ReturnType<typeof reviewScopeDispositionOf>>;

/**
 * The scope disposition of a reconciled receipt. A detached review ends only here, so it gets what
 * `performReview` gives an inline one: the out-of-path disposition of an unscoped failure, and a pass that
 * stands when the prior findings exceed the cap (a fixed fact of the earlier heads, so the review was asked
 * without a scope). Any other strict reason may be new since the request, so its pass is no pass.
 */
async function reconciledDispositionOf(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
  latest: AttemptRecord,
  head: string,
  receipt: { readonly findings: readonly ReviewRequestFinding[] },
  mapped: MappedReceipt,
  scope: ReReviewDecision,
  detached: boolean,
): Promise<MappedReceipt> {
  const failed = mapped.reasonCode === 'review-failed';
  const passed = mapped.reasonCode === 'review-passed';
  if (scope.kind === 'scoped') {
    return failed || passed ? reReviewDispositionOf(ctx, latest, head, receipt, mapped, scope) : mapped;
  }
  if (scope.kind === 'none') {
    return detached && failed ? reviewScopeDispositionOf(ctx, gathered, latest, head, receipt, mapped) : mapped;
  }
  const passStands = detached && scope.reason === 'prior-findings-over-cap';
  if (passed && !passStands) {
    return { result: 'completed', reasonCode: 'review-unknown', detail: scope.reason };
  }
  return mapped.detail === null ? { ...mapped, detail: scope.reason } : mapped;
}

/** The receipt of one journalled request; a throwing read is `unavailable`. */
async function reviewReceiptOf(
  ctx: AdvanceStepContext,
  attemptId: string,
  requestId: string,
  candidateHeadSha: string,
): Promise<FindReviewReceiptResult> {
  try {
    return await ctx.deps.reviewRequest!.findReviewReceipt({ attemptId, requestId, candidateHeadSha });
  } catch {
    return { outcome: 'unavailable', reason: 'unreadable' };
  }
}

/**
 * What a detached review without a receipt in evidence means for its pending key: `wait` leaves the intent
 * pending; `receipt` goes on with that receipt read, as an inline review's reconcile does; `exit` closes the
 * key from the outcome the job recorded. No answer is a verdict: only a found receipt is.
 */
type DetachedReviewReading =
  | { readonly kind: 'wait' }
  | { readonly kind: 'receipt'; readonly found: FindReviewReceiptResult }
  | { readonly kind: 'exit'; readonly exit: ReviewJobExit };

/** Whether the review's intent is younger than a job's deadline; an intent that cannot be dated is not. */
async function reviewIntentWithinDeadline(ctx: AdvanceStepContext, key: string, nowIso: string): Promise<boolean> {
  const intent = (await ctx.deps.runJournal.listForKey(key)).find((entry) => entry.kind === 'intent');
  return Date.parse(nowIso) - Date.parse(intent?.recordedAtIso ?? '') < REVIEW_JOB_DEADLINE_MAX_SECONDS * 1000;
}

/**
 * The outcome of a job that ended without recording one. A driver stop ends every running job (`died`) and
 * says nothing about the reviewer, so it is an unreachable reviewer: the one retry stays unspent, and the
 * backoff and the busy window bound the repeats. A job that reached its deadline used a whole review's time,
 * so it is a timed-out review and spends the retry, as an inline one does.
 */
const UNRECORDED_JOB_EXIT: Readonly<Record<'died' | 'timeout', ReviewJobExit>> = {
  died: { kind: 'no-receipt', reason: 'review-unavailable', detail: 'transport' },
  timeout: { kind: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' },
};

async function readDetachedReview(
  ctx: AdvanceStepContext,
  jobs: ReviewJobPort,
  key: string,
  requestId: string,
  first: FindReviewReceiptResult,
  readReceipt: () => Promise<FindReviewReceiptResult>,
  nowIso: string,
): Promise<DetachedReviewReading> {
  // Not established: wait while the job may still be alive, then go on as today.
  const undecided = async (found: FindReviewReceiptResult): Promise<DetachedReviewReading> =>
    (await reviewIntentWithinDeadline(ctx, key, nowIso)) ? { kind: 'wait' } : { kind: 'receipt', found };
  if (first.outcome === 'unavailable') {
    return undecided(first);
  }
  let status: ReviewJobStatusResult;
  try {
    status = await jobs.status({ requestId });
  } catch {
    status = { state: 'unknown' };
  }
  if (status.state === 'running') {
    return { kind: 'wait' };
  }
  if (status.state === 'unknown') {
    return undecided(first);
  }
  if (status.state === 'lost') {
    return { kind: 'receipt', found: first };
  }
  // The job may have recorded its receipt between the first read and its end: one more read.
  const last = await readReceipt();
  if (last.outcome === 'unavailable') {
    return undecided(last);
  }
  return last.outcome === 'not-found'
    ? { kind: 'exit', exit: status.state === 'finished' ? status.exit : UNRECORDED_JOB_EXIT[status.state] }
    : { kind: 'receipt', found: last };
}

/**
 * Whether the review of this key was started beside the gate: its intent was journalled while the run was
 * `gating`. The run may have left that state since, so the current one does not tell.
 */
async function reviewStartedBesideGate(ctx: AdvanceStepContext, runId: string, key: string): Promise<boolean> {
  const entries = await ctx.deps.runJournal.listForRun(runId);
  const intentAt = entries.findIndex((entry) => entry.kind === 'intent' && entry.key === key);
  const startedIn = entries.slice(0, intentAt).filter((entry) => entry.kind === 'conduct').at(-1);
  return startedIn?.state === 'gating';
}

/** Closes the key of a finished job without a receipt, as `performReview` closes the same outcome inline. */
async function finishDetachedReviewExit(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  review: Extract<ParsedLaneRunKey, { readonly kind: 'step' }> & { readonly key: string },
  request: AdvanceLaneRunRequest,
  head: string,
  exit: ReviewJobExit,
): Promise<AdvanceLaneRunResult> {
  const decision: ActDecision = {
    kind: 'act',
    step: review.step,
    key: review.key,
    round: review.round,
    seatIndex: review.seatIndex,
    head12: review.head12,
    retry: review.retry,
  };
  if (exit.kind === 'no-receipt' && isLaneRunReviewUnreachableDetail(exit.detail)) {
    // A review started beside the gate never parks the run itself: the state's own review does.
    const besideGate = await reviewStartedBesideGate(ctx, record.runId, review.key);
    return finishUnreachableReview(ctx, record, gathered, decision, request, head, exit.detail, besideGate);
  }
  if (record.reviewTransportRetry !== undefined && record.reviewTransportRetry !== null) {
    const cleared = await saveOrRefuse(ctx, { ...record, reviewTransportRetry: null, revision: record.revision + 1 }, request);
    if (!cleared.ok) {
      return { outcome: 'refused', reason: cleared.reason };
    }
  }
  return exit.kind === 'refused'
    ? finishReview(ctx, request, decision, 'refused', 'review-refused', exit.detail)
    : finishReview(ctx, request, decision, 'completed', 'review-no-receipt', exit.detail);
}

/**
 * The review reconcile (§3.5): an intent without a final result — after a
 * crash, or a review whose `requestReview` left nothing established — is
 * answered from the evidence receipt of the journalled request id, never by
 * a second `requestReview`. A receipt carrying the request id counts; the
 * key closes `review-no-receipt` and the decider issues the one retry key;
 * no minted id or an unavailable receipt stays `ambiguous` for the owner.
 * With detached reviews on, this is also how every review ends: a job that may
 * still be alive leaves the intent pending, and nothing is written.
 */
export async function reconcileReview(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'reconcile' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  if (ctx.deps.reviewRequest === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  // The review key's head must be the latest attempt's collected head; else the facts are inconsistent.
  const parsed = parseLaneRunKey(decision.key);
  if (parsed === null || parsed.kind !== 'step' || parsed.head12 !== head12Of(latest.artifacts.headCommit)) {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const requestId = await intentMintedIdOf(ctx, decision.key);
  if (requestId === null) {
    const resultRefusal = await appendRunResult(ctx, request, decision.key, 'ambiguous', 'review-unknown');
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'ambiguous', reasonCode: 'review-unknown' };
  }
  const headCommit = latest.artifacts.headCommit;
  const readReceipt = (): Promise<FindReviewReceiptResult> => reviewReceiptOf(ctx, latest.id, requestId, headCommit);
  let found = await readReceipt();
  const reviewJobs = detachedReviewJobsOf(ctx);
  if (reviewJobs !== null && found.outcome !== 'found') {
    const reading = await readDetachedReview(ctx, reviewJobs, decision.key, requestId, found, readReceipt, request.nowIso);
    // A force stop never waits for a review, as it never waits for a gate job: the key closes without a verdict.
    if (reading.kind === 'wait' && gathered.facts.stopMode !== 'force') {
      return { outcome: 'waiting', reason: 'review-pending' };
    }
    if (reading.kind === 'exit') {
      return finishDetachedReviewExit(ctx, record, gathered, { ...parsed, key: decision.key }, request, headCommit, reading.exit);
    }
    if (reading.kind === 'receipt') {
      found = reading.found;
    }
  }
  if (found.outcome === 'found') {
    // RV3: the receipt's severity outcome decides the reconciled result,
    // identically to `performReview`'s mapping (keyed idempotence).
    const mappedReceipt = reviewResultOfReceiptDecision(found.receipt);
    // A reconciled code-review at round >= 1 gets the SAME scoped disposition as
    // the live path; a context that cannot be built never lets a pass through.
    let resolved: { readonly result: 'completed' | 'refused'; readonly reasonCode: LaneRunResultReasonCode; readonly detail: string | null } = mappedReceipt;
    // CRI C7: the same citation check as the live path, so a crash between the receipt and its journal
    // result never skips the once-per-head re-review.
    const citationDecision = await citationDecisionOf(
      ctx, record.runId, decision.step, latest, latest.artifacts.headCommit, found.receipt, mappedReceipt.reasonCode, decision.key,
    );
    if (citationDecision.reReview) {
      resolved = { result: 'completed', reasonCode: 'review-unknown', detail: REVIEW_CITATION_INVALID_DETAIL };
    } else {
      const scope: ReReviewDecision =
        decision.step === 'code-review'
          ? await reReviewContextOf(ctx, record.runId, gathered, latest, headCommit, parsed.round)
          : { kind: 'none' };
      resolved = await reconciledDispositionOf(ctx, gathered, latest, headCommit, found.receipt, mappedReceipt, scope, reviewJobs !== null);
    }
    if (citationDecision.stands && resolved.reasonCode === 'review-failed' && resolved.detail === null) {
      resolved = { ...resolved, detail: REVIEW_CITATION_STANDS_DETAIL };
    }
    // AB-TP4B: a reconciled receipt is a final (non-busy) review result, so
    // any outstanding review-transport retry state ends with it. It is cleared before the result is journalled, so a refused
    // save leaves the reconcile to run again.
    if (record.reviewTransportRetry !== undefined && record.reviewTransportRetry !== null) {
      const clearedOnReceipt = await saveOrRefuse(ctx,
        { ...record, reviewTransportRetry: null, revision: record.revision + 1 },
        request,
      );
      if (!clearedOnReceipt.ok) {
        return { outcome: 'refused', reason: clearedOnReceipt.reason };
      }
    }
    const resultRefusal = await appendRunResult(ctx, request, decision.key, resolved.result, resolved.reasonCode, resolved.detail);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return {
      outcome: 'acted',
      step: decision.step,
      key: decision.key,
      result: 'reconciled',
      reasonCode: resolved.reasonCode,
      ...(resolved.detail !== null ? { detail: resolved.detail } : {}),
    };
  }
  const ambiguous = found.outcome === 'unavailable';
  const reasonCode = ambiguous ? 'review-unknown' : 'review-no-receipt';
  // AB-TP4B round 2: finalizing an intent as `review-no-receipt` is a real
  // (non-busy) review failure — it spends the retry budget — so any
  // outstanding review-transport retry state is cleared with it; otherwise a
  // later busy attempt would inherit a stale count and hit the cap before its
  // own four consecutive unreachable attempts.
  if (
    !ambiguous &&
    record.reviewTransportRetry !== undefined &&
    record.reviewTransportRetry !== null
  ) {
    const cleared = await saveOrRefuse(ctx,
      { ...record, reviewTransportRetry: null, revision: record.revision + 1 },
      request,
    );
    if (!cleared.ok) {
      return { outcome: 'refused', reason: cleared.reason };
    }
  }
  const resultRefusal = await appendRunResult(ctx, request, decision.key, ambiguous ? 'ambiguous' : 'completed', reasonCode);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: ambiguous ? 'ambiguous' : 'completed', reasonCode };
}

/**
 * AR1/MX7: every final `brief-check`/`code-review` result key of this run at
 * `head12`, latest first (journal order), with its final reason code. Which
 * candidate actually carries the unresolved findings is decided by its
 * receipt, and RV3 only `review-failed` results (an unresolved blocking
 * finding) are fix sources: a `review-passed` minor-only result never sends a
 * fix round.
 */
function reviewResultKeysAtHead(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string,
): { readonly key: string; readonly step: ReviewKind; readonly reasonCode: string | null }[] {
  const candidates: { key: string; step: ReviewKind; reasonCode: string | null }[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== 'result' || entry.outcome === 'ambiguous' || entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.head12 !== head12) {
      continue;
    }
    if (parsed.step !== 'brief-check' && parsed.step !== 'code-review') {
      continue;
    }
    candidates.push({ key: entry.key, step: parsed.step, reasonCode: entry.reasonCode });
  }
  return candidates;
}

/**
 * KS6: every review key of this run at `head12`, latest first (journal order)
 * — final result keys AND pending intent keys. A review whose outcome was
 * `unknown` leaves its intent without a result (K5-4b reconciles it later),
 * yet its receipt may already be recorded; the gate-failure fix scan reads
 * such a receipt too. Which candidate actually carries the unresolved
 * findings is decided by its receipt, not by the journal result alone.
 */
function reviewKeysAtHead(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string,
): { readonly key: string; readonly step: ReviewKind }[] {
  const candidates: { key: string; step: ReviewKind }[] = [];
  const seen = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.key === null || entry.runId !== runId) {
      continue;
    }
    if (entry.kind !== 'result' && entry.kind !== 'intent') {
      continue;
    }
    if (entry.kind === 'result' && entry.outcome === 'ambiguous') {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.head12 !== head12) {
      continue;
    }
    if (parsed.step !== 'brief-check' && parsed.step !== 'code-review') {
      continue;
    }
    if (seen.has(entry.key)) {
      continue;
    }
    seen.add(entry.key);
    candidates.push({ key: entry.key, step: parsed.step });
  }
  return candidates;
}

type FixingSource = {
  readonly key: string | null;
  readonly acceptHead12: string | null;
  readonly source: 'review' | 'gate';
  readonly reasonCode: string;
  /** The failure is the latest `pre-merge` receipt at the head, whoever recorded it; no journal key names it. */
  readonly preMerge?: true;
};

const PRE_MERGE_FIXING_SOURCE: FixingSource = {
  key: null, acceptHead12: null, source: 'review', reasonCode: 'review-failed', preMerge: true,
};

/**
 * The commit refusals whose collect normalized the worktree (SN1, CB8); mirrors
 * `NORMALIZED_COLLECT_REFUSAL_REASON_CODES` in the domain step facts.
 */
const NORMALIZED_COLLECT_REFUSAL_REASON_CODES: readonly string[] = [
  'edit-only-diff-findings',
  'edits-outside-owned-paths',
  'staged-content-findings',
];

type FixingSourceOfEntryVerdict =
  | { readonly kind: 'skip' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'source'; readonly source: FixingSource };

/** A failed merge hold, or any journalled `pre-merge` result: the entries behind `PRE_MERGE_FIXING_SOURCE`. */
function isPreMergeFixingEntry(step: string, reasonCode: string | null): boolean {
  return (step === 'premerge' && reasonCode === 'premerge-failure') || (step === 'pre-merge' && reasonCode !== null);
}

/**
 * One journal entry's contribution to the fix source: a source object when
 * this entry sent the run fixing, `skip` when it is not a candidate, and
 * `stop` when the walk must end with no source (an accept rejection whose key
 * carries no head).
 */
function fixingSourceOfEntry(
  entry: LaneRunJournalEntryRecord,
  parsed: ReturnType<typeof parseLaneRunKey>,
  runId: string,
): FixingSourceOfEntryVerdict {
  if (entry.kind !== 'result' || entry.outcome === 'ambiguous' || entry.key === null || entry.runId !== runId) {
    return { kind: 'skip' };
  }
  if (parsed === null || parsed.kind !== 'step') {
    return { kind: 'skip' };
  }
  if (
    (parsed.step === 'brief-check' || parsed.step === 'code-review') &&
    entry.reasonCode === 'review-failed'
  ) {
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'review', reasonCode: entry.reasonCode } };
  }
  if (parsed.step === 'gate' && entry.reasonCode === 'gate-failed') {
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (parsed.step === 'ci' && entry.reasonCode === 'ci-failed') {
    // GB4: a CI failure is a gate-shaped source with its bare reason code;
    // the gate-predicate refusal (gate-failed only) never fires for it.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (
    parsed.step === 'collect' &&
    entry.outcome === 'refused' &&
    typeof entry.reasonCode === 'string' &&
    NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(entry.reasonCode)
  ) {
    // A normalized collect refusal is a gate-shaped source with its bare reason code.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (isPreMergeFixingEntry(parsed.step, entry.reasonCode)) {
    // The merge hold is read from the latest pre-merge receipt, and a receipt recorded from outside
    // (`evidence record-review`) can fail a head whose own journalled review passed. So the journalled
    // reason never names the failure here: `preMergeReviewFindings` reads the receipt itself.
    return { kind: 'source', source: PRE_MERGE_FIXING_SOURCE };
  }
  if (parsed.step === 'accept' && entry.reasonCode === 'acceptance-rejected' && entry.detail === 'slow-gate') {
    // GATEPHASE: the slow half of the gate failed after the reviews passed. The failing commands are
    // journalled with the gate's predicates, so this is a gate source and the fix round names them.
    return { kind: 'source', source: { key: entry.key, acceptHead12: null, source: 'gate', reasonCode: entry.reasonCode } };
  }
  if (
    parsed.step === 'accept' &&
    entry.reasonCode === 'acceptance-rejected' &&
    (entry.detail === 'review-findings' || entry.detail === null)
  ) {
    // AR1/MX7: the review source of an accept rejection is receipt-driven.
    // No key is picked from the journal result alone: `performFixPrepare`
    // lists the review results at this head and walks their receipts.
    if (parsed.head12 === null) {
      return { kind: 'stop' };
    }
    return { kind: 'source', source: { key: null, acceptHead12: parsed.head12, source: 'review', reasonCode: 'review-failed' } };
  }
  return { kind: 'skip' };
}

/**
 * Why the run is `fixing`: the LATEST final result entry of this run whose
 * key's step sent it there — a `brief-check`/`code-review` result with reason
 * `review-failed` (a review source), a `gate` result with reason `gate-failed`
 * (a gate source), the GB4 keyed `ci` failure (a gate-shaped source with its
 * reason code), or a failed merge hold or K6 `pre-merge` result (a review
 * source read from the latest pre-merge receipt).
 * AR1/F61 add the review-blocked acceptance rejection: an `accept` result with
 * reason `acceptance-rejected` and detail `review-findings` (AR1), or a null
 * detail (F61, a pre-AR1 rejection classified from the assessment), hands the
 * review results at that head to the fix round; `performFixPrepare` then picks
 * the candidate whose receipt carries unresolved findings (MX7).
 */
/** The entry fields the backwards walk reads; an accessor on any of them skips the entry. */
const FIXING_WALK_ENTRY_FIELDS = ['kind', 'key', 'outcome', 'runId', 'reasonCode', 'detail'] as const;

/**
 * Upper bound on the journal entries the fix-source walk will inspect. A
 * hostile `listForRun` may return a sparse array whose `length` is enormous
 * (e.g. `Number.MAX_SAFE_INTEGER`): without a cap the backward walk would
 * iterate billions of times. Real run journals are far smaller, so exceeding
 * this bound is malformed input and the walk refuses (`null`) instead. Cost:
 * O(min(entries.length, FIXING_WALK_MAX_ENTRIES)) — each per-entry check is
 * O(1) plus the O(fields × prototype depth) descriptor scan.
 */
const FIXING_WALK_MAX_ENTRIES = 10_000;

/**
 * True when any field the walk reads is not a plain OWN data property. The
 * walk never runs a getter — hostile input may throw or lie — so an accessor
 * on any read field refuses the whole entry before any field is read. A field
 * with no own descriptor is refused too: an entry shaped with
 * `Object.create(proto)` could otherwise supply `kind`, `key`, `outcome`,
 * `runId` or `reasonCode` through inherited data fields and pass as a failure
 * source it never recorded. When every read field is an own data property the
 * reads below never touch the prototype chain, so inherited accessors are
 * unreachable. Every trap-reachable operation (the descriptor lookup) is
 * guarded: a throwing `Proxy` trap means hostile input, and the entry is
 * refused, never a throw to the caller. Cost: O(fields) own descriptor
 * lookups per entry, each O(1); no prototype walk is needed.
 */
/**
 * A plain snapshot of the walk fields, built ONLY from the entry's own data
 * descriptors' values: a getter is never invoked and a Proxy `get` trap is
 * never consulted, so the walk classifies exactly what the descriptors say.
 * A missing, inherited or accessor field, or a throwing trap, yields null.
 */
function snapshotWalkEntry(entry: object): LaneRunJournalEntryRecord | null {
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const field of FIXING_WALK_ENTRY_FIELDS) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(entry, field);
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) {
      return null;
    }
    snapshot[field] = descriptor.value;
  }
  return snapshot as unknown as LaneRunJournalEntryRecord;
}

/**
 * The journal listing's length, or null when the listing is not a readable
 * array (a non-array, a revoked Proxy, a throwing or non-integer `length`) or
 * exceeds FIXING_WALK_MAX_ENTRIES. Never throws.
 */
function readWalkLength(entries: unknown): number | null {
  let isArray: boolean;
  try {
    isArray = Array.isArray(entries);
  } catch {
    return null;
  }
  if (!isArray) {
    return null;
  }
  let length: unknown;
  try {
    length = (entries as readonly unknown[]).length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > FIXING_WALK_MAX_ENTRIES) {
    return null;
  }
  return length;
}

/**
 * The entry object at `index`, read only from the slot's own data descriptor
 * (an accessor at an index is never invoked), or null for a hole, an accessor,
 * a non-object, an array, a revoked Proxy or a throwing trap. Never throws.
 */
function readWalkSlot(entries: unknown, index: number): object | null {
  let value: unknown;
  try {
    const slot = Object.getOwnPropertyDescriptor(entries as object, index);
    if (slot === undefined || !('value' in slot) || slot.get !== undefined || slot.set !== undefined) {
      return null;
    }
    value = slot.value;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  try {
    if (Array.isArray(value)) {
      return null;
    }
  } catch {
    return null;
  }
  return value;
}

function fixingFailureSourceOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): FixingSource | null {
  const length = readWalkLength(entries);
  if (length === null) {
    return null;
  }
  // CB9: walk state. `passedGateHeads` holds `round:head12` keys of gate
  // passes met LATER on the walk (composed strings only, so no entry value
  // ever becomes an object key); `supersededRound` is the round of the most
  // recent gate failure a later pass superseded.
  const walk: FixingWalkState = { passedGateHeads: new Set<string>(), supersededRound: null };
  for (let index = length - 1; index >= 0; index -= 1) {
    const step = fixingWalkStep(entries, index, runId, walk);
    if (step.kind === 'continue') {
      continue;
    }
    return step.source;
  }
  return null;
}

interface FixingWalkState {
  readonly passedGateHeads: Set<string>;
  supersededRound: number | null;
}

type FixingWalkStepResult = { readonly kind: 'continue' } | { readonly kind: 'done'; readonly source: FixingSource | null };

const WALK_CONTINUE: FixingWalkStepResult = { kind: 'continue' };

/**
 * One backward step of the fix-source walk. A hole, an accessor slot, a
 * hostile entry or a throwing trap continues the walk; it never throws.
 */
function fixingWalkStep(entries: unknown, index: number, runId: string, walk: FixingWalkState): FixingWalkStepResult {
  const entry = readWalkSlot(entries, index);
  if (entry === null) {
    return WALK_CONTINUE;
  }
  const record = snapshotWalkEntry(entry);
  if (record === null) {
    return WALK_CONTINUE;
  }
  const parsed = parseLaneRunKey(record.key);
  if (noteGateSupersession(record, parsed, runId, walk)) {
    return WALK_CONTINUE;
  }
  const verdict = fixingSourceOfEntry(record, parsed, runId);
  if (verdict.kind === 'skip') {
    return WALK_CONTINUE;
  }
  if (verdict.kind === 'stop') {
    return { kind: 'done', source: null };
  }
  return { kind: 'done', source: boundedFixingSource(verdict.source, parsed, walk.supersededRound) };
}

/**
 * CB9: records a final gate pass, or skips a gate failure that a LATER pass
 * on the same `(round, head12)` superseded (the retried gate recovered it).
 * An ambiguous or non-result gate entry never counts as a pass. Walking
 * backward, the FIRST superseded failure met is the most recent: its round
 * is kept as the bound, and an older one never widens it. Returns true when
 * the entry was consumed here.
 */
function noteGateSupersession(
  record: LaneRunJournalEntryRecord,
  parsed: ReturnType<typeof parseLaneRunKey>,
  runId: string,
  walk: FixingWalkState,
): boolean {
  if (
    parsed === null ||
    parsed.kind !== 'step' ||
    parsed.step !== 'gate' ||
    parsed.head12 === null ||
    record.kind !== 'result' ||
    record.outcome === 'ambiguous' ||
    record.runId !== runId
  ) {
    return false;
  }
  const headKey = parsed.round + ':' + parsed.head12;
  if (record.reasonCode === 'gate-passed') {
    walk.passedGateHeads.add(headKey);
    return true;
  }
  if (record.reasonCode === 'gate-failed' && walk.passedGateHeads.has(headKey)) {
    if (walk.supersededRound === null) {
      walk.supersededRound = parsed.round;
    }
    return true;
  }
  return false;
}

/**
 * CB9 (bounded walk): after a superseded gate failure, only a source in the
 * superseded round may take over the fix trigger.
 */
function boundedFixingSource(
  source: FixingSource,
  parsed: ReturnType<typeof parseLaneRunKey>,
  supersededRound: number | null,
): FixingSource | null {
  if (supersededRound === null) {
    return source;
  }
  if (parsed === null || parsed.kind !== 'step' || parsed.round !== supersededRound) {
    return null;
  }
  return source;
}

/** Receipt findings map one-to-one onto the renderer's typed findings. */
function handoverFindingsOf(receipt: {
  readonly findings: readonly { readonly findingId: string; readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
    readonly summary: string; readonly filePath: string | null; readonly line: number | null }[];
}): HandoverFinding[] {
  return receipt.findings.map((finding) => ({
    findingId: finding.findingId,
    severity: finding.severity,
    summary: finding.summary,
    filePath: finding.filePath,
    line: finding.line,
  }));
}

/**
 * Filter findings by finding state and lane changed-path scope. Drops any
 * finding whose state is `out-of-scope`, and delegates the rest to the
 * domain scope partition.
 */
async function inScopeFindingsOf<T extends ReviewRequestFinding>(
  ctx: AdvanceStepContext,
  prior: AttemptRecord,
  headCommit: string,
  findings: readonly T[],
  changedPaths: readonly string[] | null,
): Promise<readonly T[]> {
  const active = findings.filter((finding) => finding.state !== 'out-of-scope');
  const tracked = await trackedPathsOf(ctx, prior, headCommit);
  return partitionFindingsByScope(active, changedPaths, prior.worktreePath, tracked).inScope;
}

/**
 * The exact tracked file paths at `headCommit`, read through the artifact
 * port. A finding may be dropped from scope only when its path is one of
 * them; an absent method, a null host, a throw or a null answer is null
 * (fail closed: every finding stays in scope). Never throws.
 */
async function trackedPathsOf(
  ctx: AdvanceStepContext,
  prior: AttemptRecord,
  headCommit: string,
): Promise<readonly string[] | null> {
  const host = conductedRunnerOf(prior);
  if (host === null) {
    return null;
  }
  try {
    return (await ctx.deps.artifactPort.readTrackedPaths?.(prior.worktreePath, headCommit, host)) ?? null;
  } catch {
    return null;
  }
}

/**
 * AR1/MX7: the receipt behind one candidate review result — by the intent's
 * minted request id first, and when that yields nothing, by kind at the
 * prior's collected head. Null without a receipt; the walk continues.
 */
async function candidateReceiptOf(
  ctx: AdvanceStepContext,
  prior: AttemptRecord,
  candidate: { readonly key: string; readonly step: ReviewKind },
  attemptRecords: readonly (AttemptRecord | null)[] = [prior],
): Promise<{ readonly findings: readonly ReviewRequestFinding[]; readonly verdict: string } | null> {
  const reviewRequest = ctx.deps.reviewRequest;
  if (reviewRequest === undefined || prior.artifacts === null) {
    return null;
  }
  const headCommit = prior.artifacts.headCommit;
  // The exact receipt id first, under every same-head owner, newest first.
  const requestId = await intentMintedIdOf(ctx, candidate.key);
  if (requestId !== null) {
    for (const owner of sameHeadAttemptsOf(prior, attemptRecords)) {
      try {
        const found = await reviewRequest.findReviewReceipt({ attemptId: owner.id, requestId, candidateHeadSha: headCommit });
        if (found.outcome === 'found') {
          return found.receipt;
        }
      } catch {
        // Try the next owner, then the kind lookup at the head.
      }
    }
  }
  // The kind fallback runs for the prior only, as it always did: it can return
  // a superseded review, which must never be attributed to a newer candidate.
  try {
    const latest = await reviewRequest.findLatestReceiptOfKind({
      attemptId: prior.id,
      candidateHeadSha: headCommit,
      kind: candidate.step,
    });
    if (latest.outcome === 'found') {
      return latest.receipt;
    }
  } catch {
    // Skip this candidate; the walk continues.
  }
  return null;
}

/**
 * The prior and the contiguous run of attempts before it that collected the
 * same head, newest first. A fix attempt that adds no commit leaves the head
 * unchanged, so the review of that head is filed under the attempt that was
 * latest when it was requested, not under the newest prior. Attempts newer
 * than the prior, or separated from it by a different head (X, Y, X), are
 * never owners; an attempt without artifacts has no head and is skipped, and an
 * attempt whose record is missing (unknown head) breaks the chain.
 */
function sameHeadAttemptsOf(
  prior: AttemptRecord,
  attemptRecords: readonly (AttemptRecord | null)[],
): readonly AttemptRecord[] {
  if (prior.artifacts === null) {
    return [prior];
  }
  const head = prior.artifacts.headCommit;
  const priorIndex = attemptRecords.findIndex((record) => record !== null && record.id === prior.id);
  const owners: AttemptRecord[] = [prior];
  for (let index = priorIndex - 1; priorIndex > 0 && index >= 0; index -= 1) {
    const earlier = attemptRecords[index];
    if (earlier === null || earlier === undefined) {
      // An attempt whose record cannot be found has an unknown head: a chain break.
      break;
    }
    if (earlier.artifacts === null) {
      continue;
    }
    if (earlier.artifacts.headCommit !== head) {
      break;
    }
    owners.push(earlier);
  }
  return owners;
}

/**
 * A frozen manifest's required field is present when a string is non-empty,
 * a number is a positive safe integer, or an array or object is non-null.
 */
function isPresentBriefManifestField(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0;
  }
  if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
    return true;
  }
  return false;
}

/**
 * Rebuild the brief-package request of a fix round from the prior attempt's
 * frozen manifest (KF-6). The manifest of a conducted run carries every
 * required request field except `contextDecisions` and `attemptId` /
 * `worktreePath`, which the fix round supplies; null when the manifest lacks
 * a required field, so the act refuses `prepare-refused`.
 */
function briefRequestFromManifest(input: {
  readonly manifest: Record<string, unknown>;
  readonly fixAttemptId: string;
  readonly worktreePath: string;
  readonly proseMarkdown: string;
  /** The prior attempt's runner block, so the placement runs on the reserved host (KF-9). */
  readonly recordedHost: AttemptRunnerRecord | null;
}): PrepareBriefPackageUseCaseRequest | null {
  const manifest = input.manifest;
  const requiredFields = [
    'workOrderId', 'projectId', 'taskId', 'laneId', 'repository', 'baseCommit', 'policyRevision',
    'modelAssignment', 'independentReviewer', 'ownedPaths', 'allowedPathPrefixes', 'permissions',
    'acceptanceChecks', 'acceptanceSpec', 'stepLimit', 'timeLimitSeconds', 'resourceBounds',
    'expectedArtifacts', 'ownerDecisionReferences',
  ] as const;
  if (requiredFields.some((field) => !isPresentBriefManifestField(manifest[field]))) {
    return null;
  }
  const modelAssignment = manifest.modelAssignment as PrepareBriefPackageUseCaseRequest['modelAssignment'];
  return {
    workOrderId: manifest.workOrderId as string,
    projectId: manifest.projectId as string,
    taskId: manifest.taskId as string,
    laneId: manifest.laneId as string,
    repository: manifest.repository as string,
    baseCommit: manifest.baseCommit as string,
    policyRevision: manifest.policyRevision as string,
    modelAssignment,
    ...(manifest.seatPlan !== undefined ? { seatPlan: manifest.seatPlan as PrepareBriefPackageUseCaseRequest['seatPlan'] } : {}),
    independentReviewer: manifest.independentReviewer as string,
    ownedPaths: manifest.ownedPaths as string[],
    allowedPathPrefixes: manifest.allowedPathPrefixes as string[],
    permissions: manifest.permissions as string[],
    acceptanceChecks: manifest.acceptanceChecks as string[],
    acceptanceSpec: manifest.acceptanceSpec as PrepareBriefPackageUseCaseRequest['acceptanceSpec'],
    stepLimit: manifest.stepLimit as number,
    timeLimitSeconds: manifest.timeLimitSeconds as number,
    resourceBounds: manifest.resourceBounds as Readonly<Record<string, string>>,
    expectedArtifacts: manifest.expectedArtifacts as string[],
    ownerDecisionReferences: manifest.ownerDecisionReferences as string[],
    ...(manifest.prNotes !== undefined ? { prNotes: manifest.prNotes as PrepareBriefPackageUseCaseRequest['prNotes'] } : {}),
    contextDecisions: [],
    attemptId: input.fixAttemptId,
    worktreePath: input.worktreePath,
    proseMarkdown: input.proseMarkdown,
    recordedHost: input.recordedHost,
  };
}

/** The refusal builder `performPrepare` hands to the fix prepare, as-is. */
type FixPrepareRefuse = (
  reasonCode: LaneRunResultReasonCode,
  detail?: string | null,
) => Promise<AdvanceLaneRunResult>;

/** The request pieces every fix-prepare step reads. */
interface FixPrepareShared {
  readonly ctx: AdvanceStepContext;
  readonly record: LaneRunRecord;
  readonly gathered: GatheredLaneRunFacts;
  readonly decision: ActDecision;
  readonly request: AdvanceLaneRunRequest;
  readonly refuse: FixPrepareRefuse;
}

/** The prepare ports the wiring step proved present. */
interface FixPreparePorts {
  readonly fixPort: NonNullable<AdvanceStepContext['deps']['prepareFixAttempt']>;
  readonly prepareBrief: NonNullable<AdvanceStepContext['deps']['prepareBrief']>;
  readonly reviewRequest: NonNullable<AdvanceStepContext['deps']['reviewRequest']>;
}

/** The shared request pieces plus the wiring the first step established. */
type FixPrepareWired = FixPrepareShared & { readonly ports: FixPreparePorts };

/**
 * One fix-prepare step's outcome: `refused` carries the early return the
 * step produced, `ok` carries the step's values forward (`value` absent when
 * the step only guards). This is the one convention every step helper uses.
 */
type FixPrepareStepOutcome<T> =
  | { readonly status: 'refused'; readonly result: AdvanceLaneRunResult }
  | { readonly status: 'ok'; readonly value: T };

/** The prior as the fix-prepare steps read it: its artifacts are proven present. */
type ArtifactBearingAttempt = AttemptRecord & { readonly artifacts: NonNullable<AttemptRecord['artifacts']> };

function isArtifactBearing(attempt: AttemptRecord): attempt is ArtifactBearingAttempt {
  return attempt.artifacts !== null;
}

/** The values the early steps establish before any brief material is read. */
interface FixPrepareContext {
  readonly round: 1 | 2;
  readonly prior: AttemptRecord;
  readonly head: string;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly failure: FixingSource;
  /** The lane's changed paths at the prior's head, read once per prepare on first use; null when unknown. */
  readonly changedPaths: () => Promise<readonly string[] | null>;
}

/** The prior's digest-verified brief read. */
interface FixReadBrief {
  readonly prose: string;
  readonly manifestRaw: string;
  readonly recordedHost: AttemptRunnerRecord;
}

/** The verified manifest and the cancelled handover it may be (KF-28). */
interface FixVerifiedManifest {
  readonly manifest: Record<string, unknown>;
  readonly trustedHandover: AttemptRecord | null;
}

/** One failed gate check: name, verdict and exit code only — never a detail. */
interface FixGatePredicate {
  readonly name: string;
  readonly verdict: 'fail' | 'unknown';
  readonly exitCode: number | null;
  /**
   * GD2: the archived failed output tail, read back through the evidence
   * archive. Absent when no archive is wired, the reference is missing or the
   * read fails — the predicate still hands over with name and exit code.
   */
  readonly outputTail?: string;
}

/** Step 1: the prepare ports must all be wired before anything runs. */
function fixPrepareWiringStep(shared: FixPrepareShared): FixPrepareStepOutcome<FixPreparePorts> {
  const deps = shared.ctx.deps;
  if (deps.prepareFixAttempt === undefined || deps.reviewRequest === undefined || deps.prepareBrief === undefined) {
    return { status: 'refused', result: { outcome: 'not-wired', step: shared.decision.step } };
  }
  return {
    status: 'ok',
    value: { fixPort: deps.prepareFixAttempt, prepareBrief: deps.prepareBrief, reviewRequest: deps.reviewRequest },
  };
}

/**
 * Step 2: a spent key parks the run for the owner before anything is
 * written (KF-9).
 */
async function fixPrepareSpentKeyStep(shared: FixPrepareWired): Promise<FixPrepareStepOutcome<void>> {
  const keyEntries = await shared.ctx.deps.runJournal.listForKey(shared.decision.key);
  if (keyEntries.some((entry) => entry.kind === 'intent')) {
    return {
      status: 'refused',
      result: await performPark(
        shared.ctx,
        shared.record,
        'step-refused',
        'prepare',
        shared.gathered.facts.state,
        shared.request,
      ),
    };
  }
  return { status: 'ok', value: undefined };
}

/**
 * Steps 3–6: the fix round (1 or 2), the prior attempt WITH artifacts
 * (KF-17), its collected head and the failure that sent the run fixing.
 */
async function fixPreparePriorSourceStep(shared: FixPrepareWired): Promise<FixPrepareStepOutcome<FixPrepareContext>> {
  if (shared.decision.round !== 1 && shared.decision.round !== 2) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-round-out-of-range') };
  }
  const round: 1 | 2 = shared.decision.round === 1 ? 1 : 2;
  // The prior is the latest attempt WITH artifacts: a cancelled fix attempt
  // (never dispatched) is skipped, so after a refused fix dispatch the
  // recovered round prepares from the collected prior in the same round
  // (KF-17).
  let prior: AttemptRecord | null = null;
  for (let index = shared.gathered.attemptRecords.length - 1; index >= 0; index -= 1) {
    const candidate = shared.gathered.attemptRecords[index];
    if (candidate !== null && candidate.artifacts !== null) {
      prior = candidate;
      break;
    }
  }
  if (prior === null) {
    prior = await normalizedRoundZeroPriorOf(shared);
  }
  if (prior === null) {
    return { status: 'refused', result: await shared.refuse('no-frozen-brief') };
  }
  const head = head12Of(prior.artifacts !== null ? prior.artifacts.headCommit : prior.baseCommit);
  if (head === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-head') };
  }
  // Hostile input: awaiting a revoked Proxy listing reads its `then` and
  // throws; any throw from the listing or the walk refuses, never escapes.
  let failure: FixingSource | null;
  let entries: Awaited<ReturnType<typeof shared.ctx.deps.runJournal.listForRun>> = [];
  try {
    entries = await shared.ctx.deps.runJournal.listForRun(shared.record.runId);
    failure = fixingFailureSourceOf(entries, shared.record.runId);
  } catch {
    failure = null;
  }
  if (failure === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-failure-source') };
  }
  const { ctx, gathered } = shared;
  const source = prior;
  let read: Promise<readonly string[] | null> | null = null;
  const changedPaths = (): Promise<readonly string[] | null> => {
    read ??= isArtifactBearing(source) ? changedPathsOf(ctx, gathered, source, source.artifacts.headCommit) : Promise.resolve(null);
    return read;
  };
  return { status: 'ok', value: { round, prior, head, entries, failure, changedPaths } };
}

/**
 * The round-0 prior of a normalized first-pass collect refusal: its attempt has no artifacts, but its worktree
 * was normalized, so the refusal is the handover source. Null unless the run's failure is such a refusal.
 */
async function normalizedRoundZeroPriorOf(shared: FixPrepareWired): Promise<AttemptRecord | null> {
  let failure: FixingSource | null = null;
  let entries: Awaited<ReturnType<typeof shared.ctx.deps.runJournal.listForRun>> = [];
  try {
    entries = await shared.ctx.deps.runJournal.listForRun(shared.record.runId);
    failure = fixingFailureSourceOf(entries, shared.record.runId);
  } catch {
    return null;
  }
  if (
    failure === null ||
    failure.source !== 'gate' ||
    typeof failure.reasonCode !== 'string' ||
    !NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(failure.reasonCode)
  ) {
    return null;
  }
  for (let index = shared.gathered.attemptRecords.length - 1; index >= 0; index -= 1) {
    const candidate = shared.gathered.attemptRecords[index];
    if (
      candidate !== null &&
      candidate.state === 'ended' &&
      hasNormalizedCollectRefusal(entries, shared.record.runId, index + 1)
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Step 7: the review findings that drive the fix round, scope-checked.
 * `changedPathsOf` is awaited before the branch — for every review source,
 * in every branch (KF-33a/KF-33b2).
 */
async function fixPrepareReviewFindingsStep(
  shared: FixPrepareWired,
  context: FixPrepareContext,
): Promise<FixPrepareStepOutcome<readonly HandoverFinding[]>> {
  if (context.failure.source !== 'review' || !isArtifactBearing(context.prior)) {
    return { status: 'ok', value: [] };
  }
  const changed = await context.changedPaths();
  if (context.failure.preMerge === true) {
    return preMergeReviewFindings(shared, context.prior, context.entries, changed);
  }
  if (context.failure.acceptHead12 !== null) {
    return acceptHeadReviewFindings(shared, context.prior, context.entries, context.failure.acceptHead12, changed);
  }
  if (context.failure.key !== null) {
    return keyedReviewFindings(shared, context.prior, context.entries, context.failure.key, changed);
  }
  return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-failure-source') };
}

/**
 * The attempt the failed merge hold read its receipt under: the newest same-head attempt that was not
 * prepared after the failure. A fix attempt that added no commit is newer than the failure it answers and
 * holds no receipt of it. Null when the failure belongs to another head. Cost: one walk of the journal tail.
 */
function preMergeHoldOwnerOf(
  shared: FixPrepareWired,
  prior: ArtifactBearingAttempt,
  entries: readonly LaneRunJournalEntryRecord[],
): AttemptRecord | null {
  const preparedLater = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const parsed = parseLaneRunKey(entry.key);
    if (entry.runId !== shared.record.runId || parsed === null || parsed.kind !== 'step') {
      continue;
    }
    if (entry.kind === 'result' && entry.outcome !== 'ambiguous' && isPreMergeFixingEntry(parsed.step, entry.reasonCode)) {
      break;
    }
    if (entry.kind === 'intent' && parsed.step === 'prepare' && entry.mintedId !== null) {
      preparedLater.add(entry.mintedId);
    }
  }
  return sameHeadAttemptsOf(prior, shared.gathered.attemptRecords).find((attempt) => !preparedLater.has(attempt.id)) ?? null;
}

/**
 * The in-scope blocking findings of the latest pre-merge receipt at the prior's exact head: the receipt
 * the merge hold failed on, whether the conductor requested it or an operator recorded it. An outside
 * minor-only fail hands over its minor and nit findings instead, all of them when no minor is in scope. Without a
 * failed receipt there is nothing to hand over, so the prepare refuses rather than spend a round on a
 * brief that names no finding; only the escalation round goes on, with the findings its park carried.
 */
async function preMergeReviewFindings(
  shared: FixPrepareWired,
  prior: ArtifactBearingAttempt,
  entries: readonly LaneRunJournalEntryRecord[],
  changed: readonly string[] | null,
): Promise<FixPrepareStepOutcome<readonly HandoverFinding[]>> {
  const headCommit = prior.artifacts.headCommit;
  const owner = preMergeHoldOwnerOf(shared, prior, entries);
  let found: FindLatestReceiptOfKindResult = { outcome: 'not-found' };
  if (owner !== null) {
    try {
      found = await shared.ports.reviewRequest.findLatestReceiptOfKind({
        attemptId: owner.id,
        candidateHeadSha: headCommit,
        kind: 'pre-merge',
      });
    } catch {
      found = { outcome: 'unavailable', reason: 'unreadable' };
    }
  }
  const outsideMinor = found.outcome === 'found' && isOutsideMinorPreMergeFail(found.receipt, shared.record.runId, entries);
  if (found.outcome !== 'found' || (!outsideMinor && decideConductorReviewOutcome(found.receipt).outcome !== 'failed')) {
    if (escalationParkFindingsOf(shared).length > 0) {
      return { status: 'ok', value: [] };
    }
    const detail = found.outcome === 'unavailable' ? 'prepare-review-receipt-unavailable' : 'prepare-no-review-findings';
    return { status: 'refused', result: await shared.refuse('prepare-refused', detail) };
  }
  const toFix = found.receipt.findings.filter(
    (finding) => outsideMinor || finding.severity === 'blocker' || finding.severity === 'major',
  );
  let inScope = await inScopeFindingsOf(shared.ctx, prior, headCommit, toFix, changed);
  // An outside fail asked for this round: when the changed-path scope leaves nothing, hand over what was
  // recorded rather than park a run whose findings never blocked.
  if (outsideMinor && !inScope.some((finding) => finding.severity === 'minor')) {
    inScope = toFix.filter((finding) => finding.state !== 'out-of-scope');
  }
  if (inScope.length === 0) {
    return { status: 'refused', result: await shared.refuse('no-in-scope-findings') };
  }
  return { status: 'ok', value: handoverFindingsOf({ findings: inScope }) };
}

/**
 * AR1/MX7: the rejection's review source is receipt-driven. Walk the run's
 * final review results at the rejected head, latest first, and take the
 * newest candidate whose receipt is found and has at least one finding
 * (including a GB1 review-passed with minor-only-findings). If that
 * receipt's findings are all out of scope, refuse no-in-scope-findings and
 * do not continue to older candidates.
 */
async function acceptHeadReviewFindings(
  shared: FixPrepareWired,
  prior: AttemptRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  acceptHead12: string,
  changed: readonly string[] | null,
): Promise<FixPrepareStepOutcome<readonly HandoverFinding[]>> {
  // Receipt summaries carry no finding disposition, so without the lane's
  // changed paths an out-of-scope finding would look in scope and could be
  // handed over: this walk fails closed instead (unlike the keyed path).
  if (changed === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-scope-unavailable') };
  }
  let inScope: readonly ReviewRequestFinding[] | null = null;
  for (const candidate of reviewResultKeysAtHead(entries, shared.record.runId, acceptHead12)) {
    // RV3: only `review-failed` results (an unresolved blocking finding) are
    // fix sources; a minor-only `review-passed` result never sends a fix
    // round, so its key is skipped before its receipt is even read.
    if (candidate.reasonCode !== 'review-failed') {
      continue;
    }
    const found = await candidateReceiptOf(shared.ctx, prior, candidate, shared.gathered.attemptRecords);
    if (found === null || found.findings.length === 0) {
      continue;
    }
    // Only blocking findings populate the fix round; minors are carried, never
    // fixed here.
    const blocking = found.findings.filter(
      (finding) => finding.severity === 'blocker' || finding.severity === 'major',
    );
    if (blocking.length === 0) {
      continue;
    }
    const candidateInScope = await inScopeFindingsOf(shared.ctx, prior, prior.artifacts?.headCommit ?? '', blocking, changed);
    if (candidateInScope.length > 0) {
      inScope = candidateInScope;
      break;
    }
    // The newest FAILED receipt decides: with no in-scope blocking finding,
    // refuse rather than reach back to an older one.
    if (found.verdict === 'failed') {
      return { status: 'refused', result: await shared.refuse('no-in-scope-findings') };
    }
  }
  if (inScope === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-review-findings') };
  }
  return { status: 'ok', value: handoverFindingsOf({ findings: inScope }) };
}

/**
 * The in-scope blocking findings of the review kind other than `step`, when its latest result at the
 * prior's exact head is a failure too. A missing, unread or passed review, or one of another head, adds
 * nothing: the next review of the head still finds what is left out here.
 */
async function otherFailedReviewFindings(
  shared: FixPrepareWired,
  prior: ArtifactBearingAttempt,
  entries: readonly LaneRunJournalEntryRecord[],
  step: ReviewKind,
  changed: readonly string[] | null,
): Promise<readonly ReviewRequestFinding[]> {
  const head12 = head12Of(prior.artifacts.headCommit);
  if (head12 === null) {
    return [];
  }
  const other = reviewResultKeysAtHead(entries, shared.record.runId, head12).find((candidate) => candidate.step !== step);
  if (other === undefined || other.reasonCode !== 'review-failed') {
    return [];
  }
  const receipt = await candidateReceiptOf(shared.ctx, prior, other, shared.gathered.attemptRecords);
  const blocking = (receipt?.findings ?? []).filter(
    (finding) => finding.severity === 'blocker' || finding.severity === 'major',
  );
  return inScopeFindingsOf(shared.ctx, prior, prior.artifacts.headCommit, blocking, changed);
}

/**
 * The keyed review source: the receipt behind the failure's minted request id, and the other review
 * kind's findings when it failed at the same head too.
 */
async function keyedReviewFindings(
  shared: FixPrepareWired,
  prior: ArtifactBearingAttempt,
  entries: readonly LaneRunJournalEntryRecord[],
  failureKey: string,
  changed: readonly string[] | null,
): Promise<FixPrepareStepOutcome<readonly HandoverFinding[]>> {
  const requestId = await intentMintedIdOf(shared.ctx, failureKey);
  if (requestId === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-review-request') };
  }
  let found: FindReviewReceiptResult = { outcome: 'unavailable', reason: 'unreadable' };
  for (const owner of sameHeadAttemptsOf(prior, shared.gathered.attemptRecords)) {
    try {
      found = await shared.ports.reviewRequest.findReviewReceipt({
        attemptId: owner.id,
        requestId,
        candidateHeadSha: prior.artifacts.headCommit,
      });
    } catch {
      found = { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (found.outcome === 'found') {
      break;
    }
  }
  if (found.outcome !== 'found') {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-review-receipt-unavailable') };
  }
  // RV3: only the receipt's blocking findings populate the fix round.
  const blocking = found.receipt.findings.filter(
    (finding) => finding.severity === 'blocker' || finding.severity === 'major',
  );
  const inScope = await inScopeFindingsOf(shared.ctx, prior, prior.artifacts.headCommit, blocking, changed);
  const parsed = parseLaneRunKey(failureKey);
  const step = parsed !== null && parsed.kind === 'step' && parsed.step === 'brief-check' ? 'brief-check' : 'code-review';
  const others = await otherFailedReviewFindings(shared, prior, entries, step, changed);
  if (blocking.length > 0 && inScope.length === 0 && others.length === 0) {
    return { status: 'refused', result: await shared.refuse('no-in-scope-findings') };
  }
  return { status: 'ok', value: handoverFindingsOf({ findings: [...inScope, ...others] }) };
}

/**
 * Steps 9–10: the prior's frozen brief package must exist and name a
 * recorded host, then its prose and manifest are read ONCE through that
 * host (KF-21b). Any missing, unreadable or throwing read refuses.
 */
async function fixReadPriorBriefStep(
  shared: FixPrepareWired,
  prior: AttemptRecord,
): Promise<FixPrepareStepOutcome<FixReadBrief>> {
  if (prior.briefPackagePath === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-brief-package') };
  }
  const recordedHost = conductedRunnerOf(prior);
  if (recordedHost === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-recorded-host') };
  }
  let prose: string | null | undefined;
  let manifestRaw: string | null | undefined;
  try {
    prose = await shared.ctx.deps.artifactPort.readBriefFile?.(prior.worktreePath, '.lane/brief.md', recordedHost);
    manifestRaw = await shared.ctx.deps.artifactPort.readBriefManifest?.(
      prior.worktreePath,
      prior.briefPackagePath.replace(/\.md$/, '-manifest.json'),
      recordedHost,
    );
  } catch {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-brief-read-failed') };
  }
  if (typeof prose !== 'string' || typeof manifestRaw !== 'string') {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-brief-unreadable') };
  }
  return { status: 'ok', value: { prose, manifestRaw, recordedHost } };
}

/**
 * Whether the latest final collect result of the given attempt ordinal is a
 * normalized refusal. Pure; never throws.
 */
function hasNormalizedCollectRefusal(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  attemptOrdinal: number,
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind !== 'result' || entry.outcome === 'ambiguous' || entry.outcome === 'uncertain' || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'collect' || parsed.attemptOrdinal !== attemptOrdinal) {
      continue;
    }
    return entry.outcome === 'refused' &&
      typeof entry.reasonCode === 'string' &&
      NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(entry.reasonCode);
  }
  return false;
}

/**
 * A cancelled fix attempt whose `priorAttemptId` names the prior and whose
 * `briefDigest` matches the on-disk digest: the handover that attempt
 * placed over the prior's brief (KF-28). A fix attempt whose collect was
 * normalized-refused keeps its handover on disk too, so it is trusted the
 * same way. Null when there is none.
 */
function cancelledHandoverOf(
  attemptRecords: readonly (AttemptRecord | null)[],
  priorId: string,
  onDiskDigest: string,
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): AttemptRecord | null {
  for (let index = attemptRecords.length - 1; index >= 0; index -= 1) {
    const candidate = attemptRecords[index];
    if (
      candidate !== null &&
      candidate.kind === 'fix' &&
      candidate.priorAttemptId === priorId &&
      onDiskDigest === candidate.briefDigest &&
      (candidate.state === 'cancelled' ||
        (candidate.state === 'ended' && candidate.artifacts === null && hasNormalizedCollectRefusal(entries, runId, index + 1)))
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Step 11: digest trust (KF-28) and step 12: the manifest parse. The
 * on-disk digest is trusted when it equals the prior's recorded digest, or
 * the `briefDigest` of a cancelled fix attempt in this run whose
 * `priorAttemptId` names the prior. Anything else is untrusted lane text
 * and refuses; the manifest must parse to an object.
 */
async function fixVerifyManifestStep(
  shared: FixPrepareWired,
  gathered: GatheredLaneRunFacts,
  prior: AttemptRecord,
  prose: string,
  manifestRaw: string,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<FixPrepareStepOutcome<FixVerifiedManifest>> {
  const compute = shared.ctx.deps.computeDigest ?? simpleDeterministicHexDigest;
  let trustedHandover: AttemptRecord | null = null;
  const onDiskDigest = compute(prose + '\n' + manifestRaw);
  if (onDiskDigest !== prior.briefDigest) {
    trustedHandover = cancelledHandoverOf(gathered.attemptRecords, prior.id, onDiskDigest, entries, shared.record.runId);
    if (trustedHandover === null) {
      return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-brief-digest-mismatch') };
    }
  }
  try {
    const parsed: unknown = JSON.parse(manifestRaw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-manifest-unreadable') };
    }
    return { status: 'ok', value: { manifest: parsed as Record<string, unknown>, trustedHandover } };
  } catch {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-manifest-unreadable') };
  }
}

/** The most unowned failing files one handover names, so the list stays well inside the brief's size cap. */
const MAX_HANDOVER_UNOWNED_FILES = 100;

/** What the gate's stored results contribute to the handover. */
interface FixGateFacts {
  readonly predicates: readonly FixGatePredicate[];
  /** Every failing file the failed commands named, owned or not. */
  readonly failingFiles: readonly string[];
  readonly unownedFailingFiles: readonly string[];
  readonly diffRefusalPaths: readonly string[];
}

type NonPassingGatePredicates = ReturnType<typeof nonPassingGatePredicatesOf>;

/** The manifest's owned paths; an absent or malformed list reads as none. */
function manifestOwnedPathsOf(manifest: Record<string, unknown>): readonly string[] {
  const declared: unknown = manifest.ownedPaths;
  return Array.isArray(declared) && declared.every((path): path is string => typeof path === 'string') ? declared : [];
}

/**
 * The failing files outside the manifest's owned paths. An absent, empty or
 * malformed owned list fails closed: every file is unowned. A file the brief
 * cannot name is left out rather than refusing the prepare.
 */
function unownedFailingFilesOf(
  predicates: NonPassingGatePredicates,
  manifest: Record<string, unknown>,
): readonly string[] {
  const ownedPaths = manifestOwnedPathsOf(manifest);
  const files = new Set<string>();
  for (const predicate of predicates) {
    for (const file of predicate.failingFiles ?? []) {
      if (!isOwnedPath(file, ownedPaths) && isRenderableHandoverPath(file)) {
        files.add(file);
      }
    }
  }
  return [...files].slice(0, MAX_HANDOVER_UNOWNED_FILES);
}

/** The paths the stored diff check refused; none without a Proxy detector or a parseable refusal. */
function diffRefusalPathsOf(
  predicates: NonPassingGatePredicates,
  isProxy: AdvanceStepContext['deps']['isProxy'],
): readonly string[] {
  if (isProxy === undefined) {
    return [];
  }
  const diffChecks = predicates
    .filter((predicate) => predicate.kind === 'diff-check')
    .map(({ name, kind, verdict, detail }) => ({ name, kind, verdict, detail: detail ?? '' }));
  const refusal = diffCheckRefusalOf(diffChecks, isProxy);
  return (refusal?.findings ?? []).map((finding) => finding.path).filter(isRenderableHandoverPath);
}

/**
 * Step 13: the prior's failed gate checks, in their recorded order, verdict
 * and exit code only — never their `detail`. A `gate-failed` with no usable
 * failed check refuses rather than handing the lane a bare reason code.
 *
 * GD2: when the failure is the gate and the evidence archive is wired, each
 * predicate that journalled an `outputEvidenceRef` has its archived tail read
 * back (cost bound: one read per predicate) inside a try/catch; a non-empty
 * string is handed to the handover render as `outputTail`. An absent archive,
 * a `null`/non-string read or a throw omit the tail — the predicate name and
 * exit code still hand over.
 */
async function fixPrepareGatePredicatesStep(
  shared: FixPrepareWired,
  prior: AttemptRecord,
  failure: FixingSource,
  manifest: Record<string, unknown>,
): Promise<FixPrepareStepOutcome<FixGateFacts>> {
  if (failure.source !== 'gate' || !isArtifactBearing(prior)) {
    return { status: 'ok', value: { predicates: [], failingFiles: [], unownedFailingFiles: [], diffRefusalPaths: [] } };
  }
  let journalEntries: Parameters<typeof nonPassingGatePredicatesOf>[0];
  try {
    journalEntries = await shared.ctx.deps.executionJournal.listJournalEntriesForAttempt(prior.id);
  } catch {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-gate-journal-unreadable') };
  }
  const archive = shared.ctx.deps.evidenceArchive;
  const nonPassing = nonPassingGatePredicatesOf(journalEntries, prior.id, prior.artifacts.headCommit);
  const gatePredicates = nonPassing.map(
    async ({ name, verdict, exitCode, outputEvidenceRef }) => {
      if (archive === undefined || typeof outputEvidenceRef !== 'string') {
        return { name, verdict, exitCode } satisfies FixGatePredicate;
      }
      try {
        const tail = await archive.readArchivedEvidence(outputEvidenceRef);
        if (typeof tail === 'string' && tail.length > 0) {
          return { name, verdict, exitCode, outputTail: tail } satisfies FixGatePredicate;
        }
      } catch {
        // An unreadable archive omits the tail; the handover still prepares.
      }
      return { name, verdict, exitCode } satisfies FixGatePredicate;
    },
  );
  const resolved: FixGatePredicate[] = [];
  for (const predicate of gatePredicates) {
    resolved.push(await predicate);
  }
  if (failure.reasonCode === 'gate-failed' && resolved.length === 0) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-gate-checks') };
  }
  return {
    status: 'ok',
    value: {
      predicates: resolved,
      failingFiles: nonPassing.flatMap((predicate) => predicate.failingFiles ?? []),
      unownedFailingFiles: unownedFailingFilesOf(nonPassing, manifest),
      diffRefusalPaths: diffRefusalPathsOf(nonPassing, shared.ctx.deps.isProxy),
    },
  };
}

/**
 * KS6: a gate failure's fix brief also carries the in-scope findings of the
 * review receipts already recorded at the failed head (the brief-check and
 * code-review that ran beside the gate). The changed set is read once, the
 * run's review keys at the head — final results and pending intents whose
 * receipt may already be recorded — are walked latest first, and the walk
 * stops at the first candidate whose receipt carries at least one in-scope
 * finding. When the other review kind failed at the same head too, its blocking
 * findings join. No new refusals: a missing or unreadable receipt, a receipt with
 * no findings or a receipt whose findings are all out of scope simply adds
 * nothing — the gate's own deltas still make the brief.
 */
async function fixPrepareGateReviewFindingsStep(
  shared: FixPrepareWired,
  context: FixPrepareContext,
): Promise<FixPrepareStepOutcome<readonly HandoverFinding[]>> {
  if (context.failure.source !== 'gate' || !isArtifactBearing(context.prior)) {
    return { status: 'ok', value: [] };
  }
  const changed = await context.changedPaths();
  for (const candidate of reviewKeysAtHead(context.entries, shared.record.runId, context.head)) {
    const found = await candidateReceiptOf(shared.ctx, context.prior, candidate, shared.gathered.attemptRecords);
    if (found === null) {
      continue;
    }
    const inScope = await inScopeFindingsOf(shared.ctx, context.prior, context.prior.artifacts.headCommit, found.findings, changed);
    if (inScope.length > 0) {
      const others = await otherFailedReviewFindings(shared, context.prior, context.entries, candidate.step, changed);
      return { status: 'ok', value: handoverFindingsOf({ findings: [...inScope, ...others] }) };
    }
  }
  return { status: 'ok', value: [] };
}

/**
 * CB41: the CI-fix round's brief lists the forge's quality issues (rule, file, line, message) read at the
 * failed head through `CiFailureDetailsPort`. Bounded, screened text that is rendered as data and never
 * executed. Only the CI-fix round reads the forge; an unwired port, a throw or an empty list adds nothing,
 * and the brief keeps its bare `ci-failed` fix.
 */
async function fixPrepareCiIssuesStep(
  shared: FixPrepareWired,
  context: FixPrepareContext,
): Promise<readonly HandoverFinding[]> {
  const port = shared.ctx.deps.ciFailureDetails;
  if (
    port === undefined ||
    shared.gathered.facts.ciFixRound !== true ||
    context.failure.reasonCode !== 'ci-failed' ||
    !isArtifactBearing(context.prior)
  ) {
    return [];
  }
  const headSha = context.prior.artifacts.headCommit;
  try {
    const details = await port.readHeadCiFailureDetails({ headSha });
    return details.headSha === headSha ? ciIssueFindingsOf(details.issues) : [];
  } catch {
    return [];
  }
}

/**
 * Step 14: the frozen acceptance spec's argv, trusted only through the
 * value object; an invalid spec refuses the prepare. The fix lane is told the
 * fast commands and the unit's own test files only (`fixProofCommandsOf`); the
 * frozen spec, and so the gate, keeps the whole list. When no test of the unit
 * can be named, the lane is told the whole list too.
 */
async function fixPrepareProofCommandsStep(
  shared: FixPrepareWired,
  context: FixPrepareContext,
  manifest: Record<string, unknown>,
  gate: FixGateFacts,
  findings: readonly HandoverFinding[],
): Promise<FixPrepareStepOutcome<FixProofCommands>> {
  // The shell-test-runner opt-in is re-resolved from the stored profile of the run's work order, never the manifest.
  const fixWorkOrder = await shared.ctx.deps.workOrderRepo?.findWorkOrderById(shared.record.workOrderId);
  const shellTestRunner = await resolveShellTestRunner(shared.ctx.deps.profileRead, fixWorkOrder?.projectId);
  const spec = AcceptanceSpec.create(manifest.acceptanceSpec, { shellTestRunner });
  if (!spec.success || spec.value === undefined) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-acceptance-spec-invalid') };
  }
  const head = context.prior.artifacts?.headCommit;
  return {
    status: 'ok',
    value: fixProofCommandsOf({
      commands: spec.value.getCommands().map((command) => command.argv),
      failingFiles: gate.failingFiles,
      findingFiles: findings.flatMap((finding) => (finding.filePath === null ? [] : [finding.filePath])),
      ownedPaths: manifestOwnedPathsOf(manifest),
      changedFiles: await context.changedPaths(),
      trackedFiles: head === undefined ? null : await trackedPathsOf(shared.ctx, context.prior, head),
      shellTestRunner,
    }),
  };
}

/**
 * Step 15: the original brief the handover renders. Round 1 carries the
 * prose verbatim; round 2 extracts the previous handover's original
 * section. KF-28: when the verified prose is a cancelled fix attempt's
 * handover, it is a handover too — the original brief is extracted from it
 * even though the prior itself is not a fix attempt.
 */
async function fixPrepareOriginalBriefStep(
  shared: FixPrepareWired,
  prior: AttemptRecord,
  prose: string,
  trustedHandover: AttemptRecord | null,
): Promise<FixPrepareStepOutcome<string>> {
  const originalBrief = trustedHandover === null && prior.kind !== 'fix' ? prose : originalBriefOf(prose);
  if (originalBrief === null) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-no-original-brief') };
  }
  return { status: 'ok', value: originalBrief };
}

/** The inputs of the handover render step. */
interface FixRenderInput {
  readonly prior: AttemptRecord;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly round: 1 | 2;
  readonly head: string;
  readonly failure: FixingSource;
  readonly findings: readonly HandoverFinding[];
  readonly gate: FixGateFacts;
  readonly proof: FixProofCommands;
  readonly originalBrief: string;
}

/**
 * PF1: the brief now refuses absolute finding paths, but a reviewer may spell
 * a changed file with the absolute worktree prefix (the scope rule already
 * normalises that spelling). Strip the prior attempt's worktree prefix before
 * rendering so such a finding still hands over — as the repository-relative
 * path — while every other absolute path refuses at the render.
 */
function relativeWorktreeFindingsOf(
  findings: readonly HandoverFinding[],
  worktreePath: string,
): readonly HandoverFinding[] {
  if (worktreePath === '' || !findings.some((finding) => finding.filePath?.startsWith(worktreePath + '/') === true)) {
    return findings;
  }
  return findings.map((finding) => {
    if (finding.filePath === null || !finding.filePath.startsWith(worktreePath + '/')) {
      return finding;
    }
    return { ...finding, filePath: finding.filePath.slice(worktreePath.length + 1) };
  });
}

/**
 * Steps 16–17: the handover note flag (GB3a) and the rendered brief
 * (KF-5b). A brief that does not render, or renders no numbered fix,
 * refuses.
 */
async function fixRenderHandoverStep(
  shared: FixPrepareWired,
  input: FixRenderInput,
): Promise<FixPrepareStepOutcome<{ readonly briefText: string; readonly numberedFixes: readonly string[] }>> {
  // The run's recorded branch wins (KF-5b); old records without it fall back
  // to the prior worktree path's last segment (the conductor names
  // worktrees after their branch).
  const branchName = shared.record.branchName ?? input.prior.worktreePath.split('/').pop() ?? '';
  // GB3a: when the previous FIX seat left the worktree dirty (its last
  // dispatch refused with a dirty detail and the attempt was cancelled), the
  // next fix brief opens with the handover note: finish the work and commit.
  const latestAttempt = shared.gathered.latestAttempt;
  const handover =
    lastDispatchLeftDirtyWorktree(input.entries, shared.record.runId) &&
    latestAttempt !== null &&
    latestAttempt.kind === 'fix' &&
    latestAttempt.state === 'cancelled' &&
    latestAttempt.priorAttemptId === input.prior.id;
  const brief = renderHandoverBrief({
    runId: shared.record.runId,
    round: input.round,
    branchName,
    head12: input.head,
    source: input.failure.source === 'review' ? 'review' : 'gate',
    findings: input.findings,
    gateReasonCodes: input.failure.source === 'review' ? [] : [input.failure.reasonCode],
    gatePredicates: input.gate.predicates,
    unownedFailingFiles: input.gate.unownedFailingFiles,
    diffRefusalPaths: input.gate.diffRefusalPaths,
    isProxy: shared.ctx.deps.isProxy,
    proofCommands: input.proof.commands,
    suitesLeftToGate: input.proof.suitesLeftToGate,
    originalBrief: input.originalBrief,
    ...(handover ? { uncommittedHandover: true } : {}),
  } satisfies RenderHandoverBriefInput);
  if (!brief.ok) {
    // PF1: `nothing-to-fix` keeps its own token; any other render refusal
    // reports the real reason as `prepare-handover-<reason>` — built only
    // from the closed reason union, never from free text, so the path is
    // never echoed into the detail.
    const detail =
      brief.reason === 'nothing-to-fix'
        ? 'prepare-nothing-to-fix'
        : `prepare-handover-${brief.reason}`;
    return { status: 'refused', result: await shared.refuse('prepare-refused', detail) };
  }
  if (brief.numberedFixes.length === 0) {
    return { status: 'refused', result: await shared.refuse('prepare-refused', 'prepare-nothing-to-fix') };
  }
  return { status: 'ok', value: { briefText: brief.text, numberedFixes: brief.numberedFixes } };
}

/**
 * The findings the handover renders: the receipts' when there are any, else (escalation round only)
 * the park's bounded findings, so an escalated park prepares cleanly instead of refusing
 * `prepare-nothing-to-fix`.
 */
function receiptOrParkFindingsOf(
  shared: FixPrepareShared,
  receiptFindings: readonly HandoverFinding[],
): readonly HandoverFinding[] {
  return receiptFindings.length > 0 ? receiptFindings : escalationParkFindingsOf(shared);
}

/** The inputs of the dispatch step. */
interface FixDispatchInput {
  readonly prior: AttemptRecord;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly round: 1 | 2;
  readonly manifest: Record<string, unknown>;
  readonly recordedHost: AttemptRunnerRecord;
  readonly briefText: string;
  readonly numberedFixes: readonly string[];
}

/** R7b: the configured escalation seat id when this fix round is the escalation round, else undefined. */
function escalationSeatIdOf(shared: FixPrepareWired): string | undefined {
  if (shared.gathered.facts.seatEscalated !== true) {
    return undefined;
  }
  const seat = shared.ctx.deps.escalationSeat;
  const configured = typeof seat === 'string' ? seat.trim() : '';
  if (configured === '') {
    return undefined;
  }
  // R7b2a: the seat the escalation decision recorded must still be the configured one.
  const recorded = shared.record.seatEscalation?.seat;
  return recorded === undefined || recorded === configured ? configured : undefined;
}

/**
 * R7b2a: the park's bounded findings the escalation decision handed to the seat, as the renderer's
 * findings. Empty unless this is the escalation round and the record carries them. Pure, O(findings).
 */
function escalationParkFindingsOf(shared: FixPrepareShared): readonly HandoverFinding[] {
  if (shared.gathered.facts.seatEscalated !== true) {
    return [];
  }
  return (shared.record.seatEscalation?.findings ?? []).map((finding) => ({
    findingId: finding.findingId,
    severity: finding.severity,
    summary: finding.summary,
    filePath: finding.filePath,
    line: finding.line,
  }));
}

/** The seats the prepare request marks unhealthy: none for an escalation, which names its own seat. */
function unexpressibleFixSeatsField(
  shared: FixPrepareWired,
  escalationSeatId: string | undefined,
): Pick<PrepareFixAttemptRequest, 'unhealthySeatIds'> {
  const ids = shared.gathered.inexpressibleSeatIds ?? [];
  return escalationSeatId === undefined && ids.length > 0 ? { unhealthySeatIds: ids } : {};
}

/**
 * The prepare key is minted before the seat commit. When the committed seat is another one, journal a prepare intent and result under that seat's key: it places the attempt from here on.
 */
async function keyRecordedSeat(shared: FixPrepareWired, attempt: AttemptRecord): Promise<AdvanceStepRefusal | null> {
  const parsed = parseLaneRunKey(shared.decision.key);
  const selection = attempt.seatSelection;
  if (parsed === null || parsed.kind !== 'step' || selection?.ticket === undefined || selection.seatIndex === parsed.seatIndex) {
    return null;
  }
  const built = buildLaneRunStepKey({
    runId: parsed.runId,
    round: parsed.round,
    step: 'prepare',
    seatIndex: selection.seatIndex,
    attemptOrdinal: parsed.attemptOrdinal,
    head12: null,
    retry: parsed.retry,
  });
  if (!built.ok) {
    return { reason: 'journal-refused', detail: built.error };
  }
  return (
    (await appendRunIntent(shared.ctx, shared.request, built.key, attempt.id)) ??
    (await appendRunResult(shared.ctx, shared.request, built.key, 'completed', 'prepared'))
  );
}

/**
 * Steps 18–23: mint the fix attempt id and journal its intent, place the
 * brief package, prepare the fix attempt, save the record and append the
 * completed result — in EXACTLY `performPrepare`'s order. This is the
 * terminal step: it always returns the step's result.
 */
async function fixDispatchStep(shared: FixPrepareWired, input: FixDispatchInput): Promise<AdvanceLaneRunResult> {
  const briefFixRequest: PrepareFixAttemptRequest = {
    fixAttemptId: 'attempt-' + shared.ctx.deps.newUlid(),
    workOrderId: shared.record.workOrderId,
    priorAttemptId: input.prior.id,
    numberedFixes: input.numberedFixes,
    nowIso: shared.request.nowIso,
  };
  const intentRefusal = await appendRunIntent(shared.ctx, shared.request, shared.decision.key, briefFixRequest.fixAttemptId);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  // KF-6: place the fix round's brief package from the prior attempt's
  // frozen manifest before preparing the fix attempt. The handover text is
  // the prose; it is never journalled and never stored anywhere but the
  // brief package. KF-21b: built from the digest-verified manifest read
  // above.
  const briefRequest = briefRequestFromManifest({
    manifest: input.manifest,
    fixAttemptId: briefFixRequest.fixAttemptId,
    worktreePath: input.prior.worktreePath,
    proseMarkdown: input.briefText,
    // KF-9: the brief package is placed on the reserved host of the prior
    // attempt, never on the default executor (Q2a-2): checked above.
    recordedHost: input.recordedHost,
  });
  const refusePrepared = async (detail: string): Promise<AdvanceLaneRunResult> => {
    const resultRefusal = await appendRunResult(shared.ctx, shared.request, shared.decision.key, 'refused', 'prepare-refused', detail);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return { outcome: 'acted', step: shared.decision.step, key: shared.decision.key, result: 'refused', reasonCode: 'prepare-refused', detail };
  };
  if (briefRequest === null) {
    return refusePrepared('prepare-brief-request-incomplete');
  }
  // R7b: the escalation round binds its fix attempt to the configured
  // escalation seat. An escalated run whose seat is no longer configured never
  // falls back to the round-robin seat.
  const escalationSeatId = escalationSeatIdOf(shared);
  if (shared.gathered.facts.seatEscalated === true && escalationSeatId === undefined) {
    return refusePrepared('prepare-fix-refused');
  }
  let briefResult: PrepareBriefPackageResult;
  try {
    briefResult = await shared.ports.prepareBrief.prepareBriefPackage(briefRequest);
  } catch {
    briefResult = { outcome: 'rejected', reason: 'prepare-refused' };
  }
  if (briefResult.outcome !== 'prepared') {
    // CB6: the journalled detail names the closed rejection category, so the
    // journal never has to be parsed to learn why the brief was refused.
    return refusePrepared(prepareBriefRejectionDetail(briefResult.reason));
  }
  const noOpSeatIndexes = noOpFixSeatIndexesOf(
    shared.gathered.attemptRecords,
    input.entries,
    shared.record.runId,
    input.round,
  );
  const fixRequest: PrepareFixAttemptRequest = {
    ...briefFixRequest,
    briefDigest: briefResult.prepared.briefDigest,
    briefPackagePath: briefResult.prepared.prosePath,
    ...(noOpSeatIndexes.length > 0 ? { noOpSeatIndexes } : {}),
    ...(escalationSeatId === undefined ? {} : { escalationSeatId }),
    // The use case selects the seat again, so it has to skip the same seats.
    ...unexpressibleFixSeatsField(shared, escalationSeatId),
  };
  let prepared: PrepareFixAttemptResult;
  try {
    prepared = await shared.ports.fixPort.prepareFixAttempt(fixRequest);
  } catch {
    prepared = { outcome: 'refused', reason: 'prepare-refused' };
  }
  if (prepared.outcome !== 'prepared' || prepared.attempt.id !== fixRequest.fixAttemptId) {
    return refusePrepared('prepare-fix-refused');
  }
  const keyRefusal = await keyRecordedSeat(shared, prepared.attempt);
  if (keyRefusal !== null) {
    return refusedResult(keyRefusal);
  }
  const saved = await saveOrRefuse(shared.ctx,
    { ...shared.record, attemptIds: [...shared.record.attemptIds, prepared.attempt.id], revision: shared.record.revision + 1 },
    shared.request,
  );
  if (!saved.ok) {
    // The intent stays pending; the prepare reconcile finds the attempt and
    // appends the id to the run record (K4-7).
    return { outcome: 'refused', reason: saved.reason };
  }
  const resultRefusal = await appendRunResult(shared.ctx, shared.request, shared.decision.key, 'completed', 'prepared');
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: shared.decision.step, key: shared.decision.key, result: 'completed', reasonCode: 'prepared' };
}

/**
 * The `act prepare` for a fix round (K5-5, plan §3.3 Fix row): render the
 * handover brief from the failure that sent the run to `fixing` — numbered
 * findings from the review receipt, or the gate's reason code — then prepare
 * the fix attempt through `PrepareFixAttemptPort` in EXACTLY `performPrepare`'s
 * order (intent, brief, port call, record save, result). The rendered `text` is never
 * journalled and never stored here beyond the brief package: the fix use case renders the brief it
 * dispatches from `numberedFixes`. `refuse` is `performPrepare`'s local
 * refusal, so a refusal journals its intent (null minted id) and result under
 * the same key with the same shape.
 */
export async function performFixPrepare(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
  refuse: FixPrepareRefuse,
): Promise<AdvanceLaneRunResult> {
  const shared: FixPrepareShared = { ctx, record, gathered, decision, request, refuse };
  const wiring = fixPrepareWiringStep(shared);
  if (wiring.status === 'refused') {
    return wiring.result;
  }
  const wired: FixPrepareWired = { ...shared, ports: wiring.value };
  const spent = await fixPrepareSpentKeyStep(wired);
  if (spent.status === 'refused') {
    return spent.result;
  }
  const source = await fixPreparePriorSourceStep(wired);
  if (source.status === 'refused') {
    return source.result;
  }
  const context = source.value;
  const review = await fixPrepareReviewFindingsStep(wired, context);
  if (review.status === 'refused') {
    return review.result;
  }
  const briefRead = await fixReadPriorBriefStep(wired, context.prior);
  if (briefRead.status === 'refused') {
    return briefRead.result;
  }
  const verified = await fixVerifyManifestStep(wired, gathered, context.prior, briefRead.value.prose, briefRead.value.manifestRaw, context.entries);
  if (verified.status === 'refused') {
    return verified.result;
  }
  const gate = await fixPrepareGatePredicatesStep(wired, context.prior, context.failure, verified.value.manifest);
  if (gate.status === 'refused') {
    return gate.result;
  }
  // KS6: beside the gate's own deltas, the review receipts already recorded at
  // the failed head join the fix brief — the first in-scope findings win, and a
  // missing, unreadable or finding-free receipt adds nothing.
  const gateFindings = await fixPrepareGateReviewFindingsStep(wired, context);
  if (gateFindings.status === 'refused') {
    return gateFindings.result;
  }
  const ciIssues = await fixPrepareCiIssuesStep(wired, context);
  const findings = relativeWorktreeFindingsOf(
    receiptOrParkFindingsOf(wired, [...review.value, ...gateFindings.value, ...ciIssues]),
    context.prior.worktreePath,
  );
  const proof = await fixPrepareProofCommandsStep(wired, context, verified.value.manifest, gate.value, findings);
  if (proof.status === 'refused') {
    return proof.result;
  }
  const original = await fixPrepareOriginalBriefStep(wired, context.prior, briefRead.value.prose, verified.value.trustedHandover);
  if (original.status === 'refused') {
    return original.result;
  }
  const rendered = await fixRenderHandoverStep(wired, {
    prior: context.prior,
    entries: context.entries,
    round: context.round,
    head: context.head,
    failure: context.failure,
    findings,
    gate: gate.value,
    proof: proof.value,
    originalBrief: original.value,
  });
  if (rendered.status === 'refused') {
    return rendered.result;
  }
  return fixDispatchStep(wired, {
    prior: context.prior,
    entries: context.entries,
    round: context.round,
    manifest: verified.value.manifest,
    recordedHost: briefRead.value.recordedHost,
    briefText: rendered.value.briefText,
    numberedFixes: rendered.value.numberedFixes,
  });
}

// @generated use-case scaffold — refined for step 4.
/**
 * AssessHeadAcceptanceUseCase evaluates every required check, the independent
 * review, the forge state and the attempt's one-way doors against one exact
 * head, then issues a scoped acceptance receipt or an explicit blocker list. It
 * never merges: a changed head or policy revision makes prior evidence stale
 * instead of accepted. Every blocker carries an A11 kind; the stored record and
 * the texts are unchanged.
 *
 * Owner decision references are read from the attempt record through
 * AttemptOwnerDecisionPort, never from the request, and every reference is
 * resolved through OwnerDecisionPort. The door check runs before a stored
 * acceptance is returned, so "already accepted" is never an early return past
 * a door that is now undecided, unknown or unreadable.
 */

import {
  acceptanceBlocker,
  codedBlocker,
  namingBlockerCode,
  type AcceptanceBlockerKind,
  type CodedAcceptanceBlocker,
} from '../../domain/acceptance-blockers.js';
import type { EvidenceAssessmentRecord, ReviewReceiptRecord } from '../../domain/evidence-records.js';
import type { ReviewDiffFacts, ReviewTally } from '../../domain/review-selection.js';
import {
  REVIEW_DIFF_FACTS_UNREADABLE,
  effectiveReviewReceipts,
  decideReviewReceiptOutcome,
  isAttemptReceiptSubject,
  isReceiptAboutAssessment,
  latestReceiptPerReviewer,
  reviewKindOf,
  tallyReviews,
} from '../../domain/review-selection.js';
import type { EvidenceResultValue } from '../../domain/value-objects/EvidenceResult.vo.js';
import { EvidenceAssessment } from '../../domain/entities/EvidenceAssessment.js';
import { isSameModelFamily, underlyingModelFamily } from '../../domain/entities/ReviewReceipt.js';
import type { EvidenceAssessmentRepositoryPort } from '../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type { ForgeEvidencePort } from '../ports/out/ForgeEvidencePort.out-port.js';
import type { OwnerDecisionPort } from '../ports/out/OwnerDecisionPort.out-port.js';
import type { AttemptDiffFactsPort } from '../ports/out/AttemptDiffFactsPort.out-port.js';
import type { AttemptOwnerDecisionPort } from '../ports/out/AttemptOwnerDecisionPort.out-port.js';
import type {
  AssessHeadAcceptancePort,
  AssessHeadAcceptanceRequest,
  AssessHeadAcceptanceResult,
  AssessHeadReceiptsRequest,
  AssessHeadReceiptsResult,
} from '../ports/in/AssessHeadAcceptancePort.in-port.js';

export interface AssessHeadAcceptanceDependencies {
  readonly repo: EvidenceAssessmentRepositoryPort;
  /**
   * The forge-evidence port (D6). It is bound only when the installation's
   * forge mode is `github`; a failing or unreadable forge read then blocks
   * acceptance exactly as before.
   */
  readonly forgeEvidence?: ForgeEvidencePort;
  /**
   * The installation's forge mode (D6). With `none` the use case never reads
   * the forge: it records `forgeEvidence: 'not-configured'` on the
   * assessment — a distinct value, never `unknown` — and blocks when the
   * brief names a CI-state requirement, which `not-configured` never
   * satisfies. Verification receipts and the independent review still bind.
   */
  readonly forgeMode?: 'github' | 'none';
  readonly ownerDecisionPort?: OwnerDecisionPort;
  /** Reads the one-way doors the frozen brief named for this attempt. */
  readonly attemptOwnerDecisionPort?: AttemptOwnerDecisionPort;
  /**
   * Reads the candidate's diff facts (size and touched paths). Bound: a
   * zero-finding `pass` on a large diff touching protected code needs another
   * review, and a diff that cannot be read reads that pass as unknown. Absent:
   * the rule is not applied (today's behaviour).
   */
  readonly attemptDiffFacts?: AttemptDiffFactsPort;
}

const NOT_IMPLEMENTED = 'Not implemented: AssessHeadAcceptanceUseCase';

/**
 * The diff facts a zero-finding pass is judged against, read once per
 * assessment and only when some current receipt is a zero-finding pass on an
 * attempt subject. `undefined` (no port, a chain or brief subject, or no such
 * receipt) leaves today's behaviour; a port that answers `unavailable` or throws
 * is the unreadable marker, never an empty diff.
 */
async function readDiffFactsFor(
  port: AttemptDiffFactsPort | undefined,
  assessment: EvidenceAssessmentRecord,
): Promise<ReviewDiffFacts | typeof REVIEW_DIFF_FACTS_UNREADABLE | undefined> {
  if (
    port === undefined ||
    assessment.attemptId.startsWith('chain:') ||
    assessment.attemptId.startsWith('brief:') ||
    !assessment.reviewReceipts.some(
      (receipt) => receipt.candidateHeadSha === assessment.candidateHeadSha && receipt.result === 'pass' && receipt.findings.length === 0,
    )
  ) {
    return undefined;
  }
  try {
    const read = await port.readAttemptDiffFacts({
      attemptId: assessment.attemptId,
      headCommit: assessment.candidateHeadSha,
    });
    return read.outcome === 'read' ? { changedLines: read.changedLines, files: read.files } : REVIEW_DIFF_FACTS_UNREADABLE;
  } catch {
    return REVIEW_DIFF_FACTS_UNREADABLE;
  }
}

/**
 * The assessment scope. `full` is always the complete assessment, including
 * the forge read; `receipts` is the receipts-only pass for the conductor's
 * pre-PR step, which skips only the forge branch and never stores acceptance.
 */
type AssessScope = 'full' | 'receipts';

const PASSING_RESULTS: readonly string[] = ['pass', 'not-applicable'];

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a brief names a CI-state requirement (D6). The canonical CI check
 * name is `ci` (case-insensitive); such a check cannot be satisfied by a
 * forge that is not configured.
 */
function namesCiRequirement(requiredChecks: readonly string[]): boolean {
  return requiredChecks.some((check) => check.trim().toLowerCase() === 'ci');
}

/**
 * The A11 kind for a forge CI state that is not passing (D6). Only `pending`
 * means "not yet" and earns the second look; every other non-passing state is
 * a standing blocker.
 */
function ciBlockerKind(ciState: EvidenceResultValue): AcceptanceBlockerKind {
  if (ciState === 'pending') {
    return 'ci-pending';
  }
  if (ciState === 'fail') {
    return 'ci-failed';
  }
  return 'other';
}

/** Required checks without a completed, passing receipt for this exact head; a deferred one may have no receipt yet. */
function collectCheckBlockers(
  assessment: EvidenceAssessmentRecord,
  deferred: readonly string[] = [],
): readonly CodedAcceptanceBlocker[] {
  const blockers: CodedAcceptanceBlocker[] = [];
  for (const check of assessment.requiredChecks) {
    const receipt = assessment.verificationReceipts.find(
      (candidate) =>
        candidate.procedureName === check &&
        candidate.candidateHeadSha === assessment.candidateHeadSha,
    );
    if (receipt === undefined) {
      if (deferred.includes(check)) {
        continue;
      }
      blockers.push(codedBlocker('check-missing', 'other', `required check '${check}' has no completed verification receipt`));
      continue;
    }
    if (!PASSING_RESULTS.includes(receipt.result)) {
      blockers.push(codedBlocker('check-failed', 'other', `required check '${check}' completed as '${receipt.result}'`));
    }
  }
  return blockers;
}

/**
 * Head-filtered review receipts broken into independence blockers and the
 * latest independent read-only receipt per reviewer model. Recording order
 * wins — the last receipt in the assessment's append-only `reviewReceipts`,
 * never `completedAtIso`.
 */
function selectReviewEvidence(assessment: EvidenceAssessmentRecord): {
  readonly reviews: readonly ReviewReceiptRecord[];
  readonly blockers: readonly string[];
  readonly latest: readonly ReviewReceiptRecord[];
  readonly notAbout: readonly ReviewReceiptRecord[];
  readonly passable: ReadonlySet<ReviewReceiptRecord>;
} {
  const reviews: readonly ReviewReceiptRecord[] = effectiveReviewReceipts(assessment).filter(
    (receipt) => receipt.candidateHeadSha === assessment.candidateHeadSha,
  );
  const blockers: string[] = [];
  const counted: ReviewReceiptRecord[] = [];
  for (const receipt of reviews) {
    if (receipt.implementerModel !== assessment.implementerModel) {
      blockers.push(
        `review receipt '${receipt.id}' is not independent: it records implementer '${receipt.implementerModel}' instead of the assessment's seat '${assessment.implementerModel}'`,
      );
      continue;
    }
    if (
      isSameModelFamily(
        underlyingModelFamily(receipt.reviewerModel),
        underlyingModelFamily(assessment.implementerModel),
      )
    ) {
      blockers.push(
        `review receipt '${receipt.id}' is not independent: reviewer '${receipt.reviewerModel}' shares the implementer's model family '${underlyingModelFamily(assessment.implementerModel)}'`,
      );
      continue;
    }
    if (receipt.readOnlyVerified) {
      counted.push(receipt);
    }
  }
  // CO18a7a: `latest` is selected among the receipts about this assessment
  // only, so a receipt about another subject never replaces one that is.
  // `notAbout` holds the receipts the selection over every subject would have
  // picked and that are not about this assessment: they are still judged, so
  // they block as before, and they are never the passing review. `passable`
  // is the part of `latest` that no later receipt of another subject follows.
  // The tally reads `latest`, so it counts receipts about this assessment only.
  const latest = latestReceiptPerReviewer(
    counted.filter((receipt) => isReceiptAboutAssessment(receipt, assessment)),
  );
  const ofAnySubject = new Set(latestReceiptPerReviewer(counted));
  const passable = new Set(latest.filter((receipt) => ofAnySubject.has(receipt)));
  const notAbout = [...ofAnySubject].filter((receipt) => !passable.has(receipt));
  return { reviews, blockers, latest, notAbout, passable };
}

/**
 * At least one attributable read-only review that passed for this head, where
 * every receipt counted is re-checked against the implementer seat the
 * assessment recorded at creation: a reviewer sharing the implementer's
 * underlying model family, or a receipt whose implementer field differs from
 * the recorded seat, is not independent evidence and is named as a blocker.
 *
 * Among the independent read-only receipts, the latest per reviewer model
 * decides — recording order wins, never `completedAtIso` — and any of those
 * that says `fail` blocks acceptance even when another reviewer passed, UNLESS
 * the receipt is fully dispositioned (KF-33b3): a fail that raised findings
 * every one of which is resolved by an out-of-scope disposition no longer
 * blocks, and a fully dispositioned failing `code-review` satisfies the
 * passing gate like a `pass` would. Only receipts whose kind is absent or
 * `code-review` satisfy the passing gate; a receipt of another kind never
 * passes on its own. Agreement between reviewers never strengthens a result.
 *
 * The rule keys on `selection.latest`, which is per reviewer and kind, so it
 * also applies to a failed `pre-merge` receipt; harmless today (no
 * dispositions are recorded for pre-merge) — a work-execution change (KF-33b4).
 */
/**
 * The review blockers of the assessment (RV3): every receipt in
 * `selection.latest` is judged by its severity-derived outcome
 * (`decideReviewReceiptOutcome`).
 *
 * - `fail` (an unresolved `blocker`/`major` finding, whatever the raw verdict
 *   word) blocks acceptance.
 * - A 0-finding `fail` receipt is `unknown` (`unparseable-verdict`): it blocks
 *   as a `review-missing` kind, never as a pass and never as a fixable fail.
 * - `pass` (including a minor-only `fail` receipt, whose `minor`/`nit`
 *   findings are carried, never dispositioned) adds zero blockers, and a
 *   `pass` of kind `code-review` (default) satisfies the passing gate.
 */
function collectReviewBlockers(
  assessment: EvidenceAssessmentRecord,
  diffFacts?: ReviewDiffFacts | typeof REVIEW_DIFF_FACTS_UNREADABLE,
): readonly CodedAcceptanceBlocker[] {
  const selection = selectReviewEvidence(assessment);
  if (selection.reviews.length === 0) {
    return [codedBlocker('review-missing', 'review-missing', 'no independent review was recorded for this candidate head')];
  }
  const blockers: CodedAcceptanceBlocker[] = selection.blockers.map((text) =>
    codedBlocker('review-not-independent', 'review-missing', text),
  );
  // KF-33b3: compute the unresolved and the out-of-scope-resolved finding-id
  // sets once per assessment (the aggregate derives the unresolved set).
  const aggregate = EvidenceAssessment.fromRecord(assessment);
  const unresolvedFindingIds = new Set(aggregate.unresolvedFindingIds());
  const outOfScopeResolvedFindingIds = new Set(
    assessment.findingDispositions
      .filter((disposition) => disposition.state === 'out-of-scope')
      .map((disposition) => disposition.findingId),
  );
  const passingReviews: ReviewReceiptRecord[] = [];
  const cleanLargeReviews: ReviewReceiptRecord[] = [];
  for (const receipt of [...selection.latest, ...selection.notAbout]) {
    const decision = decideReviewReceiptOutcome(receipt, outOfScopeResolvedFindingIds, unresolvedFindingIds, diffFacts);
    if (decision.outcome === 'fail') {
      blockers.push(
        codedBlocker(
          'review-failed',
          'other',
          `review by '${receipt.reviewerModel}' failed for this head (receipt '${receipt.id}')`,
        ),
      );
      continue;
    }
    if (decision.outcome === 'unknown') {
      // RV3 (c): a stored `fail` receipt with zero findings is an
      // unparseable verdict, never a pass and never a fixable fail.
      if (receipt.result === 'fail' && receipt.findings.length === 0) {
        blockers.push(
          codedBlocker('review-unparseable',
            'review-missing',
            `review by '${receipt.reviewerModel}' failed for this head with no findings (unparseable-verdict, receipt '${receipt.id}')`,
          ),
        );
      }
      // A zero-finding pass is judged against the diff; when the diff could not
      // be read it is unknown, and the blocker names that (fixed text only).
      if (diffFacts === REVIEW_DIFF_FACTS_UNREADABLE && receipt.result === 'pass' && receipt.findings.length === 0) {
        blockers.push(
          codedBlocker('review-diff-unreadable',
            'review-missing',
            'the candidate diff could not be read, so a review pass with no findings cannot be accepted',
          ),
        );
      }
      // CB21: a readable, non-empty large domain/protected diff with a zero-finding
      // pass needs a second review on a different reviewer seat; the blocker is
      // added after the loop, and only when no other receipt passes.
      if (
        diffFacts !== undefined &&
        diffFacts !== REVIEW_DIFF_FACTS_UNREADABLE &&
        diffFacts.files.length > 0 &&
        receipt.result === 'pass' &&
        receipt.findings.length === 0 &&
        reviewKindOf(receipt) === 'code-review' &&
        isAttemptReceiptSubject(receipt) &&
        selection.passable.has(receipt)
      ) {
        cleanLargeReviews.push(receipt);
      }
      // A diff with no changed files is likewise never a measured small diff.
      if (
        diffFacts !== undefined &&
        diffFacts !== REVIEW_DIFF_FACTS_UNREADABLE &&
        diffFacts.files.length === 0 &&
        receipt.result === 'pass' &&
        receipt.findings.length === 0
      ) {
        blockers.push(
          codedBlocker('review-diff-empty',
            'review-missing',
            'the candidate diff is empty, so a review pass with no findings cannot be accepted',
          ),
        );
      }
      continue;
    }
    if (
      reviewKindOf(receipt) === 'code-review' &&
      isAttemptReceiptSubject(receipt) &&
      selection.passable.has(receipt)
    ) {
      passingReviews.push(receipt);
    }
  }
  let passing = passingReviews.length > 0;
  // CB21: once a clean code review on a large domain or protected diff applies,
  // acceptance needs a passing code review of a different model family than that
  // clean review (each already independent of the implementer); a same-family
  // review, clean or minor-only, never confirms it. Without a clean large-diff
  // review the passing rule is unchanged.
  if (cleanLargeReviews.length > 0) {
    const confirming = [...passingReviews, ...cleanLargeReviews];
    const confirmed = cleanLargeReviews.some((clean) =>
      confirming.some(
        (other) =>
          other !== clean &&
          !isSameModelFamily(underlyingModelFamily(clean.reviewerModel), underlyingModelFamily(other.reviewerModel)),
      ),
    );
    passing = confirmed;
    if (!confirmed) {
      blockers.push(
        codedBlocker('second-review-required',
          'second-review-required',
          'a review pass with no findings on a large domain or protected diff needs a second review on a different reviewer seat',
        ),
      );
    }
  }
  if (!passing && blockers.length === 0) {
    return [codedBlocker('review-not-passed', 'review-missing', 'no read-only independent review passed for this candidate head')];
  }
  return blockers;
}

/** The review tally for the assessment, derived without affecting the verdict. */
export function reviewTallyFor(assessment: EvidenceAssessmentRecord): ReviewTally {
  return tallyReviews(selectReviewEvidence(assessment).latest);
}

/**
 * Unresolved findings block acceptance until they are fixed or refuted. A
 * finding blocks regardless of the state recorded on the receipt: only a
 * recorded disposition whose state is not blocking resolves it. The aggregate
 * already derives exactly this set, so it is reused.
 */
function collectFindingBlockers(assessment: EvidenceAssessmentRecord): readonly CodedAcceptanceBlocker[] {
  return EvidenceAssessment.fromRecord(assessment)
    .unresolvedFindingIds()
    .map((findingId) => codedBlocker('finding-unresolved', 'other', `finding '${findingId}' is unresolved`));
}

const INVALID_RECORD_PREFIX = 'Assessment record is invalid and cannot be assessed: ';

/**
 * The fixed refusal reasons of `EvidenceAssessment.create` that name the check
 * that failed without quoting any part of the stored record. A domain message
 * outside this set interpolates a stored value (for example an invalid
 * `state` or a receipt's raw `result`, which could carry a token or another
 * secret), so it is never returned to the caller: a fixed reason stands in
 * for it.
 */
const SAFE_INVALID_RECORD_REASONS: ReadonlySet<string> = new Set([
  'EvidenceAssessment requires non-empty id, projectId, attemptId, candidateHeadSha, policyRevision, implementerModel and updatedAtIso',
  'EvidenceAssessment requiredChecks must be non-empty strings',
  "EvidenceAssessment forgeEvidence must be 'not-configured' when present",
  'EvidenceAssessment requestedReviewerModel must be a non-empty string when present',
  'EvidenceAssessment contains an invalid verification receipt',
  'EvidenceAssessment contains an invalid review receipt',
  'EvidenceAssessment contains an invalid finding disposition',
  'EvidenceAssessment acceptanceReceiptId must be a non-empty string or null',
  'EvidenceAssessment blockers must be non-empty strings',
  'EvidenceAssessment requires a non-negative integer revision',
]);

/**
 * Why the stored record cannot be assessed, or null when the aggregate accepts
 * it (CO18a7a). Never throws: a record the aggregate cannot even read (for
 * example a receipt list that is not an array) is `unreadable record`. The
 * reason is sanitized: only a fixed, value-free refusal reason of the
 * aggregate is returned, never the domain's raw error text.
 */
function invalidStoredRecordReason(assessment: EvidenceAssessmentRecord): string | null {
  try {
    const created = EvidenceAssessment.create(assessment);
    if (created.success && created.value !== undefined) {
      return null;
    }
    const message = created.error?.message ?? '';
    return (
      INVALID_RECORD_PREFIX +
      (SAFE_INVALID_RECORD_REASONS.has(message) ? message : 'the record failed a validation of the aggregate')
    );
  } catch {
    return INVALID_RECORD_PREFIX + 'unreadable record';
  }
}

export class AssessHeadAcceptanceUseCase implements AssessHeadAcceptancePort {
  constructor(private readonly deps?: AssessHeadAcceptanceDependencies) {}

  /** Generic entry point kept for callers that hold an untyped use case. */
  async execute(input: unknown): Promise<AssessHeadAcceptanceResult> {
    return this.run(input as AssessHeadAcceptanceRequest | undefined, 'full') as Promise<AssessHeadAcceptanceResult>;
  }

  async assessHeadAcceptance(request: AssessHeadAcceptanceRequest): Promise<AssessHeadAcceptanceResult> {
    return this.run(request, 'full') as Promise<AssessHeadAcceptanceResult>;
  }

  /**
   * Receipts-only head assessment (checks, reviews, findings, doors), for the
   * conductor's pre-PR step. It never stores `accepted`; every merge decision
   * uses `assessHeadAcceptance`.
   */
  async assessHeadReceipts(request: AssessHeadReceiptsRequest): Promise<AssessHeadReceiptsResult> {
    return this.run(request, 'receipts') as Promise<AssessHeadReceiptsResult>;
  }

  private async run(
    request?: AssessHeadAcceptanceRequest,
    scope: AssessScope = 'full',
  ): Promise<AssessHeadAcceptanceResult | AssessHeadReceiptsResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error(NOT_IMPLEMENTED);
    }
    // A configured runtime never throws on a malformed request (F96): the
    // fields are read through own data properties only (an accessor or a
    // throwing getter reads as absent), and anything that is not a plain
    // request object is a typed rejection, never a throw.
    const requestRecord = request as unknown;
    if (typeof requestRecord !== 'object' || requestRecord === null || Array.isArray(requestRecord)) {
      return { outcome: 'rejected', reason: 'Acceptance requires a plain request object' };
    }
    const readField = (key: string): unknown => {
      try {
        return Object.getOwnPropertyDescriptor(requestRecord, key)?.value;
      } catch {
        return undefined;
      }
    };
    const deps = this.deps;

    // Owner decision references are never a request field: a caller that
    // supplies them is naming the doors it is judged against, which is refused
    // rather than honoured.
    if (readField('ownerDecisionReferences') !== undefined) {
      return {
        outcome: 'rejected',
        reason:
          "'ownerDecisionReferences' must not be supplied; owner decisions are read from the attempt record",
      };
    }

    const requestAssessmentId = readField('assessmentId');
    const requestCandidateHeadSha = readField('candidateHeadSha');
    const requestPolicyRevision = readField('policyRevision');
    const requestNowIso = readField('nowIso');
    if (
      !isNonEmptyTrimmedString(requestAssessmentId) ||
      !isNonEmptyTrimmedString(requestCandidateHeadSha) ||
      !isNonEmptyTrimmedString(requestPolicyRevision)
    ) {
      return {
        outcome: 'rejected',
        reason: 'Acceptance requires an assessmentId, a candidateHeadSha, and a policyRevision',
      };
    }

    // Only the receipts-only assessment can leave a check for later: a full one ignores no missing receipt.
    const requestDeferred = readField('deferredChecks');
    if (
      requestDeferred !== undefined &&
      (scope !== 'receipts' || !Array.isArray(requestDeferred) || !requestDeferred.every((check) => typeof check === 'string'))
    ) {
      return { outcome: 'rejected', reason: "'deferredChecks' must be a list of check names of a receipts-only assessment" };
    }
    const deferredChecks = (requestDeferred ?? []) as readonly string[];

    let assessment = await deps.repo.findAssessmentById(requestAssessmentId as string);
    if (assessment === null) {
      return { outcome: 'rejected', reason: 'Assessment not found' };
    }
    const { requiredChecks } = assessment;
    if (deferredChecks.some((check) => !requiredChecks.includes(check))) {
      return { outcome: 'rejected', reason: "'deferredChecks' names a check the assessment does not require" };
    }
    const nowIso = isNonEmptyTrimmedString(requestNowIso) ? (requestNowIso as string) : new Date().toISOString();

    if (assessment.state === 'stale') {
      return { outcome: 'stale', reason: 'Assessment is stale and cannot be accepted' };
    }
    if (assessment.state === 'rejected') {
      return {
        outcome: 'rejected',
        reason: `Assessment is already in terminal state '${assessment.state}'`,
      };
    }

    // CO18a7a: a stored record the aggregate refuses is a typed rejection
    // before any aggregate is built, so nothing below can throw on it.
    const invalidRecordReason = invalidStoredRecordReason(assessment);
    if (invalidRecordReason !== null) {
      return { outcome: 'rejected', reason: invalidRecordReason };
    }

    // A changed head or policy revision invalidates the evidence collected so
    // far; it never carries over as acceptance.
    const policyChanged = assessment.policyRevision !== (requestPolicyRevision as string);
    if (assessment.candidateHeadSha !== (requestCandidateHeadSha as string) || policyChanged) {
      if (assessment.state === 'accepted') {
        return {
          outcome: 'rejected',
          reason: `Assessment is already in terminal state '${assessment.state}'`,
        };
      }
      const aggregate = EvidenceAssessment.fromRecord(assessment);
      aggregate.markStale(nowIso);
      await deps.repo.saveAssessment(aggregate.toRecord());
      return { outcome: 'stale', reason: 'Candidate head or policy revision changed' };
    }

    // With forge mode `none` (D6) the assessment records the distinct
    // `not-configured` forge-evidence value; acceptance is receipt-only and
    // every later save carries the record.
    if (deps.forgeMode === 'none' && assessment.forgeEvidence !== 'not-configured') {
      assessment = { ...assessment, forgeEvidence: 'not-configured' };
    }
    // Under the forge-evidence port (mode `github`, D6) the real forge read
    // decides: a previously stored `not-configured` value (for example
    // recorded before the forge was configured) is never carried over — the
    // port below reads the live forge state and every later save drops the
    // stale marker.
    if (
      deps.forgeMode !== 'none' &&
      deps.forgeEvidence !== undefined &&
      assessment.forgeEvidence !== undefined
    ) {
      assessment = { ...assessment, forgeEvidence: undefined };
    }

    // One-way doors are checked before a stored acceptance is returned: an
    // idempotent "already accepted" read is not a way past a door that is now
    // undecided, unknown or unreadable.
    const doorBlockers = (await this.collectOwnerDecisionBlockers(assessment)).map((text) =>
      codedBlocker('door', 'door', text),
    );

    if (assessment.state === 'accepted') {
      if (doorBlockers.length > 0) {
        return await this.block(deps, assessment, doorBlockers, nowIso);
      }
      if (scope === 'receipts') {
        // D6 holds here too: with forge mode 'none' a stored acceptance never
        // satisfies a brief that names a CI-state requirement.
        if (deps.forgeMode === 'none' && namesCiRequirement(assessment.requiredChecks)) {
          return await this.block(
            deps,
            assessment,
            [
              codedBlocker('ci-required',
                'other',
                "forge mode is 'none': the brief requires CI state, and forge evidence is 'not-configured'",
              ),
            ],
            nowIso,
          );
        }
        return {
          outcome: 'receipts-passed',
          receiptsId: `rcp-${assessment.id}-${assessment.candidateHeadSha.slice(0, 8)}`,
          candidateHeadSha: assessment.candidateHeadSha,
          reviewTally: reviewTallyFor(assessment),
          carriedMinors: EvidenceAssessment.fromRecord(assessment).carriedMinorFindings(),
        };
      }
      return {
        outcome: 'accepted',
        receiptId: assessment.acceptanceReceiptId ?? '',
        candidateHeadSha: assessment.candidateHeadSha,
        assessment,
        reviewTally: reviewTallyFor(assessment),
        carriedMinors: EvidenceAssessment.fromRecord(assessment).carriedMinorFindings(),
      };
    }

    const blockers: CodedAcceptanceBlocker[] = [
      ...doorBlockers,
      ...collectCheckBlockers(assessment, deferredChecks),
      ...collectReviewBlockers(assessment, await readDiffFactsFor(deps.attemptDiffFacts, assessment)),
      ...collectFindingBlockers(assessment),
    ];

    if (deps.forgeMode === 'none') {
      // D6: `not-configured` never satisfies a CI-state requirement; a brief
      // that names one is blocked, never receipt-only accepted past it.
      if (namesCiRequirement(assessment.requiredChecks)) {
        blockers.push(
          codedBlocker('ci-required',
            'other',
            "forge mode is 'none': the brief requires CI state, and forge evidence is 'not-configured'",
          ),
        );
      }
    } else if (scope === 'full' && deps.forgeEvidence !== undefined) {
      const status = await deps.forgeEvidence.readForgeCheckStatus({
        candidateHeadSha: assessment.candidateHeadSha,
      });
      const headConfirmed =
        status.candidateHeadSha === assessment.candidateHeadSha && status.observedHeadSha === assessment.candidateHeadSha;
      if (!headConfirmed) {
        // The forge CI state may belong to another head (or the forge could not
        // re-read the head after reading CI state). This blocker is never
        // `ci-pending`, so the list is never read as CI pending only.
        blockers.push(
          codedBlocker('forge-head-unconfirmed',
            'other',
            status.observedHeadSha === null
              ? 'forge could not confirm the pull request head after reading CI state'
              : 'forge pull request head moved while CI state was read',
          ),
        );
      }
      if (!PASSING_RESULTS.includes(status.ciState)) {
        blockers.push(
          codedBlocker(
            status.ciState === 'pending' ? 'ci-pending' : status.ciState === 'fail' ? 'ci-failed' : 'ci-unproven',
            ciBlockerKind(status.ciState),
            `forge reports CI state '${status.ciState}' for this candidate head`,
          ),
        );
      }
      if (status.unresolvedThreadCount === null) {
        blockers.push(
          codedBlocker('threads-unreadable', 'threads-unreadable', 'forge could not read review threads for this candidate head'),
        );
      } else if (status.unresolvedThreadCount > 0) {
        blockers.push(
          codedBlocker('threads-unresolved',
            'threads-unresolved',
            `forge reports ${status.unresolvedThreadCount} unresolved review thread(s) for this candidate head`,
          ),
        );
      }
    }

    if (blockers.length > 0) {
      return await this.block(deps, assessment, blockers, nowIso);
    }

    // The receipts-only pass never writes acceptance: no `accept`, no save.
    // It is pre-PR evidence for the conductor; every merge decision uses the
    // full assessment.
    if (scope === 'receipts') {
      return {
        outcome: 'receipts-passed',
        receiptsId: `rcp-${assessment.id}-${assessment.candidateHeadSha.slice(0, 8)}`,
        candidateHeadSha: assessment.candidateHeadSha,
        reviewTally: reviewTallyFor(assessment),
        carriedMinors: EvidenceAssessment.fromRecord(assessment).carriedMinorFindings(),
      };
    }

    const receiptId = `acc-${assessment.id}-${assessment.candidateHeadSha.slice(0, 8)}`;
    const aggregate = EvidenceAssessment.fromRecord(assessment);
    aggregate.accept(receiptId, nowIso);
    const accepted = aggregate.toRecord();
    await deps.repo.saveAssessment(accepted);
    return {
      outcome: 'accepted',
      receiptId,
      candidateHeadSha: assessment.candidateHeadSha,
      assessment: accepted,
      reviewTally: reviewTallyFor(accepted),
      carriedMinors: aggregate.carriedMinorFindings(),
    };
  }

  /**
   * The doors frozen in the attempt's brief package, resolved against this
   * exact head. Anything unreadable, unrecorded or unresolved is a blocker:
   * a door that cannot be seen open has not been shown open.
   */
  private async collectOwnerDecisionBlockers(
    assessment: EvidenceAssessmentRecord,
  ): Promise<readonly string[]> {
    const deps = this.deps;
    if (deps === undefined) {
      return ['owner decision references could not be read: the station is unconfigured'];
    }
    if (deps.attemptOwnerDecisionPort === undefined) {
      return [
        `owner decision references for attempt '${assessment.attemptId}' could not be read: no attempt owner decision port is configured`,
      ];
    }
    let recorded: Awaited<
      ReturnType<AttemptOwnerDecisionPort['readAttemptOwnerDecisionReferences']>
    >;
    try {
      recorded = await deps.attemptOwnerDecisionPort.readAttemptOwnerDecisionReferences({
        attemptId: assessment.attemptId,
      });
    } catch (error: unknown) {
      return [
        `owner decision references for attempt '${assessment.attemptId}' could not be read: ${describeError(error)}`,
      ];
    }
    if (recorded.outcome === 'unknown') {
      return [
        `owner decision references for attempt '${assessment.attemptId}' are unknown: ${recorded.reason}`,
      ];
    }

    const blockers: string[] = [];
    for (const reference of recorded.ownerDecisionReferences) {
      if (!isNonEmptyTrimmedString(reference)) {
        blockers.push(`attempt '${assessment.attemptId}' records an empty owner decision reference`);
        continue;
      }
      if (deps.ownerDecisionPort === undefined) {
        blockers.push(`owner decision '${reference}' could not be resolved: no owner decision port is configured`);
        continue;
      }
      try {
        const decision = await deps.ownerDecisionPort.resolveOwnerDecision({
          decisionReference: reference,
          candidateHeadSha: assessment.candidateHeadSha,
        });
        if (decision.outcome === 'not-approved') {
          blockers.push(`owner decision '${reference}' is not approved: ${decision.reason}`);
        } else if (decision.outcome === 'unknown') {
          blockers.push(`owner decision '${reference}' is unknown: ${decision.reason}`);
        }
      } catch (error: unknown) {
        blockers.push(
          `owner decision '${reference}' could not be resolved: ${describeError(error)}`,
        );
      }
    }
    return blockers;
  }

  /** Record the explicit blocker list and hold the assessment open. */
  private async block(
    deps: AssessHeadAcceptanceDependencies,
    assessment: EvidenceAssessmentRecord,
    details: readonly CodedAcceptanceBlocker[],
    nowIso: string,
  ): Promise<AssessHeadAcceptanceResult> {
    const blockers = details.map((detail) => detail.text);
    const aggregate = EvidenceAssessment.fromRecord(assessment);
    aggregate.block(blockers, nowIso);
    const updated = aggregate.toRecord();
    await deps.repo.saveAssessment(updated);
    return {
      outcome: 'blocked',
      blockers,
      blockerDetails: details.map((detail) => acceptanceBlocker(detail.kind, detail.text)),
      blockerCode: namingBlockerCode(details),
      assessment: updated,
      reviewTally: reviewTallyFor(updated),
    };
  }
}
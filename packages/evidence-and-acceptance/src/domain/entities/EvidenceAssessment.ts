// @generated entity stub — refined for step 4.
/**
 * EvidenceAssessment is the aggregate root of exact-head acceptance: it owns
 * verification receipts, review receipts and finding dispositions for one
 * candidate head under one acceptance-policy revision, and derives the
 * explicit blocker list from that evidence. Unknown, stale or incomplete
 * evidence does not pass; pending, unknown and unresolved blockers never
 * become an implicit pass. Re-exports the shared evidence records so they
 * leave through domain/index.ts without modifying the generated barrel.
 */

export * from '../evidence-records.js';

import type {
  EvidenceAssessmentRecord,
  FindingDispositionRecord,
  ReviewFindingRecord,
  ReviewReceiptRecord,
  SupersededReviewReceiptRecord,
  VerificationReceiptRecord,
} from '../evidence-records.js';
import type { AssessmentStateValue } from '../value-objects/AssessmentState.vo.js';
import { AssessmentState } from '../value-objects/AssessmentState.vo.js';
import { EvidenceResult } from '../value-objects/EvidenceResult.vo.js';
import { FindingState } from '../value-objects/FindingState.vo.js';
import { decideReviewReceiptOutcome, effectiveReviewReceipts, isMinorOrNitSeverity, isReceiptAboutAssessment } from '../review-selection.js';
import { FindingDisposition } from './FindingDisposition.js';
import { ReviewReceipt } from './ReviewReceipt.js';
import { VerificationReceipt } from './VerificationReceipt.js';

export interface EvidenceAssessmentProps {
  readonly id: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly policyRevision: string;
  /** The implementer seat recorded at creation; absent means refused. */
  readonly implementerModel: string;
  /**
   * The reviewer the last request-review named; a recorded review receipt must
   * name the same model. Absent when no review was requested.
   */
  readonly requestedReviewerModel?: string;
  readonly requiredChecks: readonly string[];
  readonly state: AssessmentStateValue;
  /**
   * Forge evidence state recorded at acceptance time (D6). `not-configured`
   * is a distinct value, legal only when the installation's forge mode is
   * `none`; it is never `unknown` and never satisfies a CI-state requirement.
   */
  readonly forgeEvidence?: 'not-configured';
  readonly verificationReceipts: readonly VerificationReceiptRecord[];
  readonly reviewReceipts: readonly ReviewReceiptRecord[];
  readonly findingDispositions: readonly FindingDispositionRecord[];
  /** CRI C7: see `EvidenceAssessmentRecord.supersededReviewReceipts`. */
  readonly supersededReviewReceipts?: readonly SupersededReviewReceiptRecord[];
  readonly acceptanceReceiptId: string | null;
  readonly blockers: readonly string[];
  readonly revision: number;
  readonly updatedAtIso: string;
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export class EvidenceAssessment {
  private record: EvidenceAssessmentRecord;

  private constructor(record: EvidenceAssessmentRecord) {
    this.record = record;
  }

  static create(props: EvidenceAssessmentProps): {
    success: boolean;
    value?: EvidenceAssessment;
    error?: Error;
  } {
    if (
      !isNonEmptyTrimmedString(props.id) ||
      !isNonEmptyTrimmedString(props.projectId) ||
      !isNonEmptyTrimmedString(props.attemptId) ||
      !isNonEmptyTrimmedString(props.candidateHeadSha) ||
      !isNonEmptyTrimmedString(props.policyRevision) ||
      !isNonEmptyTrimmedString(props.implementerModel) ||
      !isNonEmptyTrimmedString(props.updatedAtIso)
    ) {
      return {
        success: false,
        error: new Error(
          'EvidenceAssessment requires non-empty id, projectId, attemptId, candidateHeadSha, policyRevision, implementerModel and updatedAtIso',
        ),
      };
    }
    if (!Array.isArray(props.requiredChecks) || !props.requiredChecks.every(isNonEmptyTrimmedString)) {
      return {
        success: false,
        error: new Error('EvidenceAssessment requiredChecks must be non-empty strings'),
      };
    }
    if (props.forgeEvidence !== undefined && props.forgeEvidence !== 'not-configured') {
      return {
        success: false,
        error: new Error("EvidenceAssessment forgeEvidence must be 'not-configured' when present"),
      };
    }
    if (props.requestedReviewerModel !== undefined && !isNonEmptyTrimmedString(props.requestedReviewerModel)) {
      return {
        success: false,
        error: new Error('EvidenceAssessment requestedReviewerModel must be a non-empty string when present'),
      };
    }
    const state = AssessmentState.create(props.state);
    if (!state.success || state.value === undefined) {
      return {
        success: false,
        error: state.error ?? new Error(`Invalid assessment state: ${String(props.state)}`),
      };
    }
    for (const receipt of props.verificationReceipts) {
      if (!VerificationReceipt.create(receipt).success) {
        return { success: false, error: new Error('EvidenceAssessment contains an invalid verification receipt') };
      }
    }
    for (const receipt of props.reviewReceipts) {
      if (!ReviewReceipt.create(receipt).success) {
        return { success: false, error: new Error('EvidenceAssessment contains an invalid review receipt') };
      }
    }
    for (const disposition of props.findingDispositions) {
      if (!FindingDisposition.create(disposition).success) {
        return { success: false, error: new Error('EvidenceAssessment contains an invalid finding disposition') };
      }
    }
    if (
      props.acceptanceReceiptId !== null &&
      !isNonEmptyTrimmedString(props.acceptanceReceiptId)
    ) {
      return {
        success: false,
        error: new Error('EvidenceAssessment acceptanceReceiptId must be a non-empty string or null'),
      };
    }
    if (!Array.isArray(props.blockers) || !props.blockers.every(isNonEmptyTrimmedString)) {
      return {
        success: false,
        error: new Error('EvidenceAssessment blockers must be non-empty strings'),
      };
    }
    if (!Number.isInteger(props.revision) || props.revision < 0) {
      return {
        success: false,
        error: new Error('EvidenceAssessment requires a non-negative integer revision'),
      };
    }
    return {
      success: true,
      value: new EvidenceAssessment({
        ...props,
        requiredChecks: [...props.requiredChecks],
        verificationReceipts: [...props.verificationReceipts],
        reviewReceipts: [...props.reviewReceipts],
        findingDispositions: [...props.findingDispositions],
        ...(props.supersededReviewReceipts === undefined ? {} : { supersededReviewReceipts: [...props.supersededReviewReceipts] }),
        blockers: [...props.blockers],
      }),
    };
  }

  static fromRecord(record: EvidenceAssessmentRecord): EvidenceAssessment {
    const created = EvidenceAssessment.create(record);
    if (!created.success || created.value === undefined) {
      throw new Error(created.error?.message ?? 'Invalid EvidenceAssessment record');
    }
    return created.value;
  }

  getId(): string {
    return this.record.id;
  }

  getState(): AssessmentStateValue {
    return this.record.state;
  }

  getRevision(): number {
    return this.record.revision;
  }

  getBlockers(): readonly string[] {
    return this.record.blockers;
  }

  getAcceptanceReceiptId(): string | null {
    return this.record.acceptanceReceiptId;
  }

  isTerminal(): boolean {
    return AssessmentState.create(this.record.state).value?.isTerminal() ?? false;
  }

  /** Evidence binds to one exact head; a different head makes it stale. */
  isStaleForHead(candidateHeadSha: string): boolean {
    return this.record.candidateHeadSha !== candidateHeadSha;
  }

  /**
   * Required checks without a passing verification receipt. Pending, unknown
   * and missing receipts never become an implicit pass; `not-applicable`
   * counts as passing because the check explicitly does not apply.
   */
  pendingRequiredChecks(): readonly string[] {
    return this.record.requiredChecks.filter((check) => {
      const receipt = this.record.verificationReceipts.find(
        (candidate) =>
          candidate.procedureName === check &&
          candidate.candidateHeadSha === this.record.candidateHeadSha,
      );
      if (receipt === undefined) {
        return true;
      }
      return !EvidenceResult.create(receipt.result).value?.isPassing();
    });
  }

  /**
   * Unresolved blocking findings still block acceptance (RV3): fixed and
   * refuted do not, and a `minor` or `nit` finding never blocks at all — it is
   * carried (`carriedMinorFindings`), never dispositioned. A disposition
   * resolves a finding id only while exactly one receipt holds that id:
   * finding ids are numbered per receipt, so a later receipt on the same head
   * may raise the same id, and an earlier disposition for that id must not
   * silently resolve the new, in-scope finding. An unrecognized severity fails
   * closed to blocking.
   */
  unresolvedFindingIds(): readonly string[] {
    const receiptHoldCounts = new Map<string, number>();
    for (const receipt of effectiveReviewReceipts(this.record)) {
      for (const finding of receipt.findings) {
        if (isMinorOrNitSeverity(finding.severity)) {
          continue;
        }
        receiptHoldCounts.set(finding.findingId, (receiptHoldCounts.get(finding.findingId) ?? 0) + 1);
      }
    }
    const resolved = new Set(
      this.record.findingDispositions
        .filter((disposition) => !FindingState.create(disposition.state).value?.isBlocking())
        .filter((disposition) => receiptHoldCounts.get(disposition.findingId) === 1)
        .map((disposition) => disposition.findingId),
    );
    return [...receiptHoldCounts.keys()].filter((findingId) => !resolved.has(findingId));
  }

  /**
   * The `minor`/`nit` findings (RV3) carried from the verified receipts of the
   * candidate head whose severity-derived outcome is `pass`: each collected
   * finding has no resolved disposition (`fixed`/`refuted`/`out-of-scope`) in
   * `findingDispositions`. Receipt order is preserved; the returned records
   * are fresh frozen copies.
   */
  carriedMinorFindings(): readonly ReviewFindingRecord[] {
    const resolved = new Set(
      this.record.findingDispositions
        .filter((disposition) => !FindingState.create(disposition.state).value?.isBlocking())
        .map((disposition) => disposition.findingId),
    );
    // Same sets the acceptance use case passes: a major resolved out-of-scope
    // must not demote its receipt, or the receipt's unresolved minors drop.
    const outOfScopeResolvedFindingIds = new Set(
      this.record.findingDispositions
        .filter((disposition) => disposition.state === 'out-of-scope')
        .map((disposition) => disposition.findingId),
    );
    const unresolvedFindingIds = new Set(this.unresolvedFindingIds());
    const carried: ReviewFindingRecord[] = [];
    for (const receipt of effectiveReviewReceipts(this.record)) {
      if (
        receipt.candidateHeadSha !== this.record.candidateHeadSha ||
        receipt.readOnlyVerified !== true
      ) {
        continue;
      }
      if (decideReviewReceiptOutcome(receipt, outOfScopeResolvedFindingIds, unresolvedFindingIds).outcome !== 'pass') {
        continue;
      }
      for (const finding of receipt.findings) {
        if (!isMinorOrNitSeverity(finding.severity) || resolved.has(finding.findingId)) {
          continue;
        }
        carried.push(Object.freeze({ ...finding }));
      }
    }
    return Object.freeze(carried);
  }

  /**
   * Derived explicit blockers: required checks lacking a passing receipt and
   * findings still unresolved. Explicit host exclusions do not waive
   * unrelated failures, so every required check is considered.
   */
  collectBlockers(): readonly string[] {
    const blockers: string[] = [];
    for (const check of this.pendingRequiredChecks()) {
      blockers.push(`required check '${check}' has no passing verification receipt`);
    }
    for (const findingId of this.unresolvedFindingIds()) {
      blockers.push(`finding '${findingId}' is unresolved`);
    }
    return blockers;
  }

  appendVerificationReceipt(receipt: VerificationReceiptRecord, updatedAtIso: string): void {
    if (this.isTerminal()) {
      throw new Error(`Cannot append verification receipt to an assessment in terminal state '${this.record.state}'`);
    }
    const validated = VerificationReceipt.create(receipt);
    if (!validated.success || validated.value === undefined) {
      throw new Error(validated.error?.message ?? 'Invalid verification receipt');
    }
    if (!validated.value.matchesHead(this.record.candidateHeadSha)) {
      throw new Error('Verification receipt belongs to a different head');
    }
    if (validated.value.getAssessmentId() !== this.record.id) {
      throw new Error('Verification receipt belongs to a different assessment');
    }
    this.record = {
      ...this.record,
      verificationReceipts: [...this.record.verificationReceipts, { ...receipt }],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  appendReviewReceipt(receipt: ReviewReceiptRecord, updatedAtIso: string): void {
    if (this.isTerminal()) {
      throw new Error(`Cannot append review receipt to an assessment in terminal state '${this.record.state}'`);
    }
    const validated = ReviewReceipt.create(receipt);
    if (!validated.success || validated.value === undefined) {
      throw new Error(validated.error?.message ?? 'Invalid review receipt');
    }
    if (!validated.value.matchesHead(this.record.candidateHeadSha)) {
      throw new Error('Review receipt belongs to a different head');
    }
    if (validated.value.getAssessmentId() !== this.record.id) {
      throw new Error('Review receipt belongs to a different assessment');
    }
    if (!isReceiptAboutAssessment(validated.value.toRecord(), this.record)) {
      throw new Error('Review receipt is about a different subject than this assessment');
    }
    // KF-33b2: two receipts with one id make their receipt-scoped finding ids
    // collide (unresolvable), so a duplicate id refuses instead of appending.
    if (this.record.reviewReceipts.some((existing) => existing.id === receipt.id)) {
      throw new Error(`Review receipt '${receipt.id}' is already recorded for this assessment`);
    }
    this.record = {
      ...this.record,
      reviewReceipts: [...this.record.reviewReceipts, validated.value.toRecord()],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  /**
   * CRI C7: records that a receipt was discarded for an unresolvable citation and its head re-reviewed.
   * An audit fact only: no receipt and no finding disposition changes; the receipt stops counting only
   * through `effectiveReviewReceipts`, once a later receipt for the head and kind has passed. Idempotent.
   */
  appendReviewSupersession(entry: SupersededReviewReceiptRecord, updatedAtIso: string): void {
    if (this.isTerminal()) {
      throw new Error(`Cannot supersede a review receipt on an assessment in terminal state '${this.record.state}'`);
    }
    if (!isNonEmptyTrimmedString(entry.receiptId) || !isNonEmptyTrimmedString(entry.supersedingReviewKey)) {
      throw new Error('A review supersession requires a receipt id and a superseding review key');
    }
    if (!this.record.reviewReceipts.some((receipt) => receipt.id === entry.receiptId)) {
      throw new Error(`No review receipt '${entry.receiptId}' is recorded for this assessment`);
    }
    if ((this.record.supersededReviewReceipts ?? []).some((existing) => existing.receiptId === entry.receiptId)) {
      return;
    }
    this.record = {
      ...this.record,
      supersededReviewReceipts: [...(this.record.supersededReviewReceipts ?? []), { ...entry }],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  appendFindingDisposition(disposition: FindingDispositionRecord, updatedAtIso: string): void {
    if (this.isTerminal()) {
      throw new Error(`Cannot append finding disposition to an assessment in terminal state '${this.record.state}'`);
    }
    const validated = FindingDisposition.create(disposition);
    if (!validated.success || validated.value === undefined) {
      throw new Error(validated.error?.message ?? 'Invalid finding disposition');
    }
    if (!validated.value.matchesHead(this.record.candidateHeadSha)) {
      throw new Error('Finding disposition belongs to a different head');
    }
    if (validated.value.getAssessmentId() !== this.record.id) {
      throw new Error('Finding disposition belongs to a different assessment');
    }
    this.record = {
      ...this.record,
      findingDispositions: [...this.record.findingDispositions, { ...disposition }],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  /** Issue the scoped acceptance receipt id and close the assessment. */
  accept(acceptanceReceiptId: string, updatedAtIso: string): void {
    if (!isNonEmptyTrimmedString(acceptanceReceiptId)) {
      throw new Error('Acceptance requires a non-empty receipt id');
    }
    if (this.isTerminal()) {
      throw new Error(`Cannot accept an assessment in terminal state '${this.record.state}'`);
    }
    this.record = {
      ...this.record,
      state: 'accepted',
      acceptanceReceiptId,
      blockers: [],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  /** Record the explicit blocker list and hold the assessment open. */
  block(blockers: readonly string[], updatedAtIso: string): void {
    if (!Array.isArray(blockers) || !blockers.every(isNonEmptyTrimmedString)) {
      throw new Error('Blocking requires non-empty blocker strings');
    }
    this.record = {
      ...this.record,
      state: 'blocked',
      acceptanceReceiptId: null,
      blockers: [...blockers],
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  /** A changed head invalidates prior evidence. */
  markStale(updatedAtIso: string): void {
    this.record = {
      ...this.record,
      state: 'stale',
      acceptanceReceiptId: null,
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  reject(updatedAtIso: string): void {
    this.record = {
      ...this.record,
      state: 'rejected',
      acceptanceReceiptId: null,
      revision: this.record.revision + 1,
      updatedAtIso,
    };
  }

  toRecord(): EvidenceAssessmentRecord {
    return {
      ...this.record,
      requiredChecks: [...this.record.requiredChecks],
      verificationReceipts: [...this.record.verificationReceipts],
      reviewReceipts: [...this.record.reviewReceipts],
      findingDispositions: [...this.record.findingDispositions],
      ...(this.record.supersededReviewReceipts === undefined ? {} : { supersededReviewReceipts: this.record.supersededReviewReceipts.map((entry) => ({ ...entry })) }),
      blockers: [...this.record.blockers],
    };
  }
}

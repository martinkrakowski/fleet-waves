// @generated use-case scaffold — refined for step 4.
/**
 * RecordFindingDispositionUseCase resolves one finding with a fix, an
 * evidence-backed refutation, or an out-of-scope marking for the exact head
 * it was raised against. Only the named finding changes: unrelated unresolved
 * findings keep blocking. A disposition of any state may only name a finding
 * id that a single receipt raised, so it can never resolve a same-id finding
 * in another receipt.
 */

import {
  declaredFindingDisposition,
  type EvidenceAssessmentRecord,
  type FindingDispositionRecord,
  type ReviewFindingRecord,
} from '../../domain/evidence-records.js';
import { EvidenceAssessment } from '../../domain/entities/EvidenceAssessment.js';
import { FindingDisposition } from '../../domain/entities/FindingDisposition.js';
import { placeholderEvidenceRefusal, placeholderFindingDispositionField } from '../../domain/placeholder-evidence.js';
import { AssessmentState } from '../../domain/value-objects/AssessmentState.vo.js';
import type { EvidenceAssessmentRepositoryPort } from '../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type {
  RecordFindingDispositionPort,
  RecordFindingDispositionRequest,
  RecordFindingDispositionResult,
} from '../ports/in/RecordFindingDispositionPort.in-port.js';

export interface RecordFindingDispositionDependencies {
  readonly repo: EvidenceAssessmentRepositoryPort;
}

const NOT_IMPLEMENTED = 'Not implemented: RecordFindingDispositionUseCase';

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Every declared field of a disposition except `recordedAtIso`. */
const REPEAT_COMPARISON_FIELDS: readonly (keyof FindingDispositionRecord)[] = [
  'id', 'assessmentId', 'findingId', 'candidateHeadSha', 'state', 'reason', 'evidenceRef', 'recordedBy',
];

/** True when every stored disposition passes the same validation as a new one. */
function hasOnlyValidStoredDispositions(dispositions: readonly FindingDispositionRecord[]): boolean {
  return dispositions.every(
    (entry) => FindingDisposition.create(declaredFindingDisposition(entry)).success,
  );
}

/**
 * True when the latest stored disposition of the incoming finding equals it in
 * every declared field except `recordedAtIso`. Both sides are reduced to their
 * declared fields first, so unknown and reserved keys never make them differ.
 */
function isRepeatOfLatestDisposition(
  dispositions: readonly FindingDispositionRecord[],
  incoming: FindingDispositionRecord,
): boolean {
  const next = declaredFindingDisposition(incoming);
  for (let index = dispositions.length - 1; index >= 0; index -= 1) {
    const candidate = dispositions[index];
    if (candidate === undefined) {
      continue;
    }
    const latest = declaredFindingDisposition(candidate);
    if (latest.findingId !== next.findingId) {
      continue;
    }
    return REPEAT_COMPARISON_FIELDS.every((field) => latest[field] === next[field]);
  }
  return false;
}

/** Apply the disposition to the named finding only; other findings are kept. */
function applyDisposition(
  receiptFindings: readonly ReviewFindingRecord[],
  findingId: string,
  state: 'fixed' | 'refuted' | 'out-of-scope',
  reason: string,
  evidenceRef: string,
): readonly ReviewFindingRecord[] {
  return receiptFindings.map((finding) =>
    finding.findingId === findingId
      ? { ...finding, state, dispositionReason: reason, dispositionEvidenceRef: evidenceRef }
      : { ...finding },
  );
}

export class RecordFindingDispositionUseCase implements RecordFindingDispositionPort {
  constructor(private readonly deps?: RecordFindingDispositionDependencies) {}

  /** Generic entry point kept for callers that hold an untyped use case. */
  async execute(input: unknown): Promise<RecordFindingDispositionResult> {
    return this.run(input as RecordFindingDispositionRequest | undefined);
  }

  async recordFindingDisposition(
    request: RecordFindingDispositionRequest,
  ): Promise<RecordFindingDispositionResult> {
    return this.run(request);
  }

  private async run(
    request?: RecordFindingDispositionRequest,
  ): Promise<RecordFindingDispositionResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error(NOT_IMPLEMENTED);
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a rejection.
    if (typeof request !== 'object' || request === null) {
      throw new Error(NOT_IMPLEMENTED);
    }
    const deps = this.deps;

    if (
      !isNonEmptyTrimmedString(request.assessmentId) ||
      typeof request.disposition !== 'object' ||
      request.disposition === null
    ) {
      return { outcome: 'rejected', reason: 'Recording requires an assessmentId and a disposition' };
    }
    const disposition = request.disposition;

    // Malformed dispositions are typed rejections, never throws.
    const validatedDisposition = FindingDisposition.create(disposition);
    if (!validatedDisposition.success || validatedDisposition.value === undefined) {
      return {
        outcome: 'rejected',
        reason: validatedDisposition.error?.message ?? 'Invalid finding disposition',
      };
    }

    const dispositionState = disposition.state;

    const assessment = await deps.repo.findAssessmentById(request.assessmentId);
    if (assessment === null) {
      return { outcome: 'rejected', reason: 'Assessment not found' };
    }
    if (
      dispositionState !== 'fixed' &&
      dispositionState !== 'refuted' &&
      dispositionState !== 'out-of-scope'
    ) {
      return {
        outcome: 'rejected',
        reason: 'A finding must be resolved as fixed, refuted or out-of-scope; an unresolved state is not a disposition',
      };
    }
    if (
      !isNonEmptyTrimmedString(disposition.reason) ||
      !isNonEmptyTrimmedString(disposition.evidenceRef)
    ) {
      return {
        outcome: 'rejected',
        reason: 'A finding disposition requires a reason and an evidence reference',
      };
    }
    const placeholderField = placeholderFindingDispositionField(disposition);
    if (placeholderField !== null) {
      return { outcome: 'rejected', reason: placeholderEvidenceRefusal('Finding disposition', placeholderField) };
    }
    if (disposition.candidateHeadSha !== assessment.candidateHeadSha) {
      return {
        outcome: 'rejected',
        reason: `Finding disposition belongs to head ${disposition.candidateHeadSha}, not the assessed head ${assessment.candidateHeadSha}`,
      };
    }
    if (disposition.assessmentId !== assessment.id) {
      return {
        outcome: 'rejected',
        reason: `Finding disposition belongs to assessment ${disposition.assessmentId}, not ${assessment.id}`,
      };
    }
    if (
      !isNonEmptyTrimmedString(disposition.findingId) ||
      !assessment.reviewReceipts.some((receipt) =>
        receipt.findings.some((finding) => finding.findingId === disposition.findingId),
      )
    ) {
      return {
        outcome: 'rejected',
        reason: `No finding '${disposition.findingId}' was raised for assessment ${assessment.id}`,
      };
    }
    if (
      assessment.reviewReceipts.filter((receipt) =>
        receipt.findings.some((finding) => finding.findingId === disposition.findingId),
      ).length > 1
    ) {
      return {
        outcome: 'rejected',
        reason: 'A finding disposition needs a finding id raised by exactly one receipt',
      };
    }
    if (AssessmentState.create(assessment.state).value?.isTerminal()) {
      return {
        outcome: 'rejected',
        reason: `Assessment '${assessment.id}' is in terminal state '${assessment.state}'`,
      };
    }
    // A malformed stored disposition must not pass as a repeat of a valid one.
    if (!hasOnlyValidStoredDispositions(assessment.findingDispositions)) {
      return { outcome: 'rejected', reason: 'EvidenceAssessment contains an invalid finding disposition' };
    }
    // A stopped process can record the same disposition again before seeing its
    // own result: the latest stored one already carries this fact, so save nothing.
    if (isRepeatOfLatestDisposition(assessment.findingDispositions, disposition)) {
      return { outcome: 'recorded', assessment };
    }

    const updated: EvidenceAssessmentRecord = {
      ...assessment,
      reviewReceipts: assessment.reviewReceipts.map((receipt) => ({
        ...receipt,
        findings: applyDisposition(
          receipt.findings,
          disposition.findingId,
          dispositionState,
          disposition.reason,
          disposition.evidenceRef,
        ),
      })),
      findingDispositions: [...assessment.findingDispositions, declaredFindingDisposition(disposition)],
      revision: assessment.revision + 1,
      updatedAtIso: isNonEmptyTrimmedString(request.nowIso) ? request.nowIso : new Date().toISOString(),
    };
    const blockers = EvidenceAssessment.fromRecord(updated).collectBlockers();
    const saved: EvidenceAssessmentRecord = {
      ...updated,
      state: blockers.length > 0 ? 'blocked' : 'pending',
      blockers: [...blockers],
    };
    await deps.repo.saveAssessment(saved);
    return { outcome: 'recorded', assessment: saved };
  }
}
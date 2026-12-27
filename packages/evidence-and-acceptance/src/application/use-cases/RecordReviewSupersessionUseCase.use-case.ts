/**
 * RecordReviewSupersessionUseCase (CRI C7): appends the supersession fact for one review receipt. It never
 * touches a receipt, a finding or a disposition, and it recomputes the derived blockers from the effective
 * receipts, so the assessment stays blocked until the re-review has passed.
 */

import { EvidenceAssessment } from '../../domain/entities/EvidenceAssessment.js';
import type { EvidenceAssessmentRecord } from '../../domain/evidence-records.js';
import type {
  RecordReviewSupersessionPort,
  RecordReviewSupersessionRequest,
  RecordReviewSupersessionResult,
} from '../ports/in/RecordReviewSupersessionPort.in-port.js';
import type { EvidenceAssessmentRepositoryPort } from '../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';

export interface RecordReviewSupersessionDependencies {
  readonly repo: EvidenceAssessmentRepositoryPort;
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export class RecordReviewSupersessionUseCase implements RecordReviewSupersessionPort {
  constructor(private readonly deps: RecordReviewSupersessionDependencies) {}

  async recordReviewSupersession(request: RecordReviewSupersessionRequest): Promise<RecordReviewSupersessionResult> {
    if (
      typeof request !== 'object' || request === null ||
      !isNonEmptyTrimmedString(request.assessmentId) ||
      !isNonEmptyTrimmedString(request.receiptId) ||
      !isNonEmptyTrimmedString(request.candidateHeadSha) ||
      !isNonEmptyTrimmedString(request.supersedingReviewKey)
    ) {
      return { outcome: 'rejected', reason: 'A review supersession needs an assessment, a receipt, a head and a superseding review key' };
    }
    let found: EvidenceAssessmentRecord | null;
    try {
      found = await this.deps.repo.findAssessmentById(request.assessmentId);
    } catch {
      return { outcome: 'unavailable', reason: 'assessment-store-unreadable' };
    }
    if (found === null || found === undefined) {
      return { outcome: 'rejected', reason: `No assessment '${request.assessmentId}'` };
    }
    if (found.candidateHeadSha !== request.candidateHeadSha) {
      return { outcome: 'rejected', reason: 'The supersession belongs to a different head than the assessed one' };
    }
    const created = EvidenceAssessment.create(found);
    if (!created.success || created.value === undefined) {
      return { outcome: 'rejected', reason: 'The assessment record is not valid' };
    }
    const nowIso = isNonEmptyTrimmedString(request.nowIso) ? request.nowIso : new Date().toISOString();
    const assessment = created.value;
    try {
      assessment.appendReviewSupersession(
        { receiptId: request.receiptId, supersedingReviewKey: request.supersedingReviewKey, recordedAtIso: nowIso },
        nowIso,
      );
    } catch (error) {
      return { outcome: 'rejected', reason: error instanceof Error ? error.message : 'The supersession was refused' };
    }
    const updated: EvidenceAssessmentRecord = assessment.toRecord();
    // An unchanged revision means the supersession is already recorded: nothing to save.
    if (updated.revision === found.revision) {
      return { outcome: 'recorded', assessment: found };
    }
    const blockers = EvidenceAssessment.fromRecord(updated).collectBlockers();
    const saved: EvidenceAssessmentRecord = {
      ...updated,
      state: blockers.length > 0 ? 'blocked' : 'pending',
      blockers: [...blockers],
    };
    try {
      await this.deps.repo.saveAssessment(saved);
    } catch {
      return { outcome: 'unavailable', reason: 'assessment-store-write-failed' };
    }
    return { outcome: 'recorded', assessment: saved };
  }
}

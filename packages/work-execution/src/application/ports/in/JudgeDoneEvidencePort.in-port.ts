/**
 * JudgeDoneEvidencePort: reports whether one work order's merged forge evidence
 * covers its owned paths. An unreadable work order or forge answer is unknown.
 * It writes nothing and closes nothing.
 */

import type { DoneEvidenceDecision } from '../../../domain/done-evidence.js';

export interface JudgeDoneEvidenceRequest {
  readonly workOrderId: string;
}

export interface JudgeDoneEvidencePort {
  execute(request: JudgeDoneEvidenceRequest): Promise<DoneEvidenceDecision>;
}

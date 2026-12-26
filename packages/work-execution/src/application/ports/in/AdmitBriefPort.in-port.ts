// @generated inbound contract scaffold — refined.
/** See this context's contracts registry in manifest.yaml. */
import type { AdmissionReason, AdmissionVerdict } from '../../../domain/brief-admission.js';

export interface AdmitBriefRequest {
  readonly workOrderId: string;
  /** The checkout the pinned commit is read from. Not part of the digest. */
  readonly repositoryPath: string;
  /** 40 or 64 lowercase hex characters. */
  readonly baseCommit: string;
  readonly dispatch: string;
  readonly notes: string;
  /** Absent compares `notes` with itself; an empty string is refused. */
  readonly candidateNotes?: string;
  readonly batchIds: readonly string[];
}

export type AdmitBriefOutcome = 'ready' | 'blocked' | 'unknown';

export type AdmitBriefReason = AdmissionReason | 'too-long' | 'store-unreadable' | 'store-full' | 'store-unwritable';

export interface AdmitBriefResult {
  readonly outcome: AdmitBriefOutcome;
  readonly verdict: AdmissionVerdict;
  readonly reason: AdmitBriefReason;
  /** Present, with `base`, only for a result that names a stored record. */
  readonly digest?: string;
  readonly base?: string;
  /**
   * Advice that never changes the verdict and is not stored: `test-not-listed: <path>` for an existing test of an
   * owned module that the brief does not own, or `test-reference-check-unreadable`.
   */
  readonly warnings?: readonly string[];
}

export interface AdmitBriefPort {
  execute(request: AdmitBriefRequest): Promise<AdmitBriefResult>;
}

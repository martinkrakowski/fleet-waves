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
  /** Whether the unit's project is gated by the platform's own CI gate; absent means `false`, never guessed. */
  readonly platformGate?: boolean;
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
   * owned module that the brief does not own, `test-reference-check-unreadable`,
   * `real-command-not-tested: <path>` for an owned source file that starts this repository's own program while no
   * required test title names a run of it, `real-command-check-unreadable: <path>` when such a file could not be
   * read, `work-on-base: all <n> required test titles exist`, `work-on-base: merged as <order>`,
   * `work-on-base-check-unreadable`, `measured-rule: <rule>` or `measured-rule: <rule>: <subject>` for a measured
   * brief rule, or `measured-rules-check-unreadable`.
   */
  readonly warnings?: readonly string[];
}

export interface ReportWorkOnBaseRequest {
  /** The checkout the pinned commit is read from. */
  readonly repositoryPath: string;
  /** 40 or 64 lowercase hex characters. */
  readonly baseCommit: string;
  /** The brief text alone. */
  readonly dispatch: string;
}

export type ReportWorkOnBaseReason = 'invalid-input' | 'too-long' | 'work-on-base-check-unreadable';

export type ReportWorkOnBaseResult =
  | {
      readonly outcome: 'reported';
      readonly findings: readonly string[];
      /** Advisory unlisted-test warnings, absent when there are none. Never changes the outcome or findings. */
      readonly testWarnings?: readonly string[];
    }
  | { readonly outcome: 'unknown'; readonly reason: ReportWorkOnBaseReason };

export interface AdmitBriefPort {
  execute(request: AdmitBriefRequest): Promise<AdmitBriefResult>;
  /**
   * Answers the work-on-base question for a brief text alone, without reading or writing any store. A brief that
   * names neither a test title nor a unit id is `unknown`: the base was never asked.
   */
  reportWorkOnBase?(request: ReportWorkOnBaseRequest): Promise<ReportWorkOnBaseResult>;
}

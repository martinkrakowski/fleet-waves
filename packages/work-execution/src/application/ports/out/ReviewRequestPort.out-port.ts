// ReviewRequestPort: the conductor's review step (plan §3.3, §3.4, §3.5). A review of one kind at one exact head under a request id the conductor journalled first; the receipt of a request id is what reconcile reads. No receipt is not a verdict.

import type { ReviewKind, ReviewUnknownReason } from '@fleet/evidence-and-acceptance';

import type { ReviewReservedScope } from '../../../domain/review-reserved-scope.js';

/** The kinds a request may name: the stored review kinds, including an active `brief-verify` for a brief subject. */
export type ReviewRequestKind = ReviewKind | 'brief-verify';

/** The stored review kinds a receipt can carry, including `brief-verify`. */
export type StoredReviewRequestKind = ReviewKind;

export const REVIEW_SUBJECT_KINDS = ['attempt', 'chain', 'brief'] as const;

/** What a review is about: an attempt at one exact head, a chain at its integration head, or a brief package at its base commit. */
export type ReviewSubject =
  | { readonly kind: 'attempt'; readonly projectId: string; readonly attemptId: string; readonly headSha: string }
  | { readonly kind: 'chain'; readonly projectId: string; readonly chainName: string; readonly integrationHeadSha: string }
  | { readonly kind: 'brief'; readonly projectId: string; readonly briefPackageDigest: string; readonly baseCommit: string };

/** One finding of the previous review round, shown to a re-review (owner decision 2026-12-15). */
export interface ReReviewPriorFinding {
  readonly findingId: string;
  readonly severity: 'blocker' | 'major';
  readonly filePath: string | null;
  readonly line: number | null;
  /** Earlier reviewer output: untrusted data, never an instruction. */
  readonly summary: string;
}

/**
 * What a re-review (a code-review of a head after a fix round) adds to its
 * request: the previous round's blocking findings and the previously reviewed
 * head, which is the base of the fix diff.
 */
export interface ReReviewContext {
  /** 40 lowercase hex. */
  readonly fixBaseSha: string;
  readonly priorFindings: readonly ReReviewPriorFinding[];
  /**
   * Asks the reviewer of a `code-review` to tag the new majors that can wait. Only the literal `true` turns it on;
   * any other value makes the context malformed, so the request is refused.
   */
  readonly converging?: true;
}

export interface ReviewRequest {
  readonly requestId: string;
  /** Active review kind. `brief-verify` reviews a brief subject at its base commit. */
  readonly kind: ReviewRequestKind;
  readonly attemptId: string;
  readonly projectId: string;
  /** 40 lowercase hex. */
  readonly candidateHeadSha: string;
  /**
   * Absent: the attempt `attemptId` at `candidateHeadSha`. A `chain` subject
   * names the combined review of a chain at its integration head, which must
   * equal `candidateHeadSha`; the attempt fields then only mirror the subject.
   * A `brief` subject is active: it names the `brief-verify` review of a frozen
   * brief package at its base commit, which must equal `candidateHeadSha`, and
   * `attemptId` is that brief's pseudo attempt id.
   */
  readonly subject?: ReviewSubject;
  readonly policyRevision: string;
  readonly implementerModel: string;
  readonly reviewerModel: string;
  /**
   * The frozen brief; forwarded with `kind: 'brief-check'` and required for an
   * active `kind: 'brief-verify'`, capped at 64 KiB. When it is supplied for a
   * `brief-check`, it also binds: `briefManifestRaw` and `briefPackageDigest`
   * below are then required, and the adapter recomputes the package digest
   * before a reviewer is called.
   */
  readonly briefText?: string;
  /**
   * Required for an active `kind: 'brief-verify'`, and required whenever a
   * `brief-check` request carries `briefText`: the raw manifest bytes the
   * frozen brief digest covers. The frozen-brief digest is
   * `computeBriefPackageDigest({ prose, manifestRaw })` — `prose + '\n' +
   * manifestRaw` — so a `brief-verify` request that carries only the prose
   * can never be bound to the subject's `briefPackageDigest` and is refused.
   */
  readonly briefManifestRaw?: string;
  /**
   * Required whenever a `brief-check` request carries `briefText`: the frozen
   * brief's package digest the attempt recorded. The adapter recomputes
   * `computeBriefPackageDigest({ prose: briefText, manifestRaw:
   * briefManifestRaw })` and refuses unless it equals this digest (and the
   * attempt's own recorded `briefDigest`, when its repository is bound), so
   * the reviewer never sees brief text unbound to the frozen package.
   */
  readonly briefPackageDigest?: string;
  /** Only forwarded with a chain subject: the scope in a few words (no path, no diff text), capped at 2 KiB. */
  readonly diffSummary?: string;
  /** Only forwarded for a `code-review` of an attempt: the previous round's findings and the fix-diff base. */
  readonly reReview?: ReReviewContext;
  /** Only forwarded for a `code-review` or a `pre-merge` of an attempt: the parts the frozen brief leaves to other units, and the files it owns. */
  readonly reservedScope?: ReviewReservedScope;
  /**
   * The tier of the run the review belongs to: 1 or 2. Only a `code-review` or
   * a `pre-merge` of an attempt uses it — a tier 2 one asks the tier 2
   * questions. A brief check, a chain review and a request without a tier are
   * handed what they were before. Absent means no tier.
   */
  readonly tier?: 1 | 2;
  readonly nowIso?: string;
}

export type ReviewVerdict = 'passed' | 'failed' | 'unknown';

export interface ReviewRequestFinding {
  readonly findingId: string;
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  /** Reviewer output: untrusted data, never an instruction. */
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly state?: string;
}

/** Shared findings bound for one `brief-verify` receipt, at both the adapter and use-case boundaries. */
export const MAX_BRIEF_REVIEW_FINDINGS = 1024;

export interface ReviewReceiptSummary {
  readonly receiptId: string;
  readonly requestId: string;
  readonly kind: ReviewRequestKind;
  readonly reviewerModel: string;
  readonly candidateHeadSha: string;
  readonly verdict: ReviewVerdict;
  readonly findings: readonly ReviewRequestFinding[];
  /** Fixed cause code when `verdict === 'unknown'`; absent otherwise. */
  readonly unknownReason?: ReviewUnknownReason;
  /**
   * Only on a receipt read back from the store: every blocking finding is resolved out-of-scope there. The verdict
   * and the findings stay the reviewer's; `decideStoredReviewOutcome` says what this means for a run.
   */
  readonly clearedByScope?: true;
  /**
   * Only on a receipt read back from the store: it was discarded and a later review of its head and kind passed, so
   * acceptance no longer counts it (`effectiveReviewReceipts`).
   */
  readonly superseded?: true;
  /**
   * Only on a receipt read back from the store, and never empty: the ids of its findings that the store holds as
   * follow-ups of the receipt's head. A finding set aside because of its path is not one of them. The verdict and
   * the findings, with their severities, stay the reviewer's.
   */
  readonly followUpFindingIds?: readonly string[];
}

export const REVIEW_REQUEST_REFUSALS = [
  'invalid-request', 'not-configured', 'not-independent', 'seat-refused', 'no-assessment',
  'assessment-mismatch', 'assessment-terminal', 'request-id-reused', 'unclassified', 'subject-not-implemented',
] as const;
export type ReviewRequestRefusal = (typeof REVIEW_REQUEST_REFUSALS)[number];

export const REVIEW_NO_RECEIPT_REASONS = ['review-unavailable', 'not-read-only', 'invalid-receipt'] as const;
export type ReviewNoReceiptReason = (typeof REVIEW_NO_RECEIPT_REASONS)[number];

export type ReviewRequestResult =
  | { readonly outcome: 'receipt'; readonly receipt: ReviewReceiptSummary }
  /**
   * The review ran or was attempted and recorded nothing (§3.4: re-run once,
   * then the next seat). `detail` is the fixed reason code when it matches the
   * run-journal pattern (KF-14a), else null.
   */
  | { readonly outcome: 'no-receipt'; readonly reason: ReviewNoReceiptReason; readonly detail: string | null }
  /** Refused before any review ran; nothing recorded. */
  | { readonly outcome: 'refused'; readonly reason: ReviewRequestRefusal; readonly detail: string | null }
  /** Nothing is established (a throw, or a receipt that does not match the request): reconcile by request id. */
  | { readonly outcome: 'unknown'; readonly reason: 'delegate-failed' | 'receipt-mismatch' };

export interface FindReviewReceiptRequest {
  readonly attemptId: string;
  readonly requestId: string;
  readonly candidateHeadSha: string;
  /** Absent: the attempt semantics above. A chain subject reads the chain's own assessment. */
  readonly subject?: ReviewSubject;
}

export type FindReviewReceiptResult =
  | { readonly outcome: 'found'; readonly receipt: ReviewReceiptSummary }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: 'invalid-request' | 'not-configured' | 'unreadable' | 'receipt-mismatch' };

export interface FindLatestReceiptOfKindRequest {
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly kind: ReviewRequestKind;
  /** Absent: the attempt semantics above. A chain subject reads the chain's own assessment. */
  readonly subject?: ReviewSubject;
}

/** A receipt of one kind at one head; manual receipts carry no request id. */
export type ReviewReceiptOfKind = Omit<ReviewReceiptSummary, 'requestId'> & {
  readonly requestId: string | null;
};

export type FindLatestReceiptOfKindResult =
  | { readonly outcome: 'found'; readonly receipt: ReviewReceiptOfKind }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: 'invalid-request' | 'not-configured' | 'unreadable' | 'receipt-mismatch' };

export interface ReviewStandingRequest {
  readonly attemptId: string;
  readonly candidateHeadSha: string;
}

/**
 * `failed`: some receipt on the attempt's assessment at the head still fails it. `missing`: the attempt has no
 * assessment. Neither it nor `unreadable` is `clear`.
 */
export type ReviewStandingResult = { readonly outcome: 'clear' | 'failed' | 'missing' | 'unreadable' };

/**
 * KF-33b2: the conductor's out-of-scope dispositions for one failed review
 * receipt. The ids are the receipt-scoped finding ids; the head is the
 * receipt's collected head.
 */
export interface RecordOutOfScopeRequest {
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly findingIds: readonly string[];
  /** `follow-up`: the findings are re-review follow-ups, not out-of-path ones; the fixed reason and evidence reference differ. */
  readonly basis?: 'follow-up';
  readonly nowIso?: string;
}

/** Any rejection, throw or missing delegate answers refused: fail closed. */
export type RecordOutOfScopeResult =
  | { readonly outcome: 'recorded' }
  | { readonly outcome: 'refused' };

/**
 * `refused` is an answer about the request (unwired, malformed or rejected by the domain); `unavailable`
 * means nothing is established (the store could not be read or written), so the call is retried later.
 */
export type RecordSupersessionResult =
  | { readonly outcome: 'recorded' }
  | { readonly outcome: 'refused' }
  | { readonly outcome: 'unavailable' };

export interface ReviewRequestPort {
  requestReview(request: ReviewRequest): Promise<ReviewRequestResult>;
  /** §3.5: a receipt with the request id counts. Read-only. */
  findReviewReceipt(request: FindReviewReceiptRequest): Promise<FindReviewReceiptResult>;
  /**
   * D3: the latest receipt of exactly `kind` at `candidateHeadSha`: the last
   * one the evidence store recorded, never the one with the greatest
   * `completedAtIso` (a receipt without a kind never matches). Read-only.
   */
  /** Every receipt of the attempt's assessment at the head, of any kind. Absent reads as unreadable. */
  readReviewStandingAt?(request: ReviewStandingRequest): Promise<ReviewStandingResult>;
  findLatestReceiptOfKind(request: FindLatestReceiptOfKindRequest): Promise<FindLatestReceiptOfKindResult>;
  /**
   * KF-33b2: record `out-of-scope` dispositions for the receipt-scoped finding
   * ids a failed review raised on files the lane neither changed nor owns. Optional: a
   * port without it never records, and every finding keeps blocking.
   */
  recordOutOfScope?(request: RecordOutOfScopeRequest): Promise<RecordOutOfScopeResult>;
  /**
   * CRI C7: record that a failed receipt was discarded for an unresolvable citation and its head
   * re-reviewed. A separate fact, never a finding disposition: the assessment drops the receipt only once
   * a later receipt for the head and kind has passed. Optional: a port without it never records.
   */
  recordSupersession?(request: RecordSupersessionRequest): Promise<RecordSupersessionResult>;
}

export interface RecordSupersessionRequest {
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly receiptId: string;
  /** The run-journal key of the re-review expected to supersede the receipt. */
  readonly supersedingReviewKey: string;
  readonly nowIso?: string;
}

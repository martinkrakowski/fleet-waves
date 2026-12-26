// @generated use-case scaffold — refined for step 4.
/**
 * RequestIndependentReviewUseCase binds a read-only review of one exact head
 * to its evidence. The reviewer must be a different underlying model from the
 * implementer: changing the provider seat prefix is not independence.
 */

import type {
  EvidenceAssessmentRecord,
  ReceiptSubject,
  ReviewFindingCitation,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '../../domain/evidence-records.js';
import {
  REVIEW_KINDS,
  REVIEW_REQUEST_ID_PATTERN,
  assessmentIdForBrief,
  assessmentIdForChain,
  attemptIdForBrief,
  attemptIdForChain,
  isValidBriefPackageDigest,
  isValidBriefProjectId,
  isValidChainName,
  receiptSubjectOf,
} from '../../domain/evidence-records.js';
import {
  MAX_CITATION_FINDINGS,
  classifyFindingCitation,
  type CitationRefusalReason,
} from '../../domain/finding-citations.js';
import { EvidenceAssessment } from '../../domain/entities/EvidenceAssessment.js';
import { AssessmentState } from '../../domain/value-objects/AssessmentState.vo.js';
import { ReviewReceipt, isSameModelFamily, underlyingModelFamily } from '../../domain/entities/ReviewReceipt.js';
import { scopeFindingIdsToReceipt } from './RecordReviewReceiptUseCase.use-case.js';
import { carriesReservedScope } from '../../domain/review-reserved-scope.js';
import { placeholderEvidenceRefusal, placeholderReviewReceiptField } from '../../domain/placeholder-evidence.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type { EvidenceArchivePort } from '../ports/out/EvidenceArchivePort.out-port.js';
import type { IndependentReviewPort, ReviewTransportDiagnostic, ReviewUnavailableCode } from '../ports/out/IndependentReviewPort.out-port.js';
import type { EvidenceSeatPolicyPort } from '../ports/out/EvidenceSeatPolicyPort.out-port.js';
import type {
  RequestIndependentReviewPort,
  RequestIndependentReviewRequest,
  RequestIndependentReviewResult,
  ReviewRejection,
} from '../ports/in/RequestIndependentReviewPort.in-port.js';

export interface RequestIndependentReviewDependencies {
  readonly repo: EvidenceAssessmentRepositoryPort;
  readonly reviewer: IndependentReviewPort;
  readonly archive: EvidenceArchivePort;
  readonly seatPolicy?: EvidenceSeatPolicyPort;
}

const NOT_IMPLEMENTED = 'Not implemented: RequestIndependentReviewUseCase';
/** Saves of one finished review in all, the first included. */
const MAX_SAVE_ATTEMPTS = 3;

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Reviewer independence is judged on the underlying model, not the seat. */
function sharesUnderlyingModel(implementerModel: string, reviewerModel: string): boolean {
  return (
    implementerModel === reviewerModel ||
    isSameModelFamily(
      underlyingModelFamily(implementerModel),
      underlyingModelFamily(reviewerModel),
    )
  );
}

/** A rejection that carries the typed code only for conductor requests (those with a requestId). */
function rejectedFor(
  request: RequestIndependentReviewRequest,
  rejection: ReviewRejection,
  reason: string,
  code?: ReviewUnavailableCode | 'not-read-only' | 'invalid-receipt',
  diagnostic?: ReviewTransportDiagnostic,
): RequestIndependentReviewResult {
  return request.requestId !== undefined
    ? {
        outcome: 'rejected',
        reason,
        rejection,
        ...(code !== undefined ? { code } : {}),
        ...(diagnostic !== undefined ? { diagnostic } : {}),
      }
    : { outcome: 'rejected', reason };
}

/**
 * KF-33b2: the deterministic receipt id of a manual review (no requestId).
 * When an existing receipt already carries it — a second manual review on the
 * same head — the id is suffixed with the receipt count, before the finding
 * ids are scoped to it, so two receipts never share one id.
 */
function manualReceiptIdOf(
  assessmentId: string,
  candidateHeadSha: string,
  existing: { readonly reviewReceipts: readonly { readonly id: string }[] },
): string {
  const base = 'rr-' + assessmentId + '-' + candidateHeadSha.slice(0, 8);
  return existing.reviewReceipts.some((receipt) => receipt.id === base)
    ? base + '-' + existing.reviewReceipts.length
    : base;
}

const HEAD_PATTERN = /^[0-9a-f]{40}$/;

/** Sentinel of `ownDescriptor` for a property whose descriptor cannot be read. */
const UNREADABLE_DESCRIPTOR = Symbol('unreadable-descriptor');

/** The descriptor of an own property, read without running a getter; `undefined` when there is none. */
function ownDescriptor(
  source: unknown,
  key: PropertyKey,
): PropertyDescriptor | typeof UNREADABLE_DESCRIPTOR | undefined {
  try {
    if (typeof source !== 'object' || source === null) {
      return undefined;
    }
    return Object.getOwnPropertyDescriptor(source, key);
  } catch {
    return UNREADABLE_DESCRIPTOR;
  }
}

function ownValue(source: unknown, key: string): unknown {
  const descriptor = ownDescriptor(source, key);
  return descriptor === UNREADABLE_DESCRIPTOR ? undefined : descriptor?.value;
}

/** The value of an own data property; `null` when it is absent, an accessor or unreadable. */
function ownDataValue(source: unknown, key: PropertyKey): { readonly value: unknown } | null {
  const descriptor = ownDescriptor(source, key);
  if (descriptor === UNREADABLE_DESCRIPTOR || descriptor === undefined || !('value' in descriptor)) {
    return null;
  }
  return { value: descriptor.value };
}

const FINDING_INPUT_FIELDS = ['findingId', 'severity', 'summary', 'filePath', 'line'] as const;

type FindingInput = Pick<ReviewFindingRecord, (typeof FINDING_INPUT_FIELDS)[number]>;

/** The declared input fields of one finding, read once; `null` when the finding is malformed. */
function findingInputOf(finding: unknown): FindingInput | null {
  const values: Record<string, unknown> = {};
  for (const field of FINDING_INPUT_FIELDS) {
    const read = ownDataValue(finding, field);
    if (read === null) {
      return null;
    }
    values[field] = read.value;
  }
  const { filePath, line } = values;
  const isPathValid = filePath === null || typeof filePath === 'string';
  const isLineValid = line === null || Number.isInteger(line);
  // The other three fields are checked by the receipt's own validation.
  return !Array.isArray(finding) && isPathValid && isLineValid ? (values as unknown as FindingInput) : null;
}

type CitationStep<T> = { readonly refusal: CitationRefusalReason } | { readonly value: T };

/** The class of one finding; `diff` is `undefined` when the caller supplied none. */
function citationClassOf(finding: FindingInput, diff: unknown): CitationStep<ReviewFindingCitation> {
  if (diff === undefined) {
    return { value: 'unknown' };
  }
  const classified = classifyFindingCitation({ filePath: finding.filePath, line: finding.line }, diff);
  return classified.ok ? { value: classified.value } : { refusal: classified.reason };
}

/**
 * The findings a completed review stores: fresh records of the declared input fields, unresolved (a
 * reviewer-reported state is not a disposition), each with its citation class. A seat-supplied class is never read.
 */
function classifiedFindings(
  request: RequestIndependentReviewRequest,
  findings: unknown,
): CitationStep<ReviewFindingRecord[]> {
  const diff = ownDescriptor(request, 'citationDiff');
  if (diff === UNREADABLE_DESCRIPTOR || (diff !== undefined && !('value' in diff))) {
    return { refusal: 'malformed-diff' };
  }
  const length = ownDataValue(findings, 'length')?.value;
  if (typeof length !== 'number' || !Array.isArray(findings)) {
    return { refusal: 'malformed-finding' };
  }
  if (length > MAX_CITATION_FINDINGS) {
    return { refusal: 'budget-exhausted' };
  }
  const classified: ReviewFindingRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    const finding = findingInputOf(ownDataValue(findings, index)?.value);
    if (finding === null) {
      return { refusal: 'malformed-finding' };
    }
    const citation = citationClassOf(finding, diff?.value);
    if ('refusal' in citation) {
      return citation;
    }
    classified.push({
      ...finding,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
      citationClass: citation.value,
    });
  }
  return { value: classified };
}

function nowIsoOf(request: RequestIndependentReviewRequest): string {
  return isNonEmptyTrimmedString(request.nowIso) ? request.nowIso : new Date().toISOString();
}

/** The two pseudo attempt id prefixes belong to chain and brief reviews; the attempt path may not use them. */
function isReservedAttemptId(value: unknown): boolean {
  return typeof value === 'string' && (value.startsWith('chain:') || value.startsWith('brief:'));
}

/** The attempt path of a request: refused for a brief-verify or a reserved pseudo attempt id. */
function attemptPathSubject(request: RequestIndependentReviewRequest): 'invalid' | undefined {
  if (request.kind === 'brief-verify' || isReservedAttemptId(request.attemptId)) {
    return 'invalid';
  }
  return undefined;
}

/** The exact chain condition block, inverted: true when the chain subject matches the request's own ids. */
function isValidChainSubject(request: RequestIndependentReviewRequest, subject: ReceiptSubject): boolean {
  return (
    subject.chainName !== null &&
    subject.integrationHeadSha !== null &&
    isValidChainName(subject.chainName) &&
    subject.attemptId === null &&
    subject.briefPackageDigest === null &&
    subject.baseCommit === null &&
    HEAD_PATTERN.test(subject.integrationHeadSha) &&
    subject.projectId === request.projectId &&
    subject.integrationHeadSha === request.candidateHeadSha &&
    request.attemptId === attemptIdForChain(subject.projectId, subject.chainName) &&
    request.assessmentId === assessmentIdForChain(subject.projectId, subject.chainName) &&
    request.kind === 'pre-merge' &&
    typeof request.requestId === 'string' &&
    REVIEW_REQUEST_ID_PATTERN.test(request.requestId)
  );
}

/** The exact brief condition set: true only when every field of the brief subject agrees with the request. */
function isValidBriefSubject(request: RequestIndependentReviewRequest, subject: ReceiptSubject): boolean {
  if (
    subject.attemptId !== null ||
    subject.chainName !== null ||
    subject.integrationHeadSha !== null ||
    !isValidBriefProjectId(subject.projectId) ||
    subject.projectId !== request.projectId ||
    request.kind !== 'brief-verify' ||
    typeof request.requestId !== 'string' ||
    !REVIEW_REQUEST_ID_PATTERN.test(request.requestId)
  ) {
    return false;
  }
  if (!isValidBriefPackageDigest(subject.briefPackageDigest)) {
    return false;
  }
  return (
    subject.baseCommit !== null &&
    HEAD_PATTERN.test(subject.baseCommit) &&
    subject.baseCommit === request.candidateHeadSha &&
    request.attemptId === attemptIdForBrief(subject.projectId, subject.briefPackageDigest) &&
    request.assessmentId === assessmentIdForBrief(subject.projectId, subject.briefPackageDigest)
  );
}

/**
 * The review subject of a request: `undefined` when the request carries no
 * subject or names its own attempt (the attempt path), `'invalid'` for an
 * unknown kind, or a chain or brief subject that does not match the request's
 * own ids (project, pseudo attempt id, assessment id, head), is not the kind's
 * review, or has no well-formed request id. Read through own properties only.
 */
function reviewSubjectOf(request: RequestIndependentReviewRequest): ReceiptSubject | 'invalid' | undefined {
  const raw = ownValue(request, 'subject');
  if (raw === undefined) {
    return attemptPathSubject(request);
  }
  const subject = receiptSubjectOf({
    subject: raw,
    projectId: ownValue(request, 'projectId'),
    attemptId: ownValue(request, 'attemptId'),
  });
  if (subject === null) {
    return 'invalid';
  }
  if (subject.kind === 'attempt') {
    if (subject.projectId === request.projectId && subject.attemptId === request.attemptId) {
      return attemptPathSubject(request);
    }
    return 'invalid';
  }
  if (subject.kind === 'chain') {
    return isValidChainSubject(request, subject) ? subject : 'invalid';
  }
  if (subject.kind === 'brief') {
    return isValidBriefSubject(request, subject) ? subject : 'invalid';
  }
  return 'invalid';
}

/** True when a stored receipt is the combined review of exactly this subject, matched per kind. */
function isSubjectReceiptOf(receipt: ReviewReceiptRecord, subject: ReceiptSubject): boolean {
  const stored = receiptSubjectOf(receipt);
  if (stored === null || stored.kind !== subject.kind || stored.projectId !== subject.projectId) {
    return false;
  }
  if (subject.kind === 'chain') {
    return stored.chainName === subject.chainName && stored.integrationHeadSha === subject.integrationHeadSha;
  }
  if (subject.kind === 'brief') {
    return (
      stored.briefPackageDigest === subject.briefPackageDigest &&
      stored.baseCommit === subject.baseCommit &&
      receipt.kind === 'brief-verify'
    );
  }
  return false;
}

/** Read or create the subject-scoped assessment: one pending record per subject (chain or brief) at the reviewed head. */
async function openSubjectAssessment(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  nowIso: string,
): Promise<EvidenceAssessmentRecord | null> {
  const record: EvidenceAssessmentRecord = {
    id: request.assessmentId,
    projectId: request.projectId,
    attemptId: request.attemptId,
    candidateHeadSha: request.candidateHeadSha,
    policyRevision: request.policyRevision,
    implementerModel: request.implementerModel,
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 1,
    updatedAtIso: nowIso,
  };
  try {
    await deps.repo.saveAssessment(record);
  } catch (error) {
    if (!(error instanceof EvidenceAssessmentRevisionConflictError)) {
      throw error;
    }
    // A concurrent opener won: its record is the one to read.
    return deps.repo.findAssessmentById(request.assessmentId);
  }
  return record;
}

type Step<T> = { readonly result: RequestIndependentReviewResult } | { readonly value: T };

type CompletedReview = Extract<Awaited<ReturnType<IndependentReviewPort['runIndependentReview']>>, { outcome: 'completed' }>;

/**
 * Equals `MAX_API_REVIEW_BRIEF_BYTES` in `ApiReviewTransport.adapter.ts` (not
 * imported here: application must not import infrastructure). The two stay
 * equal by convention so the use case refuses before any reviewer call.
 */
const MAX_BRIEF_TEXT_BYTES = 65536;

/**
 * True when the brief text exceeds 64 KiB UTF-8 bytes. A length shortcut first:
 * UTF-16 units never exceed bytes, so anything already over the limit in UTF-16
 * units is over the limit in bytes and needs no encoder.
 */
function briefTextTooLarge(text: string): boolean {
  if (text.length > MAX_BRIEF_TEXT_BYTES) {
    return true;
  }
  return new TextEncoder().encode(text).length > MAX_BRIEF_TEXT_BYTES;
}

/**
 * The request-shape refusals, in their order: non-empty fields, a known kind with
 * a well-formed requestId, the brief text of a brief-check, and a distinct
 * underlying reviewer model. Null when the request is well-formed.
 */
function requestShapeRefusal(request: RequestIndependentReviewRequest): RequestIndependentReviewResult | null {
  if (
    !isNonEmptyTrimmedString(request.assessmentId) ||
    !isNonEmptyTrimmedString(request.projectId) ||
    !isNonEmptyTrimmedString(request.attemptId) ||
    !isNonEmptyTrimmedString(request.candidateHeadSha) ||
    !isNonEmptyTrimmedString(request.policyRevision) ||
    !isNonEmptyTrimmedString(request.implementerModel) ||
    !isNonEmptyTrimmedString(request.reviewerModel)
  ) {
    return rejectedFor(
      request,
      'invalid-request',
      'Independent review requires non-empty assessmentId, projectId, attemptId, candidateHeadSha, policyRevision, implementerModel and reviewerModel',
    );
  }
  if (
    (request.kind !== undefined && !REVIEW_KINDS.includes(request.kind)) ||
    (request.requestId !== undefined &&
      (typeof request.requestId !== 'string' || !REVIEW_REQUEST_ID_PATTERN.test(request.requestId))) ||
    (request.requestId !== undefined && request.kind === undefined)
  ) {
    return rejectedFor(
      request,
      'invalid-request',
      'Independent review requires a known kind and a well-formed requestId together',
    );
  }
  // A brief-check review answers against the frozen brief; without the brief
  // text it must never reach a reviewer or become evidence (SEC-4).
  if (request.kind === 'brief-check' && !isNonEmptyTrimmedString(request.briefText)) {
    return rejectedFor(request, 'invalid-request', 'A brief-check review requires the brief text');
  }
  // A brief-verify review carries the same frozen brief; the same rule and the
  // same 64 KiB bound apply before any reviewer call is spent.
  if (request.kind === 'brief-verify' && !isNonEmptyTrimmedString(request.briefText)) {
    return rejectedFor(request, 'invalid-request', 'A brief-verify review requires the brief text');
  }
  if (request.kind === 'brief-verify' && typeof request.briefText === 'string' && briefTextTooLarge(request.briefText)) {
    return rejectedFor(request, 'invalid-request', 'The brief text exceeds the 64 KiB limit');
  }
  if (sharesUnderlyingModel(request.implementerModel, request.reviewerModel)) {
    return rejectedFor(
      request,
      'not-independent',
      `Independent review requires a distinct underlying model: ${request.reviewerModel} and ${request.implementerModel} share the same underlying model`,
    );
  }
  return null;
}

/** The identity and seat checks of an existing assessment against the request, in their order. */
function assessmentIdentityRefusal(
  existing: EvidenceAssessmentRecord,
  request: RequestIndependentReviewRequest,
): RequestIndependentReviewResult | null {
  if (
    existing.projectId !== request.projectId ||
    existing.attemptId !== request.attemptId ||
    existing.policyRevision !== request.policyRevision
  ) {
    return rejectedFor(
      request,
      'assessment-mismatch',
      'Assessment identity mismatch (projectId, attemptId, or policyRevision does not match existing assessment)',
    );
  }
  if (existing.implementerModel !== request.implementerModel) {
    return rejectedFor(
      request,
      'assessment-mismatch',
      `Assessment '${existing.id}' was implemented on seat '${existing.implementerModel}', not '${request.implementerModel}'`,
    );
  }
  return null;
}

function noAssessmentRejection(request: RequestIndependentReviewRequest): RequestIndependentReviewResult {
  return rejectedFor(
    request,
    'no-assessment',
    `No assessment exists for assessmentId '${request.assessmentId}'`,
  );
}

/** True when a stored receipt with the request's id was recorded for a different review. */
function isRequestIdReused(
  found: ReviewReceiptRecord,
  request: RequestIndependentReviewRequest,
  subject: ReceiptSubject | undefined,
): boolean {
  return (
    found.reviewerModel.trim() !== request.reviewerModel.trim() ||
    found.kind !== request.kind ||
    found.candidateHeadSha !== request.candidateHeadSha ||
    (subject !== undefined && !isSubjectReceiptOf(found, subject))
  );
}

/**
 * A replayed request id never runs a second review (§3.5): the recorded receipt answers when reviewer,
 * kind and head match and the assessment still matches the request. Replay runs before the seat policy —
 * a stored receipt needs no new seat — and before the head and identity checks so a reused id always gets
 * its typed code. Any other reuse (a different head included) is request-id-reused. Only a request carrying
 * a requestId reads the assessment here; a new review checks the seat policy first (FS3b).
 */
async function replayStep(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  subject: ReceiptSubject | undefined,
): Promise<Step<EvidenceAssessmentRecord | null>> {
  if (request.requestId === undefined) {
    return { value: null };
  }
  let existing = await deps.repo.findAssessmentById(request.assessmentId);
  if (existing === null && subject !== undefined) {
    existing = await openSubjectAssessment(deps, request, nowIsoOf(request));
  }
  if (existing === null) {
    return { result: noAssessmentRejection(request) };
  }
  const found = existing.reviewReceipts.find((receipt) => receipt.requestId === request.requestId);
  if (found === undefined) {
    return { value: existing };
  }
  if (isRequestIdReused(found, request, subject)) {
    return {
      result: rejectedFor(
        request,
        'request-id-reused',
        'Review request id ' + request.requestId + ' was already used for another review',
      ),
    };
  }
  const mismatch = assessmentIdentityRefusal(existing, request);
  if (mismatch !== null) {
    return { result: mismatch };
  }
  return { result: { outcome: 'reviewed', receipt: found } };
}

/** The head, identity and terminal-state checks of an assessment that is to take a review, in their order. */
function assessmentStateRefusal(
  existing: EvidenceAssessmentRecord,
  request: RequestIndependentReviewRequest,
): RequestIndependentReviewResult | null {
  if (existing.candidateHeadSha !== request.candidateHeadSha) {
    return rejectedFor(
      request,
      'assessment-mismatch',
      `Assessment '${request.assessmentId}' exists for candidate head '${existing.candidateHeadSha}', not '${request.candidateHeadSha}'`,
    );
  }
  const mismatch = assessmentIdentityRefusal(existing, request);
  if (mismatch !== null) {
    return mismatch;
  }
  if (AssessmentState.create(existing.state).value?.isTerminal()) {
    return rejectedFor(
      request,
      'assessment-terminal',
      `Assessment '${existing.id}' is in terminal state '${existing.state}'`,
    );
  }
  return null;
}

/** The seat policy, the assessment read, and the head, identity and terminal-state checks, in their order. */
async function loadReviewableAssessment(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  replayed: EvidenceAssessmentRecord | null,
): Promise<Step<EvidenceAssessmentRecord>> {
  if (deps.seatPolicy) {
    const check = await deps.seatPolicy.checkReviewerSeat({ reviewerModel: request.reviewerModel });
    if (check.outcome === 'refused') {
      return { result: rejectedFor(request, 'seat-refused', check.reason) };
    }
  }
  const existing = replayed ?? (await deps.repo.findAssessmentById(request.assessmentId));
  if (existing === null) {
    return { result: noAssessmentRejection(request) };
  }
  const refusal = assessmentStateRefusal(existing, request);
  if (refusal !== null) {
    return { result: refusal };
  }
  return { value: existing };
}

/** An unavailable review: the requested reviewer is recorded on the assessment, a lost revision race is tolerated. */
async function unavailableRejection(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  existing: EvidenceAssessmentRecord,
  run: { readonly reason: string; readonly code: ReviewUnavailableCode; readonly diagnostic?: ReviewTransportDiagnostic },
  nowIso: string,
): Promise<RequestIndependentReviewResult> {
  try {
    await deps.repo.saveAssessment({
      ...existing,
      requestedReviewerModel: request.reviewerModel.trim(),
      revision: existing.revision + 1,
      updatedAtIso: nowIso,
    });
  } catch (error) {
    if (error instanceof EvidenceAssessmentRevisionConflictError) {
      return rejectedFor(request, 'review-unavailable', run.reason, run.code, run.diagnostic);
    }
    throw error;
  }
  return rejectedFor(request, 'review-unavailable', run.reason, run.code, run.diagnostic);
}

/** The receipt record a completed review would store; findings are stored unresolved. */
function receiptCandidateOf(
  request: RequestIndependentReviewRequest,
  run: CompletedReview,
  findings: readonly ReviewFindingRecord[],
  evidenceRef: string,
  subject: ReceiptSubject | undefined,
  existing: EvidenceAssessmentRecord,
): ReviewReceiptRecord {
  const kindFields: Partial<ReviewReceiptRecord> =
    request.kind !== undefined ? { kind: request.kind } : {};
  const requestIdFields: Partial<ReviewReceiptRecord> =
    request.requestId !== undefined ? { requestId: request.requestId } : {};
  const subjectFields: Partial<ReviewReceiptRecord> = subject !== undefined ? { subject } : {};
  // RV2: the fixed cause code of an unknown answer travels onto the stored
  // receipt; the key is omitted on pass/fail so stored receipts stay identical.
  const unknownReasonFields: Partial<ReviewReceiptRecord> =
    run.result === 'unknown' && run.unknownReason !== undefined
      ? {
          unknownReason: run.unknownReason,
          ...(run.unreadableLength !== undefined ? { unreadableLength: run.unreadableLength } : {}),
          ...(run.unreadableSha256 !== undefined ? { unreadableSha256: run.unreadableSha256 } : {}),
          ...(run.diagnostics !== undefined ? { diagnostics: run.diagnostics } : {}),
        }
      : {};
  // APIRV1a: the transport that produced the review, and the typed api
  // failure when it fell back; keys are omitted when absent so stored
  // receipts stay identical.
  const transportFields: Partial<ReviewReceiptRecord> = {
    ...(run.transport !== undefined ? { transport: run.transport } : {}),
    ...(run.fallbackFrom !== undefined ? { fallbackFrom: run.fallbackFrom } : {}),
    ...(run.fallbackCode !== undefined ? { fallbackCode: run.fallbackCode } : {}),
  };
  const receiptId =
    request.requestId !== undefined
      ? 'rr-' + request.assessmentId + '-' + request.candidateHeadSha.slice(0, 8) + '-' + request.requestId
      : manualReceiptIdOf(request.assessmentId, request.candidateHeadSha, existing);
  return {
    id: receiptId,
    assessmentId: request.assessmentId,
    projectId: request.projectId,
    attemptId: request.attemptId,
    candidateHeadSha: request.candidateHeadSha,
    reviewerModel: request.reviewerModel,
    implementerModel: request.implementerModel,
    readOnlyVerified: run.readOnlyVerified,
    result: run.result,
    // Already unresolved: only RecordFindingDispositionUseCase resolves a finding.
    findings: scopeFindingIdsToReceipt(receiptId, findings),
    evidenceRef,
    policyRevision: request.policyRevision,
    completedAtIso: run.completedAtIso,
    ...kindFields,
    ...requestIdFields,
    ...subjectFields,
    ...unknownReasonFields,
    ...transportFields,
  };
}

/** Validate a candidate receipt: the placeholder check, then the entity's own invariants. */
function validatedReceipt(
  request: RequestIndependentReviewRequest,
  candidate: ReviewReceiptRecord,
): Step<ReviewReceiptRecord> {
  // New writes only (plan §3.1, D1): stored receipts are not re-checked on load.
  const placeholderField = placeholderReviewReceiptField(candidate);
  if (placeholderField !== null) {
    return {
      result: rejectedFor(
        request,
        'invalid-receipt',
        placeholderEvidenceRefusal('Independent review receipt', placeholderField),
        'invalid-receipt',
      ),
    };
  }
  const validated = ReviewReceipt.create(candidate);
  if (!validated.success || validated.value === undefined) {
    return {
      result: rejectedFor(
        request,
        'invalid-receipt',
        validated.error?.message ?? 'Independent review produced an invalid receipt',
        'invalid-receipt',
      ),
    };
  }
  return { value: validated.value.toRecord() };
}

/** Append the receipt to the assessment, re-collect its blockers and save it. */
async function appendAndSaveReceipt(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  existing: EvidenceAssessmentRecord,
  receipt: ReviewReceiptRecord,
  nowIso: string,
): Promise<RequestIndependentReviewResult> {
  const assessment = EvidenceAssessment.fromRecord({
    ...existing,
    requestedReviewerModel: request.reviewerModel.trim(),
  });
  // KF-33b2: a duplicate receipt id is refused (never appended); the
  // message text is a fixed template over stored ids, never reviewer text.
  try {
    assessment.appendReviewReceipt(receipt, nowIso);
  } catch (error) {
    return rejectedFor(
      request,
      'invalid-receipt',
      error instanceof Error ? error.message : 'The review receipt could not be appended',
      'invalid-receipt',
    );
  }
  const merged = assessment.toRecord();
  const blockers = EvidenceAssessment.fromRecord(merged).collectBlockers();
  const updated: EvidenceAssessmentRecord = {
    ...merged,
    state: blockers.length > 0 ? 'blocked' : 'pending',
    blockers: [...blockers],
  };
  await deps.repo.saveAssessment(updated);
  return { outcome: 'reviewed', receipt };
}

/**
 * The assessment as it stands after another save moved it: a request id already recorded on it answers from the
 * stored receipt, and the record passes the same checks as before a review. The seat is not asked again.
 */
async function rereadAssessment(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  subject: ReceiptSubject | undefined,
): Promise<Step<EvidenceAssessmentRecord>> {
  const replay = await replayStep(deps, request, subject);
  if ('result' in replay) {
    return replay;
  }
  const existing = replay.value ?? (await deps.repo.findAssessmentById(request.assessmentId));
  if (existing === null) {
    return { result: noAssessmentRejection(request) };
  }
  const refusal = assessmentStateRefusal(existing, request);
  return refusal === null ? { value: existing } : { result: refusal };
}

/**
 * Save a finished review. When another save moved the assessment first, it is read again and the receipt is
 * rebuilt from that record and appended to it; the reviewer is not called again. The third conflict is passed on.
 */
async function saveFinishedReview(
  deps: RequestIndependentReviewDependencies,
  request: RequestIndependentReviewRequest,
  subject: ReceiptSubject | undefined,
  loaded: EvidenceAssessmentRecord,
  receiptFor: (existing: EvidenceAssessmentRecord) => Step<ReviewReceiptRecord>,
  nowIso: string,
): Promise<RequestIndependentReviewResult> {
  let existing = loaded;
  for (let attempt = 1; ; attempt += 1) {
    const receipt = receiptFor(existing);
    if ('result' in receipt) {
      return receipt.result;
    }
    try {
      return await appendAndSaveReceipt(deps, request, existing, receipt.value, nowIso);
    } catch (error) {
      if (!(error instanceof EvidenceAssessmentRevisionConflictError) || attempt >= MAX_SAVE_ATTEMPTS) {
        throw error;
      }
    }
    const reread = await rereadAssessment(deps, request, subject);
    if ('result' in reread) {
      return reread.result;
    }
    existing = reread.value;
  }
}

export class RequestIndependentReviewUseCase implements RequestIndependentReviewPort {
  constructor(private readonly deps?: RequestIndependentReviewDependencies) {}

  /** Generic entry point kept for callers that hold an untyped use case. */
  async execute(input: unknown): Promise<RequestIndependentReviewResult> {
    return this.run(input as RequestIndependentReviewRequest | undefined);
  }

  async requestIndependentReview(
    request: RequestIndependentReviewRequest,
  ): Promise<RequestIndependentReviewResult> {
    return this.run(request);
  }

  private async run(request?: RequestIndependentReviewRequest): Promise<RequestIndependentReviewResult> {
    try {
      return await this.runChecked(request);
    } catch (error) {
      // Only a chain or brief request turns an unexpected failure into the typed rejection; the attempt path
      // and the unconfigured/missing-request refusals keep throwing exactly as before.
      const isRefusal = error instanceof Error && error.message === NOT_IMPLEMENTED;
      if (!isRefusal && this.deps !== undefined && typeof request === 'object' && request !== null) {
        const subject = reviewSubjectOf(request);
        if (subject !== undefined && subject !== 'invalid') {
          return rejectedFor(
            request,
            'review-unavailable',
            subject.kind === 'brief'
              ? 'The brief verification review could not be completed'
              : 'The chain review could not be completed',
          );
        }
      }
      throw error;
    }
  }

  private async runChecked(request?: RequestIndependentReviewRequest): Promise<RequestIndependentReviewResult> {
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

    // A chain or brief subject takes the subject path; any other explicit subject
    // (an attempt that is not the request's own) is refused. An absent subject is
    // the attempt path, refused for a brief-verify or a reserved pseudo attempt id.
    const subject = reviewSubjectOf(request);
    if (subject === 'invalid') {
      return rejectedFor(request, 'invalid-request', 'The review subject is not valid for this request');
    }
    const shapeRefusal = requestShapeRefusal(request);
    if (shapeRefusal !== null) {
      return shapeRefusal;
    }

    const replay = await replayStep(deps, request, subject);
    if ('result' in replay) {
      return replay.result;
    }
    const loaded = await loadReviewableAssessment(deps, request, replay.value);
    if ('result' in loaded) {
      return loaded.result;
    }
    const existing = loaded.value;

    const nowIso = nowIsoOf(request);
    const run = await deps.reviewer.runIndependentReview({
      attemptId: request.attemptId,
      candidateHeadSha: request.candidateHeadSha,
      implementerModel: request.implementerModel,
      reviewerModel: request.reviewerModel,
      diffSummary: request.diffSummary,
      // Conductor fields flow through only when defined, so a manual request's
      // transport call carries exactly the five fields it carried before.
      ...(request.kind !== undefined ? { kind: request.kind } : {}),
      ...(request.briefText !== undefined ? { briefText: request.briefText } : {}),
      ...(request.reReview !== undefined && request.kind === 'code-review' ? { reReview: request.reReview } : {}),
      ...(request.reservedScope !== undefined && carriesReservedScope(request.kind) ? { reservedScope: request.reservedScope } : {}),
    });
    if (run.outcome === 'unavailable') {
      return unavailableRejection(deps, request, existing, run, nowIso);
    }
    if (!run.readOnlyVerified) {
      return rejectedFor(
        request,
        'not-read-only',
        'Independent review was not verified read-only, so it is not evidence',
        'not-read-only',
      );
    }

    // Checked before anything is written; the class never changes the seat's verdict.
    const findings = classifiedFindings(request, run.findings);
    if ('refusal' in findings) {
      return rejectedFor(request, 'invalid-receipt', 'Citation check refused: ' + findings.refusal, 'invalid-receipt');
    }

    const archived = await deps.archive.archiveEvidence({
      artifactId: `review-${request.assessmentId}-${request.candidateHeadSha}`,
      candidateHeadSha: request.candidateHeadSha,
      content: run.rawOutput,
    });
    const receiptFor = (record: EvidenceAssessmentRecord): Step<ReviewReceiptRecord> =>
      validatedReceipt(request, receiptCandidateOf(request, run, findings.value, archived.evidenceRef, subject, record));
    return saveFinishedReview(deps, request, subject, existing, receiptFor, nowIso);
  }
}

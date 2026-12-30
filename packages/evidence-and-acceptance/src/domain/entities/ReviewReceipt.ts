// @generated entity stub — refined for step 4.
/**
 * ReviewReceipt is a child entity of the EvidenceAssessment aggregate. It
 * retains the reviewer identity, read-only capability, findings and source
 * evidence for an exact head. A purported independent review by the same
 * underlying model as the implementer is rejected: changing the provider
 * prefix alone is insufficient.
 */

import type {
  ReceiptSubject,
  ReviewFallbackCode,
  ReviewFallbackSource,
  ReviewFindingRecord,
  ReviewReceiptRecord,
  ReviewKind,
  ReviewTransport,
  ReviewDiagnostics,
  ReviewUnknownReason,
} from '../evidence-records.js';
import {
  REVIEW_FALLBACK_CODES,
  REVIEW_FALLBACK_SOURCES,
  REVIEW_KINDS,
  REVIEW_REQUEST_ID_PATTERN,
  REVIEW_TRANSPORTS,
  REVIEW_UNKNOWN_REASONS,
  assessmentIdForBrief,
  attemptIdForBrief,
  declaredReceiptSubject,
  isValidBriefPackageDigest,
  isValidBriefProjectId,
  readReviewDiagnostics,
  receiptSubjectOf,
} from '../evidence-records.js';
import type { EvidenceResultValue } from '../value-objects/EvidenceResult.vo.js';
import { EVIDENCE_RESULTS } from '../value-objects/EvidenceResult.vo.js';
import { FINDING_STATES } from '../value-objects/FindingState.vo.js';

/** Every field a stored or submitted review receipt may carry; nothing else is persisted. */
export const REVIEW_RECEIPT_FIELDS: ReadonlySet<string> = new Set([
  'id', 'assessmentId', 'projectId', 'attemptId', 'candidateHeadSha', 'reviewerModel', 'implementerModel',
  'readOnlyVerified', 'result', 'findings', 'evidenceRef', 'policyRevision', 'completedAtIso', 'kind',
  'requestId', 'subject', 'unknownReason', 'unreadableLength', 'unreadableSha256', 'transport', 'fallbackFrom',
  'fallbackCode', 'diagnostics',
]);

/** A copy of a stored receipt without any key outside the allowlist (read-time cleaning of old or planted keys). */
export function dropUnknownReceiptKeys<T extends object>(receipt: T): T {
  return Object.fromEntries(Object.entries(receipt).filter(([key]) => REVIEW_RECEIPT_FIELDS.has(key))) as T;
}

export interface ReviewReceiptProps {
  readonly id: string;
  readonly assessmentId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly reviewerModel: string;
  readonly implementerModel: string;
  readonly readOnlyVerified: boolean;
  readonly result: EvidenceResultValue;
  readonly findings: readonly ReviewFindingRecord[];
  readonly evidenceRef: string;
  readonly policyRevision: string;
  readonly completedAtIso: string;
  /** The review kind (§3.3); absent on receipts recorded before the conductor, read as `code-review`. */
  readonly kind?: ReviewKind;
  /** The conductor's request id (§3.5); absent on manual reviews. */
  readonly requestId?: string;
  /** What the receipt is about; absent reads as the attempt. */
  readonly subject?: ReceiptSubject;
  /** Fixed cause code when `result === 'unknown'`; absent on pass/fail and pre-RV2 receipts. */
  readonly unknownReason?: ReviewUnknownReason;
  /** CB35: character length of an unreadable answer; metadata only, set on an unknown receipt. */
  readonly unreadableLength?: number;
  /** CB35: sha256 (64 hex) of the unreadable answer text; metadata only, set on an unknown receipt. */
  readonly unreadableSha256?: string;
  /** REVCAPTURE-1: bounded facts on why an answer was unusable; set only on an unknown receipt. */
  readonly diagnostics?: ReviewDiagnostics;
  /** The transport that produced the review; absent on receipts recorded before APIRV1a. */
  readonly transport?: ReviewTransport;
  /** Set only on a fell-back receipt: the transport it fell back from. */
  readonly fallbackFrom?: ReviewFallbackSource;
  /** Set only on a fell-back receipt: the typed transport failure that caused the fallback. */
  readonly fallbackCode?: ReviewFallbackCode;
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The underlying model family of a model id — one family per vendor line
 * (owner decision 2026-10-16): the id is lowercased and trimmed, cut at the
 * first `#` (any `#variant`), everything up to and including the last `/` is
 * dropped (every provider prefix), the remainder is cut at the first `:` or
 * `@` (`:nitro`, `:thinking`, `:free`/`:paid`, `@20250929`, ...), and the
 * family is then the leading run of ASCII letters only, stopping at the
 * first character that is not `a`-`z`. Every model of a vendor line is one
 * family, so tier words before the first digit never split a line:
 * `openrouter/z-ai/glm-5.3`, `nvidia/z-ai/glm-5.3-flash`, `glm-5.2` and
 * `glm-z1-32b` are all `glm`; `claude-sonnet-4-5` and
 * `claude-3-5-sonnet-20241022` are `claude`; `grok-4.7` and
 * `grok-code-fast-4.7` are `grok`; `gpt-5` and `gpt-oss-120b` are `gpt`;
 * `space-bunny-free` is `space`. A flash reviewer of a GLM implementer is
 * refused; so is any Claude reviewer of a Claude implementer.
 *
 * An empty family (from `''`, `'4o-mini'`, `'/'`, `'z-ai/'`, `'#low'`) is
 * invalid; callers comparing families must fail closed and treat an empty
 * family as equal to every other family. Known gap (follow-up, not handled):
 * Bedrock-style `vendor.model` ids such as `anthropic.claude-...` key on the
 * vendor, so they are not matched to `claude-...`.
 */
export function underlyingModelFamily(model: string): string {
  let value = model.trim().toLowerCase();
  const hashIndex = value.indexOf('#');
  if (hashIndex !== -1) {
    value = value.slice(0, hashIndex);
  }
  const separatorIndex = value.lastIndexOf('/');
  if (separatorIndex !== -1) {
    value = value.slice(separatorIndex + 1);
  }
  const specialIndex = value.search(/[:@]/);
  if (specialIndex !== -1) {
    value = value.slice(0, specialIndex);
  }
  const letters = /^[a-z]*/.exec(value);
  return letters === null ? '' : letters[0];
}

/**
 * Fail-closed family comparison: two families are the same when they are
 * equal, and also when either is empty (an empty family is invalid, so it can
 * never prove independence).
 */
export function isSameModelFamily(left: string, right: string): boolean {
  return left === right || left === '' || right === '';
}

function isValidFinding(finding: unknown): boolean {
  if (typeof finding !== 'object' || finding === null) {
    return false;
  }
  const candidate = finding as ReviewFindingRecord;
  return (
    isNonEmptyTrimmedString(candidate.findingId) &&
    (candidate.severity === 'blocker' ||
      candidate.severity === 'major' ||
      candidate.severity === 'minor' ||
      candidate.severity === 'nit') &&
    isNonEmptyTrimmedString(candidate.summary) &&
    (candidate.filePath === null || typeof candidate.filePath === 'string') &&
    (candidate.line === null || Number.isInteger(candidate.line)) &&
    typeof candidate.state === 'string' &&
    FINDING_STATES.includes(candidate.state) &&
    (candidate.dispositionReason === null || typeof candidate.dispositionReason === 'string') &&
    (candidate.dispositionEvidenceRef === null ||
      typeof candidate.dispositionEvidenceRef === 'string')
  );
}

/**
 * The valid findings of `findings`, each field read exactly once into a copy, or null when a slot is not
 * a valid finding. A sparse array (a hole, an inherited index) is refused slot by slot, so a hole can
 * never read as `undefined` and slip past a check.
 */
function findingsSnapshotOf(findings: unknown): readonly ReviewFindingRecord[] | null {
  if (!Array.isArray(findings)) {
    return null;
  }
  const copies: ReviewFindingRecord[] = [];
  const count = findings.length;
  for (let index = 0; index < count; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(findings, index)) {
      return null;
    }
    const finding: unknown = findings[index];
    if (typeof finding !== 'object' || finding === null) {
      return null;
    }
    const copy = { ...finding };
    if (!isValidFinding(copy)) {
      return null;
    }
    copies.push(copy as ReviewFindingRecord);
  }
  return copies;
}

/**
 * A copy of the subject's own data fields, each read exactly once. An accessor is left out, so the
 * subject reads as missing that field; a value that is no object stays as it is and is refused later.
 */
function subjectSnapshotOf(subject: ReceiptSubject): ReceiptSubject {
  if (typeof subject !== 'object' || subject === null) {
    return subject;
  }
  const fields = Object.keys(subject).flatMap((key) => {
    const field = Object.getOwnPropertyDescriptor(subject, key);
    return field !== undefined && 'value' in field ? [[key, field.value as unknown] as const] : [];
  });
  return Object.fromEntries(fields) as unknown as ReceiptSubject;
}

/**
 * The later checks of `create`, in their order: the in-receipt duplicate finding
 * ids, then the optional kind, requestId and subject, then the optional
 * transport and fallback. Returns the refusal message, or null when all hold.
 */
function checkOptionalFields(
  props: ReviewReceiptProps,
  transport: ReviewTransport | undefined,
  fallbackFrom: ReviewFallbackSource | undefined,
  fallbackCode: ReviewFallbackCode | undefined,
): string | null {
  // Finding ids are numbered per receipt: one receipt may not raise two
  // findings under the same id, or dispositions could not name one finding.
  // The real transport never produces in-receipt duplicates (positional ids).
  const findingIds = new Set<string>();
  for (const finding of props.findings) {
    if (findingIds.has(finding.findingId)) {
      return `ReviewReceipt contains duplicate finding id '${finding.findingId}'`;
    }
    findingIds.add(finding.findingId);
  }
  if (props.kind !== undefined && !REVIEW_KINDS.includes(props.kind)) {
    return 'ReviewReceipt has an invalid kind: ' + String(props.kind);
  }
  if (
    props.requestId !== undefined &&
    (typeof props.requestId !== 'string' || !REVIEW_REQUEST_ID_PATTERN.test(props.requestId))
  ) {
    return 'ReviewReceipt has an invalid requestId';
  }
  if (props.requestId !== undefined && props.kind === undefined) {
    return 'ReviewReceipt with a requestId requires a kind';
  }
  if (props.subject !== undefined && receiptSubjectOf(props) === null) {
    return 'ReviewReceipt has an invalid subject';
  }
  const subject = props.subject !== undefined ? receiptSubjectOf(props) : undefined;
  if (props.kind === 'brief-verify' && subject?.kind !== 'brief') {
    return 'ReviewReceipt with kind brief-verify requires a brief subject';
  }
  if (subject?.kind === 'brief') {
    if (props.kind !== 'brief-verify') {
      return 'ReviewReceipt with a brief subject requires the brief-verify kind';
    }
    if (!isValidBriefProjectId(subject.projectId)) {
      return 'ReviewReceipt with a brief subject has an invalid projectId';
    }
    if (!isValidBriefPackageDigest(subject.briefPackageDigest)) {
      return 'ReviewReceipt with a brief subject has an invalid briefPackageDigest';
    }
    if (subject.baseCommit === null || !/^[0-9a-f]{40}$/.test(subject.baseCommit)) {
      return 'ReviewReceipt with a brief subject has an invalid baseCommit';
    }
    if (props.projectId !== subject.projectId) {
      return 'ReviewReceipt with a brief subject has a projectId that disagrees with the subject';
    }
    if (props.candidateHeadSha !== subject.baseCommit) {
      return 'ReviewReceipt with a brief subject has a candidateHeadSha that disagrees with the subject baseCommit';
    }
    if (props.attemptId !== attemptIdForBrief(subject.projectId, subject.briefPackageDigest)) {
      return 'ReviewReceipt with a brief subject has an attemptId that is not the brief attempt id';
    }
    if (props.assessmentId !== assessmentIdForBrief(subject.projectId, subject.briefPackageDigest)) {
      return 'ReviewReceipt with a brief subject has an assessmentId that is not the brief assessment id';
    }
  }
  if (transport !== undefined && !REVIEW_TRANSPORTS.includes(transport)) {
    return 'ReviewReceipt has an invalid transport';
  }
  if (
    fallbackFrom !== undefined &&
    (!REVIEW_FALLBACK_SOURCES.includes(fallbackFrom) ||
      transport !== 'opencode' ||
      fallbackCode === undefined)
  ) {
    return 'ReviewReceipt has an invalid fallbackFrom';
  }
  if (
    fallbackCode !== undefined &&
    (!REVIEW_FALLBACK_CODES.includes(fallbackCode) ||
      transport !== 'opencode' ||
      fallbackFrom !== 'api')
  ) {
    return 'ReviewReceipt has an invalid fallbackCode';
  }
  return null;
}

export class ReviewReceipt {
  private constructor(private readonly props: ReviewReceiptProps) {
    // Invariants are validated in create.
  }

  static create(props: ReviewReceiptProps): {
    success: boolean;
    value?: ReviewReceipt;
    error?: Error;
  } {
    // Runtime input never throws: a null, a non-object or a throwing getter is
    // a refusal, not a crash.
    try {
      if (typeof props !== 'object' || props === null || Array.isArray(props)) {
        return {
          success: false,
          error: new Error('Invalid ReviewReceipt props'),
        };
      }
      // The whole of `props` is read exactly once, here: a non-throwing Proxy
      // may return a different value on every read, so validation and storage
      // must observe the same snapshot, `rest` plus the four locals. The
      // findings and the subject are copied the same way, field by field.
      const { unknownReason, transport, fallbackFrom, fallbackCode, ...given } = props;
      const findings = findingsSnapshotOf(given.findings);
      const rest = {
        ...given,
        findings: findings ?? [],
        ...(given.subject === undefined ? {} : { subject: subjectSnapshotOf(given.subject) }),
      };
      if (
        !isNonEmptyTrimmedString(rest.id) ||
        !isNonEmptyTrimmedString(rest.assessmentId) ||
        !isNonEmptyTrimmedString(rest.projectId) ||
        !isNonEmptyTrimmedString(rest.attemptId) ||
        !isNonEmptyTrimmedString(rest.candidateHeadSha) ||
        !isNonEmptyTrimmedString(rest.reviewerModel) ||
        !isNonEmptyTrimmedString(rest.implementerModel) ||
        !isNonEmptyTrimmedString(rest.evidenceRef) ||
        !isNonEmptyTrimmedString(rest.policyRevision) ||
        !isNonEmptyTrimmedString(rest.completedAtIso)
      ) {
        return {
          success: false,
          error: new Error(
            'ReviewReceipt requires non-empty id, assessmentId, projectId, attemptId, candidateHeadSha, reviewerModel, implementerModel, evidenceRef, policyRevision and completedAtIso',
          ),
        };
      }
      if (typeof rest.result !== 'string' || !EVIDENCE_RESULTS.includes(rest.result)) {
        return {
          success: false,
          error: new Error(`ReviewReceipt has an invalid result: ${String(rest.result)}`),
        };
      }
      if (typeof rest.readOnlyVerified !== 'boolean') {
        return {
          success: false,
          error: new Error('ReviewReceipt requires a boolean readOnlyVerified'),
        };
      }
      // The reviewer's underlying model differs from the implementer's; a
      // provider change alone is insufficient.
      if (isSameModelFamily(
        underlyingModelFamily(rest.reviewerModel),
        underlyingModelFamily(rest.implementerModel),
      )) {
        return {
          success: false,
          error: new Error(
            `ReviewReceipt requires a reviewer distinct from the implementer: ${rest.reviewerModel} and ${rest.implementerModel} share the same underlying model`,
          ),
        };
      }
      if (findings === null) {
        return {
          success: false,
          error: new Error('ReviewReceipt contains an invalid finding'),
        };
      }
      if (
        unknownReason !== undefined &&
        (!(REVIEW_UNKNOWN_REASONS as readonly string[]).includes(unknownReason) ||
          rest.result !== 'unknown')
      ) {
        return {
          success: false,
          error: new Error('ReviewReceipt has an invalid unknownReason'),
        };
      }
      // CB35: an explicit allowlist of receipt fields. Any other key, free text above all, is refused
      // rather than stored, so a caller cannot persist data under a name the record does not declare.
      for (const key of Object.keys(rest)) {
        if (!REVIEW_RECEIPT_FIELDS.has(key)) {
          return {
            success: false,
            error: new Error(
              `ReviewReceipt does not accept the field '${/^[A-Za-z0-9_]{1,40}$/.test(key) ? key : 'unnamed'}'`,
            ),
          };
        }
      }
      const unreadableLength: unknown = rest.unreadableLength;
      const unreadableSha256: unknown = rest.unreadableSha256;
      if (
        (unreadableLength !== undefined &&
          (typeof unreadableLength !== 'number' || !Number.isSafeInteger(unreadableLength) || unreadableLength < 0)) ||
        (unreadableSha256 !== undefined &&
          (typeof unreadableSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(unreadableSha256))) ||
        ((unreadableLength !== undefined || unreadableSha256 !== undefined) && rest.result !== 'unknown')
      ) {
        return { success: false, error: new Error('ReviewReceipt has an invalid unreadable digest') };
      }
      // REVCAPTURE-1: the diagnostics are re-read strictly and stored as that copy, only on an unknown receipt.
      const diagnostics = rest.diagnostics === undefined ? undefined : readReviewDiagnostics(rest.diagnostics);
      if (rest.diagnostics !== undefined && (diagnostics === null || rest.result !== 'unknown')) {
        return { success: false, error: new Error('ReviewReceipt has invalid diagnostics') };
      }
      const optionalFieldsError = checkOptionalFields(rest, transport, fallbackFrom, fallbackCode);
      if (optionalFieldsError !== null) {
        return { success: false, error: new Error(optionalFieldsError) };
      }
      // The snapshot taken above is what is stored: the optional keys are
      // omitted completely when absent, so existing receipt assertions
      // without them stay identical.
      const storedProps: ReviewReceiptProps = {
        ...rest,
        // The subject keeps its declared fields only, at its place among the keys.
        ...(rest.subject === undefined ? {} : { subject: declaredReceiptSubject(rest.subject) }),
        ...(unknownReason === undefined ? {} : { unknownReason }),
        ...(diagnostics === undefined || diagnostics === null ? {} : { diagnostics }),
        ...(transport === undefined ? {} : { transport }),
        ...(fallbackFrom === undefined ? {} : { fallbackFrom }),
        ...(fallbackCode === undefined ? {} : { fallbackCode }),
      };
      return {
        success: true,
        value: new ReviewReceipt(storedProps),
      };
    } catch {
      return {
        success: false,
        error: new Error('Invalid ReviewReceipt props'),
      };
    }
  }

  static fromRecord(record: ReviewReceiptRecord): ReviewReceipt {
    const created = ReviewReceipt.create(record);
    if (!created.success || created.value === undefined) {
      throw new Error(created.error?.message ?? 'Invalid ReviewReceipt record');
    }
    return created.value;
  }

  getId(): string {
    return this.props.id;
  }

  getAssessmentId(): string {
    return this.props.assessmentId;
  }

  getCandidateHeadSha(): string {
    return this.props.candidateHeadSha;
  }

  getReviewerModel(): string {
    return this.props.reviewerModel;
  }

  getImplementerModel(): string {
    return this.props.implementerModel;
  }

  getResult(): EvidenceResultValue {
    return this.props.result;
  }

  getFindings(): readonly ReviewFindingRecord[] {
    return this.props.findings;
  }

  getKind(): ReviewKind | undefined {
    return this.props.kind;
  }

  getRequestId(): string | undefined {
    return this.props.requestId;
  }

  getUnknownReason(): ReviewUnknownReason | undefined {
    return this.props.unknownReason;
  }

  getTransport(): ReviewTransport | undefined {
    return this.props.transport;
  }

  getFallbackFrom(): ReviewFallbackSource | undefined {
    return this.props.fallbackFrom;
  }

  getFallbackCode(): ReviewFallbackCode | undefined {
    return this.props.fallbackCode;
  }

  /** A review only proves the head it was produced for. */
  matchesHead(candidateHeadSha: string): boolean {
    return this.props.candidateHeadSha === candidateHeadSha;
  }

  getProps(): ReviewReceiptProps {
    return this.props;
  }

  toRecord(): ReviewReceiptRecord {
    return { ...this.props, findings: [...this.props.findings] };
  }
}

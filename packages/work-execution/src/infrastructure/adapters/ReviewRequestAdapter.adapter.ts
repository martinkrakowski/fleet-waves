// Implemented adapter — conductor review & CI station (cross-context step).
/**
 * ReviewRequestAdapter implements ReviewRequestPort by in-process delegation to
 * evidence-and-acceptance request/review and inspection use cases. It owns
 * every mapping; the composition root only binds the delegates. Unlike the
 * acceptance adapters it never throws: every failure is a typed result with a
 * reason code, and no transport or forge text reaches the caller.
 */

import { types } from 'node:util';

import {
  type EvidenceAssessmentRecord,
  type EvidenceArchivePort,
  type EvidenceResultValue,
  type FindingDispositionRecord,
  type InspectAcceptanceEvidencePort,
  EvidenceAssessment,
  decideReviewReceiptOutcome,
  effectiveReviewReceipts,
  type InspectAcceptanceEvidenceResult,
  REVIEW_KINDS,
  REVIEW_REQUEST_ID_PATTERN,
  REVIEW_UNAVAILABLE_CODES,
  REVIEW_UNKNOWN_REASONS,
  type RecordFindingDispositionPort,
  type RecordReviewSupersessionPort,
  type RequestIndependentReviewPort,
  type RequestIndependentReviewRequest,
  type ReviewKind,
  type ReviewReceiptRecord,
  type ReviewRejection,
  type ReviewTransportDiagnostic,
  type ReviewUnavailableCode,
  type ReviewUnknownReason,
  assessmentIdForAttempt,
  assessmentIdForBrief,
  assessmentIdForChain,
  attemptIdForBrief,
  attemptIdForChain,
  isAttemptReceiptSubject,
  isReceiptAboutAssessment,
  isReviewClearedByScope,
  isValidBriefPackageDigest,
  isValidBriefProjectId,
  receiptSubjectOf,
} from '@fleet/evidence-and-acceptance';
import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type {
  FindLatestReceiptOfKindRequest,
  FindLatestReceiptOfKindResult,
  ReviewStandingRequest,
  ReviewStandingResult,
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  RecordOutOfScopeRequest,
  RecordSupersessionRequest,
  RecordSupersessionResult,
  RecordOutOfScopeResult,
  ReReviewContext,
  ReReviewPriorFinding,
  ReviewRequest,
  ReviewRequestPort,
  ReviewRequestResult,
  ReviewReceiptOfKind,
  ReviewReceiptSummary,
  ReviewVerdict,
} from '../../application/ports/out/ReviewRequestPort.out-port.js';
import type { AttemptRepositoryPort } from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import { parseChainName } from '../../domain/chain-records.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../../domain/lane-run-journal.js';
import {
  INVISIBLE_CHARACTER,
  MAX_ACCEPTED_GAP_LENGTH,
  MAX_ACCEPTED_GAPS,
  MAX_RESERVED_LINE_LENGTH,
  MAX_RESERVED_OWNED_PATHS,
  MAX_RESERVED_PARTS,
  MAX_REVIEW_BOUNDED_BYTES_LENGTH,
  MAX_REVIEW_GOAL_LENGTH,
  type ReviewReservedScope,
} from '../../domain/review-reserved-scope.js';
import { screenTransportText } from '../../domain/review-transport-screen.js';
import { computeBriefPackageDigest } from '../../domain/value-objects/BriefPackage.vo.js';
import { sha256HexDigest } from './AttemptArtifactAdapter.adapter.js';

/**
 * D1C: the API-transport unavailable codes of an `review-unavailable`
 * rejection that justify one bounded re-request against the configured
 * opencode fallback reviewer seat. Every other unavailable or refusal code
 * is surfaced unchanged.
 */
const API_TRANSPORT_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'transport',
  'transport-failed',
  'seat-busy',
  'timeout',
]);

/** The only codes that may reach a run-journal `detail`: the evidence context's unavailable codes plus the two post-run rejections. */
const REVIEW_DETAIL_CODES: ReadonlySet<string> = new Set([...REVIEW_UNAVAILABLE_CODES, 'not-read-only', 'invalid-receipt']);
/** The fixed cause codes of an unknown review answer; only these travel onto a summary. */
const REVIEW_UNKNOWN_REASON_CODES: ReadonlySet<string> = new Set(REVIEW_UNKNOWN_REASONS);

const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const REVIEW_KIND_VALUES: readonly string[] = REVIEW_KINDS;
const BRIEF_TEXT_MAX_BYTES = 64 * 1024;
const DIFF_SUMMARY_MAX_BYTES = 2048;
/**
 * Cost bound for a brief receipt scan. One operation reads the array's own
 * `length` data descriptor once into a local, refuses a longer list, and
 * every loop in that operation uses the local. The next operation reads
 * `length` again. A longer list is unreadable and is not iterated.
 */
const MAX_BRIEF_RECEIPTS_READ = 256;
/**
 * Cost bound for findings on a brief receipt. One operation reads the array's
 * own `length` data descriptor once into a local and refuses a longer list
 * as a mismatch. Density and the copy use that same local. The next operation
 * reads `length` again.
 */
const MAX_BRIEF_FINDINGS_READ = 1024;

/** A chain subject, validated. */
interface ChainSubject {
  readonly projectId: string;
  readonly chainName: string;
  readonly integrationHeadSha: string;
}

/** A brief subject, validated: one frozen brief package at its base commit. */
interface BriefSubject {
  readonly projectId: string;
  readonly briefPackageDigest: string;
  readonly baseCommit: string;
}

type SubjectRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'chain'; readonly chain: ChainSubject }
  | { readonly kind: 'brief'; readonly brief: BriefSubject }
  | { readonly kind: 'invalid' };

/** A data property of `value`; a getter is never invoked. */
function ownValue(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

/**
 * An own property of `value`: undefined when there is none, its data value when
 * it is a data property, `unreadable` for an accessor or a failing descriptor
 * read. A getter is never invoked.
 */
function ownProperty(value: unknown, key: string): { readonly value: unknown } | 'unreadable' | undefined {
  try {
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) {
      return undefined;
    }
    return 'value' in descriptor ? { value: descriptor.value } : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * A brief subject, read only through `ownProperty`. An accessor, a throwing
 * descriptor or a proxy trap is `invalid` and the getter never runs. Cost: a
 * fixed set of keys (no loop over caller-supplied names). `projectId` is at
 * most 200 characters before any per-character or secret scan, and the digest
 * and head are fixed-length patterns. When `requireRequestProjectId` is set
 * (a review request, not a find), the request's own `projectId` — read by
 * `ownProperty` — must be a data property whose value is exactly the subject's
 * id. Absent (`undefined`), an accessor or a failing descriptor (`'unreadable'`),
 * or a `.value` that is not that string is invalid. A find still treats an
 * absent id as no disagreement, and an unreadable id as invalid. Never throws.
 */
function readBriefSubject(
  request: unknown,
  subject: unknown,
  sameProject: boolean,
  requireRequestProjectId: boolean,
): SubjectRead {
  try {
    const projectRead = ownProperty(subject, 'projectId');
    const digestRead = ownProperty(subject, 'briefPackageDigest');
    const baseRead = ownProperty(subject, 'baseCommit');
    const chainNameRead = ownProperty(subject, 'chainName');
    const integrationRead = ownProperty(subject, 'integrationHeadSha');
    const attemptRead = ownProperty(request, 'attemptId');
    const headRead = ownProperty(request, 'candidateHeadSha');
    const requestProjectRead = ownProperty(request, 'projectId');
    // Chain fields must be absent. An own property, including an accessor, is present.
    if (
      projectRead === undefined || projectRead === 'unreadable' ||
      digestRead === undefined || digestRead === 'unreadable' ||
      baseRead === undefined || baseRead === 'unreadable' ||
      chainNameRead !== undefined || integrationRead !== undefined ||
      attemptRead === undefined || attemptRead === 'unreadable' ||
      headRead === undefined || headRead === 'unreadable'
    ) {
      return { kind: 'invalid' };
    }
    const projectId = projectRead.value;
    const briefPackageDigest = digestRead.value;
    const baseCommit = baseRead.value;
    if (typeof projectId !== 'string' || !isValidBriefProjectId(projectId) || containsSecretShape(projectId)) {
      return { kind: 'invalid' };
    }
    // `ownProperty` returns undefined when absent, 'unreadable' for an accessor
    // or a failing descriptor, and { value } for a data property. A review
    // request must name this project itself. A find carries no project id, so
    // only that path still treats an absent id as "no disagreement".
    if (requireRequestProjectId) {
      if (
        requestProjectRead === undefined ||
        requestProjectRead === 'unreadable' ||
        typeof requestProjectRead.value !== 'string' ||
        requestProjectRead.value !== projectId
      ) {
        return { kind: 'invalid' };
      }
    } else if (requestProjectRead === 'unreadable' || !sameProject) {
      return { kind: 'invalid' };
    }
    if (!isValidBriefPackageDigest(briefPackageDigest)) {
      return { kind: 'invalid' };
    }
    if (typeof baseCommit !== 'string' || !HEAD_PATTERN.test(baseCommit) || baseCommit !== headRead.value) {
      return { kind: 'invalid' };
    }
    if (attemptRead.value !== attemptIdForBrief(projectId, briefPackageDigest)) {
      return { kind: 'invalid' };
    }
    return { kind: 'brief', brief: { projectId, briefPackageDigest, baseCommit } };
  } catch {
    return { kind: 'invalid' };
  }
}

/**
 * The request's subject, read through own properties. An explicit attempt
 * subject must restate the request's own attempt, project and head; it then
 * reads as `absent` (the attempt path). A brief subject is read with
 * `ownProperty` only (an accessor, a throwing descriptor or a proxy trap is
 * `invalid` and the getter never runs). `invalid` is a malformed subject or one
 * that disagrees with the request.
 */
function readSubject(
  request: { readonly projectId?: unknown; readonly attemptId?: unknown; readonly candidateHeadSha?: unknown },
  options?: { readonly requireBriefProjectId?: boolean },
): SubjectRead {
  const requireBriefProjectId = options?.requireBriefProjectId === true;
  const subjectProperty = ownProperty(request, 'subject');
  if (subjectProperty === 'unreadable') {
    // Present but not a plain data property (an accessor, a hostile object): never "absent".
    return { kind: 'invalid' };
  }
  const subject = subjectProperty === undefined ? undefined : subjectProperty.value;
  if (subject === undefined) {
    return { kind: 'absent' };
  }
  const kind = ownValue(subject, 'kind');
  const projectId = ownValue(subject, 'projectId');
  if (typeof projectId !== 'string' || !isNonEmptyTrimmed(projectId)) {
    return { kind: 'invalid' };
  }
  // A find request carries no project id; only a request that names one must agree with the subject.
  // A brief review request is the exception: `requireBriefProjectId` makes an absent id invalid.
  const requestProjectId = ownValue(request, 'projectId');
  const sameProject = requestProjectId === undefined || requestProjectId === projectId;
  if (kind === 'attempt') {
    return sameProject &&
      ownValue(subject, 'attemptId') === ownValue(request, 'attemptId') &&
      ownValue(subject, 'headSha') === ownValue(request, 'candidateHeadSha')
      ? { kind: 'absent' }
      : { kind: 'invalid' };
  }
  if (kind === 'brief') {
    return readBriefSubject(request, subject, sameProject, requireBriefProjectId);
  }
  if (kind !== 'chain') {
    return { kind: 'invalid' };
  }
  const chainName = parseChainName(ownValue(subject, 'chainName'));
  const integrationHeadSha = ownValue(subject, 'integrationHeadSha');
  if (chainName === undefined || typeof integrationHeadSha !== 'string' || !HEAD_PATTERN.test(integrationHeadSha)) {
    return { kind: 'invalid' };
  }
  if (!sameProject || integrationHeadSha !== ownValue(request, 'candidateHeadSha')) {
    return { kind: 'invalid' };
  }
  return { kind: 'chain', chain: { projectId, chainName, integrationHeadSha } };
}

/** The evidence context's stored subject of a chain receipt, as this adapter sends it. */
function evidenceChainSubject(chain: ChainSubject) {
  return {
    kind: 'chain' as const,
    projectId: chain.projectId,
    attemptId: null,
    chainName: chain.chainName,
    integrationHeadSha: chain.integrationHeadSha,
    briefPackageDigest: null,
    baseCommit: null,
  };
}

/** True when a stored receipt is the combined pre-merge review of exactly this chain at this head. */
function isChainReceiptOf(receipt: ReviewReceiptRecord, chain: ChainSubject): boolean {
  const stored = receiptSubjectOf(receipt);
  return (
    receipt.kind === 'pre-merge' &&
    // Fix round 2: the receipt's attempt id must be the chain's derived one —
    // the id the review request itself carried — so a fallback receipt with
    // the right chain subject and a mismatched attempt id is a mismatch,
    // never the chain's review.
    receipt.attemptId === attemptIdForChain(chain.projectId, chain.chainName) &&
    receipt.candidateHeadSha === chain.integrationHeadSha &&
    stored !== null &&
    stored.kind === 'chain' &&
    stored.projectId === chain.projectId &&
    stored.chainName === chain.chainName &&
    stored.integrationHeadSha === chain.integrationHeadSha
  );
}

/** The evidence context's stored subject of a brief receipt, as this adapter sends it. */
function evidenceBriefSubject(brief: BriefSubject) {
  return {
    kind: 'brief' as const,
    projectId: brief.projectId,
    attemptId: null,
    chainName: null,
    integrationHeadSha: null,
    briefPackageDigest: brief.briefPackageDigest,
    baseCommit: brief.baseCommit,
  };
}

/** True when a stored receipt is the brief-verify review of exactly this brief at this base commit. Never throws. */
function isBriefReceiptOf(receipt: ReviewReceiptRecord, brief: BriefSubject): boolean {
  try {
    const stored = receiptSubjectOf(receipt);
    return (
      ownValue(receipt, 'kind') === 'brief-verify' &&
      ownValue(receipt, 'attemptId') === attemptIdForBrief(brief.projectId, brief.briefPackageDigest) &&
      ownValue(receipt, 'candidateHeadSha') === brief.baseCommit &&
      stored !== null &&
      stored.kind === 'brief' &&
      stored.projectId === brief.projectId &&
      stored.briefPackageDigest === brief.briefPackageDigest &&
      stored.baseCommit === brief.baseCommit
    );
  } catch {
    return false;
  }
}

/**
 * True when a stored receipt is about the attempt `owner` names: it is an
 * attempt receipt (no subject, or a subject of the `attempt` kind) and its own
 * ids and its subject both name the owner's project and attempt. Own data
 * properties only (no getter runs), never throws; anything unreadable is false.
 */
function isAttemptReceiptAbout(receipt: unknown, owner: unknown): boolean {
  return isAttemptReceiptSubject(receipt) && isReceiptAboutAssessment(receipt, owner);
}

/**
 * True when an attempt receipt's subject names `projectId` and `attemptId`.
 * The subject is read through own data properties only (no getter runs) and a
 * receipt without a subject reads as one whose subject is its own ids, which
 * the caller binds separately; a missing, unreadable or non-attempt subject is
 * never bound. Never throws.
 */
function isAttemptSubjectBoundTo(
  receipt: { readonly subject?: unknown; readonly projectId?: unknown; readonly attemptId?: unknown },
  projectId: string,
  attemptId: string,
): boolean {
  const subject = receiptSubjectOf(receipt);
  return (
    subject !== null &&
    subject.kind === 'attempt' &&
    subject.projectId === projectId &&
    subject.attemptId === attemptId
  );
}

/** The fixed out-of-scope reason (KF-33b2): never reviewer text. */
const OUT_OF_SCOPE_REASON = 'not a file this lane changed (conductor scope rule)';
/** The fixed follow-up reason (owner decision 2026-12-15): never reviewer text. */
const FOLLOW_UP_REASON = 'new finding outside the re-review scope; recorded as a follow-up (conductor re-review rule)';

/** The evidence reference of a finding recorded as a follow-up of this head. */
function followUpEvidenceRefOf(headSha: string): string {
  return 'followup:' + headSha.slice(0, 12);
}

/** A stored receipt with more findings than this names no follow-ups. */
const MAX_FOLLOW_UP_FINDINGS_READ = 999;
const MAX_RE_REVIEW_FINDINGS = 50;
const MAX_RE_REVIEW_SUMMARY_LENGTH = 2000;

/** A copy of a list of at most `max` one-line entries of at most `maxLength` characters; null for anything else. */
function readReservedLines(source: unknown, key: string, max: number, maxLength: number): string[] | null {
  const read = ownProperty(source, key);
  if (read === undefined || read === 'unreadable' || !Array.isArray(read.value) || read.value.length > max) {
    return null;
  }
  const lines: unknown[] = Array.from(read.value);
  return lines.every(
    (line): line is string => typeof line === 'string' && line.length <= maxLength && !/\p{Cc}/u.test(line),
  )
    ? lines
    : null;
}

/** One optional text of the extract: an own data property of at most `max` characters on one line, else undefined. */
function readReservedText(source: unknown, key: string, max: number): string | undefined {
  const read = ownProperty(source, key);
  const text = read === undefined || read === 'unreadable' ? undefined : read.value;
  // The length is checked once, before any scan.
  return typeof text === 'string' && text.length <= max && !/\p{Cc}/u.test(text) ? text : undefined;
}

/**
 * The reserved scope of a request, copied. A malformed one is dropped, not
 * refused: the review then runs without it, which only makes it stricter. The
 * input boundary line, the bounded bytes line and the goal are each copied only
 * when they are an own data property holding a string within its limit
 * (`MAX_RESERVED_LINE_LENGTH`, `MAX_REVIEW_BOUNDED_BYTES_LENGTH`,
 * `MAX_REVIEW_GOAL_LENGTH`) without control characters, and the bounded bytes
 * line without invisible ones; the accepted gaps are copied only when they are
 * an own data property holding a real array of 1 to `MAX_ACCEPTED_GAPS`
 * strings within `MAX_ACCEPTED_GAP_LENGTH` characters without control or
 * invisible characters. Anything else drops that field and keeps the rest of
 * the scope. Any other own key is ignored, never copied.
 */
function readReservedScope(value: unknown): ReviewReservedScope | undefined {
  try {
    if (!isPlainObject(value)) {
      return undefined;
    }
    // One more than the limit: the last line may count the entries left out.
    const reservedParts = readReservedLines(value, 'reservedParts', MAX_RESERVED_PARTS + 1, MAX_RESERVED_LINE_LENGTH);
    const ownedPaths = readReservedLines(value, 'ownedPaths', MAX_RESERVED_OWNED_PATHS + 1, MAX_RESERVED_LINE_LENGTH);
    if (reservedParts === null || ownedPaths === null) {
      return undefined;
    }
    const inputBoundary = readReservedText(value, 'inputBoundary', MAX_RESERVED_LINE_LENGTH);
    const line = readReservedText(value, 'boundedBytes', MAX_REVIEW_BOUNDED_BYTES_LENGTH);
    const boundedBytes = line !== undefined && INVISIBLE_CHARACTER.test(line) ? undefined : line;
    const goal = readReservedText(value, 'goal', MAX_REVIEW_GOAL_LENGTH);
    const gapsRead = readReservedLines(value, 'acceptedGaps', MAX_ACCEPTED_GAPS, MAX_ACCEPTED_GAP_LENGTH);
    const acceptedGaps =
      gapsRead === null || gapsRead.length === 0 || gapsRead.some((gap) => INVISIBLE_CHARACTER.test(gap))
        ? undefined
        : gapsRead;
    return {
      reservedParts,
      ownedPaths,
      ...(inputBoundary !== undefined ? { inputBoundary } : {}),
      ...(boundedBytes !== undefined ? { boundedBytes } : {}),
      ...(goal !== undefined ? { goal } : {}),
      ...(acceptedGaps !== undefined ? { acceptedGaps } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The tier a request carries: 1, 2, or none. Any other value — a wrong type,
 * a `null`, a number that is not 1 or 2, an array or an array-like object — is
 * a malformed request: `null` here refuses it, and no reviewer is called. The
 * value is read once, from the snapshot of the optional fields, so no later
 * read of the request sees another answer. Never throws.
 */
function readRequestTier(value: unknown): 1 | 2 | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  return value === 1 || value === 2 ? value : null;
}

/**
 * The reserved scope handed to a reviewer: the scope read from the request,
 * plus the tier for a tier 2 request of a kind other than a brief check. A
 * tier 2 request whose scope is unusable is handed an empty scope, so the
 * tier 2 questions are asked even for a brief that yields no extract. A brief
 * check, a tier 1 request and a request without a tier are handed exactly what
 * they were handed before.
 */
function reservedScopeForReview(
  kind: ReviewKind,
  tier: 1 | 2 | undefined,
  scope: ReviewReservedScope | undefined,
): RequestIndependentReviewRequest['reservedScope'] {
  if (kind === 'brief-check') {
    return undefined;
  }
  if (tier !== 2) {
    return scope;
  }
  return scope === undefined ? { reservedParts: [], ownedPaths: [], tier: 2 } : { ...scope, tier: 2 };
}

/** The converging flag of a re-review context: the key only for the literal `true`, nothing when absent, else null. */
function readConverging(value: unknown): Pick<ReReviewContext, 'converging'> | null {
  const converging = ownProperty(value, 'converging');
  if (converging === undefined) {
    return {};
  }
  return converging !== 'unreadable' && converging.value === true ? { converging: true } : null;
}

/**
 * The validated re-review context of a request, copied through own data
 * properties (a getter never runs). `undefined` when absent; `null` when
 * present but malformed, so the request is refused rather than sent unscoped.
 */
function readReReview(value: unknown): ReReviewContext | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  try {
    if (!isPlainObject(value)) {
      return null;
    }
    const base = ownProperty(value, 'fixBaseSha');
    const list = ownProperty(value, 'priorFindings');
    if (base === 'unreadable' || base === undefined || list === 'unreadable' || list === undefined) {
      return null;
    }
    if (typeof base.value !== 'string' || !HEAD_PATTERN.test(base.value)) {
      return null;
    }
    const array = list.value;
    const converging = readConverging(value);
    if (converging === null || !Array.isArray(array) || array.length > MAX_RE_REVIEW_FINDINGS) {
      return null;
    }
    const copied: ReReviewPriorFinding[] = [];
    for (let index = 0; index < array.length; index += 1) {
      if (!(index in array) || !isPlainObject(array[index])) {
        return null;
      }
      const fields = readFindingSummaryFields(array[index]);
      if (
        fields === null ||
        typeof fields.findingId !== 'string' ||
        !isNonEmptyTrimmed(fields.findingId) ||
        (fields.severity !== 'blocker' && fields.severity !== 'major') ||
        typeof fields.summary !== 'string' ||
        fields.summary.length > MAX_RE_REVIEW_SUMMARY_LENGTH ||
        (fields.filePath !== null && typeof fields.filePath !== 'string') ||
        (fields.line !== null && !(typeof fields.line === 'number' && Number.isSafeInteger(fields.line)))
      ) {
        return null;
      }
      copied.push({
        findingId: fields.findingId,
        severity: fields.severity,
        filePath: fields.filePath as string | null,
        line: fields.line as number | null,
        summary: fields.summary,
      });
    }
    return { fixBaseSha: base.value, priorFindings: copied, ...converging };
  } catch {
    return null;
  }
}

export interface ReviewRequestDelegates {
  readonly requestIndependentReview?: RequestIndependentReviewPort['requestIndependentReview'];
  readonly inspectAcceptanceEvidence?: InspectAcceptanceEvidencePort['inspectAcceptanceEvidence'];
  /** KF-33b2: the evidence context's disposition recorder, one id per call. */
  readonly recordFindingDisposition?: RecordFindingDispositionPort['recordFindingDisposition'];
  /** CRI C7: the evidence context's receipt-supersession record. */
  readonly recordReviewSupersession?: RecordReviewSupersessionPort['recordReviewSupersession'];
  /**
   * RV4: archive a screened transport diagnostic under `review-transport-<requestId>`
   * when a rejected review carried one. Optional: absent skips the archive and the
   * typed outcome is returned unchanged; an archive failure is swallowed.
   */
  readonly archiveEvidence?: EvidenceArchivePort['archiveEvidence'];
  /**
   * D1C: the model of the optional opencode fallback reviewer seat. When set
   * (a non-blank string distinct from the request's primary reviewer model),
   * a review rejected as `review-unavailable` with an API-transport code is
   * re-requested once against this seat; absent or equal to the primary
   * model, no fallback runs.
   */
  readonly opencodeFallbackReviewerModel?: string;
  /**
   * D1C fix round 1: the model of the primary reviewer seat served by the
   * `api` transport. The unavailable codes that trigger the fallback
   * (`transport`, `transport-failed`, `seat-busy`, `timeout`) are generic —
   * the opencode transport emits the same ones — so the retry must verify
   * the rejected request actually went through the api route: it runs only
   * when the request's primary reviewer model matches this one. Absent or
   * mismatched, no fallback runs.
   */
  readonly primaryApiReviewerModel?: string;
  /**
   * BL04: the attempt repository read, used to bind a `brief-check` request's
   * `briefText` to the attempt's recorded `briefDigest`. Optional: when
   * absent, the binding falls back to the request's own `briefPackageDigest`.
   * A throw, a null attempt, a non-object attempt, an accessor `briefDigest`,
   * or a recorded digest that differs from the request's declared digest is an
   * `invalid-request` refusal.
   */
  readonly findAttemptById?: AttemptRepositoryPort['findAttemptById'];
}

function isNonEmptyTrimmed(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

const SUPERSESSION_REQUEST_KEYS: readonly string[] = [
  'attemptId',
  'candidateHeadSha',
  'receiptId',
  'supersedingReviewKey',
  'nowIso',
];

/** The request read once as plain data, or null when it is not exactly the declared record. */
function supersessionRequestOf(request: unknown): RecordSupersessionRequest | null {
  const snapshot = snapshotPlainData(request, types.isProxy);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  const record = snapshot.value as Readonly<Record<string, unknown>>;
  const valid =
    Object.keys(record).every((key) => SUPERSESSION_REQUEST_KEYS.includes(key)) &&
    isNonEmptyTrimmed(record.attemptId) &&
    typeof record.candidateHeadSha === 'string' && HEAD_PATTERN.test(record.candidateHeadSha) &&
    isNonEmptyTrimmed(record.receiptId) &&
    isNonEmptyTrimmed(record.supersedingReviewKey) &&
    (!('nowIso' in record) || isNonEmptyTrimmed(record.nowIso));
  return valid ? (record as unknown as RecordSupersessionRequest) : null;
}

function isReviewKind(value: unknown): boolean {
  return typeof value === 'string' && REVIEW_KIND_VALUES.includes(value);
}

/**
 * Snapshot of the named optional own data fields, read once. An accessor (or a
 * failing descriptor read) makes the whole snapshot null: a hostile request is
 * an invalid request, and no getter ever runs.
 */
function snapshotOptionalFields(request: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const read = ownProperty(request, key);
    if (read === 'unreadable') {
      return null;
    }
    if (read !== undefined) {
      out[key] = read.value;
    }
  }
  return out;
}

/** True when `value` is a non-empty dense array whose every index holds a non-blank string (holes are checked by index; `every` skips them). */
function isDenseNonEmptyStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value) || !isNonEmptyTrimmed(value[index])) {
      return false;
    }
  }
  return true;
}

/** True for a plain object (prototype Object.prototype or null). */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * UTF-8 size of a brief, for the `BRIEF_TEXT_MAX_BYTES` cap only.
 * `.length` counts UTF-16 code units, and every code unit encodes to at least
 * one UTF-8 byte, so a string longer than 65536 code units is over 64 KiB.
 * That length is read once and the string is not scanned. Only a string at or
 * under that many code units reaches `Buffer.byteLength`, and then only once.
 * The early return is a lower bound (the code-unit count), never a truncation.
 */
function briefTextByteLength(briefText: string): number {
  if (briefText.length > BRIEF_TEXT_MAX_BYTES) {
    return briefText.length;
  }
  return Buffer.byteLength(briefText, 'utf8');
}

/**
 * True when brief text must be refused. A UTF-16 length over 65536 code units
 * is already over 64 KiB of UTF-8, so that length is read once and neither
 * trim nor `Buffer.byteLength` runs. A shorter string is trimmed, then measured
 * once. Never throws.
 */
function briefTextIsRefused(briefText: unknown): boolean {
  if (typeof briefText !== 'string' || briefText.length > BRIEF_TEXT_MAX_BYTES) {
    return true;
  }
  if (!isNonEmptyTrimmed(briefText)) {
    return true;
  }
  return briefTextByteLength(briefText) > BRIEF_TEXT_MAX_BYTES;
}

interface BriefRequestFields {
  readonly requestId: string;
  readonly policyRevision: string;
  readonly implementerModel: string;
  readonly reviewerModel: string;
  readonly briefText: string;
  /** The raw manifest bytes the frozen-brief digest covers; required for a `brief-verify` request. */
  readonly briefManifestRaw: string;
  readonly nowIso?: string;
}

/**
 * A required brief-request string field: a string, non-empty, not secret-shaped.
 * Cost: linear in the value's length up to the caller's caps; the secret scan
 * runs only after the value is a string.
 */
function isValidBriefRequestString(value: unknown): value is string {
  return typeof value === 'string' && isNonEmptyTrimmed(value) && !containsSecretShape(value);
}

/**
 * The validated optional brief fields of a brief-verify request: `nowIso` (a
 * string when present), no `diffSummary` at all, `briefText` (a string within
 * `BRIEF_TEXT_MAX_BYTES`, refused on its UTF-16 length before any byte count
 * when over 65536 code units) and `briefManifestRaw` (a required non-empty
 * string). Null when any check fails. Cost: linear in the brief text length,
 * capped by `BRIEF_TEXT_MAX_BYTES` (64 KiB). Never throws.
 */
function readBriefOptionalTextFields(
  optional: Record<string, unknown>,
): { readonly nowIso?: string; readonly briefText: string; readonly briefManifestRaw: string } | null {
  const nowIso = optional.nowIso;
  if (nowIso !== undefined && typeof nowIso !== 'string') {
    return null;
  }
  if (optional.diffSummary !== undefined) {
    return null;
  }
  const briefText = optional.briefText;
  // Not a type predicate: a non-string is refused here, and a string still
  // refuses on `.length > 65536` inside `briefTextIsRefused` before any byte count.
  if (typeof briefText !== 'string') {
    return null;
  }
  if (briefTextIsRefused(briefText)) {
    return null;
  }
  // The manifest bytes are required: the frozen-brief digest covers
  // `prose + '\n' + manifestRaw`, so a request without them cannot be bound
  // to the subject's digest at all. A non-string is refused here.
  const briefManifestRaw = optional.briefManifestRaw;
  if (typeof briefManifestRaw !== 'string' || !isNonEmptyTrimmed(briefManifestRaw)) {
    return null;
  }
  return {
    ...(typeof nowIso === 'string' ? { nowIso } : {}),
    briefText,
    briefManifestRaw,
  };
}

/**
 * Own-data fields of a brief-verify request. Null when any check fails.
 * The request's own `projectId` must be present and equal `subjectProjectId`;
 * an absent id is not a match. Cost: a fixed set of keys, plus a brief-text
 * scan capped at `BRIEF_TEXT_MAX_BYTES` (see `readBriefOptionalTextFields`).
 * Never throws.
 */
function readBriefRequestFields(request: unknown, subjectProjectId: string): BriefRequestFields | null {
  try {
    const projectRead = ownProperty(request, 'projectId');
    if (projectRead === undefined || projectRead === 'unreadable' || projectRead.value !== subjectProjectId) {
      return null;
    }
    const optional = snapshotOptionalFields(request, ['briefText', 'briefManifestRaw', 'diffSummary', 'nowIso']);
    const requestId = ownValue(request, 'requestId');
    const policyRevision = ownValue(request, 'policyRevision');
    const implementerModel = ownValue(request, 'implementerModel');
    const reviewerModel = ownValue(request, 'reviewerModel');
    if (optional === null || ownValue(request, 'kind') !== 'brief-verify') {
      return null;
    }
    if (typeof requestId !== 'string' || !REVIEW_REQUEST_ID_PATTERN.test(requestId) || containsSecretShape(requestId)) {
      return null;
    }
    if (!isValidBriefRequestString(policyRevision)) {
      return null;
    }
    if (!isValidBriefRequestString(implementerModel)) {
      return null;
    }
    if (!isValidBriefRequestString(reviewerModel)) {
      return null;
    }
    const texts = readBriefOptionalTextFields(optional);
    if (texts === null) {
      return null;
    }
    return {
      requestId,
      policyRevision,
      implementerModel,
      reviewerModel,
      ...texts,
    };
  } catch {
    return null;
  }
}

/** A brief find's request id: pattern-valid, not secret-shaped. Null when it is not. Never throws. */
function readBriefRequestId(request: unknown): string | null {
  try {
    const read = ownProperty(request, 'requestId');
    if (read === 'unreadable' || read === undefined || typeof read.value !== 'string') {
      return null;
    }
    const requestId = read.value;
    if (!REVIEW_REQUEST_ID_PATTERN.test(requestId) || containsSecretShape(requestId)) {
      return null;
    }
    return requestId;
  } catch {
    return null;
  }
}

/**
 * One array plus the `length` read from its own data descriptor for this
 * operation. Nothing is stored on the array: the next operation reads again.
 */
interface BoundedList {
  readonly list: readonly unknown[];
  readonly length: number;
}

/**
 * The own `length` data descriptor, read for this call only. An accessor, a
 * non-integer, a negative, or a throwing descriptor is null. The number is not
 * remembered, so a later operation on the same array reads `length` again.
 */
function ownArrayLength(value: readonly unknown[]): number | null {
  try {
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      lengthDescriptor === undefined ||
      lengthDescriptor.get !== undefined ||
      !('value' in lengthDescriptor) ||
      typeof lengthDescriptor.value !== 'number' ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      return null;
    }
    return lengthDescriptor.value;
  } catch {
    return null;
  }
}

/**
 * A real array whose length, read once in this call, is within `cap`, or null.
 * Callers iterate with the returned `length` and `ownElement`. A plain
 * `.length` read on `list` would let a Proxy lie on the next access. A later
 * operation calls this again and reads `length` afresh.
 */
function readBoundedList(value: unknown, cap: number): BoundedList | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      return null;
    }
    const length = ownArrayLength(value);
    if (length === null || length > cap) {
      return null;
    }
    return { list: value, length };
  } catch {
    return null;
  }
}

/** The own data-property element at `index`. A hole, an accessor or a throwing descriptor is undefined. */
function ownElement(array: readonly unknown[], index: number): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The assessment's receipt list when it is a dense array no longer than
 * `MAX_BRIEF_RECEIPTS_READ`. Length is the local from `readBoundedList` (one
 * descriptor read for this operation). A longer list, a hole, a non-array, an
 * accessor length or an array-like is null and is not iterated.
 */
function readBoundedReceiptList(value: unknown): BoundedList | null {
  try {
    const bounded = readBoundedList(value, MAX_BRIEF_RECEIPTS_READ);
    if (bounded === null) {
      return null;
    }
    for (let index = 0; index < bounded.length; index += 1) {
      const element = ownElement(bounded.list, index);
      if (typeof element !== 'object' || element === null) {
        return null;
      }
    }
    return bounded;
  } catch {
    return null;
  }
}

type BriefVerifyScan =
  | { readonly outcome: 'list'; readonly receipts: readonly ReviewReceiptRecord[] }
  | { readonly outcome: 'unreadable' };

/**
 * Own-data `brief-verify` receipts, in list order. A hole or an unreadable
 * `kind` stops the scan. `length` is the number this operation already read;
 * this loop does not read `.length`. Never throws.
 */
function collectBriefVerifyReceipts(list: readonly unknown[], length: number): BriefVerifyScan {
  const receipts: ReviewReceiptRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    const receipt = ownElement(list, index);
    if (typeof receipt !== 'object' || receipt === null) {
      return { outcome: 'unreadable' };
    }
    const record = receipt as ReviewReceiptRecord;
    const kindRead = ownProperty(record, 'kind');
    if (kindRead === 'unreadable') {
      return { outcome: 'unreadable' };
    }
    if (kindRead !== undefined && kindRead.value === 'brief-verify') {
      receipts.push(record);
    }
  }
  return { outcome: 'list', receipts };
}

/**
 * True when every collected receipt is this brief's, in list order. An
 * undefined slot is not a match. Never throws: `isBriefReceiptOf` catches.
 */
function everyReceiptIsThisBrief(receipts: readonly ReviewReceiptRecord[], brief: BriefSubject): boolean {
  for (let index = 0; index < receipts.length; index += 1) {
    const candidate = receipts[index];
    if (candidate === undefined || !isBriefReceiptOf(candidate, brief)) {
      return false;
    }
  }
  return true;
}

type LatestBriefPick =
  | { readonly outcome: 'latest'; readonly receipt: ReviewReceiptRecord }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unreadable' };

/**
 * The receipt with the greatest completion instant. Ties keep the later one
 * (`>=`, the same order as the chain path). An empty list is not-found; an
 * undefined slot is unreadable. Throws when `completedAtMs` throws; the caller
 * maps that to unreadable.
 */
function pickLatestBriefReceipt(receipts: readonly ReviewReceiptRecord[]): LatestBriefPick {
  const latest = receipts[0];
  if (latest === undefined) {
    return { outcome: 'not-found' };
  }
  let chosen = latest;
  for (let index = 1; index < receipts.length; index += 1) {
    const candidate = receipts[index];
    if (candidate === undefined) {
      return { outcome: 'unreadable' };
    }
    if (completedAtMs(candidate) >= completedAtMs(chosen)) {
      chosen = candidate;
    }
  }
  return { outcome: 'latest', receipt: chosen };
}

type BriefLatestRequestId =
  | { readonly outcome: 'id'; readonly requestId: string | null }
  | { readonly outcome: 'unreadable' }
  | { readonly outcome: 'mismatch' };

/**
 * The request id on a latest brief receipt. Absent or null is null, matching
 * the chain path's `requestId ?? null` (a manual receipt). A non-string is a
 * mismatch. An accessor is unreadable. The outcome is a tag, so a stored id
 * whose text is `unreadable` or `mismatch` stays an id. Never throws.
 */
function readBriefLatestRequestId(receipt: ReviewReceiptRecord): BriefLatestRequestId {
  const requestIdRead = ownProperty(receipt, 'requestId');
  if (requestIdRead === 'unreadable') {
    return { outcome: 'unreadable' };
  }
  const rawRequestId = requestIdRead === undefined ? undefined : requestIdRead.value;
  if (rawRequestId !== undefined && rawRequestId !== null && typeof rawRequestId !== 'string') {
    return { outcome: 'mismatch' };
  }
  return { outcome: 'id', requestId: typeof rawRequestId === 'string' ? rawRequestId : null };
}

/**
 * Subject match, then the latest receipt's summary. The match runs outside
 * the try, as it did inline: a failure there is a mismatch, not unreadable.
 * A throw from picking or summarizing is unreadable. Same order, same results.
 */
function summarizeLatestBriefReceipts(
  receipts: readonly ReviewReceiptRecord[],
  brief: BriefSubject,
): FindLatestReceiptOfKindResult {
  if (!everyReceiptIsThisBrief(receipts, brief)) {
    return { outcome: 'unavailable', reason: 'receipt-mismatch' };
  }
  try {
    const picked = pickLatestBriefReceipt(receipts);
    if (picked.outcome === 'not-found') {
      return { outcome: 'not-found' };
    }
    if (picked.outcome === 'unreadable') {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    // One length read for this summary. The request-id check stays after it,
    // and the copy below reuses this local instead of reading `length` again.
    const boundedFindings = readReceiptFindings(picked.receipt, 'brief-verify');
    if (boundedFindings === null) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    const requestId = readBriefLatestRequestId(picked.receipt);
    if (requestId.outcome === 'unreadable') {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (requestId.outcome === 'mismatch') {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    const latestSummary = receiptOfKindSummaryOf(
      picked.receipt,
      'brief-verify',
      requestId.requestId,
      boundedFindings,
    );
    if (latestSummary === null) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    return { outcome: 'found', receipt: latestSummary };
  } catch {
    return { outcome: 'unavailable', reason: 'unreadable' };
  }
}

/**
 * True when `request` is a plain object whose named fields are the expected
 * strings: every check is guarded (a null, a non-object, a wrong-typed field,
 * a sparse array, a throwing getter), so validation never throws. The
 * patterns are tested only on verified strings — `.test` never coerces.
 */
function requestFieldsAreValid(
  request: unknown,
  fields: readonly { readonly key: string; readonly kind: 'requestId' | 'head' | 'nonEmpty' | 'reviewKind' }[],
): boolean {
  try {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      return false;
    }
    for (const field of fields) {
      const value = Object.getOwnPropertyDescriptor(request, field.key)?.value;
      if (field.kind === 'requestId') {
        if (typeof value !== 'string' || !REVIEW_REQUEST_ID_PATTERN.test(value)) {
          return false;
        }
      } else if (field.kind === 'head') {
        if (typeof value !== 'string' || !HEAD_PATTERN.test(value)) {
          return false;
        }
      } else if (field.kind === 'reviewKind') {
        if (!isReviewKind(value)) {
          return false;
        }
      } else if (!isNonEmptyTrimmed(value)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * BL04 (fix round 3): the attempt request's required fields, snapshotted once.
 * A hostile `Proxy` can answer attempt A's id when the digest binding reads
 * `request.attemptId` and attempt B's id when dispatch re-reads it, so the
 * binding, the dispatch and the receipt predicate all use this snapshot and
 * never re-read the possibly-hostile request. Every field is read through
 * `ownProperty` (a getter never runs); `null` when any required field is
 * absent, an accessor or a failing descriptor read.
 */
const ATTEMPT_REQUEST_FIELDS = [
  'requestId',
  'kind',
  'attemptId',
  'projectId',
  'policyRevision',
  'implementerModel',
  'reviewerModel',
  'candidateHeadSha',
] as const;

function snapshotAttemptRequestFields(request: unknown): Record<string, unknown> | null {
  const snapshot = snapshotOptionalFields(request, ATTEMPT_REQUEST_FIELDS);
  if (snapshot === null) {
    return null;
  }
  for (const key of ATTEMPT_REQUEST_FIELDS) {
    if (snapshot[key] === undefined) {
      return null;
    }
  }
  return snapshot;
}

function isValidReviewRequest(request: ReviewRequest): boolean {
  return requestFieldsAreValid(request, [
    { key: 'requestId', kind: 'requestId' },
    { key: 'kind', kind: 'reviewKind' },
    { key: 'attemptId', kind: 'nonEmpty' },
    { key: 'projectId', kind: 'nonEmpty' },
    { key: 'policyRevision', kind: 'nonEmpty' },
    { key: 'implementerModel', kind: 'nonEmpty' },
    { key: 'reviewerModel', kind: 'nonEmpty' },
    { key: 'candidateHeadSha', kind: 'head' },
  ]);
}

function isValidFindReceiptRequest(request: FindReviewReceiptRequest): boolean {
  return requestFieldsAreValid(request, [
    { key: 'requestId', kind: 'requestId' },
    { key: 'attemptId', kind: 'nonEmpty' },
    { key: 'candidateHeadSha', kind: 'head' },
  ]);
}

function isValidFindLatestReceiptOfKindRequest(request: FindLatestReceiptOfKindRequest): boolean {
  return requestFieldsAreValid(request, [
    { key: 'attemptId', kind: 'nonEmpty' },
    { key: 'kind', kind: 'reviewKind' },
    { key: 'candidateHeadSha', kind: 'head' },
  ]);
}

function mapVerdict(result: EvidenceResultValue): ReviewVerdict {
  if (result === 'pass') {
    return 'passed';
  }
  if (result === 'fail') {
    return 'failed';
  }
  return 'unknown';
}

/**
 * Findings for this summary, length read once. A brief receipt reads `findings`
 * through `ownProperty` (an accessor is a mismatch and the getter never runs)
 * and refuses a list longer than `MAX_BRIEF_FINDINGS_READ`. Any other kind
 * reads the property directly, capped only by a safe integer. Never caches:
 * the next summary reads `length` again. A brief read never throws; a direct
 * read still throws when the property getter throws, as it did before.
 */
function readReceiptFindings(receipt: ReviewReceiptRecord, kind: ReviewReceiptSummary['kind']): BoundedList | null {
  if (kind === 'brief-verify') {
    const findings = ownProperty(receipt, 'findings');
    if (findings === 'unreadable' || findings === undefined) {
      return null;
    }
    return readBoundedList(findings.value, MAX_BRIEF_FINDINGS_READ);
  }
  return readBoundedList(receipt.findings, Number.MAX_SAFE_INTEGER);
}

/** The summary fields of one finding. The set is fixed: five keys, no caller-supplied names. */
const FINDING_SUMMARY_FIELDS = ['findingId', 'severity', 'summary', 'filePath', 'line'] as const;

type FindingSummaryFields = {
  readonly [Key in (typeof FINDING_SUMMARY_FIELDS)[number]]: unknown;
};

function isDeclaredSeverity(severity: unknown): severity is 'blocker' | 'major' | 'minor' | 'nit' {
  return severity === 'blocker' || severity === 'major' || severity === 'minor' || severity === 'nit';
}

/**
 * The five summary fields, each from its own data descriptor. An accessor is
 * null and the getter never runs. An absent field is `undefined` (nothing is
 * read off the prototype). Cost: the fixed key list above, once. Never throws.
 */
function readFindingSummaryFields(finding: unknown): FindingSummaryFields | null {
  // Partial keeps the readonly modifiers, so the loop cannot assign. Drop them
  // on this local only; the returned value is still FindingSummaryFields.
  const read: { -readonly [K in keyof FindingSummaryFields]?: FindingSummaryFields[K] } = {};
  for (const key of FINDING_SUMMARY_FIELDS) {
    const property = ownProperty(finding, key);
    if (property === 'unreadable') {
      return null;
    }
    read[key] = property === undefined ? undefined : property.value;
  }
  return read as FindingSummaryFields;
}

/**
 * True when every index below `length` is a plain object whose summary fields
 * are own data properties and whose severity is one of the four declared
 * values. Each field is read by its own data descriptor during this pass: an
 * accessor is not dense and the getter never runs. `length` is the local this
 * operation already read: the loop does not read `.length`. A hole, an
 * accessor or a corrupt severity is invalid transport output, never a summary
 * (RV3: a corrupt severity never maps to a verdict). Never throws.
 */
function findingsAreDense(list: readonly unknown[], length: number): boolean {
  try {
    for (let index = 0; index < length; index += 1) {
      const finding = ownElement(list, index);
      if (!isPlainObject(finding)) {
        return false;
      }
      const fields = readFindingSummaryFields(finding);
      if (fields === null || !isDeclaredSeverity(fields.severity)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The summary's finding list, copied from the data descriptors already
 * accepted by the density pass, up to `length`. Null when the findings are
 * not dense or a field is an accessor (the getter never runs). Does not read
 * `.length` and does not call `map` (both would re-enter a Proxy).
 */
function copyBoundedFindings(list: readonly unknown[], length: number): ReviewReceiptSummary['findings'] | null {
  if (!findingsAreDense(list, length)) {
    return null;
  }
  const copied: Array<ReviewReceiptSummary['findings'][number]> = [];
  for (let index = 0; index < length; index += 1) {
    const fields = readFindingSummaryFields(ownElement(list, index));
    if (fields === null || !isDeclaredSeverity(fields.severity)) {
      return null;
    }
    copied.push({
      findingId: fields.findingId as string,
      severity: fields.severity,
      summary: fields.summary as string,
      filePath: fields.filePath as string | null,
      line: fields.line as number | null,
    });
  }
  return copied;
}

/**
 * One shared summary builder used by requestReview and findReviewReceipt. The kind and request id are the
 * values the caller has already matched on the receipt; nothing is defaulted here. Null when the
 * receipt's findings are not a dense array of plain objects: the caller treats that as a mismatch.
 */
function receiptOfKindSummaryOf(
  receipt: ReviewReceiptRecord,
  kind: ReviewReceiptSummary['kind'],
  requestId: string | null,
  preparedFindings?: BoundedList,
): ReviewReceiptOfKind | null {
  // `preparedFindings` is the one length read already done for this operation.
  // Otherwise this summary reads `length` once itself.
  const bounded = preparedFindings ?? readReceiptFindings(receipt, kind);
  if (bounded === null) {
    return null;
  }
  const findings = copyBoundedFindings(bounded.list, bounded.length);
  if (findings === null) {
    return null;
  }
  return {
    receiptId: receipt.id,
    requestId,
    kind,
    reviewerModel: receipt.reviewerModel,
    candidateHeadSha: receipt.candidateHeadSha,
    // RV3: an unverified stored receipt never maps to a verdict; it reads
    // `unknown` so every downstream decider keeps it unknown (fail closed).
    verdict: receipt.readOnlyVerified === true ? mapVerdict(receipt.result) : 'unknown',
    findings,
    // The fixed cause code travels only on an unknown receipt whose code is
    // one of the declared tokens and a journal-legal lowercase code; the key
    // is omitted otherwise, so existing assertions without it stay identical.
    ...(receipt.result === 'unknown' &&
    typeof receipt.unknownReason === 'string' &&
    REVIEW_UNKNOWN_REASON_CODES.has(receipt.unknownReason) &&
    LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(receipt.unknownReason)
      ? { unknownReason: receipt.unknownReason as ReviewUnknownReason }
      : {}),
  };
}

function summaryOf(
  receipt: ReviewReceiptRecord,
  kind: ReviewReceiptSummary['kind'],
  requestId: string,
): ReviewReceiptSummary | null {
  const ofKind = receiptOfKindSummaryOf(receipt, kind, requestId);
  return ofKind === null ? null : { ...ofKind, requestId };
}

/**
 * The ids of the receipt's findings that the store holds as follow-ups of its head. A list that is too long or
 * cannot be read whole names none, so its findings keep blocking.
 */
function followUpFindingIdsOf(receipt: ReviewReceiptRecord): readonly string[] {
  try {
    const bounded = readBoundedList(receipt.findings, MAX_FOLLOW_UP_FINDINGS_READ);
    if (bounded === null) {
      return [];
    }
    const followUpRef = followUpEvidenceRefOf(receipt.candidateHeadSha);
    const ids: string[] = [];
    for (let index = 0; index < bounded.length; index += 1) {
      const finding = ownElement(bounded.list, index);
      const read = snapshotOptionalFields(finding, ['findingId', 'state', 'dispositionEvidenceRef']);
      if (read === null || typeof read.findingId !== 'string') {
        return [];
      }
      if (read.state === 'out-of-scope' && read.dispositionEvidenceRef === followUpRef) {
        ids.push(read.findingId);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/** What the store adds to a receipt read back: its marks and its follow-ups; a key is absent unless it holds. */
function storeMarksOf(
  receipt: ReviewReceiptRecord,
  assessment: EvidenceAssessmentRecord,
): Pick<ReviewReceiptSummary, 'clearedByScope' | 'superseded' | 'followUpFindingIds'> {
  const followUpFindingIds = followUpFindingIdsOf(receipt);
  return {
    ...(isReviewClearedByScope(receipt, assessment) ? { clearedByScope: true } : {}),
    ...(isSuperseded(receipt, assessment) ? { superseded: true } : {}),
    ...(followUpFindingIds.length > 0 ? { followUpFindingIds } : {}),
  };
}

/** Whether acceptance drops the receipt; one that cannot be judged still counts. */
function isSuperseded(receipt: ReviewReceiptRecord, assessment: EvidenceAssessmentRecord): boolean {
  try {
    return !effectiveReviewReceipts(assessment).includes(receipt);
  } catch {
    return false;
  }
}

function mapRejection(
  rejection: ReviewRejection | undefined,
  code?: ReviewUnavailableCode | 'not-read-only' | 'invalid-receipt',
): ReviewRequestResult {
  // The fixed reason code journals as the result's `detail` only when it is a
  // member of the declared code unions AND matches the run-journal pattern;
  // anything else (an absent or unknown code) is null, so neither free text
  // nor an undeclared token ever reaches the journal.
  const detail =
    code !== undefined && REVIEW_DETAIL_CODES.has(code) && LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(code) ? code : null;
  switch (rejection) {
    case 'review-unavailable':
    case 'not-read-only':
    case 'invalid-receipt':
      return { outcome: 'no-receipt', reason: rejection, detail };
    case 'invalid-request':
    case 'not-independent':
    case 'seat-refused':
    case 'no-assessment':
    case 'assessment-mismatch':
    case 'assessment-terminal':
    case 'request-id-reused':
      return { outcome: 'refused', reason: rejection, detail };
    default:
      return { outcome: 'refused', reason: 'unclassified', detail: null };
  }
}

/** A receipt's completion instant; an unparseable timestamp sorts before every parseable one. */
function completedAtMs(receipt: ReviewReceiptRecord): number {
  const ms = Date.parse(receipt.completedAtIso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

type AssessmentRead =
  | { readonly outcome: 'assessment'; readonly assessment: EvidenceAssessmentRecord }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: 'not-configured' | 'unreadable' };

/**
 * The brief receipts in `list` whose own `requestId` is `requestId`, in list
 * order. A hole, a non-object entry or an unreadable `requestId` is null (the
 * caller reads it as `unreadable`). `length` is the number this operation
 * already read; this loop does not read `.length`. Cost: linear in
 * `list.length`, capped by `MAX_BRIEF_RECEIPTS_READ` (256). Never throws.
 */
function matchBriefReceiptsByRequestId(list: BoundedList, requestId: string): ReviewReceiptRecord[] | null {
  const matches: ReviewReceiptRecord[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const receipt = ownElement(list.list, index);
    if (typeof receipt !== 'object' || receipt === null) {
      return null;
    }
    const record = receipt as ReviewReceiptRecord;
    const idRead = ownProperty(record, 'requestId');
    if (idRead === 'unreadable') {
      return null;
    }
    if (idRead !== undefined && idRead.value === requestId) {
      matches.push(record);
    }
  }
  return matches;
}

/**
 * The summary of the single matched brief receipt: more than one match, no
 * match at all, or a receipt that is not this brief's receipt is
 * `receipt-mismatch`; a failing summary read is `unreadable`. Cost: constant
 * besides the summary read, linear in the findings array length, capped by
 * `MAX_BRIEF_FINDINGS_READ` (1024). Never throws.
 */
function summarizeBriefReceiptMatch(
  matches: readonly ReviewReceiptRecord[],
  brief: BriefSubject,
  requestId: string,
): FindReviewReceiptResult {
  const only = matches[0];
  if (only === undefined || matches.length > 1 || !isBriefReceiptOf(only, brief)) {
    return { outcome: 'unavailable', reason: 'receipt-mismatch' };
  }
  try {
    const summary = summaryOf(only, 'brief-verify', requestId);
    return summary === null
      ? { outcome: 'unavailable', reason: 'receipt-mismatch' }
      : { outcome: 'found', receipt: summary };
  } catch {
    return { outcome: 'unavailable', reason: 'unreadable' };
  }
}

export class ReviewRequestAdapter implements ReviewRequestPort {
  constructor(private readonly delegates: ReviewRequestDelegates = {}) {}

  /**
   * RV4: screen the transport diagnostic's stderr and archive it under
   * `review-transport-<requestId>`. The content is JSON of only `exitCode`,
   * `timedOut`, `stdoutEmpty` and the screened stderr (or `null`): no path
   * except the `[path]` token and no secret text. An archive failure is
   * swallowed; the review outcome is unchanged.
   */
  private async archiveTransportDiagnostic(
    requestId: string,
    candidateHeadSha: string,
    diagnostic: ReviewTransportDiagnostic,
  ): Promise<void> {
    const archive = this.delegates.archiveEvidence;
    if (archive === undefined) {
      return;
    }
    const screenedStderr = diagnostic.stderr === null ? null : screenTransportText(diagnostic.stderr);
    try {
      await archive({
        artifactId: 'review-transport-' + requestId,
        candidateHeadSha,
        content: JSON.stringify({
          exitCode: diagnostic.exitCode,
          timedOut: diagnostic.timedOut,
          stdoutEmpty: diagnostic.stdoutEmpty,
          stderr: screenedStderr,
        }),
      });
    } catch {
      // Swallowed: an archive miss never changes the review outcome.
    }
  }

  /**
   * D1C: the opencode fallback reviewer seat's model, read from the delegates
   * through own data properties (a getter never runs). Null when it is absent,
   * a non-string, blank, or equal after trimming to the primary reviewer
   * model: no fallback seat, no fallback.
   */
  private opencodeFallbackReviewerModel(primaryReviewerModel: string): string | null {
    const value = ownValue(this.delegates, 'opencodeFallbackReviewerModel');
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed === '' || trimmed === primaryReviewerModel.trim() ? null : trimmed;
  }

  /**
   * D1C fix round 1: whether the rejected request's primary reviewer model is
   * the configured api seat's model — the only route the fallback may follow
   * up, because the triggering codes are shared with the opencode transport.
   * Read through own data properties (a getter never runs); false when absent,
   * a non-string, blank, or not equal after trimming to the request's model.
   */
  private primaryRouteIsApi(primaryReviewerModel: string): boolean {
    const value = ownValue(this.delegates, 'primaryApiReviewerModel');
    return typeof value === 'string' && value.trim() !== '' && value.trim() === primaryReviewerModel.trim();
  }

  /**
   * D1C: one bounded dispatch of an independent review, shared by the attempt,
   * the chain and the brief paths. A throwing delegate is `unknown`/`delegate-failed`.
   * The delegate's answer is validated through own properties: a null,
   * non-object, unknown-outcome, throwing-getter or reviewed-without-receipt
   * answer is an unavailable review, never an exception and never a retry. A
   * rejected diagnostic is archived as in RV4. Then — at most once, only when
   * the rejection is `review-unavailable` with an API-transport code and a
   * distinct opencode fallback seat is configured and the request's primary
   * reviewer model is the configured api seat's model (the triggering codes
   * are shared with the opencode transport) — the same review is re-requested
   * against the fallback reviewer model; its answer is mapped and returned
   * without any further retry.
   */
  private async dispatchReview(
    reviewInput: RequestIndependentReviewRequest,
    context: { readonly requestId: string; readonly candidateHeadSha: string },
    validateReceipt: (receipt: ReviewReceiptRecord) => boolean,
    kind: ReviewKind,
    retried: boolean,
  ): Promise<ReviewRequestResult> {
    let result: unknown;
    try {
      const requestIndependentReview = this.delegates.requestIndependentReview;
      if (requestIndependentReview === undefined) {
        return { outcome: 'refused', reason: 'not-configured', detail: null };
      }
      result = await requestIndependentReview(reviewInput);
    } catch {
      return { outcome: 'unknown', reason: 'delegate-failed' };
    }
    if (!isPlainObject(result)) {
      return { outcome: 'no-receipt', reason: 'review-unavailable', detail: null };
    }
    const outcome = ownValue(result, 'outcome');
    if (outcome === 'reviewed') {
      const read = ownProperty(result, 'receipt');
      const receipt = read !== undefined && typeof read === 'object' ? read.value : undefined;
      if (!isPlainObject(receipt)) {
        return { outcome: 'no-receipt', reason: 'review-unavailable', detail: null };
      }
      if (!validateReceipt(receipt as ReviewReceiptRecord)) {
        return { outcome: 'unknown', reason: 'receipt-mismatch' };
      }
      const summary = summaryOf(receipt as ReviewReceiptRecord, kind, context.requestId);
      return summary === null
        ? { outcome: 'unknown', reason: 'receipt-mismatch' }
        : { outcome: 'receipt', receipt: summary };
    }
    if (outcome !== 'rejected') {
      return { outcome: 'no-receipt', reason: 'review-unavailable', detail: null };
    }
    // Every field is a data-property read; a hostile answer never throws here.
    const rejection = ownValue(result, 'rejection');
    const code = ownValue(result, 'code');
    const diagnostic = ownValue(result, 'diagnostic');
    if (code !== undefined && diagnostic !== undefined) {
      await this.archiveTransportDiagnostic(
        context.requestId,
        context.candidateHeadSha,
        diagnostic as ReviewTransportDiagnostic,
      );
    }
    if (
      !retried &&
      rejection === 'review-unavailable' &&
      typeof code === 'string' &&
      API_TRANSPORT_UNAVAILABLE_CODES.has(code) &&
      this.primaryRouteIsApi(reviewInput.reviewerModel)
    ) {
      const fallbackModel = this.opencodeFallbackReviewerModel(reviewInput.reviewerModel);
      if (fallbackModel !== null) {
        return await this.dispatchReview(
          { ...reviewInput, reviewerModel: fallbackModel },
          context,
          validateReceipt,
          kind,
          true,
        );
      }
    }
    return mapRejection(rejection as ReviewRejection | undefined, code as ReviewUnavailableCode | undefined);
  }

  /** The attempt's assessment through the inspection delegate: the one read both receipt lookups share. */
  private async readAssessmentOf(attemptId: string): Promise<AssessmentRead> {
    if (!this.delegates.inspectAcceptanceEvidence) {
      return { outcome: 'unavailable', reason: 'not-configured' };
    }
    let inspected: InspectAcceptanceEvidenceResult;
    try {
      inspected = await this.delegates.inspectAcceptanceEvidence({
        assessmentId: assessmentIdForAttempt(attemptId),
      });
    } catch {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (inspected.outcome === 'not-found' || inspected.assessment.attemptId !== attemptId) {
      return { outcome: 'not-found' };
    }
    return { outcome: 'assessment', assessment: inspected.assessment };
  }

  /**
   * The combined pre-merge review of a chain at its integration head: one
   * evidence request on the chain subject, mapped exactly as the attempt path
   * maps its outcome, with a receipt for any other subject treated as unknown.
   */
  private async requestChainReview(request: ReviewRequest, chain: ChainSubject): Promise<ReviewRequestResult> {
    // Every field is snapshotted once from own data properties: a throwing
    // getter is an invalid request, never an exception.
    const optional = snapshotOptionalFields(request, ['diffSummary', 'nowIso']);
    const requestId = ownValue(request, 'requestId');
    const policyRevision = ownValue(request, 'policyRevision');
    const implementerModel = ownValue(request, 'implementerModel');
    const reviewerModel = ownValue(request, 'reviewerModel');
    const diffSummary = optional?.diffSummary;
    const nowIso = optional?.nowIso;
    if (
      optional === null ||
      ownValue(request, 'kind') !== 'pre-merge' ||
      typeof requestId !== 'string' ||
      !REVIEW_REQUEST_ID_PATTERN.test(requestId) ||
      !isNonEmptyTrimmed(policyRevision) ||
      !isNonEmptyTrimmed(implementerModel) ||
      !isNonEmptyTrimmed(reviewerModel) ||
      (nowIso !== undefined && typeof nowIso !== 'string') ||
      (diffSummary !== undefined &&
        (typeof diffSummary !== 'string' || Buffer.byteLength(diffSummary, 'utf8') > DIFF_SUMMARY_MAX_BYTES))
    ) {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    if (!this.delegates.requestIndependentReview) {
      return { outcome: 'refused', reason: 'not-configured', detail: null };
    }
    return this.dispatchReview(
      {
        assessmentId: assessmentIdForChain(chain.projectId, chain.chainName),
        projectId: chain.projectId,
        attemptId: attemptIdForChain(chain.projectId, chain.chainName),
        candidateHeadSha: chain.integrationHeadSha,
        policyRevision: policyRevision as string,
        implementerModel: implementerModel as string,
        reviewerModel: reviewerModel as string,
        kind: 'pre-merge',
        requestId,
        subject: evidenceChainSubject(chain),
        ...(diffSummary !== undefined ? { diffSummary } : {}),
        ...(nowIso !== undefined ? { nowIso } : {}),
      },
      { requestId, candidateHeadSha: chain.integrationHeadSha },
      (receipt) => receipt.requestId === requestId && isChainReceiptOf(receipt, chain),
      'pre-merge',
      false,
    );
  }

  /**
   * The brief-verify review of a frozen brief at its base commit. Validation
   * failure is `invalid-request`; a missing delegate is `not-configured`.
   * A throw while reading the delegate's reply is `no-receipt` /
   * `review-unavailable`. The delegate itself throwing is `unknown` /
   * `delegate-failed`, inside `dispatchReview`.
   */
  private async requestBriefReview(request: ReviewRequest, brief: BriefSubject): Promise<ReviewRequestResult> {
    const fields = readBriefRequestFields(request, brief.projectId);
    if (fields === null) {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    // Bind the whole frozen brief package — the prose plus the raw manifest
    // bytes — to the digest the subject names before anything is forwarded to
    // a reviewer. The digest was produced by `computeBriefPackageDigest`
    // ({ prose, manifestRaw }) with the SHA-256 function every production
    // composition root injects: `prose + '\n' + manifestRaw`, a package of
    // several parts. The request must carry both parts; a prose-only digest
    // can never equal such a package digest, so a request without
    // `briefManifestRaw` is refused above. Cost: one digest over at most
    // 64 KiB of prose plus 256 KiB of manifest (the formula refuses either
    // when larger).
    const packageDigest = computeBriefPackageDigest(
      { prose: fields.briefText, manifestRaw: fields.briefManifestRaw },
      sha256HexDigest,
    );
    if (!packageDigest.ok || packageDigest.briefDigest !== brief.briefPackageDigest) {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    if (!this.delegates.requestIndependentReview) {
      return { outcome: 'refused', reason: 'not-configured', detail: null };
    }
    try {
      return await this.dispatchReview(
        {
          assessmentId: assessmentIdForBrief(brief.projectId, brief.briefPackageDigest),
          projectId: brief.projectId,
          attemptId: attemptIdForBrief(brief.projectId, brief.briefPackageDigest),
          candidateHeadSha: brief.baseCommit,
          policyRevision: fields.policyRevision,
          implementerModel: fields.implementerModel,
          reviewerModel: fields.reviewerModel,
          kind: 'brief-verify',
          requestId: fields.requestId,
          subject: evidenceBriefSubject(brief),
          briefText: fields.briefText,
          ...(fields.nowIso !== undefined ? { nowIso: fields.nowIso } : {}),
        },
        { requestId: fields.requestId, candidateHeadSha: brief.baseCommit },
        (receipt) =>
          ownValue(receipt, 'requestId') === fields.requestId &&
          isBriefReceiptOf(receipt, brief),
        'brief-verify',
        false,
      );
    } catch {
      return { outcome: 'no-receipt', reason: 'review-unavailable', detail: null };
    }
  }

  /**
   * BL04: binds a `brief-check` request's brief text to the frozen brief
   * package digest before anything is forwarded to a reviewer. The request
   * must carry both digest parts (`briefText` and `briefManifestRaw`) plus a
   * valid `briefPackageDigest`; the recomputed
   * `computeBriefPackageDigest({ prose, manifestRaw })` — `prose + '\n' +
   * manifestRaw` with the SHA-256 function the production composition root
   * injects — must equal it, and when the attempt repository is bound, the
   * attempt's recorded `briefDigest` must equal it too. The attempt record is
   * read only through own data properties: an accessor `briefDigest` never
   * runs its getter and is a refusal. `attemptId` is the value snapshotted
   * from the request before this runs (fix round 3), never a re-read of the
   * possibly-hostile request. Returns the typed `invalid-request`
   * refusal, or null when the binding holds. Cost: linear in the capped
   * inputs (one digest over at most `BRIEF_TEXT_MAX_BYTES` of prose plus
   * `BRIEF_PACKAGE_MAX_MANIFEST_BYTES` of manifest, both caps enforced by the
   * digest formula's own refusals) plus one repository read. Never throws.
   */
  private async bindBriefCheckDigest(
    attemptId: string,
    briefText: string,
    optional: Record<string, unknown>,
  ): Promise<ReviewRequestResult | null> {
    const refuse = (): ReviewRequestResult => ({ outcome: 'refused', reason: 'invalid-request', detail: null });
    // Blank prose, over-size text and a non-string are the adapter's own
    // budget refusals; the digest formula below adds the secret-shape refusals
    // for prose and manifest and the 256 KiB manifest cap.
    if (briefTextIsRefused(briefText)) {
      return refuse();
    }
    const briefManifestRaw = optional.briefManifestRaw;
    if (typeof briefManifestRaw !== 'string' || !isNonEmptyTrimmed(briefManifestRaw)) {
      return refuse();
    }
    const briefPackageDigest = optional.briefPackageDigest;
    if (!isValidBriefPackageDigest(briefPackageDigest)) {
      return refuse();
    }
    const computed = computeBriefPackageDigest(
      { prose: briefText, manifestRaw: briefManifestRaw },
      sha256HexDigest,
    );
    if (!computed.ok || computed.briefDigest !== briefPackageDigest) {
      return refuse();
    }
    const findAttemptById = this.delegates.findAttemptById;
    if (findAttemptById === undefined) {
      // No repository bound: the request's own declared digest is the binding
      // anchor, already recomputed and matched above.
      return null;
    }
    let attempt: unknown;
    try {
      attempt = await findAttemptById(attemptId);
    } catch {
      return refuse();
    }
    if (attempt === null || typeof attempt !== 'object' || Array.isArray(attempt)) {
      return refuse();
    }
    const digestRead = ownProperty(attempt, 'briefDigest');
    // Absent, an accessor (the getter never runs) or a non-string recorded
    // digest cannot confirm the declared one.
    if (digestRead === undefined || digestRead === 'unreadable' || typeof digestRead.value !== 'string') {
      return refuse();
    }
    if (digestRead.value !== briefPackageDigest) {
      return refuse();
    }
    return null;
  }

  async requestReview(request: ReviewRequest): Promise<ReviewRequestResult> {
    const subject = readSubject(request, { requireBriefProjectId: true });
    if (subject.kind === 'invalid') {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    // The tier is copied once with the other optional fields and read only from
    // that copy; a tier that is neither 1 nor 2 refuses the request on every
    // subject path, including the brief and chain subjects.
    const tierFields = snapshotOptionalFields(request, ['tier']);
    const tier = tierFields === null ? null : readRequestTier(tierFields.tier);
    if (tier === null) {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    if (subject.kind === 'brief') {
      return this.requestBriefReview(request, subject.brief);
    }
    if (ownValue(request, 'kind') === 'brief-verify') {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    if (subject.kind === 'chain') {
      return this.requestChainReview(request, subject.chain);
    }
    const optional = snapshotOptionalFields(request, ['briefText', 'briefManifestRaw', 'briefPackageDigest', 'reReview', 'reservedScope', 'nowIso']);
    const briefText = optional?.briefText;
    const nowIso = optional?.nowIso;
    const reReview = readReReview(optional?.reReview);
    const reservedScope = readReservedScope(optional?.reservedScope);
    // BL04 (fix round 3): the required request fields are snapshotted once
    // through own data properties before anything re-reads the request; the
    // snapshot is validated in place of the request, so a Proxy that changes
    // its answers between the digest binding and dispatch cannot bind attempt
    // A's digest to a reviewer request for attempt B.
    const requestSnapshot = snapshotAttemptRequestFields(request);
    if (
      optional === null ||
      requestSnapshot === null ||
      reReview === null ||
      !isValidReviewRequest(requestSnapshot as unknown as ReviewRequest) ||
      (nowIso !== undefined && typeof nowIso !== 'string') ||
      (briefText !== undefined &&
        (typeof briefText !== 'string' || briefTextByteLength(briefText) > BRIEF_TEXT_MAX_BYTES))
    ) {
      return { outcome: 'refused', reason: 'invalid-request', detail: null };
    }
    // isValidReviewRequest accepted the snapshotted kind. brief-verify was
    // refused above, so this is an attempt kind.
    const kind = requestSnapshot.kind as ReviewKind;
    // BL04: a brief-check that carries brief text binds it to the frozen
    // brief's package digest before any reviewer is called. The binding runs
    // before the `not-configured` check so an unbound brief is an
    // `invalid-request`, never a configuration complaint. Cost: one digest
    // over at most 64 KiB of prose plus 256 KiB of manifest, plus one
    // repository read; every refusal below returns before the reviewer call.
    if (kind === 'brief-check' && briefText !== undefined) {
      const bound = await this.bindBriefCheckDigest(
        requestSnapshot.attemptId as string,
        briefText as string,
        optional,
      );
      if (bound !== null) {
        return bound;
      }
    }
    if (!this.delegates.requestIndependentReview) {
      return { outcome: 'refused', reason: 'not-configured', detail: null };
    }
    const attemptId = requestSnapshot.attemptId as string;
    const projectId = requestSnapshot.projectId as string;
    const candidateHeadSha = requestSnapshot.candidateHeadSha as string;
    // The scope a reviewer is handed: the extract of the frozen brief, and for
    // a tier 2 request the tier with it.
    const scope = reservedScopeForReview(kind, tier, reservedScope);
    return this.dispatchReview(
      {
        assessmentId: assessmentIdForAttempt(attemptId),
        projectId,
        attemptId,
        candidateHeadSha,
        policyRevision: requestSnapshot.policyRevision as string,
        implementerModel: requestSnapshot.implementerModel as string,
        reviewerModel: requestSnapshot.reviewerModel as string,
        kind,
        requestId: requestSnapshot.requestId as string,
        // The frozen brief flows through only for a brief-check, so any other
        // kind's transport call carries exactly the fields it carried before.
        ...(kind === 'brief-check' && briefText !== undefined ? { briefText: briefText as string } : {}),
        // The re-review scope reaches only a code-review's reviewer.
        ...(kind === 'code-review' && reReview !== undefined ? { reReview } : {}),
        // A brief-check reads the whole brief, so the extract is for the other two kinds.
        ...(scope !== undefined ? { reservedScope: scope } : {}),
        ...(nowIso !== undefined ? { nowIso } : {}),
      },
      { requestId: requestSnapshot.requestId as string, candidateHeadSha },
      (receipt) =>
        receipt.requestId === requestSnapshot.requestId &&
        receipt.kind === kind &&
        receipt.attemptId === attemptId &&
        receipt.candidateHeadSha === candidateHeadSha &&
        // A brief-check receipt is about the brief, never the attempt
        // assessment, so it is bound to the request's project and attempt
        // directly, plus the same assessment id this attempt answers to
        // (CO18a7d fix round 3 — a matching-request receipt naming a
        // different assessment is not evidence for this one); every other
        // kind is bound through the full predicate.
        (kind === 'brief-check'
          ? isAttemptReceiptSubject(receipt) &&
            receipt.projectId === projectId &&
            receipt.attemptId === attemptId &&
            isAttemptSubjectBoundTo(receipt, projectId, attemptId) &&
            isReceiptAboutAssessment(receipt, {
              id: assessmentIdForAttempt(attemptId),
              projectId,
              attemptId,
            })
          : isAttemptReceiptAbout(receipt, {
              id: assessmentIdForAttempt(attemptId),
              projectId,
              attemptId,
            })),
      kind,
      false,
    );
  }

  async findReviewReceipt(request: FindReviewReceiptRequest): Promise<FindReviewReceiptResult> {
    const subject = readSubject(request);
    if (subject.kind === 'invalid') {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    if (subject.kind === 'brief') {
      return this.findBriefReceipt(request, subject.brief);
    }
    if (subject.kind === 'chain') {
      return this.findChainReceipt(request, subject.chain);
    }
    if (!isValidFindReceiptRequest(request)) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const read = await this.readAssessmentOf(request.attemptId);
    if (read.outcome !== 'assessment') {
      return read;
    }
    const matches = read.assessment.reviewReceipts.filter(
      (receipt) => receipt.requestId === request.requestId,
    );
    if (matches.length === 0) {
      return { outcome: 'not-found' };
    }
    const [only] = matches;
    if (
      matches.length > 1 ||
      only.candidateHeadSha !== request.candidateHeadSha ||
      only.attemptId !== request.attemptId ||
      only.kind === undefined ||
      // A brief-check receipt is about the brief, never the attempt
      // assessment, so it is bound to the assessment's project and attempt
      // directly, plus the same assessment id being read (CO18a7d fix round
      // 3 — a matching-request receipt naming a different assessment is not
      // evidence for this one); every other kind is bound through the full
      // predicate.
      (only.kind === 'brief-check'
        ? !isAttemptReceiptSubject(only) ||
          only.projectId !== read.assessment.projectId ||
          only.attemptId !== read.assessment.attemptId ||
          !isAttemptSubjectBoundTo(only, read.assessment.projectId, read.assessment.attemptId) ||
          !isReceiptAboutAssessment(only, read.assessment)
        : !isAttemptReceiptAbout(only, read.assessment))
    ) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    const summary = summaryOf(only, only.kind, request.requestId);
    return summary === null
      ? { outcome: 'unavailable', reason: 'receipt-mismatch' }
      : { outcome: 'found', receipt: { ...summary, ...storeMarksOf(only, read.assessment) } };
  }
  /** The chain's receipt for one request id, from the chain's own assessment; another kind, head or subject is a mismatch. */
  private async findChainReceipt(request: FindReviewReceiptRequest, chain: ChainSubject): Promise<FindReviewReceiptResult> {
    if (!REVIEW_REQUEST_ID_PATTERN.test(request.requestId)) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const read = await this.readAssessmentOf(attemptIdForChain(chain.projectId, chain.chainName));
    if (read.outcome !== 'assessment') {
      return read;
    }
    const matches = read.assessment.reviewReceipts.filter((receipt) => receipt.requestId === request.requestId);
    if (matches.length === 0) {
      return { outcome: 'not-found' };
    }
    const [only] = matches;
    if (matches.length > 1 || !isChainReceiptOf(only, chain)) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    const summary = summaryOf(only, 'pre-merge', request.requestId);
    return summary === null
      ? { outcome: 'unavailable', reason: 'receipt-mismatch' }
      : { outcome: 'found', receipt: summary };
  }

  /** The brief's receipt for one request id, from the brief's own assessment. Never throws. */
  private async findBriefReceipt(request: FindReviewReceiptRequest, brief: BriefSubject): Promise<FindReviewReceiptResult> {
    const requestId = readBriefRequestId(request);
    if (requestId === null) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    let read: AssessmentRead;
    try {
      read = await this.readAssessmentOf(attemptIdForBrief(brief.projectId, brief.briefPackageDigest));
    } catch {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (read.outcome !== 'assessment') {
      return read;
    }
    const list = readBoundedReceiptList(ownValue(read.assessment, 'reviewReceipts'));
    if (list === null) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const matches = matchBriefReceiptsByRequestId(list, requestId);
    if (matches === null) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (matches.length === 0) {
      return { outcome: 'not-found' };
    }
    return summarizeBriefReceiptMatch(matches, brief, requestId);
  }

  private async findLatestChainReceiptOfKind(
    request: FindLatestReceiptOfKindRequest,
    chain: ChainSubject,
  ): Promise<FindLatestReceiptOfKindResult> {
    const read = await this.readAssessmentOf(attemptIdForChain(chain.projectId, chain.chainName));
    if (read.outcome !== 'assessment') {
      return read;
    }
    const ofKind = read.assessment.reviewReceipts.filter((receipt) => receipt.kind === request.kind);
    if (ofKind.length === 0) {
      return { outcome: 'not-found' };
    }
    if (!ofKind.every((receipt) => isChainReceiptOf(receipt, chain))) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    // Latest is the last one recorded: the store appends, and a receipt's own
    // `completedAtIso` is never read to choose a verdict.
    const latest = ofKind[ofKind.length - 1];
    const latestSummary = receiptOfKindSummaryOf(latest, 'pre-merge', latest.requestId ?? null);
    return latestSummary === null
      ? { outcome: 'unavailable', reason: 'receipt-mismatch' }
      : { outcome: 'found', receipt: latestSummary };
  }

  /**
   * The latest brief-verify receipt of this brief. Any other shape on that
   * list is a mismatch. The scan, the subject match and the selection live in
   * helpers so this method stays within the complexity limit. Never throws.
   */
  private async findLatestBriefReceiptOfKind(
    request: FindLatestReceiptOfKindRequest,
    brief: BriefSubject,
  ): Promise<FindLatestReceiptOfKindResult> {
    if (ownValue(request, 'kind') !== 'brief-verify') {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    let read: AssessmentRead;
    try {
      read = await this.readAssessmentOf(attemptIdForBrief(brief.projectId, brief.briefPackageDigest));
    } catch {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (read.outcome !== 'assessment') {
      return read;
    }
    const list = readBoundedReceiptList(ownValue(read.assessment, 'reviewReceipts'));
    if (list === null) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const collected = collectBriefVerifyReceipts(list.list, list.length);
    if (collected.outcome === 'unreadable') {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    if (collected.receipts.length === 0) {
      return { outcome: 'not-found' };
    }
    return summarizeLatestBriefReceipts(collected.receipts, brief);
  }

  /**
   * Whether any receipt of the attempt's assessment at the head still fails it, judged as acceptance judges one: an
   * unresolved blocking finding, or a `fail` with no finding. A later passing receipt does not clear an earlier one.
   * An attempt with no assessment has no receipt; one that cannot be read or judged is `unreadable`.
   */
  async readReviewStandingAt(request: ReviewStandingRequest): Promise<ReviewStandingResult> {
    try {
      const read = await this.readAssessmentOf(request.attemptId);
      if (read.outcome !== 'assessment') {
        return { outcome: read.outcome === 'not-found' ? 'missing' : 'unreadable' };
      }
      const assessment = EvidenceAssessment.fromRecord(read.assessment);
      const unresolved = new Set(assessment.unresolvedFindingIds());
      const outOfScope = new Set(
        read.assessment.findingDispositions
          .filter((disposition) => disposition.state === 'out-of-scope')
          .map((disposition) => disposition.findingId),
      );
      const failed = effectiveReviewReceipts(read.assessment).some(
        (receipt) =>
          receipt.candidateHeadSha === request.candidateHeadSha &&
          ((receipt.result === 'fail' && receipt.findings.length === 0) ||
            decideReviewReceiptOutcome(receipt, outOfScope, unresolved).outcome === 'fail'),
      );
      return { outcome: failed ? 'failed' : 'clear' };
    } catch {
      return { outcome: 'unreadable' };
    }
  }

  async findLatestReceiptOfKind(
    request: FindLatestReceiptOfKindRequest,
  ): Promise<FindLatestReceiptOfKindResult> {
    const subject = readSubject(request);
    if (subject.kind === 'invalid') {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    if (subject.kind === 'brief') {
      return ownValue(request, 'kind') === 'brief-verify'
        ? this.findLatestBriefReceiptOfKind(request, subject.brief)
        : { outcome: 'unavailable', reason: 'invalid-request' };
    }
    if (ownValue(request, 'kind') === 'brief-verify') {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    if (subject.kind === 'chain') {
      return isReviewKind(request.kind)
        ? this.findLatestChainReceiptOfKind(request, subject.chain)
        : { outcome: 'unavailable', reason: 'invalid-request' };
    }
    if (!isValidFindLatestReceiptOfKindRequest(request)) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const read = await this.readAssessmentOf(request.attemptId);
    if (read.outcome !== 'assessment') {
      return read;
    }
    const candidates = read.assessment.reviewReceipts.filter(
      (receipt): receipt is ReviewReceiptRecord & { kind: ReviewReceiptSummary['kind'] } =>
        receipt.kind === request.kind &&
        receipt.attemptId === request.attemptId &&
        receipt.candidateHeadSha === request.candidateHeadSha,
    );
    if (candidates.length === 0) {
      return { outcome: 'not-found' };
    }
    // Latest is the last one recorded: the store appends, and a receipt's own
    // `completedAtIso` is never read to choose a verdict.
    const latest = candidates[candidates.length - 1];
    // A latest receipt about another subject is never this attempt's verdict
    // and never yields to an earlier one: the answer is unknown, not a pass.
    if (!isAttemptReceiptAbout(latest, read.assessment)) {
      return { outcome: 'unavailable', reason: 'receipt-mismatch' };
    }
    const finalSummary = receiptOfKindSummaryOf(latest, latest.kind, latest.requestId ?? null);
    return finalSummary === null
      ? { outcome: 'unavailable', reason: 'receipt-mismatch' }
      : {
      outcome: 'found',
      receipt: { ...finalSummary, ...storeMarksOf(latest, read.assessment) },
    };
  }

  /**
   * KF-33b2: delegate each id to the evidence context's disposition recorder
   * with state `out-of-scope`, the fixed reason and the `scope:<head12>`
   * evidence reference. Any rejection, throw or missing delegate refuses the
   * whole call: fail closed, so no finding is half-dispositioned silently.
   */
  async recordOutOfScope(request: RecordOutOfScopeRequest): Promise<RecordOutOfScopeResult> {
    const delegate = this.delegates.recordFindingDisposition;
    // Runtime input never throws: a null, a non-object, a wrong-typed field,
    // a sparse array or a throwing getter is a refusal, never a crash.
    let valid = false;
    try {
      valid =
        delegate !== undefined &&
        typeof request === 'object' &&
        request !== null &&
        !Array.isArray(request) &&
        typeof request.attemptId === 'string' &&
        isNonEmptyTrimmed(request.attemptId) &&
        typeof request.candidateHeadSha === 'string' &&
        HEAD_PATTERN.test(request.candidateHeadSha) &&
        isDenseNonEmptyStringArray(request.findingIds);
    } catch {
      valid = false;
    }
    if (!valid) {
      return { outcome: 'refused' };
    }
    const followUp = ownValue(request, 'basis') === 'follow-up';
    const evidenceRef = followUp ? followUpEvidenceRefOf(request.candidateHeadSha) : 'scope:' + request.candidateHeadSha.slice(0, 12);
    const recordedAtIso = request.nowIso ?? new Date().toISOString();
    for (const findingId of request.findingIds) {
      const disposition: FindingDispositionRecord = {
        id: 'disp-' + request.candidateHeadSha.slice(0, 12) + '-' + findingId,
        assessmentId: assessmentIdForAttempt(request.attemptId),
        findingId,
        candidateHeadSha: request.candidateHeadSha,
        state: 'out-of-scope',
        reason: followUp ? FOLLOW_UP_REASON : OUT_OF_SCOPE_REASON,
        evidenceRef,
        recordedBy: 'conductor',
        recordedAtIso,
      };
      try {
        const answered = await delegate!({ assessmentId: disposition.assessmentId, disposition });
        if (answered.outcome !== 'recorded') {
          return { outcome: 'refused' };
        }
      } catch {
        return { outcome: 'refused' };
      }
    }
    return { outcome: 'recorded' };
  }

  /**
   * CRI C7: records the supersession fact through the delegate. A missing delegate, a request that is not
   * the declared plain record or a domain rejection is `refused`; a delegate that could not answer (its
   * store unavailable, an unknown outcome or a throw) is `unavailable`.
   */
  async recordSupersession(request: RecordSupersessionRequest): Promise<RecordSupersessionResult> {
    const delegate = this.delegates.recordReviewSupersession;
    const checked = delegate === undefined ? null : supersessionRequestOf(request);
    if (checked === null) {
      return { outcome: 'refused' };
    }
    try {
      const answered = await delegate!({
        assessmentId: assessmentIdForAttempt(checked.attemptId),
        receiptId: checked.receiptId,
        candidateHeadSha: checked.candidateHeadSha,
        supersedingReviewKey: checked.supersedingReviewKey,
        ...(checked.nowIso === undefined ? {} : { nowIso: checked.nowIso }),
      });
      if (answered.outcome === 'recorded') {
        return { outcome: 'recorded' };
      }
      return { outcome: answered.outcome === 'rejected' ? 'refused' : 'unavailable' };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}

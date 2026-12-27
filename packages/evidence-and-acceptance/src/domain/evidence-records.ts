/**
 * Shared evidence records used by more than one contract. They are pure domain
 * facts, not outbound port behaviour, so they live here rather than in any
 * single port module.
 */

import { assessmentIdForAttempt } from './assessment-id.js';
import type { CheckCoverage } from './check-coverage.js';
import type { FindingCitationClass } from './finding-citations.js';
import { readPlainRecord, UNREADABLE_REVIEW_ANSWER_LABELS } from './review-answer-schema.js';
import type { EvidenceResultValue } from './value-objects/EvidenceResult.vo.js';
import type { FindingStateValue } from './value-objects/FindingState.vo.js';
import type { AssessmentStateValue } from './value-objects/AssessmentState.vo.js';

/** Serializable record of one completed verification-host check. */
export interface VerificationReceiptRecord {
  readonly id: string;
  readonly assessmentId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly hostId: string;
  readonly procedureName: string;
  readonly result: EvidenceResultValue;
  readonly exitCode: number | null;
  // Optional; records written before V1 have none.
  readonly coverage?: CheckCoverage;
  /**
   * PT1a: the repo-relative file a failing check names, screened (`screenFailingFile`); null when
   * the check failed and no file could be determined. Absent on passing checks and on records
   * written before PT1a.
   */
  readonly failingFile?: string | null;
  readonly evidenceRef: string;
  readonly policyRevision: string;
  readonly completedAtIso: string;
}

/**
 * The declared fields of one record type, as keys. The type ties the list to
 * the record: a field missing here, or one the record lacks, does not compile.
 */
type DeclaredFields<T> = Readonly<Record<keyof T, true>>;

/** A key a spread gives for one place of a string or an array. */
const INDEX_KEY = /^\d+$/;

/**
 * True for an object that holds at least one named field. `null`, a primitive,
 * an array and an object with index keys only (what a spread makes of a string
 * or an array) hold none.
 */
function holdsNamedFields(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value).some((key) => !INDEX_KEY.test(key));
}

/**
 * A copy of a list entry with the declared fields only, in the order the entry
 * holds them. An entry that holds no named fields is spread and not filtered:
 * `null` and a number give `{}`, a string or an array gives its indexes as
 * keys, and a later copy of that result is the same again.
 */
function declaredFieldsOf<T>(value: T, fields: DeclaredFields<T>): T {
  if (!holdsNamedFields(value)) {
    return { ...(value as object) } as T;
  }
  return Object.fromEntries(Object.entries(value as object).filter(([key]) => Object.hasOwn(fields, key))) as T;
}

const VERIFICATION_RECEIPT_FIELDS: DeclaredFields<VerificationReceiptRecord> = {
  id: true,
  assessmentId: true,
  projectId: true,
  attemptId: true,
  candidateHeadSha: true,
  hostId: true,
  procedureName: true,
  result: true,
  exitCode: true,
  coverage: true,
  failingFile: true,
  evidenceRef: true,
  policyRevision: true,
  completedAtIso: true,
};

/** A verification receipt with its declared fields only. */
export function declaredVerificationReceipt(receipt: VerificationReceiptRecord): VerificationReceiptRecord {
  return declaredFieldsOf(receipt, VERIFICATION_RECEIPT_FIELDS);
}

/** Severity of one reviewer finding. */
export type FindingSeverity = 'blocker' | 'major' | 'minor' | 'nit';

/** The review kinds of the conductor plan §3.3; a receipt without one reads as `code-review` (§3.4). */
export const REVIEW_KINDS = ['brief-check', 'brief-verify', 'code-review', 'pre-merge'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/**
 * The per-label cause codes of an unreadable review answer (CB7): one
 * `unparseable-verdict-<label>` token per `UNREADABLE_REVIEW_ANSWER_LABELS`
 * entry (dashes, not colons — the journal reason-code pattern refuses colons).
 */
const UNPARSEABLE_VERDICT_REASONS = UNREADABLE_REVIEW_ANSWER_LABELS.map(
  (label) => `unparseable-verdict-${label}` as `unparseable-verdict-${typeof label}`,
);

/**
 * The fixed cause codes of an `unknown` review answer (RV2): an empty reply, a
 * reply without a parseable verdict, and a FAIL / FIX FIRST verdict with zero
 * findings — plus, since CB7, one per-label `unparseable-verdict-<label>`
 * token naming exactly why the verdict was unreadable. The code is a fixed
 * token, never reviewer text. The three plain RV2 tokens stay for backwards
 * compatibility with receipts recorded before CB7.
 */
export const REVIEW_UNKNOWN_REASONS = [
  'empty',
  'unparseable-verdict',
  'no-findings-on-fail',
  ...UNPARSEABLE_VERDICT_REASONS,
] as const;
export type ReviewUnknownReason = (typeof REVIEW_UNKNOWN_REASONS)[number];

/** REVCAPTURE-1: the verdict token a review answer carried; never the answer text. */
export const REVIEW_VERDICT_TOKENS = ['PASS', 'FAIL', 'NONE', 'OTHER'] as const;
export type ReviewVerdictToken = (typeof REVIEW_VERDICT_TOKENS)[number];

/** REVCAPTURE-1: the provider finish reasons kept; any other value is stored as `other`. */
export const REVIEW_FINISH_REASONS = ['stop', 'length', 'content-filter', 'tool-calls', 'error', 'other'] as const;
export type ReviewFinishReason = (typeof REVIEW_FINISH_REASONS)[number];

/**
 * REVCAPTURE-1: why a review answer was unusable, as numbers, booleans and
 * allow-listed tokens only. It never holds response text, a prompt, a path, a
 * finding text or any model-produced string. The seat and the round are not
 * repeated: the receipt's `requestId` is the id of the journaled review
 * request, whose key carries the run, the round and the seat position.
 */
export interface ReviewDiagnostics {
  readonly responseChars: number;
  readonly jsonParsed: boolean;
  readonly verdictToken: ReviewVerdictToken;
  readonly findingsDeclared: number | null;
  readonly findingsParsed: number;
  readonly finishReason: ReviewFinishReason;
  readonly truncated: boolean;
  readonly inputChars: number;
}

const REVIEW_DIAGNOSTICS_KEYS: readonly string[] = [
  'responseChars', 'jsonParsed', 'verdictToken', 'findingsDeclared', 'findingsParsed',
  'finishReason', 'truncated', 'inputChars',
];

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isToken<T extends string>(set: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (set as readonly string[]).includes(value);
}

/**
 * The strict, typed read of a diagnostics object: exactly the declared keys,
 * each of the declared kind. Anything else (an extra key, a string where a
 * number belongs, a hostile object) reads as `null`; it never throws and
 * never copies a value it did not check.
 */
export function readReviewDiagnostics(raw: unknown): ReviewDiagnostics | null {
  const record = readPlainRecord(raw);
  if (record === null) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.length !== REVIEW_DIAGNOSTICS_KEYS.length || !keys.every((key) => REVIEW_DIAGNOSTICS_KEYS.includes(key))) {
    return null;
  }
  const declared = record.findingsDeclared;
  if (
    !isCount(record.responseChars) ||
    typeof record.jsonParsed !== 'boolean' ||
    !isToken(REVIEW_VERDICT_TOKENS, record.verdictToken) ||
    !(declared === null || isCount(declared)) ||
    !isCount(record.findingsParsed) ||
    !isToken(REVIEW_FINISH_REASONS, record.finishReason) ||
    typeof record.truncated !== 'boolean' ||
    !isCount(record.inputChars)
  ) {
    return null;
  }
  return Object.freeze({
    responseChars: record.responseChars,
    jsonParsed: record.jsonParsed,
    verdictToken: record.verdictToken,
    findingsDeclared: declared,
    findingsParsed: record.findingsParsed,
    finishReason: record.finishReason,
    truncated: record.truncated,
    inputChars: record.inputChars,
  });
}

/** The transport that produced a review; absent on receipts recorded before APIRV1a. */
export const REVIEW_TRANSPORTS = ['api', 'opencode'] as const;
export type ReviewTransport = (typeof REVIEW_TRANSPORTS)[number];

/** The transport a review fell back from; only `api` falls back, to `opencode`. */
export const REVIEW_FALLBACK_SOURCES = ['api'] as const;
export type ReviewFallbackSource = (typeof REVIEW_FALLBACK_SOURCES)[number];

/** The typed transport failures that justify one fallback from `api` to `opencode`. */
export const REVIEW_FALLBACK_CODES = ['timeout', 'seat-busy', 'transport-failed', 'transport'] as const;
export type ReviewFallbackCode = (typeof REVIEW_FALLBACK_CODES)[number];

/**
 * The accepted chain-name set of work-execution's base-branch.ts `CHAIN_PATTERN` (the chain name after `chain/`), mirrored
 * locally (contexts never import across): one or more lowercase alphanumeric
 * segments joined by single dashes, and `chain/` + the name stays within the
 * chain domain's 200-character base-branch cap (so the name caps at 194).
 */
const CHAIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CHAIN_NAME_MAX_LENGTH = 194;

export function isValidChainName(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= CHAIN_NAME_MAX_LENGTH &&
    CHAIN_NAME_PATTERN.test(value)
  );
}

/** What a receipt is about: an attempt at one head, a chain at its integration head, or a brief package at its base commit. */
export const RECEIPT_SUBJECT_KINDS = ['attempt', 'chain', 'brief'] as const;
export type ReceiptSubjectKindValue = (typeof RECEIPT_SUBJECT_KINDS)[number];

/** The versioned receipt subject; the fields of the other kinds are null. */
export interface ReceiptSubject {
  readonly kind: ReceiptSubjectKindValue;
  readonly projectId: string;
  readonly attemptId: string | null;
  readonly chainName: string | null;
  readonly integrationHeadSha: string | null;
  readonly briefPackageDigest: string | null;
  readonly baseCommit: string | null;
}

const RECEIPT_SUBJECT_FIELDS: DeclaredFields<ReceiptSubject> = {
  kind: true,
  projectId: true,
  attemptId: true,
  chainName: true,
  integrationHeadSha: true,
  briefPackageDigest: true,
  baseCommit: true,
};

/** A receipt subject with its declared fields only; one that holds no named fields stays as it is. */
export function declaredReceiptSubject(subject: ReceiptSubject): ReceiptSubject {
  return holdsNamedFields(subject) ? declaredFieldsOf(subject, RECEIPT_SUBJECT_FIELDS) : subject;
}

/** A request id the conductor mints and journals before the review runs (§3.2). */
export const REVIEW_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** How a finding's citation stood against the candidate diff; `unknown` when no diff was supplied. */
export type ReviewFindingCitation = FindingCitationClass | 'unknown';

/** Serializable record of one finding raised by an independent review. */
export interface ReviewFindingRecord {
  readonly findingId: string;
  readonly severity: FindingSeverity;
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly state: FindingStateValue;
  readonly dispositionReason: string | null;
  readonly dispositionEvidenceRef: string | null;
  readonly citationClass?: ReviewFindingCitation;
}

const REVIEW_FINDING_FIELDS: DeclaredFields<ReviewFindingRecord> = {
  findingId: true,
  severity: true,
  summary: true,
  filePath: true,
  line: true,
  state: true,
  dispositionReason: true,
  dispositionEvidenceRef: true,
  citationClass: true,
};

/** A review finding with its declared fields only. */
export function declaredReviewFinding(finding: ReviewFindingRecord): ReviewFindingRecord {
  return declaredFieldsOf(finding, REVIEW_FINDING_FIELDS);
}

/** Serializable record of one attributable independent review of an exact head. */
export interface ReviewReceiptRecord {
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
  /** What the receipt is about; absent on receipts recorded before subjects, read as the attempt (`receiptSubjectOf`). */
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

/** Serializable record of one fix or evidence-backed refutation of a finding. */
export interface FindingDispositionRecord {
  readonly id: string;
  readonly assessmentId: string;
  readonly findingId: string;
  readonly candidateHeadSha: string;
  readonly state: FindingStateValue;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly recordedBy: string;
  readonly recordedAtIso: string;
}

const FINDING_DISPOSITION_FIELDS: DeclaredFields<FindingDispositionRecord> = {
  id: true,
  assessmentId: true,
  findingId: true,
  candidateHeadSha: true,
  state: true,
  reason: true,
  evidenceRef: true,
  recordedBy: true,
  recordedAtIso: true,
};

/** A finding disposition with its declared fields only. */
export function declaredFindingDisposition(disposition: FindingDispositionRecord): FindingDispositionRecord {
  return declaredFieldsOf(disposition, FINDING_DISPOSITION_FIELDS);
}

/**
 * Serializable aggregate record of one acceptance assessment with its child
 * receipts, dispositions and derived blockers.
 */
/** One receipt superseded by a citation re-review (CRI C7); an audit fact, never a disposition. */
export interface SupersededReviewReceiptRecord {
  readonly receiptId: string;
  /** The run-journal key of the re-review expected to supersede the receipt. */
  readonly supersedingReviewKey: string;
  readonly recordedAtIso: string;
}

export interface EvidenceAssessmentRecord {
  readonly id: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly candidateHeadSha: string;
  readonly policyRevision: string;
  /**
   * The implementer seat the assessment's attempt was dispatched on, recorded
   * at assessment creation from the attempt itself. It is the independence
   * reference every review receipt is checked against.
   */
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
  /**
   * CRI C7: failed review receipts discarded for an unresolvable citation, each with the re-review expected
   * to replace it. Not a disposition: a superseded receipt keeps blocking until a later receipt for the
   * same head and kind has passed (`effectiveReviewReceipts`). Absent on records written before C7.
   */
  readonly supersededReviewReceipts?: readonly SupersededReviewReceiptRecord[];
  readonly acceptanceReceiptId: string | null;
  readonly blockers: readonly string[];
  readonly revision: number;
  readonly updatedAtIso: string;
}

/** The pseudo attempt id a chain's assessment is bound to; never a path. */
export function attemptIdForChain(projectId: string, chainName: string): string {
  return `chain:${projectId}:${chainName}`;
}

/** Deterministic id of the assessment one chain's combined review binds to: project id and chain name only. */
export function assessmentIdForChain(projectId: string, chainName: string): string {
  return assessmentIdForAttempt(attemptIdForChain(projectId, chainName));
}

/**
 * The package digest of a frozen brief: exactly 64 lowercase hex characters.
 * The end of the input is asserted with an explicit `(?![\s\S])` lookahead
 * rather than `$`: the lookahead means "no character follows" regardless of
 * flags or regex flavour, while `$` is flavour-dependent (with `m` it accepts
 * a final line terminator, and some engines define it to match before a
 * final CR, which would let a 64-hex digest followed by `\r` through).
 */
export const BRIEF_PACKAGE_DIGEST_PATTERN = /^[0-9a-f]{64}(?![\s\S])/;

/** A brief package digest is a string of exactly 64 lowercase hex characters. */
export function isValidBriefPackageDigest(value: unknown): value is string {
  return typeof value === 'string' && BRIEF_PACKAGE_DIGEST_PATTERN.test(value);
}

/**
 * A brief project id: a trimmed, non-empty string of at most 200 characters
 * with no `:`, no `/` and no control characters (checked per character so the
 * `no-control-regex` lint rule stays clean).
 */
export function isValidBriefProjectId(value: unknown): boolean {
  if (typeof value !== 'string' || value !== value.trim() || value.length < 1 || value.length > 200) {
    return false;
  }
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || ch === ':' || ch === '/') {
      return false;
    }
  }
  return true;
}

/** The pseudo attempt id a frozen brief's verification is bound to; never a path. */
export function attemptIdForBrief(projectId: string, digest: string): string {
  return `brief:${projectId}:${digest}`;
}

/** Deterministic id of the assessment one brief's verification binds to: project id and digest only. */
export function assessmentIdForBrief(projectId: string, digest: string): string {
  return assessmentIdForAttempt(attemptIdForBrief(projectId, digest));
}

function ownValue(source: unknown, key: string): unknown {
  try {
    if (typeof source !== 'object' || source === null) {
      return undefined;
    }
    return Object.getOwnPropertyDescriptor(source, key)?.value;
  } catch {
    return undefined;
  }
}

function nonEmptyOrNull(value: unknown): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * Exactly the fields of the subject's own kind are set: a field of another kind
 * is never tolerated. An unlisted kind reads as the third (brief) shape.
 */
function hasExactlyKindFields(
  kind: string,
  fields: {
    readonly attemptId: string | null;
    readonly chainName: string | null;
    readonly integrationHeadSha: string | null;
    readonly briefPackageDigest: string | null;
    readonly baseCommit: string | null;
  },
): boolean {
  const { attemptId, chainName, integrationHeadSha, briefPackageDigest, baseCommit } = fields;
  if (kind === 'attempt') {
    return attemptId !== null && chainName === null && integrationHeadSha === null && briefPackageDigest === null && baseCommit === null;
  }
  if (kind === 'chain') {
    return chainName !== null && integrationHeadSha !== null && attemptId === null && briefPackageDigest === null && baseCommit === null;
  }
  return briefPackageDigest !== null && baseCommit !== null && attemptId === null && chainName === null && integrationHeadSha === null;
}

/**
 * The subject of a stored receipt, read through own data properties only (no
 * getter runs). A receipt recorded without a subject reads as an attempt
 * subject. A stored subject of an unknown kind, or one missing the fields of its
 * kind, is `null`: an unknown subject is never a pass. Never throws.
 */
export function receiptSubjectOf(record: {
  readonly subject?: unknown;
  readonly projectId?: unknown;
  readonly attemptId?: unknown;
}): ReceiptSubject | null {
  try {
    const descriptor =
      typeof record === 'object' && record !== null ? Object.getOwnPropertyDescriptor(record, 'subject') : undefined;
    // A subject that is present but not a plain data value (an accessor) is unreadable, not absent.
    if (descriptor !== undefined && !('value' in descriptor)) {
      return null;
    }
    const stored = descriptor?.value;
    if (stored === undefined) {
      const projectId = ownValue(record, 'projectId');
      const attemptId = ownValue(record, 'attemptId');
      if (typeof projectId !== 'string' || typeof attemptId !== 'string') {
        return null;
      }
      return {
        kind: 'attempt', projectId, attemptId, chainName: null, integrationHeadSha: null,
        briefPackageDigest: null, baseCommit: null,
      };
    }
    const kind = ownValue(stored, 'kind');
    const projectId = ownValue(stored, 'projectId');
    if (
      typeof kind !== 'string' ||
      !(RECEIPT_SUBJECT_KINDS as readonly string[]).includes(kind) ||
      typeof projectId !== 'string' ||
      projectId.trim().length === 0
    ) {
      return null;
    }
    const attemptId = nonEmptyOrNull(ownValue(stored, 'attemptId'));
    const chainName = nonEmptyOrNull(ownValue(stored, 'chainName'));
    const integrationHeadSha = nonEmptyOrNull(ownValue(stored, 'integrationHeadSha'));
    const briefPackageDigest = nonEmptyOrNull(ownValue(stored, 'briefPackageDigest'));
    const baseCommit = nonEmptyOrNull(ownValue(stored, 'baseCommit'));
    if (
      attemptId === undefined || chainName === undefined || integrationHeadSha === undefined ||
      briefPackageDigest === undefined || baseCommit === undefined
    ) {
      return null;
    }
    // Exactly the fields of the subject's own kind are set: a field of another kind is never tolerated.
    const complete = hasExactlyKindFields(kind, {
      attemptId, chainName, integrationHeadSha, briefPackageDigest, baseCommit,
    });
    if (!complete) {
      return null;
    }
    return {
      kind: kind as ReceiptSubjectKindValue, projectId, attemptId, chainName, integrationHeadSha,
      briefPackageDigest, baseCommit,
    };
  } catch {
    return null;
  }
}

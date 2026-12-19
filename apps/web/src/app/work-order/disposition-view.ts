/**
 * Pure helpers for recording a finding disposition from the work-order
 * timeline (W8b): input validation, proxy request building, confirmation
 * copy, and typed response parsing.
 *
 * No React, no `fetch`, no server imports: every failure path returns a typed
 * refusal or error and never throws. The placeholder rules mirror
 * `packages/evidence-and-acceptance/src/domain/placeholder-evidence.ts` so a
 * refusal the client can predict is exactly the refusal the use case reports.
 */

import { isHeadSha } from "./evidence-view";
import type { AssessmentState } from "./map-evidence";

export type DispositionStateChoice = "fixed" | "refuted" | "out-of-scope";

export const DISPOSITION_STATES = [
  "fixed",
  "refuted",
  "out-of-scope",
] as const;

export const TERMINAL_ASSESSMENT_STATES = [
  "accepted",
  "rejected",
  "stale",
] as const;

const ASSESSMENT_STATES: readonly AssessmentState[] = [
  "pending",
  "blocked",
  "accepted",
  "rejected",
  "stale",
];

const REASON_MAX_LENGTH = 2000;
const EVIDENCE_REF_MAX_LENGTH = 512;
const DEFAULT_RECORDED_BY = "owner";

export interface DispositionFormInput {
  readonly assessmentId: string;
  readonly findingId: string;
  readonly candidateHeadSha: string;
  readonly state: string;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly recordedBy?: string;
  readonly recordedAtIso: string;
  /** Client-minted unique id, e.g. `crypto.randomUUID()`. */
  readonly id: string;
}

export interface DispositionRecordBody {
  readonly id: string;
  readonly assessmentId: string;
  readonly findingId: string;
  readonly candidateHeadSha: string;
  readonly state: DispositionStateChoice;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly recordedBy: string;
  readonly recordedAtIso: string;
}

export interface DispositionRequestBody {
  readonly assessmentId: string;
  readonly disposition: DispositionRecordBody;
}

export type DispositionRequest =
  | {
      readonly ok: true;
      readonly findingId: string;
      readonly body: DispositionRequestBody;
    }
  | { readonly ok: false; readonly reason: string };

/*
 * Placeholder-evidence rules, mirrored from the evidence-and-acceptance
 * domain: the reason keeps the full rule (a placeholder prefix as a whole
 * word carries no evidence), the evidenceRef keeps the whole-value rule (only
 * a value that is entirely placeholder text is refused, so `todo.ts:40` is
 * still evidence).
 */
const PLACEHOLDER_PREFIXES = [
  "tbd",
  "todo",
  "n/a",
  "na",
  "should work",
  "looks right",
  "looks good",
  "lgtm",
] as const;
const PLACEHOLDER_WHOLE_TEXTS = [
  "none",
  "seems",
  "probably",
  "i think",
] as const;

const WORD_CHAR = /^[\p{L}\p{N}_]$/u;
const PUNCT_OR_SPACE = /^[\p{P}\s]$/u;

function normalise(text: string): string {
  return text.trim().toLowerCase().split(/\s+/).join(" ");
}

function stripTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && PUNCT_OR_SPACE.test(text[end - 1] ?? "")) {
    end -= 1;
  }
  return text.slice(0, end);
}

function isWordChar(character: string): boolean {
  return WORD_CHAR.test(character);
}

function isPlaceholderReason(text: string): boolean {
  const normalised = normalise(text);
  if (normalised === "") {
    return true;
  }
  const hasPrefix = PLACEHOLDER_PREFIXES.some((prefix) => {
    if (!normalised.startsWith(prefix)) {
      return false;
    }
    return (
      normalised.length === prefix.length || !isWordChar(normalised[prefix.length] ?? "")
    );
  });
  if (hasPrefix) {
    return true;
  }
  return (PLACEHOLDER_WHOLE_TEXTS as readonly string[]).includes(
    stripTrailingPunctuation(normalised),
  );
}

function isWholeValuePlaceholder(text: string): boolean {
  if (text.trim() === "") {
    return true;
  }
  const stripped = stripTrailingPunctuation(normalise(text));
  return (
    (PLACEHOLDER_PREFIXES as readonly string[]).includes(stripped) ||
    (PLACEHOLDER_WHOLE_TEXTS as readonly string[]).includes(stripped)
  );
}

/**
 * A disposition may only be recorded while the assessment is still open:
 * `pending` or `blocked`. Terminal states refuse with the same fixed message
 * shape the `RecordFindingDispositionUseCase` reports server-side.
 */
export function canDisposeOnAssessment(
  state: AssessmentState,
): { allowed: true } | { allowed: false; reason: string } {
  if ((TERMINAL_ASSESSMENT_STATES as readonly string[]).includes(state)) {
    return {
      allowed: false,
      reason: `Assessment is in terminal state '${state}'; a disposition can no longer be recorded`,
    };
  }
  return { allowed: true };
}

function refuse(reason: string): DispositionRequest {
  return { ok: false, reason };
}

/**
 * Build one disposition write for the fixed `recordFindingDisposition`
 * operation. Never talks to the network: the caller sends `body` through
 * `postWriteOperation` with `params: { id: findingId }`, and the API route
 * merges the path's finding id into `body.disposition`.
 */
export function buildDispositionRequest(
  input: DispositionFormInput,
): DispositionRequest {
  const assessmentId = input.assessmentId.trim();
  const findingId = input.findingId.trim();
  const candidateHeadSha = input.candidateHeadSha.trim();
  const reason = input.reason.trim();
  const evidenceRef = input.evidenceRef.trim();
  const recordedAtIso = input.recordedAtIso.trim();
  const id = input.id.trim();
  const recordedBy =
    (input.recordedBy ?? "").trim() === ""
      ? DEFAULT_RECORDED_BY
      : (input.recordedBy ?? "").trim();

  if (assessmentId === "") {
    return refuse("assessmentId is required to record a disposition");
  }
  if (findingId === "") {
    return refuse("findingId is required to record a disposition");
  }
  if (candidateHeadSha === "") {
    return refuse("candidateHeadSha is required to record a disposition");
  }
  if (reason === "") {
    return refuse("reason is required to record a disposition");
  }
  if (evidenceRef === "") {
    return refuse("evidenceRef is required to record a disposition");
  }
  if (recordedAtIso === "") {
    return refuse("recordedAtIso is required to record a disposition");
  }
  if (id === "") {
    return refuse("id is required to record a disposition");
  }
  if (!isHeadSha(candidateHeadSha)) {
    return refuse(
      "candidateHeadSha must be 7 to 40 lowercase hex characters",
    );
  }
  if (input.state === "unresolved") {
    return refuse(
      "An unresolved finding has no disposition; choose fixed, refuted or out-of-scope",
    );
  }
  if (!(DISPOSITION_STATES as readonly string[]).includes(input.state)) {
    return refuse(
      `"${input.state}" is not a disposition state; choose fixed, refuted or out-of-scope`,
    );
  }
  if (reason.length > REASON_MAX_LENGTH) {
    return refuse(
      `reason must be at most ${REASON_MAX_LENGTH} characters`,
    );
  }
  if (evidenceRef.length > EVIDENCE_REF_MAX_LENGTH) {
    return refuse(
      `evidenceRef must be at most ${EVIDENCE_REF_MAX_LENGTH} characters`,
    );
  }
  if (isPlaceholderReason(reason)) {
    return refuse("Finding disposition reason is placeholder text, not evidence");
  }
  if (isWholeValuePlaceholder(evidenceRef)) {
    return refuse(
      "Finding disposition evidenceRef is placeholder text, not evidence",
    );
  }

  return {
    ok: true,
    findingId,
    body: {
      assessmentId,
      disposition: {
        id,
        assessmentId,
        findingId,
        candidateHeadSha,
        state: input.state as DispositionStateChoice,
        reason,
        evidenceRef,
        recordedBy,
        recordedAtIso,
      },
    },
  };
}

export interface ConfirmCopyInput {
  readonly findingId: string;
  readonly candidateHeadSha: string;
  readonly assessmentId: string;
  readonly state: DispositionStateChoice;
}

export interface ConfirmCopy {
  readonly title: string;
  readonly does: string;
  readonly doesNot: string;
  readonly routeNote: string;
}

/** The AlertBox copy: what the write does, what it does not, and the route. */
export function confirmCopy(input: ConfirmCopyInput): ConfirmCopy {
  return {
    title: "Record this disposition?",
    does: `Records a ${input.state} disposition for finding ${input.findingId} on head ${input.candidateHeadSha.slice(0, 12)} (assessment ${input.assessmentId}), and recomputes assessment blockers.`,
    doesNot:
      "Does not modify other findings, start a fix attempt, request acceptance, or merge anything.",
    routeNote: `Live route: POST /v1/findings/${input.findingId}/disposition (operate scope).`,
  };
}

/**
 * Mint the client-side disposition id. Prefers `crypto.randomUUID()`; a
 * caller may inject its own generator. Never throws: without a usable random
 * source a timestamp-and-random fallback is returned.
 */
export function mintDispositionId(random?: () => string): string {
  if (random !== undefined) {
    return random();
  }
  try {
    const source = globalThis.crypto;
    if (source !== undefined && typeof source.randomUUID === "function") {
      return source.randomUUID();
    }
  } catch {
    // Fall through to the non-crypto fallback.
  }
  return `disposition-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The persisted unknown-outcome lock (fix round 2): when a submission ends
 * with an ambiguous outcome, the lock and its attempt id must outlive the
 * component instance — a reload or a remount must not reset them and allow a
 * second submission with a freshly minted id. The record lives in
 * `sessionStorage` under a per-finding key and is scoped to the assessment it
 * was minted for, so a new assessment never inherits a stale lock.
 */
export interface DispositionLockRecord {
  readonly attemptId: string;
  readonly assessmentId: string;
}

/** The minimal storage surface the lock helpers need; `null` means "absent". */
export type DispositionLockStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
> | null;

export function dispositionLockKey(findingId: string): string {
  return `fleet:disposition-lock:${findingId}`;
}

function isLockRecord(value: unknown): value is DispositionLockRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const attemptId = (value as Record<string, unknown>).attemptId;
  const assessmentId = (value as Record<string, unknown>).assessmentId;
  return (
    typeof attemptId === "string" &&
    attemptId.length > 0 &&
    typeof assessmentId === "string" &&
    assessmentId.length > 0
  );
}

/**
 * Read the persisted lock for a finding. Never throws: a missing store, an
 * unreadable value, or a malformed record all read as "no lock".
 */
export function readDispositionLock(
  findingId: string,
  storage: DispositionLockStorage,
): DispositionLockRecord | null {
  if (storage === null) {
    return null;
  }
  try {
    const raw = storage.getItem(dispositionLockKey(findingId));
    if (raw === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isLockRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Persist the lock for a finding. Never throws; returns false when storage
 * refuses the write (a private tab, a quota error), so the caller can refuse
 * to send instead of relying on an in-memory lock.
 */
export function canPersistDispositionLock(
  storage: DispositionLockStorage,
): boolean {
  if (storage === null) {
    return false;
  }
  const key = "fleet:disposition-lock-probe";
  try {
    storage.setItem(key, "1");
    const readBack = storage.getItem(key);
    storage.removeItem(key);
    return readBack === "1";
  } catch {
    return false;
  }
}

export function writeDispositionLock(
  findingId: string,
  record: DispositionLockRecord,
  storage: DispositionLockStorage,
): boolean {
  if (storage === null) {
    return false;
  }
  try {
    storage.setItem(dispositionLockKey(findingId), JSON.stringify(record));
    return true;
  } catch {
    // The caller learns the lock was not persisted and must not send.
    return false;
  }
}

/** Remove the persisted lock once a definite outcome closes the attempt. */
export function clearDispositionLock(
  findingId: string,
  storage: DispositionLockStorage,
): void {
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(dispositionLockKey(findingId));
  } catch {
    // Nothing to clear is not a failure.
  }
}

export type DispositionResponseParse =
  | {
      readonly kind: "recorded";
      readonly assessmentId: string;
      readonly state: AssessmentState;
      readonly revision: number;
    }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string }
  /**
   * The transport failed after the request was sent (a timeout or a lost
   * response): the API may or may not have committed the write. This is
   * deliberately not an `error`: an `error` names an outcome the API
   * answered, and an ambiguous result is never rendered as "not recorded".
   */
  | { readonly kind: "unknown"; readonly reason: string };

interface PropRead {
  readonly present: boolean;
  readonly value: unknown;
}

/**
 * A plain record is a non-null object that is not an array: the shape the
 * envelope's `result` and `assessment` members must have.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read one property without ever throwing: a throwing getter, a null or a
 * primitive holder all read as absent.
 */
function readProp(holder: unknown, key: string): PropRead {
  try {
    if (!isPlainRecord(holder)) {
      return { present: false, value: undefined };
    }
    return { present: true, value: holder[key] };
  } catch {
    return { present: false, value: undefined };
  }
}

function readableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The envelope members the parser needs, read once and without throwing. */
interface DispositionEnvelope {
  readonly codeText: string | null;
  readonly result: PropRead;
  readonly detail: string | null;
}

function readEnvelope(payload: unknown): DispositionEnvelope {
  const code = readProp(payload, "code");
  const result = readProp(payload, "result");
  const codeText =
    code.present && typeof code.value === "string" && code.value.length > 0
      ? code.value
      : null;
  const detail =
    readableString(readProp(payload, "error").value) ??
    readableString(readProp(result.value, "reason").value);
  return { codeText, result, detail };
}

/**
 * Read a non-2xx answer. An answered refusal is an `error`; a 5xx answer is
 * an `unknown`, because a server-side failure can follow a committed write.
 */
function parseNonSuccessStatus(
  status: number,
  codeText: string | null,
  detail: string | null,
): DispositionResponseParse {
  const named = codeText === null ? "" : ` (${codeText})`;
  if (status === 401 || status === 403) {
    return {
      kind: "error",
      reason: `This write needs an authenticated web session with the operate scope; the API answered ${status}${named}.`,
    };
  }
  if (status === 501 || codeText === "NOT_IMPLEMENTED") {
    return {
      kind: "error",
      reason: `The disposition endpoint is not implemented on this station; the API answered ${status}${named}.`,
    };
  }
  const suffix = detail === null ? "" : `: ${detail}`;
  if (status >= 500) {
    // A server-side failure can follow a committed write, so the outcome is
    // unknown rather than "not recorded".
    return {
      kind: "unknown",
      reason: `The API answered ${status}${named}${suffix}.`,
    };
  }
  return {
    kind: "error",
    reason: `The disposition write failed: the API answered ${status}${named}${suffix}.`,
  };
}

/**
 * Read the recorded assessment of a 2xx answer. A malformed or incomplete
 * record is an unknown outcome, never a recorded disposition.
 */
function parseRecordedAssessment(
  resultValue: unknown,
): DispositionResponseParse {
  const assessment = readProp(resultValue, "assessment");
  const assessmentId = readProp(assessment.value, "id");
  const state = readProp(assessment.value, "state");
  const revision = readProp(assessment.value, "revision");
  if (
    !assessment.present ||
    !isPlainRecord(assessment.value) ||
    !assessmentId.present ||
    readableString(assessmentId.value) === null ||
    !state.present ||
    typeof state.value !== "string" ||
    !(ASSESSMENT_STATES as readonly string[]).includes(state.value) ||
    !revision.present ||
    typeof revision.value !== "number" ||
    !Number.isInteger(revision.value) ||
    revision.value < 0
  ) {
    return {
      kind: "unknown",
      reason:
        "The API answered but the disposition answer was unreadable: the assessment record is incomplete.",
    };
  }
  return {
    kind: "recorded",
    assessmentId: assessmentId.value as string,
    state: state.value as AssessmentState,
    revision: revision.value,
  };
}

/**
 * Read the proxy's answer into a typed outcome. Never throws: a missing,
 * malformed, or unexpected envelope is an `error` outcome, never a success.
 */
export function parseDispositionResponse(
  status: number | null,
  payload: unknown,
): DispositionResponseParse {
  if (status === null || !Number.isFinite(status)) {
    return {
      kind: "error",
      reason: "The disposition did not reach the API boundary.",
    };
  }

  const envelope = readEnvelope(payload);

  if (!(status >= 200 && status < 300)) {
    return parseNonSuccessStatus(status, envelope.codeText, envelope.detail);
  }

  // A 2xx answer means the request reached the API and may have committed, so
  // an answer that cannot be read is an unknown outcome, never "not recorded".
  if (envelope.codeText === null) {
    return {
      kind: "unknown",
      reason: "The API answered but the disposition answer was unreadable: no envelope code.",
    };
  }
  if (envelope.codeText !== "OK") {
    return {
      kind: "unknown",
      reason: `The API answered but the disposition answer was unexpected: envelope code ${envelope.codeText}.`,
    };
  }

  const result = envelope.result;
  if (!result.present || !isPlainRecord(result.value)) {
    return {
      kind: "unknown",
      reason: "The API answered but the disposition answer was unreadable: no result record.",
    };
  }

  const outcome = readProp(result.value, "outcome");
  if (!outcome.present || typeof outcome.value !== "string") {
    return {
      kind: "unknown",
      reason: "The API answered but the disposition answer was unreadable: no outcome.",
    };
  }

  if (outcome.value === "rejected") {
    const reason = readProp(result.value, "reason");
    return {
      kind: "rejected",
      reason:
        readableString(reason.value) ??
        "the API refused the disposition without a reason",
    };
  }

  if (outcome.value !== "recorded") {
    return {
      kind: "unknown",
      reason: `The API answered but the disposition answer was unexpected: outcome ${outcome.value}.`,
    };
  }

  return parseRecordedAssessment(result.value);
}

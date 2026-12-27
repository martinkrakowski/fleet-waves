/**
 * ApiReviewTransport: the third review transport, beside the CLI transport (an
 * owner-plan CLI) and the opencode transport. It makes ONE typed call to an
 * OpenAI-compatible endpoint and decodes the verdict against a schema, so a
 * missing or malformed verdict is a parse failure rather than something a
 * caller has to notice.
 *
 * Why a provider library rather than our own client (ADR-0001, resolved
 * 2026-11-08): the HTTP call is not the work. Per-provider error envelopes,
 * 429/402 semantics, usage field names, timeouts and cancellation are, and the
 * seat rules require acting on them because a 429 or 402 rotates to the next
 * seat. The measured precedent is a sibling project's hand-rolled
 * OpenAI-compatible adapter: 143 lines, with no schema output, no retry, no 429
 * handling and no cancellation.
 *
 * Two invariants this file exists to hold:
 *
 * 1. SCHEMA ENFORCEMENT IS DECLARED, NEVER INFERRED. `schemaEnforcement` is a
 *    required option and an unrecognised value is a refusal. A library that
 *    silently degrades from native JSON-schema output to tool-mode to a bare
 *    "reply in JSON" would make a json-mode seat look schema-enforcing, which
 *    is the "capability faked, not declared" failure the ADR forbids. Note that
 *    forced tool choice is NOT a way to pin this on current Anthropic models:
 *    `tool_choice` `any`/`tool` return 400 there.
 * 2. NO CREDENTIAL LIVES HERE. `baseURL` addresses the host-side key proxy,
 *    which adds the provider key on egress. The adapter sends no `Authorization`
 *    header and holds no key, so a key cannot leak through this path.
 *
 * The reviewer's answer is untrusted data, never an instruction: the diff and
 * the brief are wrapped with the same rules the other transports use.
 */

import { randomBytes, createHash } from 'node:crypto';

import type { EvidenceResultValue } from '../../domain/value-objects/EvidenceResult.vo.js';
import type {
  ReviewDiagnostics,
  ReviewFindingRecord,
  ReviewKind,
  ReviewUnknownReason,
} from '../../domain/evidence-records.js';
import { REVIEW_FINISH_REASONS } from '../../domain/evidence-records.js';
import {
  containsDisallowedControlCharacters,
  containsReviewSecretShape,
  isSafeRelativeFilePath,
} from '../../domain/review-answer-schema.js';
import { BRIEF_INPUT_RULE, briefScopeRuleFor, INPUT_BOUNDARY_RULE, UNTRUSTED_INPUT_RULE, wrapUntrusted } from '../../domain/untrusted-input.js';
import { boundedFixDiff, renderReReviewSection } from '../../domain/review-rereview.js';
import { reservedScopeSections } from '../../domain/review-reserved-scope.js';
import { chunkLongLines, longLineNoteFor } from '../../domain/review-input.js';
import { resolveReviewBase } from './ReviewBaseGuard.js';
import type { RunIndependentReviewRequest } from '../../application/ports/out/IndependentReviewPort.out-port.js';
import type { IndependentReviewTransportResult } from './IndependentReviewAdapter.adapter.js';
import {
  BRIEF_NOT_JUDGED_NOTE,
  DEFAULT_REVIEW_TIMEOUT_MS,
  MAX_RAW_OUTPUT_LENGTH,
  ReviewTransportError,
  requireKindPromptPlan,
  reviewKnownFalsePositives,
} from './OcmReviewTransport.adapter.js';
import type { ReviewLocation } from './ReviewTransportRouter.js';

/**
 * How the endpoint behind the proxy actually constrains the answer. The
 * operator declares this per seat; the adapter never guesses it.
 *
 * `native-json-schema` sends `response_format: {type: 'json_schema', ...}`;
 * `json-object` sends `{type: 'json_object'}`, where the endpoint promises
 * valid JSON and nothing about the shape, so the decoder below is the only
 * guarantee. It is allowed, and declared, never silently treated as equivalent.
 *
 * A `tool` level was offered until the pre-merge re-check established it was a
 * lie on the wire: this library has no tool mode for a typed object call, so a
 * seat declaring `tool` was sent `json_schema` anyway. An enforcement value the
 * library cannot deliver must not be declarable, so it was removed rather than
 * documented.
 */
export const API_SCHEMA_ENFORCEMENTS = ['native-json-schema', 'json-object'] as const;
export type ApiSchemaEnforcement = (typeof API_SCHEMA_ENFORCEMENTS)[number];

const API_SCHEMA_ENFORCEMENT_VALUES: readonly string[] = API_SCHEMA_ENFORCEMENTS;

/**
 * Bound on findings one answer may contribute. Enforced by the decoder, not by
 * the schema: `strict: true` plus validation keywords (`maxItems`, `minLength`,
 * `minimum`) is rejected by some endpoints' strict modes, and sending a schema
 * is new as of this change, so the keywords were dropped and the decoder keeps
 * the bound (pre-merge re-check, finding D).
 */
export const MAX_API_REVIEW_FINDINGS = 200;
/** Bound on one finding's summary; a longer summary is truncated, never dropped. */
export const MAX_API_FINDING_SUMMARY = 2000;
/** Bound on the diff sent for review. A larger diff is a refusal, never a silent truncation. */
export const MAX_API_REVIEW_DIFF_BYTES = 512 * 1024;
/** Bound on the brief forwarded with a brief-check, matching the review request cap. */
export const MAX_API_REVIEW_BRIEF_BYTES = 64 * 1024;

const SEVERITIES: readonly string[] = ['blocker', 'major', 'minor', 'nit'];
const RESULTS: readonly string[] = ['pass', 'fail', 'unknown'];

/**
 * The verdict the model must produce. Kept as an explicit JSON Schema rather
 * than built from a validation library's inference so that what is sent to the
 * provider is exactly what is reviewed here, and `additionalProperties: false`
 * is visible at the call site.
 */
export const API_REVIEW_VERDICT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['result', 'findings'],
  properties: {
    result: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'summary', 'filePath', 'line'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
          summary: { type: 'string' },
          filePath: { type: ['string', 'null'] },
          line: { type: ['integer', 'null'] },
        },
      },
    },
  },
};

/** What a decoded, schema-checked answer yields. Mirrors the text parsers' shape. */
export interface ApiParsedVerdict {
  readonly result: EvidenceResultValue;
  readonly findings: ReviewFindingRecord[];
  readonly unknownReason?: ReviewUnknownReason;
}

/**
 * The one call this transport makes, injectable so the decode path is tested
 * without a network and without a provider library in the test.
 */
export type ApiReviewGenerate = (input: {
  readonly system: string;
  readonly prompt: string;
  readonly abortSignal: AbortSignal;
}) => Promise<ApiReviewGenerateResult>;

export interface ApiReviewGenerateResult {
  /** The provider's answer, still unvalidated: this adapter checks it. */
  readonly object: unknown;
  /** Provider warnings, e.g. a dropped setting. Recorded, never acted on. */
  readonly warnings?: readonly string[];
  /** Token usage when the provider reported it. */
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  /**
   * The provider answered, but not with an object the library could parse at
   * all (a non-JSON reply). The provider module reports it here instead of
   * throwing, so it decodes as `unknown`/`unparseable-verdict` rather than
   * being misclassified as an unreachable endpoint (pre-merge finding 5).
   */
  readonly noObject?: boolean;
  /**
   * The provider's finish reason when it reported one. Read only as an
   * allow-listed token; any other value is recorded as `other`.
   */
  readonly finishReason?: unknown;
  /** The length of an answer that yielded no object (`noObject`); a number, never the text. */
  readonly noObjectChars?: number;
  /**
   * The call declared no tools and ran no process, so nothing could have
   * written. Only the caller that MADE the call can say this, which is why it
   * is reported here rather than assumed by the transport: `generate` is an
   * injected function and the transport cannot see what it does. Absent or
   * false means the transport reports `readOnlyVerified: false` (round 2,
   * finding 6).
   */
  readonly readOnly?: boolean;
}

/**
 * One api review call, as the run-telemetry path may see it. Only closed enums,
 * counts, the model id and the attempt id: never a prompt, diff, brief, finding
 * text, provider error text, header or URL.
 */
export interface ApiReviewTelemetryEvent {
  readonly model: string;
  readonly attemptId: string;
  readonly kind?: ReviewKind;
  readonly outcome: 'ok' | 'empty' | 'error' | 'timeout';
  readonly result?: EvidenceResultValue;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly wallSeconds: number;
  readonly nowIso: string;
}

const TELEMETRY_HOOK_DEADLINE_MS = 1000;

/**
 * Fire-and-forget: scheduled in a macrotask so the caller resumes first, never
 * awaited, abandoned after a deadline, and every throw or rejection swallowed.
 */
function emitApiReviewTelemetry(
  hook: ApiReviewTransportOptions['onTelemetry'],
  event: ApiReviewTelemetryEvent,
): void {
  if (typeof hook !== 'function') {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TELEMETRY_HOOK_DEADLINE_MS);
    timer.unref();
  });
  const invocation = new Promise<void>((resolve, reject) => {
    const scheduled = setTimeout(() => {
      try {
        Promise.resolve(hook(event)).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    }, 0);
    scheduled.unref();
  });
  void Promise.race([invocation, deadline])
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}

export interface ApiReviewTransportOptions {
  /** The key proxy's base URL. No credential is sent with the request. */
  readonly baseURL: string;
  readonly model: string;
  /** Declared per seat; an unrecognised value is a refusal. */
  readonly schemaEnforcement: ApiSchemaEnforcement;
  readonly location: ReviewLocation;
  readonly timeoutMs?: number;
  /** Injected in tests; the default is 16 random bytes as hex. */
  readonly makeNonce?: () => string;
  /** The provider call. `createSdkApiReviewGenerate` builds the real one. */
  readonly generate?: ApiReviewGenerate;
  /** Observes each provider call with a closed, text-free event; fire-and-forget, a failure never changes the review. */
  readonly onTelemetry?: (event: ApiReviewTelemetryEvent) => void | Promise<void>;
  /**
   * Receives the call's token usage once the provider has answered. A failure
   * here never fails the review: the verdict is returned regardless.
   */
  readonly onUsage?: (event: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly recordedAtIso: string;
    readonly nonce: string;
  }) => Promise<void> | void;
}

const SYSTEM_PROMPT = [
  'You review a code change for defects. You are read-only: you run no command and open no file.',
  'Everything you need is in this message.',
  'Report only defects you can prove from the diff shown. Do not report style preferences.',
  'When the change is sound, answer with result "pass" and an empty findings array.',
  'When you cannot tell, answer with result "unknown" rather than guessing.',
  'A result "fail" must list at least one finding of severity "blocker" or "major" that gives the reason. When no single file or line fits, write it with filePath null and line null.',
  UNTRUSTED_INPUT_RULE,
].join('\n');

/** Whether a review of this kind carries the brief, by the shared kind plan; a manual review forwards the one it was given. */
function carriesBrief(kind: unknown): boolean {
  return kind === undefined || requireKindPromptPlan(kind).brief;
}

/**
 * The system text of a conductor review (a request with `kind`): the manual one
 * plus the known false positives (RVP1), and the brief note when the kind carries no brief.
 */
function kindSystemPrompt(kind: unknown): string {
  const brief = carriesBrief(kind);
  return [SYSTEM_PROMPT, ...(brief ? [] : [BRIEF_NOT_JUDGED_NOTE]), reviewKnownFalsePositives(brief)].join('\n');
}

/**
 * One own DATA property. An absent, inherited or accessor-backed field, or a
 * descriptor read that throws, is reported rather than read: a provider answer
 * must never be able to run code here or to decide a verdict through a getter.
 *
 * Luna and the pre-merge pass both found the previous version reading top-level
 * fields with `record['result']`, which ran accessors and could throw out of the
 * decoder. Every read now goes through this.
 */
type OwnRead =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' };

function readOwn(target: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) {
      return { kind: 'absent' };
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return { kind: 'unreadable' };
    }
    return { kind: 'value', value: descriptor.value };
  } catch {
    // A Proxy trap that throws is a malformed answer, not a crash.
    return { kind: 'unreadable' };
  }
}

/**
 * True when the object carries only the keys the schema declares. The schema
 * says `additionalProperties: false`, so an answer with extra keys is not
 * conforming; the previous version declared that and did not check it, which
 * also let unreviewed provider text reach the stored raw copy.
 */
function hasOnlyKeys(target: object, allowed: readonly string[]): boolean {
  try {
    const names = Object.getOwnPropertyNames(target);
    for (const name of names) {
      if (!allowed.includes(name)) {
        return false;
      }
    }
    return Object.getOwnPropertySymbols(target).length === 0;
  } catch {
    return false;
  }
}

/**
 * A line number that can actually identify a source line: a safe integer of 1
 * or more. `Number.isInteger(1e100)` is true, so the safe-integer check is the
 * one that matters.
 */
function readLine(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return 'invalid';
  }
  return value;
}

/**
 * A non-blank string path, or null. A string that is not a safe repo-relative
 * path also reads as null, so the finding is kept without its location.
 */
function readPath(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return 'invalid';
  }
  const path = value.trim();
  return isSafeRelativeFilePath(path) ? path : null;
}

/** Stored in place of a summary whose text is not kept. */
const WITHHELD_FINDING_SUMMARY = 'finding text withheld';

/**
 * How much of a summary is read: the kept part and a margin, so a shape that
 * crosses the cut is seen whole.
 */
const SUMMARY_SCAN_LENGTH = MAX_API_FINDING_SUMMARY + 512;

/**
 * The `sk-` of a hyphenated word such as `disk-full` or `task-12`: letters
 * before it, then only segments that are all lower case, all capitals or all
 * digits. It is read as prose.
 */
const HYPHENATED_WORD_SK =
  /sk-(?<=(?<![A-Za-z0-9\\%])[A-Za-z]+sk-)(?=(?:[a-z]+|[A-Z]+|[0-9]+)(?:-(?:[a-z]+|[A-Z]+|[0-9]+))*(?![A-Za-z0-9_-]))/g;

/**
 * The stored form of a summary. Control characters become spaces before the
 * shape check and the cut, so both see the text as it would be stored.
 */
function storedSummary(summary: string): string {
  const head = summary.trimStart().slice(0, SUMMARY_SCAN_LENGTH);
  const spaced = Array.from(head, (char) => (containsDisallowedControlCharacters(char) ? ' ' : char))
    .join('')
    .trim();
  if (spaced === '' || containsReviewSecretShape(spaced.replace(HYPHENATED_WORD_SK, 'sk '))) {
    return WITHHELD_FINDING_SUMMARY;
  }
  return spaced.slice(0, MAX_API_FINDING_SUMMARY);
}

const FINDING_KEYS = ['severity', 'summary', 'filePath', 'line'] as const;
const VERDICT_KEYS = ['result', 'findings'] as const;

/** A plain object: an `Object.prototype` or null prototype, and not an array. */
function isPlainish(raw: unknown): raw is object {
  if (typeof raw !== 'object' || raw === null) {
    return false;
  }
  try {
    if (Array.isArray(raw)) {
      return false;
    }
    const prototype = Object.getPrototypeOf(raw);
    return prototype === Object.prototype || prototype === null;
  } catch {
    // A revoked Proxy throws here. Malformed, not a crash.
    return false;
  }
}

/**
 * Decode one finding. Returns `'invalid'` for anything the schema should have
 * excluded, because `json-object` enforcement cannot be trusted to have done so.
 */
function decodeFinding(raw: unknown, index: number): ReviewFindingRecord | 'invalid' {
  if (!isPlainish(raw)) {
    return 'invalid';
  }
  if (!hasOnlyKeys(raw, FINDING_KEYS)) {
    return 'invalid';
  }

  const severityRead = readOwn(raw, 'severity');
  const summaryRead = readOwn(raw, 'summary');
  const pathRead = readOwn(raw, 'filePath');
  const lineRead = readOwn(raw, 'line');
  if (severityRead.kind !== 'value' || summaryRead.kind !== 'value') {
    return 'invalid';
  }
  // The schema marks filePath and line REQUIRED (they may be null, but they may
  // not be absent). Round 2 found them defaulted to null when missing, which
  // accepted a finding the declared schema excludes.
  if (pathRead.kind !== 'value' || lineRead.kind !== 'value') {
    return 'invalid';
  }

  const severity = severityRead.value;
  const summary = summaryRead.value;
  if (typeof severity !== 'string' || !SEVERITIES.includes(severity)) {
    return 'invalid';
  }
  if (typeof summary !== 'string' || summary.trim() === '') {
    return 'invalid';
  }
  const decodedPath = readPath(pathRead.value);
  if (decodedPath === 'invalid') {
    return 'invalid';
  }
  const decodedLine = readLine(lineRead.value);
  if (decodedLine === 'invalid') {
    return 'invalid';
  }

  return {
    findingId: `review-${index + 1}`,
    severity: severity as ReviewFindingRecord['severity'],
    summary: storedSummary(summary),
    filePath: decodedPath,
    line: decodedLine,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
  };
}

/**
 * Check a provider answer against the verdict contract. Every rejection is a
 * typed `unknown` with a fixed reason, NEVER a thrown error and never a pass:
 * that is the whole point of this transport over a text parser.
 *
 * The outer try is deliberate belt and braces. Every read below is already
 * descriptor-based, but a hostile object can throw from places that are easy to
 * miss, and a decoder that throws would break the contract this function exists
 * to provide.
 */
export function decodeApiVerdict(object: unknown): ApiParsedVerdict {
  try {
    return decodeChecked(object);
  } catch {
    return { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict' };
  }
}

interface VerdictEnvelope {
  readonly result: string;
  readonly rawFindings: unknown;
}

/** Read the top-level verdict envelope without running any provider-controlled code. */
function readVerdictEnvelope(object: unknown): VerdictEnvelope | null {
  if (!isPlainish(object)) {
    return null;
  }
  if (!hasOnlyKeys(object, VERDICT_KEYS)) {
    return null;
  }

  const resultRead = readOwn(object, 'result');
  const findingsRead = readOwn(object, 'findings');
  if (resultRead.kind !== 'value' || findingsRead.kind !== 'value') {
    return null;
  }

  const result = resultRead.value;
  if (typeof result !== 'string' || !RESULTS.includes(result)) {
    return null;
  }
  return { result, rawFindings: findingsRead.value };
}

/** The bounded length of a real findings array, or null for a malformed one. */
function readFindingsLength(rawFindings: unknown): number | null {
  try {
    if (!Array.isArray(rawFindings)) {
      return null;
    }
    const length = rawFindings.length;
    if (!Number.isSafeInteger(length) || length > MAX_API_REVIEW_FINDINGS) {
      return null;
    }
    return length;
  } catch {
    return null;
  }
}

/** Decode every finding by own index, so a sparse or accessor-backed array is refused. */
function decodeFindingsList(rawFindings: unknown[], length: number): ReviewFindingRecord[] | null {
  const findings: ReviewFindingRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    // A hole in a sparse array is a malformed answer, checked by index because
    // `for...of` and `every` skip holes. The element itself is read as an own
    // data property so an index-level getter cannot run.
    const element = readOwn(rawFindings as unknown as object, String(index));
    if (element.kind !== 'value') {
      return null;
    }
    const decoded = decodeFinding(element.value, findings.length);
    if (decoded === 'invalid') {
      return null;
    }
    findings.push(decoded);
  }
  return findings;
}

function decodeChecked(object: unknown): ApiParsedVerdict {
  if (object === null || object === undefined) {
    return { result: 'unknown', findings: [], unknownReason: 'empty' };
  }

  const envelope = readVerdictEnvelope(object);
  if (envelope === null) {
    return { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict' };
  }

  const length = readFindingsLength(envelope.rawFindings);
  if (length === null) {
    return { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict' };
  }

  const findings = decodeFindingsList(envelope.rawFindings as unknown[], length);
  if (findings === null) {
    return { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict' };
  }

  if (envelope.result === 'unknown') {
    return { result: 'unknown', findings, unknownReason: 'unparseable-verdict' };
  }

  // A failure with nothing to fix is not actionable, and the existing taxonomy
  // already names it. It is never reported as a pass.
  if (envelope.result === 'fail' && findings.length === 0) {
    return { result: 'unknown', findings: [], unknownReason: 'no-findings-on-fail' };
  }

  return { result: envelope.result as EvidenceResultValue, findings };
}

/** The reason codes a provider failure maps onto; all are existing review codes. */

/**
 * Scan an error list for a status code, walking each element from last to first.
 * Module-private helper extracted to reduce the cognitive complexity of
 * {@link findStatusCode}.
 *
 * @param list - The value read from an `errors` property (may be anything).
 * @param depth - Current recursion depth; `depth > 4` stops the walk.
 * @returns The first status code found, or `undefined` if none is reachable.
 */
/**
 * Whether an `errors` value is an array longer than the scan bound. Only this
 * case stops the whole walk: before the scan was lifted into
 * {@link findStatusCodeInErrorList}, an oversized list returned from
 * {@link findStatusCode} itself and so skipped the `cause` branch. A non-array,
 * or a hostile `length` that throws, did NOT stop it and still does not.
 */
function errorListIsOversized(list: unknown): boolean {
  try {
    return Array.isArray(list) && !(Number.isSafeInteger(list.length) && list.length <= 16);
  } catch {
    return false;
  }
}

function findStatusCodeInErrorList(list: unknown, depth: number): number | undefined {
  let length = 0;
  try {
    length = Array.isArray(list) ? list.length : 0;
  } catch {
    length = 0;
  }
  if (!Number.isSafeInteger(length) || length > 16) {
    return undefined;
  }
  // Last first: the most recent attempt is the one that surfaced.
  for (let index = length - 1; index >= 0; index -= 1) {
    const element = readOwn(list as unknown as object, String(index));
    if (element.kind !== 'value') {
      continue;
    }
    const found = findStatusCode(element.value, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * The HTTP status behind a provider failure, following the library's retry
 * wrapper.
 *
 * The pre-merge re-check established that `seat-busy` was unreachable: a 429 is
 * retryable, so the library absorbs the first and, when the next exceeds the
 * retry budget, throws a wrapper whose OWN object has no `statusCode` — the 429
 * sits in its `errors` array and `lastError`. Reading only the top-level field
 * classified every surfaced 429 as "could not be reached", which defeated the
 * stated reason for using a library at all. This walks the chain, by descriptor
 * only, to a bounded depth.
 *
 * Exported so the end-to-end retry test can assert the same walk the transport
 * makes, ensuring a library upgrade that changes the wrapper shape is caught.
 */
export function findStatusCode(error: unknown, depth: number): number | undefined {
  if (depth > 4 || typeof error !== 'object' || error === null) {
    return undefined;
  }

  const direct = readOwn(error, 'statusCode');
  if (direct.kind === 'value' && typeof direct.value === 'number') {
    return direct.value;
  }

  const last = readOwn(error, 'lastError');
  if (last.kind === 'value') {
    const found = findStatusCode(last.value, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }

  const nested = readOwn(error, 'errors');
  if (nested.kind === 'value') {
    if (errorListIsOversized(nested.value)) {
      return undefined;
    }
    const found = findStatusCodeInErrorList(nested.value, depth);
    if (found !== undefined) {
      return found;
    }
  }

  const cause = readOwn(error, 'cause');
  if (cause.kind === 'value') {
    return findStatusCode(cause.value, depth + 1);
  }
  return undefined;
}

/**
 * The name of an error. A platform `DOMException` carries it on the prototype,
 * so it is read with the platform's own getter; any other object is read by own
 * descriptor only. A value that throws while being looked at has no name.
 */
function readErrorName(error: object): unknown {
  try {
    if (error instanceof DOMException) {
      return Reflect.get(DOMException.prototype, 'name', error);
    }
  } catch {
    return undefined;
  }
  const own = readOwn(error, 'name');
  return own.kind === 'value' ? own.value : undefined;
}

function isTimeLimit(error: object): boolean {
  const name = readErrorName(error);
  return name === 'AbortError' || name === 'TimeoutError';
}

/** True when an error further down the `cause` chain is a time limit. */
function hasTimeLimitCause(error: object): boolean {
  let current: object = error;
  for (let depth = 1; depth <= 4; depth += 1) {
    const cause = readOwn(current, 'cause');
    if (cause.kind !== 'value' || typeof cause.value !== 'object' || cause.value === null) {
      return false;
    }
    if (isTimeLimit(cause.value)) {
      return true;
    }
    current = cause.value;
  }
  return false;
}

function classifyProviderFailure(error: unknown): { readonly reason: string; readonly code: 'timeout' | 'seat-busy' | 'transport-failed' | 'transport' } {
  // Round 2: these fields were read directly, so a provider-controlled getter
  // could run and throw, escaping the catch with the original error and its
  // text. Foreign fields go through the descriptor helper, which cannot run a
  // getter, and an own `name`/`statusCode` that IS accessor-backed is simply
  // not classified rather than trusted.
  if (typeof error !== 'object' || error === null) {
    return { reason: 'the reviewer endpoint could not be reached', code: 'transport' };
  }

  const timeLimit = { reason: 'the review call exceeded its time limit', code: 'timeout' } as const;
  if (isTimeLimit(error)) {
    return timeLimit;
  }

  const status = findStatusCode(error, 0);
  if (status === 429) {
    return { reason: 'the reviewer seat is rate limited', code: 'seat-busy' };
  }
  if (status === 402 || status === 401 || status === 403) {
    // The class only: a provider message may carry a key prefix or an account id.
    return { reason: 'the reviewer endpoint refused the request', code: 'transport-failed' };
  }
  if (hasTimeLimitCause(error)) {
    return timeLimit;
  }
  return { reason: 'the reviewer endpoint could not be reached', code: 'transport' };
}

/** The fixed reason a kind with no plan is refused; it never carries the kind value. */
export const API_UNSUPPORTED_REVIEW_KIND_REASON = 'unsupported review kind';

/** The fixed reason this transport refuses a kind that needs the repository rather than a diff. */
export const API_NO_REPOSITORY_REASON =
  'this review kind needs a reviewer that can read the repository; a single-turn api reviewer cannot';

/** What one review kind needs from this transport: whether it reviews the base..head diff, and its fixed prompt line. */
export interface ApiKindPlan {
  readonly diff: boolean;
  readonly kindLine: string;
}

// `Record<ReviewKind, ...>`: adding a kind to REVIEW_KINDS fails the build here until it gets its own plan.
const API_KIND_PLANS: Readonly<Record<ReviewKind, ApiKindPlan>> = {
  'brief-check': { diff: true, kindLine: 'Review kind: brief-check' },
  'brief-verify': { diff: false, kindLine: 'Review kind: brief-verify' },
  'code-review': { diff: true, kindLine: 'Review kind: code-review' },
  'pre-merge': { diff: true, kindLine: 'Review kind: pre-merge' },
};

/** The plan of a kind, or `null` for anything that is not one of the four kinds (own keys only). */
export function apiKindPlanOf(kind: unknown): ApiKindPlan | null {
  if (typeof kind !== 'string' || !Object.hasOwn(API_KIND_PLANS, kind)) {
    return null;
  }
  return API_KIND_PLANS[kind as ReviewKind];
}

/**
 * The plan of a kind this transport serves, or the typed refusal. An unknown
 * kind never gets a prompt, and a kind without a diff (brief-verify) is
 * refused: this reviewer sees only an embedded diff, never the repository.
 */
export function requireApiKindPlan(kind: unknown): ApiKindPlan {
  const plan = apiKindPlanOf(kind);
  if (plan === null) {
    throw new ReviewTransportError(API_UNSUPPORTED_REVIEW_KIND_REASON, 'transport-failed');
  }
  if (!plan.diff) {
    throw new ReviewTransportError(API_NO_REPOSITORY_REASON, 'transport-failed');
  }
  return plan;
}

/**
 * Diff first, instructions last.
 *
 * Prompt caching covers a stable PREFIX. The diff is the one part two reviews
 * of the same head share, so it leads; the brief, the metadata and the
 * instruction text trail it (ADR-0002, action 1). Only the order changed: the
 * same sections are emitted, with the same `wrapUntrusted` calls and the same
 * caller-supplied nonce. The brief rule stays immediately above the brief block
 * because it says "below".
 */
function buildPrompt(
  request: RunIndependentReviewRequest,
  diff: string,
  nonce: string,
  kindPlan: ApiKindPlan | undefined,
  kind: unknown,
  fixDiff: string | null = null,
): string {
  const chunkedDiff = chunkLongLines(diff);
  const sections: string[] = [wrapUntrusted({ label: 'diff', text: chunkedDiff, nonce })];
  const lineNote = longLineNoteFor(diff, chunkedDiff);
  if (lineNote !== '') {
    sections.push(lineNote);
  }
  if (carriesBrief(kind) && request.briefText !== undefined && request.briefText.trim() !== '') {
    sections.push(BRIEF_INPUT_RULE, wrapUntrusted({ label: 'brief', text: request.briefText, nonce }));
  }
  sections.push(
    `Implementer model: ${request.implementerModel}`,
    `Head under review: ${request.candidateHeadSha}`,
  );
  if (kindPlan !== undefined) {
    sections.push(kindPlan.kindLine);
    if (kind === 'brief-check') {
      sections.push(INPUT_BOUNDARY_RULE);
    }
    const scopeRule = briefScopeRuleFor(kind, request.briefText);
    if (scopeRule !== null) {
      sections.push(scopeRule);
    }
  }
  if (request.diffSummary !== undefined && request.diffSummary.trim() !== '') {
    sections.push(`Scope:\n${wrapUntrusted({ label: 'diff summary', text: request.diffSummary.trim(), nonce })}`);
  }
  if (request.reReview !== undefined && kind === 'code-review') {
    sections.push(renderReReviewSection({ reReview: request.reReview, nonce, headSha: request.candidateHeadSha, fixDiff }));
  }
  sections.push(...reservedScopeSections(request, nonce));
  return sections.join('\n\n');
}

/** Validate the declared transport configuration in the order the contract requires. */
function assertTransportOptions(options: ApiReviewTransportOptions): ApiReviewGenerate {
  if (typeof options.baseURL !== 'string' || options.baseURL.trim() === '') {
    throw new ReviewTransportError('The api review transport has no base URL configured', 'transport-missing');
  }
  if (typeof options.model !== 'string' || options.model.trim() === '') {
    throw new ReviewTransportError('The api review transport has no model configured', 'transport-missing');
  }
  if (!API_SCHEMA_ENFORCEMENT_VALUES.includes(options.schemaEnforcement)) {
    // Declared, never inferred: without a declaration the adapter cannot say
    // whether a schema was enforced, so it refuses rather than assume one was.
    throw new ReviewTransportError(
      'The api review transport needs a declared schemaEnforcement; it does not infer one',
      'transport-missing',
    );
  }
  if (options.generate === undefined) {
    throw new ReviewTransportError('The api review transport has no provider call bound', 'transport-missing');
  }
  return options.generate;
}

/** Read and validate the exact diff that the provider is allowed to see. */
async function readValidatedDiff(options: ApiReviewTransportOptions, candidateHeadSha: string): Promise<string> {
  const head = await options.location.readHead();
  if (head === null) {
    throw new ReviewTransportError('The attempt head could not be read for review', 'transport-failed');
  }
  if (head !== candidateHeadSha) {
    throw new ReviewTransportError('The attempt head moved before the review call', 'transport-failed');
  }

  // CRI C6: the diff is computed against the run's recorded base; a stale workspace base is
  // refused after one re-prepare, so it never produces findings.
  const base = await resolveReviewBase(options.location, candidateHeadSha);
  if (base === null) {
    throw new ReviewTransportError('The workspace base is not the run\'s recorded base', 'review-base-mismatch');
  }
  const diff = await options.location.readDiff(base, candidateHeadSha);
  if (diff === null) {
    throw new ReviewTransportError('The diff under review could not be read', 'transport-failed');
  }
  if (diff.trim() === '') {
    // A blank diff is reachable in production: when the recorded base equals
    // the head under review, `git diff X X` prints nothing and exits 0, so the
    // locator returns '' rather than null. Sending it asks the model to judge
    // nothing, and the system prompt invites a "pass". The opencode transport
    // already refuses exactly this in `classifyDiffForEmbedding`; this follows it.
    throw new ReviewTransportError('The change under review could not be seen', 'transport-failed');
  }
  if (Buffer.byteLength(diff, 'utf8') > MAX_API_REVIEW_DIFF_BYTES) {
    // A truncated diff makes a verdict that reads as complete, so this refuses.
    throw new ReviewTransportError('The diff under review is larger than this transport forwards', 'transport-failed');
  }
  return diff;
}

/** Refuse a brief that this transport cannot forward without truncation. */
function assertBriefWithinLimit(briefText: string | undefined): void {
  if (briefText !== undefined && Buffer.byteLength(briefText, 'utf8') > MAX_API_REVIEW_BRIEF_BYTES) {
    throw new ReviewTransportError('The brief is larger than this transport forwards', 'transport-failed');
  }
}

/**
 * Default nonce is derived from the head under review so two reviews of the same
 * head produce byte-identical prompts up to the diff's closing marker. The
 * nonce's only job is that untrusted text cannot forge the fence; the untrusted
 * text here is content committed before its own sha existed, so writing the
 * fence into it needs a preimage of that sha; and `defangMarkerLikeTokens`
 * already rewrites `<<<` inside the text, making the nonce the second fence.
 */
function resolveNonce(options: ApiReviewTransportOptions, headSha: string): string {
  const makeNonce = options.makeNonce ?? ((sha: string): string => {
    if (sha === '') {
      return randomBytes(16).toString('hex');
    }
    return createHash('sha256').update('fleet-review-nonce:').update(sha).digest('hex').slice(0, 32);
  });
  return makeNonce(headSha);
}

/** Read the optional fix diff; an unreadable fix diff is simply absent. */
async function readFixDiff(
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
  kind: unknown,
): Promise<string | null> {
  if (request.reReview === undefined || kind !== 'code-review') {
    return null;
  }
  try {
    return boundedFixDiff(await location.readDiff(request.reReview.fixBaseSha, request.candidateHeadSha));
  } catch {
    return null;
  }
}

/** Build the prompt under the same provider-failure classification as the call itself. */
function buildProviderPrompt(
  request: RunIndependentReviewRequest,
  diff: string,
  nonce: string,
  kindPlan: ApiKindPlan | undefined,
  kind: unknown,
  fixDiff: string | null,
): string {
  try {
    return buildPrompt(request, diff, nonce, kindPlan, kind, fixDiff);
  } catch (error) {
    const classified = classifyProviderFailure(error);
    throw new ReviewTransportError(classified.reason, classified.code);
  }
}

/** Make the one provider call and map every provider failure onto the transport contract. */
async function callGenerate(
  generate: ApiReviewGenerate,
  system: string,
  prompt: string,
  timeoutMs: number,
): Promise<ApiReviewGenerateResult> {
  try {
    return await generate({
      system,
      prompt,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const classified = classifyProviderFailure(error);
    throw new ReviewTransportError(classified.reason, classified.code);
  }
}

/** Report usage without allowing a ledger failure to change the review. */
async function reportApiUsage(
  options: ApiReviewTransportOptions,
  answer: ApiReviewGenerateResult,
  completedAtIso: string,
  nonce: string,
): Promise<void> {
  if (typeof options.onUsage !== 'function') {
    return;
  }
  try {
    await options.onUsage({
      ...(typeof answer.usage?.inputTokens === 'number' ? { inputTokens: answer.usage.inputTokens } : {}),
      ...(typeof answer.usage?.outputTokens === 'number' ? { outputTokens: answer.usage.outputTokens } : {}),
      recordedAtIso: completedAtIso,
      nonce,
    });
  } catch {
    // A usage callback failure never fails the review.
  }
}

const API_SCHEMA_NOT_ENFORCED_REASON = 'The endpoint did not enforce the declared response schema';

/**
 * Check the provider's schema tripwire and decode its answer. The warning is
 * a refusal, never a decoder-only grade.
 */
function decodeProviderAnswer(answer: ApiReviewGenerateResult, schemaEnforcement: ApiSchemaEnforcement): ApiParsedVerdict {
  // A TRIPWIRE, not the guarantee. The declaration is true by construction:
  // the provider module sets the library's structured-output flag from this
  // same value, so `native-json-schema` sends a schema and `json-object` does
  // not, and the library does not emit this warning on the path that reaches
  // here. The pre-merge re-check was right that an earlier commit message
  // overstated this as the mechanism catching a false declaration. It is kept
  // because it costs nothing and would fire if a library change broke that
  // correspondence.
  const warnings = answer.warnings ?? [];
  if (schemaEnforcement !== 'json-object' && warnings.includes('unsupported:responseFormat')) {
    throw new ReviewTransportError(API_SCHEMA_NOT_ENFORCED_REASON, 'transport-failed');
  }

  if (answer.noObject === true) {
    return { result: 'unknown', findings: [], unknownReason: 'unparseable-verdict' };
  }
  return decodeApiVerdict(answer.object);
}

/** Upper bound on the characters measured from one answer; a longer one is recorded as this many. */
export const MAX_DIAGNOSTIC_CHARS = 1_000_000;

function boundedCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_DIAGNOSTIC_CHARS) : 0;
}

/** The serialised length of the answer. The walk stops at the bound, so a large answer is never copied whole. */
function measureResponseChars(object: unknown): number {
  let seen = 0;
  try {
    const text = JSON.stringify(object, (key: string, value: unknown): unknown => {
      seen += key.length + (typeof value === 'string' ? value.length : 1);
      if (seen > MAX_DIAGNOSTIC_CHARS) {
        throw new RangeError('answer over the measured bound');
      }
      return value;
    });
    return boundedCount(text?.length);
  } catch {
    return seen > MAX_DIAGNOSTIC_CHARS ? MAX_DIAGNOSTIC_CHARS : 0;
  }
}

function verdictTokenOf(object: unknown): ReviewDiagnostics['verdictToken'] {
  if (object === null || typeof object !== 'object') {
    return 'NONE';
  }
  const read = readOwn(object, 'result');
  if (read.kind === 'absent') {
    return 'NONE';
  }
  if (read.kind === 'value' && read.value === 'pass') {
    return 'PASS';
  }
  return read.kind === 'value' && read.value === 'fail' ? 'FAIL' : 'OTHER';
}

function declaredFindingsOf(object: unknown): number | null {
  try {
    if (object === null || typeof object !== 'object') {
      return null;
    }
    const read = readOwn(object, 'findings');
    if (read.kind !== 'value' || !Array.isArray(read.value)) {
      return null;
    }
    return boundedCount(read.value.length);
  } catch {
    return null;
  }
}

function finishReasonOf(value: unknown): ReviewDiagnostics['finishReason'] {
  return typeof value === 'string' && (REVIEW_FINISH_REASONS as readonly string[]).includes(value)
    ? (value as ReviewDiagnostics['finishReason'])
    : 'other';
}

/**
 * REVCAPTURE-1: the bounded facts of one answer that decoded as `unknown`:
 * numbers, booleans and allow-listed tokens only. No string of the answer, the
 * prompt or a finding is copied, and a hostile answer yields safe defaults.
 */
export function diagnoseApiAnswer(
  answer: ApiReviewGenerateResult,
  parsed: ApiParsedVerdict,
  inputChars: number,
): ReviewDiagnostics {
  const noObject = answer.noObject === true;
  const object: unknown = noObject ? undefined : answer.object;
  const finishReason = finishReasonOf(answer.finishReason);
  return {
    responseChars: noObject ? boundedCount(answer.noObjectChars) : measureResponseChars(object),
    jsonParsed: !noObject && object !== null && typeof object === 'object',
    verdictToken: verdictTokenOf(object),
    findingsDeclared: declaredFindingsOf(object),
    findingsParsed: parsed.findings.length,
    finishReason,
    truncated: finishReason === 'length',
    inputChars: Number.isSafeInteger(inputChars) && inputChars >= 0 ? inputChars : 0,
  };
}

/** Build the receipt copy from the decoded verdict, never from provider text. */
function serializeRawVerdict(parsed: ApiParsedVerdict): string {
  let rawOutput: string;
  try {
    rawOutput =
      JSON.stringify({
        result: parsed.result,
        ...(parsed.unknownReason !== undefined ? { unknownReason: parsed.unknownReason } : {}),
        findings: parsed.findings.map((finding) => ({
          severity: finding.severity,
          summary: finding.summary,
          filePath: finding.filePath,
          line: finding.line,
        })),
      }) ?? 'null';
  } catch {
    rawOutput = 'null';
  }
  return rawOutput.slice(0, MAX_RAW_OUTPUT_LENGTH);
}

/**
 * One single-turn, read-only, schema-checked review.
 *
 * `readOnlyVerified` is reported by the provider call, not assumed here. The
 * SDK binding declares no tools and runs no process, so it reports true; an
 * injected call that does not say so yields false. The transport cannot inspect
 * an arbitrary function, so it does not claim to (round 2, finding 6).
 */
export function createApiReviewTransport(
  options: ApiReviewTransportOptions,
): (request: RunIndependentReviewRequest) => Promise<IndependentReviewTransportResult> {
  return async (request: RunIndependentReviewRequest): Promise<IndependentReviewTransportResult> => {
    const generate = assertTransportOptions(options);

    // A kind with no plan, or one this transport cannot serve (brief-verify
    // needs the repository), is refused before the head, the diff or the
    // provider call. The kind is read ONCE here; a manual review (no kind) has no plan.
    const kind: unknown = request.kind;
    const kindPlan = kind === undefined ? undefined : requireApiKindPlan(kind);

    const candidateHeadSha = request.candidateHeadSha;
    const diff = await readValidatedDiff(options, candidateHeadSha);
    assertBriefWithinLimit(request.briefText);
    const nonce = resolveNonce(options, candidateHeadSha);
    const fixDiff = await readFixDiff(options.location, request, kind);
    const timeoutMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;

    let answer: ApiReviewGenerateResult;
    let inputChars = 0;
    const startedMs = Date.now();
    // Clamped: a clock step back must not make the span builder refuse the event.
    const wallSeconds = (): number => Math.max(0, (Date.now() - startedMs) / 1000);
    const telemetryBase = {
      // A credential-shaped model value never goes out, even as telemetry.
      model: containsReviewSecretShape(options.model) ? 'redacted' : options.model,
      attemptId: request.attemptId,
      ...(kindPlan !== undefined ? { kind: kind as ReviewKind } : {}),
    };

    try {
      const system = kindPlan === undefined ? SYSTEM_PROMPT : kindSystemPrompt(kind);
      const prompt = buildProviderPrompt(request, diff, nonce, kindPlan, kind, fixDiff);
      inputChars = system.length + prompt.length;
      answer = await callGenerate(generate, system, prompt, timeoutMs);
    } catch (error) {
      const outcome =
        error instanceof ReviewTransportError && error.code === 'timeout' ? 'timeout' : 'error';
      emitApiReviewTelemetry(options.onTelemetry, {
        ...telemetryBase,
        outcome,
        wallSeconds: wallSeconds(),
        nowIso: new Date().toISOString(),
      });
      throw error;
    }
    const callWallSeconds = wallSeconds();

    const completedAtIso = new Date().toISOString();
    await reportApiUsage(options, answer, completedAtIso, nonce);

    let parsed: ApiParsedVerdict;
    try {
      parsed = decodeProviderAnswer(answer, options.schemaEnforcement);
    } catch (error) {
      if (
        error instanceof ReviewTransportError &&
        error.message === API_SCHEMA_NOT_ENFORCED_REASON
      ) {
        emitApiReviewTelemetry(options.onTelemetry, {
          ...telemetryBase,
          outcome: 'error',
          wallSeconds: callWallSeconds,
          nowIso: completedAtIso,
        });
      }
      throw error;
    }

    emitApiReviewTelemetry(options.onTelemetry, {
      ...telemetryBase,
      outcome: answer.noObject === true ? 'empty' : 'ok',
      result: parsed.result,
      ...(typeof answer.usage?.inputTokens === 'number' ? { inputTokens: answer.usage.inputTokens } : {}),
      ...(typeof answer.usage?.outputTokens === 'number' ? { outputTokens: answer.usage.outputTokens } : {}),
      wallSeconds: callWallSeconds,
      nowIso: completedAtIso,
    });

    return {
      rawOutput: serializeRawVerdict(parsed),
      // Reported by the provider call, never assumed: see `readOnly` above.
      readOnlyVerified: answer.readOnly === true,
      result: parsed.result,
      findings: parsed.findings,
      completedAtIso,
      ...(parsed.unknownReason !== undefined ? { unknownReason: parsed.unknownReason } : {}),
      ...(parsed.result === 'unknown' ? { diagnostics: diagnoseApiAnswer(answer, parsed, inputChars) } : {}),
    };
  };
}

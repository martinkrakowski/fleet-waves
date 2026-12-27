/**
 * The id of one agy job and the two text codecs around it. A job id follows
 * from the attempt id and its dispatch revision alone, so the same start can
 * never make two jobs; the request and the result are plain serialised text,
 * decoded once at the boundary and never trusted before that. The domain
 * declares the plain shapes itself and never imports the runner port: nothing
 * calls this yet, by design. Pure, no I/O, never throws.
 */

import {
  createCodec,
  decodeJsonDocument,
  isValidHostName,
  type Codec,
  type CodecFields,
  type CodecSchema,
  type IsProxy,
  type ObjectSchema,
  type OptionalField,
  type RootCodecSchema,
} from '@fleet/shared';

import {
  AGY_GUARD_CALL_POINTS,
  AGY_GUARD_CHECKS_MAX,
  AGY_GUARD_CHECK_CODES,
  AGY_GUARD_OUTCOMES,
  readEveryAgyGuardCheck,
  type AgyGuardCheckRecord,
} from './agy-guard-check.js';
import { readStoredSeatOverride } from './execution-record-readers.js';
import { STOP_REASONS, type StopReasonValue } from './value-objects/StopReason.vo.js';
import { isCalendarDateTime } from './plain-record-reads.js';
import type { RunnerKind } from './execution-records.js';

/** The longest attempt id a job id may carry. */
const ATTEMPT_ID_MAX_LENGTH = 128;
/** Every job text is refused past this many UTF-8 bytes, before it is parsed. */
export const AGY_LANE_JOB_TEXT_MAX_BYTES = 65_536;
/** A reason is cut to this many characters when a result is written. */
export const AGY_LANE_JOB_REASON_MAX = 2000;
/**
 * The most characters one free text field may hold, the ceiling of a codec
 * string. The records set no maximum of their own; a longer text is refused
 * by the encoder, so it is never written and then found unreadable.
 */
const FIELD_MAX_LENGTH = 16_384;
/** Longest instant text either codec accepts. */
const ISO_TEXT_MAX_LENGTH = 40;
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A bounded, zoned ISO-8601 text that names a real calendar instant. */
function isIsoInstant(value: unknown): boolean {
  return (
    typeof value === 'string'
    && value.length <= ISO_TEXT_MAX_LENGTH
    && ISO_INSTANT_PATTERN.test(value)
    && isCalendarDateTime(value)
    && !Number.isNaN(Date.parse(value))
  );
}

const ID_PREFIX = 'agy-job-';
const REVISION_MARKER = '-r';

// ---------------------------------------------------------------------------
// The job id
// ---------------------------------------------------------------------------

/** An attempt id a job id may carry: 1 to 128 chars of `A-Za-z0-9._-`, first one a letter or digit. */
function isAttemptId(text: string): boolean {
  if (text.length < 1 || text.length > ATTEMPT_ID_MAX_LENGTH) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const letterOrDigit = (code >= 0x30 && code <= 0x39)
      || (code >= 0x41 && code <= 0x5a)
      || (code >= 0x61 && code <= 0x7a);
    const allowed = letterOrDigit || code === 0x2e || code === 0x5f || code === 0x2d;
    if (!allowed || (i === 0 && !letterOrDigit)) {
      return false;
    }
  }
  return true;
}

/**
 * The id of one agy job: `agy-job-<attemptId>-r<n>`, or null when the attempt
 * id is not 1 to 128 characters of `A-Za-z0-9._-` starting with a letter or
 * digit, or the number is absent or not a safe integer of 0 or more. Zero is
 * valid: it is the first dispatch.
 */
export function agyLaneJobId(attemptId: unknown, dispatchRevision: unknown): string | null {
  if (typeof attemptId !== 'string' || !isAttemptId(attemptId)) {
    return null;
  }
  if (
    typeof dispatchRevision !== 'number'
    || !Number.isSafeInteger(dispatchRevision)
    || dispatchRevision < 0
  ) {
    return null;
  }
  return `${ID_PREFIX}${attemptId}${REVISION_MARKER}${dispatchRevision}`;
}

export interface AgyLaneJobIdParts {
  readonly attemptId: string;
  readonly dispatchRevision: number;
}

/**
 * The exact inverse of `agyLaneJobId`: the attempt id and dispatch revision a
 * job id was built from, or null for any other text — a wrong prefix, a bad
 * attempt id, a number with a leading zero, or a number that is not a safe
 * integer.
 */
export function parseAgyLaneJobId(text: unknown): AgyLaneJobIdParts | null {
  if (typeof text !== 'string' || !text.startsWith(ID_PREFIX)) {
    return null;
  }
  const marker = text.lastIndexOf(REVISION_MARKER);
  if (marker <= ID_PREFIX.length) {
    return null;
  }
  const attemptId = text.slice(ID_PREFIX.length, marker);
  const digits = text.slice(marker + REVISION_MARKER.length);
  if (!isAttemptId(attemptId) || digits.length < 1) {
    return null;
  }
  for (let i = 0; i < digits.length; i += 1) {
    if (digits.charCodeAt(i) < 0x30 || digits.charCodeAt(i) > 0x39) {
      return null;
    }
  }
  if (digits.length > 1 && digits.charCodeAt(0) === 0x30) {
    return null;
  }
  const dispatchRevision = Number(digits);
  return Number.isSafeInteger(dispatchRevision) ? { attemptId, dispatchRevision } : null;
}

// ---------------------------------------------------------------------------
// The plain shapes (declared here; the runner port is never imported)
// ---------------------------------------------------------------------------

export interface AgyLaneIsolationCapabilitiesPlain {
  readonly filesystemScope: 'scoped-worktree' | 'inherited-directory' | 'unknown';
  readonly networkEgressRestricted: boolean;
  readonly cpuAndMemoryLimited: boolean;
  readonly processTreeTermination: boolean;
  readonly authoritativeCompletion: boolean;
  readonly artifactPersistence: boolean;
  readonly source?: 'declared' | 'undeclared' | 'legacy-asserted';
}

export interface AgyLaneSeatOverridePlain {
  readonly model: string;
  readonly seatTool?: RunnerKind;
  readonly agent?: string;
  readonly variant?: string;
  readonly reason: string;
  readonly setBy: string;
  readonly expiresAtIso: string;
}

export interface AgyLaneModelAssignmentPlain {
  readonly model: string;
  readonly variant?: string;
  readonly fallbackModel?: string;
  readonly agent?: string;
}

/** The plain start request: what goes into a job. */
export interface AgyLaneStartRequestPlain {
  readonly attemptId: string;
  readonly runId?: string;
  readonly dispatchRevision?: number;
  readonly worktreePath: string;
  readonly briefPackagePath: string;
  readonly baseCommit: string;
  readonly stepLimit: number;
  readonly timeLimitSeconds: number;
  readonly requiredCapabilities: AgyLaneIsolationCapabilitiesPlain;
  readonly agent?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly seatOverride?: AgyLaneSeatOverridePlain;
  readonly modelAssignment?: AgyLaneModelAssignmentPlain;
}

export interface AgyLaneJobRequestInput {
  readonly hostName: string;
  readonly start: AgyLaneStartRequestPlain;
}

export interface AgyLaneJobRequest extends AgyLaneJobRequestInput {
  readonly version: 1;
}

export interface AgyLaneUsagePlain {
  readonly tokensTotal: number | null;
  readonly wallSeconds: number | null;
}

export interface AgyLaneRunnerPlain {
  readonly kind: RunnerKind;
  readonly remotePort: number | null;
  readonly host: string | null;
  readonly hostName?: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly variant: string | null;
  readonly useFreeSeats?: boolean;
}

/**
 * The plain start result. There is no result `unknown`: who writes a result
 * has to say `blocked`.
 */
export type AgyLaneStartResultPlain =
  | {
    readonly outcome: 'started';
    readonly sessionId: string;
    readonly usage?: AgyLaneUsagePlain;
    readonly runner?: AgyLaneRunnerPlain;
  }
  | {
    readonly outcome: 'refused';
    readonly reason: string;
    readonly reasonClass?: StopReasonValue;
  }
  | { readonly outcome: 'runner-unavailable'; readonly reason: string }
  | {
    readonly outcome: 'blocked';
    readonly reason: string;
    readonly runner?: AgyLaneRunnerPlain;
  };

export interface AgyLaneJobResultInput {
  readonly endedAtIso: string;
  readonly start: AgyLaneStartResultPlain;
  readonly guardChecks: readonly AgyGuardCheckRecord[];
}

/** What comes out of a job: the end time, the start result and the guard checks. */
export interface AgyLaneJobResult extends AgyLaneJobResultInput {
  readonly version: 1;
}

// ---------------------------------------------------------------------------
// The schemas
// ---------------------------------------------------------------------------

const str = (maxLength: number): CodecSchema => ({ kind: 'string', maxLength });
/** Free text without a maximum in the records. */
const TEXT = str(FIELD_MAX_LENGTH);
/** A whole number of 0 or more. */
const COUNT: CodecSchema = { kind: 'integer', min: 0 };
const nullable = (of: CodecSchema): CodecSchema => ({ kind: 'nullable', of });
const optional = (of: CodecSchema): OptionalField => ({ optional: of });
const exact = (fields: CodecFields): ObjectSchema => ({ kind: 'object', exact: true, fields });
const enumeration = (values: readonly string[]): CodecSchema => ({ kind: 'enum', values });

const RUNNER_TOOLS: readonly string[] = ['opencode', 'agy'];
const CAPABILITY_SCOPES: readonly string[] = ['scoped-worktree', 'inherited-directory', 'unknown'];
const CAPABILITY_SOURCES: readonly string[] = ['declared', 'undeclared', 'legacy-asserted'];
const START_OUTCOMES: readonly string[] = ['started', 'refused', 'runner-unavailable', 'blocked'];

const CAPABILITIES_SCHEMA = exact({
  filesystemScope: enumeration(CAPABILITY_SCOPES),
  networkEgressRestricted: { kind: 'boolean' },
  cpuAndMemoryLimited: { kind: 'boolean' },
  processTreeTermination: { kind: 'boolean' },
  authoritativeCompletion: { kind: 'boolean' },
  artifactPersistence: { kind: 'boolean' },
  source: optional(enumeration(CAPABILITY_SOURCES)),
});

const SEAT_OVERRIDE_SCHEMA = exact({
  model: TEXT,
  seatTool: optional(enumeration(RUNNER_TOOLS)),
  agent: optional(TEXT),
  variant: optional(TEXT),
  reason: TEXT,
  setBy: TEXT,
  expiresAtIso: str(ISO_TEXT_MAX_LENGTH),
});

const MODEL_ASSIGNMENT_SCHEMA = exact({
  model: TEXT,
  variant: optional(TEXT),
  fallbackModel: optional(TEXT),
  agent: optional(TEXT),
});

const START_REQUEST_SCHEMA = exact({
  attemptId: {
    kind: 'string',
    maxLength: ATTEMPT_ID_MAX_LENGTH,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
  },
  runId: optional(TEXT),
  dispatchRevision: optional(COUNT),
  worktreePath: TEXT,
  briefPackagePath: TEXT,
  baseCommit: TEXT,
  stepLimit: COUNT,
  timeLimitSeconds: COUNT,
  requiredCapabilities: CAPABILITIES_SCHEMA,
  agent: optional(TEXT),
  model: optional(TEXT),
  variant: optional(TEXT),
  seatOverride: optional(SEAT_OVERRIDE_SCHEMA),
  modelAssignment: optional(MODEL_ASSIGNMENT_SCHEMA),
});

const REQUEST_SCHEMA = exact({
  version: { kind: 'literal', value: 1 },
  hostName: TEXT,
  start: START_REQUEST_SCHEMA,
}) satisfies RootCodecSchema;

/** Finite numbers of 0 or more, as the attempt record keeps them: a wall time may be a fraction. */
const USAGE_SCHEMA = exact({
  tokensTotal: nullable({ kind: 'number', min: 0 }),
  wallSeconds: nullable({ kind: 'number', min: 0 }),
});

const RUNNER_SCHEMA = exact({
  kind: enumeration(RUNNER_TOOLS),
  remotePort: nullable({ kind: 'integer' }),
  host: nullable(TEXT),
  hostName: optional(nullable(TEXT)),
  agent: nullable(TEXT),
  model: nullable(TEXT),
  variant: nullable(TEXT),
  useFreeSeats: optional({ kind: 'boolean' }),
});

const START_RESULT_SCHEMA = exact({
  outcome: enumeration(START_OUTCOMES),
  sessionId: optional(TEXT),
  usage: optional(USAGE_SCHEMA),
  runner: optional(RUNNER_SCHEMA),
  reason: optional(str(AGY_LANE_JOB_REASON_MAX)),
  reasonClass: optional(enumeration(STOP_REASONS)),
});

/** Only the shape of a guard check: `readEveryAgyGuardCheck` holds the rules for its values. */
const GUARD_CHECK_SCHEMA = exact({
  checkedAtIso: str(ISO_TEXT_MAX_LENGTH),
  durationMs: COUNT,
  exitCode: nullable(COUNT),
  checks: { kind: 'array', items: enumeration(AGY_GUARD_CHECK_CODES), maxItems: AGY_GUARD_CHECK_CODES.length },
  callPoint: enumeration(AGY_GUARD_CALL_POINTS),
  outcome: enumeration(AGY_GUARD_OUTCOMES),
  hostName: nullable(str(128)),
});

const RESULT_SCHEMA = exact({
  version: { kind: 'literal', value: 1 },
  endedAtIso: str(ISO_TEXT_MAX_LENGTH),
  start: START_RESULT_SCHEMA,
  guardChecks: { kind: 'array', items: GUARD_CHECK_SCHEMA, maxItems: AGY_GUARD_CHECKS_MAX },
}) satisfies RootCodecSchema;

// ---------------------------------------------------------------------------
// Writing a text
// ---------------------------------------------------------------------------

/** Whether two plain data values are the same; a key with the value `undefined` counts as absent. */
function sameData(left: unknown, right: unknown): boolean {
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return left === right;
  }
  if (Array.isArray(left) !== Array.isArray(right)) {
    return false;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => sameData(a[key], b[key]));
}

/** `JSON.parse` never makes a Proxy, so the encoders need no detector to read their own text back. */
const parsedTextIsNoProxy: IsProxy = () => false;

/**
 * The text of a job value, or null unless its own decoder reads that text
 * back to the same value. So a text that was written can always be read, and
 * every bound of the decoder is a refusal of the encoder too.
 */
function writeJobText(value: unknown, decode: (text: string, isProxy: IsProxy) => unknown): string | null {
  try {
    const text = JSON.stringify(value);
    return sameData(value, decode(text, parsedTextIsNoProxy)) ? text : null;
  } catch {
    return null;
  }
}

/** Whether every given field that is present holds more than blanks. */
function noneBlank(fields: readonly (string | undefined)[]): boolean {
  return fields.every((field) => field === undefined || field.trim() !== '');
}

// ---------------------------------------------------------------------------
// The request codec
// ---------------------------------------------------------------------------

/**
 * The request codec. The schema is the authority; the cast only names the
 * declared interface it was written to match, and the round-trip tests pin
 * that a decoded value equals the plain value it was written from.
 */
function createAgyLaneJobRequestCodec(isProxy: IsProxy): Codec<AgyLaneJobRequest> {
  return createCodec('work-execution.agy-lane-job.request', REQUEST_SCHEMA, { isProxy }) as unknown as Codec<AgyLaneJobRequest>;
}

/**
 * The request of a job as text, or null when `decodeAgyLaneJobRequest` would
 * not read that text back to the same value. Version 1 is added by the writer.
 */
export function encodeAgyLaneJobRequest(value: AgyLaneJobRequestInput): string | null {
  return writeJobText({ version: 1, hostName: value.hostName, start: value.start }, decodeAgyLaneJobRequest);
}

/** The values the records behind a start request refuse, beyond the shape the schema checks. */
function startRequestWellFormed(start: AgyLaneStartRequestPlain): boolean {
  const { seatOverride, modelAssignment } = start;
  return noneBlank([start.runId, start.worktreePath, start.briefPackagePath, start.baseCommit, start.model])
    && noneBlank([modelAssignment?.model, modelAssignment?.variant, modelAssignment?.fallbackModel])
    && (seatOverride === undefined
      || (readStoredSeatOverride(seatOverride).ok && isIsoInstant(seatOverride.expiresAtIso)));
}

/**
 * The request of a job, decoded once through one schema by the bounded JSON
 * reader: null — a typed result, never a named error — for text that is not
 * text, is over 64 KiB before it is parsed, does not parse, does not match
 * the schema, or holds a value the records behind it refuse. `isProxy` is the trusted detector (in production
 * `types.isProxy`); there is no default.
 */
export function decodeAgyLaneJobRequest(text: unknown, isProxy: IsProxy): AgyLaneJobRequest | null {
  if (typeof text !== 'string') {
    return null;
  }
  const decoded = decodeJsonDocument(
    text,
    createAgyLaneJobRequestCodec(isProxy),
    { maxBytes: AGY_LANE_JOB_TEXT_MAX_BYTES },
  );
  if (!decoded.ok) {
    return null;
  }
  const request = decoded.value as unknown as AgyLaneJobRequest;
  return isValidHostName(request.hostName) && startRequestWellFormed(request.start) ? request : null;
}

// ---------------------------------------------------------------------------
// The result codec
// ---------------------------------------------------------------------------

/** The result codec; the cast names the interface the schema matches (see the request codec). */
function createAgyLaneJobResultCodec(isProxy: IsProxy): Codec<AgyLaneJobResult> {
  return createCodec('work-execution.agy-lane-job.result', RESULT_SCHEMA, { isProxy }) as unknown as Codec<AgyLaneJobResult>;
}

/** A start result with its reason cut to `AGY_LANE_JOB_REASON_MAX` characters, one less where a surrogate pair would be split. */
function cutStartReason(start: AgyLaneStartResultPlain): AgyLaneStartResultPlain {
  if (!('reason' in start) || typeof start.reason !== 'string' || start.reason.length <= AGY_LANE_JOB_REASON_MAX) {
    return start;
  }
  const cut = start.reason.slice(0, AGY_LANE_JOB_REASON_MAX).replace(/[\ud800-\udbff]$/, '');
  return { ...start, reason: cut } as AgyLaneStartResultPlain;
}

/**
 * The result of a job as text, or null when `decodeAgyLaneJobResult` would not
 * read that text back to the same value. Version 1 is added by the writer and
 * a reason is cut to 2000 characters first.
 */
export function encodeAgyLaneJobResult(value: AgyLaneJobResultInput): string | null {
  return writeJobText({
    version: 1,
    endedAtIso: value.endedAtIso,
    start: cutStartReason(value.start),
    guardChecks: value.guardChecks,
  }, decodeAgyLaneJobResult);
}

/**
 * Whether a decoded start result carries exactly the fields its outcome
 * declares: the schema checks the keys, this checks the shape of the union.
 * A blank session id names no session, so it never counts as a start.
 */
function startResultWellFormed(start: unknown): boolean {
  if (typeof start !== 'object' || start === null) {
    return false;
  }
  const has = (key: string): boolean => Object.hasOwn(start as Record<string, unknown>, key);
  const { outcome, sessionId } = start as Record<string, unknown>;
  if (outcome === 'started') {
    return typeof sessionId === 'string' && noneBlank([sessionId]) && !has('reason') && !has('reasonClass');
  }
  if (outcome === 'refused') {
    return has('reason') && !has('sessionId') && !has('usage') && !has('runner');
  }
  if (outcome === 'runner-unavailable') {
    return has('reason') && !has('sessionId') && !has('usage') && !has('runner') && !has('reasonClass');
  }
  if (outcome === 'blocked') {
    return has('reason') && !has('sessionId') && !has('usage') && !has('reasonClass');
  }
  return false;
}

/**
 * The result of a job, decoded once through one schema by the bounded JSON
 * reader: null — a typed result, never a named error — for text that is not
 * text, is over 64 KiB before it is parsed, does not parse, does not match
 * the schema, whose start result carries fields its outcome does not
 * declare, or that holds a guard check the guard record's own reader does
 * not accept. `isProxy` is the trusted detector (in production `types.isProxy`);
 * there is no default.
 */
export function decodeAgyLaneJobResult(text: unknown, isProxy: IsProxy): AgyLaneJobResult | null {
  if (typeof text !== 'string') {
    return null;
  }
  const decoded = decodeJsonDocument(
    text,
    createAgyLaneJobResultCodec(isProxy),
    { maxBytes: AGY_LANE_JOB_TEXT_MAX_BYTES },
  );
  if (!decoded.ok) {
    return null;
  }
  const result = decoded.value as unknown as AgyLaneJobResult;
  const guardChecks = readEveryAgyGuardCheck(result.guardChecks);
  if (guardChecks === null || !startResultWellFormed(result.start) || !isIsoInstant(result.endedAtIso)) {
    return null;
  }
  return { ...result, guardChecks };
}

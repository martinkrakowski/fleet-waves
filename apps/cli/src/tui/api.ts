/**
 * The TUI's HTTP client for the owner-question and tool-permission screens.
 * It talks to the `/v1` boundary with an in-memory bearer token only: a token
 * is never read from disk, never taken from argv and never put in a URL. Every
 * function answers `{ ok: false, reason }` on any failure and never throws;
 * every wire value is read through own-property descriptors, so a getter is
 * refused without running.
 */
import { types } from 'node:util';

import { createCodec } from '@fleet/shared';
import { LANE_RUN_ID_PATTERN, WATCH_BUFFER_LIMITS } from '@fleet/work-execution';

export const MAX_QUESTIONS = 128;
export const MAX_PERMISSIONS = 128;
export const MAX_INPUT_TEXT_CHARS = 1024;
export const MAX_RESPONSE_BYTES = 262_144;
/**
 * The byte cap of one watch answer: the watch buffer holds 524288 bytes of
 * lines, and JSON can expand each one-byte C0 control into the six bytes of
 * a `\u0000` escape. The cap therefore allows that worst-case expansion plus
 * room for the envelope, quotes and separators. Every other call keeps
 * `MAX_RESPONSE_BYTES`.
 */
export const MAX_WATCH_RESPONSE_BYTES = 6 * WATCH_BUFFER_LIMITS.maxBytes + 65_536;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_FIELD_CHARS = 4096;
const MAX_OPTIONS = 32;
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export interface TuiApiClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export type TuiApiFailure = {
  readonly ok: false;
  readonly reason: string;
  /** Set only for a write that was started and got no usable answer: the server may have stored it. */
  readonly outcomeUnknown?: true;
};

export interface TuiQuestionOption {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
}

export interface TuiQuestion {
  readonly questionId: string;
  readonly revision: number;
  readonly title: string;
  readonly body: string;
  readonly options: readonly TuiQuestionOption[];
  readonly recommendationOptionId: string;
  readonly recommendationBecause: string;
  readonly doorKind: 'one-way' | 'two-way';
}

export interface TuiPermissionRequest {
  readonly requestId: string;
  readonly toolCode: string;
  readonly deadlineAt: string;
}

export interface TuiAnswerInput {
  readonly questionId: string;
  readonly questionRevision: number;
  readonly shape: 'accept' | 'reject' | 'answer';
  readonly optionId?: string;
  readonly text?: string;
  readonly reason?: string;
}

export type TuiVerdictDecision = 'allow' | 'deny';

export type ExchangeResult =
  | { readonly ok: true; readonly token: string; readonly scopes: readonly string[] }
  | TuiApiFailure;
export type ListQuestionsResult =
  | { readonly ok: true; readonly questions: readonly TuiQuestion[]; readonly truncated: boolean }
  | TuiApiFailure;
export type AnswerQuestionResult =
  | { readonly ok: true; readonly outcome: 'answered'; readonly replayed: boolean }
  | TuiApiFailure;
export type ListPermissionsResult =
  | { readonly ok: true; readonly requests: readonly TuiPermissionRequest[]; readonly truncated: boolean }
  | TuiApiFailure;
export type VerdictResult =
  | { readonly ok: true; readonly decision: TuiVerdictDecision; readonly conflict: boolean }
  | TuiApiFailure;

/** A refused watch read: the reason it failed, and the earliest usable cursor when the cursor expired. */
export interface TuiWatchFailure {
  readonly ok: false;
  readonly reason: string;
  /** Set for a cursor-expired refusal: the earliest cursor the server can still read. */
  readonly earliestCursor?: number;
}

/** One bounded read of a lane run's output: its lines and its place in the stream. */
export interface TuiWatchRead {
  readonly ok: true;
  readonly lines: readonly string[];
  readonly nextCursor: number;
  readonly eof: boolean;
  readonly redactedCount: number;
}

export type TuiWatchResult = TuiWatchRead | TuiWatchFailure;

export interface TuiApiClient {
  readonly listOpenQuestions: () => Promise<ListQuestionsResult>;
  readonly answerQuestion: (input: TuiAnswerInput) => Promise<AnswerQuestionResult>;
  readonly listPendingPermissions: (threadId: string) => Promise<ListPermissionsResult>;
  readonly givePermissionVerdict: (
    threadId: string,
    requestId: string,
    decision: TuiVerdictDecision,
  ) => Promise<VerdictResult>;
  /** A read-only read of a lane run's output: it never writes and never throws. */
  readonly watchRun: (runId: string, cursor?: number) => Promise<TuiWatchResult>;
}

const fail = (reason: string): TuiApiFailure => ({ ok: false, reason });

/** `encodeURIComponent` that never throws (an unpaired surrogate throws a URIError); `null` when unencodable. */
function encodeId(id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) {
    return null;
  }
  try {
    return encodeURIComponent(id);
  } catch {
    return null;
  }
}

/** Reads one own data property; a getter, a missing key or a non-record is `undefined`. */
function own(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || RESERVED_KEYS.includes(key)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
    return undefined;
  }
  return descriptor.value;
}

function isRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_FIELD_CHARS ? value : null;
}

interface RawResponse {
  readonly status: number;
  readonly json: unknown;
}

/** `status` is set when a response arrived but its body could not be read or used; `cutOff` when it could not be read. */
type RawResult =
  | { readonly ok: true; readonly response: RawResponse }
  | (TuiApiFailure & { readonly status?: number; readonly cutOff?: true });

type RawFailure = Extract<RawResult, { readonly ok: false }>;

/** The statuses with which the server says that it did not store a write. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 409, 415, 422, 501]);

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

interface BoundedText {
  readonly text: string;
  readonly tooLarge: boolean;
}

/** Reads the body at most `maxBytes` deep: a larger body is cancelled, never buffered whole. */
async function readBoundedText(response: Response, maxBytes: number): Promise<BoundedText> {
  const reader = response.body?.getReader?.();
  if (reader === undefined) {
    const text = await response.text();
    return typeof text === 'string' && new TextEncoder().encode(text).length <= maxBytes
      ? { text, tooLarge: false }
      : { text: '', tooLarge: typeof text === 'string' };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { text: '', tooLarge: true };
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(joined), tooLarge: false };
}

function baseOf(options: TuiApiClientOptions): string {
  return typeof options.baseUrl === 'string' ? options.baseUrl.trim().replace(/\/+$/, '') : '';
}

async function send(
  options: TuiApiClientOptions,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>,
  body: unknown,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<RawResult> {
  const base = baseOf(options);
  if (base.length === 0) {
    return fail('api-not-configured');
  }
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await doFetch(`${base}${path}`, {
      method,
      headers,
      signal: controller.signal,
      // The API sends no redirect, and the request may carry a token.
      redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    clearTimeout(timer);
    return fail(isAbort(error) || controller.signal.aborted ? 'request-timeout' : 'network-error');
  }
  let status: unknown;
  try {
    status = response.status;
  } catch {
    clearTimeout(timer);
    return fail('malformed-envelope');
  }
  let read: BoundedText;
  try {
    read = await readBoundedText(response, maxBytes);
  } catch (error) {
    const failure = fail(isAbort(error) || controller.signal.aborted ? 'request-timeout' : 'network-error');
    return typeof status === 'number' ? { ...failure, status, cutOff: true } : failure;
  } finally {
    clearTimeout(timer);
  }
  if (typeof status !== 'number') {
    return fail('invalid-response');
  }
  if (read.tooLarge) {
    return { ...fail('response-too-large'), status };
  }
  const text = read.text;
  if (text.trim().length === 0) {
    return { ...fail('invalid-response'), status };
  }
  try {
    return { ok: true, response: { status, json: JSON.parse(text) as unknown } };
  } catch {
    return { ...fail('invalid-response'), status };
  }
}

/** The refusal for a non-success status; `null` when the status is a success or a verdict conflict to read. */
function statusFailure(response: RawResponse, allowConflict: boolean): string | null {
  const { status, json } = response;
  if (status >= 200 && status < 300) {
    return null;
  }
  const code = own(json, 'code');
  const reasonValue = own(own(json, 'result'), 'reason');
  const reason = typeof reasonValue === 'string' && reasonValue.length > 0 && reasonValue.length <= 256 ? reasonValue : null;
  switch (status) {
    case 403:
      return 'forbidden';
    case 404:
      return 'not-found';
    case 409:
      if (code === 'EXPIRED') {
        return 'expired';
      }
      return allowConflict && code === 'OK' ? null : (reason ?? 'conflict');
    case 400:
    case 422:
      return reason ?? 'refused';
    case 500:
      return 'server-error';
    case 501:
      return 'not-implemented';
    case 503:
      return 'store-unavailable';
    default:
      return 'unexpected-status';
  }
}

const unknownOutcome = (reason: string): TuiApiFailure => ({ ok: false, reason, outcomeUnknown: true });

/** A started write without a readable body: a cut-off refusal is named by its status, the rest is not known. */
function unreadWrite(raw: RawFailure): TuiApiFailure {
  if (raw.cutOff === true && raw.status !== undefined && REFUSAL_STATUSES.has(raw.status)) {
    return fail(statusFailure({ status: raw.status, json: undefined }, false) ?? 'refused');
  }
  return unknownOutcome(raw.reason);
}

function okResult(json: unknown): object | null {
  if (!isRecord(json) || own(json, 'code') !== 'OK') {
    return null;
  }
  const result = own(json, 'result');
  return isRecord(result) ? result : null;
}

function parseQuestion(value: unknown): TuiQuestion | null {
  if (!isRecord(value)) {
    return null;
  }
  const questionId = boundedString(own(value, 'questionId'));
  const revision = own(value, 'revision');
  const title = boundedString(own(value, 'title'));
  const body = boundedString(own(value, 'body'));
  const doorKind = own(value, 'doorKind');
  const rawOptions = own(value, 'options');
  const recommendation = own(value, 'recommendation');
  if (
    questionId === null || questionId.length === 0 || title === null || body === null ||
    typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 ||
    (doorKind !== 'one-way' && doorKind !== 'two-way') ||
    !Array.isArray(rawOptions) || rawOptions.length > MAX_OPTIONS || !isRecord(recommendation)
  ) {
    return null;
  }
  const options: TuiQuestionOption[] = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const raw: unknown = Object.hasOwn(rawOptions, i) ? rawOptions[i] : undefined;
    const id = boundedString(own(raw, 'id'));
    const label = boundedString(own(raw, 'label'));
    const consequence = boundedString(own(raw, 'consequence'));
    if (id === null || id.length === 0 || label === null || consequence === null) {
      return null;
    }
    options.push({ id, label, consequence });
  }
  const optionId = boundedString(own(recommendation, 'optionId'));
  const because = boundedString(own(recommendation, 'because'));
  if (optionId === null || because === null) {
    return null;
  }
  return { questionId, revision, title, body, options, recommendationOptionId: optionId, recommendationBecause: because, doorKind };
}

function parsePermission(value: unknown): TuiPermissionRequest | null {
  const requestId = boundedString(own(value, 'requestId'));
  const toolCode = boundedString(own(value, 'toolCode'));
  const deadlineAt = boundedString(own(value, 'deadlineAt'));
  if (requestId === null || requestId.length === 0 || toolCode === null || deadlineAt === null) {
    return null;
  }
  return { requestId, toolCode, deadlineAt };
}

/** A non-negative safe integer that is not `-0`: a counter or a cursor. */
function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

const watchFail = (reason: string): TuiWatchFailure => ({ ok: false, reason });

/**
 * The schema of a watch answer, decoded once at the boundary through the
 * shared hostile-input codec: the standard `{ operationId, code, result }`
 * envelope with exact keys and types, and the exact key set of the result.
 * The codec bounds one array at 1024 items while the watch window holds 2000
 * lines, so the boundary hands the codec the lines in chunks of at most 1000
 * strings; the schema still validates every line and the total line count.
 */
const WATCH_LINES_PER_CHUNK = 1_000;
const WATCH_LINE_CHUNKS = Math.ceil(WATCH_BUFFER_LIMITS.maxLines / WATCH_LINES_PER_CHUNK);
const WATCH_COUNTER_SCHEMA = {
  kind: 'integer',
  min: 0,
  max: Number.MAX_SAFE_INTEGER,
} as const;
const WATCH_LINE_CHUNK_SCHEMA = {
  kind: 'array',
  items: { kind: 'string', maxLength: WATCH_BUFFER_LIMITS.maxLineChars },
  maxItems: WATCH_LINES_PER_CHUNK,
} as const;
const WATCH_ENVELOPE_CODEC = createCodec('cli.tui.watch', {
  kind: 'object',
  exact: true,
  fields: {
    operationId: { kind: 'string', maxLength: 256 },
    code: { kind: 'string', maxLength: 256 },
    result: {
      kind: 'object',
      exact: true,
      fields: {
        outcome: { kind: 'enum', values: ['ok', 'cursor-expired'] },
        exitCode: { kind: 'integer', min: 0, max: 1 },
        lines: {
          optional: {
            kind: 'array',
            items: WATCH_LINE_CHUNK_SCHEMA,
            maxItems: WATCH_LINE_CHUNKS,
          },
        },
        nextCursor: { optional: WATCH_COUNTER_SCHEMA },
        eof: { optional: { kind: 'boolean' } },
        redactedCount: { optional: WATCH_COUNTER_SCHEMA },
        earliestCursor: { optional: WATCH_COUNTER_SCHEMA },
      },
    },
  },
}, { isProxy: types.isProxy });

/**
 * The parsed JSON body with each `result.lines` array folded into chunks the
 * codec's 1024-item array cap can hold. A non-array `lines` is left untouched
 * so the codec refuses it as the wrong type.
 */
function withWatchLineChunks(json: unknown): unknown {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return json;
  }
  const result = Object.getOwnPropertyDescriptor(json, 'result')?.value;
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return json;
  }
  const lines = Object.getOwnPropertyDescriptor(result, 'lines')?.value;
  if (!Array.isArray(lines)) {
    return json;
  }
  const chunks: unknown[][] = [];
  for (let start = 0; start < lines.length; start += WATCH_LINES_PER_CHUNK) {
    chunks.push(lines.slice(start, start + WATCH_LINES_PER_CHUNK));
  }
  Object.defineProperty(result, 'lines', {
    value: chunks,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return json;
}

function decodeWatchEnvelope(json: unknown) {
  const decoded = WATCH_ENVELOPE_CODEC.decode(withWatchLineChunks(json));
  return decoded.ok ? decoded.value : null;
}

/** The `ok` payload of a decoded watch answer; anything else is `null`. */
function readWatchOkPayload(json: unknown): TuiWatchRead | null {
  const envelope = decodeWatchEnvelope(json);
  if (envelope === null || envelope.operationId.length === 0 || envelope.code !== 'OK') {
    return null;
  }
  const result = envelope.result;
  if (
    result.outcome !== 'ok' ||
    result.exitCode !== 0 ||
    result.lines === undefined ||
    result.nextCursor === undefined ||
    result.eof === undefined ||
    result.redactedCount === undefined ||
    result.earliestCursor !== undefined
  ) {
    return null;
  }
  const lines: string[] = [];
  for (const chunk of result.lines) {
    for (const line of chunk) {
      lines.push(line);
    }
  }
  if (lines.length > WATCH_BUFFER_LIMITS.maxLines) {
    return null;
  }
  return {
    ok: true,
    lines,
    nextCursor: result.nextCursor,
    eof: result.eof,
    redactedCount: result.redactedCount,
  };
}

/** The earliest cursor a decoded cursor-expired answer carries, when it carries a usable one. */
function readEarliestCursor(json: unknown): number | null {
  const envelope = decodeWatchEnvelope(json);
  if (
    envelope === null ||
    envelope.operationId.length === 0 ||
    envelope.code.length === 0 ||
    envelope.result.outcome !== 'cursor-expired' ||
    envelope.result.exitCode !== 1 ||
    envelope.result.lines !== undefined ||
    envelope.result.nextCursor !== undefined ||
    envelope.result.eof !== undefined ||
    envelope.result.redactedCount !== undefined
  ) {
    return null;
  }
  return envelope.result.earliestCursor ?? null;
}

/**
 * The refusal a watch status names. The status is the refusal: `503
 * UNAVAILABLE` is an unavailable stream, `429 RATE_LIMITED` is an exhausted
 * budget, and only a cursor-expired answer carries the earliest cursor.
 */
function watchStatusFailure(status: number, json: unknown): TuiWatchFailure {
  switch (status) {
    case 400:
      return watchFail('refused');
    case 401:
      return watchFail('unauthorized');
    case 403:
      return watchFail('forbidden');
    case 404:
      return watchFail('not-found');
    case 409:
      return watchFail('conflict');
    case 410: {
      const earliest = readEarliestCursor(json);
      return earliest === null
        ? watchFail('cursor-expired')
        : { ok: false, reason: 'cursor-expired', earliestCursor: earliest };
    }
    case 429:
      return watchFail('budget-exhausted');
    case 500:
      return watchFail('server-error');
    case 501:
      return watchFail('not-implemented');
    case 503:
      return watchFail('unavailable');
    default:
      return watchFail('unexpected-status');
  }
}

function readList<T>(
  result: object,
  key: string,
  max: number,
  parse: (value: unknown) => T | null,
): { readonly items: readonly T[]; readonly truncated: boolean } | null {
  const raw = own(result, key);
  if (!Array.isArray(raw)) {
    return null;
  }
  const items: T[] = [];
  for (let i = 0; i < Math.min(raw.length, max); i += 1) {
    const parsed = parse(Object.hasOwn(raw, i) ? raw[i] : undefined);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return { items, truncated: raw.length > max };
}

function authHeaders(token: string | undefined, json: boolean): Record<string, string> | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  return { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}) };
}

/** The exchange failures after which the same secret may be sent again. */
export const RETRYABLE_EXCHANGE_REASONS: readonly string[] = [
  'network-error',
  'request-timeout',
  'session-exchange-unavailable',
];

/** The refusal for an exchange that gave no usable response. */
function exchangeFailure(reason: string, status: number | undefined): TuiApiFailure {
  if (status !== undefined) {
    return fail(status >= 500 ? 'session-exchange-unavailable' : 'session-exchange-refused');
  }
  if (reason === 'api-not-configured' || RETRYABLE_EXCHANGE_REASONS.includes(reason)) {
    return fail(reason);
  }
  return fail('session-exchange-refused');
}

/** Exchanges the interactive session secret once for an in-memory scoped token. */
export async function exchangeSessionToken(
  baseUrl: string,
  sessionSecret: string,
  scopes: readonly string[],
  options?: { readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number },
): Promise<ExchangeResult> {
  if (typeof sessionSecret !== 'string' || sessionSecret.length === 0) {
    return fail('session-exchange-refused');
  }
  const raw = await send(
    { baseUrl, ...(options ?? {}) },
    'POST',
    '/sessions/exchange',
    { 'x-fleet-session-exchange': sessionSecret, 'content-type': 'application/json' },
    { scopes },
  );
  if (!raw.ok) {
    return exchangeFailure(raw.reason, raw.status);
  }
  if (raw.response.status >= 500) {
    return fail('session-exchange-unavailable');
  }
  try {
    const token = own(raw.response.json, 'token');
    const granted = own(raw.response.json, 'scopes');
    if (raw.response.status !== 200 || typeof token !== 'string' || token.length === 0 || !Array.isArray(granted)) {
      return fail('session-exchange-refused');
    }
    return { ok: true, token, scopes: granted.filter((s): s is string => typeof s === 'string') };
  } catch {
    return fail('session-exchange-refused');
  }
}

export function createTuiApiClient(options: TuiApiClientOptions): TuiApiClient {
  async function call(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    allowConflict: boolean,
  ): Promise<{ readonly ok: true; readonly status: number; readonly json: unknown } | TuiApiFailure> {
    // Checked here as well as in `send`: nothing is started for an empty base.
    if (baseOf(options).length === 0) {
      return fail('api-not-configured');
    }
    const headers = authHeaders(options.token, body !== undefined);
    if (headers === null) {
      return fail('missing-token');
    }
    const write = method === 'POST';
    const raw = await send(options, method, path, headers, body);
    if (!raw.ok) {
      return write ? unreadWrite(raw) : fail(raw.reason);
    }
    const lost = write ? unknownOutcome : fail;
    try {
      const failure = statusFailure(raw.response, allowConflict);
      if (failure !== null) {
        return REFUSAL_STATUSES.has(raw.response.status) ? fail(failure) : lost(failure);
      }
      return { ok: true, status: raw.response.status, json: raw.response.json };
    } catch {
      return lost('malformed-envelope');
    }
  }

  return {
    listOpenQuestions: async () => {
      const res = await call('GET', '/v1/questions?state=open', undefined, false);
      if (!res.ok) {
        return res;
      }
      try {
        const result = okResult(res.json);
        if (result === null) {
          return fail('malformed-envelope');
        }
        const list = readList(result, 'questions', MAX_QUESTIONS, parseQuestion);
        return list === null ? fail('malformed-list') : { ok: true, questions: list.items, truncated: list.truncated };
      } catch {
        return fail('malformed-envelope');
      }
    },
    answerQuestion: async (input) => {
      const body: Record<string, unknown> = { questionRevision: input.questionRevision, shape: input.shape };
      if (input.optionId !== undefined) {
        body.optionId = input.optionId;
      }
      if (input.text !== undefined) {
        body.text = input.text.slice(0, MAX_INPUT_TEXT_CHARS);
      }
      if (input.reason !== undefined) {
        body.reason = input.reason.slice(0, MAX_INPUT_TEXT_CHARS);
      }
      const id = encodeId(input.questionId);
      if (id === null) {
        return fail('invalid-id');
      }
      const res = await call('POST', `/v1/questions/${id}/answers`, body, false);
      if (!res.ok) {
        return res;
      }
      try {
        const result = okResult(res.json);
        const outcome = own(result, 'outcome');
        const replayed = own(result, 'replayed');
        if (result === null || outcome !== 'answered' || typeof replayed !== 'boolean') {
          return unknownOutcome('malformed-envelope');
        }
        return { ok: true, outcome: 'answered', replayed };
      } catch {
        return unknownOutcome('malformed-envelope');
      }
    },
    listPendingPermissions: async (threadId) => {
      const thread = encodeId(threadId);
      if (thread === null) {
        return fail('invalid-id');
      }
      const res = await call('GET', `/v1/threads/${thread}/permissions?state=pending`, undefined, false);
      if (!res.ok) {
        return res;
      }
      try {
        const result = okResult(res.json);
        if (result === null) {
          return fail('malformed-envelope');
        }
        const list = readList(result, 'requests', MAX_PERMISSIONS, parsePermission);
        return list === null ? fail('malformed-list') : { ok: true, requests: list.items, truncated: list.truncated };
      } catch {
        return fail('malformed-envelope');
      }
    },
    givePermissionVerdict: async (threadId, requestId, decision) => {
      const thread = encodeId(threadId);
      const request = encodeId(requestId);
      if (thread === null || request === null) {
        return fail('invalid-id');
      }
      const res = await call('POST', `/v1/threads/${thread}/permissions/${request}/verdict`, { decision }, true);
      if (!res.ok) {
        return res;
      }
      // A 409 says that another verdict is stored, so this one was not, readable or not.
      const unread = res.status === 409 ? fail('conflict') : unknownOutcome('malformed-envelope');
      try {
        const result = okResult(res.json);
        const first = own(result, 'decision');
        if (result === null || (first !== 'allow' && first !== 'deny')) {
          return unread;
        }
        return { ok: true, decision: first, conflict: res.status === 409 };
      } catch {
        return unread;
      }
    },
    watchRun: async (runId: string, cursor?: number): Promise<TuiWatchResult> => {
      // The request is checked before anything is sent: an id that names no
      // run and a cursor that is not a counter never reach the network.
      if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
        return watchFail('invalid-run-id');
      }
      if (cursor !== undefined && !isCounter(cursor)) {
        return watchFail('invalid-cursor');
      }
      if (baseOf(options).length === 0) {
        return watchFail('api-not-configured');
      }
      const headers = authHeaders(options.token, false);
      if (headers === null) {
        return watchFail('missing-token');
      }
      const path = `/v1/runs/${encodeURIComponent(runId)}/watch${cursor === undefined ? '' : `?cursor=${cursor}`}`;
      // One watch answer can hold the whole watch window, so it gets its own
      // byte cap; every other call keeps the smaller one.
      const raw = await send(options, 'GET', path, headers, undefined, MAX_WATCH_RESPONSE_BYTES);
      if (!raw.ok) {
        return watchFail(raw.reason);
      }
      if (raw.response.status !== 200) {
        return watchStatusFailure(raw.response.status, raw.response.json);
      }
      const payload = readWatchOkPayload(raw.response.json);
      return payload === null ? watchFail('malformed-envelope') : payload;
    },
  };
}

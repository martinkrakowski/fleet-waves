/**
 * One request to the API of a build under test and the bounded reader of its answer. Every refusal is a typed
 * result; nothing here throws a named error. A reason names a fixed code, never the token or the text of an answer.
 */

import { types } from 'node:util';

import { snapshotPlainData } from '@fleet/shared';

export const MAX_CANARY_ANSWER_BYTES = 1024 * 1024;
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
/**
 * The byte limit is the bound of an answer, so the copy of the parsed value must not refuse earlier: no answer of
 * that size holds more keys, items, nodes or characters than it holds bytes. The depth is limited on its own.
 */
const ANSWER_LIMITS = {
  maxDepth: 64,
  maxKeys: MAX_CANARY_ANSWER_BYTES,
  maxArrayLength: MAX_CANARY_ANSWER_BYTES,
  maxNodes: MAX_CANARY_ANSWER_BYTES,
  maxStringLength: MAX_CANARY_ANSWER_BYTES,
};

export interface CanaryResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}

export type CanaryFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: 'manual';
    readonly signal: AbortSignal;
  },
) => Promise<CanaryResponse>;

export type CanaryCallResult<T> =
  | { readonly ok: true; readonly value: T | null }
  | { readonly ok: false; readonly reason: 'refused' | 'error' | 'unreadable' | 'timeout' };

export type Rec = Readonly<Record<string, unknown>>;

export function asRec(value: unknown): Rec | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}

export function field(record: Rec, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function textField(record: Rec, key: string): string | null {
  const value = field(record, key);
  return typeof value === 'string' ? value : null;
}

export function hasReservedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasReservedKey);
  const record = asRec(value);
  if (record === null) return false;
  return Object.keys(record).some((key) => RESERVED_KEYS.includes(key) || hasReservedKey(record[key]));
}

interface Envelope {
  readonly code: string;
  readonly result: Rec | null;
}

function decodeText(text: string): Envelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const snapshot = snapshotPlainData(parsed, types.isProxy, ANSWER_LIMITS);
  if (!snapshot.ok || hasReservedKey(snapshot.value)) return null;
  const record = asRec(snapshot.value);
  if (record === null || textField(record, 'operationId') === null) return null;
  const code = textField(record, 'code');
  const rawResult = field(record, 'result');
  if (code === null || rawResult === undefined) return null;
  const result = rawResult === null ? null : asRec(rawResult);
  if (rawResult !== null && result === null) return null;
  return { code, result };
}

/** Gives up the rest of an answer, so that no connection is left open for it. */
export async function discard(response: CanaryResponse): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** Reads at most `limit` bytes; `null` when the answer is larger. Stops reading at the limit. */
async function readBounded(response: CanaryResponse, limit: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await discard(response);
    return null;
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(part.value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// One call

export interface CallContext {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch: CanaryFetch;
}

export interface CallSpec<T> {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly outcome: string;
  readonly allowNotFound: boolean;
  readonly pick: (result: Rec) => T | null;
}

type FailureReason = 'refused' | 'error' | 'unreadable' | 'timeout';
type Exchange = { readonly ok: true; readonly status: number; readonly envelope: Envelope } | { readonly ok: false; readonly reason: FailureReason };

function statusFailure(status: number): FailureReason {
  return status >= 500 ? 'error' : 'refused';
}

async function exchange(ctx: CallContext, spec: CallSpec<unknown>): Promise<Exchange> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs);
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${ctx.token}`, accept: 'application/json' };
    if (spec.body !== undefined) headers['content-type'] = 'application/json';
    const response = await ctx.fetch(`${ctx.baseUrl}${spec.path}`, {
      method: spec.method,
      headers,
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status !== 200 && response.status !== 404) {
      await discard(response);
      return { ok: false, reason: statusFailure(response.status) };
    }
    const text = await readBounded(response, MAX_CANARY_ANSWER_BYTES);
    const envelope = text === null ? null : decodeText(text);
    return envelope === null ? { ok: false, reason: 'unreadable' } : { ok: true, status: response.status, envelope };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

function interpret<T>(spec: CallSpec<T>, status: number, envelope: Envelope): CanaryCallResult<T> {
  if (status === 404) {
    return spec.allowNotFound && envelope.code === 'NOT_FOUND' ? { ok: true, value: null } : { ok: false, reason: 'refused' };
  }
  if (envelope.code !== 'OK') return { ok: false, reason: 'refused' };
  const result = envelope.result;
  const outcome = result === null ? null : textField(result, 'outcome');
  if (result === null || outcome === null) return { ok: false, reason: 'unreadable' };
  if (outcome === 'not-found' && spec.allowNotFound) return { ok: true, value: null };
  if (outcome !== spec.outcome) return { ok: false, reason: 'refused' };
  const value = spec.pick(result);
  return value === null ? { ok: false, reason: 'unreadable' } : { ok: true, value };
}

export async function call<T>(ctx: CallContext, spec: CallSpec<T>): Promise<CanaryCallResult<T>> {
  const answer = await exchange(ctx, spec);
  return answer.ok ? interpret(spec, answer.status, answer.envelope) : { ok: false, reason: answer.reason };
}

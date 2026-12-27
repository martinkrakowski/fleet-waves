/**
 * The one decoded JSON boundary read: a byte-size cap before anything else,
 * strict UTF-8, one `JSON.parse`, then validation and freezing by the supplied
 * trusted codec. It never throws; every failure is a typed refusal.
 *
 * Duplicate keys within a JSON object are resolved by `JSON.parse`: at any
 * depth the last occurrence wins and only that last value reaches the codec.
 * An earlier valid value never excuses a last value the codec refuses.
 */

import type { Codec, DecodeRefusalReason, Validated } from './codec.js';

/** The default size cap in UTF-8 bytes, and the ceiling of `maxBytes`. */
export const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;

export type DecodedJsonRefusalReason = DecodeRefusalReason | 'not-json' | 'too-large' | 'invalid-utf8';

/**
 * The answer of `decodeJsonDocument`. The codec is a trusted capability: any
 * string `reason` its `decode` returns on failure is forwarded as given, with
 * no runtime check that it belongs to `DecodedJsonRefusalReason`.
 */
export type DecodedJsonResult<T> =
  | { readonly ok: true; readonly value: Validated<T> }
  | { readonly ok: false; readonly reason: DecodedJsonRefusalReason; readonly path: string | null };

export interface DecodeJsonDocumentOptions {
  readonly maxBytes?: number;
}

// The intrinsic getter: an own `byteLength` property of the input is never read.
const UINT8_ARRAY_BYTE_LENGTH = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  'byteLength',
)?.get as () => number;

type Refusal = Extract<DecodedJsonResult<never>, { readonly ok: false }>;

function refuse(reason: DecodedJsonRefusalReason, path: string | null = null): Refusal {
  return { ok: false, reason, path };
}

/** The size cap the options ask for, or `null` when they are not valid. Never runs an accessor. */
function readMaxBytes(options: unknown): number | null {
  if (options === undefined) {
    return DEFAULT_MAX_JSON_BYTES;
  }
  try {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      return null;
    }
    const prototype: unknown = Object.getPrototypeOf(options);
    if (prototype !== Object.prototype && prototype !== null) {
      return null;
    }
    if (Reflect.ownKeys(options).some((key) => key !== 'maxBytes')) {
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(options, 'maxBytes');
    if (descriptor === undefined) {
      return DEFAULT_MAX_JSON_BYTES;
    }
    if (!('value' in descriptor)) {
      return null;
    }
    const value: unknown = descriptor.value;
    if (value === undefined) {
      return DEFAULT_MAX_JSON_BYTES;
    }
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= DEFAULT_MAX_JSON_BYTES ? value : null;
  } catch {
    return null;
  }
}

/** Encodes only when the string's length cannot decide: at most `3 * maxBytes` bytes. */
function exceedsMaxBytes(input: Uint8Array | string, maxBytes: number): boolean {
  if (typeof input !== 'string') {
    return (Reflect.apply(UINT8_ARRAY_BYTE_LENGTH, input, []) as number) > maxBytes;
  }
  if (input.length > maxBytes) {
    return true;
  }
  return input.length * 3 > maxBytes && new TextEncoder().encode(input).byteLength > maxBytes;
}

function hasLoneSurrogate(text: string): boolean {
  // Iteration by code point joins pairs, so a surrogate seen here is unpaired.
  for (const character of text) {
    const code = character.codePointAt(0) as number;
    if (code >= 0xd800 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** The input as well-formed text, or `null` when it is not valid UTF-8 / UTF-16. */
function readText(input: Uint8Array | string): string | null {
  if (typeof input === 'string') {
    return hasLoneSurrogate(input) ? null : input;
  }
  try {
    // `ignoreBOM` keeps a leading mark in the text, so it is refused below.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
  } catch {
    return null;
  }
}

/** The codec's answer, accepted only in one of its two result shapes. */
function readDecodeResult<T>(result: unknown): DecodedJsonResult<T> {
  if (typeof result !== 'object' || result === null) {
    return refuse('hostile');
  }
  const answer = result as { readonly ok?: unknown; readonly value?: unknown; readonly reason?: unknown; readonly path?: unknown };
  if (answer.ok === true && 'value' in answer) {
    return { ok: true, value: answer.value as Validated<T> };
  }
  if (answer.ok === false && typeof answer.reason === 'string' && (answer.path === null || typeof answer.path === 'string')) {
    return refuse(answer.reason as DecodedJsonRefusalReason, answer.path);
  }
  return refuse('hostile');
}

export function decodeJsonDocument<T>(
  bytes: Uint8Array | string,
  codec: Codec<T>,
  options?: DecodeJsonDocumentOptions,
): DecodedJsonResult<T> {
  try {
    if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array)) {
      return refuse('wrong-type');
    }
    const maxBytes = readMaxBytes(options);
    if (maxBytes === null) {
      return refuse('invalid-limits');
    }
    if (exceedsMaxBytes(bytes, maxBytes)) {
      return refuse('too-large');
    }
    const text = readText(bytes);
    if (text === null) {
      return refuse('invalid-utf8');
    }
    if (text.startsWith('\uFEFF') || text.trim().length === 0) {
      return refuse('not-json');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return refuse('not-json');
    }
    return readDecodeResult<T>(codec.decode(parsed));
  } catch {
    return refuse('hostile');
  }
}

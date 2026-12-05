/** The closed set of error codes a job protocol response may carry. */
export const HOSTD_ERROR_CODES = [
  'unknown-verb',
  'unsupported-version',
  'invalid-args',
  'path-refused',
  'not-registered',
  'stale-epoch',
  'busy',
  'internal',
] as const;

export type HostdErrorCode = (typeof HOSTD_ERROR_CODES)[number];

/** The closed set of reasons a decoder refuses its input as ordinary input validation. */
export const DECODE_ERROR_CODES = [
  'frame-too-long',
  'invalid-utf8',
  'invalid-json',
  'not-an-object',
  'unsupported-version',
  'unknown-key',
  'invalid-field',
  'unknown-error-code',
  'bytes-mismatch',
  'stream-failed',
] as const;

export type DecodeErrorCode = (typeof DECODE_ERROR_CODES)[number];

export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: DecodeErrorCode };

/** Longest accepted line in bytes, excluding the trailing newline. */
export const MAX_FRAME_BYTES = 1_048_576;

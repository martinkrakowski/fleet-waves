import type { ReviewTransportDiagnostic, ReviewUnavailableCode } from '../../application/ports/out/IndependentReviewPort.out-port.js';

/**
 * A typed transport failure (KF-14a): the code is one fixed `ReviewUnavailableCode`,
 * never transport or forge text. Every refusal of the opencode review transport throws
 * `ReviewTransportError`; the router throws it for seat and tool refusals, and
 * `IndependentReviewAdapter` maps any other throw to `transport-failed`.
 */
/**
 * True when `error` carries a timeout shape: an `AbortError` name, an
 * `ETIMEDOUT` code, or a timeout phrase in its message. A throwing getter is
 * a non-timeout, never a crash. Defined beside the transport error it
 * classifies and re-exported here for the adapter's callers.
 */
export function isTimeoutError(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      return false;
    }
    const candidate = error as { readonly name?: unknown; readonly code?: unknown; readonly message?: unknown };
    if (candidate.name === 'AbortError' || candidate.code === 'ETIMEDOUT') {
      return true;
    }
    return typeof candidate.message === 'string' && /timed?\s*out|timeout/i.test(candidate.message);
  } catch {
    return false;
  }
}

/**
 * Spawn errnos that are permanent OS failures: the same command cannot
 * succeed on a retry. Classified `transport-failed` — journalled downstream
 * as `review-no-receipt` and counted against the review retry budget (never
 * described as non-retryable).
 */
export const PERMANENT_SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  'E2BIG',
  'ENOENT',
  'EACCES',
  'ENOEXEC',
]);

/**
 * Classify a thrown spawn error. A timeout shape is `timeout`; a permanent
 * spawn errno is `transport-failed` (journalled downstream as
 * `review-no-receipt` and counted against the review retry budget); anything
 * else is `transport`. Hostile shapes (null, primitives, arrays, non-string
 * codes, throwing getters) read as `transport` without ever throwing.
 */
export function classifySpawnErrorCode(error: unknown): 'timeout' | 'transport-failed' | 'transport' {
  try {
    if (isTimeoutError(error)) {
      return 'timeout';
    }
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      return 'transport';
    }
    const code = safeRead(() => (error as { readonly code?: unknown }).code);
    if (typeof code === 'string' && PERMANENT_SPAWN_ERRNOS.has(code)) {
      return 'transport-failed';
    }
    return 'transport';
  } catch {
    return 'transport';
  }
}

export class ReviewTransportError extends Error {
  readonly code: ReviewUnavailableCode;
  /** The bounded transport diagnostic (RV4); absent when the failure carried none. */
  readonly diagnostic?: ReviewTransportDiagnostic;

  constructor(message: string, code: ReviewUnavailableCode, diagnostic?: ReviewTransportDiagnostic) {
    super(message);
    this.name = 'ReviewTransportError';
    this.code = code;
    if (diagnostic !== undefined) {
      this.diagnostic = diagnostic;
    }
  }
}

/** The bound on stderr that leaves the transport (RV4): 2048 bytes. */
export const MAX_TRANSPORT_STDERR_BYTES = 2048;

/** A data read that never throws: a throwing getter reads as `null`. */
export function safeRead<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** Cap a string at `maxBytes` UTF-8 bytes without throwing. */
export function capUtf8Bytes(text: string, maxBytes: number): string {
  try {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return text;
    }
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  } catch {
    return text.slice(0, maxBytes);
  }
}

/**
 * The diagnostic of a failure that carried no spawn result (a spawn that
 * threw, or a refusal before any spawn): no exit code, the timeout shape, the
 * error class name (never the message), and no stdout reading. Never throws.
 */
export function transportFailureDiagnostic(error: unknown): ReviewTransportDiagnostic {
  // The thrown message is never copied: it may carry a secret or a path, and
  // this package has no screen. Only the error class name travels.
  const name = safeRead(() => {
    const named = (error as { readonly name?: unknown } | null)?.name;
    return typeof named === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(named) ? named : 'Error';
  });
  return {
    exitCode: null,
    timedOut: isTimeoutError(error),
    stderr: capUtf8Bytes(`${name ?? 'Error'}: spawn threw`, MAX_TRANSPORT_STDERR_BYTES),
    stdoutEmpty: null,
  };
}

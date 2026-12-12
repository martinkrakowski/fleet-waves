import { FrameDecoder, decodeJobProtocolFrame, encodeFrame, type JobProtocolFrame } from '@fleet/hostd-protocol';
import type { HostdTransport } from './transport.js';

export interface HttpRequest {
  readonly method: 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  /**
   * Port contract: the adapter MUST stop reading and fail with an Error whose message is
   * `response-too-large` once the response body exceeds this many bytes, counting the bytes it
   * actually reads and never trusting Content-Length. The transport passes it on every request.
   */
  readonly maxResponseBytes: number;
  /** Frames a response may carry; informational for the adapter, enforced again by the transport. */
  readonly maxResponseFrames: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: Uint8Array;
}

/** Must not follow redirects. */
export interface HttpClient {
  request(request: HttpRequest): Promise<HttpResponse>;
}

export type CredentialUse = { readonly kind: 'pull' } | { readonly kind: 'job'; readonly jobToken: string };

export interface RunnerAuth {
  credentialHeaders(use: CredentialUse): Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;
}

export interface PullTransportOptions {
  readonly client: HttpClient;
  readonly auth: RunnerAuth;
  readonly baseUrl: string;
  readonly verbs: readonly string[];
  readonly pollIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Frames accepted by `send` and not yet posted, counting the one in flight. */
  readonly maxQueued: number;
  /** Most frames one pull response may carry; a larger response is refused whole. Default 64. */
  readonly maxResponseFrames?: number;
  /** Most bytes one pull response may carry; a larger response is refused whole. Default 4 MiB. */
  readonly maxResponseBytes?: number;
  /** Longest `close()` waits for a queued frame post before aborting it. A positive safe integer; default 5000. */
  readonly closeDrainMs?: number;
}

const NEWLINE = 0x0a;
const MAX_REMEMBERED_JOBS = 1024;
const LOOPBACK_IPV4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SERVER_NEVER_SENDS: ReadonlySet<string> = new Set(['lease.renew', 'log.chunk', 'artifact']);

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const match = LOOPBACK_IPV4.exec(hostname);
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
}

/** Returns the parsed URL when it is https, or plain http to a loopback host; never logs it. */
export function assertSafeBaseUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError('unsafe runner url');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') throw new TypeError('unsafe runner url');
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return parsed;
  throw new TypeError('unsafe runner url');
}

function statusError(status: number): Error {
  return new Error(Number.isInteger(status) && status >= 100 && status <= 599 ? `http-${status}` : 'http-failed');
}

function asResponse(value: unknown): HttpResponse {
  if (typeof value !== 'object' || value === null) throw new Error('http-failed');
  const { status, body } = value as { status?: unknown; body?: unknown };
  if (typeof status !== 'number' || !(body instanceof Uint8Array)) throw new Error('http-failed');
  return { status, body };
}

/** Reads the headers once; any refusal from the port, or a malformed value, is the fixed code `auth-failed`. */
async function readCredentialHeaders(auth: RunnerAuth, use: CredentialUse): Promise<Record<string, string>> {
  try {
    const source: unknown = await auth.credentialHeaders(use);
    if (typeof source !== 'object' || source === null || Array.isArray(source)) throw new Error('auth-failed');
    const entries: [string, string][] = [];
    for (const [name, value] of Object.entries(source)) {
      if (typeof value !== 'string' || value.length === 0) throw new Error('auth-failed');
      entries.push([name, value]);
    }
    return Object.fromEntries(entries);
  } catch {
    throw new Error('auth-failed');
  }
}

/** Queue slots kept free of log chunks: the outcome artifact and one lease renewal (job-loop `MIN_TRANSPORT_QUEUE`). */
const LOG_QUEUE_RESERVE = 2;
const DEFAULT_MAX_RESPONSE_FRAMES = 64;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CLOSE_DRAIN_MS = 5_000;

/** A limit is used only as a positive safe integer; anything else (Infinity, NaN, negative, fractional) is the default. */
function limitOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** A 200 body is newline-delimited frames; any malformed line, or a body past the bounds, refuses the whole body. */
function decodeBody(body: Uint8Array, maxFrames: number, maxBytes: number): JobProtocolFrame[] {
  if (body.byteLength === 0) return [];
  if (body.byteLength > maxBytes) throw new Error('response-too-large');
  let lines = 0;
  for (const byte of body) {
    if (byte === NEWLINE && (lines += 1) > maxFrames) throw new Error('response-too-large');
  }
  const result = new FrameDecoder().push(body);
  if (result.error !== undefined || body[body.byteLength - 1] !== NEWLINE) throw new Error('bad-frame');
  return result.frames.map((raw) => {
    const decoded = decodeJobProtocolFrame(raw);
    if (!decoded.ok) throw new Error('bad-frame');
    return decoded.value;
  });
}

interface QueuedFrame {
  readonly jobId: unknown;
  readonly body: Uint8Array;
}

/**
 * Pull transport. Expiry values in frames are milliseconds since the Unix epoch.
 * Runner identity is never in a frame or body; the server derives it from the credential.
 */
export function createPullTransport(options: PullTransportOptions): HostdTransport {
  const parsed = assertSafeBaseUrl(options.baseUrl);
  const root = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  const pullUrl = `${root}/v1/runner/pull`;
  const framesUrl = `${root}/v1/runner/frames`;
  const pullBody = new TextEncoder().encode(JSON.stringify({ v: 1, verbs: [...options.verbs] }));
  const tokens = new Map<string, string>();
  const queue: QueuedFrame[] = [];
  let closing = false;
  let closed = false;
  let failed = false;
  let pumping = false;
  let pumpDone: Promise<void> | undefined;
  let closeDrain: Promise<void> | undefined;
  const maxResponseFrames = limitOrDefault(options.maxResponseFrames, DEFAULT_MAX_RESPONSE_FRAMES);
  const maxResponseBytes = limitOrDefault(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
  const closeDrainMs = limitOrDefault(options.closeDrainMs, DEFAULT_CLOSE_DRAIN_MS);
  const pullInflight = new Set<() => void>();
  const postInflight = new Set<() => void>();

  const assertUsable = (): void => {
    if (closing) throw new Error('transport-closed');
    if (failed) throw new Error('transport-failed');
  };

  const rememberToken = (jobId: string, token: string): void => {
    tokens.delete(jobId);
    tokens.set(jobId, token);
    if (tokens.size > MAX_REMEMBERED_JOBS) {
      const oldest = tokens.keys().next().value;
      if (oldest !== undefined) tokens.delete(oldest);
    }
  };

  const exchange = async (kind: 'pull' | 'post', url: string, headers: Record<string, string>, body: Uint8Array): Promise<HttpResponse> => {
    const controller = new AbortController();
    const inflight = kind === 'pull' ? pullInflight : postInflight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => undefined;
    const cutoff = new Promise<never>((_resolve, reject) => {
      abort = () => {
        controller.abort();
        reject(new Error('http-failed'));
      };
      timer = setTimeout(abort, options.requestTimeoutMs);
    });
    inflight.add(abort);
    try {
      const answer: unknown = await Promise.race([
        options.client.request({ method: 'POST', url, headers, body, signal: controller.signal, maxResponseBytes, maxResponseFrames }),
        cutoff,
      ]);
      return asResponse(answer);
    } catch (error) {
      throw new Error(error instanceof Error && error.message === 'response-too-large' ? 'response-too-large' : 'http-failed');
    } finally {
      inflight.delete(abort);
      clearTimeout(timer);
    }
  };

  const pump = async (): Promise<void> => {
    pumping = true;
    try {
      while (!closed && queue.length > 0) {
        const item = queue[0];
        if (item === undefined) break;
        const token = typeof item.jobId === 'string' ? tokens.get(item.jobId) : undefined;
        if (token === undefined) throw new Error('auth-failed');
        const headers = await readCredentialHeaders(options.auth, { kind: 'job', jobToken: token });
        if (closed) throw new Error('transport-closed');
        const response = await exchange('post', framesUrl, { ...headers, 'content-type': 'application/x-ndjson' }, item.body);
        if (response.status !== 200 && response.status !== 204) throw statusError(response.status);
        queue.shift();
      }
    } catch {
      failed = true;
      queue.length = 0;
    } finally {
      pumping = false;
    }
  };

  return {
    async *receive() {
      try {
        for (;;) {
          assertUsable();
          const headers = await readCredentialHeaders(options.auth, { kind: 'pull' });
          assertUsable();
          const response = await exchange('pull', pullUrl, { ...headers, 'content-type': 'application/json' }, pullBody);
          if (response.status === 204) {
            await options.sleep(options.pollIntervalMs);
            continue;
          }
          if (response.status !== 200) throw statusError(response.status);
          const frames = decodeBody(response.body, maxResponseFrames, maxResponseBytes);
          if (frames.length === 0) {
            await options.sleep(options.pollIntervalMs);
            continue;
          }
          for (const frame of frames) {
            if (SERVER_NEVER_SENDS.has(frame.type)) throw new Error('bad-frame');
          }
          for (const frame of frames) {
            if (frame.type === 'lease.grant') rememberToken(frame.jobId, frame.jobToken);
            yield { ...frame };
          }
        }
      } catch (error) {
        if (!closing) {
          failed = true;
          queue.length = 0;
        }
        throw error;
      }
    },
    headroom() {
      return Math.max(0, options.maxQueued - queue.length);
    },
    send(frame) {
      assertUsable();
      if (queue.length >= options.maxQueued) throw new Error('queue-full');
      // Diagnostics yield to results: a log chunk is refused once occupancy reaches `maxQueued - LOG_QUEUE_RESERVE`,
      // so a job's outcome and a lease renewal always find room.
      if (frame['type'] === 'log.chunk' && queue.length >= options.maxQueued - LOG_QUEUE_RESERVE) {
        throw new Error('queue-full');
      }
      queue.push({ jobId: frame['jobId'], body: encodeFrame(frame) });
      if (!pumping) pumpDone = pump();
    },
    close() {
      if (closeDrain !== undefined) return closeDrain;
      closing = true;
      for (const abort of [...pullInflight]) abort();
      const finalize = (): void => {
        closed = true;
        queue.length = 0;
        for (const abort of [...pullInflight, ...postInflight]) abort();
      };
      if (queue.length === 0 || !pumping || pumpDone === undefined) {
        finalize();
        closeDrain = Promise.resolve();
        return closeDrain;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, closeDrainMs);
      });
      closeDrain = Promise.race([pumpDone, deadline]).finally(() => {
        clearTimeout(timer);
        finalize();
      });
      return closeDrain;
    },
  };
}

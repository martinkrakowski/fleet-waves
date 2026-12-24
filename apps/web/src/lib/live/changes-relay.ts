/**
 * Server-side relay for the API boundary's `/v1/changes` JSON-lines stream.
 *
 * The web server opens the upstream stream with the bearer it already holds and
 * republishes every parsed signal as a same-origin SSE frame. The browser never
 * sees the token, the upstream `stream` id or the upstream `at` timestamp: a
 * relayed frame carries only `{seq, kind, id}`.
 *
 * This module imports no `node:*` module, so the browser can import its pure
 * helpers; the token is passed in, never read here.
 */

import { describeFailure } from "../api/describe-failure";

export interface ChangeSignal {
  readonly seq: number;
  readonly kind: string;
  readonly id: string | null;
}

/** null for a keep-alive blank line, an unparseable line, or a line without a
 *  numeric seq and a string kind. */
export function parseChangeSignal(line: string): ChangeSignal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as {
    readonly seq?: unknown;
    readonly kind?: unknown;
    readonly id?: unknown;
  };
  if (typeof record.seq !== "number" || typeof record.kind !== "string") {
    return null;
  }
  return {
    seq: record.seq,
    kind: record.kind,
    id: typeof record.id === "string" ? record.id : null,
  };
}

/** One SSE frame: "event: change" and a data line carrying only {seq, kind, id}. */
export function toServerSentEvent(signal: ChangeSignal): string {
  return `event: change\ndata: ${JSON.stringify({
    seq: signal.seq,
    kind: signal.kind,
    id: signal.id,
  })}\n\n`;
}

export interface ChangeRelayOptions {
  /** The API origin, no trailing slash. */
  readonly url: string;
  /** The bearer, or null when the web has none. */
  readonly token: string | null;
  readonly fetchImpl?: typeof fetch;
  /** Largest unterminated remainder kept between chunks (default 65 536). */
  readonly maxLineBufferBytes?: number;
  /** Idle interval after which a keep-alive comment is sent (default 15 000 ms). */
  readonly heartbeatIntervalMs?: number;
  /** Upstream silence after which the relay ends (default 300 000 ms). */
  readonly idleTimeoutMs?: number;
  /** Longest wait for the upstream to answer before the open is abandoned (default 15 000 ms). */
  readonly openTimeoutMs?: number;
  /** When it aborts, an open in progress is abandoned and an open relay is closed. */
  readonly signal?: AbortSignal;
}

export type ChangeRelay =
  | { readonly status: "streaming"; readonly body: ReadableStream<Uint8Array> }
  | { readonly status: "unavailable"; readonly reason: string };

export async function createChangeRelay(
  options: ChangeRelayOptions,
): Promise<ChangeRelay> {
  const {
    url,
    token,
    fetchImpl = fetch,
    maxLineBufferBytes = 65_536,
    heartbeatIntervalMs = 15_000,
    idleTimeoutMs = 300_000,
    openTimeoutMs = 15_000,
    signal: callerSignal,
  } = options;

  const headers: Record<string, string> = {
    accept: "application/x-ndjson",
  };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  const abort = new AbortController();
  const onCallerAbort = (): void => abort.abort();
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      return { status: "unavailable", reason: "the request was abandoned" };
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  // Called on every way out, so the caller's signal keeps no listener of a finished relay.
  const release = (): void => callerSignal?.removeEventListener("abort", onCallerAbort);
  const openTimer = setTimeout(() => abort.abort(), openTimeoutMs);

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/changes`, {
      headers,
      cache: "no-store",
      redirect: "error",
      signal: abort.signal,
    });
  } catch (error) {
    clearTimeout(openTimer);
    release();
    return {
      status: "unavailable",
      reason: `api boundary is unreachable: ${describeFailure(error)}`,
    };
  }
  clearTimeout(openTimer);

  const abandoned = abort.signal.aborted;
  if (abandoned || upstream.status !== 200 || upstream.body === null) {
    release();
    abort.abort();
    try {
      await upstream.body?.cancel();
    } catch {
      // The upstream is discarded; cancel failure never changes the result.
    }
    return {
      status: "unavailable",
      reason: abandoned
        ? "the request was abandoned"
        : `the api boundary answered ${upstream.status} for /v1/changes`,
    };
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let buffer = "";
  let finished = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTimers = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  // Every complete line in the buffer becomes a frame; returns whether any frame was enqueued.
  const drainLines = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): boolean => {
    let enqueued = false;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const signal = parseChangeSignal(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (signal !== null) {
        controller.enqueue(encoder.encode(toServerSentEvent(signal)));
        enqueued = true;
      }
      newline = buffer.indexOf("\n");
    }
    return enqueued;
  };
  const closeQuietly = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    try {
      controller.close();
    } catch {
      // Already closed by a downstream cancel; nothing to report.
    }
  };

  // Pull-based: the upstream is read only when the consumer asks for more, so a slow or stalled browser applies
  // backpressure to the API stream instead of growing an unbounded queue of frames.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (finished) {
          closeQuietly(controller);
          return;
        }
        const stop = (): void => {
          finished = true;
          clearTimers();
          release();
          abort.abort();
          void reader.cancel().catch(() => {
            // The upstream is going away either way; nothing to report.
          });
          closeQuietly(controller);
        };
        try {
          for (;;) {
            clearTimers();
            heartbeatTimer = setInterval(() => {
              if (finished) {
                return;
              }
              try {
                controller.enqueue(encoder.encode(": keep-alive\n\n"));
              } catch {
                // Closed by a downstream cancel.
              }
            }, heartbeatIntervalMs);
            idleTimer = setTimeout(stop, idleTimeoutMs);
            const { done, value } = await reader.read();
            clearTimers();
            if (finished) {
              return;
            }
            if (done) {
              buffer += decoder.decode() + "\n";
              drainLines(controller);
              finished = true;
              release();
              closeQuietly(controller);
              return;
            }
            buffer += decoder.decode(value, { stream: true });
            const enqueued = drainLines(controller);
            if (buffer.length > maxLineBufferBytes) {
              controller.enqueue(
                encoder.encode(
                  'event: error\ndata: {"reason":"line buffer exceeded"}\n\n',
                ),
              );
              stop();
              return;
            }
            if (enqueued) {
              return;
            }
          }
        } catch {
          // The upstream ended or errored: close, never error. The browser reconnects and re-reads.
          clearTimers();
          finished = true;
          release();
          closeQuietly(controller);
        }
      },
      cancel() {
        finished = true;
        clearTimers();
        release();
        abort.abort();
        void reader.cancel().catch(() => {
          // The upstream is going away either way; nothing to report.
        });
      },
    },
    { highWaterMark: 1 },
  );

  return { status: "streaming", body };
}

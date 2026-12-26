/**
 * Same-origin SSE relay for attempt tails (UI-L4).
 *
 * The browser talks only to `/live/tail`; the bearer stays on the web server.
 * Repeated `attemptId` query parameters name the targets, the resume cursor is
 * the `Last-Event-ID` header or, failing that, the `after` query parameter, and
 * every refusal is a fixed status with `no-store`.
 */

import { readWebClientApiToken } from "../../../lib/api-client";
import { configuredApiOrigin } from "../../../lib/api/configured-origin";
import { createTailRelay } from "../../../lib/live/tail-relay";
import { verifySameOriginRequest } from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_ACTIVE_RELAYS = 8;
const ACTIVE_RELAYS_KEY = Symbol.for("fleet.web.activeTailRelays");
const MAX_RELAY_LIFETIME_MS = 30 * 60 * 1000;
const MAX_QUERY_BYTES = 4096;
const MAX_ATTEMPT_IDS = 16;
const MAX_ATTEMPT_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 200;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

interface TailInput {
  readonly attemptIds: readonly string[];
  readonly after: string | null;
}

type TailInputResult =
  | { readonly ok: true; readonly input: TailInput }
  | { readonly ok: false; readonly reason: string };

/** The raw query string, bounded as bytes before anything parses it. */
function boundedRawQuery(url: string): string | null {
  const hashIndex = url.indexOf("#");
  const end = hashIndex === -1 ? url.length : hashIndex;
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1 || queryIndex > end) {
    return "";
  }
  const raw = url.slice(queryIndex + 1, end);
  return new TextEncoder().encode(raw).byteLength > MAX_QUERY_BYTES ? null : raw;
}

/**
 * Reads the serialised query and resume header once, strictly: only
 * `attemptId` (1 to 16 bounded ids) and one optional `after` cursor are
 * accepted, and an oversized or reserved key is refused without echoing it.
 */
function readTailInput(request: Request): TailInputResult {
  const raw = boundedRawQuery(request.url);
  if (raw === null) {
    return { ok: false, reason: "query is too large" };
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw);
  } catch {
    return { ok: false, reason: "malformed query" };
  }
  const attemptIds: string[] = [];
  let after: string | null = null;
  let afterSeen = false;
  for (const [key, value] of params) {
    if (RESERVED_KEYS.has(key)) {
      return { ok: false, reason: "reserved query parameter" };
    }
    if (key === "after") {
      if (afterSeen) {
        return { ok: false, reason: "repeated after parameter" };
      }
      afterSeen = true;
      if (value.length > MAX_CURSOR_LENGTH) {
        return { ok: false, reason: "after cursor is too long" };
      }
      after = value;
      continue;
    }
    if (key !== "attemptId") {
      return { ok: false, reason: "unexpected query parameter" };
    }
    if (attemptIds.length >= MAX_ATTEMPT_IDS) {
      return { ok: false, reason: "too many attemptId parameters" };
    }
    if (
      value.length === 0 ||
      value.length > MAX_ATTEMPT_ID_LENGTH ||
      !ATTEMPT_ID_PATTERN.test(value)
    ) {
      return { ok: false, reason: "invalid attemptId" };
    }
    attemptIds.push(value);
  }
  if (attemptIds.length === 0) {
    return { ok: false, reason: "missing attemptId" };
  }
  const lastEventId = request.headers.get("last-event-id");
  let headerCursor: string | null = null;
  if (lastEventId !== null) {
    if (lastEventId.length > MAX_CURSOR_LENGTH) {
      return { ok: false, reason: "Last-Event-ID is too long" };
    }
    const trimmed = lastEventId.trim();
    if (trimmed !== "") {
      headerCursor = trimmed;
    }
  }
  // The header wins when it carries a cursor; an empty one falls back to the query.
  return { ok: true, input: { attemptIds, after: headerCursor ?? after } };
}

function activeRelays(): number {
  const value = (globalThis as Record<symbol, unknown>)[ACTIVE_RELAYS_KEY];
  return typeof value === "number" ? value : 0;
}

function setActiveRelays(count: number): void {
  (globalThis as Record<symbol, unknown>)[ACTIVE_RELAYS_KEY] = Math.max(0, count);
}

function jsonRefusal(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

interface SlotBody {
  readonly stream: ReadableStream<Uint8Array>;
  /** Releases the slot and cancels the upstream relay; safe to call repeatedly. */
  readonly shutdown: () => void;
}

/** Passes the relay body through and releases the slot exactly once when it ends. */
function withSlotRelease(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): SlotBody {
  const reader = body.getReader();
  const cancelUpstream = async (reason?: unknown): Promise<void> => {
    try {
      await reader.cancel(reason);
    } catch {
      // The relay is going away either way.
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await cancelUpstream(reason);
    },
  });
  return {
    stream,
    shutdown: () => {
      release();
      void cancelUpstream();
    },
  };
}

export async function GET(request: Request): Promise<Response> {
  const originCheck = verifySameOriginRequest(request);
  if (!originCheck.ok) {
    return jsonRefusal(403, { error: originCheck.error });
  }
  const api = configuredApiOrigin();
  if (api.status === "unconfigured") {
    return jsonRefusal(503, { reason: "api boundary is not configured" });
  }
  if (api.status === "invalid") {
    return jsonRefusal(503, { reason: api.reason });
  }

  if (activeRelays() >= MAX_ACTIVE_RELAYS) {
    return jsonRefusal(429, { reason: "too many concurrent tail relays" });
  }
  setActiveRelays(activeRelays() + 1);
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      setActiveRelays(activeRelays() - 1);
    }
  };

  // A hard bound on how long one relay may hold a slot, whatever else happens.
  let shutdown: () => void = release;
  const lifetime = setTimeout(() => shutdown(), MAX_RELAY_LIFETIME_MS);
  lifetime.unref?.();
  const onAbort = (): void => shutdown();
  const releaseAll = (): void => {
    clearTimeout(lifetime);
    request.signal.removeEventListener("abort", onAbort);
    release();
  };
  shutdown = releaseAll;
  request.signal.addEventListener("abort", onAbort, { once: true });

  const parsed = readTailInput(request);
  if (!parsed.ok) {
    releaseAll();
    return jsonRefusal(400, { reason: parsed.reason });
  }
  const { attemptIds, after } = parsed.input;

  let relay: Awaited<ReturnType<typeof createTailRelay>>;
  try {
    relay = await createTailRelay({
      url: api.origin,
      token: readWebClientApiToken(),
      targets: attemptIds.map((id) => ({ type: "attempt", id })),
      after,
      signal: request.signal,
    });
  } catch (error) {
    releaseAll();
    throw error;
  }

  if (relay.status === "refused") {
    releaseAll();
    return jsonRefusal(400, { reason: relay.reason });
  }
  if (relay.status === "unavailable") {
    releaseAll();
    return jsonRefusal(503, { reason: relay.reason });
  }

  const slot = withSlotRelease(relay.body, releaseAll);
  shutdown = slot.shutdown;
  if (request.signal.aborted) {
    slot.shutdown();
    return jsonRefusal(499, { reason: "the request was abandoned" });
  }

  return new Response(slot.stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

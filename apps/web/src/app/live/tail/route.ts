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

  const { searchParams } = new URL(request.url);
  for (const key of searchParams.keys()) {
    if (key !== "attemptId" && key !== "after") {
      releaseAll();
      return jsonRefusal(400, { reason: "unexpected query parameter" });
    }
  }
  const attemptIds = searchParams.getAll("attemptId");
  if (attemptIds.length === 0) {
    releaseAll();
    return jsonRefusal(400, { reason: "missing attemptId" });
  }
  const lastEventId = request.headers.get("last-event-id");
  const headerCursor = lastEventId === null ? null : lastEventId.trim();
  // The header wins when it carries a cursor; an empty one falls back to the query.
  const after =
    headerCursor !== null && headerCursor !== ""
      ? headerCursor
      : searchParams.get("after");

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

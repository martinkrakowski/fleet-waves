/**
 * Same-origin SSE relay for the API boundary's change signals (E3c).
 *
 * The browser talks only to `/live/changes`; the bearer stays on the web
 * server. An unconfigured or unreachable API answers 503 and the Lanes page
 * keeps its 30 s poll as the fallback.
 */

import { readWebClientApiToken } from "../../../lib/api-client";
import { createChangeRelay } from "../../../lib/live/changes-relay";
import { verifySameOriginRequest } from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function apiOrigin(): string {
  const raw =
    typeof process !== "undefined"
      ? (process.env.FLEET_API_URL ?? process.env.NEXT_PUBLIC_FLEET_API_URL)
      : undefined;
  return (raw ?? "").trim();
}

const MAX_ACTIVE_RELAYS = 8;
const ACTIVE_RELAYS_KEY = Symbol.for("fleet.web.activeChangeRelays");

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

const MAX_RELAY_LIFETIME_MS = 30 * 60 * 1000;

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
  const origin = apiOrigin();
  if (origin.length === 0) {
    return new Response(JSON.stringify({ reason: "api boundary is not configured" }), {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  if (activeRelays() >= MAX_ACTIVE_RELAYS) {
    return jsonRefusal(429, { reason: "too many concurrent change relays" });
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

  let relay: Awaited<ReturnType<typeof createChangeRelay>>;
  try {
    relay = await createChangeRelay({
      url: origin,
      token: readWebClientApiToken(),
      signal: request.signal,
    });
  } catch (error) {
    releaseAll();
    throw error;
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

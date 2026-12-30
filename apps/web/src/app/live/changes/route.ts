/**
 * Same-origin SSE relay for the API boundary's change signals (E3c).
 *
 * The browser talks only to `/live/changes`; the bearer stays on the web
 * server. An unconfigured or unreachable API answers 503 and the Lanes page
 * keeps its 30 s poll as the fallback.
 */

import { readWebClientApiToken } from "../../../lib/api-client";
import { configuredApiOrigin } from "../../../lib/api/configured-origin";
import { createChangeRelay } from "../../../lib/live/changes-relay";
import { WEB_SESSION_HEADER } from "../../../lib/web-session";
import {
  mintScopedSessionToken,
  verifySameOriginRequest,
} from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
const MAX_SESSION_ID_LENGTH = 256;
const RESERVED_SESSION_IDS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * The live session id from the request header: a missing, empty, oversized,
 * comma-containing or reserved header is a typed null refusal, before any
 * token is minted.
 */
function readLiveSessionHeader(request: Request): string | null {
  const header = request.headers.get(WEB_SESSION_HEADER);
  if (
    typeof header !== "string" ||
    header.length === 0 ||
    header.length > MAX_SESSION_ID_LENGTH ||
    header.includes(",") ||
    RESERVED_SESSION_IDS.has(header)
  ) {
    return null;
  }
  return header;
}

type LiveTokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly response: Response };

/** Mints one read-scoped token for the request's live session, releasing the slot on any refusal. */
async function mintLiveToken(
  request: Request,
  apiOrigin: string,
  release: () => void,
): Promise<LiveTokenResult> {
  const webSessionId = readLiveSessionHeader(request);
  if (webSessionId === null) {
    release();
    return { ok: false, response: jsonRefusal(401, { reason: "a live web session is required" }) };
  }
  let minted: Awaited<ReturnType<typeof mintScopedSessionToken>>;
  try {
    minted = await mintScopedSessionToken({
      webSessionId,
      scope: "read",
      apiBaseUrl: apiOrigin,
    });
  } catch (error) {
    release();
    throw error;
  }
  if (request.signal.aborted) {
    release();
    return { ok: false, response: jsonRefusal(499, { reason: "the request was abandoned" }) };
  }
  if (minted.outcome === "unauthenticated") {
    release();
    return { ok: false, response: jsonRefusal(401, { reason: "a live web session is required" }) };
  }
  if (minted.outcome === "unavailable") {
    release();
    return { ok: false, response: jsonRefusal(503, { reason: "no live token could be issued" }) };
  }
  return { ok: true, token: minted.token };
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
  const liveSessionTokens = process.env.FLEET_WEB_LIVE_SESSION_TOKENS === "1";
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

  let token: string | null;
  if (liveSessionTokens) {
    const live = await mintLiveToken(request, api.origin, releaseAll);
    if (!live.ok) {
      return live.response;
    }
    token = live.token;
  } else {
    token = readWebClientApiToken();
  }

  let relay: Awaited<ReturnType<typeof createChangeRelay>>;
  try {
    relay = await createChangeRelay({
      url: api.origin,
      token,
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

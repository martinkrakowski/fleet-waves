/**
 * Same-origin SSE relay for attempt tails (UI-L4).
 *
 * The browser talks only to `/live/tail`; the bearer stays on the web server.
 * Repeated `attemptId` query parameters name the targets, the resume cursor is
 * the `Last-Event-ID` header or, failing that, the `after` query parameter, and
 * every refusal is a fixed status with `no-store`.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { configuredApiOrigin } from "../../../lib/api/configured-origin";
import { createTailRelay } from "../../../lib/live/tail-relay";
import { WEB_SESSION_HEADER } from "../../../lib/web-session";
import {
  mintScopedSessionToken,
  verifySameOriginRequest,
} from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_ACTIVE_RELAYS = 8;
const ACTIVE_RELAYS_KEY = Symbol.for("fleet.web.activeTailRelays");
const MAX_RELAY_LIFETIME_MS = 30 * 60 * 1000;
const MAX_QUERY_BYTES = 4096;
const MAX_ATTEMPT_IDS = 16;
const MAX_ATTEMPT_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 200;
const MAX_SESSION_ID_LENGTH = 256;
/** The largest bearer file the route reads, in bytes. */
const MAX_TOKEN_FILE_BYTES = 4096;
/** The bearer shape the API accepts: base64url characters, 32 of them at least. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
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

/**
 * The API bearer, read from the file the environment names, with a bound on
 * every step: the file is opened once without following a link, its type and
 * mode are checked on that descriptor, and at most one byte more than the
 * bound is read from it. A file that is not a private regular file, or that
 * carries more than the bound, yields no bearer at all — so a huge file never
 * reaches memory and never holds the request.
 */
function readApiToken(): string | null {
  const filePath = (process.env.FLEET_API_TOKEN_FILE ?? "").trim();
  if (filePath.length === 0) {
    return null;
  }
  let descriptor: number | null = null;
  try {
    // A link and a pipe never open here; the descriptor is checked again below.
    descriptor = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || (stats.mode & 0o077) !== 0) {
      return null;
    }
    // One byte more than the bound, so a file that grew since the descriptor
    // was checked is noticed instead of being cut into a bearer.
    const bytes = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const read = readSync(descriptor, bytes, total, bytes.length - total, null);
      if (read === 0) {
        break;
      }
      total += read;
    }
    if (total > MAX_TOKEN_FILE_BYTES) {
      return null;
    }
    const [firstLine = ""] = bytes.toString("utf8", 0, total).split(/\r?\n/);
    const bearer = firstLine.trim();
    return TOKEN_PATTERN.test(bearer) ? bearer : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The descriptor is already gone; nothing is left to release.
      }
    }
  }
}

/** How many tail relays this process holds right now. */
function heldRelays(): number {
  const held = Reflect.get(globalThis, ACTIVE_RELAYS_KEY);
  return typeof held === "number" && Number.isFinite(held) ? held : 0;
}

/** Records how many tail relays this process holds. */
function recordHeldRelays(held: number): void {
  Reflect.set(globalThis, ACTIVE_RELAYS_KEY, Math.max(0, held));
}

/**
 * Takes one of the route's slots, or answers `null` when every slot is taken.
 * The slot is given back exactly once, however often `release` is called.
 */
function holdSlot(): { readonly release: () => void } | null {
  if (heldRelays() >= MAX_ACTIVE_RELAYS) {
    return null;
  }
  recordHeldRelays(heldRelays() + 1);
  let given = false;
  return {
    release: () => {
      if (given) {
        return;
      }
      given = true;
      recordHeldRelays(heldRelays() - 1);
    },
  };
}

/** A refusal with its fixed status and the no-store header. */
function refuse(status: number, payload: unknown): Response {
  return Response.json(payload, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * The live session id from the request header: missing, empty, longer than
 * 256 characters, comma-containing or reserved is a typed null refusal,
 * before any token is minted.
 */
function readTailSessionHeader(request: Request): string | null {
  const header = request.headers.get(WEB_SESSION_HEADER);
  if (
    typeof header !== "string" ||
    header.length === 0 ||
    header.length > MAX_SESSION_ID_LENGTH ||
    header.includes(",") ||
    RESERVED_KEYS.has(header)
  ) {
    return null;
  }
  return header;
}

type TailTokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly response: Response };

/** Mints one tail-scoped token for the request's live session, reclaiming the slot on any refusal. */
async function mintTailToken(
  request: Request,
  apiOrigin: string,
  reclaim: () => void,
): Promise<TailTokenResult> {
  const refuseToken = (status: number, reason: string): TailTokenResult => {
    reclaim();
    return { ok: false, response: refuse(status, { reason }) };
  };
  const webSessionId = readTailSessionHeader(request);
  if (webSessionId === null) {
    return refuseToken(401, "a live web session is required");
  }
  let minted: Awaited<ReturnType<typeof mintScopedSessionToken>>;
  try {
    minted = await mintScopedSessionToken({
      webSessionId,
      scope: "tail",
      apiBaseUrl: apiOrigin,
    });
  } catch (error) {
    reclaim();
    throw error;
  }
  if (request.signal.aborted) {
    return refuseToken(499, "the request was abandoned");
  }
  if (minted.outcome === "unauthenticated") {
    return refuseToken(401, "a live web session is required");
  }
  if (minted.outcome === "unavailable") {
    return refuseToken(503, "no live token could be issued");
  }
  return { ok: true, token: minted.token };
}

/** The stream the browser reads, with the way to cancel the relay behind it. */
interface RelayBody {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: () => void;
}

/**
 * Wraps the relay body in the stream the browser reads: the frames pass
 * through unchanged, the relay is given back when the stream ends, and the
 * upstream relay is cancelled when the browser goes away.
 */
function wrapRelayBody(
  body: ReadableStream<Uint8Array>,
  giveBack: () => void,
): RelayBody {
  const reader = body.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          giveBack();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        giveBack();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // The relay is going away either way.
      }
      giveBack();
    },
  });
  return { stream, cancel };
}

export async function GET(request: Request): Promise<Response> {
  const liveSessionTokens = process.env.FLEET_WEB_LIVE_SESSION_TOKENS === "1";
  const originCheck = verifySameOriginRequest(request);
  if (!originCheck.ok) {
    return refuse(403, { error: originCheck.error });
  }
  const api = configuredApiOrigin();
  if (api.status === "unconfigured") {
    return refuse(503, { reason: "api boundary is not configured" });
  }
  if (api.status === "invalid") {
    return refuse(503, { reason: api.reason });
  }

  const slot = holdSlot();
  if (slot === null) {
    return refuse(429, { reason: "too many concurrent tail relays" });
  }

  // Everything that ends this request goes through one door: the slot goes
  // back, the upstream relay is cancelled and the lifetime bound is cleared.
  let cancelUpstream: () => void = () => undefined;
  let close: () => void = () => undefined;
  const lifetime = setTimeout(() => close(), MAX_RELAY_LIFETIME_MS);
  lifetime.unref?.();
  const onAbort = (): void => close();
  close = (): void => {
    clearTimeout(lifetime);
    request.signal.removeEventListener("abort", onAbort);
    slot.release();
    cancelUpstream();
  };
  request.signal.addEventListener("abort", onAbort, { once: true });

  const parsed = readTailInput(request);
  if (!parsed.ok) {
    close();
    return refuse(400, { reason: parsed.reason });
  }
  const { attemptIds, after } = parsed.input;

  let token: string | null;
  if (liveSessionTokens) {
    const live = await mintTailToken(request, api.origin, close);
    if (!live.ok) {
      return live.response;
    }
    token = live.token;
  } else {
    token = readApiToken();
  }

  let relay: Awaited<ReturnType<typeof createTailRelay>>;
  try {
    relay = await createTailRelay({
      url: api.origin,
      token,
      targets: attemptIds.map((id) => ({ type: "attempt", id })),
      after,
      signal: request.signal,
    });
  } catch (error) {
    close();
    throw error;
  }

  if (relay.status === "refused") {
    close();
    return refuse(400, { reason: relay.reason });
  }
  if (relay.status === "unavailable") {
    close();
    return refuse(503, { reason: relay.reason });
  }

  const wrapped = wrapRelayBody(relay.body, close);
  cancelUpstream = wrapped.cancel;
  if (request.signal.aborted) {
    close();
    return refuse(499, { reason: "the request was abandoned" });
  }

  return new Response(wrapped.stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

/**
 * UI-T6b: the server half of the web write path.
 *
 * The browser talks only to this module's route handlers; the API session
 * secret and every minted bearer token stay here and never reach the client.
 * The web session store lives on `globalThis` so Next.js dev reloads and route
 * handlers share one store. Every upstream `fetch` runs with `redirect:
 * "error"` so a redirect can never smuggle a credential to another host, and
 * dead sessions are evicted as soon as the boundary reports them dead.
 */

import { randomBytes } from "node:crypto";
import { describeFailure } from "./api/describe-failure";
import { discard, hasSafeJsonStructure, readBoundedUpstreamJson } from "./bounded-json";
import {
  WRITE_OPERATIONS,
  isSafeTargetPath,
  lookupWriteOperation,
  type WriteOperationScope,
  type WriteOperationSpec,
} from "./write-operations";
import { WEB_SESSION_HEADER } from "./web-session";

export const SESSION_LOGIN_PATH = "/sessions/login";
export const SESSION_LOGIN_HEADER = "x-fleet-session-login";
export const SESSION_EXCHANGE_PATH = "/sessions/exchange";
export const SESSION_EXCHANGE_HEADER = "x-fleet-session-exchange";
export const WEB_LOGIN_CODE_MAX_LENGTH = 128;

/** Mirrors `LIVE_SESSION_LIMIT` in the API boundary. */
export const MAX_WEB_SESSIONS = 16;

/** How long a web session stays usable, counted from the moment it was created. */
export const DEFAULT_WEB_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const MAX_JSON_BODY_BYTES = 65_536;

/** Byte limit for one write answer; the login answer takes the reader's default. */
const MAX_WRITE_ANSWER_BYTES = 1_048_576;
const OVERSIZED_ANSWER_ERROR = "the api boundary answer exceeded the allowed size";

/**
 * Hard byte bound for one token-exchange answer. The answer is read through a
 * streaming reader that stops (and refuses) as soon as it passes this many
 * bytes, never through `response.text()` or `response.json()`.
 */
const MAX_EXCHANGE_ANSWER_BYTES = 4_096;

/** Cap on byte-free chunks so a stream of empty chunks cannot hold the read open. */
const MAX_EXCHANGE_ANSWER_EMPTY_CHUNKS = 16;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * How long one upstream call may take, its answer body included. For attempt
 * actions the browser's limit is longer, so the proxy answers first; a session
 * call stays shorter.
 */
export const SESSION_CALL_LIMIT_MS = 10_000;
export const WRITE_CALL_LIMIT_MS = 130_000;

const SESSION_NOT_ESTABLISHED_ERROR = "Unauthorized: the web session is not established";

/**
 * The one answer for an upstream server error. The upstream's own text is never
 * relayed: it may carry diagnostics the browser has no business seeing.
 */
const UPSTREAM_SERVER_ERROR = "the api boundary failed the request";

const LATE_LOGIN_ERROR =
  "the api boundary did not answer the web login in time; the login code may be spent";
const LATE_EXCHANGE_ERROR = "the api boundary did not answer the token exchange in time";
const LATE_WRITE_ERROR =
  "the api boundary did not answer in time; the action may have been carried out or may still be going on";

/** Shorter or longer limits, for tests only: never read from a request or a setting. */
export interface UpstreamLimits {
  readonly sessionMs?: number;
  readonly writeMs?: number;
}

/**
 * A scope a live read or tail relay may ask a web session to mint: the login
 * already grants both. Write-operation scopes (`WriteOperationScope`) stay
 * separate and unchanged.
 */
export type ScopedTokenScope = "read" | "tail";

/** Every scope under which a session may hold one cached minted bearer. */
export type MintCacheKey = WriteOperationScope | ScopedTokenScope;

export interface WebSessionEntry {
  readonly webSessionId: string;
  readonly apiSessionId: string;
  apiSecret: string;
  readonly scopes: readonly string[];
  readonly actor: string;
  readonly createdAtMs: number;
  readonly mintedTokens: Map<MintCacheKey, string>;
  readonly inFlightMints: Map<MintCacheKey, Promise<MintOutcome>>;
}

/**
 * The in-memory web session store. Live sessions are never evicted to admit a
 * new login: a login when the store is full is refused instead. A session
 * expires `ttlMs` after it was created and is dropped when next looked up or
 * pruned. A login in progress holds a reserved slot that counts toward the
 * capacity.
 */
export class WebSessionStore {
  private readonly sessions = new Map<string, WebSessionEntry>();
  private readonly ttlMs: number;
  private pendingSlots = 0;

  constructor(ttlMs: number = DEFAULT_WEB_SESSION_TTL_MS) {
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_WEB_SESSION_TTL_MS;
  }

  get size(): number {
    return this.sessions.size;
  }

  get(webSessionId: string, nowMs: number = Date.now()): WebSessionEntry | null {
    const entry = this.sessions.get(webSessionId);
    if (entry === undefined) {
      return null;
    }
    if (this.isExpired(entry, nowMs)) {
      this.delete(webSessionId);
      return null;
    }
    return entry;
  }

  /** Drop every expired session and return how many were dropped. */
  pruneExpired(nowMs: number = Date.now()): number {
    let pruned = 0;
    for (const [webSessionId, entry] of [...this.sessions]) {
      if (this.isExpired(entry, nowMs)) {
        this.delete(webSessionId);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Claim room for one more session before spending a login code. Every `true`
   * answer must be paired with one `releaseSlot` call.
   */
  tryReserveSlot(maxSessions: number = MAX_WEB_SESSIONS, nowMs: number = Date.now()): boolean {
    this.pruneExpired(nowMs);
    if (this.sessions.size + this.pendingSlots >= maxSessions) {
      return false;
    }
    this.pendingSlots += 1;
    return true;
  }

  releaseSlot(): void {
    if (this.pendingSlots > 0) {
      this.pendingSlots -= 1;
    }
  }

  private isExpired(entry: WebSessionEntry, nowMs: number): boolean {
    return nowMs >= entry.createdAtMs + this.ttlMs;
  }

  set(entry: WebSessionEntry): void {
    this.sessions.set(entry.webSessionId, entry);
  }

  /**
   * Drop a web session together with its cached tokens and in-flight mints, so
   * a dead session cannot keep spending its credentials or racing a mint.
   */
  delete(webSessionId: string): boolean {
    const entry = this.sessions.get(webSessionId);
    if (entry === undefined) {
      return false;
    }
    entry.mintedTokens.clear();
    entry.inFlightMints.clear();
    return this.sessions.delete(webSessionId);
  }

  clear(): void {
    for (const webSessionId of [...this.sessions.keys()]) {
      this.delete(webSessionId);
    }
  }
}

const WEB_SESSION_STORE_SYMBOL: unique symbol = Symbol.for("fleet.web.sessionStore");

/**
 * The process-wide store, kept on `globalThis` so Next.js route reloads in dev
 * keep sharing one set of sessions.
 */
export function getDefaultWebSessionStore(): WebSessionStore {
  const holder = globalThis as { [WEB_SESSION_STORE_SYMBOL]?: WebSessionStore };
  let store = holder[WEB_SESSION_STORE_SYMBOL];
  if (store === undefined) {
    store = new WebSessionStore();
    holder[WEB_SESSION_STORE_SYMBOL] = store;
  }
  return store;
}

/** Tests only: forget every web session in the default store. */
export function resetWebSessionStoreForTests(): void {
  getDefaultWebSessionStore().clear();
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PORT_PATTERN = /^\d+$/;

/**
 * Resolve the Host header to a strictly loopback hostname (`127.0.0.1`,
 * `localhost`, or `[::1]`, optionally followed by `:<digits>`), or null when
 * the header is absent-shaped, malformed, or any other host. Exact match only:
 * `localhost.evil.com` is never a loopback host.
 */
function loopbackHostname(hostHeader: string): string | null {
  if (hostHeader.length === 0 || hostHeader.includes("/")) {
    return null;
  }
  if (hostHeader.startsWith("[")) {
    const close = hostHeader.indexOf("]");
    if (close === -1) {
      return null;
    }
    const hostname = hostHeader.slice(0, close + 1);
    const rest = hostHeader.slice(close + 1);
    if (rest.length > 0 && !(rest.startsWith(":") && PORT_PATTERN.test(rest.slice(1)))) {
      return null;
    }
    return LOOPBACK_HOSTNAMES.has(hostname) ? hostname : null;
  }
  const colon = hostHeader.lastIndexOf(":");
  if (colon === -1) {
    return LOOPBACK_HOSTNAMES.has(hostHeader) ? hostHeader : null;
  }
  const port = hostHeader.slice(colon + 1);
  if (!PORT_PATTERN.test(port)) {
    return null;
  }
  const hostname = hostHeader.slice(0, colon);
  return LOOPBACK_HOSTNAMES.has(hostname) ? hostname : null;
}

export type SameOriginCheck = { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * The same-origin guard for the web server's own endpoints: a loopback `Host`
 * (DNS-rebinding guard), `Sec-Fetch-Site: same-origin`, and — on non-GET — an
 * `Origin` exactly equal to `http://<Host>`.
 */
export function verifySameOriginRequest(request: Request): SameOriginCheck {
  const hostHeader = request.headers.get("host");
  if (hostHeader === null || loopbackHostname(hostHeader) === null) {
    return {
      ok: false,
      error: "Forbidden: this endpoint only accepts loopback requests",
    };
  }
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite === null || secFetchSite.trim().toLowerCase() !== "same-origin") {
    return {
      ok: false,
      error: "Forbidden: this endpoint only accepts same-origin requests",
    };
  }
  const method = request.method.toUpperCase();
  if (method !== "GET") {
    const origin = request.headers.get("origin");
    if (origin === null || origin.trim().length === 0) {
      return { ok: false, error: "Forbidden: the Origin header is missing" };
    }
    if (origin !== `http://${hostHeader}`) {
      return { ok: false, error: "Forbidden: the Origin does not match the request host" };
    }
  }
  return { ok: true };
}

/** `application/json`, with or without parameters. */
export function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  if (contentType === null) {
    return false;
  }
  const normalized = contentType.trim().toLowerCase();
  return normalized === "application/json" || normalized.startsWith("application/json;");
}

export type BoundedJsonBody =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * Read the request body under a hard byte bound. The body is streamed chunk by
 * chunk (never buffered whole first), the reader is cancelled as soon as the
 * bound is exceeded, and the collected bytes are decoded as UTF-8 strictly and
 * parsed once. The parsed value must be a plain object with no
 * prototype-polluting key and no nesting deeper than 8 levels.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<BoundedJsonBody> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      discard(request.body);
      return { ok: false, status: 413, error: "Payload Too Large: the request body exceeds the allowed size" };
    }
  }

  const bodyStream = request.body;
  if (bodyStream === null) {
    return { ok: false, status: 400, error: "Bad Request: the request body is empty" };
  }

  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return { ok: false, status: 400, error: "Bad Request: the request body could not be read" };
    }
    if (chunk.done) {
      break;
    }
    totalBytes += chunk.value.byteLength;
    if (totalBytes > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // The refusal does not depend on the cancel succeeding.
      }
      return { ok: false, status: 413, error: "Payload Too Large: the request body exceeds the allowed size" };
    }
    chunks.push(chunk.value);
  }

  if (totalBytes === 0) {
    return { ok: false, status: 400, error: "Bad Request: the request body is empty" };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    return { ok: false, status: 400, error: "Bad Request: the request body is not valid UTF-8" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, status: 400, error: "Bad Request: the request body is not valid JSON" };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "Bad Request: the request body must be a JSON object" };
  }
  if (!hasSafeJsonStructure(parsed)) {
    return {
      ok: false,
      status: 400,
      error: "Bad Request: the request body has unsupported keys or nesting",
    };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export interface ProxyResult {
  readonly status: number;
  readonly body: unknown;
}

export interface ExchangeLoginCodeInput {
  readonly body: Record<string, unknown>;
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly store?: WebSessionStore;
  readonly nowMs?: number;
  readonly limits?: UpstreamLimits;
}

interface WebLoginSuccessBody {
  readonly sessionId: string;
  readonly secret: string;
  readonly scopes: readonly string[];
  readonly actor: string;
}

function isWebLoginSuccessBody(value: unknown): value is WebLoginSuccessBody {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.sessionId === "string" &&
    record.sessionId.length > 0 &&
    typeof record.secret === "string" &&
    record.secret.length > 0 &&
    Array.isArray(record.scopes) &&
    record.scopes.every((scope) => typeof scope === "string") &&
    record.scopes.length > 0 &&
    typeof record.actor === "string" &&
    record.actor.length > 0
  );
}

/**
 * The answer with a body that ends when the signal does. Once the headers are
 * in, `fetch` may hold its link to a signal only weakly, so this listener holds
 * the reader itself until the body is read.
 */
function endedBy(response: Response, signal: AbortSignal): Response {
  if (response.body === null) {
    return response;
  }
  const reader = response.body.getReader();
  let end = (): void => {};
  const release = (): void => signal.removeEventListener("abort", end);
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        end = () => {
          controller.error(signal.reason);
          discard(reader);
        };
        if (signal.aborted) {
          end();
        } else {
          signal.addEventListener("abort", end, { once: true });
        }
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (signal.aborted) {
            return;
          }
          if (chunk.done) {
            release();
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    },
    // Nothing is read ahead of the caller.
    { highWaterMark: 0 },
  );
  return new Response(body, { headers: response.headers });
}

/**
 * Spend the single-use login code: call the API boundary's `POST
 * /sessions/login` server-side (no Origin header — the login refuses one) and
 * store the returned interactive session under a fresh random web session id.
 * The API secret stays on the server; the client receives only the web session
 * id, the scopes, and the actor.
 */
export async function exchangeLoginCode(input: ExchangeLoginCodeInput): Promise<ProxyResult> {
  const store = input.store ?? getDefaultWebSessionStore();
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const nowMs = input.nowMs ?? Date.now();

  const code = input.body.code;
  if (typeof code !== "string" || code.length === 0 || code.length > WEB_LOGIN_CODE_MAX_LENGTH) {
    return { status: 400, body: { error: "Bad Request: the login code is missing or malformed" } };
  }
  if (!store.tryReserveSlot(MAX_WEB_SESSIONS, nowMs)) {
    return { status: 503, body: { error: "Service Unavailable: the web session store is full" } };
  }
  try {
    const limitMs = input.limits?.sessionMs ?? SESSION_CALL_LIMIT_MS;
    return await loginIntoReservedSlot(code, input.apiBaseUrl, fetchImpl, store, nowMs, limitMs);
  } finally {
    store.releaseSlot();
  }
}

async function loginIntoReservedSlot(
  code: string,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  store: WebSessionStore,
  nowMs: number,
  limitMs: number,
): Promise<ProxyResult> {
  const signal = AbortSignal.timeout(limitMs);
  const late: ProxyResult = { status: 504, body: { error: LATE_LOGIN_ERROR } };
  let response: Response;
  try {
    response = await fetchImpl(`${apiBaseUrl}${SESSION_LOGIN_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SESSION_LOGIN_HEADER]: code,
      },
      body: JSON.stringify({}),
      redirect: "error",
      signal,
    });
  } catch (error) {
    return signal.aborted ? late : { status: 502, body: { error: describeFailure(error) } };
  }

  if (response.status === 403) {
    discard(response.body);
    return { status: 403, body: { error: "Forbidden: the web login code was refused" } };
  }
  if (!response.ok) {
    discard(response.body);
    return { status: 502, body: { error: "the api boundary refused the web login" } };
  }

  const answer = await readBoundedUpstreamJson(endedBy(response, signal));
  if (!answer.ok && answer.reason === "too-large") {
    return { status: 502, body: { error: OVERSIZED_ANSWER_ERROR } };
  }
  if (!answer.ok && signal.aborted) {
    return late;
  }
  const parsed = answer.ok ? answer.value : null;
  if (!isWebLoginSuccessBody(parsed)) {
    return { status: 502, body: { error: "the api boundary web login answer was unreadable" } };
  }
  const webSessionId = randomBytes(32).toString("base64url");
  store.set({
    webSessionId,
    apiSessionId: parsed.sessionId,
    apiSecret: parsed.secret,
    scopes: parsed.scopes,
    actor: parsed.actor,
    createdAtMs: nowMs,
    mintedTokens: new Map<MintCacheKey, string>(),
    inFlightMints: new Map<MintCacheKey, Promise<MintOutcome>>(),
  });

  return { status: 200, body: { webSessionId, scopes: parsed.scopes, actor: parsed.actor } };
}

export interface ProxyWriteInput {
  readonly request: Request;
  readonly body: Record<string, unknown>;
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly registry?: Readonly<Record<string, WriteOperationSpec>>;
  readonly store?: WebSessionStore;
  readonly nowMs?: number;
  readonly limits?: UpstreamLimits;
}

type MintOutcome =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly status: number; readonly error: string };

interface ExchangeTokenSuccessBody {
  readonly token: string;
}

/**
 * A token-exchange answer is acceptable only when it is a plain object with no
 * reserved key at any depth, no nesting deeper than the shared JSON bound, a
 * non-empty string `token`, and a `scopes` array holding exactly the one scope
 * that was asked for. Further fields are allowed.
 */
function isExchangeTokenSuccessBody(value: unknown, scope: MintCacheKey): value is ExchangeTokenSuccessBody {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (!hasSafeJsonStructure(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token.length === 0) {
    return false;
  }
  return Array.isArray(record.scopes) && record.scopes.length === 1 && record.scopes[0] === scope;
}

/**
 * Read one token-exchange answer body under a hard byte bound, decoding and
 * parsing it only after the bytes are in. Never uses `response.text()` or
 * `response.json()`; the reader is cancelled as soon as the bound is passed.
 * Returns the parsed value, or null when the body is missing, empty, fails
 * while it is read, is over the bound, is not valid UTF-8, or is not JSON.
 */
async function readBoundedExchangeAnswer(
  response: Response,
  maxBytes: number = MAX_EXCHANGE_ANSWER_BYTES,
): Promise<unknown | null> {
  const bodyStream = response.body;
  if (bodyStream === null) {
    return null;
  }
  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let emptyChunks = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return null;
    }
    if (chunk.done) {
      break;
    }
    if (chunk.value.byteLength === 0) {
      emptyChunks += 1;
      if (emptyChunks > MAX_EXCHANGE_ANSWER_EMPTY_CHUNKS) {
        discard(reader);
        return null;
      }
      continue;
    }
    totalBytes += chunk.value.byteLength;
    if (totalBytes > maxBytes) {
      discard(reader);
      return null;
    }
    chunks.push(chunk.value);
  }

  if (totalBytes === 0) {
    return null;
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function performMint(
  session: WebSessionEntry,
  scope: MintCacheKey,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  store: WebSessionStore,
  limitMs: number,
): Promise<MintOutcome> {
  const signal = AbortSignal.timeout(limitMs);
  const late: MintOutcome = { ok: false, status: 504, error: LATE_EXCHANGE_ERROR };
  let response: Response;
  try {
    response = await fetchImpl(`${apiBaseUrl}${SESSION_EXCHANGE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SESSION_EXCHANGE_HEADER]: session.apiSecret,
      },
      body: JSON.stringify({ scopes: [scope] }),
      redirect: "error",
      signal,
    });
  } catch (error) {
    return signal.aborted ? late : { ok: false, status: 502, error: describeFailure(error) };
  }

  if (response.status === 403) {
    discard(response.body);
    // The interactive session is dead (an API restart or a refused
    // credential): drop the web session so its slots and tokens are freed.
    store.delete(session.webSessionId);
    return { ok: false, status: 403, error: "Forbidden: the web session is no longer alive" };
  }
  if (!response.ok) {
    discard(response.body);
    return { ok: false, status: 502, error: "the api boundary refused the token exchange" };
  }

  let parsed: unknown;
  try {
    parsed = await readBoundedExchangeAnswer(endedBy(response, signal));
  } catch {
    return { ok: false, status: 502, error: "the api boundary token exchange answer was unreadable" };
  }
  if (parsed === null && signal.aborted) {
    return late;
  }
  if (parsed === null || !isExchangeTokenSuccessBody(parsed, scope)) {
    return { ok: false, status: 502, error: "the api boundary token exchange answer was unreadable" };
  }

  session.mintedTokens.set(scope, parsed.token);
  return { ok: true, token: parsed.token };
}

async function mintBearerToken(
  session: WebSessionEntry,
  scope: MintCacheKey,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  store: WebSessionStore,
  limitMs: number = SESSION_CALL_LIMIT_MS,
): Promise<MintOutcome> {
  const cached = session.mintedTokens.get(scope);
  if (cached !== undefined) {
    return { ok: true, token: cached };
  }
  const inFlight = session.inFlightMints.get(scope);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const mintPromise = performMint(session, scope, apiBaseUrl, fetchImpl, store, limitMs).finally(() => {
    session.inFlightMints.delete(scope);
  });
  session.inFlightMints.set(scope, mintPromise);
  return mintPromise;
}

export interface MintScopedSessionTokenInput {
  readonly webSessionId: string;
  readonly scope: ScopedTokenScope;
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly store?: WebSessionStore;
  readonly nowMs?: number;
  readonly limits?: UpstreamLimits;
}

export type ScopedSessionTokenMint =
  | { readonly outcome: "minted"; readonly token: string }
  | { readonly outcome: "unauthenticated" }
  | { readonly outcome: "unavailable" };

/** The time of a first lookup moved on by what has passed since it: a passed `nowMs` moves on too. */
function movedOnMs(checkedMs: number, startedMs: number): number {
  return checkedMs + (Date.now() - startedMs);
}

/**
 * Mint one `read`- or `tail`-scoped bearer token from a live web session, for
 * the live relays. Reuses the single-flight mint and the dead-session
 * eviction shared with write operations, so concurrent callers for the same
 * (session, scope) share one exchange. The minted token stays on the server:
 * no result of this function is ever handed to a browser.
 *
 * `unauthenticated`: the session is missing or expired, the scope is not one
 * of `read`/`tail`, the session does not hold the scope (asking would burn a
 * 403 and the session with it), or the exchange answered 403 and the session
 * was dropped. `unavailable`: the exchange failed, or its answer was
 * unreadable, oversized, or not exactly for the scope asked.
 */
export async function mintScopedSessionToken(input: MintScopedSessionTokenInput): Promise<ScopedSessionTokenMint> {
  const store = input.store ?? getDefaultWebSessionStore();
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);

  if (input.scope !== "read" && input.scope !== "tail") {
    return { outcome: "unauthenticated" };
  }
  const startedMs = Date.now();
  const checkedMs = input.nowMs ?? startedMs;
  const session = store.get(input.webSessionId, checkedMs);
  if (session === null) {
    return { outcome: "unauthenticated" };
  }
  if (!session.scopes.includes(input.scope)) {
    // Asking the API anyway would answer 403, and a 403 drops the session.
    return { outcome: "unauthenticated" };
  }

  const limitMs = input.limits?.sessionMs;
  const mint = await mintBearerToken(session, input.scope, input.apiBaseUrl, fetchImpl, store, limitMs);
  // The session may have been logged out (or expired) while the exchange was
  // pending; never hand out a bearer for a session that is no longer live.
  // A passed `nowMs` is moved on by the time the exchange took.
  if (store.get(input.webSessionId, movedOnMs(checkedMs, startedMs)) !== session) {
    return { outcome: "unauthenticated" };
  }
  if (mint.ok) {
    return { outcome: "minted", token: mint.token };
  }
  if (mint.status === 403) {
    return { outcome: "unauthenticated" };
  }
  return { outcome: "unavailable" };
}

function isStringToStringRecord(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return false;
    }
    if (typeof record[key] !== "string") {
      return false;
    }
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

/**
 * `sent` is this proxy's own word about a write it did not send, so a relayed
 * answer object never carries it.
 */
function withoutSentMark(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "sent")) {
    return value;
  }
  const copy: Record<string, unknown> = { ...value };
  delete copy.sent;
  return copy;
}

/** The web session id from the request, or null when absent, empty or unreadable. */
function readWebSessionHeader(request: Request): string | null {
  try {
    const header = request.headers.get(WEB_SESSION_HEADER);
    return typeof header === "string" && header.length > 0 ? header : null;
  } catch {
    return null;
  }
}

/**
 * Forget the web session named by the request header, with its cached tokens.
 * `removed` is false when the store held no such session.
 */
export function logoutWebSessionOnServer(input: {
  readonly request: Request;
  readonly store?: WebSessionStore;
}): ProxyResult {
  const webSessionId = readWebSessionHeader(input.request);
  if (webSessionId === null) {
    return { status: 401, body: { error: "Unauthorized: the web session header is missing" } };
  }
  const store = input.store ?? getDefaultWebSessionStore();
  const removed = store.delete(webSessionId);
  return { status: 200, body: { ok: true, removed } };
}

/**
 * Forward one write operation to the API boundary on behalf of a web session.
 * The registry is injectable for tests and defaults to the fixed production
 * registry `WRITE_OPERATIONS`; an unregistered operation is refused with 403
 * and there is never a path passthrough. Concurrent first writes for the same
 * (session, scope) share one in-flight token mint.
 */
export async function proxyWriteOperation(input: ProxyWriteInput): Promise<ProxyResult> {
  const store = input.store ?? getDefaultWebSessionStore();
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const registry = input.registry ?? WRITE_OPERATIONS;

  const webSessionId = readWebSessionHeader(input.request);
  if (webSessionId === null) {
    return { status: 401, body: { error: "Unauthorized: the web session header is missing" } };
  }
  const startedMs = Date.now();
  const checkedMs = input.nowMs ?? startedMs;
  const session = store.get(webSessionId, checkedMs);
  if (session === null) {
    return { status: 401, body: { error: SESSION_NOT_ESTABLISHED_ERROR } };
  }

  const op = lookupWriteOperation(input.body.operationId, registry);
  if (op === null) {
    return { status: 403, body: { error: "Forbidden: write operation is not enabled" } };
  }
  if (!session.scopes.includes(op.scope)) {
    return { status: 403, body: { error: `Forbidden: the session lacks the ${op.scope} scope` } };
  }

  const params = input.body.params === undefined ? {} : input.body.params;
  if (!isStringToStringRecord(params)) {
    return {
      status: 400,
      body: { error: "Bad Request: params must be a flat object of string values" },
    };
  }
  const payload = input.body.payload === undefined ? {} : input.body.payload;
  if (!isPlainObject(payload)) {
    return { status: 400, body: { error: "Bad Request: payload must be a JSON object" } };
  }

  let targetPath: string | null;
  try {
    targetPath = op.buildPath(params);
  } catch {
    targetPath = null;
  }
  if (targetPath === null || !isSafeTargetPath(targetPath)) {
    return {
      status: 400,
      body: { error: "Bad Request: the operation produced an unsafe target path" },
    };
  }

  const sessionMs = input.limits?.sessionMs;
  const mint = await mintBearerToken(session, op.scope, input.apiBaseUrl, fetchImpl, store, sessionMs);
  if (!mint.ok) {
    // The write was never sent, and only here is that known for certain.
    return { status: mint.status, body: { error: mint.error, sent: false } };
  }
  // The session may have been logged out (or expired) while the exchange was
  // pending; never forward a write for a session that is no longer live.
  if (store.get(webSessionId, movedOnMs(checkedMs, startedMs)) !== session) {
    return { status: 401, body: { error: SESSION_NOT_ESTABLISHED_ERROR } };
  }

  const signal = AbortSignal.timeout(input.limits?.writeMs ?? WRITE_CALL_LIMIT_MS);
  // Never retried: the API may still be carrying the action out.
  const late: ProxyResult = { status: 504, body: { error: LATE_WRITE_ERROR } };
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${input.apiBaseUrl}${targetPath}`, {
      method: op.method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mint.token}`,
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal,
    });
  } catch (error) {
    return signal.aborted ? late : { status: 502, body: { error: describeFailure(error) } };
  }

  if (upstream.status === 401) {
    discard(upstream.body);
    // The bearer is dead and the session behind it too: forget both.
    session.mintedTokens.delete(op.scope);
    store.delete(session.webSessionId);
    return {
      status: 401,
      body: { error: "Unauthorized: the api boundary refused the session token" },
    };
  }

  if (upstream.status >= 500) {
    // The body is discarded unread: a server error may carry diagnostics, and
    // the write may have been carried out, so no `sent` mark is added.
    discard(upstream.body);
    return { status: upstream.status, body: { error: UPSTREAM_SERVER_ERROR } };
  }

  const answer = await readBoundedUpstreamJson(endedBy(upstream, signal), MAX_WRITE_ANSWER_BYTES);
  if (answer.ok) {
    return { status: upstream.status, body: withoutSentMark(answer.value) };
  }
  if (answer.reason === "too-large") {
    return { status: 502, body: { error: OVERSIZED_ANSWER_ERROR } };
  }
  if (signal.aborted) {
    return late;
  }
  return { status: upstream.status, body: { error: "the api boundary answer was unreadable" } };
}

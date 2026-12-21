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
const MAX_JSON_DEPTH = 8;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface WebSessionEntry {
  readonly webSessionId: string;
  readonly apiSessionId: string;
  apiSecret: string;
  readonly scopes: readonly string[];
  readonly actor: string;
  readonly createdAtMs: number;
  readonly mintedTokens: Map<WriteOperationScope, string>;
  readonly inFlightMints: Map<WriteOperationScope, Promise<MintOutcome>>;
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

function hasSafeJsonStructure(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== "object") {
    return true;
  }
  if (depth > MAX_JSON_DEPTH) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return false;
    }
    if (!hasSafeJsonStructure(record[key], depth + 1)) {
      return false;
    }
  }
  return true;
}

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
      // An over-limit header refuses the request before the body is read;
      // cancel the unconsumed stream so it is not left open.
      try {
        await request.body?.cancel?.();
      } catch {
        // The refusal does not depend on the cancel succeeding.
      }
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
  if (!hasSafeJsonStructure(parsed, 1)) {
    return {
      ok: false,
      status: 400,
      error: "Bad Request: the request body has unsupported keys or nesting",
    };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export type BoundedUpstreamJson =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "too-large" | "unreadable" };

const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "byteLength",
)?.get;

/**
 * The intrinsic byte length of a chunk that is exactly a `Uint8Array`, or null
 * for every other value (a subclass instance, a plain object, an `ArrayBuffer`,
 * a `DataView`, a proxy ...). The prototype check rejects fakes and the
 * intrinsic `%TypedArray%.prototype.byteLength` getter rejects objects without
 * the internal typed-array slot, so an own or subclass `byteLength` property is
 * never trusted.
 */
function intrinsicChunkByteLength(value: unknown): number | null {
  if (typeof value !== "object" || value === null || TYPED_ARRAY_BYTE_LENGTH_GETTER === undefined) {
    return null;
  }
  try {
    if (Object.getPrototypeOf(value) !== Uint8Array.prototype) {
      return null;
    }
    const length: unknown = TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value);
    return typeof length === "number" && Number.isInteger(length) && length >= 0 ? length : null;
  } catch {
    return null;
  }
}

/** Copy a validated chunk's bytes through its intrinsic indices. */
function copyValidatedChunk(value: unknown, length: number): Uint8Array | null {
  try {
    const copy = new Uint8Array(length);
    Uint8Array.prototype.set.call(copy, value as ArrayLike<number>);
    return copy;
  } catch {
    return null;
  }
}

/**
 * Read an upstream JSON answer under the same hard byte bound as the request
 * body. The helper is total: every access to the response, its headers, its
 * stream and its chunks is guarded, so a hostile getter, proxy, stream or chunk
 * maps to `unreadable` instead of throwing, and no raw payload text ever
 * escapes. An acquired reader is cancelled best-effort whenever reading stops
 * early, and the parsed value must have a safe object structure.
 */
async function readBoundedUpstreamJson(
  response: Response,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<BoundedUpstreamJson> {
  let contentLength: string | null = null;
  try {
    const headers: unknown = (response as { readonly headers?: unknown }).headers;
    if (headers !== null && typeof headers === "object") {
      const get: unknown = (headers as { readonly get?: unknown }).get;
      if (typeof get === "function") {
        const raw: unknown = get.call(headers, "content-length");
        contentLength = typeof raw === "string" ? raw : null;
      }
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  let body: unknown;
  try {
    body = (response as { readonly body?: unknown }).body;
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const cancelBody = async (): Promise<void> => {
    try {
      const cancel: unknown =
        body === null || body === undefined
          ? undefined
          : (body as { readonly cancel?: unknown }).cancel;
      if (typeof cancel === "function") {
        await cancel.call(body);
      }
    } catch {
      // The refusal does not depend on the cancel succeeding.
    }
  };

  if (body === null || body === undefined) {
    return { ok: false, reason: "unreadable" };
  }

  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await cancelBody();
      return { ok: false, reason: "too-large" };
    }
  }

  let reader: unknown;
  try {
    const getReader: unknown = (body as { readonly getReader?: unknown }).getReader;
    if (typeof getReader !== "function") {
      return { ok: false, reason: "unreadable" };
    }
    reader = getReader.call(body);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const cancelReader = async (): Promise<void> => {
    try {
      const cancel: unknown =
        reader === null || reader === undefined
          ? undefined
          : (reader as { readonly cancel?: unknown }).cancel;
      if (typeof cancel === "function") {
        await cancel.call(reader);
      }
    } catch {
      // The refusal does not depend on the cancel succeeding.
    }
  };

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    let readResult: unknown;
    try {
      const read: unknown =
        reader === null || reader === undefined
          ? undefined
          : (reader as { readonly read?: unknown }).read;
      if (typeof read !== "function") {
        await cancelReader();
        return { ok: false, reason: "unreadable" };
      }
      readResult = await read.call(reader);
    } catch {
      await cancelReader();
      return { ok: false, reason: "unreadable" };
    }

    let done: unknown;
    let value: unknown;
    try {
      if (readResult === null || typeof readResult !== "object") {
        await cancelReader();
        return { ok: false, reason: "unreadable" };
      }
      done = (readResult as { readonly done?: unknown }).done;
      value = (readResult as { readonly value?: unknown }).value;
    } catch {
      await cancelReader();
      return { ok: false, reason: "unreadable" };
    }

    if (done === true) {
      break;
    }
    if (done !== false) {
      await cancelReader();
      return { ok: false, reason: "unreadable" };
    }

    const length = intrinsicChunkByteLength(value);
    if (length === null) {
      await cancelReader();
      return { ok: false, reason: "unreadable" };
    }
    totalBytes += length;
    if (totalBytes > maxBytes) {
      await cancelReader();
      return { ok: false, reason: "too-large" };
    }
    const copy = copyValidatedChunk(value, length);
    if (copy === null) {
      await cancelReader();
      return { ok: false, reason: "unreadable" };
    }
    chunks.push(copy);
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
    return { ok: false, reason: "unreadable" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  if (!hasSafeJsonStructure(parsed, 1)) {
    return { ok: false, reason: "unreadable" };
  }
  return { ok: true, value: parsed };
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
    return await loginIntoReservedSlot(code, input.apiBaseUrl, fetchImpl, store, nowMs);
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
): Promise<ProxyResult> {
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
    });
  } catch (error) {
    return { status: 502, body: { error: describeFailure(error) } };
  }

  if (response.status === 403) {
    return { status: 403, body: { error: "Forbidden: the web login code was refused" } };
  }
  if (!response.ok) {
    return { status: 502, body: { error: "the api boundary refused the web login" } };
  }

  const read = await readBoundedUpstreamJson(response);
  if (!read.ok) {
    return {
      status: 502,
      body: {
        error:
          read.reason === "too-large"
            ? "the api boundary web login answer exceeded the allowed size"
            : "the api boundary web login answer was unreadable",
      },
    };
  }
  const parsed = read.value;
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
    mintedTokens: new Map<WriteOperationScope, string>(),
    inFlightMints: new Map<WriteOperationScope, Promise<MintOutcome>>(),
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
}

type MintOutcome =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly status: number; readonly error: string };

interface ExchangeTokenSuccessBody {
  readonly token: string;
}

function isExchangeTokenSuccessBody(value: unknown): value is ExchangeTokenSuccessBody {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.token === "string" && record.token.length > 0;
}

async function performMint(
  session: WebSessionEntry,
  scope: WriteOperationScope,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  store: WebSessionStore,
): Promise<MintOutcome> {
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
    });
  } catch (error) {
    return { ok: false, status: 502, error: describeFailure(error) };
  }

  if (response.status === 403) {
    // The interactive session is dead (an API restart or a refused
    // credential): drop the web session so its slots and tokens are freed.
    store.delete(session.webSessionId);
    return { ok: false, status: 403, error: "Forbidden: the web session is no longer alive" };
  }
  if (!response.ok) {
    return { ok: false, status: 502, error: "the api boundary refused the token exchange" };
  }

  const read = await readBoundedUpstreamJson(response);
  if (!read.ok) {
    return {
      ok: false,
      status: 502,
      error:
        read.reason === "too-large"
          ? "the api boundary token exchange answer exceeded the allowed size"
          : "the api boundary token exchange answer was unreadable",
    };
  }
  const parsed = read.value;
  if (!isExchangeTokenSuccessBody(parsed)) {
    return { ok: false, status: 502, error: "the api boundary token exchange answer was unreadable" };
  }

  session.mintedTokens.set(scope, parsed.token);
  return { ok: true, token: parsed.token };
}

async function mintBearerToken(
  session: WebSessionEntry,
  scope: WriteOperationScope,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  store: WebSessionStore,
): Promise<MintOutcome> {
  const cached = session.mintedTokens.get(scope);
  if (cached !== undefined) {
    return { ok: true, token: cached };
  }
  const inFlight = session.inFlightMints.get(scope);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const mintPromise = performMint(session, scope, apiBaseUrl, fetchImpl, store).finally(() => {
    session.inFlightMints.delete(scope);
  });
  session.inFlightMints.set(scope, mintPromise);
  return mintPromise;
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
 * The registry is injectable for tests and defaults to the (empty) production
 * map; a missing operation is refused with 403 and there is never a path
 * passthrough. Concurrent first writes for the same (session, scope) share one
 * in-flight token mint.
 */
export async function proxyWriteOperation(input: ProxyWriteInput): Promise<ProxyResult> {
  const store = input.store ?? getDefaultWebSessionStore();
  const fetchImpl = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const registry = input.registry ?? WRITE_OPERATIONS;

  const webSessionId = readWebSessionHeader(input.request);
  if (webSessionId === null) {
    return { status: 401, body: { error: "Unauthorized: the web session header is missing" } };
  }
  const session = store.get(webSessionId, input.nowMs ?? Date.now());
  if (session === null) {
    return { status: 401, body: { error: "Unauthorized: the web session is not established" } };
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

  const mint = await mintBearerToken(session, op.scope, input.apiBaseUrl, fetchImpl, store);
  if (!mint.ok) {
    return { status: mint.status, body: { error: mint.error } };
  }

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
    });
  } catch (error) {
    return { status: 502, body: { error: describeFailure(error) } };
  }

  if (upstream.status === 401) {
    // The bearer is dead and the session behind it too: forget both.
    session.mintedTokens.delete(op.scope);
    store.delete(session.webSessionId);
    return {
      status: 401,
      body: { error: "Unauthorized: the api boundary refused the session token" },
    };
  }

  const read = await readBoundedUpstreamJson(upstream);
  if (!read.ok) {
    return {
      status: read.reason === "too-large" ? 502 : upstream.status,
      body: {
        error:
          read.reason === "too-large"
            ? "the api boundary answer exceeded the allowed size"
            : "the api boundary answer was unreadable",
      },
    };
  }
  return { status: upstream.status, body: read.value };
}

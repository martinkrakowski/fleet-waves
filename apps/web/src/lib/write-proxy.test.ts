/**
 * Unit tests for the server-side write proxy (UI-T6b).
 *
 * Every test injects its own `WebSessionStore` and `fetch` implementation, so
 * nothing here touches the network or leaks between tests. The default
 * `globalThis` store is reset around the store-persistence tests.
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { getEventListeners } from "node:events";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseActionResponse } from "../app/attempt/attempt-actions";
import {
  DEFAULT_WEB_SESSION_TTL_MS,
  MAX_WEB_SESSIONS,
  WebSessionStore,
  exchangeLoginCode,
  getDefaultWebSessionStore,
  hasJsonContentType,
  logoutWebSessionOnServer,
  mintScopedSessionToken,
  proxyWriteOperation,
  readBoundedJsonBody,
  resetWebSessionStoreForTests,
  SESSION_CALL_LIMIT_MS,
  verifySameOriginRequest,
  WRITE_CALL_LIMIT_MS,
} from "./write-proxy";
import { WRITE_OPERATIONS, type WriteOperationSpec } from "./write-operations";
import { WRITE_LIMIT_MS } from "../app/attempt/attempt-actions";

const API_BASE = "http://127.0.0.1:8090";
const WEB_ORIGIN = "http://localhost:3000";
/** Sample bearer value, assembled at run time so the file holds no credential-shaped literal. */
const SAMPLE_BEARER = ["bearer", "token", "1"].join("-");
/** Sample API session secret, token shared by concurrent callers, and token that arrives after logout. */
const SAMPLE_API_SECRET = ["api", "secret", "1"].join("-");
const SAMPLE_SHARED_BEARER = ["shared", "token"].join("-");
const SAMPLE_LATE_BEARER = ["late", "token"].join("-");

/** Sample bearer of one scope, different for every scope. */
function scopedBearer(scope: string): string {
  return ["bearer", scope].join("-");
}

const SESSION_SCOPES = ["read", "message", "operate", "tail"];

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "application/json" } });
}

function makeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return await handler(url, requestInit);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function createSession(
  store: WebSessionStore,
  options?: { code?: string; scopes?: string[] },
): Promise<string> {
  const { fetchImpl } = makeFetch(() =>
    jsonResponse(200, {
      sessionId: "api-session-1",
      secret: SAMPLE_API_SECRET,
      scopes: options?.scopes ?? SESSION_SCOPES,
      actor: "owner",
    }),
  );
  const result = await exchangeLoginCode({
    body: { code: options?.code ?? "login-code-1" },
    apiBaseUrl: API_BASE,
    fetchImpl,
    store,
  });
  if (result.status !== 200) {
    throw new Error("test session setup failed");
  }
  return (result.body as { webSessionId: string }).webSessionId;
}

function writeRequest(webSessionId: string, body: Record<string, unknown>): Request {
  return new Request(`${WEB_ORIGIN}/api/write`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-fleet-web-session": webSessionId,
    },
    body: JSON.stringify(body),
  });
}

function sameOriginRequest(
  overrides: Record<string, string>,
  init?: { method?: string },
): Request {
  return new Request(`${WEB_ORIGIN}/api/write`, {
    method: init?.method ?? "POST",
    headers: {
      host: "localhost:3000",
      "sec-fetch-site": "same-origin",
      origin: WEB_ORIGIN,
      ...overrides,
    },
    body: init?.method === undefined || init.method === "POST" ? "{}" : undefined,
  });
}

const TEST_REGISTRY: Readonly<Record<string, WriteOperationSpec>> = Object.freeze({
  "append-evidence": {
    id: "append-evidence",
    method: "POST",
    scope: "message",
    buildPath: (params) => `/v1/attempts/${params.attemptId}/evidence`,
  },
  "null-path": {
    id: "null-path",
    method: "POST",
    scope: "message",
    buildPath: () => null,
  },
  "unsafe-path": {
    id: "unsafe-path",
    method: "POST",
    scope: "message",
    buildPath: () => "/v1/../etc/passwd",
  },
  "verdict-op": {
    id: "verdict-op",
    method: "PATCH",
    scope: "verdict",
    buildPath: () => "/v1/verdicts/v1",
  },
});

interface MintingFetchOptions {
  exchangeStatus?: number;
  exchangeBody?: unknown;
  exchangeText?: string;
  exchangeResponse?: Response;
  upstreamStatus?: number;
  upstreamBody?: unknown;
}

function mintingFetch(options: MintingFetchOptions = {}): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
  authorizations: string[];
} {
  const authorizations: string[] = [];
  const { fetchImpl, calls } = makeFetch((url, init) => {
    if (url.endsWith("/sessions/exchange")) {
      if (options.exchangeResponse !== undefined) {
        return options.exchangeResponse;
      }
      if (options.exchangeText !== undefined) {
        return textResponse(options.exchangeStatus ?? 200, options.exchangeText);
      }
      return jsonResponse(options.exchangeStatus ?? 200, options.exchangeBody ?? {
        tokenId: "token-id-1",
        token: SAMPLE_BEARER,
        scopes: ["message"],
        actor: "owner",
      });
    }
    authorizations.push(String((init.headers as Record<string, unknown> | undefined)?.authorization ?? ""));
    return jsonResponse(options.upstreamStatus ?? 200, options.upstreamBody ?? { done: true });
  });
  return { fetchImpl, calls, authorizations };
}

const PADDED_ANSWER_PREFIX = `{"token":"${SAMPLE_BEARER}","scopes":["message"],"pad":"`;
const PADDED_ANSWER_SUFFIX = `"}`;

/** A well-formed exchange answer padded by one further field to exactly `targetBytes` bytes. */
function paddedExchangeAnswer(targetBytes: number, padChar = "x"): string {
  const padBytes = targetBytes - PADDED_ANSWER_PREFIX.length - PADDED_ANSWER_SUFFIX.length;
  if (padBytes < 0) {
    throw new Error("the padded answer target is smaller than its fixed parts");
  }
  return PADDED_ANSWER_PREFIX + padChar.repeat(padBytes) + PADDED_ANSWER_SUFFIX;
}

/**
 * Drive one write whose token exchange answers `exchangeResponse`, and prove
 * the refusal contract: 502 with the unreadable-answer error, no write sent
 * upstream, the session kept, and no token cached (the following good write
 * performs a fresh exchange and succeeds).
 */
async function expectExchangeAnswerRefused(
  store: WebSessionStore,
  webSessionId: string,
  exchangeResponse: Response,
): Promise<void> {
  const { fetchImpl, authorizations } = mintingFetch({ exchangeResponse });
  // An earlier refusal check in the same test ends with one good write, which
  // caches its token: clear it so this check really drives its own exchange.
  const session = store.get(webSessionId);
  if (session === null) {
    throw new Error("the test session disappeared before its refusal check");
  }
  session.mintedTokens.clear();
  const body = { operationId: "append-evidence", params: { attemptId: "a1" } };
  const result = await proxyWriteOperation({
    request: writeRequest(webSessionId, body),
    body,
    apiBaseUrl: API_BASE,
    fetchImpl,
    store,
    registry: TEST_REGISTRY,
  });
  expect(result).toEqual({
    status: 502,
    body: { error: "the api boundary token exchange answer was unreadable", sent: false },
  });
  expect(authorizations).toHaveLength(0);
  expect(store.get(webSessionId)).not.toBeNull();

  const good = mintingFetch();
  const after = await proxyWriteOperation({
    request: writeRequest(webSessionId, body),
    body,
    apiBaseUrl: API_BASE,
    fetchImpl: good.fetchImpl,
    store,
    registry: TEST_REGISTRY,
  });
  expect(after.status).toBe(200);
  expect(good.calls.filter((call) => call.url.endsWith("/sessions/exchange"))).toHaveLength(1);
}

describe("verifySameOriginRequest", () => {
  it("requires an Origin on every method other than GET", () => {
    const headers = { host: "localhost:3000", "sec-fetch-site": "same-origin" };
    expect(verifySameOriginRequest(new Request(`${WEB_ORIGIN}/x`, { method: "HEAD", headers })).ok).toBe(false);
    expect(verifySameOriginRequest(new Request(`${WEB_ORIGIN}/x`, { method: "GET", headers })).ok).toBe(true);
  });

  it("accepts a loopback same-origin POST", () => {
    expect(verifySameOriginRequest(sameOriginRequest({}))).toEqual({ ok: true });
  });

  it("accepts loopback hosts without a port and the IPv6 loopback", () => {
    expect(
      verifySameOriginRequest(
        sameOriginRequest({ host: "localhost", origin: "http://localhost" }),
      ),
    ).toEqual({ ok: true });
    expect(
      verifySameOriginRequest(
        sameOriginRequest({ host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080" }),
      ),
    ).toEqual({ ok: true });
    expect(
      verifySameOriginRequest(
        sameOriginRequest({ host: "[::1]:8080", origin: "http://[::1]:8080" }),
      ),
    ).toEqual({ ok: true });
    expect(
      verifySameOriginRequest(sameOriginRequest({ host: "[::1]", origin: "http://[::1]" })),
    ).toEqual({ ok: true });
  });

  it("refuses a non-loopback or malicious Host, even with a matching Origin", () => {
    expect(
      verifySameOriginRequest(
        sameOriginRequest({ host: "localhost.evil.com", origin: "http://localhost.evil.com" }),
      ),
    ).toEqual({
      ok: false,
      error: "Forbidden: this endpoint only accepts loopback requests",
    });
    expect(verifySameOriginRequest(sameOriginRequest({ host: "example.com" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "localhost.evil.com" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "127.0.0.1.evil.com" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "localhost2" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "localhost:" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "localhost:abc" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ host: "localhost:80x" })).ok).toBe(false);
  });

  it("refuses a missing Host header", () => {
    const request = new Request(`${WEB_ORIGIN}/api/write`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", origin: WEB_ORIGIN },
      body: "{}",
    });
    expect(verifySameOriginRequest(request).ok).toBe(false);
  });

  it("refuses a missing or non-same-origin Sec-Fetch-Site", () => {
    expect(verifySameOriginRequest(sameOriginRequest({ "sec-fetch-site": "cross-site" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ "sec-fetch-site": "same-site" })).ok).toBe(false);
    expect(verifySameOriginRequest(sameOriginRequest({ "sec-fetch-site": "none" })).ok).toBe(false);
    const request = new Request(`${WEB_ORIGIN}/api/write`, {
      method: "POST",
      headers: { host: "localhost:3000", origin: WEB_ORIGIN },
      body: "{}",
    });
    expect(verifySameOriginRequest(request).ok).toBe(false);
  });

  it("refuses a missing or mismatched Origin on POST", () => {
    expect(verifySameOriginRequest(sameOriginRequest({ origin: "" })).ok).toBe(false);
    expect(
      verifySameOriginRequest(sameOriginRequest({ origin: "http://localhost:3210" })).ok,
    ).toBe(false);
    expect(
      verifySameOriginRequest(sameOriginRequest({ origin: "https://localhost:3000" })).ok,
    ).toBe(false);
    const noOrigin = new Request(`${WEB_ORIGIN}/api/write`, {
      method: "POST",
      headers: { host: "localhost:3000", "sec-fetch-site": "same-origin" },
      body: "{}",
    });
    expect(verifySameOriginRequest(noOrigin).ok).toBe(false);
  });

  it("exempts GET from the Origin requirement", () => {
    const get = new Request(`${WEB_ORIGIN}/api/write`, {
      method: "GET",
      headers: { host: "localhost:3000", "sec-fetch-site": "same-origin" },
    });
    expect(verifySameOriginRequest(get)).toEqual({ ok: true });
  });
});

describe("hasJsonContentType", () => {
  it("accepts application/json with or without parameters", () => {
    expect(
      hasJsonContentType(
        new Request(`${WEB_ORIGIN}/x`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      ),
    ).toBe(true);
    expect(
      hasJsonContentType(
        new Request(`${WEB_ORIGIN}/x`, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: "{}",
        }),
      ),
    ).toBe(true);
  });

  it("refuses other or missing content types", () => {
    expect(
      hasJsonContentType(
        new Request(`${WEB_ORIGIN}/x`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "x",
        }),
      ),
    ).toBe(false);
    expect(hasJsonContentType(new Request(`${WEB_ORIGIN}/x`, { method: "POST" }))).toBe(false);
  });
});

describe("readBoundedJsonBody", () => {
  it("parses a plain object body", async () => {
    const request = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operationId: "a", payload: { n: 1 } }),
    });
    const result = await readBoundedJsonBody(request);
    expect(result).toEqual({
      ok: true,
      body: { operationId: "a", payload: { n: 1 } },
    });
  });

  it("cancels the request body when the declared length is too large", async () => {
    const cancelOutcomes = [
      () => Promise.resolve(),
      () => Promise.reject(new Error("cancel failed")),
      () => new Promise<void>(() => {}),
    ];
    for (const outcome of cancelOutcomes) {
      const cancel = vi.fn(outcome);
      const request = new Request(`${WEB_ORIGIN}/x`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "70000" },
        body: new ReadableStream<Uint8Array>({ cancel }),
        duplex: "half",
      } as RequestInit);
      expect(await readBoundedJsonBody(request)).toEqual({
        ok: false,
        status: 413,
        error: "Payload Too Large: the request body exceeds the allowed size",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it("returns 413 from the Content-Length header without reading the body", async () => {
    const request = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "70000" },
      body: JSON.stringify({ n: 1 }),
    });
    const result = await readBoundedJsonBody(request);
    expect(result).toEqual({
      ok: false,
      status: 413,
      error: "Payload Too Large: the request body exceeds the allowed size",
    });
  });

  it("streams chunks, counts bytes across a split multi-byte character, and decodes strictly", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ text: "he\u00e9llo" }));
    const request = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 11));
          controller.enqueue(bytes.slice(11));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    const result = await readBoundedJsonBody(request);
    expect(result).toEqual({ ok: true, body: { text: "he\u00e9llo" } });
  });

  it("rejects an invalid UTF-8 body with 400", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xc3, 0x28]));
        controller.close();
      },
    });
    const request = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const result = await readBoundedJsonBody(request);
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "Bad Request: the request body is not valid UTF-8",
    });
  });

  it("returns 413 mid-stream and cancels the reader without consuming the rest", async () => {
    const chunk = new Uint8Array(10);
    const total = 10;
    let served = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (served < total) {
          controller.enqueue(chunk);
          served += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const result = await readBoundedJsonBody(request, 25);
    expect(result).toEqual({
      ok: false,
      status: 413,
      error: "Payload Too Large: the request body exceeds the allowed size",
    });
    expect(served).toBeLessThan(total);
    expect(cancelled).toBe(true);
  });

  it("refuses an empty body, malformed JSON, and non-object bodies", async () => {
    const empty = new Request(`${WEB_ORIGIN}/x`, { method: "POST", body: "" });
    expect(await readBoundedJsonBody(empty)).toEqual({
      ok: false,
      status: 400,
      error: "Bad Request: the request body is empty",
    });

    const malformed = new Request(`${WEB_ORIGIN}/x`, { method: "POST", body: "{not json" });
    expect(await readBoundedJsonBody(malformed)).toEqual({
      ok: false,
      status: 400,
      error: "Bad Request: the request body is not valid JSON",
    });

    for (const text of ["null", "[1,2]", "5", '"text"']) {
      const request = new Request(`${WEB_ORIGIN}/x`, { method: "POST", body: text });
      expect(await readBoundedJsonBody(request)).toEqual({
        ok: false,
        status: 400,
        error: "Bad Request: the request body must be a JSON object",
      });
    }
  });

  it("refuses prototype-polluting keys at the top level", async () => {
    const protoRequest = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: '{"__proto__":{"admin":true}}',
    });
    expect(await readBoundedJsonBody(protoRequest)).toEqual({
      ok: false,
      status: 400,
      error: "Bad Request: the request body has unsupported keys or nesting",
    });

    const constructorRequest = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: '{"constructor":1}',
    });
    expect((await readBoundedJsonBody(constructorRequest)).ok).toBe(false);
  });

  it("refuses nesting deeper than 8 levels, including a deep __proto__ key", async () => {
    function nest(depth: number, leaf: string): string {
      let inner = leaf;
      for (let level = 0; level < depth; level += 1) {
        inner = `{"a":${inner}}`;
      }
      return inner;
    }

    const ok8 = new Request(`${WEB_ORIGIN}/x`, { method: "POST", body: nest(8, "1") });
    expect((await readBoundedJsonBody(ok8)).ok).toBe(true);

    const deep9 = new Request(`${WEB_ORIGIN}/x`, { method: "POST", body: nest(9, "1") });
    expect(await readBoundedJsonBody(deep9)).toEqual({
      ok: false,
      status: 400,
      error: "Bad Request: the request body has unsupported keys or nesting",
    });

    const deepProto = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: nest(8, '{"__proto__":1}'),
    });
    expect((await readBoundedJsonBody(deepProto)).ok).toBe(false);

    const shallowProto = new Request(`${WEB_ORIGIN}/x`, {
      method: "POST",
      body: nest(3, '{"__proto__":1}'),
    });
    expect((await readBoundedJsonBody(shallowProto)).ok).toBe(false);
  });
});

describe("exchangeLoginCode", () => {
  it("performs the server-side login without an Origin header and returns the web session", async () => {
    const store = new WebSessionStore();
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse(200, {
        sessionId: "api-session-1",
        secret: SAMPLE_API_SECRET,
        scopes: SESSION_SCOPES,
        actor: "owner",
      }),
    );
    const result = await exchangeLoginCode({ body: { code: "login-code-1" }, apiBaseUrl: API_BASE, fetchImpl, store });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      webSessionId: expect.any(String),
      scopes: SESSION_SCOPES,
      actor: "owner",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API_BASE}/sessions/login`);
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.headers).toEqual(
      expect.objectContaining({ "x-fleet-session-login": "login-code-1" }),
    );
    expect(JSON.stringify(calls[0]?.init.headers)).not.toContain("origin");
    expect(store.size).toBe(1);
  });

  it("refuses a missing or oversized code with 400 before calling the api", async () => {
    const store = new WebSessionStore();
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    expect(
      (await exchangeLoginCode({ body: {}, apiBaseUrl: API_BASE, fetchImpl, store })).status,
    ).toBe(400);
    expect(
      (await exchangeLoginCode({ body: { code: "x".repeat(129) }, apiBaseUrl: API_BASE, fetchImpl, store })).status,
    ).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("propagates a refused login code as 403 without storing a session", async () => {
    const store = new WebSessionStore();
    const { fetchImpl } = makeFetch(() =>
      jsonResponse(403, { error: "Forbidden: the web login code was refused" }),
    );
    const result = await exchangeLoginCode({ body: { code: "bad" }, apiBaseUrl: API_BASE, fetchImpl, store });
    expect(result.status).toBe(403);
    expect(store.size).toBe(0);
  });

  it("maps other login refusals and malformed answers to 502", async () => {
    const store = new WebSessionStore();
    const refused = makeFetch(() => jsonResponse(501, { error: "Not Implemented" }));
    expect(
      (await exchangeLoginCode({ body: { code: "c" }, apiBaseUrl: API_BASE, fetchImpl: refused.fetchImpl, store })).status,
    ).toBe(502);

    const malformed = makeFetch(() => textResponse(200, "not json"));
    expect(
      (await exchangeLoginCode({ body: { code: "c" }, apiBaseUrl: API_BASE, fetchImpl: malformed.fetchImpl, store })).status,
    ).toBe(502);

    const incomplete = makeFetch(() => jsonResponse(200, { sessionId: "s" }));
    expect(
      (await exchangeLoginCode({ body: { code: "c" }, apiBaseUrl: API_BASE, fetchImpl: incomplete.fetchImpl, store })).status,
    ).toBe(502);
    expect(store.size).toBe(0);
  });

  it("maps a network failure to 502 with a host-free reason", async () => {
    const store = new WebSessionStore();
    const { fetchImpl } = makeFetch(() => {
      throw new Error("fetch failed: https://secret-api-host.internal/sessions/login");
    });
    const result = await exchangeLoginCode({ body: { code: "c" }, apiBaseUrl: API_BASE, fetchImpl, store });
    expect(result).toEqual({ status: 502, body: { error: "request failed" } });
  });

  it("refuses a login when the store is full without calling the api", async () => {
    const store = new WebSessionStore();
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      await createSession(store, { code: `code-${index}` });
    }
    expect(store.size).toBe(MAX_WEB_SESSIONS);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    const result = await exchangeLoginCode({ body: { code: "code-overflow" }, apiBaseUrl: API_BASE, fetchImpl, store });
    expect(result.status).toBe(503);
    expect(calls).toHaveLength(0);
  });
});

function loginAt(
  store: WebSessionStore,
  nowMs: number,
  fetchImpl: typeof fetch,
): ReturnType<typeof exchangeLoginCode> {
  return exchangeLoginCode({ body: { code: "login-code" }, apiBaseUrl: API_BASE, fetchImpl, store, nowMs });
}

function loginSuccess(): Response {
  return jsonResponse(200, {
    sessionId: "api-session-1",
    secret: SAMPLE_API_SECRET,
    scopes: SESSION_SCOPES,
    actor: "owner",
  });
}

async function webSessionIdAt(store: WebSessionStore, nowMs: number): Promise<string> {
  const result = await loginAt(store, nowMs, makeFetch(loginSuccess).fetchImpl);
  expect(result.status).toBe(200);
  return (result.body as { webSessionId: string }).webSessionId;
}

const OVERSIZED_ANSWER = {
  status: 502,
  body: { error: "the api boundary answer exceeded the allowed size" },
};

describe("upstream answer limits", () => {
  const WRITE_LIMIT = 1_048_576;
  const UNREADABLE_WRITE = { error: "the api boundary answer was unreadable" };
  const BODY = { operationId: "append-evidence", params: { attemptId: "a1" } };

  async function writeAnsweredWith(answer: Response) {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl } = makeFetch((url) =>
      url.endsWith("/sessions/exchange")
        ? jsonResponse(200, { token: SAMPLE_BEARER, scopes: ["message"] })
        : answer,
    );
    return proxyWriteOperation({
      request: writeRequest(webSessionId, BODY),
      body: BODY,
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
  }

  /** A JSON string answer of exactly `bytes` bytes. */
  const stringAnswer = (bytes: number): string => JSON.stringify("x".repeat(bytes - 2));

  /** A stream that never ends, counting what it hands out. */
  function endlessAnswer(status: number, headers: Record<string, string> = {}) {
    const chunk = new TextEncoder().encode("upstream-marker;".repeat(4096));
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(chunk.slice());
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const response = new Response(body, { status, headers });
    return { response, cancel, pulled: () => pulls, chunkBytes: chunk.byteLength };
  }

  it("stores no session for an oversized login answer", async () => {
    const store = new WebSessionStore();
    const { fetchImpl } = makeFetch(() =>
      jsonResponse(200, {
        sessionId: "api-session-1",
        secret: SAMPLE_API_SECRET,
        scopes: SESSION_SCOPES,
        actor: "owner",
        pad: "x".repeat(65_536),
      }),
    );
    expect(await loginAt(store, 0, fetchImpl)).toEqual(OVERSIZED_ANSWER);
    expect(store.size).toBe(0);
  });

  it("returns no upstream text for an oversized write answer", async () => {
    for (const status of [200, 422]) {
      const undeclared = endlessAnswer(status);
      expect(await writeAnsweredWith(undeclared.response)).toEqual(OVERSIZED_ANSWER);
      expect(undeclared.pulled()).toBe(Math.floor(WRITE_LIMIT / undeclared.chunkBytes) + 1);
      expect(undeclared.cancel).toHaveBeenCalledTimes(1);

      const declared = endlessAnswer(status, { "content-length": String(WRITE_LIMIT + 1) });
      expect(await writeAnsweredWith(declared.response)).toEqual(OVERSIZED_ANSWER);
      expect(declared.pulled()).toBe(0);
      expect(declared.cancel).toHaveBeenCalledTimes(1);
    }
    expect(await writeAnsweredWith(textResponse(200, stringAnswer(WRITE_LIMIT + 1)))).toEqual(
      OVERSIZED_ANSWER,
    );
  });

  it("keeps the upstream status for an unreadable write answer", async () => {
    const answers = [
      "<html>upstream-marker</html>",
      "",
      '{"__proto__":{"marker":1}}',
      `${"[".repeat(9)}${"]".repeat(9)}`,
    ];
    for (const status of [200, 422]) {
      for (const text of answers) {
        expect(await writeAnsweredWith(textResponse(status, text)), text).toEqual({
          status,
          body: UNREADABLE_WRITE,
        });
      }
    }
  });

  it("keeps the upstream status for a write answer without a body", async () => {
    const answered = await writeAnsweredWith(new Response(null, { status: 204 }));
    expect(answered).toEqual({ status: 204, body: UNREADABLE_WRITE });
  });

  it("passes a large write answer within the limit through", async () => {
    const result = await writeAnsweredWith(textResponse(201, stringAnswer(WRITE_LIMIT)));
    expect(result.status).toBe(201);
    expect(result.body).toBe("x".repeat(WRITE_LIMIT - 2));
  });
});

describe("web session expiry", () => {
  it("evicts an expired web session on lookup and refuses writes with 401", async () => {
    const store = new WebSessionStore(1_000);
    const first = await webSessionIdAt(store, 5_000);
    expect(store.get(first, 5_999)).not.toBeNull();
    expect(store.get(first, 6_000)).toBeNull();
    expect(store.size).toBe(0);

    const second = await webSessionIdAt(store, 5_000);
    const { fetchImpl, calls } = mintingFetch();
    const write = (nowMs: number) =>
      proxyWriteOperation({
        request: writeRequest(second, { operationId: "append-evidence", params: { attemptId: "a1" } }),
        body: { operationId: "append-evidence", params: { attemptId: "a1" } },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
        nowMs,
      });
    // One millisecond before expiry: the clock stands still, so no time passes during the exchange.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      expect((await write(5_999)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    const callsBeforeExpiry = calls.length;
    expect(await write(6_000)).toEqual({
      status: 401,
      body: { error: "Unauthorized: the web session is not established" },
    });
    expect(calls).toHaveLength(callsBeforeExpiry);
    expect(store.size).toBe(0);
  });

  it("uses the default lifetime for a non-finite or non-positive ttl", async () => {
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const store = new WebSessionStore(ttlMs);
      const id = await webSessionIdAt(store, 0);
      expect(store.get(id, DEFAULT_WEB_SESSION_TTL_MS - 1)).not.toBeNull();
      expect(store.get(id, DEFAULT_WEB_SESSION_TTL_MS)).toBeNull();
    }
  });

  it("reclaims an expired session's slot on the next login", async () => {
    const store = new WebSessionStore(1_000);
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      await webSessionIdAt(store, 0);
    }
    expect((await loginAt(store, 999, makeFetch(loginSuccess).fetchImpl)).status).toBe(503);

    await webSessionIdAt(store, 1_000);
    expect(store.size).toBe(1);
  });
});

describe("login slot reservation", () => {
  it("reserves login slots before calling /sessions/login so concurrent overflow does not spend codes", async () => {
    const store = new WebSessionStore();
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { fetchImpl, calls } = makeFetch(async () => {
      await gate;
      return loginSuccess();
    });

    const logins = Array.from({ length: MAX_WEB_SESSIONS + 1 }, () => loginAt(store, 0, fetchImpl));
    expect(calls).toHaveLength(MAX_WEB_SESSIONS);
    answer();
    const statuses = (await Promise.all(logins)).map((result) => result.status);

    expect(statuses.filter((status) => status === 200)).toHaveLength(MAX_WEB_SESSIONS);
    expect(statuses[MAX_WEB_SESSIONS]).toBe(503);
    expect(store.size).toBe(MAX_WEB_SESSIONS);
  });

  it("releases the reserved slot after a refused, failed or thrown login", async () => {
    const store = new WebSessionStore();
    const outcomes: Array<() => Response> = [
      () => jsonResponse(403, {}),
      () => jsonResponse(502, {}),
      () => {
        throw new Error("fetch failed");
      },
    ];
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      const { fetchImpl, calls } = makeFetch(outcomes[index % outcomes.length]);
      expect((await loginAt(store, 0, fetchImpl)).status).not.toBe(200);
      expect(calls).toHaveLength(1);
    }

    await webSessionIdAt(store, 0);
    expect(store.size).toBe(1);
  });

  it("holds one slot per stored session after successful logins", async () => {
    const store = new WebSessionStore();
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      await webSessionIdAt(store, 0);
    }
    expect(store.size).toBe(MAX_WEB_SESSIONS);
  });
});

describe("logoutWebSessionOnServer", () => {
  it("removes the web session and reports removed", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const request = writeRequest(webSessionId, {});

    expect(logoutWebSessionOnServer({ request, store })).toEqual({
      status: 200,
      body: { ok: true, removed: true },
    });
    expect(store.get(webSessionId)).toBeNull();
    expect(logoutWebSessionOnServer({ request, store })).toEqual({
      status: 200,
      body: { ok: true, removed: false },
    });
  });

  it("answers 401 when the web session header is empty or cannot be read", () => {
    const store = new WebSessionStore();
    const unreadable = {
      headers: {
        get(): string {
          throw new Error("unreadable");
        },
      },
    } as unknown as Request;
    for (const request of [writeRequest("", {}), unreadable]) {
      expect(logoutWebSessionOnServer({ request, store }).status).toBe(401);
    }
  });
});

describe("proxyWriteOperation against the production map", () => {
  it("refuses operations outside the map with 403 and never calls the api", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));

    for (const registry of [undefined, WRITE_OPERATIONS]) {
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
        body: { operationId: "append-evidence", params: { attemptId: "a1" } },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry,
      });
      expect(result).toEqual({
        status: 403,
        body: { error: "Forbidden: write operation is not enabled" },
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("ignores a registry supplied inside the request body", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, {
        operationId: "append-evidence",
        registry: TEST_REGISTRY,
      }),
      body: { operationId: "append-evidence", registry: TEST_REGISTRY },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
    });
    expect(result.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});

describe("proxyWriteOperation with an injected registry", () => {
  it("refuses a missing or unknown web session with 401", async () => {
    const store = new WebSessionStore();
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    const noHeader = await proxyWriteOperation({
      request: new Request(`${WEB_ORIGIN}/api/write`, { method: "POST" }),
      body: { operationId: "append-evidence" },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(noHeader.status).toBe(401);
    const unknown = await proxyWriteOperation({
      request: writeRequest("no-such-session", { operationId: "append-evidence" }),
      body: { operationId: "append-evidence" },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(unknown.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("refuses an operation whose scope the session lacks with 403", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store, { scopes: ["read", "message"] });
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "verdict-op" }),
      body: { operationId: "verdict-op" },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(result.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("refuses invalid params with 400 before buildPath or the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    let buildPathCalls = 0;
    const registry: Readonly<Record<string, WriteOperationSpec>> = Object.freeze({
      "counting-op": {
        id: "counting-op",
        method: "POST",
        scope: "message",
        buildPath: (params) => {
          buildPathCalls += 1;
          return `/v1/attempts/${params.attemptId}`;
        },
      },
    });
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    const invalidBodies: unknown[] = [
      null,
      [],
      "text",
      5,
      { id: 123 },
      { id: null },
      { id: ["a"] },
      { id: {} },
      JSON.parse('{"__proto__":"x"}'),
    ];
    for (const params of invalidBodies) {
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId: "counting-op", params }),
        body: { operationId: "counting-op", params } as Record<string, unknown>,
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry,
      });
      expect(result.status).toBe(400);
    }
    expect(buildPathCalls).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("refuses invalid payloads with 400 before the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    for (const payload of [null, [], "text", 5, true]) {
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, {
          operationId: "append-evidence",
          params: { attemptId: "a1" },
          payload,
        }),
        body: { operationId: "append-evidence", params: { attemptId: "a1" }, payload } as Record<string, unknown>,
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      });
      expect(result.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses a null or unsafe built path with 400 before the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200, {}));
    for (const operationId of ["null-path", "unsafe-path"]) {
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId }),
        body: { operationId },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      });
      expect(result.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("mints once, caches the bearer, and forwards the write upstream", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls, authorizations } = mintingFetch();

    const first = await proxyWriteOperation({
      request: writeRequest(webSessionId, {
        operationId: "append-evidence",
        params: { attemptId: "a1" },
        payload: { text: "one" },
      }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" }, payload: { text: "one" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    const second = await proxyWriteOperation({
      request: writeRequest(webSessionId, {
        operationId: "append-evidence",
        params: { attemptId: "a2" },
        payload: { text: "two" },
      }),
      body: { operationId: "append-evidence", params: { attemptId: "a2" }, payload: { text: "two" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual({ done: true });
    const exchangeCalls = calls.filter((call) => call.url.endsWith("/sessions/exchange"));
    const upstreamCalls = calls.filter((call) => !call.url.endsWith("/sessions/exchange"));
    expect(exchangeCalls).toHaveLength(1);
    expect(upstreamCalls).toHaveLength(2);
    expect(exchangeCalls[0]?.init.redirect).toBe("error");
    expect(exchangeCalls[0]?.init.headers).toEqual(
      expect.objectContaining({ "x-fleet-session-exchange": SAMPLE_API_SECRET }),
    );
    expect(upstreamCalls[0]?.url).toBe(`${API_BASE}/v1/attempts/a1/evidence`);
    expect(upstreamCalls[1]?.url).toBe(`${API_BASE}/v1/attempts/a2/evidence`);
    expect(upstreamCalls[0]?.init.redirect).toBe("error");
    expect(authorizations).toEqual([`Bearer ${SAMPLE_BEARER}`, `Bearer ${SAMPLE_BEARER}`]);
  });

  it("makes 20 sequential writes share one mint", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = mintingFetch();
    for (let index = 0; index < 20; index += 1) {
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: `a${index}` } }),
        body: { operationId: "append-evidence", params: { attemptId: `a${index}` } },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      });
      expect(result.status).toBe(200);
    }
    expect(calls.filter((call) => call.url.endsWith("/sessions/exchange"))).toHaveLength(1);
  });

  it("makes concurrent first writes for one (session, scope) share a single mint", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    let exchangeCalls = 0;
    const authorizations: string[] = [];
    let releaseExchange!: (response: Response) => void;
    const exchangeGate = new Promise<Response>((resolve) => {
      releaseExchange = resolve;
    });
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/sessions/exchange")) {
        exchangeCalls += 1;
        return await exchangeGate;
      }
      authorizations.push(String(init?.headers && (init.headers as Record<string, unknown>).authorization));
      return jsonResponse(200, { done: true });
    }) as unknown as typeof fetch;

    const writes = Array.from({ length: 5 }, (_, index) =>
      proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: `a${index}` } }),
        body: { operationId: "append-evidence", params: { attemptId: `a${index}` } },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(exchangeCalls).toBe(1);
    releaseExchange(jsonResponse(200, { tokenId: "t", token: SAMPLE_SHARED_BEARER, scopes: ["message"], actor: "owner" }));
    const results = await Promise.all(writes);
    for (const result of results) {
      expect(result.status).toBe(200);
    }
    expect(authorizations).toEqual(Array.from({ length: 5 }, () => `Bearer ${SAMPLE_SHARED_BEARER}`));
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("evicts a dead session when the exchange answers 403", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl } = mintingFetch({ exchangeStatus: 403 });
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ sent: false });
    expect(store.get(webSessionId)).toBeNull();

    const after = makeFetch(() => jsonResponse(200, {}));
    const later = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl: after.fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(later.status).toBe(401);
    expect(after.calls).toHaveLength(0);
  });

  it("maps other exchange refusals and malformed tokens to 502", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    for (const options of [
      { exchangeStatus: 503 },
      { exchangeStatus: 200, exchangeText: "not json" },
      { exchangeStatus: 200, exchangeBody: { tokenId: "t" } },
    ]) {
      const { fetchImpl, calls } = mintingFetch(options);
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
        body: { operationId: "append-evidence", params: { attemptId: "a1" } },
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      });
      expect(result.status).toBe(502);
      expect(result.body).toMatchObject({ sent: false });
      expect(calls.filter((call) => !call.url.endsWith("/sessions/exchange"))).toHaveLength(0);
    }
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("refuses a reserved key at any depth of the exchange answer", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
        token: SAMPLE_BEARER,
        scopes: ["message"],
        [key]: 1,
      }));
    }
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
      token: SAMPLE_BEARER,
      scopes: ["message"],
      extra: { constructor: 1 },
    }));
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
      token: SAMPLE_BEARER,
      scopes: ["message"],
      list: [{ prototype: 1 }],
    }));
  });

  it("refuses scopes that are not exactly the one asked for", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const rows: unknown[] = [
      "message",
      { "0": "message", length: 1 },
      [],
      ["verdict"],
      ["message", "read"],
    ];
    for (const scopes of rows) {
      await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
        token: SAMPLE_BEARER,
        scopes,
      }));
    }
  });

  it("refuses an exchange answer without a usable token", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    for (const token of [null, 7, ""]) {
      await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
        token,
        scopes: ["message"],
      }));
    }
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, { scopes: ["message"] }));
  });

  it("refuses an unreadable exchange answer", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    // A body that never arrives.
    await expectExchangeAnswerRefused(store, webSessionId, new Response(null, { status: 200 }));
    // A body that arrives empty.
    await expectExchangeAnswerRefused(store, webSessionId, new Response("", { status: 200 }));
    // Bytes that are not valid UTF-8.
    await expectExchangeAnswerRefused(store, webSessionId, new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }));
    // Text that is not JSON.
    await expectExchangeAnswerRefused(store, webSessionId, textResponse(200, "not json"));
    // A top-level array and a top-level null.
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, ["message"]));
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, null));
    // Nesting deeper than the shared JSON bound.
    let deep: unknown = { token: SAMPLE_BEARER };
    for (let level = 0; level < 9; level += 1) {
      deep = { nested: deep };
    }
    await expectExchangeAnswerRefused(store, webSessionId, jsonResponse(200, {
      token: SAMPLE_BEARER,
      scopes: ["message"],
      deep,
    }));
    // A stream that fails while it is being read.
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"token":"${SAMPLE_BEARER}","scopes":["message"]`));
      },
      pull(controller) {
        controller.error(new Error("the answer stream failed mid-read"));
      },
    });
    await expectExchangeAnswerRefused(store, webSessionId, new Response(failing, { status: 200 }));
  });

  it("accepts an answer of 4,096 bytes and refuses one byte more", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    const exact = mintingFetch({ exchangeText: paddedExchangeAnswer(4_096) });
    const accepted = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl: exact.fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(accepted.status).toBe(200);
    expect(exact.authorizations).toEqual([`Bearer ${SAMPLE_BEARER}`]);

    await expectExchangeAnswerRefused(store, webSessionId, textResponse(200, paddedExchangeAnswer(4_097)));

    // A multibyte pad whose character count stays under the limit while its
    // byte count passes it.
    const multibyte = PADDED_ANSWER_PREFIX + "é".repeat(3_000) + PADDED_ANSWER_SUFFIX;
    expect(multibyte.length).toBeLessThan(4_096);
    await expectExchangeAnswerRefused(store, webSessionId, textResponse(200, multibyte));
  });

  it("stops reading the exchange answer once it passes the limit", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    const chunk = new Uint8Array(1_024).fill(0x78);
    let pulls = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    await expectExchangeAnswerRefused(store, webSessionId, new Response(endless, { status: 200 }));
    expect(cancelled).toBe(true);
    // The stream would keep supplying chunks forever; only the few that fit
    // under the bound were ever pulled.
    expect(pulls).toBeLessThan(10);
  });

  it("refuses an endless stream of zero-length exchange chunks without holding it open", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    let pulls = 0;
    let cancelled = false;
    const empty = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(0));
      },
      cancel() {
        cancelled = true;
      },
    });

    await expectExchangeAnswerRefused(store, webSessionId, new Response(empty, { status: 200 }));
    expect(cancelled).toBe(true);
    // Empty chunks never add bytes, so the read stops after a fixed handful
    // of them instead of pulling and retaining chunks forever.
    expect(pulls).toBeLessThan(25);
  });

  it("accepts an exchange answer with further fields", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, authorizations } = mintingFetch({
      exchangeBody: {
        tokenId: "token-id-9",
        token: SAMPLE_BEARER,
        scopes: ["message"],
        actor: "owner",
        futureField: { notes: ["kept", "verbatim"] },
      },
    });
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(result.status).toBe(200);
    expect(authorizations).toEqual([`Bearer ${SAMPLE_BEARER}`]);
  });

  it("evicts the session and token when upstream answers 401 for a cached bearer", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const healthy = mintingFetch();
    const first = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl: healthy.fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(first.status).toBe(200);

    const dead = mintingFetch({ upstreamStatus: 401 });
    const second = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl: dead.fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(second.status).toBe(401);
    // The write left the proxy, so nothing may claim otherwise.
    expect(second.body).not.toHaveProperty("sent");
    expect(store.get(webSessionId)).toBeNull();

    const after = makeFetch(() => jsonResponse(200, {}));
    const third = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl: after.fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(third.status).toBe(401);
    expect(after.calls).toHaveLength(0);
  });

  it("maps an upstream redirect rejection to 502 with a host-free reason", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.endsWith("/sessions/exchange")) {
        return jsonResponse(200, { token: SAMPLE_BEARER, scopes: ["message"] });
      }
      throw new TypeError("Failed to fetch");
    });
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(result).toEqual({ status: 502, body: { error: "Failed to fetch" } });
    expect(result.body).not.toHaveProperty("sent");
    expect(calls).toHaveLength(2);
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("drops an own sent field from a relayed answer object and nothing else", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const body = { operationId: "append-evidence", params: { attemptId: "a1" } };
    for (const [upstreamBody, relayed] of [
      [{ sent: false, error: "nope" }, { error: "nope" }],
      [{ sent: true, result: { sent: false } }, { result: { sent: false } }],
      [[{ sent: false }], [{ sent: false }]],
      ["sent", "sent"],
    ]) {
      const { fetchImpl } = mintingFetch({ upstreamStatus: 422, upstreamBody });
      const result = await proxyWriteOperation({
        request: writeRequest(webSessionId, body),
        body,
        apiBaseUrl: API_BASE,
        fetchImpl,
        store,
        registry: TEST_REGISTRY,
      });
      expect(result).toStrictEqual({ status: 422, body: relayed });
    }
  });

  it("forwards the upstream status and body verbatim", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl } = mintingFetch({ upstreamStatus: 422, upstreamBody: { error: "nope" } });
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(result).toEqual({ status: 422, body: { error: "nope" } });
  });
});

describe("proxyWriteOperation upstream answer status and body", () => {
  const BODY = { operationId: "append-evidence", params: { attemptId: "a1" } };
  const FIXED_SERVER_ERROR = { error: "the api boundary failed the request" };
  const UNREADABLE_ANSWER = { error: "the api boundary answer was unreadable" };
  const OVERSIZED_ANSWER = { error: "the api boundary answer exceeded the allowed size" };
  const SERVER_MARKER = "upstream-diagnostic-marker";

  /** A stream that counts pulls and cancels, for proving whether a body was read. */
  function unreadBody(status: number, headers: Record<string, string> = {}, bytes = 65_536) {
    const chunk = new TextEncoder().encode("u".repeat(bytes));
    const cancel = vi.fn();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(chunk.slice());
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    return { response: new Response(stream, { status, headers }), cancel, pulled: () => pulls };
  }

  async function writeWith(answer: Response) {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = makeFetch((url) =>
      url.endsWith("/sessions/exchange")
        ? jsonResponse(200, { token: SAMPLE_BEARER, scopes: ["message"] })
        : answer,
    );
    const result = await proxyWriteOperation({
      request: writeRequest(webSessionId, BODY),
      body: BODY,
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    return { result, store, webSessionId, calls };
  }

  it("answers a fixed body for a server error", async () => {
    const serverCases: Array<{ status: number; answer: Response }> = [
      { status: 500, answer: jsonResponse(500, { error: SERVER_MARKER, sent: false, extra: "detail" }) },
      { status: 502, answer: textResponse(502, `<html>${SERVER_MARKER}</html>`) },
      {
        status: 503,
        answer: textResponse(503, `{"__proto__":{"marker":"${SERVER_MARKER}"},"unknown":true}`),
      },
      { status: 504, answer: jsonResponse(504, SERVER_MARKER) },
      {
        status: 505,
        answer: textResponse(505, `{"constructor":{"marker":"${SERVER_MARKER}"}}`),
      },
      {
        status: 506,
        answer: textResponse(506, `{"prototype":{"marker":"${SERVER_MARKER}"}}`),
      },
      { status: 507, answer: jsonResponse(507, [SERVER_MARKER]) },
      { status: 599, answer: jsonResponse(599, { "0": "a", length: 1 }) },
    ];
    for (const { status, answer } of serverCases) {
      const { result, store, webSessionId, calls } = await writeWith(answer);
      expect(result).toStrictEqual({ status, body: FIXED_SERVER_ERROR });
      expect(JSON.stringify(result)).not.toContain(SERVER_MARKER);
      expect(result.body).not.toHaveProperty("sent");
      expect(store.get(webSessionId)).not.toBeNull();
      expect(calls.filter((call) => !call.url.endsWith("/sessions/exchange"))).toHaveLength(1);
    }

    const declared = unreadBody(503, { "content-length": "2000000" });
    expect((await writeWith(declared.response)).result).toStrictEqual({
      status: 503,
      body: FIXED_SERVER_ERROR,
    });
    expect(declared.pulled()).toBe(0);
    expect(declared.cancel).toHaveBeenCalledTimes(1);

    const endless = unreadBody(500);
    expect((await writeWith(endless.response)).result).toStrictEqual({
      status: 500,
      body: FIXED_SERVER_ERROR,
    });
    expect(endless.pulled()).toBe(0);
    expect(endless.cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps the refusal body of a client error", async () => {
    const clientCases: Array<{ status: number; body: unknown; expected: unknown }> = [
      {
        status: 400,
        body: { error: "bad params", detail: "attemptId" },
        expected: { error: "bad params", detail: "attemptId" },
      },
      { status: 403, body: { error: "forbidden", sent: false }, expected: { error: "forbidden" } },
      {
        status: 422,
        body: { error: "conflict", code: "STALE_HEAD", extra: ["one", "two"] },
        expected: { error: "conflict", code: "STALE_HEAD", extra: ["one", "two"] },
      },
      { status: 429, body: ["slow down", 1], expected: ["slow down", 1] },
      { status: 422, body: null, expected: null },
      { status: 422, body: "refused", expected: "refused" },
      { status: 422, body: 42, expected: 42 },
      { status: 422, body: false, expected: false },
      { status: 422, body: { "0": "a", length: 1 }, expected: { "0": "a", length: 1 } },
      { status: 422, body: { unknownKey: null }, expected: { unknownKey: null } },
    ];
    for (const { status, body, expected } of clientCases) {
      const { result } = await writeWith(jsonResponse(status, body));
      expect(result).toStrictEqual({ status, body: expected });
      expect(result.body).not.toEqual(FIXED_SERVER_ERROR);
    }
  });

  it("keeps the existing unreadable and oversized results below 500", async () => {
    for (const status of [400, 422]) {
      for (const text of [
        "<html>upstream-marker</html>",
        "",
        '{"__proto__":{"marker":1}}',
        '{"constructor":{"marker":1}}',
        '{"prototype":{"marker":1}}',
        `${"[".repeat(9)}${"]".repeat(9)}`,
      ]) {
        expect((await writeWith(textResponse(status, text))).result).toStrictEqual({
          status,
          body: UNREADABLE_ANSWER,
        });
      }
      expect((await writeWith(new Response(null, { status }))).result).toStrictEqual({
        status,
        body: UNREADABLE_ANSWER,
      });
      expect((await writeWith(textResponse(status, JSON.stringify("x".repeat(1_048_576 - 1))))).result)
        .toStrictEqual({ status: 502, body: OVERSIZED_ANSWER });
    }

    const declared = unreadBody(422, { "content-length": "2000000" });
    expect((await writeWith(declared.response)).result).toStrictEqual({
      status: 502,
      body: OVERSIZED_ANSWER,
    });
    expect(declared.pulled()).toBe(0);
    expect(declared.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("proxyWriteOperation after the token exchange", () => {
  const body = { operationId: "append-evidence", params: { attemptId: "a1" } };
  const notEstablished = { status: 401, body: { error: "Unauthorized: the web session is not established" } };

  /** A fetch whose token exchange first runs `during`, so the store can change while it is pending. */
  function exchangeThat(during: () => void): { fetchImpl: typeof fetch; calls: FetchCall[] } {
    return makeFetch((url) => {
      if (!url.endsWith("/sessions/exchange")) {
        return jsonResponse(200, { done: true });
      }
      during();
      return jsonResponse(200, { token: SAMPLE_BEARER, scopes: ["message"] });
    });
  }

  function write(store: WebSessionStore, webSessionId: string, fetchImpl: typeof fetch, nowMs?: number) {
    return proxyWriteOperation({
      request: writeRequest(webSessionId, body),
      body,
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
      nowMs,
    });
  }

  it("forwards no write for a session logged out during the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = exchangeThat(() => {
      logoutWebSessionOnServer({ request: writeRequest(webSessionId, {}), store });
    });
    expect(await write(store, webSessionId, fetchImpl)).toEqual(notEstablished);
    expect(calls.map((call) => call.url)).toEqual([`${API_BASE}/sessions/exchange`]);
    expect(store.size).toBe(0);
  });

  it.each([
    { label: "with no passed time", passTime: false },
    { label: "with a passed time", passTime: true },
  ])("forwards no write for a session that expires during the exchange, $label", async ({ passTime }) => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const startMs = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startMs);
    try {
      const { fetchImpl, calls } = exchangeThat(() => {
        clock.mockReturnValue(startMs + DEFAULT_WEB_SESSION_TTL_MS);
      });
      expect(await write(store, webSessionId, fetchImpl, passTime ? startMs : undefined)).toEqual(notEstablished);
      expect(calls.map((call) => call.url)).toEqual([`${API_BASE}/sessions/exchange`]);
      expect(store.size).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("forwards no write when the stored session is another one", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const first = store.get(webSessionId);
    if (first === null) {
      throw new Error("test session setup failed");
    }
    const other = { ...first, mintedTokens: new Map(), inFlightMints: new Map() };
    const { fetchImpl, calls } = exchangeThat(() => {
      store.delete(webSessionId);
      store.set(other);
    });
    expect(await write(store, webSessionId, fetchImpl)).toEqual(notEstablished);
    expect(calls.map((call) => call.url)).toEqual([`${API_BASE}/sessions/exchange`]);
    expect(store.get(webSessionId)).toBe(other);
  });

  it("forwards the write when the session is still live after the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const startMs = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startMs);
    try {
      const { fetchImpl, calls } = exchangeThat(() => {
        clock.mockReturnValue(startMs + 1_000);
      });
      expect(await write(store, webSessionId, fetchImpl, startMs)).toEqual({ status: 200, body: { done: true } });
      expect(calls.map((call) => call.url)).toEqual([
        `${API_BASE}/sessions/exchange`,
        `${API_BASE}/v1/attempts/a1/evidence`,
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("mintScopedSessionToken", () => {
  interface ScopedExchangeOptions {
    status?: number;
    answer?: () => Response;
  }

  /** An exchange that answers for the scope it was asked for, unless `answer` overrides it. */
  function scopedExchange(options: ScopedExchangeOptions = {}): {
    fetchImpl: typeof fetch;
    calls: FetchCall[];
  } {
    const { fetchImpl, calls } = makeFetch((url, init) => {
      if (!url.endsWith("/sessions/exchange")) {
        return jsonResponse(200, { done: true });
      }
      if (options.answer !== undefined) {
        return options.answer();
      }
      const requested = JSON.parse(String(init.body)) as { scopes: string[] };
      const scope = requested.scopes[0] ?? "read";
      return jsonResponse(options.status ?? 200, {
        tokenId: `token-id-${scope}`,
        token: scopedBearer(scope),
        scopes: [scope],
        actor: "owner",
      });
    });
    return { fetchImpl, calls };
  }

  async function mint(
    store: WebSessionStore,
    webSessionId: string,
    fetchImpl: typeof fetch,
    scope: "read" | "tail" = "tail",
    nowMs?: number,
  ): ReturnType<typeof mintScopedSessionToken> {
    return await mintScopedSessionToken({
      webSessionId,
      scope,
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      nowMs,
    });
  }

  it("asks nothing for an unknown or expired session", async () => {
    const store = new WebSessionStore();
    const unknown = scopedExchange();
    expect(await mint(store, "no-such-session", unknown.fetchImpl)).toEqual({ outcome: "unauthenticated" });
    expect(unknown.calls).toHaveLength(0);

    const webSessionId = await createSession(store);
    const live = scopedExchange();
    expect(await mint(store, webSessionId, live.fetchImpl)).toEqual({ outcome: "minted", token: scopedBearer("tail") });

    // A scope that is not cached yet, so a missed expiry check would show as a request.
    const expired = scopedExchange();
    expect(
      await mint(store, webSessionId, expired.fetchImpl, "read", Date.now() + DEFAULT_WEB_SESSION_TTL_MS),
    ).toEqual({ outcome: "unauthenticated" });
    expect(expired.calls).toHaveLength(0);
  });

  it("asks nothing for a scope the session lacks", async () => {
    const store = new WebSessionStore();
    const readOnly = await createSession(store, { scopes: ["read"] });
    const lacking = scopedExchange();
    expect(await mint(store, readOnly, lacking.fetchImpl, "tail")).toEqual({ outcome: "unauthenticated" });
    expect(lacking.calls).toHaveLength(0);
    expect(store.get(readOnly)).not.toBeNull();
    // The same session still mints the scope it does hold.
    expect(await mint(store, readOnly, lacking.fetchImpl, "read")).toEqual({ outcome: "minted", token: scopedBearer("read") });

    // This session holds `message`, so only the read/tail check can refuse it.
    const allScopes = await createSession(store, { code: "login-code-2" });
    const invalid = scopedExchange();
    expect(
      await mint(store, allScopes, invalid.fetchImpl, "message" as unknown as "read" | "tail"),
    ).toEqual({ outcome: "unauthenticated" });
    expect(invalid.calls).toHaveLength(0);
    expect(store.get(allScopes)).not.toBeNull();
    expect(await mint(store, allScopes, invalid.fetchImpl, "tail")).toEqual({ outcome: "minted", token: scopedBearer("tail") });
  });

  it("drops a dead session", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const dead = scopedExchange({ status: 403 });
    expect(await mint(store, webSessionId, dead.fetchImpl)).toEqual({ outcome: "unauthenticated" });
    expect(store.get(webSessionId)).toBeNull();

    const after = scopedExchange();
    expect(await mint(store, webSessionId, after.fetchImpl)).toEqual({ outcome: "unauthenticated" });
    expect(after.calls).toHaveLength(0);
  });

  it("caches nothing when the exchange fails", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    const thrown = makeFetch(() => {
      throw new Error("fetch failed");
    });
    expect(await mint(store, webSessionId, thrown.fetchImpl)).toEqual({ outcome: "unavailable" });

    const refused = scopedExchange({ status: 503 });
    expect(await mint(store, webSessionId, refused.fetchImpl)).toEqual({ outcome: "unavailable" });

    const unreadable = scopedExchange({ answer: () => textResponse(200, "not json") });
    expect(await mint(store, webSessionId, unreadable.fetchImpl)).toEqual({ outcome: "unavailable" });
    expect(store.get(webSessionId)).not.toBeNull();

    const healthy = scopedExchange();
    expect(await mint(store, webSessionId, healthy.fetchImpl)).toEqual({ outcome: "minted", token: scopedBearer("tail") });
    expect(healthy.calls).toHaveLength(1);
  });

  it("applies the exchange answer check to scoped mints", async () => {
    const oversizedMultibyte = JSON.stringify({ pad: "é".repeat(2_100), token: "t", scopes: ["read"] });
    const rows: ReadonlyArray<{ name: string; answer: () => Response }> = [
      { name: "a multibyte body over the byte bound", answer: () => textResponse(200, oversizedMultibyte) },
      { name: "a body that does not parse", answer: () => textResponse(200, "not json") },
      { name: "a body that is not an object", answer: () => textResponse(200, "[1, 2]") },
      { name: "a missing token", answer: () => jsonResponse(200, { scopes: ["read"] }) },
      { name: "a null token", answer: () => jsonResponse(200, { token: null, scopes: ["read"] }) },
      { name: "a token of a wrong type", answer: () => jsonResponse(200, { token: 5, scopes: ["read"] }) },
      { name: "scopes that is not an array", answer: () => jsonResponse(200, { token: "t", scopes: "read" }) },
      {
        name: "an array-like scopes",
        answer: () => jsonResponse(200, { token: "t", scopes: { "0": "read", length: 1 } }),
      },
      { name: "scopes that names another scope", answer: () => jsonResponse(200, { token: "t", scopes: ["tail"] }) },
      {
        name: "the reserved key __proto__",
        answer: () => textResponse(200, '{"__proto__":{"x":1},"token":"t","scopes":["read"]}'),
      },
      {
        name: "the reserved key constructor",
        answer: () => textResponse(200, '{"constructor":1,"token":"t","scopes":["read"]}'),
      },
      {
        name: "the reserved key prototype",
        answer: () => textResponse(200, '{"prototype":1,"token":"t","scopes":["read"]}'),
      },
      {
        name: "a reserved key in a nested object",
        answer: () => jsonResponse(200, { token: "t", scopes: ["read"], extra: { constructor: 1 } }),
      },
    ];

    for (const row of rows) {
      const store = new WebSessionStore();
      const webSessionId = await createSession(store);
      const { fetchImpl } = scopedExchange({ answer: row.answer });
      expect(await mint(store, webSessionId, fetchImpl, "read"), row.name).toEqual({ outcome: "unavailable" });
      expect(store.get(webSessionId), row.name).not.toBeNull();

      const healthy = scopedExchange();
      expect(await mint(store, webSessionId, healthy.fetchImpl, "read"), row.name).toEqual({
        outcome: "minted",
        token: scopedBearer("read"),
      });
    }
  });

  it("mints one token per scope and asks for that scope only", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = scopedExchange();

    const tail = await mint(store, webSessionId, fetchImpl, "tail");
    const read = await mint(store, webSessionId, fetchImpl, "read");
    expect(tail).toEqual({ outcome: "minted", token: scopedBearer("tail") });
    expect(read).toEqual({ outcome: "minted", token: scopedBearer("read") });
    expect(read).not.toEqual(tail);

    const exchangeCalls = calls.filter((call) => call.url.endsWith("/sessions/exchange"));
    expect(exchangeCalls.map((call) => call.init.body)).toEqual(['{"scopes":["tail"]}', '{"scopes":["read"]}']);
    expect(exchangeCalls[0]?.init.redirect).toBe("error");
    expect(exchangeCalls[0]?.init.headers).toEqual(
      expect.objectContaining({ "x-fleet-session-exchange": SAMPLE_API_SECRET }),
    );

    expect(await mint(store, webSessionId, fetchImpl, "tail")).toEqual({ outcome: "minted", token: scopedBearer("tail") });
    expect(await mint(store, webSessionId, fetchImpl, "read")).toEqual({ outcome: "minted", token: scopedBearer("read") });
    expect(calls).toHaveLength(2);
  });

  it("mints once for concurrent callers", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    let exchangeCalls = 0;
    let releaseExchange!: (response: Response) => void;
    const exchangeGate = new Promise<Response>((resolve) => {
      releaseExchange = resolve;
    });
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.endsWith("/sessions/exchange")) {
        exchangeCalls += 1;
        return exchangeGate;
      }
      return jsonResponse(200, { done: true });
    });

    const mints = Array.from({ length: 2 }, () => mint(store, webSessionId, fetchImpl));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(exchangeCalls).toBe(1);
    releaseExchange(jsonResponse(200, { tokenId: "t", token: SAMPLE_SHARED_BEARER, scopes: ["tail"], actor: "owner" }));
    const results = await Promise.all(mints);
    for (const result of results) {
      expect(result).toEqual({ outcome: "minted", token: SAMPLE_SHARED_BEARER });
    }
    expect(calls).toHaveLength(1);
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it.each([
    { label: "with no passed time", passTime: false },
    { label: "with a passed time", passTime: true },
  ])("returns no token for a session that expires during the exchange, $label", async ({ passTime }) => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const startMs = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startMs);
    try {
      const { fetchImpl, calls } = scopedExchange({
        answer: () => {
          clock.mockReturnValue(startMs + DEFAULT_WEB_SESSION_TTL_MS);
          return jsonResponse(200, { token: SAMPLE_LATE_BEARER, scopes: ["tail"] });
        },
      });
      const result = await mint(store, webSessionId, fetchImpl, "tail", passTime ? startMs : undefined);
      expect(result).toEqual({ outcome: "unauthenticated" });
      expect(calls).toHaveLength(1);
      expect(store.size).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("returns no token for a session logged out during the exchange", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    let releaseExchange!: (response: Response) => void;
    const exchangeGate = new Promise<Response>((resolve) => {
      releaseExchange = resolve;
    });
    const { fetchImpl } = makeFetch((url) =>
      url.endsWith("/sessions/exchange") ? exchangeGate : jsonResponse(200, {}),
    );

    const pending = mint(store, webSessionId, fetchImpl);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(logoutWebSessionOnServer({ request: writeRequest(webSessionId, {}), store })).toEqual({
      status: 200,
      body: { ok: true, removed: true },
    });
    releaseExchange(jsonResponse(200, { tokenId: "t", token: SAMPLE_LATE_BEARER, scopes: ["tail"], actor: "owner" }));
    expect(await pending).toEqual({ outcome: "unauthenticated" });
    expect(store.get(webSessionId)).toBeNull();
  });
});

describe("the default globalThis store", () => {
  beforeEach(() => {
    resetWebSessionStoreForTests();
  });

  it("is shared across accesses and resettable", () => {
    expect(getDefaultWebSessionStore()).toBe(getDefaultWebSessionStore());
    expect(getDefaultWebSessionStore().size).toBe(0);
  });

  it("fills to 16, refuses the 17th login, and admits a new login after eviction", async () => {
    const store = getDefaultWebSessionStore();
    const ids: string[] = [];
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      ids.push(await createSession(store, { code: `code-${index}` }));
    }
    expect(store.size).toBe(MAX_WEB_SESSIONS);
    expect(store.get(ids[0])).not.toBeNull();

    const { fetchImpl: overflowFetch } = makeFetch(() => jsonResponse(200, {}));
    const overflow = await exchangeLoginCode({
      body: { code: "code-overflow" },
      apiBaseUrl: API_BASE,
      fetchImpl: overflowFetch,
      store,
    });
    expect(overflow.status).toBe(503);

    const { fetchImpl } = mintingFetch({ exchangeStatus: 403 });
    const eviction = await proxyWriteOperation({
      request: writeRequest(ids[0], { operationId: "append-evidence", params: { attemptId: "a1" } }),
      body: { operationId: "append-evidence", params: { attemptId: "a1" } },
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
      registry: TEST_REGISTRY,
    });
    expect(eviction.status).toBe(403);
    expect(store.get(ids[0])).toBeNull();

    const retry = await createSession(store, { code: "code-retry" });
    expect(store.get(retry)).not.toBeNull();
    expect(store.size).toBe(MAX_WEB_SESSIONS);
  });
});

describe("upstream time limits", () => {
  /** Short, for a call that is meant to run out; the other limit keeps its default. */
  const LIMIT_MS = 100;
  const BODY = { operationId: "append-evidence", params: { attemptId: "a1" } };
  const LOGIN_LATE = {
    status: 504,
    body: { error: "the api boundary did not answer the web login in time; the login code may be spent" },
  };
  const EXCHANGE_LATE = {
    status: 504,
    body: { error: "the api boundary did not answer the token exchange in time", sent: false },
  };
  const WRITE_LATE = {
    status: 504,
    body: { error: "the api boundary did not answer in time; the action may have been carried out or may still be going on" },
  };

  type Kind = "login" | "exchange" | "write";
  type Answer = (response: ServerResponse) => void;

  const silent: Answer = () => {};
  /** Headers, then a body that drips and never ends. */
  const unfinished =
    (status = 200): Answer =>
    (response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.write('{"pad":"');
      const drip = setInterval(() => response.write("x"), 10);
      response.on("close", () => clearInterval(drip));
    };
  const finished =
    (status: number, body: unknown): Answer =>
    (response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
  const token = finished(200, { token: SAMPLE_BEARER, scopes: ["message"] });
  const login = finished(200, {
    sessionId: "api-session-1",
    secret: SAMPLE_API_SECRET,
    scopes: SESSION_SCOPES,
    actor: "owner",
  });

  const servers: Server[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  /** A loopback API; `closed` settles when an answer or its connection has closed. */
  async function upstream(answers: Partial<Record<Kind, Answer>>) {
    const seen: Record<Kind, number> = { login: 0, exchange: 0, write: 0 };
    const closed: Promise<unknown>[] = [];
    const server = createServer((request, response) => {
      const kind: Kind =
        request.url === "/sessions/login" ? "login" : request.url === "/sessions/exchange" ? "exchange" : "write";
      seen[kind] += 1;
      closed.push(new Promise((resolve) => response.on("close", resolve)));
      (answers[kind] ?? silent)(response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const apiBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { apiBaseUrl, answers, seen, closed };
  }

  async function sessionIn(store = new WebSessionStore()) {
    return { store, webSessionId: await createSession(store) };
  }

  function write(
    session: { store: WebSessionStore; webSessionId: string },
    apiBaseUrl: string,
    extra: { limits?: { sessionMs?: number; writeMs?: number }; fetchImpl?: typeof fetch } = {},
  ) {
    return proxyWriteOperation({
      request: writeRequest(session.webSessionId, BODY),
      body: BODY,
      apiBaseUrl,
      store: session.store,
      registry: TEST_REGISTRY,
      ...extra,
    });
  }

  function logIn(store: WebSessionStore, apiBaseUrl: string, sessionMs?: number) {
    return exchangeLoginCode({ body: { code: "c" }, apiBaseUrl, store, limits: { sessionMs } });
  }

  /** Headers and the start of a body, then nothing. */
  const stalled: Answer = (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"pad":"');
  };

  // Memory is collected throughout: a limit must hold without luck.
  it.each([
    ["no headers", silent],
    ["a stalled body", stalled],
    ["an endless body", unfinished()],
  ])("ends each call that gets %s and closes the connection", async (_name, answer) => {
    setFlagsFromString("--expose-gc");
    const collecting = setInterval(runInNewContext("gc") as () => void, 10);
    try {
      const late = await upstream({ login: answer, exchange: answer, write: answer });
      const store = new WebSessionStore();
      expect(await logIn(store, late.apiBaseUrl, 300)).toEqual(LOGIN_LATE);
      expect(store.size).toBe(0);

      const session = await sessionIn(store);
      expect(await write(session, late.apiBaseUrl, { limits: { sessionMs: 300 } })).toEqual(EXCHANGE_LATE);
      late.answers.exchange = token;
      expect(await write(session, late.apiBaseUrl, { limits: { writeMs: 300 } })).toEqual(WRITE_LATE);
      expect(late.seen).toEqual({ login: 1, exchange: 2, write: 1 });
      await Promise.all(late.closed);
    } finally {
      clearInterval(collecting);
    }
  });

  it("reads a connection cut after a complete JSON text as unreadable", async () => {
    const cut: Answer = (response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"done":true}', () => response.destroy());
    };
    const { apiBaseUrl } = await upstream({ exchange: token, write: cut });
    expect(await write(await sessionIn(), apiBaseUrl)).toEqual({
      status: 200,
      body: { error: "the api boundary answer was unreadable" },
    });
  });

  it("ends a body whose limit had passed before it was read", async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      await new Promise((resolve) => (init!.signal!.onabort = resolve));
      return new Response(new ReadableStream());
    };
    expect(await write(await sessionIn(), API_BASE, { fetchImpl, limits: { sessionMs: 10 } })).toEqual(EXCHANGE_LATE);
  });

  it("stops listening to a limit once the body is read or has failed", async () => {
    const failing = () =>
      new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("cut")) }));
    const cancelled = () => new Response("{}", { headers: { "content-length": "2000000" } });
    for (const answer of [() => jsonResponse(200, { done: true }), failing, cancelled]) {
      const signals: AbortSignal[] = [];
      const minting = mintingFetch();
      const fetchImpl: typeof fetch = async (input, init) => {
        signals.push(init!.signal!);
        return String(input).endsWith("/sessions/exchange") ? minting.fetchImpl(input, init) : answer();
      };
      const session = await sessionIn();
      await write(session, API_BASE, { fetchImpl });
      expect(signals.map((signal) => getEventListeners(signal, "abort"))).toEqual([[], []]);
    }
  });

  it("frees the slot of every login that ran out of time", async () => {
    const late = await upstream({});
    const store = new WebSessionStore();
    const results = await Promise.all(
      Array.from({ length: MAX_WEB_SESSIONS }, () => logIn(store, late.apiBaseUrl, LIMIT_MS)),
    );
    expect(results).toEqual(Array.from({ length: MAX_WEB_SESSIONS }, () => LOGIN_LATE));
    for (let index = 0; index < MAX_WEB_SESSIONS; index += 1) {
      await createSession(store);
    }
    expect(store.size).toBe(MAX_WEB_SESSIONS);
  });

  it("gives every waiting write the late exchange and asks again for the next one", async () => {
    const api = await upstream({ write: finished(200, { done: true }) });
    const session = await sessionIn();
    const limits = { sessionMs: LIMIT_MS };
    const waiting = [write(session, api.apiBaseUrl, { limits }), write(session, api.apiBaseUrl, { limits })];
    expect(await Promise.all(waiting)).toEqual([EXCHANGE_LATE, EXCHANGE_LATE]);
    expect(api.seen).toEqual({ login: 0, exchange: 1, write: 0 });

    api.answers.exchange = token;
    expect(await write(session, api.apiBaseUrl)).toEqual({ status: 200, body: { done: true } });
    expect(api.seen).toEqual({ login: 0, exchange: 2, write: 1 });
  });

  it("answers unavailable for a relay token whose exchange ran out of time", async () => {
    const late = await upstream({});
    const session = await sessionIn();
    const minted = await mintScopedSessionToken({
      ...session,
      scope: "read",
      apiBaseUrl: late.apiBaseUrl,
      limits: { sessionMs: LIMIT_MS },
    });
    expect(minted).toEqual({ outcome: "unavailable" });
    await Promise.all(late.closed);
  });

  it("reads late answers as unsent for the exchange and unknown for the write", async () => {
    const api = await upstream({});
    const session = await sessionIn();
    const outcomeOf = async (limits: { sessionMs?: number; writeMs?: number }) => {
      const result = await write(session, api.apiBaseUrl, { limits });
      return parseActionResponse("stop", result.status, JSON.parse(JSON.stringify(result.body)));
    };

    expect(await outcomeOf({ sessionMs: LIMIT_MS })).toEqual({ status: "error", reason: EXCHANGE_LATE.body.error });
    api.answers.exchange = token;
    expect(await outcomeOf({ writeMs: LIMIT_MS })).toEqual({ status: "unknown", reason: WRITE_LATE.body.error });
  });

  const refusals = (
    [
      ["a refused login", "login", 403, 403, { error: "Forbidden: the web login code was refused" }],
      ["a failed login", "login", 500, 502, { error: "the api boundary refused the web login" }],
      ["a refused exchange", "exchange", 403, 403, { error: "Forbidden: the web session is no longer alive", sent: false }],
      ["a failed exchange", "exchange", 500, 502, { error: "the api boundary refused the token exchange", sent: false }],
      ["a write with a dead token", "write", 401, 401, { error: "Unauthorized: the api boundary refused the session token" }],
    ] as const
  ).map(([name, at, status, answered, body]) => ({ name, at, status, result: { status: answered, body } }));

  async function refusedAt(at: Kind, apiBaseUrl: string, fetchImpl?: typeof fetch) {
    if (at === "login") {
      return exchangeLoginCode({ body: { code: "c" }, apiBaseUrl, store: new WebSessionStore(), fetchImpl });
    }
    return write(await sessionIn(), apiBaseUrl, { fetchImpl });
  }

  it.each(refusals)("closes the unread answer of $name", async ({ at, status, result }) => {
    for (const answer of [unfinished(status), finished(status, { error: "no" })]) {
      const api = await upstream({ exchange: token, [at]: answer });
      expect(await refusedAt(at, api.apiBaseUrl)).toEqual(result);
      if (api.seen[at] !== 1) {
        throw new Error("the refusing call was not made exactly once");
      }
      // The refusing call is the last one made.
      await api.closed.at(-1);
    }
  });

  const badCancels: ReadonlyArray<[string, () => Promise<void>]> = [
    [
      "throws",
      () => {
        throw new Error("cancel");
      },
    ],
    ["rejects", () => Promise.reject(new Error("cancel"))],
    ["never settles", () => new Promise<void>(() => {})],
  ];

  it.each(badCancels)("gives the same answers when a cancel %s", async (_name, cancel) => {
    for (const { at, status, result } of refusals) {
      const unread = { status, ok: false, body: { cancel } } as unknown as Response;
      const { fetchImpl } = makeFetch((url) =>
        at === "write" && url.endsWith("/sessions/exchange")
          ? jsonResponse(200, { token: SAMPLE_BEARER, scopes: ["message"] })
          : unread,
      );
      expect(await refusedAt(at, API_BASE, fetchImpl)).toEqual(result);
    }
    // An exchange answer over the byte bound, then one of empty chunks only.
    for (const bytes of [8_192, 0]) {
      const stream = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(bytes)),
        cancel,
      });
      const { fetchImpl } = makeFetch(() => new Response(stream));
      expect(await write(await sessionIn(), API_BASE, { fetchImpl })).toEqual({
        status: 502,
        body: { error: "the api boundary token exchange answer was unreadable", sent: false },
      });
    }
  });

  it("keeps an answer read within the limit after the limit has passed", async () => {
    const api = await upstream({ login, exchange: token, write: finished(200, { done: true }) });
    const signals: AbortSignal[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      signals.push(init?.signal as AbortSignal);
      return fetch(input, init);
    };
    const store = new WebSessionStore();
    const limits = { sessionMs: 1_000, writeMs: 1_000 };
    const loggedIn = await exchangeLoginCode({ body: { code: "c" }, apiBaseUrl: api.apiBaseUrl, store, fetchImpl, limits });
    const { webSessionId } = loggedIn.body as { webSessionId: string };
    const written = await write({ store, webSessionId }, api.apiBaseUrl, { fetchImpl, limits });

    expect(signals).toHaveLength(3);
    await Promise.all(
      signals.map((signal) => new Promise((resolve) => (signal.aborted ? resolve(null) : (signal.onabort = resolve)))),
    );
    expect(loggedIn.status).toBe(200);
    expect(written).toEqual({ status: 200, body: { done: true } });
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("gives login and exchange ten seconds and a write 130", async () => {
    const asked = vi.spyOn(AbortSignal, "timeout");
    const session = await sessionIn();
    await write(session, API_BASE, { fetchImpl: mintingFetch().fetchImpl });
    expect(asked.mock.calls).toEqual([[10_000], [10_000], [130_000]]);
    asked.mockRestore();
  });
});

describe("the browser's limit against the proxy's", () => {
  it("waits longer than the proxy for every attempt write", () => {
    for (const limit of Object.values(WRITE_LIMIT_MS)) {
      expect(limit).toBeGreaterThan(SESSION_CALL_LIMIT_MS + WRITE_CALL_LIMIT_MS);
    }
  });
});

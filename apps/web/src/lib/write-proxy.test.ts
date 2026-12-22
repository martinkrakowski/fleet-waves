/**
 * Unit tests for the server-side write proxy (UI-T6b).
 *
 * Every test injects its own `WebSessionStore` and `fetch` implementation, so
 * nothing here touches the network or leaks between tests. The default
 * `globalThis` store is reset around the store-persistence tests.
 */

import { beforeEach, describe, expect, it } from "vitest";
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
  verifySameOriginRequest,
} from "./write-proxy";
import { WRITE_OPERATIONS, type WriteOperationSpec } from "./write-operations";

const API_BASE = "http://127.0.0.1:8090";
const WEB_ORIGIN = "http://localhost:3000";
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
      secret: "api-secret-1",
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
      if (options.exchangeText !== undefined) {
        return textResponse(options.exchangeStatus ?? 200, options.exchangeText);
      }
      return jsonResponse(options.exchangeStatus ?? 200, options.exchangeBody ?? {
        tokenId: "token-id-1",
        token: "bearer-token-1",
        scopes: ["message"],
        actor: "owner",
      });
    }
    authorizations.push(String((init.headers as Record<string, unknown> | undefined)?.authorization ?? ""));
    return jsonResponse(options.upstreamStatus ?? 200, options.upstreamBody ?? { done: true });
  });
  return { fetchImpl, calls, authorizations };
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
        secret: "api-secret-1",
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
    secret: "api-secret-1",
    scopes: SESSION_SCOPES,
    actor: "owner",
  });
}

async function webSessionIdAt(store: WebSessionStore, nowMs: number): Promise<string> {
  const result = await loginAt(store, nowMs, makeFetch(loginSuccess).fetchImpl);
  expect(result.status).toBe(200);
  return (result.body as { webSessionId: string }).webSessionId;
}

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
    expect((await write(5_999)).status).toBe(200);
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
      expect.objectContaining({ "x-fleet-session-exchange": "api-secret-1" }),
    );
    expect(upstreamCalls[0]?.url).toBe(`${API_BASE}/v1/attempts/a1/evidence`);
    expect(upstreamCalls[1]?.url).toBe(`${API_BASE}/v1/attempts/a2/evidence`);
    expect(upstreamCalls[0]?.init.redirect).toBe("error");
    expect(authorizations).toEqual(["Bearer bearer-token-1", "Bearer bearer-token-1"]);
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
    releaseExchange(jsonResponse(200, { tokenId: "t", token: "shared-token", scopes: ["message"], actor: "owner" }));
    const results = await Promise.all(writes);
    for (const result of results) {
      expect(result.status).toBe(200);
    }
    expect(authorizations).toEqual(Array.from({ length: 5 }, () => "Bearer shared-token"));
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
      expect(calls.filter((call) => !call.url.endsWith("/sessions/exchange"))).toHaveLength(0);
    }
    expect(store.get(webSessionId)).not.toBeNull();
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
        return jsonResponse(200, { token: "bearer-token-1", scopes: ["message"] });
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
    expect(calls).toHaveLength(2);
    expect(store.get(webSessionId)).not.toBeNull();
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

describe("mintScopedSessionToken", () => {
  interface ScopedExchangeOptions {
    status?: number;
    answer?: () => Response;
  }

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
        token: `bearer-${scope}`,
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
  ): Promise<ReturnType<typeof mintScopedSessionToken>> {
    return await mintScopedSessionToken({
      webSessionId,
      scope,
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
    });
  }

  it("asks nothing for an unknown session", async () => {
    const store = new WebSessionStore();
    const { fetchImpl, calls } = scopedExchange();
    const result = await mint(store, "no-such-session", fetchImpl);
    expect(result).toEqual({ outcome: "unauthenticated" });
    expect(calls).toHaveLength(0);
  });

  it("asks nothing for a scope the session lacks", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store, { scopes: ["read"] });
    const { fetchImpl, calls } = scopedExchange();
    const result = await mint(store, webSessionId, fetchImpl, "tail");
    expect(result).toEqual({ outcome: "unauthenticated" });
    expect(calls).toHaveLength(0);
    expect(store.get(webSessionId)).not.toBeNull();

    const invalidScope = await mintScopedSessionToken({
      webSessionId,
      scope: "message" as unknown as "read" | "tail",
      apiBaseUrl: API_BASE,
      fetchImpl,
      store,
    });
    expect(invalidScope).toEqual({ outcome: "unauthenticated" });
    expect(calls).toHaveLength(0);
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("drops a dead session", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl } = scopedExchange({ status: 403 });
    const result = await mint(store, webSessionId, fetchImpl);
    expect(result).toEqual({ outcome: "unauthenticated" });
    expect(store.get(webSessionId)).toBeNull();

    const after = scopedExchange();
    const next = await mint(store, webSessionId, after.fetchImpl);
    expect(next).toEqual({ outcome: "unauthenticated" });
    expect(after.calls).toHaveLength(0);
  });

  it("caches nothing when the exchange fails", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);

    const thrown = makeFetch(() => {
      throw new Error("fetch failed");
    });
    expect(await mint(store, webSessionId, thrown.fetchImpl)).toEqual({ outcome: "unavailable" });

    const unparseable = scopedExchange({ answer: () => textResponse(200, "not json") });
    expect(await mint(store, webSessionId, unparseable.fetchImpl)).toEqual({ outcome: "unavailable" });

    const healthy = scopedExchange();
    const recovered = await mint(store, webSessionId, healthy.fetchImpl);
    expect(recovered).toEqual({ outcome: "minted", token: "bearer-tail" });
    expect(healthy.calls).toHaveLength(1);
  });

  it("refuses an oversized or mismatched exchange answer", async () => {
    const oversizedMultibyte = JSON.stringify({ pad: "é".repeat(2_100), token: "t", scopes: ["read"] });
    const rows: ReadonlyArray<{ name: string; answer: () => Response }> = [
      { name: "a multibyte body over the byte bound", answer: () => textResponse(200, oversizedMultibyte) },
      { name: "a body that is not an object", answer: () => textResponse(200, "[1, 2]") },
      { name: "a missing token", answer: () => jsonResponse(200, { scopes: ["read"] }) },
      { name: "a null token", answer: () => jsonResponse(200, { token: null, scopes: ["read"] }) },
      { name: "a token of a wrong type", answer: () => jsonResponse(200, { token: 5, scopes: ["read"] }) },
      { name: "scopes that is not an array", answer: () => jsonResponse(200, { token: "t", scopes: "read" }) },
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
    ];

    for (const row of rows) {
      const store = new WebSessionStore();
      const webSessionId = await createSession(store);
      const { fetchImpl } = scopedExchange({ answer: row.answer });
      const result = await mint(store, webSessionId, fetchImpl, "read");
      expect(result, row.name).toEqual({ outcome: "unavailable" });
      expect(store.get(webSessionId), row.name).not.toBeNull();

      const healthy = scopedExchange();
      const retry = await mint(store, webSessionId, healthy.fetchImpl, "read");
      expect(retry, row.name).toEqual({ outcome: "minted", token: "bearer-read" });
    }
  });

  it("mints one token per scope and asks for that scope only", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    const { fetchImpl, calls } = scopedExchange();

    const tail = await mint(store, webSessionId, fetchImpl, "tail");
    const read = await mint(store, webSessionId, fetchImpl, "read");
    expect(tail).toEqual({ outcome: "minted", token: "bearer-tail" });
    expect(read).toEqual({ outcome: "minted", token: "bearer-read" });
    expect(read).not.toEqual(tail);

    const exchangeCalls = calls.filter((call) => call.url.endsWith("/sessions/exchange"));
    expect(exchangeCalls.map((call) => call.init.body)).toEqual(['{"scopes":["tail"]}', '{"scopes":["read"]}']);
    expect(exchangeCalls[0]?.init.redirect).toBe("error");

    const again = await mint(store, webSessionId, fetchImpl, "tail");
    expect(again).toEqual({ outcome: "minted", token: "bearer-tail" });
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
    releaseExchange(jsonResponse(200, { tokenId: "t", token: "shared-token", scopes: ["tail"], actor: "owner" }));
    const results = await Promise.all(mints);
    for (const result of results) {
      expect(result).toEqual({ outcome: "minted", token: "shared-token" });
    }
    expect(calls).toHaveLength(1);
    expect(store.get(webSessionId)).not.toBeNull();
  });

  it("returns unauthenticated when the session is logged out while the exchange is pending", async () => {
    const store = new WebSessionStore();
    const webSessionId = await createSession(store);
    let releaseExchange!: (response: Response) => void;
    const exchangeGate = new Promise<Response>((resolve) => {
      releaseExchange = resolve;
    });
    const { fetchImpl } = makeFetch((url) => (url.endsWith("/sessions/exchange") ? exchangeGate : jsonResponse(200, {})));

    const pending = mint(store, webSessionId, fetchImpl);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(
      logoutWebSessionOnServer({ request: writeRequest(webSessionId, {}), store }),
    ).toEqual({ status: 200, body: { ok: true, removed: true } });
    releaseExchange(
      jsonResponse(200, { tokenId: "t", token: "late-token", scopes: ["tail"], actor: "owner" }),
    );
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

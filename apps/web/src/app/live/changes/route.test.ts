/**
 * Unit tests for the `/live/changes` GET route (VB03).
 *
 * The route's only collaborators — the web client token reader and the
 * change relay — are mocked; every test drives `GET()` against a fixed
 * environment and asserts the exact response contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreateChangeRelay, mockReadWebClientApiToken, mockMintScopedSessionToken } = vi.hoisted(() => ({
  mockCreateChangeRelay: vi.fn(),
  mockReadWebClientApiToken: vi.fn(),
  mockMintScopedSessionToken: vi.fn(),
}));

vi.mock("../../../lib/live/changes-relay", () => ({
  createChangeRelay: mockCreateChangeRelay,
}));

vi.mock("../../../lib/api-client", () => ({
  readWebClientApiToken: mockReadWebClientApiToken,
}));

vi.mock("../../../lib/write-proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/write-proxy")>();
  return { ...actual, mintScopedSessionToken: mockMintScopedSessionToken };
});

const { GET } = await import("./route");

const RELAYS_KEY = Symbol.for("fleet.web.activeChangeRelays");

function sameOriginRequest(): Request {
  return new Request("http://127.0.0.1:3000/live/changes", {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  });
}

function sameOriginWithSession(webSessionId: string): Request {
  return new Request("http://127.0.0.1:3000/live/changes", {
    headers: {
      host: "127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
      "x-fleet-web-session": webSessionId,
    },
  });
}

function foreignRequest(): Request {
  return new Request("http://example.test/live/changes", {
    headers: { host: "example.test", "sec-fetch-site": "cross-site" },
  });
}

function crossSiteLoopbackRequest(): Request {
  return new Request("http://127.0.0.1:3000/live/changes", {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" },
  });
}

function foreignHostSameOriginRequest(): Request {
  return new Request("http://example.test/live/changes", {
    headers: { host: "example.test", "sec-fetch-site": "same-origin" },
  });
}

function openStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start() {} });
}

const UNCONFIGURED_REASON = { reason: "api boundary is not configured" };

describe("GET /live/changes", () => {
  let originalFleetApiUrl: string | undefined;
  let originalNextPublicFleetApiUrl: string | undefined;
  let originalFleetWebLiveSessionTokens: string | undefined;

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    originalFleetWebLiveSessionTokens = process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    vi.clearAllMocks();
    delete (globalThis as Record<symbol, unknown>)[RELAYS_KEY];
  });

  afterEach(() => {
    if (originalFleetApiUrl === undefined) {
      delete process.env.FLEET_API_URL;
    } else {
      process.env.FLEET_API_URL = originalFleetApiUrl;
    }
    if (originalNextPublicFleetApiUrl === undefined) {
      delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    } else {
      process.env.NEXT_PUBLIC_FLEET_API_URL = originalNextPublicFleetApiUrl;
    }
    if (originalFleetWebLiveSessionTokens === undefined) {
      delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    } else {
      process.env.FLEET_WEB_LIVE_SESSION_TOKENS = originalFleetWebLiveSessionTokens;
    }
    vi.clearAllMocks();
  });

  it("returns 503 with unconfigured reason and does not call createChangeRelay when neither env var is set", async () => {
    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual(UNCONFIGURED_REASON);
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it("returns 503 with unconfigured reason when FLEET_API_URL is whitespace-only", async () => {
    process.env.FLEET_API_URL = "   ";

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual(UNCONFIGURED_REASON);
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:8090/base", "http://127.0.0.1:8090/?a=1", "http://name@127.0.0.1:8090", "ftp://127.0.0.1:8090"])("answers 503 with a fixed reason when the api address is not a bare origin: %s", async (address) => {
    process.env.FLEET_API_URL = address;

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({ reason: "api boundary URL is invalid" });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it("prefers FLEET_API_URL over NEXT_PUBLIC_FLEET_API_URL, trims it, and passes null token through", async () => {
    process.env.FLEET_API_URL = "  http://env-api-1  ";
    process.env.NEXT_PUBLIC_FLEET_API_URL = "http://env-api-2";
    mockReadWebClientApiToken.mockReturnValue(null);
    mockCreateChangeRelay.mockResolvedValue({ status: "unavailable", reason: "down" });

    await GET(sameOriginRequest());

    expect(mockCreateChangeRelay).toHaveBeenCalledTimes(1);
    expect(mockCreateChangeRelay).toHaveBeenCalledWith({
      url: "http://env-api-1",
      token: null,
      signal: expect.any(AbortSignal),
    });
  });

  it("falls back to trimmed NEXT_PUBLIC_FLEET_API_URL and passes string token through", async () => {
    process.env.NEXT_PUBLIC_FLEET_API_URL = "  http://env-api-2  ";
    mockReadWebClientApiToken.mockReturnValue("test-token-value");
    mockCreateChangeRelay.mockResolvedValue({ status: "unavailable", reason: "down" });

    await GET(sameOriginRequest());

    expect(mockCreateChangeRelay).toHaveBeenCalledTimes(1);
    expect(mockCreateChangeRelay).toHaveBeenCalledWith({
      url: "http://env-api-2",
      token: "test-token-value",
      signal: expect.any(AbortSignal),
    });
  });

  it("returns 503 with verbatim relay reason and no-store json headers when relay is unavailable", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockReadWebClientApiToken.mockReturnValue("test-token-value");
    mockCreateChangeRelay.mockResolvedValue({
      status: "unavailable",
      reason: "the api boundary answered 502 for /v1/changes",
    });

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({
      reason: "the api boundary answered 502 for /v1/changes",
    });
  });

  it("returns 200 SSE stream with required headers and forwards relay body when streaming", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockReadWebClientApiToken.mockReturnValue("test-token-value");
    const frame = 'event: change\ndata: {"seq":1,"kind":"attempt","id":null}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    });
    mockCreateChangeRelay.mockResolvedValue({ status: "streaming", body: stream });

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.body).not.toBeNull();
    const chunk = await res.body!.getReader().read();
    expect(chunk.done).toBe(false);
    expect(new TextDecoder().decode(chunk.value)).toBe(frame);
  });

  it("answers 403 for a cross-origin request without configuring or opening a relay", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const res = await GET(foreignRequest());

    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toHaveProperty("error");
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("answers 429 when 8 relays are active and never opens another", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 8;

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({
      reason: "too many concurrent change relays",
    });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it("releases the relay slot when the stream is cancelled, once", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 1;
    mockCreateChangeRelay.mockResolvedValue({ status: "streaming", body: openStream() });

    const res = await GET(sameOriginRequest());
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(2);

    await res.body!.cancel();
    await res.body!.cancel().catch(() => undefined);

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);
  });

  it("releases the relay slot when the stream ends and when the relay is unavailable", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockCreateChangeRelay.mockResolvedValueOnce({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    });

    const res = await GET(sameOriginRequest());
    await res.text();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);

    mockCreateChangeRelay.mockResolvedValueOnce({ status: "unavailable", reason: "down" });
    await GET(sameOriginRequest());
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("refuses a loopback request marked cross-site and a foreign host marked same-origin", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";

    for (const request of [crossSiteLoopbackRequest(), foreignHostSameOriginRequest()]) {
      const res = await GET(request);
      expect(res.status).toBe(403);
    }
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it("releases the slot when opening the relay throws", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockCreateChangeRelay.mockRejectedValue(new Error("boom"));

    await expect(GET(sameOriginRequest())).rejects.toThrow("boom");

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("releases the slot and closes the relay when the client disconnects while the upstream is still opening", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/changes", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
      signal: controller.signal,
    });
    let resolveRelay: (value: unknown) => void = () => undefined;
    mockCreateChangeRelay.mockReturnValue(
      new Promise((resolve) => {
        resolveRelay = resolve;
      }),
    );
    let upstreamCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        upstreamCancelled = true;
      },
    });

    const pending = GET(request);
    await Promise.resolve();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);

    controller.abort();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);

    resolveRelay({ status: "streaming", body });
    await pending;

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    expect(upstreamCancelled).toBe(true);
  });

  it("releases the slot and cancels the relay when the client disconnects after the stream started", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/changes", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
      signal: controller.signal,
    });
    let upstreamCancelled = false;
    mockCreateChangeRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          upstreamCancelled = true;
        },
      }),
    });

    await GET(request);
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);

    controller.abort();
    await Promise.resolve();

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    expect(upstreamCancelled).toBe(true);
  });

  it("releases the slot after the maximum relay lifetime", async () => {
    vi.useFakeTimers();
    try {
      process.env.FLEET_API_URL = "http://env-api-1";
      mockCreateChangeRelay.mockResolvedValue({ status: "streaming", body: openStream() });

      await GET(sameOriginRequest());
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1);

      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 401 without a live web session", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });

    const missing = await GET(sameOriginRequest());
    expect(missing.status).toBe(401);
    expect(missing.headers.get("content-type")).toBe("application/json");
    expect(missing.headers.get("cache-control")).toBe("no-store");
    await expect(missing.json()).resolves.toEqual({ reason: "a live web session is required" });
    expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);

    const dead = await GET(sameOriginWithSession("dead-session"));
    expect(dead.status).toBe(401);
    expect(dead.headers.get("content-type")).toBe("application/json");
    expect(dead.headers.get("cache-control")).toBe("no-store");
    await expect(dead.json()).resolves.toEqual({ reason: "a live web session is required" });
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "dead-session",
      scope: "read",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 503 when no token can be minted", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unavailable" });

    const res = await GET(sameOriginWithSession("web-session-1"));
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({ reason: "no live token could be issued" });
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "web-session-1",
      scope: "read",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("never uses the shared bearer when the switch is on", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockReadWebClientApiToken.mockReturnValue("shared-bearer");
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "read-token" });
    mockCreateChangeRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    });

    const res = await GET(sameOriginWithSession("web-session-1"));
    expect(res.status).toBe(200);
    await res.text();
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "web-session-1",
      scope: "read",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateChangeRelay).toHaveBeenCalledWith({
      url: "http://env-api-1",
      token: "read-token",
      signal: expect.any(AbortSignal),
    });
    expect(mockReadWebClientApiToken).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("keeps the shared bearer relay when the switch is off", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockReadWebClientApiToken.mockReturnValue("shared-bearer");
    mockCreateChangeRelay.mockResolvedValue({ status: "unavailable", reason: "down" });

    for (const value of [undefined, "", "0", "true", " 1", "1 ", "yes"]) {
      if (value === undefined) {
        delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
      } else {
        process.env.FLEET_WEB_LIVE_SESSION_TOKENS = value;
      }
      mockMintScopedSessionToken.mockClear();
      mockCreateChangeRelay.mockClear();
      mockReadWebClientApiToken.mockClear();

      const res = await GET(sameOriginWithSession("web-session-1"));
      expect(res.status).toBe(503);
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockReadWebClientApiToken).toHaveBeenCalledTimes(1);
      expect(mockCreateChangeRelay).toHaveBeenCalledWith({
        url: "http://env-api-1",
        token: "shared-bearer",
        signal: expect.any(AbortSignal),
      });
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    }
  });

  it("answers 401 without minting for a missing, empty or over-256-character session header", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });

    for (const header of [null, "", "a".repeat(257)]) {
      mockMintScopedSessionToken.mockClear();
      const request = header === null ? sameOriginRequest() : sameOriginWithSession(header);
      const res = await GET(request);
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateChangeRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    }
  });

  it("asks for a token for a session header of exactly 256 characters", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    const header = "a".repeat(256);
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });

    const res = await GET(sameOriginWithSession(header));
    expect(res.status).toBe(401);
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: header,
      scope: "read",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "answers 401 without minting for the reserved session id %s",
    async (sessionId) => {
      process.env.FLEET_API_URL = "http://env-api-1";
      process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
      mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "read-token" });
      mockCreateChangeRelay.mockResolvedValue({
        status: "streaming",
        body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      });

      const res = await GET(sameOriginWithSession(sessionId));
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateChangeRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it("answers 401 without minting for a repeated or comma-containing session header", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "read-token" });
    mockCreateChangeRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    });

    const repeated = sameOriginRequest();
    repeated.headers.append("x-fleet-web-session", "first-session");
    repeated.headers.append("x-fleet-web-session", "second-session");
    expect(repeated.headers.get("x-fleet-web-session")).toBe("first-session, second-session");

    const singleComma = sameOriginWithSession("first-session,second-session");
    expect(singleComma.headers.get("x-fleet-web-session")).toBe("first-session,second-session");

    for (const request of [repeated, singleComma]) {
      mockMintScopedSessionToken.mockClear();
      mockCreateChangeRelay.mockClear();

      const res = await GET(request);
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateChangeRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    }
  });

  const HOSTILE_SESSION_INPUTS: readonly [
    label: string,
    makeRequest: () => Request,
    forwarded: string | null,
  ][] = [
    [
      "unexpected header without session",
      () => {
        const request = sameOriginRequest();
        request.headers.set("x-fleet-web-session-extra", "valid-session");
        return request;
      },
      null,
    ],
    ["comma-containing malformed text", () => sameOriginWithSession('{"bad":1,}'), null],
    [
      "comma-containing array-like object",
      () => sameOriginWithSession('{"0":"a","length":1}'),
      null,
    ],
    ["unparseable text", () => sameOriginWithSession("{"), "{"],
    ["literal null", () => sameOriginWithSession("null"), "null"],
    ["wrong-type number literal", () => sameOriginWithSession("123"), "123"],
    [
      "comma-free array-like object",
      () => sameOriginWithSession('{"length":1}'),
      '{"length":1}',
    ],
  ];

  it.each(HOSTILE_SESSION_INPUTS)(
    "answers 401 with no-store and releases the slot for hostile session header input: %s",
    async (_label, makeRequest, forwarded) => {
      process.env.FLEET_API_URL = "http://env-api-1";
      process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
      mockMintScopedSessionToken.mockResolvedValue(
        forwarded === null
          ? { outcome: "minted", token: "read-token" }
          : { outcome: "unauthenticated" },
      );
      mockCreateChangeRelay.mockResolvedValue({
        status: "streaming",
        body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      });

      const res = await GET(makeRequest());
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      if (forwarded === null) {
        expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      } else {
        expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
          webSessionId: forwarded,
          scope: "read",
          apiBaseUrl: "http://env-api-1",
        });
      }
      expect(mockCreateChangeRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it("checks origin, configuration and the relay slot before reading the live session", async () => {
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "read-token" });

    const foreign = await GET(foreignRequest());
    expect(foreign.status).toBe(403);
    const unconfigured = await GET(sameOriginWithSession("web-session-1"));
    expect(unconfigured.status).toBe(503);
    process.env.FLEET_API_URL = "http://env-api-1";
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 8;
    const full = await GET(sameOriginWithSession("web-session-1"));
    expect(full.status).toBe(429);
    expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
  });

  it("answers 499 and opens no relay when the request is abandoned while the token is minted", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/changes", {
      headers: {
        host: "127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
        "x-fleet-web-session": "web-session-1",
      },
      signal: controller.signal,
    });
    let resolveMint: (value: unknown) => void = () => undefined;
    mockMintScopedSessionToken.mockReturnValue(
      new Promise((resolve) => {
        resolveMint = resolve;
      }),
    );

    const pending = GET(request);
    await Promise.resolve();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);

    controller.abort();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    resolveMint({ outcome: "minted", token: "read-token" });
    const res = await pending;

    expect(res.status).toBe(499);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({ reason: "the request was abandoned" });
    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("releases the slot when minting the session token throws", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockRejectedValue(new Error("mint boom"));

    await expect(GET(sameOriginWithSession("web-session-1"))).rejects.toThrow("mint boom");

    expect(mockCreateChangeRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });
});

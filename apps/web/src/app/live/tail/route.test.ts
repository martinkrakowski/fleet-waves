/**
 * Unit tests for the `/live/tail` GET route (UI-L4).
 *
 * The route's only collaborators — the web client token reader and the tail
 * relay — are mocked; every test drives `GET()` against a fixed environment and
 * asserts the exact response contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreateTailRelay, mockReadWebClientApiToken } = vi.hoisted(() => ({
  mockCreateTailRelay: vi.fn(),
  mockReadWebClientApiToken: vi.fn(),
}));

vi.mock("../../../lib/live/tail-relay", () => ({
  createTailRelay: mockCreateTailRelay,
}));

vi.mock("../../../lib/api-client", () => ({
  readWebClientApiToken: mockReadWebClientApiToken,
}));

const { GET } = await import("./route");

const RELAYS_KEY = Symbol.for("fleet.web.activeTailRelays");
const CHANGE_RELAYS_KEY = Symbol.for("fleet.web.activeChangeRelays");

const TOKEN_FIXTURE = ["test", "token", "value"].join("-");

/** The fake bearer the token reader hands back; no real credential shape. */
function readTokenFixture(): string {
  return TOKEN_FIXTURE;
}

function sameOriginRequest(url = "http://127.0.0.1:3000/live/tail"): Request {
  return new Request(url, {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  });
}

function foreignRequest(): Request {
  return new Request("http://example.test/live/tail", {
    headers: { host: "example.test", "sec-fetch-site": "cross-site" },
  });
}

const UNCONFIGURED_REASON = { reason: "api boundary is not configured" };

function expectNoStore(res: Response): void {
  expect(res.headers.get("cache-control")).toBe("no-store");
}

describe("GET /live/tail", () => {
  let originalFleetApiUrl: string | undefined;
  let originalNextPublicFleetApiUrl: string | undefined;

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    vi.clearAllMocks();
    delete (globalThis as Record<symbol, unknown>)[RELAYS_KEY];
    delete (globalThis as Record<symbol, unknown>)[CHANGE_RELAYS_KEY];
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
    vi.clearAllMocks();
  });

  function configured(token: string | null = readTokenFixture()): void {
    process.env.FLEET_API_URL = "http://env-api-1";
    mockReadWebClientApiToken.mockReturnValue(token);
  }

  it("answers 403 no-store json for a cross-origin request without configuring or opening a relay", async () => {
    configured();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const res = await GET(foreignRequest());

    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toBe("application/json");
    expectNoStore(res);
    await expect(res.json()).resolves.toHaveProperty("error");
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("answers 503 no-store with the unconfigured reason and does not call createTailRelay when neither env var is set", async () => {
    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual(UNCONFIGURED_REASON);
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
  });

  it("answers 429 no-store when 8 tail relays are active and never opens another", async () => {
    configured();
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 8;

    const res = await GET(sameOriginRequest());

    expect(res.status).toBe(429);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({
      reason: "too many concurrent tail relays",
    });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
  });

  it("counts its own cap independently of the change relay cap", async () => {
    configured();
    (globalThis as Record<symbol, unknown>)[CHANGE_RELAYS_KEY] = 8;
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    const res = await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(res.status).toBe(400);
    expect(mockCreateTailRelay).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing attemptId", "http://127.0.0.1:3000/live/tail"],
    ["orchestratorId parameter", "http://127.0.0.1:3000/live/tail?orchestratorId=o1&attemptId=a1"],
    ["an unexpected parameter", "http://127.0.0.1:3000/live/tail?attemptId=a1&watch=1"],
  ])("answers 400 no-store and releases the slot for %s", async (_name, url) => {
    configured();

    const res = await GET(sameOriginRequest(url));

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/json");
    expectNoStore(res);
    await expect(res.json()).resolves.toHaveProperty("reason");
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot for a query over the byte limit", async () => {
    configured();
    const encodedId = "%61".repeat(128);
    const query = Array.from({ length: 16 }, () => `attemptId=${encodedId}`).join("&");

    const res = await GET(sameOriginRequest(`http://127.0.0.1:3000/live/tail?${query}`));

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "query is too large" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot for more than 16 attemptId parameters", async () => {
    configured();
    const query = Array.from({ length: 17 }, (_, index) => `attemptId=a${index + 1}`).join("&");

    const res = await GET(sameOriginRequest(`http://127.0.0.1:3000/live/tail?${query}`));

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "too many attemptId parameters" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot for an attemptId over 128 characters", async () => {
    configured();
    const query = `attemptId=${"a".repeat(129)}`;

    const res = await GET(sameOriginRequest(`http://127.0.0.1:3000/live/tail?${query}`));

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "invalid attemptId" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it.each(["a b", "a/b", "a?b", "a\u0000b"])(
    "answers 400 no-store and releases the slot for the disallowed attemptId %s",
    async (value) => {
      configured();
      const query = `attemptId=${encodeURIComponent(value)}`;

      const res = await GET(sameOriginRequest(`http://127.0.0.1:3000/live/tail?${query}`));

      expect(res.status).toBe(400);
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "invalid attemptId" });
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it.each(["__proto__", "constructor", "prototype"])(
    "answers 400 no-store and releases the slot for the reserved query key %s",
    async (key) => {
      configured();

      const res = await GET(
        sameOriginRequest(`http://127.0.0.1:3000/live/tail?${key}=x&attemptId=a1`),
      );

      expect(res.status).toBe(400);
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "reserved query parameter" });
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it("answers 400 no-store and releases the slot for an after cursor over 200 characters", async () => {
    configured();
    const query = `attemptId=a1&after=${"a".repeat(201)}`;

    const res = await GET(sameOriginRequest(`http://127.0.0.1:3000/live/tail?${query}`));

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "after cursor is too long" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot for a repeated after parameter", async () => {
    configured();

    const res = await GET(
      sameOriginRequest(
        "http://127.0.0.1:3000/live/tail?attemptId=a1&after=runner:1&after=runner:2",
      ),
    );

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "repeated after parameter" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot for a Last-Event-ID header over 200 characters", async () => {
    configured();
    const request = new Request("http://127.0.0.1:3000/live/tail?attemptId=a1", {
      headers: {
        host: "127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
        "last-event-id": "a".repeat(201),
      },
    });

    const res = await GET(request);

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "Last-Event-ID is too long" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 400 no-store and releases the slot when createTailRelay refuses the targets", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    const res = await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1&attemptId=a1"));

    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "bad-targets" });
    expect(mockCreateTailRelay).toHaveBeenCalledWith({
      url: "http://env-api-1",
      token: readTokenFixture(),
      targets: [
        { type: "attempt", id: "a1" },
        { type: "attempt", id: "a1" },
      ],
      after: null,
      signal: expect.any(AbortSignal),
    });
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 503 no-store with the verbatim reason and releases the slot when the relay is unavailable", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({
      status: "unavailable",
      reason: "no tail stream could be opened",
    });

    const res = await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(res.status).toBe(503);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({
      reason: "no tail stream could be opened",
    });
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("returns 200 SSE with required headers and forwards the relay body for repeated attemptId parameters", async () => {
    configured();
    const frame = 'event: tail\nid: attempt:a1:runner:7\ndata: {"seq":7}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    });
    mockCreateTailRelay.mockResolvedValue({ status: "streaming", body: stream });

    const res = await GET(
      sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1&attemptId=b2"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.body).not.toBeNull();
    const reader = res.body!.getReader();
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    expect(new TextDecoder().decode(chunk.value)).toBe(frame);
    await reader.cancel();
  });

  it("passes the after query parameter through when no Last-Event-ID header is present", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(
      sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1&after=runner:4"),
    );

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ after: "runner:4" }),
    );
  });

  it("prefers Last-Event-ID over the after query parameter when both are present", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });
    const request = new Request(
      "http://127.0.0.1:3000/live/tail?attemptId=a1&after=runner:4",
      {
        headers: {
          host: "127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
          "last-event-id": "conductor:9",
        },
      },
    );

    await GET(request);

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ after: "conductor:9" }),
    );
  });

  it("releases the slot when the relay cannot be created", async () => {
    configured();
    mockCreateTailRelay.mockRejectedValue(new Error("boom"));

    await expect(
      GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1")),
    ).rejects.toThrow("boom");

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("releases the slot when the request aborts while the relay is still opening", async () => {
    configured();
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/tail?attemptId=a1", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
      signal: controller.signal,
    });
    let resolveRelay: (value: unknown) => void = () => undefined;
    mockCreateTailRelay.mockReturnValue(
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

  it("releases the slot and cancels upstream when the request aborts after the stream started", async () => {
    configured();
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/tail?attemptId=a1", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
      signal: controller.signal,
    });
    let upstreamCancelled = false;
    mockCreateTailRelay.mockResolvedValue({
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

  it("closes the relay and releases the slot after the 30-minute lifetime", async () => {
    vi.useFakeTimers();
    try {
      configured();
      let upstreamCancelled = false;
      mockCreateTailRelay.mockResolvedValue({
        status: "streaming",
        body: new ReadableStream<Uint8Array>({
          start() {},
          cancel() {
            upstreamCancelled = true;
          },
        }),
      });

      await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1);

      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
      expect(upstreamCancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the slot once when the stream ends, and once more through a second cancel", async () => {
    configured();
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 1;
    mockCreateTailRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    });

    const res = await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(2);

    await res.text();
    await res.text().catch(() => undefined);

    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(1);
  });
});

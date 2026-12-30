/**
 * Unit tests for the `/live/tail` GET route (UI-L4).
 *
 * The route's relay is mocked and the bearer comes from a real temporary file,
 * so every test drives `GET()` against a fixed environment and asserts the
 * exact response contract.
 */

import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreateTailRelay, mockMintScopedSessionToken, mockOpenSync } = vi.hoisted(() => ({
  mockCreateTailRelay: vi.fn(),
  mockMintScopedSessionToken: vi.fn(),
  mockOpenSync: vi.fn(),
}));

vi.mock("../../../lib/live/tail-relay", () => ({
  createTailRelay: mockCreateTailRelay,
}));

vi.mock("../../../lib/write-proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/write-proxy")>();
  return { ...actual, mintScopedSessionToken: mockMintScopedSessionToken };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  mockOpenSync.mockImplementation(actual.openSync);
  return { ...actual, openSync: mockOpenSync };
});

const { GET } = await import("./route");

const RELAYS_KEY = Symbol.for("fleet.web.activeTailRelays");
const CHANGE_RELAYS_KEY = Symbol.for("fleet.web.activeChangeRelays");

/** The largest bearer file the route reads, in bytes; the route's own bound. */
const TOKEN_FILE_BOUND = 4096;

const TOKEN_FIXTURE = ["tail", "relay", "bearer", "fixture", "0123456789"].join("-");

/** The fake bearer the token file holds; no real credential shape. */
function readTokenFixture(): string {
  return TOKEN_FIXTURE;
}

function sameOriginRequest(url = "http://127.0.0.1:3000/live/tail"): Request {
  return new Request(url, {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  });
}

function sameOriginWithSession(
  webSessionId: string,
  url = "http://127.0.0.1:3000/live/tail",
): Request {
  return new Request(url, {
    headers: {
      host: "127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
      "x-fleet-web-session": webSessionId,
    },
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
  let originalTokenFile: string | undefined;
  let originalFleetWebLiveSessionTokens: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    originalTokenFile = process.env.FLEET_API_TOKEN_FILE;
    originalFleetWebLiveSessionTokens = process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_TOKEN_FILE;
    delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    tempDir = mkdtempSync(join(tmpdir(), "fleet-web-tail-test-"));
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
    if (originalTokenFile === undefined) {
      delete process.env.FLEET_API_TOKEN_FILE;
    } else {
      process.env.FLEET_API_TOKEN_FILE = originalTokenFile;
    }
    if (originalFleetWebLiveSessionTokens === undefined) {
      delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
    } else {
      process.env.FLEET_WEB_LIVE_SESSION_TOKENS = originalFleetWebLiveSessionTokens;
    }
    rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  /** Writes a bearer file with the given content and mode, and names its path. */
  function writeTokenFile(name: string, content: string, mode = 0o600): string {
    const path = join(tempDir, name);
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
    return path;
  }

  function configured(): void {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_API_TOKEN_FILE = writeTokenFile(
      "bearer",
      `${TOKEN_FIXTURE}\n`,
    );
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

  it("passes the bearer of a private token file to the relay", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: readTokenFixture() }),
    );
  });

  it("passes the bearer of a token file of exactly the byte bound to the relay", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const padding = TOKEN_FILE_BOUND - TOKEN_FIXTURE.length - 1;
    const content = `${TOKEN_FIXTURE}\n${"x".repeat(padding)}`;
    expect(Buffer.byteLength(content)).toBe(TOKEN_FILE_BOUND);
    process.env.FLEET_API_TOKEN_FILE = writeTokenFile("bearer-at-bound", content);
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: readTokenFixture() }),
    );
  });

  it("passes no bearer to the relay when the token file is over the byte bound", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const content = `${TOKEN_FIXTURE}\n${"x".repeat(TOKEN_FILE_BOUND)}`;
    expect(Buffer.byteLength(content)).toBeGreaterThan(TOKEN_FILE_BOUND);
    process.env.FLEET_API_TOKEN_FILE = writeTokenFile("bearer-over-bound", content);
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: null }),
    );
  });

  it("passes no bearer to the relay when the token file is readable by others", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_API_TOKEN_FILE = writeTokenFile(
      "bearer-open",
      `${TOKEN_FIXTURE}\n`,
      0o644,
    );
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: null }),
    );
  });

  it("passes no bearer to the relay when the token file is a symlink", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    const target = writeTokenFile("bearer-target", `${TOKEN_FIXTURE}\n`);
    const link = join(tempDir, "bearer-link");
    symlinkSync(target, link);
    process.env.FLEET_API_TOKEN_FILE = link;
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: null }),
    );
  });

  it("passes no bearer to the relay when the token file does not hold a bearer line", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_API_TOKEN_FILE = writeTokenFile(
      "bearer-short",
      "not-a-bearer\n",
    );
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: null }),
    );
  });

  it("passes no bearer to the relay when the environment names no token file", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    delete process.env.FLEET_API_TOKEN_FILE;
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    await GET(sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1"));

    expect(mockCreateTailRelay).toHaveBeenCalledWith(
      expect.objectContaining({ token: null }),
    );
  });

  it("answers 401 without a live web session", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });
    const url = "http://127.0.0.1:3000/live/tail?attemptId=a1";

    const missing = await GET(sameOriginRequest(url));
    expect(missing.status).toBe(401);
    expect(missing.headers.get("content-type")).toBe("application/json");
    expectNoStore(missing);
    await expect(missing.json()).resolves.toEqual({ reason: "a live web session is required" });
    expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);

    const dead = await GET(sameOriginWithSession("dead-session", url));
    expect(dead.status).toBe(401);
    expect(dead.headers.get("content-type")).toBe("application/json");
    expectNoStore(dead);
    await expect(dead.json()).resolves.toEqual({ reason: "a live web session is required" });
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "dead-session",
      scope: "tail",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("answers 503 when no token can be minted", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unavailable" });

    const res = await GET(
      sameOriginWithSession("web-session-1", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("application/json");
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "no live token could be issued" });
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "web-session-1",
      scope: "tail",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("never uses the shared bearer when the switch is on", async () => {
    configured();
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "tail-token" });
    mockCreateTailRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    });
    mockOpenSync.mockClear();

    const res = await GET(
      sameOriginWithSession("web-session-1", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: "web-session-1",
      scope: "tail",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateTailRelay).toHaveBeenCalledWith({
      url: "http://env-api-1",
      token: "tail-token",
      targets: [{ type: "attempt", id: "a1" }],
      after: null,
      signal: expect.any(AbortSignal),
    });
    expect(mockOpenSync).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("keeps the shared bearer relay when the switch is off", async () => {
    configured();
    mockCreateTailRelay.mockResolvedValue({ status: "refused", reason: "bad-targets" });

    for (const value of [undefined, "", "0", "true", " 1", "1 ", "yes"]) {
      if (value === undefined) {
        delete process.env.FLEET_WEB_LIVE_SESSION_TOKENS;
      } else {
        process.env.FLEET_WEB_LIVE_SESSION_TOKENS = value;
      }
      mockMintScopedSessionToken.mockClear();
      mockCreateTailRelay.mockClear();
      mockOpenSync.mockClear();

      const res = await GET(
        sameOriginWithSession("web-session-1", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      );
      expect(res.status).toBe(400);
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockOpenSync).toHaveBeenCalled();
      expect(mockCreateTailRelay).toHaveBeenCalledWith(
        expect.objectContaining({ token: readTokenFixture() }),
      );
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    }
  });

  it("answers 401 without minting for a missing, empty or over-256-character session header", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });
    const url = "http://127.0.0.1:3000/live/tail?attemptId=a1";

    for (const header of [null, "", "a".repeat(257)]) {
      mockMintScopedSessionToken.mockClear();
      const request = header === null ? sameOriginRequest(url) : sameOriginWithSession(header, url);
      const res = await GET(request);
      expect(res.status).toBe(401);
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    }
  });

  it("asks for a token for a session header of exactly 256 characters", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    const header = "a".repeat(256);
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "unauthenticated" });

    const res = await GET(
      sameOriginWithSession(header, "http://127.0.0.1:3000/live/tail?attemptId=a1"),
    );
    expect(res.status).toBe(401);
    expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
      webSessionId: header,
      scope: "tail",
      apiBaseUrl: "http://env-api-1",
    });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "answers 401 without minting for the reserved session id %s",
    async (sessionId) => {
      process.env.FLEET_API_URL = "http://env-api-1";
      process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
      mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "tail-token" });
      mockCreateTailRelay.mockResolvedValue({
        status: "streaming",
        body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      });

      const res = await GET(
        sameOriginWithSession(sessionId, "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it("answers 401 without minting for a repeated or comma-containing session header", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "tail-token" });
    mockCreateTailRelay.mockResolvedValue({
      status: "streaming",
      body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    });
    const url = "http://127.0.0.1:3000/live/tail?attemptId=a1";

    const repeated = sameOriginRequest(url);
    repeated.headers.append("x-fleet-web-session", "first-session");
    repeated.headers.append("x-fleet-web-session", "second-session");
    expect(repeated.headers.get("x-fleet-web-session")).toBe("first-session, second-session");

    const singleComma = sameOriginWithSession("first-session,second-session", url);
    expect(singleComma.headers.get("x-fleet-web-session")).toBe("first-session,second-session");

    for (const request of [repeated, singleComma]) {
      mockMintScopedSessionToken.mockClear();
      mockCreateTailRelay.mockClear();

      const res = await GET(request);
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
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
        const request = sameOriginRequest("http://127.0.0.1:3000/live/tail?attemptId=a1");
        request.headers.set("x-fleet-web-session-extra", "valid-session");
        return request;
      },
      null,
    ],
    [
      "comma-containing malformed text",
      () => sameOriginWithSession('{"bad":1,}', "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      null,
    ],
    [
      "comma-containing array-like object",
      () =>
        sameOriginWithSession(
          '{"0":"a","length":1}',
          "http://127.0.0.1:3000/live/tail?attemptId=a1",
        ),
      null,
    ],
    [
      "unparseable text",
      () => sameOriginWithSession("{", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      "{",
    ],
    [
      "literal null",
      () => sameOriginWithSession("null", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      "null",
    ],
    [
      "wrong-type number literal",
      () => sameOriginWithSession("123", "http://127.0.0.1:3000/live/tail?attemptId=a1"),
      "123",
    ],
    [
      "comma-free array-like object",
      () => sameOriginWithSession('{"length":1}', "http://127.0.0.1:3000/live/tail?attemptId=a1"),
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
          ? { outcome: "minted", token: "tail-token" }
          : { outcome: "unauthenticated" },
      );
      mockCreateTailRelay.mockResolvedValue({
        status: "streaming",
        body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      });

      const res = await GET(makeRequest());
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/json");
      expectNoStore(res);
      await expect(res.json()).resolves.toEqual({ reason: "a live web session is required" });
      if (forwarded === null) {
        expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
      } else {
        expect(mockMintScopedSessionToken).toHaveBeenCalledWith({
          webSessionId: forwarded,
          scope: "tail",
          apiBaseUrl: "http://env-api-1",
        });
      }
      expect(mockCreateTailRelay).not.toHaveBeenCalled();
      expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
    },
  );

  it("keeps a bad query as 400 and mints nothing when the switch is on", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "tail-token" });

    const res = await GET(
      sameOriginWithSession("web-session-1", "http://127.0.0.1:3000/live/tail"),
    );
    expect(res.status).toBe(400);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "missing attemptId" });
    expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("checks origin, configuration and the relay slot before reading the live session", async () => {
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockResolvedValue({ outcome: "minted", token: "tail-token" });
    const url = "http://127.0.0.1:3000/live/tail?attemptId=a1";

    const foreign = await GET(foreignRequest());
    expect(foreign.status).toBe(403);
    const unconfigured = await GET(sameOriginWithSession("web-session-1", url));
    expect(unconfigured.status).toBe(503);
    process.env.FLEET_API_URL = "http://env-api-1";
    (globalThis as Record<symbol, unknown>)[RELAYS_KEY] = 8;
    const full = await GET(sameOriginWithSession("web-session-1", url));
    expect(full.status).toBe(429);
    expect(mockMintScopedSessionToken).not.toHaveBeenCalled();
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
  });

  it("answers 499 and opens no relay when the request is abandoned while the token is minted", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    const controller = new AbortController();
    const request = new Request("http://127.0.0.1:3000/live/tail?attemptId=a1", {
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
    resolveMint({ outcome: "minted", token: "tail-token" });
    const res = await pending;

    expect(res.status).toBe(499);
    expectNoStore(res);
    await expect(res.json()).resolves.toEqual({ reason: "the request was abandoned" });
    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });

  it("releases the slot when minting the session token throws", async () => {
    process.env.FLEET_API_URL = "http://env-api-1";
    process.env.FLEET_WEB_LIVE_SESSION_TOKENS = "1";
    mockMintScopedSessionToken.mockRejectedValue(new Error("mint boom"));

    await expect(
      GET(sameOriginWithSession("web-session-1", "http://127.0.0.1:3000/live/tail?attemptId=a1")),
    ).rejects.toThrow("mint boom");

    expect(mockCreateTailRelay).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[RELAYS_KEY]).toBe(0);
  });
});

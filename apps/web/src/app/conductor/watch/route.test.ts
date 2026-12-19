/**
 * Unit tests for the `/conductor/watch` GET route (AW6a).
 *
 * The route's only collaborator that touches the host — the web client token
 * reader — is mocked; the upstream fetch is a spy. Every test drives `GET()`
 * against a fixed environment and asserts the exact response contract.
 */

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockReadWebClientApiToken } = vi.hoisted(() => ({
  mockReadWebClientApiToken: vi.fn(),
}));

vi.mock("../../../lib/api-client", () => ({
  readWebClientApiToken: mockReadWebClientApiToken,
}));

const { GET } = await import("./route");

const RUN_ID = `run-01JB${"0".repeat(22)}`;
const UPSTREAM_URL = "http://env-api-1";

function sameOriginRequest(query: string): Request {
  return new Request(`http://127.0.0.1:3000/conductor/watch${query}`, {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  });
}

function crossOriginRequest(query: string): Request {
  return new Request(`http://example.test/conductor/watch${query}`, {
    headers: { host: "example.test", "sec-fetch-site": "cross-site" },
  });
}

function foreignHostSameOriginRequest(query: string): Request {
  return new Request(`http://example.test/conductor/watch${query}`, {
    headers: { host: "example.test", "sec-fetch-site": "same-origin" },
  });
}

function crossSiteLoopbackRequest(query: string): Request {
  return new Request(`http://127.0.0.1:3000/conductor/watch${query}`, {
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GET /conductor/watch", () => {
  let originalFleetApiUrl: string | undefined;
  let originalNextPublicFleetApiUrl: string | undefined;

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    vi.clearAllMocks();
    mockReadWebClientApiToken.mockReturnValue(null);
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
    vi.restoreAllMocks();
  });

  it("returns 403 for cross-origin or non-loopback Host without touching the api", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    for (const request of [
      crossOriginRequest(`?runId=${RUN_ID}`),
      foreignHostSameOriginRequest(`?runId=${RUN_ID}`),
      crossSiteLoopbackRequest(`?runId=${RUN_ID}`),
    ]) {
      const res = await GET(request);
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toHaveProperty("error");
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockReadWebClientApiToken).not.toHaveBeenCalled();
  });

  it("returns 503 when the api boundary is unconfigured or invalid", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const unconfigured = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.headers.get("cache-control")).toBe("no-store");
    await expect(unconfigured.json()).resolves.toEqual({
      reason: "api boundary is not configured",
    });

    process.env.FLEET_API_URL = "   ";
    const blank = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(blank.status).toBe(503);
    await expect(blank.json()).resolves.toEqual({
      reason: "api boundary is not configured",
    });

    process.env.FLEET_API_URL = "http://env-api-1/some/path";
    const invalid = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(invalid.status).toBe(503);
    expect(invalid.headers.get("cache-control")).toBe("no-store");
    await expect(invalid.json()).resolves.toEqual({
      reason: "api boundary URL is invalid",
    });

    delete process.env.FLEET_API_URL;
    process.env.NEXT_PUBLIC_FLEET_API_URL = "ftp://env-api-2";
    const invalidFallback = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(invalidFallback.status).toBe(503);
    await expect(invalidFallback.json()).resolves.toEqual({
      reason: "api boundary URL is invalid",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses invalid runId, invalid cursor, or unexpected query keys with 400 and no value echo", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const cases = [
      "",
      "?runId=",
      "?runId=not-a-run-id",
      "?runId=run-81JB0000000000000000000000",
      `?runId=${RUN_ID}&cursor=-1`,
      `?runId=${RUN_ID}&cursor=1.5`,
      `?runId=${RUN_ID}&cursor=01`,
      `?runId=${RUN_ID}&cursor=99999999999999999999`,
      `?runId=${RUN_ID}&cursor=abc`,
      `?runId=${RUN_ID}&extra=1`,
      `?runId=${RUN_ID}&runId=${RUN_ID}`,
    ];

    for (const query of cases) {
      const res = await GET(sameOriginRequest(query));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.text();
      expect(JSON.parse(body)).toEqual({ error: "Bad Request" });
      // No supplied key or value is echoed back.
      expect(body).not.toContain("not-a-run-id");
      expect(body).not.toContain("extra");
      expect(body).not.toContain("cursor");
      expect(body).not.toContain(RUN_ID);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockReadWebClientApiToken).not.toHaveBeenCalled();
  });

  it("forwards a validated answer unchanged", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    mockReadWebClientApiToken.mockReturnValue("test-token-value");
    const body = {
      operationId: "operation-1",
      code: "OK",
      result: {
        outcome: "ok",
        exitCode: 0,
        lines: ["first"],
        nextCursor: 12,
        eof: false,
        redactedCount: 0,
      },
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(jsonResponse(200, body));

    const res = await GET(sameOriginRequest(`?runId=${RUN_ID}&cursor=12`));

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    await expect(res.json()).resolves.toEqual(body);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${UPSTREAM_URL}/v1/runs/${RUN_ID}/watch?cursor=12`);
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-token-value");
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);

    // Without a token no authorization header is sent.
    mockReadWebClientApiToken.mockReturnValue(null);
    fetchSpy.mockResolvedValue(jsonResponse(200, body));
    const withoutToken = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(withoutToken.status).toBe(200);
    const [plainUrl, plainInit] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(plainUrl).toBe(`${UPSTREAM_URL}/v1/runs/${RUN_ID}/watch`);
    expect((plainInit.headers as Record<string, string>).authorization).toBeUndefined();

    // A network failure is a 502, never an empty answer.
    fetchSpy.mockRejectedValue(new Error("fetch failed"));
    const failed = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(failed.status).toBe(502);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    await expect(failed.json()).resolves.toEqual({ reason: "fetch failed" });
  });

  it("passes a 501 through as not configured", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    fetchSpy.mockResolvedValue(jsonResponse(501, { code: "NOT_IMPLEMENTED" }));
    const notImplemented = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(notImplemented.status).toBe(501);
    await expect(notImplemented.json()).resolves.toEqual({
      reason: "api boundary is not configured",
    });
  });

  it("refuses an upstream body over the bound before reading it all", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const announced = new Response("{}", {
      headers: { "content-length": String(1_048_577) },
    });
    const announcedReader = vi.spyOn(announced.body!, "getReader");
    const announcedCancel = vi.spyOn(announced.body!, "cancel");
    const announcedJson = vi.spyOn(announced, "json");
    fetchSpy.mockResolvedValue(announced);

    const announcedResult = await GET(sameOriginRequest(`?runId=${RUN_ID}`));

    expect(announcedResult.status).toBe(502);
    await expect(announcedResult.json()).resolves.toEqual({
      reason: "api boundary answer too large",
    });
    expect(announcedReader).not.toHaveBeenCalled();
    expect(announcedCancel).toHaveBeenCalledTimes(1);
    expect(announcedJson).not.toHaveBeenCalled();

    const cancel = vi.fn();
    const counted = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1_048_577));
        },
        cancel,
      }),
    );
    const countedJson = vi.spyOn(counted, "json");
    fetchSpy.mockResolvedValue(counted);

    const countedResult = await GET(sameOriginRequest(`?runId=${RUN_ID}`));

    expect(countedResult.status).toBe(502);
    await expect(countedResult.json()).resolves.toEqual({
      reason: "api boundary answer too large",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(countedJson).not.toHaveBeenCalled();
  });

  it("refuses an upstream body with too many chunks", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cancel = vi.fn();
    const validBody = JSON.stringify({
      operationId: "operation-1",
      code: "OK",
      result: {
        outcome: "ok",
        exitCode: 0,
        lines: [],
        nextCursor: 0,
        eof: true,
        redactedCount: 0,
      },
    });
    const counted = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 1_025; index += 1) {
            controller.enqueue(new Uint8Array(0));
          }
          controller.enqueue(new TextEncoder().encode(validBody));
          controller.close();
        },
        cancel,
      }),
    );
    fetchSpy.mockResolvedValue(counted);

    const result = await GET(sameOriginRequest(`?runId=${RUN_ID}`));

    expect(result.status).toBe(502);
    await expect(result.json()).resolves.toEqual({
      reason: "api boundary answer too large",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("refuses an upstream answer that parseWatchEnvelope does not recognise", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const oversizedLines = new Array(2001).fill("line");
    const bodies = [
      "null",
      "undefined",
      "1",
      '"OK"',
      "true",
      "[]",
      "{}",
      "[1,,2]",
      JSON.stringify({ code: "OK", result: null }),
      JSON.stringify({ code: "OK", result: { outcome: "ok" }, extra: true }),
      JSON.stringify({
        code: "OK",
        result: {
          outcome: "ok",
          exitCode: 0,
          lines: oversizedLines,
          nextCursor: 1,
          eof: false,
          redactedCount: 0,
        },
      }),
      JSON.stringify({
        code: "INVALID_REQUEST",
        result: { outcome: "refused", exitCode: 1, reasonCode: "unknown-code" },
      }),
      JSON.stringify({
        code: "UNAVAILABLE",
        result: { outcome: "unavailable", exitCode: 1, reason: "unknown-reason" },
      }),
      '{"code":"OK","result":{"__proto__":{"outcome":"ok"}}}',
    ];

    for (const body of bodies) {
      fetchSpy.mockResolvedValue(new Response(body, { status: 200 }));
      const res = await GET(sameOriginRequest(`?runId=${RUN_ID}`));

      expect(res.status, body.slice(0, 80)).toBe(502);
      expect(res.headers.get("cache-control")).toBe("no-store");
      await expect(res.json()).resolves.toEqual({
        reason: "api boundary returned an unrecognised watch answer",
      });
    }
  });

  it("answers 404 with an empty body for an unrecognised 404 and 502 for any other unrecognised answer", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const unrecognised = { error: "not found" };

    fetchSpy.mockResolvedValue(jsonResponse(404, unrecognised));
    const missing = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    await expect(missing.json()).resolves.toEqual({});

    fetchSpy.mockResolvedValue(jsonResponse(200, unrecognised));
    const other = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(other.status).toBe(502);
    await expect(other.json()).resolves.toEqual({
      reason: "api boundary returned an unrecognised watch answer",
    });

    fetchSpy.mockResolvedValue(new Response("not json", { status: 404 }));
    const malformed = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(malformed.status).toBe(502);
    await expect(malformed.json()).resolves.toEqual({
      reason: "api boundary returned an unrecognised watch answer",
    });

    const typedNotFound = {
      operationId: "operation-1",
      code: "NOT_FOUND",
      result: { outcome: "not-found", exitCode: 1 },
    };
    fetchSpy.mockResolvedValue(jsonResponse(404, typedNotFound));
    const typed = await GET(sameOriginRequest(`?runId=${RUN_ID}`));
    expect(typed.status).toBe(404);
    await expect(typed.json()).resolves.toEqual(typedNotFound);
  });

  it("refuses a reason or reasonCode over the length cap", async () => {
    process.env.FLEET_API_URL = UPSTREAM_URL;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const overlong = "x".repeat(129);

    for (const result of [
      { outcome: "unavailable", exitCode: 1, reason: overlong },
      { outcome: "refused", exitCode: 1, reasonCode: overlong },
    ]) {
      fetchSpy.mockResolvedValue(
        jsonResponse(200, { operationId: "operation-1", code: "OK", result }),
      );
      const res = await GET(sameOriginRequest(`?runId=${RUN_ID}`));

      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toEqual({
        reason: "api boundary returned an unrecognised watch answer",
      });
    }
  });

  it("documents that the NEXT_PUBLIC origin value is visible to the browser", () => {
    const source = readFileSync(new URL("./route.ts", import.meta.url), "utf8");

    expect(source).toContain("`FLEET_API_URL` first");
    expect(source).toContain("`NEXT_PUBLIC_FLEET_API_URL` second");
    expect(source).toContain("value is visible to the browser");
    expect(source).not.toContain("browser never learns the API origin");
  });
});

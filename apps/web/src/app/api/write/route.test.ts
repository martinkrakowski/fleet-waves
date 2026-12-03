/**
 * Unit tests for the `POST /api/write` route (UI-T6b).
 *
 * The route handler is driven directly with constructed `Request` objects and
 * a stubbed global `fetch` standing in for the API boundary. The registry is
 * never accepted from the request: even a body that supplies one is refused
 * with the production map's 403.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWebSessionStoreForTests } from "../../../lib/write-proxy";

const { POST } = await import("./route");
const { POST: sessionPost } = await import("../session/route");

const API_BASE = "http://127.0.0.1:8090";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function writeRequest(body: unknown, overrides: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/write", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      "sec-fetch-site": "same-origin",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      ...overrides,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function establishSession(code: string): Promise<string> {
  const response = await sessionPost(
    new Request("http://localhost:3000/api/session", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        "sec-fetch-site": "same-origin",
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ code }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { webSessionId: string };
  return body.webSessionId;
}

describe("POST /api/write", () => {
  let originalFleetApiUrl: string | undefined;
  let originalNextPublicFleetApiUrl: string | undefined;
  const mockFetch = vi.fn();

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    process.env.FLEET_API_URL = API_BASE;
    resetWebSessionStoreForTests();
    vi.stubGlobal("fetch", mockFetch);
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetWebSessionStoreForTests();
  });

  it("returns 403 for a non-loopback Host without touching the api", async () => {
    const response = await POST(
      writeRequest({ operationId: "x" }, { host: "localhost.evil.com", origin: "http://localhost.evil.com" }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 415 for a non-JSON content type", async () => {
    const response = await POST(writeRequest("x", { "content-type": "text/plain" }));
    expect(response.status).toBe(415);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-object or prototype-polluting body", async () => {
    const arrayBody = await POST(writeRequest("[1]"));
    expect(arrayBody.status).toBe(400);
    const protoBody = await POST(writeRequest('{"__proto__":{}}'));
    expect(protoBody.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 401 for a missing or unknown web session header", async () => {
    const missing = await POST(writeRequest({ operationId: "append-evidence" }));
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    const unknown = await POST(
      writeRequest(
        { operationId: "append-evidence" },
        { "x-fleet-web-session": "no-such-session" },
      ),
    );
    expect(unknown.status).toBe(401);
    await expect(unknown.json()).resolves.toEqual({
      error: "Unauthorized: the web session is not established",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("ignores a registry supplied in the request body and refuses with 403", async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        sessionId: "api-session-1",
        secret: "api-secret-1",
        scopes: ["read", "message", "operate", "tail"],
        actor: "owner",
      }),
    );
    const webSessionId = await establishSession("login-code-1");
    const callsAfterLogin = mockFetch.mock.calls.length;
    expect(callsAfterLogin).toBe(1);

    const response = await POST(
      writeRequest(
        {
          operationId: "append-evidence",
          params: { attemptId: "a1" },
          registry: {
            "append-evidence": {
              id: "append-evidence",
              method: "POST",
              scope: "message",
              buildPath: () => "/v1/attempts/a1/evidence",
            },
          },
        },
        { "x-fleet-web-session": webSessionId },
      ),
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Forbidden: write operation is not enabled",
    });
    expect(mockFetch.mock.calls.length).toBe(callsAfterLogin);
  });

  it("refuses an unregistered operation for an established session with 403", async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        sessionId: "api-session-1",
        secret: "api-secret-1",
        scopes: ["read", "message"],
        actor: "owner",
      }),
    );
    const webSessionId = await establishSession("login-code-1");
    const callsAfterLogin = mockFetch.mock.calls.length;

    const response = await POST(
      writeRequest({ operationId: "not-in-map" }, { "x-fleet-web-session": webSessionId }),
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Forbidden: write operation is not enabled",
    });
    expect(mockFetch.mock.calls.length).toBe(callsAfterLogin);
  });

  it("returns 503 when the api boundary is not configured", async () => {
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    const response = await POST(writeRequest({ operationId: "anything" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "api boundary is not configured" });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

/**
 * Unit tests for the `POST /api/session` route (UI-T6b).
 *
 * The route handler is driven directly with constructed `Request` objects and
 * a stubbed global `fetch` standing in for the API boundary.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWebSessionStoreForTests } from "../../../lib/write-proxy";

const { POST } = await import("./route");

const API_BASE = "http://127.0.0.1:8090";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sessionRequest(
  body: unknown,
  overrides: Record<string, string> = {},
): Request {
  return new Request("http://localhost:3000/api/session", {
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

describe("POST /api/session", () => {
  let originalFleetApiUrl: string | undefined;
  let originalNextPublicFleetApiUrl: string | undefined;
  const mockFetch = vi.fn();

  beforeEach(() => {
    originalFleetApiUrl = process.env.FLEET_API_URL;
    originalNextPublicFleetApiUrl = process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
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

  it("returns 503 when the api boundary is not configured", async () => {
    const response = await POST(sessionRequest({ code: "c" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "api boundary is not configured" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:8090/base", "http://127.0.0.1:8090/?a=1", "http://name@127.0.0.1:8090", "ftp://127.0.0.1:8090"])("answers 503 with a fixed reason when the api address is not a bare origin: %s", async (address) => {
    process.env.FLEET_API_URL = address;
    const response = await POST(sessionRequest({ code: "c" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "api boundary URL is invalid" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-loopback Host before touching the api", async () => {
    process.env.FLEET_API_URL = API_BASE;
    const response = await POST(
      sessionRequest({ code: "c" }, { host: "localhost.evil.com", origin: "http://localhost.evil.com" }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 403 when Sec-Fetch-Site is missing or not same-origin", async () => {
    process.env.FLEET_API_URL = API_BASE;
    const missing = await POST(sessionRequest({ code: "c" }, { "sec-fetch-site": "" }));
    expect(missing.status).toBe(403);
    const crossSite = await POST(sessionRequest({ code: "c" }, { "sec-fetch-site": "cross-site" }));
    expect(crossSite.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 403 when the Origin does not match the Host", async () => {
    process.env.FLEET_API_URL = API_BASE;
    const response = await POST(sessionRequest({ code: "c" }, { origin: "http://localhost:3210" }));
    expect(response.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 415 for a non-JSON content type", async () => {
    process.env.FLEET_API_URL = API_BASE;
    const response = await POST(sessionRequest("code=c", { "content-type": "text/plain" }));
    expect(response.status).toBe(415);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-object body", async () => {
    process.env.FLEET_API_URL = API_BASE;
    const response = await POST(sessionRequest("[1]"));
    expect(response.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("exchanges a valid code through the api boundary and stores the web session", async () => {
    process.env.FLEET_API_URL = API_BASE;
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        sessionId: "api-session-1",
        secret: "api-secret-1",
        scopes: ["read", "message"],
        actor: "owner",
      }),
    );
    const response = await POST(sessionRequest({ code: "login-code-1" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as {
      webSessionId: string;
      scopes: string[];
      actor: string;
    };
    expect(body.actor).toBe("owner");
    expect(body.scopes).toEqual(["read", "message"]);
    expect(typeof body.webSessionId).toBe("string");
    expect(body.webSessionId.length).toBeGreaterThan(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_BASE}/sessions/login`);
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual(
      expect.objectContaining({ "x-fleet-session-login": "login-code-1" }),
    );
    expect(JSON.stringify(init.headers)).not.toContain("origin");
  });

  it("propagates the upstream refusal with no-store and never echoes the code", async () => {
    process.env.FLEET_API_URL = API_BASE;
    mockFetch.mockResolvedValue(
      jsonResponse(403, { error: "Forbidden: the web login code was refused" }),
    );
    const response = await POST(sessionRequest({ code: "the-secret-code" }));
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Forbidden: the web login code was refused",
    });
  });

  it("maps a malformed upstream answer to 502", async () => {
    process.env.FLEET_API_URL = API_BASE;
    mockFetch.mockResolvedValue(new Response("not json", { status: 200 }));
    const response = await POST(sessionRequest({ code: "c" }));
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("prefers FLEET_API_URL over NEXT_PUBLIC_FLEET_API_URL", async () => {
    process.env.FLEET_API_URL = "  http://127.0.0.1:8090  ";
    process.env.NEXT_PUBLIC_FLEET_API_URL = "http://127.0.0.1:9999";
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        sessionId: "s",
        secret: "sec",
        scopes: ["read"],
        actor: "owner",
      }),
    );
    await POST(sessionRequest({ code: "c" }));
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8090/sessions/login");
  });
});

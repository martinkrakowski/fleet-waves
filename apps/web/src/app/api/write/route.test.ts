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
import { parseActionResponse } from "../../attempt/attempt-actions";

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
    await expect(response.json()).resolves.toEqual({
      error: "api boundary is not configured",
      sent: false,
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:8090/base", "http://127.0.0.1:8090/?a=1", "http://name@127.0.0.1:8090", "ftp://127.0.0.1:8090"])("answers 503 with a fixed reason when the api address is not a bare origin: %s", async (address) => {
    process.env.FLEET_API_URL = address;
    const response = await POST(writeRequest({ operationId: "anything" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "api boundary URL is invalid", sent: false });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  const json = jsonResponse;
  const exchanged = () => json(200, { tokenId: "t", token: ["bearer", "1"].join("-"), scopes: ["operate"] });
  const rejected = (): Response => {
    throw new TypeError("Failed to fetch");
  };
  const unsent = (reason: string) => ({ status: "error", reason });
  const unsure = (reason: string) => ({ status: "unknown", reason });
  const refusedExchange = "the api boundary refused the token exchange";
  const badExchange = "the api boundary token exchange answer was unreadable";
  const tooLarge = "the api boundary answer exceeded the allowed size";
  const badAnswer = "the api boundary answer was unreadable";
  const serverError = "the api boundary failed the request";
  const after500 = unsure(serverError);

  // name, exchange answer, write answer, status, body, outcome
  it.each([
    ["the exchange is refused", () => json(500, {}), rejected, 502, { error: refusedExchange, sent: false }, unsent(refusedExchange)],
    ["the exchange is unreadable", () => new Response("no"), rejected, 502, { error: badExchange, sent: false }, unsent(badExchange)],
    ["the write fetch rejects", exchanged, rejected, 502, { error: "Failed to fetch" }, unsure("Failed to fetch")],
    ["the write answer is too large", exchanged, () => json(200, { pad: "x".repeat(1_048_576) }), 502, { error: tooLarge }, unsure(tooLarge)],
    ["a 200 answer is unreadable", exchanged, () => new Response("no"), 200, { error: badAnswer }, unsure(badAnswer)],
    ["a 500 answer carries a code", exchanged, () => json(500, { code: "INTERNAL" }), 500, { error: serverError }, after500],
    ["a 500 answer claims nothing was sent", exchanged, () => json(500, { sent: false }), 500, { error: serverError }, after500],
  ])("answers body and outcome when %s", async (_name, exchange, write, status, body, outcome) => {
    mockFetch.mockResolvedValueOnce(
      json(200, { sessionId: "s-1", secret: "s-2", scopes: ["operate"], actor: "owner" }),
    );
    const webSessionId = await establishSession("login-code-1");
    mockFetch.mockImplementation(async (url: unknown) =>
      String(url).endsWith("/sessions/exchange") ? exchange() : write(),
    );

    const response = await POST(
      writeRequest(
        { operationId: "stop", params: { attemptId: "a1" } },
        { "x-fleet-web-session": webSessionId },
      ),
    );
    const answer: unknown = await response.json();

    expect(response.status).toBe(status);
    expect(answer).toStrictEqual(body);
    expect(parseActionResponse("stop", response.status, answer)).toStrictEqual(outcome);
  });
});

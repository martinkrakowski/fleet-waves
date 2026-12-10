/**
 * Unit tests for the `POST /api/logout` route, driven directly with constructed
 * `Request` objects against the default web session store.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  exchangeLoginCode,
  getDefaultWebSessionStore,
  resetWebSessionStoreForTests,
} from "../../../lib/write-proxy";

const { POST } = await import("./route");

async function establishSession(): Promise<string> {
  const result = await exchangeLoginCode({
    body: { code: "login-code-1" },
    apiBaseUrl: "http://127.0.0.1:8090",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          sessionId: "api-session-1",
          secret: "api-secret-1",
          scopes: ["read"],
          actor: "owner",
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  expect(result.status).toBe(200);
  return (result.body as { webSessionId: string }).webSessionId;
}

function logoutRequest(headers: Record<string, string>, omit?: string): Request {
  const all: Record<string, string> = {
    host: "localhost:3000",
    "sec-fetch-site": "same-origin",
    origin: "http://localhost:3000",
    "content-type": "application/json",
    ...headers,
  };
  if (omit !== undefined) {
    delete all[omit];
  }
  return new Request("http://localhost:3000/api/logout", {
    method: "POST",
    headers: all,
    body: "{}",
  });
}

describe("POST /api/logout", () => {
  beforeEach(() => {
    resetWebSessionStoreForTests();
  });

  afterEach(() => {
    resetWebSessionStoreForTests();
  });

  it("returns 403 for non-loopback or cross-site requests", async () => {
    const webSessionId = await establishSession();
    const session = { "x-fleet-web-session": webSessionId };
    const requests = [
      logoutRequest({ ...session, host: "localhost.evil.com", origin: "http://localhost.evil.com" }),
      logoutRequest({ ...session, "sec-fetch-site": "cross-site" }),
      logoutRequest(session, "sec-fetch-site"),
      logoutRequest({ ...session, origin: "http://localhost:3210" }),
    ];
    for (const request of requests) {
      const response = await POST(request);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(getDefaultWebSessionStore().get(webSessionId)).not.toBeNull();
  });

  it("returns 401 when the web session header is missing", async () => {
    const response = await POST(logoutRequest({}));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("removes the session and answers 200 with no-store", async () => {
    const webSessionId = await establishSession();
    const response = await POST(logoutRequest({ "x-fleet-web-session": webSessionId }));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ok: true, removed: true });
    expect(getDefaultWebSessionStore().get(webSessionId)).toBeNull();
  });
});

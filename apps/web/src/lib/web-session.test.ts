/**
 * Unit tests for the browser session exchange helpers (UI-T6b).
 *
 * `apps/web` has no jsdom: every test injects fake `location`, `history`,
 * `Storage` and `fetch` objects, and the real `bootstrapWebSession` /
 * `postWriteOperation` are driven end to end against them.
 */

import { describe, expect, it } from "vitest";
import {
  LOGIN_CODE_MAX_LENGTH,
  WEB_SESSION_HEADER,
  WEB_SESSION_STORAGE_KEY,
  bootstrapWebSession,
  clearStoredWebSessionId,
  extractFragmentLoginCode,
  postWriteOperation,
  readStoredWebSessionId,
  stripUrlFragment,
  writeStoredWebSessionId,
  type WebSessionStorage,
} from "./web-session";

class FakeStorage implements WebSessionStorage {
  readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class ThrowingStorage implements WebSessionStorage {
  getItem(): string | null {
    throw new Error("SecurityError");
  }

  setItem(): void {
    throw new Error("SecurityError");
  }

  removeItem(): void {
    throw new Error("SecurityError");
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const LOCATION_WITH_CODE = {
  hash: "#Zm9vYmFy",
  pathname: "/session",
  search: "",
};

function okExchangeFetch(): typeof fetch {
  return (async () =>
    jsonResponse(200, {
      webSessionId: "web-session-1",
      scopes: ["read", "message"],
      actor: "owner",
    })) as typeof fetch;
}

describe("extractFragmentLoginCode", () => {
  it("reads a bare code, a # fragment, and code=/token= prefixes", () => {
    expect(extractFragmentLoginCode("Zm9vYmFy")).toBe("Zm9vYmFy");
    expect(extractFragmentLoginCode("#Zm9vYmFy")).toBe("Zm9vYmFy");
    expect(extractFragmentLoginCode("#code=Zm9vYmFy")).toBe("Zm9vYmFy");
    expect(extractFragmentLoginCode("#token=Zm9vYmFy")).toBe("Zm9vYmFy");
  });

  it("returns null for empty, oversized, or malformed fragments", () => {
    expect(extractFragmentLoginCode("")).toBeNull();
    expect(extractFragmentLoginCode("#")).toBeNull();
    expect(extractFragmentLoginCode("#code=")).toBeNull();
    expect(extractFragmentLoginCode("a b")).toBeNull();
    expect(extractFragmentLoginCode("a/b")).toBeNull();
    expect(extractFragmentLoginCode("#a\nb")).toBeNull();
    expect(extractFragmentLoginCode("#".concat("a".repeat(LOGIN_CODE_MAX_LENGTH + 1)))).toBeNull();
    expect(extractFragmentLoginCode("#".concat("a".repeat(LOGIN_CODE_MAX_LENGTH)))).toBe("a".repeat(LOGIN_CODE_MAX_LENGTH));
  });
});

describe("stripUrlFragment", () => {
  it("replaces the history entry with the fragment-free url and never throws", () => {
    const calls: Array<{ data: unknown; unused: string; url?: string | null }> = [];
    const history = {
      replaceState(data: unknown, unused: string, url?: string | null): void {
        calls.push({ data, unused, url });
      },
    };
    stripUrlFragment({ hash: "#code", pathname: "/session", search: "?x=1" }, history);
    expect(calls).toEqual([{ data: null, unused: "", url: "/session?x=1" }]);
  });

  it("swallows a refused replaceState", () => {
    const history = {
      replaceState(): void {
        throw new Error("SecurityError");
      },
    };
    expect(() =>
      stripUrlFragment({ hash: "#code", pathname: "/session", search: "" }, history),
    ).not.toThrow();
  });
});

describe("storage helpers", () => {
  it("round-trips the session id through sessionStorage only", () => {
    const storage = new FakeStorage();
    expect(readStoredWebSessionId(storage)).toBeNull();
    expect(writeStoredWebSessionId("web-1", storage)).toBe(true);
    expect(storage.map.get(WEB_SESSION_STORAGE_KEY)).toBe("web-1");
    expect(readStoredWebSessionId(storage)).toBe("web-1");
    clearStoredWebSessionId(storage);
    expect(readStoredWebSessionId(storage)).toBeNull();
  });

  it("returns null/false instead of throwing when storage is unavailable", () => {
    const storage = new ThrowingStorage();
    expect(readStoredWebSessionId(storage)).toBeNull();
    expect(writeStoredWebSessionId("web-1", storage)).toBe(false);
    expect(() => clearStoredWebSessionId(storage)).not.toThrow();
  });
});

describe("bootstrapWebSession", () => {
  it("exchanges the fragment code, strips the fragment first, and stores the session", async () => {
    const storage = new FakeStorage();
    const replaceCalls: Array<string | null | undefined> = [];
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      fetchCalls.push({ url: String(url), init: init as RequestInit | undefined });
      return jsonResponse(200, {
        webSessionId: "web-session-1",
        scopes: ["read", "message"],
        actor: "owner",
      });
    }) as typeof fetch;

    const result = await bootstrapWebSession({
      location: LOCATION_WITH_CODE,
      history: {
        replaceState(_data: unknown, _unused: string, url?: string | null): void {
          replaceCalls.push(url ?? null);
        },
      },
      storage,
      fetchImpl,
    });

    expect(result).toEqual({
      status: "authenticated",
      webSessionId: "web-session-1",
      scopes: ["read", "message"],
      actor: "owner",
    });
    expect(replaceCalls).toEqual(["/session"]);
    expect(fetchCalls).toEqual([
      {
        url: "/api/session",
        init: expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ code: "Zm9vYmFy" }),
        }),
      },
    ]);
    expect(storage.map.get(WEB_SESSION_STORAGE_KEY)).toBe("web-session-1");
  });

  it("reports the stored session when no fragment is present", async () => {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-2", storage);

    const result = await bootstrapWebSession({
      location: { hash: "", pathname: "/session", search: "" },
      history: { replaceState(): void {} },
      storage,
      fetchImpl: okExchangeFetch(),
    });

    expect(result).toEqual({ status: "existing", webSessionId: "web-session-2" });
  });

  it("reports unauthenticated when no fragment and no stored session exist", async () => {
    const result = await bootstrapWebSession({
      location: { hash: "", pathname: "/session", search: "" },
      history: { replaceState(): void {} },
      storage: new FakeStorage(),
      fetchImpl: okExchangeFetch(),
    });

    expect(result).toEqual({
      status: "unauthenticated",
      reason: "no login code in the url fragment",
    });
  });

  it("reports unauthenticated without writing storage on a non-200 answer", async () => {
    const storage = new FakeStorage();
    const result = await bootstrapWebSession({
      location: LOCATION_WITH_CODE,
      history: { replaceState(): void {} },
      storage,
      fetchImpl: (async () => jsonResponse(403, { error: "Forbidden: the web login code was refused" })) as typeof fetch,
    });

    expect(result).toEqual({
      status: "unauthenticated",
      reason: "the session exchange answered 403",
    });
    expect(storage.map.size).toBe(0);
  });

  it("reports unauthenticated when the answer is not the expected object", async () => {
    const result = await bootstrapWebSession({
      location: LOCATION_WITH_CODE,
      history: { replaceState(): void {} },
      storage: new FakeStorage(),
      fetchImpl: (async () => jsonResponse(200, { webSessionId: "" })) as typeof fetch,
    });

    expect(result.status).toBe("unauthenticated");
  });

  it("reports unauthenticated on a network failure with a host-free reason", async () => {
    const result = await bootstrapWebSession({
      location: LOCATION_WITH_CODE,
      history: { replaceState(): void {} },
      storage: new FakeStorage(),
      fetchImpl: (async () => {
        throw new Error("fetch failed: https://secret-api-host.internal/sessions/login");
      }) as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: "unauthenticated",
      reason: "request failed",
    });
  });

  it("reports unauthenticated when the exchange exceeds the timeout", async () => {
    const result = await bootstrapWebSession({
      location: LOCATION_WITH_CODE,
      history: { replaceState(): void {} },
      storage: new FakeStorage(),
      fetchImpl: ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("The operation was aborted"));
          });
        })) as unknown as typeof fetch,
      timeoutMs: 5,
    });

    expect(result).toEqual({
      status: "unauthenticated",
      reason: "The operation was aborted",
    });
  });
});

describe("postWriteOperation", () => {
  it("sends the session header and the operation body and returns the proxy answer", async () => {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-1", storage);
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: unknown, init: unknown) => {
      fetchCalls.push({ url: String(url), init: init as RequestInit | undefined });
      return jsonResponse(200, { status: 200, body: { done: true } });
    }) as typeof fetch;

    const result = await postWriteOperation({
      operationId: "append-evidence",
      params: { attemptId: "a1" },
      payload: { text: "hello" },
      storage,
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, status: 200, body: { status: 200, body: { done: true } } });
    expect(fetchCalls[0]?.url).toBe("/api/write");
    expect(fetchCalls[0]?.init?.headers).toEqual(
      expect.objectContaining({ [WEB_SESSION_HEADER]: "web-session-1" }),
    );
    expect(fetchCalls[0]?.init?.body).toBe(
      JSON.stringify({ operationId: "append-evidence", params: { attemptId: "a1" }, payload: { text: "hello" } }),
    );
  });

  it("reports a proxy refusal with its error string", async () => {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-1", storage);
    const result = await postWriteOperation({
      operationId: "append-evidence",
      storage,
      fetchImpl: (async () =>
        jsonResponse(403, { error: "Forbidden: write operation is not enabled" })) as typeof fetch,
    });

    expect(result).toEqual({
      ok: false,
      status: 403,
      error: "Forbidden: write operation is not enabled",
      body: { error: "Forbidden: write operation is not enabled" },
    });
  });

  it("preserves the api envelope on a non-2xx proxy answer", async () => {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-1", storage);
    const result = await postWriteOperation({
      operationId: "append-evidence",
      storage,
      fetchImpl: (async () =>
        jsonResponse(
          409,
          { code: "CONFLICT", result: { outcome: "refused", reason: "run-owned", runId: "run-9" } },
        )) as typeof fetch,
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a failure result");
    }
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      code: "CONFLICT",
      result: { outcome: "refused", reason: "run-owned", runId: "run-9" },
    });
  });

  it("reports a missing stored session without calling fetch", async () => {
    let called = 0;
    const result = await postWriteOperation({
      operationId: "append-evidence",
      storage: new FakeStorage(),
      fetchImpl: (async () => {
        called += 1;
        return jsonResponse(200, {});
      }) as typeof fetch,
    });

    expect(result).toEqual({
      ok: false,
      status: null,
      error: "no web session is stored in this tab",
    });
    expect(called).toBe(0);
  });

  it("reports a network failure with a host-free reason", async () => {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-1", storage);
    const result = await postWriteOperation({
      operationId: "append-evidence",
      storage,
      fetchImpl: (async () => {
        throw new Error("fetch failed: https://secret-api-host.internal/v1/attempts");
      }) as unknown as typeof fetch,
    });

    expect(result).toEqual({ ok: false, status: null, error: "request failed" });
  });
});

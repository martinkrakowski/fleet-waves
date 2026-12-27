/**
 * Unit tests for the browser session exchange helpers (UI-T6b).
 *
 * `apps/web` has no jsdom: every test injects fake `location`, `history`,
 * `Storage` and `fetch` objects, and the real `bootstrapWebSession` /
 * `postWriteOperation` are driven end to end against them.
 */

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  noAnswerArrived,
  parseActionResponse,
  requestAttemptAcceptance,
  timeLimitReason,
  unknownTitle,
  writeAnswerPayload,
  WRITE_LIMIT_MS,
} from "../app/attempt/attempt-actions";
import { submitConductorHalt, submitRunStop } from "../app/conductor/run-controls";
import { revokeApiToken } from "../app/tokens/token-actions";
import { mapWriteFailure } from "./api/board-actions";
import { describeFailure } from "./api/describe-failure";
import { exchangeLoginCode, WebSessionStore } from "./write-proxy";
import {
  LOGIN_CODE_MAX_LENGTH,
  WEB_LOGOUT_PATH,
  WEB_SESSION_HEADER,
  WEB_SESSION_STORAGE_KEY,
  bootstrapWebSession,
  clearStoredWebSessionId,
  extractFragmentLoginCode,
  logoutWebSession,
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

const LATE_LOGIN = "the web login was not answered in time; the login code may be spent";
const LATE_WRITE = "the request timed out and the outcome is unknown";
const CUT_WRITE = "the answer was cut off; the outcome is unknown";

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
      reason: "Forbidden: the web login code was refused",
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
      reason: LATE_LOGIN,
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
      sent: false,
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
    expect(result).not.toHaveProperty("sent");
  });

  async function writeAnswering(status: number): Promise<FakeStorage> {
    const storage = new FakeStorage();
    writeStoredWebSessionId("web-session-1", storage);
    const result = await postWriteOperation({
      operationId: "append-evidence",
      storage,
      fetchImpl: (async () => jsonResponse(status, { error: "refused" })) as typeof fetch,
    });
    expect(result).toEqual({ ok: false, status, error: "refused", body: { error: "refused" } });
    return storage;
  }

  it("clears stored web session id when postWriteOperation receives 401", async () => {
    expect(readStoredWebSessionId(await writeAnswering(401))).toBeNull();
  });

  it("keeps the stored web session id on 403", async () => {
    expect(readStoredWebSessionId(await writeAnswering(403))).toBe("web-session-1");
  });
});

function signedIn(): FakeStorage {
  const storage = new FakeStorage();
  writeStoredWebSessionId("web-session-1", storage);
  return storage;
}

describe("logoutWebSession", () => {
  it("posts the session header to the logout route and clears the stored id on 200", async () => {
    const storage = signedIn();
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return jsonResponse(200, { ok: true, removed: true });
    }) as typeof fetch;

    expect(await logoutWebSession({ storage, fetchImpl })).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(WEB_LOGOUT_PATH);
    expect(calls[0]?.init).toEqual(expect.objectContaining({ method: "POST", body: "{}" }));
    expect(calls[0]?.init?.headers).toEqual(
      expect.objectContaining({ [WEB_SESSION_HEADER]: "web-session-1" }),
    );
    expect(readStoredWebSessionId(storage)).toBeNull();
  });

  it("clears stored web session id even when logout fetch fails", async () => {
    const storage = signedIn();
    const result = await logoutWebSession({
      storage,
      fetchImpl: (async () => {
        throw new Error("fetch failed: https://secret-api-host.internal/api/logout");
      }) as unknown as typeof fetch,
    });

    expect(result).toEqual({ ok: false, error: "request failed" });
    expect(readStoredWebSessionId(storage)).toBeNull();
  });

  it("reports a refusal status and clears the stored id", async () => {
    const storage = signedIn();
    const result = await logoutWebSession({
      storage,
      fetchImpl: (async () => jsonResponse(403, {})) as typeof fetch,
    });

    expect(result).toEqual({ ok: false, error: "the logout route answered 403" });
    expect(readStoredWebSessionId(storage)).toBeNull();
  });

  it("answers ok without a request when no session is stored", async () => {
    let called = 0;
    const result = await logoutWebSession({
      storage: new FakeStorage(),
      fetchImpl: (async () => {
        called += 1;
        return jsonResponse(200, {});
      }) as typeof fetch,
    });

    expect(result).toEqual({ ok: true });
    expect(called).toBe(0);
  });
});

/** Logs in against an answer the test gives, with a fresh login code in the fragment. */
function loginWith(fetchImpl: typeof fetch, timeoutMs?: number) {
  return bootstrapWebSession({
    location: LOCATION_WITH_CODE,
    history: { replaceState(): void {} },
    storage: new FakeStorage(),
    fetchImpl,
    timeoutMs,
  });
}

describe("the reason a refused login shows", () => {
  const upstreamLogin = async (upstream: () => Response | Promise<Response>, limits = {}) => {
    const answer = await exchangeLoginCode({
      body: { code: "c" },
      apiBaseUrl: "http://127.0.0.1:1",
      store: new WebSessionStore(),
      fetchImpl: (async () => upstream()) as typeof fetch,
      limits,
    });
    return loginWith((async () => jsonResponse(answer.status, answer.body)) as typeof fetch);
  };

  it.each([
    [() => jsonResponse(403, {}), "Forbidden: the web login code was refused"],
    [() => jsonResponse(500, {}), "the api boundary refused the web login"],
    [() => jsonResponse(200, {}), "the api boundary web login answer was unreadable"],
    [() => new Response("x".repeat(70_000)), "the api boundary answer exceeded the allowed size"],
    [() => new Response(new ReadableStream()), "the api boundary did not answer the web login in time; the login code may be spent"],
  ])("is the fixed one of the server", async (upstream, reason) => {
    expect(await upstreamLogin(upstream, { sessionMs: 10 })).toEqual({ status: "unauthenticated", reason });
  });

  it.each([
    [{}, new WebSessionStore(), "Bad Request: the login code is missing or malformed"],
    [{ code: "c" }, Object.assign(new WebSessionStore(), { tryReserveSlot: () => false }), "Service Unavailable: the web session store is full"],
  ])("is the one the server gives before it asks the api boundary", async (body, store, reason) => {
    const answer = await exchangeLoginCode({ body, apiBaseUrl: "http://127.0.0.1:1", store });
    const result = await loginWith((async () => jsonResponse(answer.status, answer.body)) as typeof fetch);
    expect(result).toEqual({ status: "unauthenticated", reason });
  });

  it.each([
    [400, "Bad Request: the login code is missing or malformed"],
    [503, "api boundary is not configured"],
    [503, "Service Unavailable: the web session store is full"],
  ])("is shown for %i", async (status, error) => {
    const result = await loginWith((async () => jsonResponse(status, { error })) as typeof fetch);
    expect(result).toEqual({ status: "unauthenticated", reason: error });
  });

  it.each([
    [502, { error: "upstream said: token abc at host.internal" }],
    [500, { error: "Forbidden: the web login code was refused" }],
    [502, { error: ["the api boundary refused the web login"] }],
    [502, null],
  ])("is only the status for another text with %i", async (status, body) => {
    const result = await loginWith((async () => jsonResponse(status, body)) as typeof fetch);
    expect(result).toEqual({ status: "unauthenticated", reason: `the session exchange answered ${status}` });
  });
});

type BodyFault = "no headers" | "stalled" | "endless" | "cut" | "cut after complete JSON";

/**
 * A loopback server that sends headers and then a faulty body; `closed` settles
 * with its connection. `run` gets the limit to use: the headers must arrive
 * within it on a slow machine too. A cut answer ends by itself, so its limit
 * only has to be out of reach.
 */
async function faulty(
  status: number,
  fault: BodyFault,
  run: (fetchImpl: typeof fetch, timeoutMs: number) => Promise<void>,
) {
  const closed: Promise<unknown>[] = [];
  const server = createServer((_request, response) => {
    closed.push(new Promise((resolve) => response.on("close", resolve)));
    if (fault === "no headers") return;
    response.writeHead(status, { "content-type": "application/json" });
    if (fault === "cut after complete JSON") {
      response.write('{"code":"OK","result":{"outcome":"stopped"}}', () => response.destroy());
      return;
    }
    response.write('{"pad":"', () => fault === "cut" && response.destroy());
    if (fault === "endless") {
      const drip = setInterval(() => response.write("x"), 10);
      response.on("close", () => clearInterval(drip));
    }
  });
  // Memory is collected throughout: a limit must hold without luck.
  setFlagsFromString("--expose-gc");
  const collecting = setInterval(runInNewContext("gc") as () => void, 50);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await run((input, init) => fetch(`${base}${String(input)}`, init), fault.startsWith("cut") ? 4_000 : 600);
    expect(closed).toHaveLength(1);
    await closed[0];
  } finally {
    clearInterval(collecting);
    server.closeAllConnections();
    server.close();
  }
}

describe("the time limit covers the answer body", () => {
  it.each([
    [200, "stalled", LATE_WRITE],
    [200, "endless", LATE_WRITE],
    [409, "stalled", LATE_WRITE],
    [200, "cut", CUT_WRITE],
    [200, "cut after complete JSON", CUT_WRITE],
    [409, "cut", CUT_WRITE],
  ] as const)("makes a write with status %i and a %s body unknown", async (status, fault, error) => {
    await faulty(status, fault, async (fetchImpl, timeoutMs) => {
      const result = await postWriteOperation({ operationId: "stop", storage: signedIn(), fetchImpl, timeoutMs });
      expect(result).toEqual({ ok: false, status: null, error, incomplete: error === CUT_WRITE ? "cut" : "late" });
      expect(parseActionResponse("stop", null, { error }).status).toBe("unknown");
    });
  });

  it("makes an acceptance with a stalled body unknown", () =>
    faulty(200, "stalled", async (fetchImpl, timeoutMs) => {
      const outcome = await requestAttemptAcceptance(
        { attemptId: "a1", candidateHeadSha: "a".repeat(40), reviewerModel: "m" },
        (input) => postWriteOperation({ ...input, storage: signedIn(), fetchImpl, timeoutMs }),
      );
      expect(outcome).toMatchObject({ ok: false, kind: "timeout" });
    }));

  it("drops the session of a 401 with a late body", () =>
    faulty(401, "stalled", async (fetchImpl, timeoutMs) => {
      const storage = signedIn();
      await postWriteOperation({ operationId: "stop", storage, fetchImpl, timeoutMs });
      expect(readStoredWebSessionId(storage)).toBeNull();
    }));

  it.each([
    [200, "stalled", LATE_LOGIN],
    [200, "cut", "the session exchange answer was unreadable"],
    [504, "endless", LATE_LOGIN],
  ] as const)("ends a login with status %i and a %s body", (status, fault, reason) =>
    faulty(status, fault, async (fetchImpl, timeoutMs) => {
      expect(await loginWith(fetchImpl, timeoutMs)).toEqual({ status: "unauthenticated", reason });
    }));

  it("ends a body that does not follow the signal, also one asked for after the limit", async () => {
    for (const delayMs of [0, 30]) {
      const cancel = vi.fn();
      const fetchImpl = (async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return new Response(new ReadableStream({ cancel }));
      }) as typeof fetch;
      const result = await postWriteOperation({ operationId: "stop", storage: signedIn(), fetchImpl, timeoutMs: 10 });
      expect(result).toEqual({ ok: false, status: null, error: LATE_WRITE, incomplete: "late" });
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it("clears its timer and stops listening, however the call ends", async () => {
    vi.useFakeTimers();
    try {
      const fail = (controller: ReadableStreamDefaultController) => controller.error(new Error("cut"));
      for (const answer of [
        () => jsonResponse(200, {}),
        () => new Response(new ReadableStream({ pull: fail })),
        () => new Response(null, { status: 204 }),
        () => Promise.reject(new Error("fetch failed")),
      ]) {
        const removed: string[] = [];
        const fetchImpl = (async (_input: unknown, init: RequestInit) => {
          vi.spyOn(init.signal as AbortSignal, "removeEventListener").mockImplementation((type) => removed.push(type));
          return answer();
        }) as typeof fetch;
        await postWriteOperation({ operationId: "stop", storage: signedIn(), fetchImpl });
        expect(vi.getTimerCount()).toBe(0);
        const listened = await Promise.resolve().then(answer).then((response) => response.body !== null, () => false);
        expect(removed).toHaveLength(listened ? 1 : 0);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what an attempt write with no usable answer says", () => {
  const RAN = "The action may have been carried out or may still be going on.";
  const CUT = "The answer was cut off; the action may have been carried out or may still be going on.";
  const late = (seconds: number) => `No complete answer arrived within ${seconds} seconds. ${RAN}`;
  const WRITES = ["reconcile", "stop", "collect", "acceptance"] as const;
  const TITLES = {
    reconcile: ["Reconcile: no answer", "Reconcile outcome unknown"],
    stop: ["Stop: no answer", "Stop outcome unknown"],
    collect: ["Collect artifacts: no answer", "Collect artifacts outcome unknown"],
    acceptance: ["Request acceptance: no answer", "Acceptance outcome unknown."],
  };

  async function said(write: (typeof WRITES)[number], fetchImpl: typeof fetch, timeoutMs?: number) {
    const send = (input: Parameters<typeof postWriteOperation>[0]) =>
      postWriteOperation({ ...input, storage: signedIn(), fetchImpl, timeoutMs });
    if (write === "acceptance") {
      const input = { attemptId: "a1", candidateHeadSha: "a".repeat(40), reviewerModel: "m" };
      const outcome = await requestAttemptAcceptance(input, send);
      if (outcome.ok || !("noAnswer" in outcome || outcome.kind === "unknown" || outcome.kind === "timeout")) return outcome;
      return { title: unknownTitle(write, "noAnswer" in outcome && outcome.noAnswer === true), reason: outcome.reason };
    }
    const result = await send({ operationId: write });
    const outcome = parseActionResponse(write, result.status, writeAnswerPayload(result));
    if (outcome.status !== "unknown") return outcome;
    return { title: unknownTitle(write, noAnswerArrived(result)), reason: outcome.reason };
  }

  const cases = WRITES.flatMap((write) => [
    [write, 200, "cut", 1, CUT] as const,
    [write, 200, "cut after complete JSON", 1, CUT] as const,
    [write, 200, "stalled", 1, late(WRITE_LIMIT_MS[write] / 1000)] as const,
    [write, 200, "no headers", 0, timeLimitReason(WRITE_LIMIT_MS[write])] as const,
  ]);

  it.each([...cases, ...[401, 403, 409, 503].map((status) => ["stop", status, "cut", 1, CUT] as const)])(
    "%s with status %i and %s",
    (write, status, fault, title, reason) =>
      faulty(status, fault, async (fetchImpl, timeoutMs) => {
        expect(await said(write, fetchImpl, timeoutMs)).toEqual({ title: TITLES[write][title], reason });
      }),
  );

  it.each(WRITES)("%s with a connection that fails says that no answer arrived", async (write) => {
    const failing = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    expect(await said(write, failing)).toEqual({
      title: TITLES[write][0],
      reason: `No answer arrived; the action may have been carried out or may still be going on.`,
    });
  });
});

describe("a write that gets no headers within the limit", () => {
  const aborted = () => new DOMException("This operation was aborted", "AbortError");
  const silent = ((_input: unknown, init: RequestInit) =>
    new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(aborted())))) as typeof fetch;

  it("is a passed time limit to an attempt action, acceptance, the board and tokens", () =>
    faulty(200, "no headers", async (fetchImpl, timeoutMs) => {
      const result = await postWriteOperation({ operationId: "stop", storage: signedIn(), fetchImpl, timeoutMs });
      expect(result).toEqual({ ok: false, status: null, error: LATE_WRITE });
      if (result.ok) return;
      const action = parseActionResponse("stop", result.status, writeAnswerPayload(result));
      expect(action).toEqual({ status: "unknown", reason: timeLimitReason(WRITE_LIMIT_MS.stop) });
      const input = { attemptId: "a1", candidateHeadSha: "a".repeat(40), reviewerModel: "m" };
      const accepted = await requestAttemptAcceptance(input, async () => result);
      expect(accepted).toEqual({ ok: false, kind: "timeout", reason: timeLimitReason(WRITE_LIMIT_MS.acceptance), noAnswer: true });
      expect(mapWriteFailure(result)).toMatchObject({ code: "timeout", reason: LATE_WRITE });
      expect(await revokeApiToken("t1", async () => result)).toMatchObject({ reason: LATE_WRITE });
    }));

  it("shows the same text to run stop, halt and logout", async () => {
    const options = () => ({ storage: signedIn(), fetchImpl: silent, timeoutMs: 10 });
    const unavailable = { status: "unavailable", reason: LATE_WRITE };
    expect(await submitRunStop("r1", "graceful", 1, options())).toEqual(unavailable);
    expect(await submitConductorHalt(options())).toEqual(unavailable);
    expect(await logoutWebSession(options())).toEqual({ ok: false, error: LATE_WRITE });
  });

  it("keeps every fixed text that passes through describeFailure unchanged", () => {
    const source = readFileSync(new URL("./web-session.ts", import.meta.url), "utf8");
    const thrown = [...source.matchAll(/new Error\((\w+)\)/g)].map((match) => match[1]);
    expect(thrown.length).toBeGreaterThan(0);
    for (const name of thrown) {
      const text = new RegExp(`const ${name} = "([^"]*)";`).exec(source)?.[1] ?? "";
      expect(describeFailure(new Error(text))).toBe(text);
    }
  });
});

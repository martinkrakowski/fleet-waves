import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as proxyGet, POST as proxyPost } from "../../app/settings/proxy/[operation]/route";
import { POST as sessionPost } from "../../app/settings/session/route";
import { MAX_SETUP_PROXY_REQUEST_BYTES } from "./proxy";
import { configureSetupRuntime, resetSetupRuntime } from "./runtime";
import { MAX_SETUP_EXCHANGE_BYTES } from "./session";

/** Synthetic fixtures, never credentials. */
const SYNTHETIC_TOKEN = ["test", "fixture", "token", "0a".repeat(8)].join("-");
const SYNTHETIC_SESSION_ID = "TEST_FIXTURE_SESSION_ID_0123456789abcdef";
const WRONG_FIXTURE_TOKEN = ["wrong-token", "1b".repeat(8)].join("-");
const WEB_PORT = 4173;

type RecordedCall = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
};

type RouteContext = { readonly params: Promise<{ readonly operation: string }> };

let dir: string;
let socketPath: string;
let server: Server;
let calls: RecordedCall[];
let onActivity: () => void;

function request(path: string, options?: RequestInit): Request {
  return new Request(`http://127.0.0.1:${WEB_PORT}${path}`, options);
}

function headers(extra: Record<string, string> = {}): Headers {
  return new Headers({
    host: `127.0.0.1:${WEB_PORT}`,
    origin: `http://127.0.0.1:${WEB_PORT}`,
    "sec-fetch-site": "same-origin",
    ...extra,
  });
}

function context(operation: string): RouteContext {
  return { params: Promise.resolve({ operation }) };
}

function sessionHeaders(extra: Record<string, string> = {}): Headers {
  return headers({ "x-fleet-setup-session": SYNTHETIC_SESSION_ID, ...extra });
}

async function exchange(body: string = JSON.stringify({ token: SYNTHETIC_TOKEN })): Promise<Response> {
  return sessionPost(
    request("/settings/session", { method: "POST", headers: headers(), body }),
  );
}

async function openSession(): Promise<void> {
  const response = await exchange();
  expect(response.status).toBe(200);
}

function requestWithGetBody(path: string, body: Uint8Array, extra: Record<string, string> = {}): Request {
  const base = request(path, { headers: sessionHeaders(extra) });
  return {
    method: "GET",
    url: base.url,
    headers: base.headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    }),
  } as unknown as Request;
}

function requestWithFailingBody(path: string, method: string, usedHeaders: Headers): Request {
  const base = request(path, { method, headers: usedHeaders });
  return {
    method: base.method,
    url: base.url,
    headers: base.headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("body stream failure"));
      },
    }),
  } as unknown as Request;
}

function headerText(response: Response): string {
  return Array.from(response.headers.entries())
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

describe("setup session and proxy routes", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fleet-setup-routes-"));
    chmodSync(dir, 0o700);
    socketPath = join(dir, "setup.sock");
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      calls.push({
        method: req.method ?? "",
        path: req.url ?? "",
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      });
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        const body = raw.toString("utf8");
        if (req.url === "/setup/write" && body === '{"refuse":true}') {
          res.writeHead(403, { "content-type": "application/json", "set-cookie": "leak=1", "x-upstream": "internal" });
          res.end(JSON.stringify({ error: "upstream refusal", echo: SYNTHETIC_TOKEN }));
          return;
        }
        if (req.url === "/setup/doctor" && body === '{"echo":true}') {
          res.writeHead(200, { "content-type": "application/json" });
          res.write(`{"detail":"${SYNTHETIC_TOKEN.slice(0, 7)}`);
          res.end(`${SYNTHETIC_TOKEN.slice(7)}"}`);
          return;
        }
        if (req.url === "/setup/doctor" && body.startsWith('{"cutAfter":')) {
          // What the API does with an interrupted report: the lines, then a dropped connection.
          const { cutAfter } = JSON.parse(body) as { cutAfter: number };
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.flushHeaders();
          res.write('{"line":true}\n'.repeat(cutAfter));
          setImmediate(() => res.destroy());
          return;
        }
        if (req.url === "/setup/state" && raw.length > 0) {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(raw);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
  });

  beforeEach(() => {
    calls = [];
    onActivity = vi.fn(() => undefined);
    resetSetupRuntime();
    configureSetupRuntime({
      token: SYNTHETIC_TOKEN,
      socketPath,
      webPort: WEB_PORT,
      randomId: () => SYNTHETIC_SESSION_ID,
      onActivity,
    });
  });

  afterAll(async () => {
    resetSetupRuntime();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves nothing outside setup mode", async () => {
    resetSetupRuntime();
    const session = await exchange();
    const state = await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context("state"));
    const write = await proxyPost(
      request("/settings/proxy/write", { method: "POST", headers: sessionHeaders(), body: "{}" }),
      context("write"),
    );
    expect(session.status).toBe(404);
    expect(state.status).toBe(404);
    expect(write.status).toBe(404);
    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("refuses a cross-site or wrong-host request on both routes", async () => {
    const cases: readonly { readonly extra: Record<string, string>; readonly reason: string }[] = [
      { extra: { "sec-fetch-site": "cross-site" }, reason: "cross-site" },
      { extra: { host: "127.0.0.1:4174" }, reason: "bad-host" },
    ];
    for (const testCase of cases) {
      const session = await sessionPost(
        request("/settings/session", {
          method: "POST",
          headers: headers(testCase.extra),
          body: JSON.stringify({ token: SYNTHETIC_TOKEN }),
        }),
      );
      expect(session.status).toBe(403);
      expect(await session.json()).toEqual({ error: testCase.reason });

      const state = await proxyGet(
        request("/settings/proxy/state", { headers: sessionHeaders(testCase.extra) }),
        context("state"),
      );
      expect(state.status).toBe(403);
      expect(await state.json()).toEqual({ error: testCase.reason });

      const write = await proxyPost(
        request("/settings/proxy/write", {
          method: "POST",
          headers: sessionHeaders(testCase.extra),
          body: "{}",
        }),
        context("write"),
      );
      expect(write.status).toBe(403);
      expect(await write.json()).toEqual({ error: testCase.reason });
    }

    const missingSite = headers();
    missingSite.delete("sec-fetch-site");
    const missingSiteSession = await sessionPost(
      request("/settings/session", {
        method: "POST",
        headers: missingSite,
        body: JSON.stringify({ token: SYNTHETIC_TOKEN }),
      }),
    );
    expect(missingSiteSession.status).toBe(403);
    expect(await missingSiteSession.json()).toEqual({ error: "cross-site" });
    const missingSiteProxy = sessionHeaders();
    missingSiteProxy.delete("sec-fetch-site");
    const missingSiteState = await proxyGet(
      request("/settings/proxy/state", { headers: missingSiteProxy }),
      context("state"),
    );
    expect(missingSiteState.status).toBe(403);
    expect(await missingSiteState.json()).toEqual({ error: "cross-site" });

    // Origin is required on every non-GET, with the same rule on both routes.
    const originCases: readonly { readonly origin: string | undefined; readonly reason: string }[] = [
      { origin: "http://127.0.0.1:4174", reason: "bad-origin" },
      { origin: "", reason: "bad-origin" },
      { origin: undefined, reason: "missing-origin" },
    ];
    for (const testCase of originCases) {
      const badHeaders = headers();
      if (testCase.origin === undefined) {
        badHeaders.delete("origin");
      } else {
        badHeaders.set("origin", testCase.origin);
      }
      const session = await sessionPost(
        request("/settings/session", {
          method: "POST",
          headers: badHeaders,
          body: JSON.stringify({ token: SYNTHETIC_TOKEN }),
        }),
      );
      expect(session.status).toBe(403);
      expect(await session.json()).toEqual({ error: testCase.reason });

      const badProxyHeaders = sessionHeaders();
      if (testCase.origin === undefined) {
        badProxyHeaders.delete("origin");
      } else {
        badProxyHeaders.set("origin", testCase.origin);
      }
      const write = await proxyPost(
        request("/settings/proxy/write", {
          method: "POST",
          headers: badProxyHeaders,
          body: "{}",
        }),
        context("write"),
      );
      expect(write.status).toBe(403);
      expect(await write.json()).toEqual({ error: testCase.reason });
    }

    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
    // The gate was never called by any refusal, so the right token still opens it.
    const ok = await exchange();
    expect(ok.status).toBe(200);
  });

  it("forwards only the seven operations", async () => {
    await openSession();
    const state = await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context("state"));
    expect(state.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      method: "GET",
      path: "/setup/state",
      authorization: `Bearer ${SYNTHETIC_TOKEN}`,
    });

    for (const operation of ["detect", "recommend", "validate", "write", "doctor"]) {
      const response = await proxyPost(
        request(`/settings/proxy/${operation}`, { method: "POST", headers: sessionHeaders(), body: "{}" }),
        context(operation),
      );
      expect(response.status).toBe(200);
      expect(calls.at(-1)).toEqual({
        method: "POST",
        path: `/setup/${operation}`,
        authorization: `Bearer ${SYNTHETIC_TOKEN}`,
      });
    }
    const draft = await proxyGet(request("/settings/proxy/draft", { headers: sessionHeaders() }), context("draft"));
    expect(draft.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      method: "GET",
      path: "/setup/draft",
      authorization: `Bearer ${SYNTHETIC_TOKEN}`,
    });
    const beforeRefusals = calls.length;

    expect(
      (
        await proxyPost(
          request("/settings/proxy/draft", { method: "POST", headers: sessionHeaders(), body: "{}" }),
          context("draft"),
        )
      ).status,
    ).toBe(404);
    for (const operation of ["__proto__", "constructor", "prototype", "unknown", "/setup/state"]) {
      expect(
        (await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context(operation))).status,
      ).toBe(404);
      expect(
        (
          await proxyPost(
            request("/settings/proxy/state", { method: "POST", headers: sessionHeaders(), body: "{}" }),
            context(operation),
          )
        ).status,
      ).toBe(404);
    }
    for (const operation of ["detect", "recommend", "validate", "write", "doctor"]) {
      expect(
        (await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context(operation))).status,
      ).toBe(404);
    }
    expect(
      (
        await proxyPost(
          request("/settings/proxy/state", { method: "POST", headers: sessionHeaders(), body: "{}" }),
          context("state"),
        )
      ).status,
    ).toBe(404);
    expect(calls).toHaveLength(beforeRefusals);
  });

  it("refuses the draft without a session", async () => {
    await openSession();
    const missing = sessionHeaders();
    missing.delete("x-fleet-setup-session");
    const wrong = sessionHeaders({ "x-fleet-setup-session": "wrong-session-id-0123456789abcdef" });
    for (const used of [missing, wrong]) {
      const response = await proxyGet(request("/settings/proxy/draft", { headers: used }), context("draft"));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("requires the session on every proxied call", async () => {
    await openSession();
    for (const operation of ["state", "detect", "recommend", "validate", "write", "doctor"]) {
      const isState = operation === "state";
      const wrong = sessionHeaders({ "x-fleet-setup-session": "wrong-session-id-0123456789abcdef" });
      const missing = sessionHeaders();
      missing.delete("x-fleet-setup-session");
      const repeated = sessionHeaders();
      repeated.delete("x-fleet-setup-session");
      repeated.append("x-fleet-setup-session", SYNTHETIC_SESSION_ID);
      repeated.append("x-fleet-setup-session", "another-value");

      const variants: readonly { readonly label: string; readonly used: Headers }[] = [
        { label: "missing", used: missing },
        { label: "wrong", used: wrong },
        { label: "repeated", used: repeated },
      ];
      for (const variant of variants) {
        const response = isState
          ? await proxyGet(request("/settings/proxy/state", { headers: variant.used }), context(operation))
          : await proxyPost(
              request(`/settings/proxy/${operation}`, { method: "POST", headers: variant.used, body: "{}" }),
              context(operation),
            );
        expect(response.status, `${operation}: ${variant.label}`).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
    }
    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("answers an unreadable exchange body with 400", async () => {
    const invalidUtf8 = await sessionPost(
      request("/settings/session", {
        method: "POST",
        headers: headers(),
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    );
    expect(invalidUtf8.status).toBe(400);
    expect(await invalidUtf8.json()).toEqual({ error: "invalid-input" });

    const streamFailure = await sessionPost(
      requestWithFailingBody("/settings/session", "POST", headers()),
    );
    expect(streamFailure.status).toBe(400);
    expect(await streamFailure.json()).toEqual({ error: "invalid-input" });

    const ok = await exchange();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sessionId: SYNTHETIC_SESSION_ID });
    expect(calls).toHaveLength(0);
  });

  it("answers an unreadable proxied body with 400", async () => {
    await openSession();
    const write = await proxyPost(
      requestWithFailingBody("/settings/proxy/write", "POST", sessionHeaders()),
      context("write"),
    );
    expect(write.status).toBe(400);
    expect(await write.json()).toEqual({ error: "invalid-input" });

    const state = await proxyGet(
      requestWithFailingBody("/settings/proxy/state", "GET", sessionHeaders()),
      context("state"),
    );
    expect(state.status).toBe(400);
    expect(await state.json()).toEqual({ error: "invalid-input" });

    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("reports an unreachable setup api", async () => {
    resetSetupRuntime();
    configureSetupRuntime({
      token: SYNTHETIC_TOKEN,
      socketPath: join(dir, "missing.sock"),
      webPort: WEB_PORT,
      randomId: () => SYNTHETIC_SESSION_ID,
      onActivity,
    });
    await openSession();
    const state = await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context("state"));
    expect(state.status).toBe(502);
    expect(await state.json()).toEqual({ error: "setup-api-unavailable" });

    const doctor = await proxyPost(
      request("/settings/proxy/doctor", { method: "POST", headers: sessionHeaders(), body: "{}" }),
      context("doctor"),
    );
    expect(doctor.status).toBe(502);
    expect(await doctor.json()).toEqual({ error: "setup-api-unavailable" });
  });

  it("passes an upstream refusal through and never returns the token", async () => {
    await openSession();
    const response = await proxyPost(
      request("/settings/proxy/write", { method: "POST", headers: sessionHeaders(), body: '{"refuse":true}' }),
      context("write"),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-upstream")).toBeNull();
    const text = await response.text();
    expect(text).toContain("upstream refusal");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(SYNTHETIC_TOKEN);
    expect(headerText(response).toLowerCase()).not.toContain(SYNTHETIC_TOKEN.toLowerCase());
    expect(calls).toEqual([
      { method: "POST", path: "/setup/write", authorization: `Bearer ${SYNTHETIC_TOKEN}` },
    ]);
  });

  it("redacts the token from a streamed doctor answer", async () => {
    await openSession();
    const response = await proxyPost(
      request("/settings/proxy/doctor", {
        method: "POST",
        headers: sessionHeaders(),
        body: '{"echo":true}',
      }),
      context("doctor"),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(SYNTHETIC_TOKEN);
  });

  async function interruptedDoctor(cutAfter: number): Promise<Response> {
    await openSession();
    return proxyPost(
      request("/settings/proxy/doctor", {
        method: "POST",
        headers: sessionHeaders(),
        body: JSON.stringify({ cutAfter }),
      }),
      context("doctor"),
    );
  }

  it("answers 502 for a doctor report cut before its first line", async () => {
    const response = await interruptedDoctor(0);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "setup-api-unavailable" });
  });

  it("passes on the lines of a cut doctor report and then errors the stream", async () => {
    const response = await interruptedDoctor(2);
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const readAll = async (): Promise<void> => {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        text += chunk.value;
      }
    };
    await expect(readAll()).rejects.toThrow("setup-api-unavailable");
    expect(text).toBe('{"line":true}\n'.repeat(2));
  });

  it("exchanges the token once, without a cookie, and refuses a second exchange", async () => {
    const wrong = await exchange(JSON.stringify({ token: WRONG_FIXTURE_TOKEN }));
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "unauthorized" });

    const ok = await exchange();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sessionId: SYNTHETIC_SESSION_ID });
    expect(ok.headers.get("set-cookie")).toBeNull();
    expect(ok.headers.get("cache-control")).toBe("no-store");

    const again = await exchange();
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "already-open" });

    const wrongAfter = await exchange(JSON.stringify({ token: WRONG_FIXTURE_TOKEN }));
    expect(wrongAfter.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("answers invalid exchange bodies with 400 and bodies over 4 KiB with 413", async () => {
    const invalid = [
      "not json",
      "{}",
      '{"token":null}',
      '{"token":123}',
      '{"token":"x","extra":1}',
      "[]",
      "",
    ];
    for (const body of invalid) {
      const response = await exchange(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid-input" });
    }
    const tooLarge = await exchange(" ".repeat(MAX_SETUP_EXCHANGE_BYTES + 1));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: "payload-too-large" });

    const ok = await exchange();
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it("rejects a proxied body over 256 KiB without a socket call", async () => {
    await openSession();
    const response = await proxyPost(
      request("/settings/proxy/validate", {
        method: "POST",
        headers: sessionHeaders(),
        body: "a".repeat(MAX_SETUP_PROXY_REQUEST_BYTES + 1),
      }),
      context("validate"),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("forwards a GET state body as bytes", async () => {
    await openSession();
    const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x7b, 0x0a, 0x80]);
    const response = await proxyGet(
      requestWithGetBody("/settings/proxy/state", bytes),
      context("state"),
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(calls).toEqual([
      { method: "GET", path: "/setup/state", authorization: `Bearer ${SYNTHETIC_TOKEN}` },
    ]);
  });

  it("rejects a proxied GET state body over 256 KiB without a socket call", async () => {
    await openSession();
    const response = await proxyGet(
      requestWithGetBody(
        "/settings/proxy/state",
        new Uint8Array(MAX_SETUP_PROXY_REQUEST_BYTES + 1).fill(0x61),
      ),
      context("state"),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(calls).toHaveLength(0);
    expect(onActivity).not.toHaveBeenCalled();
  });

  it("calls onActivity once per accepted proxied request", async () => {
    await openSession();
    expect(onActivity).not.toHaveBeenCalled();

    const denied = await proxyPost(
      request("/settings/proxy/write", { method: "POST", headers: sessionHeaders(), body: '{"refuse":true}' }),
      context("write"),
    );
    expect(denied.status).toBe(403);
    const state = await proxyGet(request("/settings/proxy/state", { headers: sessionHeaders() }), context("state"));
    expect(state.status).toBe(200);
    const noSession = await proxyGet(request("/settings/proxy/state", { headers: headers() }), context("state"));
    expect(noSession.status).toBe(401);

    expect(onActivity).toHaveBeenCalledTimes(2);
  });
});

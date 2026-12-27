import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { lookupSetupOperation, MAX_SETUP_PROXY_REQUEST_BYTES, MAX_SETUP_PROXY_RESPONSE_BYTES, proxySetupRequest, SETUP_OPERATIONS } from "./proxy";

/** Synthetic fixture token assembled at run time, never a credential. */
const FIXTURE_PREFIX = ["TEST", "FIXTURE", "TOKEN"].join("_");
const FIXTURE_HEX = ["0123", "4567", "89ab", "cdef"].join("");
const SYNTHETIC_TOKEN = [FIXTURE_PREFIX, FIXTURE_HEX].join("_");

type RecordedCall = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: Buffer;
};

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

let dir: string;
let socketPath: string;
let server: Server;
let calls: RecordedCall[];
let handler: Handler;

function call(operation: string, body?: Buffer, timeoutMs?: number, socket = socketPath): Promise<Response> {
  return proxySetupRequest({
    operation, socketPath: socket, token: SYNTHETIC_TOKEN,
    ...(body === undefined ? {} : { body }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function headerText(response: Response): string {
  return Array.from(response.headers.entries()).map(([name, value]) => `${name}: ${value}`).join("\n");
}

describe("proxySetupRequest", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fleet-setup-proxy-"));
    chmodSync(dir, 0o700);
    socketPath = join(dir, "setup.sock");
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        calls.push({
          method: req.method ?? "", path: req.url ?? "", body,
          authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
        });
        handler(req, res, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  });

  beforeEach(() => { calls = []; handler = (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); }; });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("forwards all seven operations to their fixed paths with the bearer token", async () => {
    expect(Object.isFrozen(SETUP_OPERATIONS)).toBe(true);
    expect(Object.values(SETUP_OPERATIONS).every((operation) => Object.isFrozen(operation))).toBe(true);
    expect(Object.keys(SETUP_OPERATIONS)).toEqual(["state", "detect", "recommend", "validate", "write", "doctor", "draft"]);
    for (const operation of Object.keys(SETUP_OPERATIONS)) {
      const spec = SETUP_OPERATIONS[operation as keyof typeof SETUP_OPERATIONS];
      const body = spec.method === "POST" ? Buffer.from('{"probe":true}') : Buffer.alloc(0);
      const response = await call(operation, body);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe(spec.method);
      expect(calls[0].path).toBe(spec.path);
      expect(calls[0].authorization).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
      expect(calls[0].contentType).toBe(spec.method === "POST" ? "application/json" : undefined);
      expect(calls[0].body).toEqual(body);
      calls = [];
    }
  });

  it("forwards request and answer bodies as bytes without parsing them", async () => {
    const raw = Buffer.from([0x00, 0xff, 0xfe, 0x7b, 0x0a, 0x80]);
    handler = (_req, res, body) => { res.writeHead(202, { "content-type": "application/octet-stream" }); res.end(body); };
    const response = await call("write", raw);
    expect(response.status).toBe(202);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(raw);
  });

  it("forwards a GET body as bytes", async () => {
    const raw = Buffer.from([0x00, 0xff, 0x7b, 0x0a, 0x80]);
    handler = (_req, res, body) => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(body); };
    const response = await call("state", raw);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(raw);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].contentType).toBeUndefined();
    expect(calls[0].body).toEqual(raw);
  });

  it("rejects a GET body over 256 KiB without a socket call", async () => {
    const response = await call("state", Buffer.alloc(MAX_SETUP_PROXY_REQUEST_BYTES + 1, 0x61));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(calls).toHaveLength(0);
  });

  it("rejects unknown and reserved operation names without a socket call", async () => {
    for (const operation of ["__proto__", "constructor", "prototype", "/setup/state", "../setup/doctor", "unknown"]) {
      expect(lookupSetupOperation(operation)).toBeNull();
      const response = await call(operation);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not-found" });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects a request body over 256 KiB without a socket call", async () => {
    const response = await call("validate", Buffer.alloc(MAX_SETUP_PROXY_REQUEST_BYTES + 1, 0x61));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(calls).toHaveLength(0);
  });

  it("reports a non-streamed answer over 1 MiB as 502", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(Buffer.alloc(MAX_SETUP_PROXY_RESPONSE_BYTES + 1, 0x61)); };
    const response = await call("state");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "setup-api-unavailable" });
  });

  it("streams the doctor answer through before the upstream ends", async () => {
    let finishUpstream: (() => void) | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      res.write('{"line":1}\n');
      finishUpstream = () => res.end('{"line":2}\n');
    };
    const response = await call("doctor");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (response.body === null) throw new Error("expected a streamed body");
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"line":1}\n');
    expect(finishUpstream).toBeTypeOf("function");
    finishUpstream?.();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"line":2}\n');
    expect((await reader.read()).done).toBe(true);
  });

  it("ends a doctor stream over 1 MiB with an error", async () => {
    let upstreamClosed = false;
    let upstreamBytes = 0;
    handler = (_req, res) => {
      res.once("close", () => { upstreamClosed = true; });
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      const chunk = Buffer.alloc(300 * 1024, 0x61);
      for (let i = 0; i < 5; i += 1) {
        if (res.destroyed) break;
        upstreamBytes += chunk.length;
        res.write(chunk);
      }
      if (!res.destroyed) res.end();
    };
    const response = await call("doctor");
    expect(response.status).toBe(200);
    if (response.body === null) throw new Error("expected a streamed body");
    const reader = response.body.getReader();
    let received = 0;
    let failed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value?.byteLength ?? 0;
      }
    } catch { failed = true; }
    expect(failed).toBe(true);
    expect(received).toBeLessThan(MAX_SETUP_PROXY_RESPONSE_BYTES);
    expect(received).toBeLessThan(upstreamBytes);
    await vi.waitFor(() => expect(upstreamClosed).toBe(true), { timeout: 5_000, interval: 10 });
  });

  it("closes a stalled doctor request when the timeout expires after the first line", async () => {
    let upstreamClosed = false;
    handler = (_req, res) => {
      res.once("close", () => { upstreamClosed = true; });
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      res.write('{"line":1}\n');
    };
    const response = await call("doctor", undefined, 500);
    expect(response.status).toBe(200);
    if (response.body === null) throw new Error("expected a streamed body");
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"line":1}\n');
    await vi.waitFor(() => expect(upstreamClosed).toBe(true), { timeout: 5_000, interval: 10 });
  });

  it("reports an unreachable setup api as 502", async () => {
    const response = await call("detect", undefined, undefined, join(dir, "missing.sock"));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "setup-api-unavailable" });
  });

  it("reports a timeout as 502", async () => {
    handler = () => undefined;
    const response = await call("validate", undefined, 500);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "setup-api-unavailable" });
  });

  it("passes upstream 4xx and 5xx through and never returns the token", async () => {
    for (const status of [401, 422, 500]) {
      handler = (_req, res) => {
        res.writeHead(status, { "content-type": "application/json", "set-cookie": "leak=1", "x-upstream-detail": "internal" });
        res.end(JSON.stringify({ error: "upstream refusal", detail: "no token here" }));
      };
      const response = await call("write");
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("x-upstream-detail")).toBeNull();
      expect(await response.text()).not.toContain(SYNTHETIC_TOKEN);
      expect(headerText(response).toLowerCase()).not.toContain(SYNTHETIC_TOKEN.toLowerCase());
    }
    expect(calls.every((entry) => entry.authorization === `Bearer ${SYNTHETIC_TOKEN}`)).toBe(true);
  });

  it("returns an upstream null body status with an empty body instead of hanging", async () => {
    for (const status of [204, 205, 304]) {
      handler = (_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end('{"ok":true}');
      };
      const response = await call("state");
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
  });

  it("returns a doctor answer with a null body status and no stream", async () => {
    for (const status of [204, 205]) {
      handler = (_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end('{"ok":true}');
      };
      const response = await call("doctor");
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
  });

  it("reduces a repeated upstream content-type to one string value", async () => {
    handler = (_req, res) => { res.setHeader("content-type", ["application/json", "text/plain"]); res.end('{"ok":true}'); };
    const response = await call("detect");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("returns only the status and content type of a redirect answer", async () => {
    handler = (_req, res) => { res.writeHead(302, { "content-type": "application/json", location: "/elsewhere" }); res.end('{"moved":true}'); };
    const response = await call("detect");
    expect(response.status).toBe(302);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual({ moved: true });
  });
});

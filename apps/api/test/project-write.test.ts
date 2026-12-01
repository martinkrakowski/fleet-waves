import { EventEmitter } from "node:events";

import { createEvent, type H3Event } from "h3";
import { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { projectWriteHandler } from "../server/wiring/operator/project-write.js";

// Cost bounds: MAX_JSON_BODY_BYTES = 65_536 (http-input.ts); routeParam scans
// the decoded value linearly by code point; errorEnvelope checks an O(16)
// message prefix and walks at most 8 prototypes (depth 8) for a safe label.
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EventOptions {
  params?: Record<string, string>;
  headers?: Record<string, string>;
  chunks?: string[];
  method?: string;
}

function makeEvent(options: EventOptions = {}): { event: H3Event; status: () => number | undefined } {
  const req = new EventEmitter() as unknown as IncomingMessage;
  const reqState = req as unknown as Record<string, unknown>;
  reqState.method = options.method ?? "PATCH";
  reqState.url = "/v1/projects/team%2Falpha";
  reqState.headers = options.headers ?? {};
  const res = new ServerResponse(req);
  const event = createEvent(req, res);
  event.context.params = options.params ?? {};
  const chunks = options.chunks;
  if (chunks !== undefined) {
    // The handler call attaches the stream listeners synchronously before its
    // first await, so a microtask emission is always received.
    queueMicrotask(() => {
      for (const chunk of chunks) {
        req.emit("data", Buffer.from(chunk, "utf8"));
      }
      req.emit("end");
    });
  }
  return {
    event,
    status: () => res.statusCode,
  };
}

type RunResult = { outcome: string; reason?: string };

function makeRun(result: RunResult | Error | unknown, calls: string[]) {
  return async (request: Record<string, unknown>) => {
    calls.push(JSON.stringify(request));
    if (result instanceof Error) {
      throw result;
    }
    return result as RunResult;
  };
}

/** A run that always rejects with the raw given value (Error or not). */
function makeThrowingRun(error: unknown, calls: string[]) {
  return async (request: Record<string, unknown>) => {
    calls.push(JSON.stringify(request));
    throw error;
  };
}

describe("projectWriteHandler", () => {
  it("calls run with the body plus the decoded route id and returns an OK success envelope with status 200", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "written" }, calls));
    const { event, status } = makeEvent({
      params: { id: "team%2Falpha" },
      headers: { "content-length": String(Buffer.byteLength('{"name":"core","nowIso":"2026-11-30T00:00:00.000Z"}')) },
      chunks: ['{"name":"core","nowIso":"2026-11-30T00:00:00.000Z"}'],
    });
    const body = (await handler(event)) as unknown as Record<string, unknown>;
    expect(calls).toEqual([JSON.stringify({ name: "core", projectId: "team/alpha" })]);
    expect(status()).toBe(200);
    expect(body.code).toBe("OK");
    expect(body.result).toEqual({ outcome: "written" });
    expect(typeof body.operationId).toBe("string");
    expect(OPERATION_ID_PATTERN.test(body.operationId as string)).toBe(true);
  });

  it("overrides a body projectId with the route id and decodes team%2Falpha to team/alpha", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "written" }, calls));
    const { event } = makeEvent({
      params: { id: "team%2Falpha" },
      headers: { "content-length": "20" },
      chunks: ['{"projectId":"ignored"}'],
    });
    await handler(event);
    expect(calls).toEqual([JSON.stringify({ projectId: "team/alpha" })]);
  });

  it("resolves an absent or empty body to the route id alone and returns OK", async () => {
    for (const headers of [{}, { "content-length": "0" }] as Array<Record<string, string>>) {
      const calls: string[] = [];
      const handler = projectWriteHandler(makeRun({ outcome: "written" }, calls));
      const { event, status } = makeEvent({ params: { id: "alpha" }, headers });
      const body = (await handler(event)) as unknown as Record<string, unknown>;
      expect(calls).toEqual([JSON.stringify({ projectId: "alpha" })]);
      expect(status()).toBe(200);
      expect(body.code).toBe("OK");
    }
  });

  it("returns OK for a rejected outcome without a reason field", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "rejected" }, calls));
    const { event, status } = makeEvent({ params: { id: "alpha" } });
    const body = (await handler(event)) as unknown as Record<string, unknown>;
    expect(status()).toBe(200);
    expect(body.code).toBe("OK");
    expect(body.result).toEqual({ outcome: "rejected" });
  });

  it("rejects with H3 statusCode 400 for missing, malformed, dot-segment, or control-char route id", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "written" }, calls));
    for (const id of [undefined, "", "%ZZ", ".", "..", "%00", "a%7Fb"] as Array<string | undefined>) {
      const params: Record<string, string> = id === undefined ? {} : { id };
      const { event } = makeEvent({ params });
      await expect(handler(event)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(calls).toEqual([]);
  });

  it("returns 413 or 400 BAD_REQUEST envelope for oversized, invalid JSON, or non-object bodies", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "written" }, calls));
    // A declared content-length over MAX_JSON_BODY_BYTES (65_536) is refused unread.
    const declared = makeEvent({
      params: { id: "alpha" },
      headers: { "content-length": "65537" },
    });
    let body = (await handler(declared.event)) as unknown as Record<string, unknown>;
    expect(declared.status()).toBe(413);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();

    // A streamed chunked body over the limit is refused as it passes the limit.
    const streamed = makeEvent({
      params: { id: "alpha" },
      headers: { "transfer-encoding": "chunked" },
      chunks: ["x".repeat(65_537)],
    });
    body = (await handler(streamed.event)) as unknown as Record<string, unknown>;
    expect(streamed.status()).toBe(413);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();

    // Invalid JSON is a 400 client error, never a silent empty request.
    const invalidJson = makeEvent({
      params: { id: "alpha" },
      headers: { "content-length": "12" },
      chunks: ["{not json,}"],
    });
    body = (await handler(invalidJson.event)) as unknown as Record<string, unknown>;
    expect(invalidJson.status()).toBe(400);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();

    // A non-object JSON body (array, string, number) is refused too.
    for (const raw of ["[1,2]", '"text"', "7"]) {
      const nonObject = makeEvent({
        params: { id: "alpha" },
        headers: { "content-length": String(Buffer.byteLength(raw)) },
        chunks: [raw],
      });
      body = (await handler(nonObject.event)) as unknown as Record<string, unknown>;
      expect(nonObject.status()).toBe(400);
      expect(body.code).toBe("BAD_REQUEST");
      expect(body.result).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it("returns 422 REFUSED envelope when run resolves rejected with a reason", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun({ outcome: "rejected", reason: "not-found" }, calls));
    const { event, status } = makeEvent({ params: { id: "alpha" } });
    const body = (await handler(event)) as unknown as Record<string, unknown>;
    expect(status()).toBe(422);
    expect(body.code).toBe("REFUSED");
    expect(body.result).toEqual({ reason: "not-found" });
    expect(calls).toHaveLength(1);
  });

  it("returns 501 NOT_IMPLEMENTED envelope when run throws Not implemented error", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeRun(new Error("Not implemented: retireProject"), calls));
    const { event, status } = makeEvent({ params: { id: "alpha" } });
    const body = (await handler(event)) as unknown as Record<string, unknown>;
    expect(status()).toBe(501);
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("returns BAD_REQUEST envelope with own 4xx statusCode", async () => {
    const calls: string[] = [];
    const handler = projectWriteHandler(makeThrowingRun({ statusCode: 404, message: "absent" }, calls));
    const { event, status } = makeEvent({ params: { id: "alpha" } });
    const body = (await handler(event)) as unknown as Record<string, unknown>;
    expect(status()).toBe(404);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("returns 500 INTERNAL_ERROR envelope without invoking getters on thrown errors or Proxies", async () => {
    const calls: string[] = [];

    const mustNotRead = () => {
      throw new Error("getter on a thrown error must never be invoked");
    };
    const getterError = new Error("boom");
    Object.defineProperty(getterError, "statusCode", { get: mustNotRead, enumerable: true });
    Object.defineProperty(getterError, "name", { get: mustNotRead, enumerable: true });
    Object.defineProperty(getterError, "message", { get: mustNotRead, enumerable: true });
    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("getPrototypeOf trap must never be invoked");
        },
      },
    );

    for (const thrown of [new Error("boom"), { statusCode: 500 }, "boom", null, getterError, hostileProxy]) {
      const run = makeThrowingRun(thrown, calls);
      const { event, status } = makeEvent({ params: { id: "alpha" } });
      const body = (await projectWriteHandler(run)(event)) as unknown as Record<string, unknown>;
      expect(status()).toBe(500);
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(body.result).toBeNull();
    }
    expect(calls).toHaveLength(6);
  });
});

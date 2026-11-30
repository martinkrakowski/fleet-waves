// Direct unit tests for the operator project-write handler
// (projectWriteHandler, which delegates to routeParam, readObjectBody and
// errorEnvelope). Cost bounds of the checked paths: MAX_JSON_BODY_BYTES
// (65_536) on the body, a linear code-point scan in routeParam, and
// errorEnvelope's O(16) prefix slice plus a bounded prototype walk of depth 8.
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createEvent, type H3Event } from "h3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_JSON_BODY_BYTES } from "../server/wiring/http-input.js";
import { projectWriteHandler } from "../server/wiring/operator/project-write.js";

function fakeRequest(
  method: string,
  headers: Record<string, string>,
  chunks: Buffer[],
): IncomingMessage {
  const stream = Readable.from(chunks);
  return Object.assign(stream, { method, url: "/x", headers }) as unknown as IncomingMessage;
}

function makeEvent(options: {
  method?: string;
  id?: string;
  headers?: Record<string, string>;
  chunks?: Buffer[];
}): H3Event {
  const req = fakeRequest(
    options.method ?? "PATCH",
    options.headers ?? {},
    options.chunks ?? [],
  );
  const res = { statusCode: 200 } as unknown as ServerResponse;
  const event = createEvent(req, res);
  if (options.id !== undefined) {
    (event.context as { params?: Record<string, string> }).params = { id: options.id };
  }
  return event;
}

function jsonBody(value: unknown): { headers: Record<string, string>; chunks: Buffer[] } {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    headers: { "content-type": "application/json", "content-length": String(text.length) },
    chunks: [Buffer.from(text)],
  };
}

describe("projectWriteHandler", () => {
  let run: ReturnType<typeof vi.fn>;
  let handler: (event: H3Event) => Promise<unknown>;

  beforeEach(() => {
    run = vi.fn(async () => ({ outcome: "ok" }));
    handler = projectWriteHandler(run as never);
  });

  it("forwards the body with the route id, strips nowIso, and answers OK with status 200", async () => {
    const { headers, chunks } = jsonBody({ legacy: "value", nowIso: "2020-01-01T00:00:00Z" });
    const event = makeEvent({ id: "team%2Falpha", headers, chunks });
    const body = (await handler(event)) as Record<string, unknown>;
    // The percent-encoded route id is decoded, and it overrides any body projectId.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ legacy: "value", projectId: "team/alpha" });
    expect(body.code).toBe("OK");
    expect(typeof body.operationId).toBe("string");
    expect((body.operationId as string).length).toBeGreaterThan(0);
    expect(body.result).toEqual({ outcome: "ok" });
    expect((event.node.res as { statusCode: number }).statusCode).toBe(200);

    // A body projectId never survives: the route id wins.
    const override = jsonBody({ projectId: "other", a: 1 });
    run.mockClear();
    const event2 = makeEvent({ id: "solo", ...override });
    await handler(event2);
    expect(run).toHaveBeenCalledWith({ a: 1, projectId: "solo" });
  });

  it("resolves an absent or empty body to the route id alone and answers OK", async () => {
    // No announced body at all.
    const event = makeEvent({ id: "solo" });
    const body = (await handler(event)) as Record<string, unknown>;
    expect(run).toHaveBeenCalledWith({ projectId: "solo" });
    expect(body.code).toBe("OK");

    // An explicitly empty body reads the same way.
    run.mockClear();
    const empty = makeEvent({ id: "solo", headers: { "content-length": "0" } });
    await handler(empty);
    expect(run).toHaveBeenCalledWith({ projectId: "solo" });
  });

  it("returns OK when run resolves rejected without a reason field", async () => {
    run.mockImplementation(async () => ({ outcome: "rejected" }));
    const event = makeEvent({ id: "solo" });
    const body = (await handler(event)) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "OK", result: { outcome: "rejected" } });
    expect((event.node.res as { statusCode: number }).statusCode).toBe(200);
  });

  it("rejects with H3 statusCode 400 for missing, malformed, dot-segment, or control-char route id", async () => {
    for (const id of [
      undefined, // missing parameter
      "", // empty
      "%ZZ", // malformed percent-encoding
      ".", // decoded dot segment
      "..", // decoded dot-dot segment
      "a%0Ab", // decoded C0 control character
      "a%7Fb", // decoded DEL
    ]) {
      run.mockClear();
      const event = makeEvent({ id: id as string | undefined });
      await expect(handler(event)).rejects.toMatchObject({ statusCode: 400 });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("returns 413 or 400 BAD_REQUEST envelope for oversized, invalid JSON, or non-object bodies", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // A declared content-length over MAX_JSON_BODY_BYTES (65_536) is 413 before a byte is read.
    const declared = makeEvent({
      id: "solo",
      headers: {
        "content-type": "application/json",
        "content-length": String(MAX_JSON_BODY_BYTES + 1),
      },
      chunks: [Buffer.from("{}")],
    });
    let body = (await handler(declared)) as Record<string, unknown>;
    expect((declared.node.res as { statusCode: number }).statusCode).toBe(413);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();
    expect(typeof body.operationId).toBe("string");
    expect(run).not.toHaveBeenCalled();

    // A streamed body over the cap (understated content-length) is also 413.
    const big = Buffer.alloc(MAX_JSON_BODY_BYTES + 1, 0x78);
    const streamed = makeEvent({
      id: "solo",
      headers: { "content-type": "application/json", "content-length": "2" },
      chunks: [big.subarray(0, 32 * 1024), big.subarray(32 * 1024)],
    });
    body = (await handler(streamed)) as Record<string, unknown>;
    expect((streamed.node.res as { statusCode: number }).statusCode).toBe(413);
    expect(body.code).toBe("BAD_REQUEST");
    expect(run).not.toHaveBeenCalled();

    // Invalid JSON is a 400 envelope.
    const invalid = makeEvent({ id: "solo", ...jsonBody("{not json") });
    body = (await handler(invalid)) as Record<string, unknown>;
    expect((invalid.node.res as { statusCode: number }).statusCode).toBe(400);
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();

    // Non-object JSON bodies (array, string, number) are 400 envelopes too.
    for (const raw of ["[1,2]", '"x"', "42"]) {
      run.mockClear();
      const event = makeEvent({ id: "solo", ...jsonBody(raw) });
      body = (await handler(event)) as Record<string, unknown>;
      expect((event.node.res as { statusCode: number }).statusCode).toBe(400);
      expect(body.code).toBe("BAD_REQUEST");
      expect(body.result).toBeNull();
    }
    expect(run).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("returns 422 REFUSED envelope when run resolves rejected with a reason", async () => {
    run.mockImplementation(async () => ({ outcome: "rejected", reason: "not-found" }));
    const event = makeEvent({ id: "solo" });
    const body = (await handler(event)) as Record<string, unknown>;
    expect((event.node.res as { statusCode: number }).statusCode).toBe(422);
    expect(body.code).toBe("REFUSED");
    expect(body.result).toEqual({ reason: "not-found" });
    expect(typeof body.operationId).toBe("string");
  });

  it("returns 501 NOT_IMPLEMENTED envelope when run throws Not implemented error", async () => {
    run.mockImplementation(async () => {
      throw new Error("Not implemented: retireProject");
    });
    const event = makeEvent({ id: "solo" });
    const body = (await handler(event)) as Record<string, unknown>;
    expect((event.node.res as { statusCode: number }).statusCode).toBe(501);
    expect(body).toMatchObject({ code: "NOT_IMPLEMENTED", result: null });
  });

  it("returns BAD_REQUEST envelope with own 4xx statusCode", async () => {
    for (const thrown of [{ statusCode: 409 }, Object.assign(new Error("conflict"), { statusCode: 403 })]) {
      run.mockImplementation(async () => {
        throw thrown;
      });
      const event = makeEvent({ id: "solo" });
      const body = (await handler(event)) as Record<string, unknown>;
      expect((event.node.res as { statusCode: number }).statusCode).toBe(
        (thrown as { statusCode: number }).statusCode,
      );
      expect(body).toMatchObject({ code: "BAD_REQUEST", result: null });
    }
  });

  it("returns 500 INTERNAL_ERROR envelope without invoking getters on thrown errors or Proxies", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // A generic Error, a non-4xx statusCode, and primitives all map to 500.
    for (const thrown of [
      new Error("boom"),
      Object.assign(new Error("server"), { statusCode: 500 }),
      "boom",
      null,
    ]) {
      run.mockImplementation(async () => {
        throw thrown;
      });
      const event = makeEvent({ id: "solo" });
      const body = (await handler(event)) as Record<string, unknown>;
      expect((event.node.res as { statusCode: number }).statusCode).toBe(500);
      expect(body).toMatchObject({ code: "INTERNAL_ERROR", result: null });
    }

    // A Proxy whose getPrototypeOf trap throws: no getter or trap result is trusted.
    const hostileProxy = new Proxy(new Error("hidden"), {
      getPrototypeOf() {
        throw new Error("trap fired");
      },
    });
    run.mockImplementation(async () => {
      throw hostileProxy;
    });
    const proxyEvent = makeEvent({ id: "solo" });
    let body = (await handler(proxyEvent)) as Record<string, unknown>;
    expect((proxyEvent.node.res as { statusCode: number }).statusCode).toBe(500);
    expect(body).toMatchObject({ code: "INTERNAL_ERROR", result: null });

    // An Error with accessor name, message and statusCode: the getters are never invoked.
    let getterRuns = 0;
    const accessorError = new Error("base");
    for (const key of ["name", "message", "statusCode"] as const) {
      Object.defineProperty(accessorError, key, {
        enumerable: true,
        get() {
          getterRuns += 1;
          return key === "statusCode" ? 402 : "sneaky";
        },
      });
    }
    run.mockImplementation(async () => {
      throw accessorError;
    });
    const accessorEvent = makeEvent({ id: "solo" });
    body = (await handler(accessorEvent)) as Record<string, unknown>;
    expect((accessorEvent.node.res as { statusCode: number }).statusCode).toBe(500);
    expect(body).toMatchObject({ code: "INTERNAL_ERROR", result: null });
    expect(getterRuns).toBe(0);

    errorSpy.mockRestore();
  });
});

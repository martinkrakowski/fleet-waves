import { createApp, createRouter, eventHandler, toNodeListener } from "h3";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { respondRunRead } from "../server/wiring/work/run-read-response.js";

type ReadResult = { readonly outcome: string } & Record<string, unknown>;

describe("respondRunRead", () => {
  let server: Server;
  let baseUrl: string;
  let read: ReturnType<typeof vi.fn<() => Promise<ReadResult>>>;

  const request = async () => {
    const response = await fetch(`${baseUrl}/v1/runs`);
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as unknown };
  };

  beforeEach(() => {
    read = vi.fn(async () => ({ outcome: "listed", runs: [] }));
    const app = createApp();
    const router = createRouter();
    router.get(
      "/v1/runs",
      eventHandler((event) => respondRunRead(event, read)),
    );
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    return new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns 200 OK with the read result for the listed outcome", async () => {
    read.mockResolvedValue({ outcome: "listed", runs: [{ id: "r1" }] });
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "OK",
      result: { outcome: "listed", runs: [{ id: "r1" }] },
    });
  });

  it("returns 200 OK for unknown outcome without substituting an empty list", async () => {
    read.mockResolvedValue({ outcome: "unknown", runs: [{ id: "r1" }] });
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "OK",
      result: { outcome: "unknown", runs: [{ id: "r1" }] },
    });
  });

  it("returns 404 NOT_FOUND when read resolves with not-found", async () => {
    read.mockResolvedValue({ outcome: "not-found" });
    const { status, body } = await request();
    expect(status).toBe(404);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "NOT_FOUND",
      result: { outcome: "not-found" },
    });
  });

  it("returns 400 INVALID_REQUEST for rejected or unrecognized read outcomes", async () => {
    for (const outcome of ["rejected", "invalid-request", ""]) {
      read.mockResolvedValue({ outcome });
      const { status, body } = await request();
      expect(status).toBe(400);
      expect(body).toEqual({
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: "INVALID_REQUEST",
        result: { outcome },
      });
    }
  });

  it("returns 500 INTERNAL_ERROR when read resolves to null or undefined", async () => {
    for (const value of [null, undefined]) {
      read.mockResolvedValue(value as unknown as ReadResult);
      const { status, body } = await request();
      expect(status).toBe(500);
      expect(body).toEqual({
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: "INTERNAL_ERROR",
        result: null,
      });
    }
  });

  it("returns 500 INTERNAL_ERROR when read resolves to an object with a throwing outcome getter", async () => {
    read.mockResolvedValue({
      get outcome(): string {
        throw new Error("outcome getter ran");
      },
    } as unknown as ReadResult);
    const { status, body } = await request();
    expect(status).toBe(500);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "INTERNAL_ERROR",
      result: null,
    });
  });

  it("returns 501 NOT_IMPLEMENTED when read throws Not implemented error", async () => {
    read.mockRejectedValue(new Error("Not implemented: run listing"));
    const { status, body } = await request();
    expect(status).toBe(501);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "NOT_IMPLEMENTED",
      result: null,
    });
  });

  it("returns 500 INTERNAL_ERROR without leaking messages when read throws an unexpected error or a primitive", async () => {
    for (const thrown of [new Error("/var/lib/fleet/secret"), null, "boom"]) {
      read.mockRejectedValue(thrown);
      const { status, body } = await request();
      expect(status).toBe(500);
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(JSON.stringify(body)).not.toContain("/var/lib/fleet");
      expect(JSON.stringify(body)).not.toContain("boom");
      expect(body).toEqual({
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: "INTERNAL_ERROR",
        result: null,
      });
    }
  });
});

// Direct unit tests for the run-read response helper. Each test states what
// it actually asserts: the HTTP status set on the event and the exact
// envelope shape returned.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, eventHandler, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { respondRunRead } from "../server/wiring/work/run-read-response.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("respondRunRead helper", () => {
  let server: Server;
  let baseUrl: string;
  // The read callback each test replaces.
  let read: () => Promise<{ readonly outcome: string }>;

  beforeEach(async () => {
    read = async () => ({ outcome: "listed" });

    const app = createApp();
    const router = createRouter();
    router.get(
      "/v1/runs",
      eventHandler((event) => respondRunRead(event, () => read())),
    );
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("actually-asserts: returns 200 OK with the exact result for a listed outcome", async () => {
    const result = { outcome: "listed", runs: [{ id: "r1" }] };
    read = async () => result;

    const res = await fetch(`${baseUrl}/v1/runs`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "OK",
      result,
    });
  });

  it("actually-asserts: returns 200 OK for unknown outcome without substituting an empty list", async () => {
    const result = { outcome: "unknown", runs: [{ id: "r9" }] };
    read = async () => result;

    const res = await fetch(`${baseUrl}/v1/runs`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "OK",
      result,
    });
    expect(JSON.stringify(body)).toContain("r9");
  });

  it("actually-asserts: returns 404 NOT_FOUND when read resolves with not-found", async () => {
    const result = { outcome: "not-found" };
    read = async () => result;

    const res = await fetch(`${baseUrl}/v1/runs`);
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "NOT_FOUND",
      result,
    });
  });

  it("actually-asserts: returns 400 INVALID_REQUEST for rejected or unrecognized read outcomes", async () => {
    for (const outcome of ["rejected", "invalid-request", ""]) {
      const result = { outcome };
      read = async () => result;

      const res = await fetch(`${baseUrl}/v1/runs`);
      const body = await res.json();

      expect(res.status, `status for outcome ${JSON.stringify(outcome)}`).toBe(400);
      expect(body, `body for outcome ${JSON.stringify(outcome)}`).toEqual({
        operationId: expect.any(String),
        code: "INVALID_REQUEST",
        result,
      });
    }
  });

  it("actually-asserts: returns 500 INTERNAL_ERROR without leaking messages when read throws or returns null or throwing getter", async () => {
    let outcomeGetterRuns = 0;
    const throwingOutcome = {
      get outcome(): string {
        outcomeGetterRuns += 1;
        throw new TypeError("outcome getter reached");
      },
    };

    for (const resolved of [null, undefined, throwingOutcome]) {
      read = async () => resolved as { readonly outcome: string };

      const res = await fetch(`${baseUrl}/v1/runs`);
      const body = await res.json();

      expect(res.status, `status for resolved ${String(resolved)}`).toBe(500);
      expect(body, `body for resolved ${String(resolved)}`).toEqual({
        operationId: expect.any(String),
        code: "INTERNAL_ERROR",
        result: null,
      });
    }
    // The known gap: the outcome getter on the resolved object does run.
    expect(outcomeGetterRuns).toBe(1);
  });

  it("actually-asserts: returns 501 NOT_IMPLEMENTED when read throws Not implemented error", async () => {
    read = async () => {
      throw new Error("Not implemented: run listing");
    };

    const res = await fetch(`${baseUrl}/v1/runs`);
    const body = await res.json();

    expect(res.status).toBe(501);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "NOT_IMPLEMENTED",
      result: null,
    });
  });

  it("actually-asserts: returns 500 INTERNAL_ERROR without leaking messages or paths for unexpected throws", async () => {
    for (const thrown of [new Error("/var/lib/fleet/secret"), null, "boom"]) {
      read = async () => {
        throw thrown;
      };

      const res = await fetch(`${baseUrl}/v1/runs`);
      const body = await res.json();
      const text = JSON.stringify(body);

      expect(res.status, `status for thrown ${String(thrown)}`).toBe(500);
      expect(body, `body for thrown ${String(thrown)}`).toEqual({
        operationId: expect.any(String),
        code: "INTERNAL_ERROR",
        result: null,
      });
      expect(text, `leak check for thrown ${String(thrown)}`).not.toContain("secret");
      expect(text, `leak check for thrown ${String(thrown)}`).not.toContain("boom");
    }
  });

  it("actually-asserts: every response carries a UUID-shaped operationId that is freshly generated per response", async () => {
    read = async () => ({ outcome: "listed" });
    const first = await fetch(`${baseUrl}/v1/runs`);
    const second = await fetch(`${baseUrl}/v1/runs`);
    const firstId = ((await first.json()) as { operationId: string }).operationId;
    const secondId = ((await second.json()) as { operationId: string }).operationId;

    expect(firstId).toMatch(UUID_PATTERN);
    expect(secondId).toMatch(UUID_PATTERN);
    // Separate responses must not share an operation id, proving the id is
    // generated per response rather than returned from a constant.
    expect(firstId, "responses must carry distinct operation ids").not.toBe(secondId);
  });
});

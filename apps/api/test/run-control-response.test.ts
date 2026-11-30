// Direct unit tests for the run-control response helpers. Each test states
// what it actually asserts: the exact operation id resolution, the HTTP
// status set on the event, and the exact envelope shape returned.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, eventHandler, readBody, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  busyResponse,
  failureResponse,
  refusedResponse,
  resolveOperationId,
} from "../server/wiring/work/run-control-response.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("run-control response helpers", () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    const app = createApp();
    const router = createRouter();
    router.post(
      "/probe/operation-id",
      eventHandler(async (event) => resolveOperationId(await readBody(event), event)),
    );
    router.post(
      "/probe/busy",
      eventHandler(async (event) => {
        const body = await readBody(event);
        return busyResponse(event, body.operationId, body.reason);
      }),
    );
    router.post(
      "/probe/refused",
      eventHandler(async (event) => {
        const body = await readBody(event);
        return refusedResponse(event, body.operationId, body.result);
      }),
    );
    router.post(
      "/probe/failure",
      eventHandler(async (event) => {
        const body = await readBody(event);
        let thrown: unknown;
        if (body.kind === "error") {
          thrown = new Error(body.message);
        } else {
          thrown = body.value;
        }
        return failureResponse(event, body.operationId, thrown, body.storeReason);
      }),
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

  function post(path: string, body: unknown, headers?: Record<string, string>): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  describe("resolveOperationId", () => {
    it("actually-asserts: returns the trimmed idempotency-key header when it is 1..128 characters after trim, taking precedence over the body", async () => {
      const res = await post(
        "/probe/operation-id",
        { operationId: "from-the-body" },
        { "idempotency-key": "  header-op-1  " },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("header-op-1");
    });

    it("actually-asserts: falls back to the body operationId (untrimmed) when the header is absent, whitespace-only, or over 128 characters after trim", async () => {
      const overLongHeader = `x${"y".repeat(128)}`;

      for (const header of [undefined, "   ", overLongHeader]) {
        const res = await post(
          "/probe/operation-id",
          { operationId: "  body-op-9  " },
          header === undefined ? {} : { "idempotency-key": header },
        );

        expect(res.status, `status for header ${JSON.stringify(header)}`).toBe(200);
        // The body value is returned as supplied, without trimming.
        expect(
          await res.text(),
          `body fallback for header ${JSON.stringify(header)}`,
        ).toBe("  body-op-9  ");
      }
    });

    it("actually-asserts: accepts header and body ids at exactly 128 characters, the upper boundary, and rejects 129", async () => {
      const boundary = "a".repeat(128);
      const oneOver = `a${boundary}`.slice(0, 129);

      // A 128-character header is accepted and takes precedence over the body.
      const headerAtBoundary = await post(
        "/probe/operation-id",
        { operationId: "body-value" },
        { "idempotency-key": boundary },
      );
      expect(headerAtBoundary.status).toBe(200);
      expect(await headerAtBoundary.text()).toBe(boundary);

      // A 129-character header is rejected and falls back to a valid body id.
      const headerOver = await post(
        "/probe/operation-id",
        { operationId: "body-value" },
        { "idempotency-key": oneOver },
      );
      expect(headerOver.status).toBe(200);
      expect(await headerOver.text()).toBe("body-value");

      // A 128-character body value is accepted as-is (header absent).
      const bodyAtBoundary = await post("/probe/operation-id", { operationId: boundary });
      expect(bodyAtBoundary.status).toBe(200);
      expect(await bodyAtBoundary.text()).toBe(boundary);

      // A 129-character body value is rejected and resolves to a fresh UUID.
      const bodyOver = await post("/probe/operation-id", { operationId: oneOver });
      expect(bodyOver.status).toBe(200);
      const bodyOverId = await bodyOver.text();
      expect(bodyOverId).toMatch(UUID_PATTERN);
      expect(bodyOverId).not.toBe(oneOver);
    });

    it("actually-asserts: falls back to a fresh UUID when header and body operationId are missing, blank, or over 128 characters", async () => {
      const overLongBody = `x${"y".repeat(128)}`;
      const overLongHeader = `x${"y".repeat(128)}`;
      const supplied = [overLongBody, 42, true, null, "   ", undefined];

      for (const bodyValue of supplied) {
        const res = await post("/probe/operation-id", { operationId: bodyValue });

        expect(res.status, `status for body ${JSON.stringify(bodyValue)}`).toBe(200);
        const resolved = await res.text();
        expect(resolved, `resolved for body ${JSON.stringify(bodyValue)}`).toMatch(UUID_PATTERN);
        expect(resolved, `fresh id differs from body ${JSON.stringify(bodyValue)}`).not.toBe(
          overLongBody,
        );
      }

      // Combined fallback: an invalid header together with an invalid body
      // value still resolves to a fresh UUID, never to either invalid input.
      const combined = await post("/probe/operation-id", { operationId: "   " }, {
        "idempotency-key": overLongHeader,
      });
      expect(combined.status).toBe(200);
      const combinedId = await combined.text();
      expect(combinedId).toMatch(UUID_PATTERN);
      expect(combinedId).not.toBe(overLongHeader);

      // Two calls with the same fully-invalid inputs each produce a distinct
      // freshly generated id, proving the id is generated rather than reused.
      const first = await post("/probe/operation-id", { operationId: 42 });
      const second = await post("/probe/operation-id", { operationId: 42 });
      const firstId = await first.text();
      const secondId = await second.text();
      expect(firstId).toMatch(UUID_PATTERN);
      expect(secondId).toMatch(UUID_PATTERN);
      expect(firstId, "two fallback resolutions must not share an id").not.toBe(secondId);

      // A valid body value is used as-is, never replaced by a fresh UUID.
      const valid = await post("/probe/operation-id", { operationId: "body-op" });
      expect(await valid.text()).toBe("body-op");
    });
  });

  describe("busyResponse", () => {
    it("actually-asserts: returns 429 BUSY with the exact reason for busy-global and 409 for other busy reasons", async () => {
      const global = await post("/probe/busy", { operationId: "op-1", reason: "busy-global" });
      expect(global.status).toBe(429);
      expect(await global.json()).toEqual({
        operationId: "op-1",
        code: "BUSY",
        result: { reason: "busy-global" },
      });

      const perRun = await post("/probe/busy", { operationId: "op-2", reason: "busy-run" });
      expect(perRun.status).toBe(409);
      expect(await perRun.json()).toEqual({
        operationId: "op-2",
        code: "BUSY",
        result: { reason: "busy-run" },
      });
    });
  });

  describe("refusedResponse", () => {
    it("actually-asserts: returns 400 INVALID_REQUEST for invalid-request and 409 CONFLICT otherwise, echoing the result object", async () => {
      const invalid = await post("/probe/refused", {
        operationId: "op-3",
        result: { reason: "invalid-request" },
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({
        operationId: "op-3",
        code: "INVALID_REQUEST",
        result: { reason: "invalid-request" },
      });

      const conflict = await post("/probe/refused", {
        operationId: "op-4",
        result: { reason: "already-stopped" },
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({
        operationId: "op-4",
        code: "CONFLICT",
        result: { reason: "already-stopped" },
      });
    });
  });

  describe("failureResponse", () => {
    it("actually-asserts: returns 501 NOT_IMPLEMENTED for Not implemented errors and 503 STORE_UNAVAILABLE without leaking error messages otherwise", async () => {
      const notImplemented = await post("/probe/failure", {
        operationId: "op-5",
        kind: "error",
        message: "Not implemented: run stop",
        storeReason: "store-unreachable",
      });
      expect(notImplemented.status).toBe(501);
      expect(await notImplemented.json()).toEqual({
        operationId: "op-5",
        code: "NOT_IMPLEMENTED",
        result: null,
      });

      for (const thrown of [
        { kind: "error", message: "/srv/fleet/state/runs.db: EACCES" },
        { kind: "value", value: null },
        { kind: "value", value: "boom" },
      ]) {
        const res = await post("/probe/failure", {
          operationId: "op-6",
          ...thrown,
          storeReason: "store-unreachable",
        });
        const body = await res.json();
        const text = JSON.stringify(body);

        expect(res.status, `status for thrown ${JSON.stringify(thrown)}`).toBe(503);
        expect(body, `body for thrown ${JSON.stringify(thrown)}`).toEqual({
          operationId: "op-6",
          code: "STORE_UNAVAILABLE",
          result: { outcome: "unknown", reason: "store-unreachable" },
        });
        expect(text, `leak check for thrown ${JSON.stringify(thrown)}`).not.toContain("EACCES");
        expect(text, `leak check for thrown ${JSON.stringify(thrown)}`).not.toContain("boom");
      }
    });
  });
});

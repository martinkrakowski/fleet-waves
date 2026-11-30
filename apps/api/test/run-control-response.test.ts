import {
  createApp,
  createRouter,
  eventHandler,
  readBody,
  toNodeListener,
} from "h3";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  busyResponse,
  failureResponse,
  refusedResponse,
  resolveOperationId,
} from "../server/wiring/work/run-control-response.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Posted {
  status: number;
  body: Record<string, unknown>;
}

describe("run-control-response helpers", () => {
  let server: Server;
  let baseUrl: string;
  let thrownError: unknown;

  beforeEach(() => {
    const app = createApp();
    const router = createRouter();

    router.post(
      "/v1/resolve-operation-id",
      eventHandler(async (event) => {
        const body = (await readBody(event)) ?? {};
        return { operationId: resolveOperationId(body, event) };
      }),
    );
    router.post(
      "/v1/busy",
      eventHandler(async (event) => {
        const body = (await readBody(event)) as {
          operationId: string;
          reason: string;
        };
        return busyResponse(event, body.operationId, body.reason);
      }),
    );
    router.post(
      "/v1/refused",
      eventHandler(async (event) => {
        const body = (await readBody(event)) as {
          operationId: string;
          result: { reason: string };
        };
        return refusedResponse(event, body.operationId, body.result);
      }),
    );
    router.post(
      "/v1/failure",
      eventHandler(async (event) => {
        const body = (await readBody(event)) as {
          operationId: string;
          storeReason: string;
        };
        return failureResponse(
          event,
          body.operationId,
          thrownError,
          body.storeReason,
        );
      }),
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

  const post = async (
    path: string,
    payload: unknown,
    headers: Record<string, string> = {},
  ): Promise<Posted> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  describe("resolveOperationId", () => {
    it("returns the trimmed idempotency-key header when it is 1 to 128 characters and takes precedence over the body", async () => {
      const { status, body } = await post(
        "/v1/resolve-operation-id",
        { operationId: "body-id" },
        { "idempotency-key": "  header-id  " },
      );
      expect(status).toBe(200);
      expect(body).toEqual({ operationId: "header-id" });
    });

    it("accepts a header of exactly 128 characters", async () => {
      const value = "k".repeat(128);
      const { body } = await post(
        "/v1/resolve-operation-id",
        {},
        { "idempotency-key": value },
      );
      expect(body).toEqual({ operationId: value });
    });

    it("falls back to the body operationId when the header is absent, whitespace-only, or over 128 characters", async () => {
      for (const header of [undefined, "   ", "x".repeat(129)]) {
        const headers: Record<string, string> =
          header === undefined ? {} : { "idempotency-key": header };
        const { body } = await post(
          "/v1/resolve-operation-id",
          { operationId: "body-id" },
          headers,
        );
        expect(body).toEqual({ operationId: "body-id" });
      }
    });

    it("returns the body operationId untrimmed when it is non-blank and at most 128 characters", async () => {
      const { body } = await post("/v1/resolve-operation-id", {
        operationId: "  padded-id  ",
      });
      expect(body).toEqual({ operationId: "  padded-id  " });
    });

    it("rejects a body operationId of exactly 129 characters and falls back to a fresh UUID", async () => {
      const { body } = await post("/v1/resolve-operation-id", {
        operationId: "y".repeat(129),
      });
      expect(body.operationId).toMatch(UUID_PATTERN);
    });

    it("falls back to a fresh UUID when header and body operationId are missing, blank, or over 128 characters", async () => {
      const cases: Array<Record<string, unknown>> = [
        {},
        { operationId: 42 },
        { operationId: "   " },
        { operationId: "z".repeat(129) },
      ];
      for (const payload of cases) {
        const { body } = await post("/v1/resolve-operation-id", payload, {
          "idempotency-key": "   ",
        });
        expect(body.operationId).toMatch(UUID_PATTERN);
        expect(body.operationId).not.toBe(payload.operationId);
      }
    });
  });

  describe("busyResponse", () => {
    it("returns 429 for busy-global and 409 for other busy reasons", async () => {
      const globalCase = await post("/v1/busy", {
        operationId: "op-1",
        reason: "busy-global",
      });
      expect(globalCase.status).toBe(429);
      expect(globalCase.body).toEqual({
        operationId: "op-1",
        code: "BUSY",
        result: { reason: "busy-global" },
      });

      const runCase = await post("/v1/busy", {
        operationId: "op-2",
        reason: "busy-run",
      });
      expect(runCase.status).toBe(409);
      expect(runCase.body).toEqual({
        operationId: "op-2",
        code: "BUSY",
        result: { reason: "busy-run" },
      });
    });
  });

  describe("refusedResponse", () => {
    it("returns 400 INVALID_REQUEST for invalid-request and 409 CONFLICT otherwise", async () => {
      const invalid = await post("/v1/refused", {
        operationId: "op-3",
        result: { reason: "invalid-request" },
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual({
        operationId: "op-3",
        code: "INVALID_REQUEST",
        result: { reason: "invalid-request" },
      });

      const conflict = await post("/v1/refused", {
        operationId: "op-4",
        result: { reason: "already-stopped" },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toEqual({
        operationId: "op-4",
        code: "CONFLICT",
        result: { reason: "already-stopped" },
      });
    });
  });

  describe("failureResponse", () => {
    it("returns 501 NOT_IMPLEMENTED for Not implemented errors and 503 STORE_UNAVAILABLE without leaking error messages otherwise", async () => {
      thrownError = new Error("Not implemented: stop run");
      const notImplemented = await post("/v1/failure", {
        operationId: "op-5",
        storeReason: "store write failed",
      });
      expect(notImplemented.status).toBe(501);
      expect(notImplemented.body).toEqual({
        operationId: "op-5",
        code: "NOT_IMPLEMENTED",
        result: null,
      });

      for (const error of [
        new Error("/srv/fleet/state/runs.db: EACCES"),
        null,
        "boom",
      ]) {
        thrownError = error;
        const { status, body } = await post("/v1/failure", {
          operationId: "op-6",
          storeReason: "store write failed",
        });
        expect(status).toBe(503);
        expect(body).toEqual({
          operationId: "op-6",
          code: "STORE_UNAVAILABLE",
          result: { outcome: "unknown", reason: "store write failed" },
        });
        expect(JSON.stringify(body)).not.toContain("EACCES");
        expect(JSON.stringify(body)).not.toContain("boom");
      }
    });
  });
});

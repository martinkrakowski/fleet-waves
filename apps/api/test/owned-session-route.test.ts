import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureOperatorComposition,
  getOperatorComposition,
} from "../server/wiring/operator/composition.js";
import { ownedSessionRoute, type OwnedSessionResult } from "../server/wiring/owned-session-route.js";
import {
  configurePresentedTokenResolver,
  type PresentedToken,
} from "../server/wiring/presented-token.js";

const PATH = "/v1/sessions/:id/heartbeat";

function makeToken(overrides: Partial<PresentedToken> = {}): PresentedToken {
  return { tokenId: "token-1", scopes: ["orchestrate"], ...overrides };
}

describe("ownedSessionRoute", () => {
  let server: Server;
  let baseUrl: string;
  let act: ReturnType<
    typeof vi.fn<(c: unknown, id: string, t: string) => Promise<OwnedSessionResult>>
  >;

  const request = async (path: string) => {
    const response = await fetch(`${baseUrl}${path}`, { method: "POST" });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  };

  beforeEach(() => {
    act = vi.fn<
      (c: unknown, id: string, t: string) => Promise<OwnedSessionResult>
    >(async () => ({ outcome: "updated", sessionId: "s1" }));
    configurePresentedTokenResolver(() => makeToken());
    configureOperatorComposition({
      inspectConfiguredCapabilities: () => [],
    } as unknown as Parameters<typeof configureOperatorComposition>[0]);

    const app = createApp();
    const router = createRouter();
    router.post(PATH, ownedSessionRoute(act) as EventHandler);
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
    configurePresentedTokenResolver(null);
    configureOperatorComposition(null);
  });

  it("returns 403 FORBIDDEN without calling act when presenting token lacks orchestrate scope", async () => {
    configurePresentedTokenResolver(() => makeToken({ scopes: ["read"] }));
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(403);
    expect(body).toMatchObject({
      code: "FORBIDDEN",
      result: { reason: "the presenting token lacks the orchestrate scope" },
    });
    expect((body as { operationId: string }).operationId).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(act).not.toHaveBeenCalled();
  });

  it("returns 404 NOT_FOUND with null result when act returns not-found", async () => {
    act.mockResolvedValue({ outcome: "not-found" });
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(404);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "NOT_FOUND",
      result: null,
    });
  });

  it("returns 403 FORBIDDEN when act returns not-owner", async () => {
    act.mockResolvedValue({ outcome: "not-owner" });
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(403);
    expect(body).toMatchObject({
      code: "FORBIDDEN",
      result: { reason: "this session was registered by another token" },
    });
    expect((body as { operationId: string }).operationId).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });

  it("returns 422 REFUSED with reason when act returns refused with reason", async () => {
    act.mockResolvedValue({ outcome: "refused", reason: "already retired" });
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(422);
    expect(body).toMatchObject({
      code: "REFUSED",
      result: { reason: "already retired" },
    });
    expect((body as { operationId: string }).operationId).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });

  it("returns 200 OK with the refused outcome when act returns refused without a reason property", async () => {
    act.mockResolvedValue({ outcome: "refused" });
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(200);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "OK",
      result: { outcome: "refused" },
    });
  });

  it("returns 200 OK with the result and passes decoded orchestratorId and tokenId to act on success", async () => {
    const { status, body } = await request(
      "/v1/sessions/team%2Falpha/heartbeat",
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "OK",
      result: { outcome: "updated", sessionId: "s1" },
    });
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith(
      getOperatorComposition(),
      "team/alpha",
      "token-1",
    );
  });

  it("returns 501 NOT_IMPLEMENTED when act throws Not implemented error", async () => {
    act.mockRejectedValue(new Error("Not implemented: retire session"));
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(501);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "NOT_IMPLEMENTED",
      result: null,
    });
  });

  it("returns thrown 4xx statusCode with BAD_REQUEST and null result", async () => {
    act.mockRejectedValue(
      Object.assign(new Error("nope"), { statusCode: 418 }),
    );
    const { status, body } = await request("/v1/sessions/s1/heartbeat");
    expect(status).toBe(418);
    expect(body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      code: "BAD_REQUEST",
      result: null,
    });
  });

  it("returns 500 INTERNAL_ERROR without running error getters or leaking messages on unexpected errors", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const getterInvocations = {
      statusCode: 0,
      message: 0,
      name: 0,
      getPrototypeOf: 0,
    };
    const cases: unknown[] = [
      new Error("secret /private/path"),
      null,
      "a thrown string",
      {
        // Getters must never run: the envelope reads own data descriptors only.
        get statusCode(): number {
          getterInvocations.statusCode += 1;
          throw new Error("statusCode getter ran");
        },
        get message(): string {
          getterInvocations.message += 1;
          throw new Error("message getter ran");
        },
        get name(): string {
          getterInvocations.name += 1;
          throw new Error("name getter ran");
        },
      },
      new Proxy(
        {},
        {
          getPrototypeOf(): object {
            getterInvocations.getPrototypeOf += 1;
            throw new Error("getPrototypeOf trap ran");
          },
        },
      ),
    ];
    for (const thrown of cases) {
      consoleError.mockClear();
      act.mockRejectedValue(thrown);
      const { status, body } = await request("/v1/sessions/s1/heartbeat");
      expect(status).toBe(500);
      expect(body).toEqual({
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: "INTERNAL_ERROR",
        result: null,
      });
      expect(getterInvocations.statusCode).toBe(0);
      expect(getterInvocations.message).toBe(0);
      expect(getterInvocations.name).toBe(0);
      for (const call of consoleError.mock.calls) {
        expect(call.join(" ")).not.toContain("secret");
        expect(call.join(" ")).not.toContain("/private/path");
      }
    }
    // Unlike the own-property getters, a `getPrototypeOf` trap is allowed to
    // run: the envelope invokes it only inside try/catch (isErrorInstance and
    // safeErrorName) and tolerates the throw. Prove both halves: the trap ran
    // and the request still completed with the safe 500 envelope above.
    expect(getterInvocations.getPrototypeOf).toBeGreaterThan(0);
    consoleError.mockRestore();
  });

  it("rejects invalid route parameters with 400 before invoking act", async () => {
    for (const segment of ["%2E", "%2E%2E", "%ZZ", "%01"]) {
      act.mockClear();
      // A raw request keeps the path bytes intact; fetch normalizes "." segments.
      const { status, body } = await rawRequest(
        `/v1/sessions/${segment}/heartbeat`,
      );
      expect(status).toBe(400);
      expect(JSON.stringify(body)).toContain("Invalid route parameter");
      expect(body).not.toHaveProperty("operationId");
      expect(act).not.toHaveBeenCalled();
    }
  });

  /** Sends the exact path bytes; `fetch` would normalize `.` segments away. */
  const rawRequest = (path: string): Promise<{ status: number; body: unknown }> =>
    new Promise((resolve, reject) => {
      const port = (server.address() as AddressInfo).port;
      const req = httpRequest(
        { host: "127.0.0.1", port, path, method: "POST" },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            try {
              resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) });
            } catch {
              resolve({ status: response.statusCode ?? 0, body: text });
            }
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
});

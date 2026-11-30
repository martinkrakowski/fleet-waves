// Direct unit tests for the owned-session route helper. Every test states
// what it actually asserts: the exact HTTP status, the exact envelope shape,
// and whether the wrapped use case (`act`) was invoked at all.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configureOperatorComposition,
  type OperatorComposition,
} from "../server/wiring/operator/composition.js";
import {
  configurePresentedTokenResolver,
  type PresentedToken,
} from "../server/wiring/presented-token.js";
import { ownedSessionRoute } from "../server/wiring/owned-session-route.js";
import type { OwnedSessionResult } from "../server/wiring/owned-session-route.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Act = (
  composition: OperatorComposition,
  orchestratorId: string,
  tokenId: string,
) => Promise<OwnedSessionResult>;

describe("ownedSessionRoute helper", () => {
  let server: Server;
  let baseUrl: string;
  let token: PresentedToken;
  // The use case the route wraps; each test replaces it.
  let act: Act;

  beforeEach(async () => {
    configurePresentedTokenResolver(() => token);
    // A minimal stub composition: the route passes it through to `act` untouched.
    configureOperatorComposition({
      inspectConfiguredCapabilities: {},
    } as unknown as OperatorComposition);

    act = async () => ({ outcome: "updated", sessionId: "s1" });
    const handler = ownedSessionRoute((...args: Parameters<Act>) => act(...args));

    const app = createApp();
    const router = createRouter();
    router.post("/v1/orchestrators/:id/heartbeat", handler as EventHandler);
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
    configurePresentedTokenResolver(null);
    configureOperatorComposition(null);
  });

  it("actually-asserts: returns 403 FORBIDDEN without calling act when presenting token lacks orchestrate scope", async () => {
    token = { tokenId: "t1", scopes: ["read"] };
    let actCalled = false;
    act = async () => {
      actCalled = true;
      return { outcome: "updated" };
    };

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "FORBIDDEN",
      result: { reason: "the presenting token lacks the orchestrate scope" },
    });
    expect(actCalled).toBe(false);
  });

  it("actually-asserts: returns 404 NOT_FOUND with null result when act returns not-found", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    act = async () => ({ outcome: "not-found" });

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "NOT_FOUND",
      result: null,
    });
  });

  it("actually-asserts: returns 403 FORBIDDEN when act returns not-owner", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    act = async () => ({ outcome: "not-owner" });

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "FORBIDDEN",
      result: { reason: "this session was registered by another token" },
    });
  });

  it("actually-asserts: returns 422 REFUSED with reason when act returns refused with reason", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    act = async () => ({ outcome: "refused", reason: "already retired" });

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(422);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "REFUSED",
      result: { reason: "already retired" },
    });
  });

  it("actually-asserts: falls through to 200 OK when act returns refused without a reason property", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    // `refused` but no `reason` property: the refused branch does not apply.
    act = async () => ({ outcome: "refused" });

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "OK",
      result: { outcome: "refused" },
    });
  });

  it("actually-asserts: returns 200 OK with the exact result, passing the decoded id and the presented token id to act", async () => {
    token = { tokenId: "token-77", scopes: ["orchestrate"] };
    let seenId: string | undefined;
    let seenTokenId: string | undefined;
    const result = { outcome: "updated", sessionId: "s1" };
    act = async (_composition, orchestratorId, tokenId) => {
      seenId = orchestratorId;
      seenTokenId = tokenId;
      return result;
    };

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(seenId).toBe("team/alpha");
    expect(seenTokenId).toBe("token-77");
    expect(res.status).toBe(200);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "OK",
      result,
    });
    expect((body as { operationId: string }).operationId).toMatch(UUID_PATTERN);
  });

  it("actually-asserts: returns 501 NOT_IMPLEMENTED when act throws Not implemented error", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    act = async () => {
      throw new Error("Not implemented: retire use case");
    };

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(501);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "NOT_IMPLEMENTED",
      result: null,
    });
  });

  it("actually-asserts: returns thrown 4xx statusCode with BAD_REQUEST and null result", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    act = async () => {
      const error = new Error("client mistake") as Error & { statusCode?: number };
      error.statusCode = 418;
      throw error;
    };

    const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
      method: "POST",
    });
    const body = await res.json();

    expect(res.status).toBe(418);
    expect(body).toEqual({
      operationId: expect.any(String),
      code: "BAD_REQUEST",
      result: null,
    });
  });

  it("actually-asserts: returns 500 INTERNAL_ERROR without running error getters or leaking messages on unexpected errors", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };

    // Each error exercises a hostile shape; none of its getters may run and
    // neither its message nor any path may reach the response body.
    const getterReads: string[] = [];
    const protoTrapReads: string[] = [];
    const throwingGetterError = {
      get statusCode(): never {
        getterReads.push("statusCode");
        throw new Error("getter reached");
      },
      get message(): never {
        getterReads.push("message");
        throw new Error("getter reached");
      },
      get name(): never {
        getterReads.push("name");
        throw new Error("getter reached");
      },
    };
    const proxyError = new Proxy(
      {},
      {
        getPrototypeOf() {
          protoTrapReads.push("getPrototypeOf");
          throw new Error("trap reached");
        },
      },
    );

    for (const thrown of [
      throwingGetterError,
      proxyError,
      new Error("secret /etc/fleet/state"),
      null,
      "a string error",
    ]) {
      act = async () => {
        throw thrown;
      };
      const res = await fetch(`${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`, {
        method: "POST",
      });
      const body = await res.json();

      expect(res.status, `status for thrown ${typeof thrown}`).toBe(500);
      expect(body, `body for thrown ${typeof thrown}`).toEqual({
        operationId: expect.any(String),
        code: "INTERNAL_ERROR",
        result: null,
      });
    }

    // The helper reads own data descriptors only: the error getters on the
    // thrown object never run. The proxy's getPrototypeOf trap does fire
    // during the safe `instanceof` probe and its throw is caught inside.
    expect(getterReads).toEqual([]);
    expect(protoTrapReads.length).toBeGreaterThan(0);
    const text = JSON.stringify(await (await fetch(
      `${baseUrl}/v1/orchestrators/team%2Falpha/heartbeat`,
      { method: "POST" },
    )).json());
    expect(text).not.toContain("secret /etc/fleet/state");
    expect(text).not.toContain("getter reached");
  });

  it("actually-asserts: rejects invalid route parameters with 400 before invoking act", async () => {
    token = { tokenId: "t1", scopes: ["orchestrate"] };
    let actCalled = false;
    act = async () => {
      actCalled = true;
      return { outcome: "updated" };
    };

    const handler = ownedSessionRoute((...args: Parameters<Act>) => act(...args)) as unknown as (
      event: unknown,
    ) => Promise<unknown>;
    for (const bad of ["", ".", "..", "%ZZ", "\u0007"]) {
      const event = { context: { params: { id: bad } } };
      await expect(handler(event), `param ${JSON.stringify(bad)}`).rejects.toMatchObject({
        statusCode: 400,
        statusMessage: "Invalid route parameter",
      });
    }
    expect(actCalled).toBe(false);
  });
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, ServerResponse, type IncomingMessage, type Server } from "node:http";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as h3 from "h3";
import { createApp, createEvent, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../server/middleware/security.js";
import { MAX_JSON_BODY_BYTES, readObjectBody } from "../server/wiring/http-input.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import {
  configurePresentedTokenResolver,
  presentedToken,
} from "../server/wiring/presented-token.js";
import {
  ACTOR_REFUSAL_REASON,
  configureSessionExchange,
  dropInteractiveSession,
  getInteractiveSession,
  isValidActor,
  LIVE_SESSION_LIMIT,
  mintSessionToken,
  registerInteractiveSession,
  SESSION_EXCHANGE_HEADER,
  SESSION_EXCHANGE_PATH,
  SESSION_LOGOUT_PATH,
  SESSION_TOKEN_TTL_MS,
  SESSION_TTL_MS,
  TOKENS_PER_SESSION_LIMIT,
  validateActor,
} from "../server/wiring/session-exchange.js";
import {
  issueWebLoginCode,
  resetWebLogin,
  WEB_LOGIN_CODE_FILE,
  WEB_LOGIN_CODE_MAX_LENGTH,
  WEB_LOGIN_CODE_TTL_MS,
  WEB_LOGIN_HEADER,
  WEB_LOGIN_LOCKOUT_MS,
  WEB_LOGIN_MAX_FAILURES,
  WEB_LOGIN_PATH,
  WEB_LOGIN_SCOPES,
} from "../server/wiring/web-login.js";
import { GET_ROUTE_PATTERNS, MUTATION_ROUTE_RULES } from "../server/wiring/route-scopes.js";

// Nitro auto-imports h3 utilities into the global scope at build time;
// vitest does not, so stub them globally before loading route modules.
for (const [key, value] of Object.entries(h3)) {
  if (typeof value === "function") {
    vi.stubGlobal(key, value);
  }
}
vi.stubGlobal("defineEventHandler", h3.defineEventHandler);
vi.stubGlobal("getRouterParam", h3.getRouterParam);
vi.stubGlobal("setResponseStatus", h3.setResponseStatus);
vi.stubGlobal("readBody", h3.readBody);
vi.stubGlobal("createError", h3.createError);
Object.assign(globalThis, {
  defineEventHandler: h3.defineEventHandler,
  getRouterParam: h3.getRouterParam,
  setResponseStatus: h3.setResponseStatus,
  readBody: h3.readBody,
  createError: h3.createError,
});

const VALID_TOKEN = "a".repeat(32);

describe("T3b session exchange", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let stopHandlerInvoked: boolean;
  let exchangePostHandler: EventHandler;
  let killallPostHandler: EventHandler;
  let healthGetHandler: EventHandler;
  let loginPostHandler: EventHandler;
  let logoutPostHandler: EventHandler;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(h3)) {
      if (typeof value === "function") {
        vi.stubGlobal(key, value);
      }
    }
    vi.stubGlobal("defineEventHandler", h3.defineEventHandler);
    vi.stubGlobal("getRouterParam", h3.getRouterParam);
    vi.stubGlobal("setResponseStatus", h3.setResponseStatus);
    vi.stubGlobal("readBody", h3.readBody);
    vi.stubGlobal("createError", h3.createError);
    Object.assign(globalThis, {
      defineEventHandler: h3.defineEventHandler,
      getRouterParam: h3.getRouterParam,
      setResponseStatus: h3.setResponseStatus,
      readBody: h3.readBody,
      createError: h3.createError,
    });

    exchangePostHandler = (await import("../server/routes/sessions/exchange.post.js")).default;
    killallPostHandler = (await import("../server/routes/v1/killall.post.js")).default;
    healthGetHandler = (await import("../server/routes/health.get.js")).default;
    loginPostHandler = (await import("../server/routes/sessions/login.post.js")).default;
    logoutPostHandler = (await import("../server/routes/sessions/logout.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-session-exchange-test-"));
    stopHandlerInvoked = false;
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    resetWebLogin();
    delete process.env.FLEET_STATE_DIR;
    delete process.env.FLEET_API_TOKEN_FILE;
    delete process.env.FLEET_API_ALLOWED_ORIGINS;

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.post(SESSION_EXCHANGE_PATH, exchangePostHandler);
    router.post(SESSION_LOGOUT_PATH, logoutPostHandler);
    router.post(WEB_LOGIN_PATH, loginPostHandler);
    router.post("/v1/decisions", eventHandler((event) => ({ presented: presentedToken(event) })));
    router.get("/v1/questions", eventHandler((event) => ({ presented: presentedToken(event) })));
    router.post("/v1/killall", killallPostHandler);
    router.post(
      "/v1/attempts/:id/stop",
      eventHandler(() => {
        stopHandlerInvoked = true;
        return { ok: true };
      }),
    );
    router.get("/unscoped", eventHandler(() => ({ ok: true })));
    app.use(router.handler);
    app.use("/health", healthGetHandler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetWebLogin();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    delete process.env.FLEET_STATE_DIR;
    delete process.env.FLEET_API_TOKEN_FILE;
    delete process.env.FLEET_API_ALLOWED_ORIGINS;
  });

  function configuredApi(): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  function sessionSecret(scopes: string[], actor = "owner"): string {
    const session = registerInteractiveSession({
      actor,
      scopes,
    });
    expect(session).not.toBeNull();
    return (session as { secret: string }).secret;
  }

  function exchangeUrl(): string {
    return `${baseUrl}${SESSION_EXCHANGE_PATH}`;
  }

  async function mint(secret: string, scopes: string[]): Promise<{ token: string; tokenId: string; scopes: string[] }> {
    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  it("mints a token bound to the session actor and keeps it in memory only", async () => {
    configuredApi();
    const before = readdirSync(tempDir).sort();
    const secret = sessionSecret(["verdict"]);

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const data = await res.json();
    expect(typeof data.tokenId).toBe("string");
    expect(data.tokenId.length).toBeGreaterThan(0);
    expect(typeof data.token).toBe("string");
    expect(data.token.length).toBeGreaterThanOrEqual(32);
    expect(data.scopes).toEqual(["verdict"]);
    expect(data.actor).toBe("owner");

    // No new file appears in the temp state dir (in-memory only).
    expect(readdirSync(tempDir).sort()).toEqual(before);
  });

  it("refuses to mint orchestrate", async () => {
    configuredApi();
    const secret = sessionSecret(["verdict"]);

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["orchestrate"] }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });
  });

  it("refuses dispatch, unknown and unpermitted scopes and echoes nothing", async () => {
    configuredApi();
    const secret = sessionSecret(["verdict"]);

    for (const scopes of [["dispatch"], ["not-a-scope"], ["read"]]) {
      const res = await fetch(exchangeUrl(), {
        method: "POST",
        headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
        body: JSON.stringify({ scopes }),
      });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).not.toContain("dispatch");
      expect(text).not.toContain("not-a-scope");
      expect(text).not.toContain("read");
    }

    const noScopes = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(noScopes.status).toBe(403);
    expect(await noScopes.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });
  });

  function exchangeRaw(secret: string, body: string): Promise<Response> {
    return fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body,
    });
  }

  it("a halt token reaches only the killall route", async () => {
    configuredApi();
    const { token } = await mint(sessionSecret(["halt"]), ["halt"]);
    expect(GET_ROUTE_PATTERNS.length).toBeGreaterThan(0);
    expect(MUTATION_ROUTE_RULES.length).toBeGreaterThan(0);
    const routes = [
      ...GET_ROUTE_PATTERNS.map((pattern) => ["GET", pattern] as const),
      ...MUTATION_ROUTE_RULES.map(([method, pattern]) => [method, pattern] as const),
    ];
    for (const [method, pattern] of routes) {
      if (method === "POST" && pattern === "/v1/killall") {
        continue;
      }
      const path = pattern.replace(/:[^/]+/g, "x1");
      const res = await fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
      expect(res.status, `${method} ${pattern}`).toBe(403);
      expect(await res.json(), `${method} ${pattern}`).toEqual({ error: "Forbidden: scope required" });
    }
    const killall = await fetch(`${baseUrl}/v1/killall`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(killall.status).toBe(415);
    expect(await killall.json()).toEqual({
      error: "Unsupported Media Type: Content-Type must be application/json",
    });
  });

  it("mints halt only for a session that holds it", async () => {
    configuredApi();
    const without = sessionSecret(["read"]);
    for (const scopes of [["halt"], ["read", "halt"]]) {
      const res = await exchangeRaw(without, JSON.stringify({ scopes }));
      expect(res.status, scopes.join(",")).toBe(403);
      expect(await res.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });
    }
    const held = await mint(sessionSecret(["halt"]), ["halt"]);
    expect(held.scopes).toEqual(["halt"]);
  });

  it("refuses a missing or malformed scope list naming halt and mints nothing", async () => {
    configuredApi();
    const secret = sessionSecret(["halt"]);
    const bodies = [
      "{}",
      '{"scopes":null}',
      '{"scopes":"halt"}',
      '{"scopes":["halt",1]}',
      '{"scopes":{"0":"halt","length":1}}',
    ];
    for (const body of bodies) {
      const res = await exchangeRaw(secret, body);
      expect(res.status, body).toBe(403);
      expect(await res.json(), body).toEqual({ error: "Forbidden: scope requested is not mintable" });
    }
    // Every place under the per-session limit is still free.
    for (let i = 0; i < TOKENS_PER_SESSION_LIMIT; i++) {
      expect((await exchangeRaw(secret, '{"scopes":["halt"]}')).status, String(i)).toBe(200);
    }
    expect((await exchangeRaw(secret, '{"scopes":["halt"]}')).status).toBe(403);
  });

  it("mints only the listed scope when other keys of the body name halt", async () => {
    configuredApi();
    const secret = sessionSecret(["read", "message", "halt"]);
    for (const scope of ["read", "message"]) {
      const body =
        `{"scopes":["${scope}"],"prototype":{"scopes":["halt"]},"extra":["halt"]}`;
      const res = await exchangeRaw(secret, body);
      expect(res.status, scope).toBe(200);
      expect((await res.json()).scopes, scope).toEqual([scope]);
    }
  });

  it("refuses a body with a __proto__ or constructor key naming halt and mints nothing", async () => {
    configuredApi();
    const secret = sessionSecret(["read", "halt"]);
    for (const extra of ['"__proto__":{"scopes":["halt"]}', '"constructor":["halt"]']) {
      const res = await exchangeRaw(secret, `{"scopes":["read"],${extra}}`);
      expect(res.status, extra).toBe(400);
    }
    // Every place under the per-session limit is still free.
    for (let i = 0; i < TOKENS_PER_SESSION_LIMIT; i++) {
      expect((await exchangeRaw(secret, '{"scopes":["read"]}')).status, String(i)).toBe(200);
    }
  });

  it("refuses the on-disk bearer on the exchange", async () => {
    configuredApi();
    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(res.status).toBe(403);
  });

  it("refuses a missing or wrong session credential without echoing it", async () => {
    configuredApi();
    const wrongSecret = "x".repeat(40);

    const missing = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(missing.status).toBe(403);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await missing.text()).not.toContain("verdict");

    const wrong = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: wrongSecret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get("cache-control")).toBe("no-store");
    expect(await wrong.text()).not.toContain(wrongSecret);
  });

  it("lets a minted token authenticate /v1 by its scopes and carries the actor", async () => {
    configuredApi();
    const secret = sessionSecret(["verdict"]);
    const minted = await mint(secret, ["verdict"]);

    const res = await fetch(`${baseUrl}/v1/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.presented.tokenId).toBe(minted.tokenId);
    expect(body.presented.scopes).toEqual(["verdict"]);
    expect(body.presented.actor).toBe("owner");
  });

  it("enforces scopes for session tokens", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const minted = await mint(secret, ["read"]);

    const getRes = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(getRes.status).toBe(200);

    const stopRes = await fetch(`${baseUrl}/v1/attempts/a1/stop`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(403);
    expect(await stopRes.json()).toEqual({ error: "Forbidden: scope required" });
    expect(stopHandlerInvoked).toBe(false);
  });

  it("keeps minted tokens in memory only and clears them with the registry", async () => {
    configuredApi();
    const before = readdirSync(tempDir).sort();
    const secret = sessionSecret(["read"]);
    const minted = await mint(secret, ["read"]);

    configureSessionExchange();

    const res = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(res.status).toBe(401);
    expect(readdirSync(tempDir).sort()).toEqual(before);
  });

  it("fails closed at the live token limit and keeps earlier tokens working", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const minted: string[] = [];
    for (let i = 0; i < 16; i++) {
      minted.push((await mint(secret, ["read"])).token);
    }

    const over = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["read"] }),
    });
    expect(over.status).toBe(403);
    expect(await over.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });

    const res = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${minted[0]}` },
    });
    expect(res.status).toBe(200);
  });

  it("never treats the on-disk bearer as an interactive session", async () => {
    configuredApi();

    // The active API bearer is the reusable on-disk token. Presenting it as the
    // session-credential header must not mint: no session was ever established,
    // and possession of a file-backed bearer is never owner authentication.
    const asSessionCredential = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        [SESSION_EXCHANGE_HEADER]: VALID_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(asSessionCredential.status).toBe(403);
    expect(await asSessionCredential.text()).not.toContain(VALID_TOKEN);

    // Only a server-established interactive session (the login lane) can mint,
    // and the minted token binds to the actor the login recorded.
    const secret = sessionSecret(["verdict"], "verified-owner");
    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        [SESSION_EXCHANGE_HEADER]: secret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.actor).toBe("verified-owner");
  });

  it("refuses registration of orchestrate, dispatch or unknown scopes and a blank actor", () => {
    configureFleetApiRuntime({ stateDir: tempDir });

    expect(
      registerInteractiveSession({ actor: "owner", scopes: ["orchestrate"] }),
    ).toBeNull();
    expect(
      registerInteractiveSession({ actor: "owner", scopes: ["dispatch"] }),
    ).toBeNull();
    expect(
      registerInteractiveSession({ actor: "owner", scopes: ["not-a-scope"] }),
    ).toBeNull();
    expect(
      registerInteractiveSession({ actor: "owner", scopes: [] }),
    ).toBeNull();
    expect(
      registerInteractiveSession({ actor: "   ", scopes: ["read"] }),
    ).toBeNull();

    // Only the mintable, registered scopes ever reach a session.
    const session = registerInteractiveSession({
      actor: "owner",
      scopes: ["read", "verdict"],
    });
    expect(session).not.toBeNull();
    expect(session?.scopes).toEqual(["read", "verdict"]);
    expect(getInteractiveSession(session!.sessionId)?.scopes).toEqual(["read", "verdict"]);
  });

  it("fails closed when the exchange has no established session", async () => {
    configuredApi();
    configureSessionExchange();

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        [SESSION_EXCHANGE_HEADER]: "a".repeat(40),
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(res.status).toBe(403);

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);

    const v1 = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(v1.status).toBe(200);
  });

  it("returns Cache-Control: no-store when rejected by the origin check", async () => {
    configuredApi();
    process.env.FLEET_API_ALLOWED_ORIGINS = "http://localhost:3000";
    const secret = sessionSecret(["verdict"]);

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        [SESSION_EXCHANGE_HEADER]: secret,
        "content-type": "application/json",
        origin: "http://evil.com",
      },
      body: JSON.stringify({ scopes: ["verdict"] }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Forbidden origin" });
  });

  it("sets Cache-Control: no-store before reading body so every response has it", async () => {
    configuredApi();
    const secret = sessionSecret(["verdict"]);

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        [SESSION_EXCHANGE_HEADER]: secret,
        "content-type": "application/json",
      },
      body: "not-json{",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses GET requests on the exchange", async () => {
    configuredApi();
    const secret = sessionSecret(["verdict"]);

    const res = await fetch(exchangeUrl(), {
      method: "GET",
      headers: {
        [SESSION_EXCHANGE_HEADER]: secret,
      },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "Forbidden: session exchange requires the interactive session credential",
    });
  });

  it("limits an actor to at most 128 characters of [A-Za-z0-9._@-], refusing anything else with a fixed reason", () => {
    configureFleetApiRuntime({ stateDir: tempDir });

    // Valid actors
    expect(isValidActor("owner")).toBe(true);
    expect(isValidActor("user@domain.org")).toBe(true);
    expect(isValidActor("agent_1.0-alpha")).toBe(true);
    expect(isValidActor("a".repeat(128))).toBe(true);
    expect(validateActor("owner")).toEqual({ ok: true, actor: "owner" });

    // Invalid actors: length > 128
    expect(isValidActor("a".repeat(129))).toBe(false);
    expect(validateActor("a".repeat(129))).toEqual({ ok: false, reason: ACTOR_REFUSAL_REASON });

    // Invalid actors: empty or whitespace
    expect(isValidActor("")).toBe(false);
    expect(isValidActor("   ")).toBe(false);
    expect(validateActor("")).toEqual({ ok: false, reason: ACTOR_REFUSAL_REASON });

    // Invalid actors: forbidden characters
    expect(isValidActor("user name")).toBe(false);
    expect(isValidActor("user!name")).toBe(false);
    expect(isValidActor("user/admin")).toBe(false);
    expect(isValidActor("user#1")).toBe(false);
    expect(isValidActor("user$")).toBe(false);
    expect(validateActor("user!name")).toEqual({ ok: false, reason: ACTOR_REFUSAL_REASON });

    // Invalid actors: non-string
    expect(isValidActor(null)).toBe(false);
    expect(isValidActor(undefined)).toBe(false);
    expect(isValidActor(123)).toBe(false);
    expect(validateActor(null)).toEqual({ ok: false, reason: ACTOR_REFUSAL_REASON });

    // registerInteractiveSession refuses invalid actors
    expect(registerInteractiveSession({ actor: "a".repeat(129), scopes: ["read"] })).toBeNull();
    expect(registerInteractiveSession({ actor: "owner!", scopes: ["read"] })).toBeNull();
    expect(registerInteractiveSession({ actor: "owner/admin", scopes: ["read"] })).toBeNull();
    expect(registerInteractiveSession({ actor: "owner name", scopes: ["read"] })).toBeNull();
  });

  it("stores sessionId on each live token", async () => {
    configuredApi();
    const session = registerInteractiveSession({ actor: "owner", scopes: ["read"] });
    expect(session).not.toBeNull();
    const minted = await mint(session!.secret, ["read"]);

    const res = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.presented.sessionId).toBe(session!.sessionId);
  });

  it("drops an interactive session and removes its tokens", async () => {
    configuredApi();
    const sessionA = registerInteractiveSession({ actor: "owner-a", scopes: ["read"] });
    const sessionB = registerInteractiveSession({ actor: "owner-b", scopes: ["read"] });
    expect(sessionA).not.toBeNull();
    expect(sessionB).not.toBeNull();

    const mintedA = await mint(sessionA!.secret, ["read"]);
    const mintedB = await mint(sessionB!.secret, ["read"]);

    // Both tokens work initially
    const resA1 = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${mintedA.token}` },
    });
    expect(resA1.status).toBe(200);
    const resB1 = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${mintedB.token}` },
    });
    expect(resB1.status).toBe(200);

    // Drop session A
    const dropped = dropInteractiveSession(sessionA!.sessionId);
    expect(dropped).toBe(true);

    // Session A is gone from getInteractiveSession
    expect(getInteractiveSession(sessionA!.sessionId)).toBeNull();

    // Token A is refused
    const resA2 = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${mintedA.token}` },
    });
    expect(resA2.status).toBe(401);

    // Session A secret is refused on exchange
    const exchangeA = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: sessionA!.secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["read"] }),
    });
    expect(exchangeA.status).toBe(403);

    // Session B and its token are unaffected
    const resB2 = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${mintedB.token}` },
    });
    expect(resB2.status).toBe(200);
    expect(getInteractiveSession(sessionB!.sessionId)).not.toBeNull();
  });

  it("enforces the 16-token limit per session so one session cannot lock out others", async () => {
    configuredApi();
    const secretA = sessionSecret(["read"], "owner-a");
    const secretB = sessionSecret(["read"], "owner-b");

    // Session A mints 16 tokens
    for (let i = 0; i < TOKENS_PER_SESSION_LIMIT; i++) {
      await mint(secretA, ["read"]);
    }

    // Session A cannot mint a 17th token
    const overA = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secretA, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["read"] }),
    });
    expect(overA.status).toBe(403);
    expect(await overA.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });

    // Session B is not locked out and can mint its tokens
    const mintedB = await mint(secretB, ["read"]);
    expect(typeof mintedB.token).toBe("string");
  });

  it("caps live sessions at a fixed limit and refuses registration beyond it", () => {
    configuredApi();
    const sessionIds: string[] = [];
    for (let i = 0; i < LIVE_SESSION_LIMIT; i++) {
      const s = registerInteractiveSession({
        actor: `owner-${i}`,
        scopes: ["read"],
      });
      expect(s).not.toBeNull();
      sessionIds.push(s!.sessionId);
    }

    // Beyond the cap is refused
    const over = registerInteractiveSession({
      actor: "owner-extra",
      scopes: ["read"],
    });
    expect(over).toBeNull();

    // Dropping a session allows a new session to be registered
    expect(dropInteractiveSession(sessionIds[0])).toBe(true);
    const replacement = registerInteractiveSession({
      actor: "owner-replacement",
      scopes: ["read"],
    });
    expect(replacement).not.toBeNull();
  });

  it("a web-login session mints operate and tail, is refused unmintable scopes, and the shared bearer still presents [\"orchestrate\"] and is refused on the exchange — shared-bearer coverage is limited to presented scopes and exchange refusal, not route-access restriction", async () => {
    configuredApi();
    const secret = sessionSecret([...WEB_LOGIN_SCOPES], "owner");

    // The web-login session can mint the operate/tail subset and that token
    // reaches an operate route.
    const mintRes = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["operate", "tail"] }),
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { token: string; tokenId: string; scopes: string[] };
    expect(minted.scopes).toEqual(["operate", "tail"]);

    const stopRes = await fetch(`${baseUrl}/v1/attempts/a1/stop`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    expect(stopHandlerInvoked).toBe(true);

    // The same session cannot mint scopes outside the interactive allowance.
    for (const scopes of [["verdict"], ["hook"], ["orchestrate"], ["dispatch"], ["not-a-scope"]]) {
      const refused = await fetch(exchangeUrl(), {
        method: "POST",
        headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
        body: JSON.stringify({ scopes }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "Forbidden: scope requested is not mintable" });
    }

    // A token minted with only operate/tail is refused on verdict and read routes.
    const decisionsRes = await fetch(`${baseUrl}/v1/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(decisionsRes.status).toBe(403);
    expect(await decisionsRes.json()).toEqual({ error: "Forbidden: scope required" });

    const questionsRes = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(questionsRes.status).toBe(403);
    expect(await questionsRes.json()).toEqual({ error: "Forbidden: scope required" });

    // The shared bearer still presents exactly ["orchestrate"] and is still
    // refused on the exchange. Note: security.ts bypasses scope checks for
    // SHARED_BEARER_TOKEN_ID, so this asserts only the presented scopes and
    // the exchange refusal — not any route-access restriction.
    const bearerRes = await fetch(`${baseUrl}/v1/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(bearerRes.status).toBe(200);
    const bearerBody = await bearerRes.json();
    expect(bearerBody.presented.scopes).toEqual(["orchestrate"]);
    expect(bearerBody.presented.scopes).not.toEqual([...WEB_LOGIN_SCOPES]);

    const bearerExchange = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${VALID_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["read"] }),
    });
    expect(bearerExchange.status).toBe(403);
  });

  it("refuses a scoped read token on any path outside /v1 while allowing the shared bearer", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const minted = await mint(secret, ["read"]);

    // Scoped token is refused on /unscoped
    const resScoped = await fetch(`${baseUrl}/unscoped`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(resScoped.status).toBe(401);
    expect(await resScoped.json()).toEqual({ error: "Unauthorized: invalid bearer token" });

    // Shared bearer is permitted on /unscoped
    const resShared = await fetch(`${baseUrl}/unscoped`, {
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(resShared.status).toBe(200);
    expect(await resShared.json()).toEqual({ ok: true });
  });

  it("refuses a minted token as a bearer on the exchange", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const minted = await mint(secret, ["read"]);

    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["read"] }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  function advanceClockTo(nowMs: number): void {
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
  }

  function captureStderr(): () => string {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return () => spy.mock.calls.map((call) => String(call[0])).join("");
  }

  function codeOnDisk(): string {
    return (JSON.parse(readFileSync(join(tempDir, WEB_LOGIN_CODE_FILE), "utf8")) as { code: string }).code;
  }

  function exchangeWith(secret: string): Promise<Response> {
    return fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["read"] }),
    });
  }

  function logoutWith(headers: Record<string, string>, method = "POST"): Promise<Response> {
    return fetch(`${baseUrl}${SESSION_LOGOUT_PATH}`, { method, headers });
  }

  function logout(secret: string): Promise<Response> {
    return logoutWith({ [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" });
  }

  function login(code: string | null): Promise<Response> {
    return fetch(`${baseUrl}${WEB_LOGIN_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(code === null ? {} : { [WEB_LOGIN_HEADER]: code }),
      },
      body: "{}",
    });
  }

  async function questionsStatus(token: string): Promise<number> {
    const res = await fetch(`${baseUrl}/v1/questions`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return res.status;
  }

  it("refuses an expired interactive session on exchange, logout, and minted tokens", async () => {
    configuredApi();
    const start = 1_000_000;
    advanceClockTo(start);
    const session = registerInteractiveSession({ actor: "owner", scopes: ["read"] })!;
    const snapshot = getInteractiveSession(session.sessionId)!;
    expect(snapshot.createdAtMs).toBe(start);
    expect(snapshot.expiresAtMs).toBe(start + SESSION_TTL_MS);

    // Minted just before the session ends, so the token's own TTL has not run out.
    advanceClockTo(start + SESSION_TTL_MS - 1);
    const minted = await mint(session.secret, ["read"]);
    expect(await questionsStatus(minted.token)).toBe(200);

    advanceClockTo(start + SESSION_TTL_MS);
    expect(await questionsStatus(minted.token)).toBe(401);
    for (const res of [await exchangeWith(session.secret), await logout(session.secret)]) {
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(getInteractiveSession(session.sessionId)).toBeNull();
    expect(mintSessionToken(snapshot, ["read"])).toBeNull();
  });

  it("accepts a minted token past one hour and refuses it once the session lifetime has passed", async () => {
    configuredApi();
    const start = 1_000_000;
    advanceClockTo(start);
    const secret = sessionSecret(["read"]);
    const minted = await mint(secret, ["read"]);
    expect(SESSION_TOKEN_TTL_MS).toBe(SESSION_TTL_MS);

    advanceClockTo(start + 61 * 60 * 1000);
    expect(await questionsStatus(minted.token)).toBe(200);

    advanceClockTo(start + SESSION_TTL_MS - 1);
    expect(await questionsStatus(minted.token)).toBe(200);

    advanceClockTo(start + SESSION_TTL_MS);
    expect(await questionsStatus(minted.token)).toBe(401);
  });

  it("evicts expired sessions before enforcing LIVE_SESSION_LIMIT", async () => {
    configuredApi();
    captureStderr();
    const start = 1_000_000;
    advanceClockTo(start);
    for (let i = 0; i < LIVE_SESSION_LIMIT; i++) {
      sessionSecret(["read"]);
    }
    const code = issueWebLoginCode(tempDir)!;

    const full = await login(code);
    expect(full.status).toBe(403);
    expect(codeOnDisk()).toBe(code);

    // Past the session TTL; a code is issued again so that it is still in date.
    advanceClockTo(start + SESSION_TTL_MS);
    const later = issueWebLoginCode(tempDir)!;
    expect((await login(later)).status).toBe(200);
    // The login spent the code it presented; the eviction did not replace it first.
    expect(existsSync(join(tempDir, WEB_LOGIN_CODE_FILE))).toBe(false);
  });

  it("revokes an interactive session and its minted tokens via POST /sessions/logout", async () => {
    configuredApi();
    process.env.FLEET_API_ALLOWED_ORIGINS = "http://allowed.example";
    const session = registerInteractiveSession({ actor: "owner", scopes: ["read"] })!;
    const other = sessionSecret(["read"], "other");
    const minted = await mint(session.secret, ["read"]);
    const snapshot = getInteractiveSession(session.sessionId)!;

    const missing = await logoutWith({ "content-type": "application/json" });
    const wrong = await logout("x".repeat(40));
    const get = await logoutWith({ [SESSION_EXCHANGE_HEADER]: session.secret }, "GET");
    for (const res of [missing, wrong, get]) {
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const origin = await logoutWith({
      [SESSION_EXCHANGE_HEADER]: session.secret,
      "content-type": "application/json",
      origin: "http://evil.example",
    });
    expect(origin.status).toBe(403);
    expect(origin.headers.get("cache-control")).toBe("no-store");
    expect(await origin.json()).toEqual({ error: "Forbidden origin" });
    const plain = await logoutWith({
      [SESSION_EXCHANGE_HEADER]: session.secret,
      "content-type": "text/plain",
    });
    expect(plain.status).toBe(415);
    expect(await questionsStatus(minted.token)).toBe(200);

    const done = await logout(session.secret);
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(await done.json()).toEqual({ ok: true, sessionId: session.sessionId });

    expect((await logout(session.secret)).status).toBe(403);
    expect((await exchangeWith(session.secret)).status).toBe(403);
    expect(await questionsStatus(minted.token)).toBe(401);
    // A copy of the session taken before the logout can no longer mint.
    expect(mintSessionToken(snapshot, ["read"])).toBeNull();
    expect((await exchangeWith(other)).status).toBe(200);
  });

  it("issues a fresh login code after logout and after code expiry", async () => {
    configuredApi();
    captureStderr();
    const start = 1_000_000;
    advanceClockTo(start);
    const first = issueWebLoginCode(tempDir)!;
    const established = (await (await login(first)).json()) as { secret: string };
    expect(existsSync(join(tempDir, WEB_LOGIN_CODE_FILE))).toBe(false);

    expect((await logout(established.secret)).status).toBe(200);
    const second = codeOnDisk();
    expect(second).not.toBe(first);

    const later = start + WEB_LOGIN_CODE_TTL_MS + 1;
    advanceClockTo(later);
    expect((await login(second)).status).toBe(403);
    const third = codeOnDisk();
    expect(third).not.toBe(second);
    expect((await login(third)).status).toBe(200);

    // A session that simply times out also leaves a code to log in with.
    expect(existsSync(join(tempDir, WEB_LOGIN_CODE_FILE))).toBe(false);
    advanceClockTo(later + SESSION_TTL_MS);
    await exchangeWith("x".repeat(40));
    expect((await login(codeOnDisk())).status).toBe(200);
  });

  it("refuses an expired web login code, removes the code file, and logs without echoing the code", async () => {
    configuredApi();
    const start = 1_000_000;
    advanceClockTo(start);
    const code = issueWebLoginCode(tempDir)!;
    const stderr = captureStderr();

    advanceClockTo(start + WEB_LOGIN_CODE_TTL_MS + 1);
    const res = await login(code);
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).not.toContain(code);
    expect(readFileSync(join(tempDir, WEB_LOGIN_CODE_FILE), "utf8")).not.toContain(code);
    expect(stderr()).toContain("web login refused: web login code expired");
    expect(stderr()).not.toContain(code);
    expect(stderr()).not.toContain(codeOnDisk());
  });

  it("accepts a web login code at exactly its time limit", async () => {
    configuredApi();
    captureStderr();
    const start = 1_000_000;
    advanceClockTo(start);
    const code = issueWebLoginCode(tempDir)!;

    advanceClockTo(start + WEB_LOGIN_CODE_TTL_MS);
    expect((await login(code)).status).toBe(200);
  });

  it("throttles POST /sessions/login with 429 after consecutive failed attempts", async () => {
    configuredApi();
    const start = 1_000_000;
    advanceClockTo(start);
    const code = issueWebLoginCode(tempDir)!;
    const stderr = captureStderr();
    const wrong = "wrong-code-value";

    // Refusals that compare nothing never count towards the throttle.
    for (let i = 0; i < WEB_LOGIN_MAX_FAILURES; i++) {
      expect((await login(null)).status).toBe(403);
      expect((await login("x".repeat(WEB_LOGIN_CODE_MAX_LENGTH + 1))).status).toBe(403);
    }
    for (let i = 0; i < WEB_LOGIN_MAX_FAILURES; i++) {
      expect((await login(wrong)).status).toBe(403);
    }

    advanceClockTo(start + 1_500);
    const throttled = await login(code);
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe(
      String(Math.ceil((WEB_LOGIN_LOCKOUT_MS - 1_500) / 1000)),
    );
    expect(throttled.headers.get("cache-control")).toBe("no-store");
    expect(await throttled.json()).toEqual({
      error: "Too Many Requests: web login temporarily throttled",
    });
    expect(stderr()).toContain("web login refused: throttled");
    expect(stderr()).not.toContain(wrong);
    expect(stderr()).not.toContain(code);

    advanceClockTo(start + WEB_LOGIN_LOCKOUT_MS);
    expect((await login(code)).status).toBe(200);
  });

  it("does not re-lock after an elapsed lockout on a single wrong code", async () => {
    configuredApi();
    const start = 1_000_000;
    advanceClockTo(start);
    const code = issueWebLoginCode(tempDir)!;
    for (let i = 0; i < WEB_LOGIN_MAX_FAILURES; i++) {
      expect((await login("wrong-code-value")).status).toBe(403);
    }
    expect((await login(code)).status).toBe(429);

    advanceClockTo(start + WEB_LOGIN_LOCKOUT_MS);
    expect((await login("wrong-code-value")).status).toBe(403);
    expect((await login(code)).status).toBe(200);
  });

  it("refuses oversized or non-string web login codes with 403 and never echoes them", async () => {
    configuredApi();
    issueWebLoginCode(tempDir);
    const stderr = captureStderr();
    const oversized = "y".repeat(WEB_LOGIN_CODE_MAX_LENGTH + 1);

    const res = await login(oversized);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(oversized);

    const event = {
      node: {
        req: { headers: { [WEB_LOGIN_HEADER]: 8675309 } },
        res: { statusCode: 200, setHeader: () => undefined },
      },
    };
    const result = (loginPostHandler as (input: unknown) => unknown)(event);
    expect(event.node.res.statusCode).toBe(403);
    expect(JSON.stringify(result)).not.toContain("8675309");
    expect(stderr()).toContain("web login refused: web login code invalid");
    expect(stderr()).toContain("web login refused: web login code missing");
    expect(stderr()).not.toContain(oversized);
    expect(stderr()).not.toContain("8675309");
  });

  it("refuses an oversize exchange body with 413 and closes the connection", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["read"], pad: "x".repeat(MAX_JSON_BODY_BYTES) }),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("connection")).toBe("close");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 400 for a non-object exchange body and mints nothing", async () => {
    configuredApi();
    const secret = sessionSecret(["read"]);
    const res = await fetch(exchangeUrl(), {
      method: "POST",
      headers: { [SESSION_EXCHANGE_HEADER]: secret, "content-type": "application/json" },
      body: JSON.stringify(["read"]),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects readObjectBody with BODY_INCOMPLETE when fewer bytes than content-length arrive", async () => {
    const source = new EventEmitter();
    const req = Object.assign(source, {
      method: "POST",
      url: SESSION_EXCHANGE_PATH,
      headers: { "content-type": "application/json", "content-length": "10" },
    }) as unknown as IncomingMessage;
    const pending = readObjectBody(createEvent(req, new ServerResponse(req)));
    source.emit("data", Buffer.from("abc"));
    source.emit("end");
    await expect(pending).rejects.toMatchObject({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
  });

  it("rejects readObjectBody with BODY_INCOMPLETE when the stream closes or errors before end", async () => {
    for (const stop of ["close", "error"] as const) {
      const source = new EventEmitter();
      const req = Object.assign(source, {
        method: "POST",
        url: SESSION_EXCHANGE_PATH,
        headers: { "transfer-encoding": "chunked" },
      }) as unknown as IncomingMessage;
      const pending = readObjectBody(createEvent(req, new ServerResponse(req)));
      source.emit("data", Buffer.from("{"));
      source.emit(stop, stop === "error" ? new Error("aborted") : undefined);
      await expect(pending).rejects.toMatchObject({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
    }
  });
});

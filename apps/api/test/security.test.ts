import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as h3 from "h3";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../server/middleware/security.js";
import { bootstrapFleetApiFromEnv } from "../server/plugins/runtime.js";
import { readObjectBody, readQueryRecord } from "../server/wiring/http-input.js";
import {
  configureFleetApiRuntime,
  isFleetApiRuntimeConfigured,
} from "../server/wiring/runtime.js";
import {
  getActiveApiToken,
  readApiTokenFromFile,
  setActiveApiToken,
} from "../server/wiring/token.js";
import { configureWorkComposition } from "../server/wiring/work/composition.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";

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
const ANOTHER_VALID_TOKEN = "b".repeat(48);

describe("API Security and Hardening", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let stopHandlerInvoked: boolean;
  let attemptGetHandler: EventHandler;
  let reconcilePostHandler: EventHandler;
  let stopPostHandler: EventHandler;
  let assessmentPostHandler: EventHandler;
  let healthGetHandler: EventHandler;
  let changesGetHandlerInvoked: boolean;
  let tailGetHandlerInvoked: boolean;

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

    attemptGetHandler = (await import("../server/routes/v1/attempts/[id].get.js")).default;
    reconcilePostHandler = (await import("../server/routes/v1/attempts/[id]/reconcile.post.js")).default;
    stopPostHandler = (await import("../server/routes/v1/attempts/[id]/stop.post.js")).default;
    assessmentPostHandler = (
      await import("../server/routes/v1/heads/[sha]/assessment.post.js")
    ).default;
    healthGetHandler = (await import("../server/routes/health.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-test-"));
    stopHandlerInvoked = false;
    changesGetHandlerInvoked = false;
    tailGetHandlerInvoked = false;
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
    configurePresentedTokenResolver(null);
    delete process.env.FLEET_STATE_DIR;
    delete process.env.FLEET_API_TOKEN_FILE;
    delete process.env.FLEET_API_ALLOWED_ORIGINS;
    delete process.env.FLEET_API_LIVE_SCOPED_ONLY;

    const app = createApp();
    app.use(securityMiddleware);
    app.use(
      "/v1/test",
      eventHandler(async (event) => {
        const body = await readObjectBody(event);
        const query = readQueryRecord(event);
        return { ok: true, body, query };
      }),
    );
    app.use(
      "/v1/own",
      eventHandler((event) => {
        h3.setResponseHeader(event, "cache-control", "private, max-age=5");
        return { ok: true };
      }),
    );
    const router = createRouter();
    router.post("/v1/attempts/:id/reconcile", reconcilePostHandler);
    router.post("/v1/heads/:sha/assessment", assessmentPostHandler);
    router.get("/v1/attempts/:id", attemptGetHandler);
    router.get(
      "/v1/changes",
      eventHandler(() => {
        changesGetHandlerInvoked = true;
        return { ok: true, route: "changes" };
      }),
    );
    router.get(
      "/v1/attempts/:id/tail",
      eventHandler(() => {
        tailGetHandlerInvoked = true;
        return { ok: true, route: "tail" };
      }),
    );
    router.post(
      "/v1/attempts/:id/stop",
      eventHandler(async (event) => {
        stopHandlerInvoked = true;
        return stopPostHandler(event);
      }),
    );
    router.get(
      "/",
      eventHandler(() => ({ status: "ok", app: "api" })),
    );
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
    configurePresentedTokenResolver(null);
    delete process.env.FLEET_STATE_DIR;
    delete process.env.FLEET_API_TOKEN_FILE;
    delete process.env.FLEET_API_ALLOWED_ORIGINS;
    delete process.env.FLEET_API_LIVE_SCOPED_ONLY;
  });

  describe("readApiTokenFromFile", () => {
    it("returns null for non-existent file", () => {
      expect(readApiTokenFromFile(join(tempDir, "missing"))).toBeNull();
    });

    it("returns null for symlink file", () => {
      const realPath = join(tempDir, "token-real");
      const linkPath = join(tempDir, "token-link");
      writeFileSync(realPath, VALID_TOKEN + "\n", { mode: 0o600 });
      chmodSync(realPath, 0o600);
      symlinkSync(realPath, linkPath);
      expect(readApiTokenFromFile(linkPath)).toBeNull();
    });

    it("returns null for file with group/other permissions", () => {
      const path = join(tempDir, "token-insecure");
      writeFileSync(path, VALID_TOKEN + "\n", { mode: 0o644 });
      chmodSync(path, 0o644);
      expect(readApiTokenFromFile(path)).toBeNull();
    });

    it("returns null if token length is less than 32 characters", () => {
      const path = join(tempDir, "token-short");
      writeFileSync(path, "short-secret\n", { mode: 0o600 });
      chmodSync(path, 0o600);
      expect(readApiTokenFromFile(path)).toBeNull();
    });

    it("returns null if token contains invalid characters", () => {
      const path = join(tempDir, "token-invalid");
      writeFileSync(path, "a".repeat(31) + "!\n", { mode: 0o600 });
      chmodSync(path, 0o600);
      expect(readApiTokenFromFile(path)).toBeNull();
    });

    it("returns null for a file over 16 KiB, whatever follows the token", () => {
      const path = join(tempDir, "token-large");
      const content = `${VALID_TOKEN}\n`;
      writeFileSync(path, content.padEnd(16 * 1024), { mode: 0o600 });
      expect(readApiTokenFromFile(path)).toBe(VALID_TOKEN);
      writeFileSync(path, content.padEnd(16 * 1024 + 1), { mode: 0o600 });
      expect(readApiTokenFromFile(path)).toBeNull();
    });

    it("returns valid token when file is regular mode 0600 with 32+ characters", () => {
      const path = join(tempDir, "token-ok");
      writeFileSync(path, `  ${ANOTHER_VALID_TOKEN}  \nsecond-line\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      expect(readApiTokenFromFile(path)).toBe(ANOTHER_VALID_TOKEN);
    });
  });

  describe("bootstrapFleetApiFromEnv", () => {
    it("leaves runtime unconfigured when FLEET_STATE_DIR is not set", () => {
      const result = bootstrapFleetApiFromEnv({});
      expect(result).toBe(false);
      expect(isFleetApiRuntimeConfigured()).toBe(false);
      expect(getActiveApiToken()).toBeNull();
    });

    it("leaves runtime unconfigured when FLEET_STATE_DIR is set but FLEET_API_TOKEN_FILE is missing", () => {
      const result = bootstrapFleetApiFromEnv({ FLEET_STATE_DIR: tempDir });
      expect(result).toBe(false);
      expect(isFleetApiRuntimeConfigured()).toBe(false);
      expect(getActiveApiToken()).toBeNull();
    });

    it("configures runtime and token when both are valid", () => {
      const tokenPath = join(tempDir, "token");
      writeFileSync(tokenPath, VALID_TOKEN + "\n", { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      const result = bootstrapFleetApiFromEnv({
        FLEET_STATE_DIR: tempDir,
        FLEET_API_TOKEN_FILE: tokenPath,
      });
      expect(result).toBe(true);
      expect(isFleetApiRuntimeConfigured()).toBe(true);
      expect(getActiveApiToken()).toBe(VALID_TOKEN);
    });
  });

  describe("Security Middleware", () => {
    it("allows allowlisted routes (/ and /health) without token", async () => {
      const res = await fetch(`${baseUrl}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "up" });

      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(await rootRes.json()).toEqual({ status: "ok", app: "api" });
    });

    it("allows allowlisted routes without token even when configured", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "up" });

      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(await rootRes.json()).toEqual({ status: "ok", app: "api" });
    });

    it("passes through /v1 routes when runtime is unconfigured", async () => {
      const res = await fetch(`${baseUrl}/v1/test`);
      expect(res.status).toBe(200);
    });

    it("refuses unauthenticated /v1 requests with 401 when configured", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test`);
      expect(res.status).toBe(401);
      const data = await res.json();
      expect(JSON.stringify(data)).not.toContain(VALID_TOKEN);
    });

    it("refuses invalid bearer token with 401", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test`, {
        headers: {
          authorization: "Bearer wrong-token-that-is-different-length",
        },
      });
      expect(res.status).toBe(401);
      const data = await res.json();
      expect(JSON.stringify(data)).not.toContain(VALID_TOKEN);
    });

    it("refuses wrong token of exact same length with 401", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test`, {
        headers: {
          authorization: `Bearer ${"c".repeat(VALID_TOKEN.length)}`,
        },
      });
      expect(res.status).toBe(401);
    });

    it("accepts valid bearer token with 200", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test`, {
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
        },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).ok).toBe(true);
    });

    it("a v1 answer carries the storage headers", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      const headers = { authorization: `Bearer ${VALID_TOKEN}` };

      for (const path of ["/v1/test", "/%761/test"]) {
        const res = await fetch(`${baseUrl}${path}`, { headers });
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }

      // A route that sets its own value keeps it.
      const own = await fetch(`${baseUrl}/v1/own`, { headers });
      expect(own.headers.get("cache-control")).toBe("private, max-age=5");

      const outside = await fetch(`${baseUrl}/health`);
      expect(outside.headers.get("cache-control")).toBeNull();
      expect(outside.headers.get("x-content-type-options")).toBeNull();
    });

    it("a refused v1 request carries the storage headers", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      for (const path of ["/v1/test", "/%761/test"]) {
        const res = await fetch(`${baseUrl}${path}`);
        expect(res.status).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
    });

    it("a v1 answer of an unconfigured runtime carries the storage headers", async () => {
      const res = await fetch(`${baseUrl}/v1/test`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("refuses non-whitelisted Origin with 403", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      process.env.FLEET_API_ALLOWED_ORIGINS = "http://localhost:3000,http://fleet-v2.lanehost.example";

      const res = await fetch(`${baseUrl}/v1/test`, {
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          origin: "http://evil.com",
        },
      });
      expect(res.status).toBe(403);
    });

    it("allows whitelisted Origin with 200", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      process.env.FLEET_API_ALLOWED_ORIGINS = "http://localhost:3000,http://fleet-v2.lanehost.example";

      const res = await fetch(`${baseUrl}/v1/test`, {
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          origin: "http://localhost:3000",
        },
      });
      expect(res.status).toBe(200);
    });

    it("requires Content-Type: application/json on non-GET requests", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const formRes = await fetch(`${baseUrl}/v1/test`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "foo=bar",
      });
      expect(formRes.status).toBe(415);

      const jsonRes = await fetch(`${baseUrl}/v1/test`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "hello" }),
      });
      expect(jsonRes.status).toBe(200);
    });

    it("refuses /v%31/attempts/a1/stop without a token with 401 and the handler never runs", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v%31/attempts/a1/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(401);
      expect(stopHandlerInvoked).toBe(false);
    });

    it("refuses /%76%31/... without a token with 401 and the handler never runs", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/%76%31/attempts/a1/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(401);
      expect(stopHandlerInvoked).toBe(false);
    });

    it("refuses //v1/... without a token with 401", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const resStop = await fetch(`${baseUrl}//v1/attempts/a1/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resStop.status).toBe(401);
      expect(stopHandlerInvoked).toBe(false);

      const resTest = await fetch(`${baseUrl}//v1/test`);
      expect(resTest.status).toBe(401);
    });

    it("allows a valid token with an encoded prefix to pass checks", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const resGet = await fetch(`${baseUrl}/v%31/test`, {
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
        },
      });
      expect(resGet.status).toBe(200);
      expect((await resGet.json()).ok).toBe(true);

      const resFullyEncoded = await fetch(`${baseUrl}/%76%31/test`, {
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
        },
      });
      expect(resFullyEncoded.status).toBe(200);
      expect((await resFullyEncoded.json()).ok).toBe(true);

      const resStop = await fetch(`${baseUrl}/v%31/attempts/a1/stop`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      // The handler runs and the absent attempt resolves to the stop route's
      // 404 NOT_FOUND; the middleware itself must not block the request.
      expect(resStop.status).toBe(404);
      expect(stopHandlerInvoked).toBe(true);
    });

    it("refuses unauthenticated form-encoded POST with 401 (not 415)", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "foo=bar",
      });
      expect(res.status).toBe(401);
    });
  });

  describe("scopes", () => {
    it("passes the shared bearer through GET and POST under /v1", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const getRes = await fetch(`${baseUrl}/v1/test`, {
        headers: { authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(getRes.status).toBe(200);

      const postRes = await fetch(`${baseUrl}/v1/test`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(postRes.status).toBe(200);
    });

    it("refuses an unmapped POST with 403 for a non-shared token", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));

      const res = await fetch(`${baseUrl}/v1/not-a-route`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Forbidden: unmapped route" });
    });

    it("refuses an unmapped GET with 403 for a non-shared read token", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));

      const res = await fetch(`${baseUrl}/v1/not-a-route`, {
        headers: { authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Forbidden: unmapped route" });
    });

    it("lets a read token through a mapped GET and blocks operate and orchestrate", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));

      const getRes = await fetch(`${baseUrl}/v1/attempts/att-missing`, {
        headers: { authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(getRes.status).toBe(200);

      const stopRes = await fetch(`${baseUrl}/v1/attempts/a1/stop`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(stopRes.status).toBe(403);
      expect(await stopRes.json()).toEqual({ error: "Forbidden: scope required" });
      expect(stopHandlerInvoked).toBe(false);

      const orchRes = await fetch(`${baseUrl}/v1/orchestrators`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(orchRes.status).toBe(403);
    });

    it("lets an operate token through the stop route", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["operate"] }));

      const res = await fetch(`${baseUrl}/v1/attempts/a1/stop`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).not.toBe(403);
      expect(stopHandlerInvoked).toBe(true);
    });

    it("blocks operate and orchestrate for a hook token", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["hook"] }));

      const stopRes = await fetch(`${baseUrl}/v1/attempts/a1/stop`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(stopRes.status).toBe(403);

      const orchRes = await fetch(`${baseUrl}/v1/orchestrators`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(orchRes.status).toBe(403);
    });

    it("does not let an encoded mutation path reach a route under a weaker scope", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });
      configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));

      const addr = server.address() as AddressInfo;
      const res = await new Promise<{ statusCode: number }>((resolve, reject) => {
        const socket = connect(addr.port, "127.0.0.1", () => {
          socket.write(
            `POST /%76%31/attempts/a1/stop HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${addr.port}\r\n` +
              `Authorization: Bearer ${VALID_TOKEN}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: 2\r\n` +
              `Connection: close\r\n\r\n{}`
          );
        });
        let data = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          data += chunk;
        });
        socket.on("end", () => {
          const match = /^HTTP\/1\.[01] (\d{3})/.exec(data);
          let statusCode = 0;
          if (match) {
            statusCode = parseInt(match[1], 10);
          }
          resolve({ statusCode });
        });
        socket.on("error", reject);
      });

      expect(res.statusCode).toBe(403);
      expect(stopHandlerInvoked).toBe(false);
    });

    describe("live scoped-only switch", () => {
      const livePaths = ["/v1/changes", "/v1/attempts/att-missing/tail"];
      const sharedHeaders = { authorization: `Bearer ${VALID_TOKEN}` };

      it("refuses the shared bearer on live routes when the switch is on", async () => {
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        for (const path of livePaths) {
          const res = await fetch(`${baseUrl}${path}`, { headers: sharedHeaders });
          expect(res.status).toBe(403);
          expect(await res.json()).toEqual({ error: "Forbidden: scope required" });
        }
        expect(changesGetHandlerInvoked).toBe(false);
        expect(tailGetHandlerInvoked).toBe(false);
      });

      it("refuses a token lacking the scope", async () => {
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));
        const tailRes = await fetch(`${baseUrl}/v1/attempts/att-missing/tail`, {
          headers: sharedHeaders,
        });
        expect(tailRes.status).toBe(403);
        expect(await tailRes.json()).toEqual({ error: "Forbidden: scope required" });

        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["orchestrate"] }));
        const changesRes = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
        expect(changesRes.status).toBe(403);
        expect(await changesRes.json()).toEqual({ error: "Forbidden: scope required" });
        expect(changesGetHandlerInvoked).toBe(false);
        expect(tailGetHandlerInvoked).toBe(false);

        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["tail"] }));
        const tailOk = await fetch(`${baseUrl}/v1/attempts/att-missing/tail`, {
          headers: sharedHeaders,
        });
        expect(tailOk.status).toBe(200);
        expect(tailGetHandlerInvoked).toBe(true);

        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));
        const changesOk = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
        expect(changesOk.status).toBe(200);
        expect(changesGetHandlerInvoked).toBe(true);
      });

      it("applies the rule to an encoded path and to HEAD", async () => {
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        for (const path of [
          "/%76%31/changes",
          "/v1/ch%61nges",
          "/v1/changes/",
          "/v1/attempts/att-missing/tail/",
          "/v1/attempts/__proto__/tail",
          "/v1/attempts/constructor/tail",
          "/v1/attempts/prototype/tail",
        ]) {
          const res = await fetch(`${baseUrl}${path}`, { headers: sharedHeaders });
          expect(res.status).toBe(403);
          expect(await res.json()).toEqual({ error: "Forbidden: scope required" });
        }
        for (const path of livePaths) {
          const headRes = await fetch(`${baseUrl}${path}`, {
            method: "HEAD",
            headers: sharedHeaders,
          });
          expect(headRes.status).toBe(403);
        }
        expect(changesGetHandlerInvoked).toBe(false);
        expect(tailGetHandlerInvoked).toBe(false);

        // A scoped token still reaches an encoded live path; HEAD stays unmapped for other tokens.
        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));
        const encodedOk = await fetch(`${baseUrl}/v1/ch%61nges`, { headers: sharedHeaders });
        expect(encodedOk.status).toBe(200);
        expect(changesGetHandlerInvoked).toBe(true);

        const headOther = await fetch(`${baseUrl}/v1/changes`, {
          method: "HEAD",
          headers: sharedHeaders,
        });
        expect(headOther.status).toBe(403);
        expect(headOther.headers.get("content-type")).toBe("application/json");
      });

      it("keeps the shared bearer on live routes when the switch is off", async () => {
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        for (const value of [undefined, "0", "true", "", " 1", "1 "]) {
          if (value === undefined) {
            delete process.env.FLEET_API_LIVE_SCOPED_ONLY;
          } else {
            process.env.FLEET_API_LIVE_SCOPED_ONLY = value;
          }
          changesGetHandlerInvoked = false;
          tailGetHandlerInvoked = false;
          for (const path of livePaths) {
            const res = await fetch(`${baseUrl}${path}`, { headers: sharedHeaders });
            expect(res.status).toBe(200);
          }
          expect(changesGetHandlerInvoked).toBe(true);
          expect(tailGetHandlerInvoked).toBe(true);
        }
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        const onRes = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
        expect(onRes.status).toBe(403);
      });

      it("keeps the shared bearer on other routes", async () => {
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        const getRes = await fetch(`${baseUrl}/v1/test`, { headers: sharedHeaders });
        expect(getRes.status).toBe(200);
        expect((await getRes.json()).ok).toBe(true);

        const postRes = await fetch(`${baseUrl}/v1/test`, {
          method: "POST",
          headers: { ...sharedHeaders, "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(postRes.status).toBe(200);

        const otherGet = await fetch(`${baseUrl}/v1/attempts/att-missing`, {
          headers: sharedHeaders,
        });
        expect(otherGet.status).toBe(200);
        expect(changesGetHandlerInvoked).toBe(false);
        expect(tailGetHandlerInvoked).toBe(false);

        const liveRes = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
        expect(liveRes.status).toBe(403);
      });

      it("keeps hostile input on the existing boundary decisions", async () => {
        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        setActiveApiToken(VALID_TOKEN);
        configureFleetApiRuntime({ stateDir: tempDir });

        // Overlong authorization text is refused by authentication before scope evaluation,
        // with the ordinary typed 401 result and no container parsing.
        const longHeader = await fetch(`${baseUrl}/v1/changes`, {
          headers: { authorization: `Bearer ${"x".repeat(8192)}` },
        });
        expect(longHeader.status).toBe(401);

        // A repeated authorization header is judged as today (a typed 401 refusal),
        // not as an array-like object; the handler never runs.
        const repeated = new Headers();
        repeated.append("authorization", `Bearer ${VALID_TOKEN}`);
        repeated.append("authorization", `Bearer ${VALID_TOKEN}`);
        const repeatedRes = await fetch(`${baseUrl}/v1/changes`, { headers: repeated });
        expect(repeatedRes.status).toBe(401);
        expect(changesGetHandlerInvoked).toBe(false);

        // The switch is not an object: environment entries are text, so no unknown key exists
        // and there is no unknown-key case to accept or refuse; reserved path segments take
        // the ordinary typed route decision.
        configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));
        const badEscape = await fetch(`${baseUrl}/v1/ch%ZZanges`, { headers: sharedHeaders });
        expect(badEscape.status).toBe(403);
        expect(await badEscape.json()).toEqual({ error: "Forbidden: unmapped route" });
        expect(changesGetHandlerInvoked).toBe(false);

        // A null or wrong-typed switch value is coerced to text that is not exactly "1",
        // so the switch is off and the shared bearer receives its ordinary typed 200 result.
        configurePresentedTokenResolver(null);
        for (const [raw, coerced] of [
          [null, "null"],
          [{ enabled: true }, "[object Object]"],
        ] as const) {
          process.env.FLEET_API_LIVE_SCOPED_ONLY = raw as unknown as string;
          expect(process.env.FLEET_API_LIVE_SCOPED_ONLY).toBe(coerced);
          changesGetHandlerInvoked = false;
          const offRes = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
          expect(offRes.status).toBe(200);
          expect(changesGetHandlerInvoked).toBe(true);
        }

        process.env.FLEET_API_LIVE_SCOPED_ONLY = "1";
        changesGetHandlerInvoked = false;
        const sharedLive = await fetch(`${baseUrl}/v1/changes`, { headers: sharedHeaders });
        expect(sharedLive.status).toBe(403);
        expect(changesGetHandlerInvoked).toBe(false);
      });
    });
  });

  describe("assessment request boundary", () => {
    it("refuses a body carrying ownerDecisionReferences with 400 and never assesses", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/heads/${"a".repeat(40)}/assessment`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          assessmentId: "assessment-1",
          policyRevision: "policy-1",
          ownerDecisionReferences: ["door-chosen-by-caller"],
        }),
      });

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(JSON.stringify(data)).toContain("ownerDecisionReferences");
    });

    it("routes a body without references to the assessment use case", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/heads/${"a".repeat(40)}/assessment`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          assessmentId: "assessment-1",
          policyRevision: "policy-1",
        }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.operationId).toBe("AssessHeadAcceptance");
      // An unknown assessment is rejected, never silently accepted.
      expect(data.result).toMatchObject({ outcome: "rejected", reason: "Assessment not found" });
    });
  });

  describe("nowIso stripping", () => {
    it("strips nowIso from parsed body and query in readObjectBody and readQueryRecord", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/test?nowIso=2026-01-01T00:00:00Z&tag=fleet`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ nowIso: "2026-01-01T00:00:00Z", key: "value" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.body).toEqual({ key: "value" });
      expect(data.query).toEqual({ tag: "fleet" });
      expect(data.body.nowIso).toBeUndefined();
      expect(data.query.nowIso).toBeUndefined();
    });
  });

  describe("M9 and M11 routes", () => {
    it("POST /v1/attempts is removed and returns 404 when unconfigured", async () => {
      const res = await fetch(`${baseUrl}/v1/attempts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
    });

    it("POST /v1/attempts is removed and returns 404 when configured", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/attempts`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
    });

    it("GET /v1/attempts/:id routes to inspectAttempt (safe, not-found without runner mutation)", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/attempts/att-missing`, {
        headers: { authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.result).toEqual({ outcome: "not-found", attemptId: "att-missing" });
    });

    it("POST /v1/attempts/:id/reconcile routes to reconcileAttempt", async () => {
      setActiveApiToken(VALID_TOKEN);
      configureFleetApiRuntime({ stateDir: tempDir });

      const res = await fetch(`${baseUrl}/v1/attempts/att-missing/reconcile`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${VALID_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.result).toEqual({ outcome: "not-found", attemptId: "att-missing" });
    });
  });
});

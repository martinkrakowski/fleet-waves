import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as h3 from "h3";
import { createApp, createRouter, eventHandler, toNodeListener } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import setupGuardMiddleware from "../server/middleware/00.setup-guard.js";
import securityMiddleware from "../server/middleware/security.js";
import draftHandler from "../server/routes/setup/draft.get.js";
import { routeParam } from "../server/wiring/http-input.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import {
  MAX_SETUP_BODY_BYTES,
  bootstrapSetupModeFromEnv,
  isSetupModeEnabled,
  setActiveSetupToken,
  setSetupModeEnabled,
  setupModeStartupRefusal,
  validateSetupPath,
  verifySetupBearerToken,
} from "../server/wiring/setup-mode.js";
import { setActiveApiToken } from "../server/wiring/token.js";

// Nitro auto-imports h3 utilities into the global scope at build time;
// vitest does not, so stub them globally before loading route modules.
for (const [key, value] of Object.entries(h3)) {
  if (typeof value === "function") {
    vi.stubGlobal(key, value);
  }
}
Object.assign(globalThis, {
  defineEventHandler: h3.defineEventHandler,
  setResponseStatus: h3.setResponseStatus,
  setResponseHeader: h3.setResponseHeader,
  readBody: h3.readBody,
  createError: h3.createError,
  readRawBody: h3.readRawBody,
  getRequestHeader: h3.getRequestHeader,
  getMethod: h3.getMethod,
});

const TOKEN = "s".repeat(64);

function writeTokenFile(dir: string, mode = 0o600): string {
  const file = join(dir, "setup-token");
  writeFileSync(file, `${TOKEN}\n`, { mode });
  return file;
}

function baseEnv(tokenFile: string): NodeJS.ProcessEnv {
  return {
    FLEET_SETUP_MODE: "1",
    NITRO_UNIX_SOCKET: join(tokenFile, "setup.sock"),
    FLEET_SETUP_TOKEN_FILE: tokenFile,
  };
}

interface RawResponse {
  status: number;
  body: Record<string, unknown>;
}

/** A raw request so `content-length` and chunked encodings can be forced. */
function rawRequest(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}${path}`);
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            body = {};
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("API setup guard", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(h3)) {
      if (typeof value === "function") {
        vi.stubGlobal(key, value);
      }
    }
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-setup-guard-"));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    setSetupModeEnabled(false);
    setActiveSetupToken(null);

    const app = createApp();
    app.use(setupGuardMiddleware);
    app.use(securityMiddleware);
    app.use(eventHandler(() => ({ ok: true })));

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    setSetupModeEnabled(false);
    setActiveSetupToken(null);
  });

  function request(
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<RawResponse> {
    return rawRequest(baseUrl, path, options);
  }

  describe("middleware filename order", () => {
    it("runs 00.setup-guard.ts before security.ts", () => {
      const middlewareDir = join(
        dirname(fileURLToPath(import.meta.url)),
        "../server/middleware",
      );
      const files = readdirSync(middlewareDir).sort();
      expect(files[0]).toBe("00.setup-guard.ts");
      expect(files.indexOf("00.setup-guard.ts")).toBeLessThan(files.indexOf("security.ts"));
    });
  });

  describe("validateSetupPath", () => {
    it("accepts /setup and /setup/* and strips query and trailing slash", () => {
      expect(validateSetupPath("/setup")).toEqual({ ok: true, path: "/setup" });
      expect(validateSetupPath("/setup/state")).toEqual({ ok: true, path: "/setup/state" });
      expect(validateSetupPath("/setup/state?x=1")).toEqual({ ok: true, path: "/setup/state" });
      expect(validateSetupPath("/setup/")).toEqual({ ok: true, path: "/setup" });
      expect(validateSetupPath("/")).toEqual({ ok: true, path: "/" });
    });

    it("refuses traversal, double slash, backslash, NUL and encoded slash", () => {
      expect(validateSetupPath("/setup/../v1/x").ok).toBe(false);
      expect(validateSetupPath("/%2e%2e/v1/x").ok).toBe(false);
      expect(validateSetupPath("/setup//x").ok).toBe(false);
      expect(validateSetupPath("/setup\\x").ok).toBe(false);
      expect(validateSetupPath("/setup\0").ok).toBe(false);
      expect(validateSetupPath("/setup%2fx").ok).toBe(false);
      expect(validateSetupPath("/setup%2Fstate").ok).toBe(false);
      expect(validateSetupPath("/setup/%2e%2e/v1").ok).toBe(false);
    });

    it("refuses a malformed percent-encoding", () => {
      const result = validateSetupPath("/setup/%ZZ");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("malformed path encoding");
      }
    });
  });

  describe("startup refusals", () => {
    it("is silent outside setup mode", () => {
      expect(setupModeStartupRefusal({})).toBeNull();
      expect(setupModeStartupRefusal({ FLEET_SETUP_MODE: "0" })).toBeNull();
    });

    it("refuses FLEET_DEPLOYMENT in setup mode", () => {
      const tokenFile = writeTokenFile(tempDir);
      const env = baseEnv(tokenFile);
      env.FLEET_DEPLOYMENT = "staging";
      const refusal = setupModeStartupRefusal(env);
      expect(refusal).toContain("FLEET_DEPLOYMENT");
    });

    it.each(["FLEET_API_TOKEN_FILE", "FLEET_API_SERVICE_TOKEN_FILE"])("refuses %s in setup mode", (name) => {
      const tokenFile = writeTokenFile(tempDir);
      const env = baseEnv(tokenFile);
      env[name] = join(tempDir, "api-token");
      expect(setupModeStartupRefusal(env)).toContain(name);
    });

    it("refuses a TCP listener and requires a Unix socket", () => {
      const tokenFile = writeTokenFile(tempDir);
      for (const key of ["NITRO_HOST", "HOST", "NITRO_PORT", "PORT"]) {
        const env = baseEnv(tokenFile);
        env[key] = "127.0.0.1";
        expect(setupModeStartupRefusal(env)).toContain("TCP");
      }
      const missingSocket = { FLEET_SETUP_MODE: "1", FLEET_SETUP_TOKEN_FILE: tokenFile };
      expect(setupModeStartupRefusal(missingSocket)).toContain("NITRO_UNIX_SOCKET");
    });

    it("refuses a missing or unreadable token file", () => {
      const env = baseEnv(join(tempDir, "missing-token"));
      expect(setupModeStartupRefusal(env)).toContain("token");
    });

    it("accepts a fully valid setup environment", () => {
      const tokenFile = writeTokenFile(tempDir);
      expect(setupModeStartupRefusal(baseEnv(tokenFile))).toBeNull();
    });
  });

  describe("bootstrapSetupModeFromEnv", () => {
    it("clears setup state outside setup mode", () => {
      setSetupModeEnabled(true);
      setActiveSetupToken(TOKEN);
      expect(bootstrapSetupModeFromEnv({})).toEqual({ ok: true });
      expect(isSetupModeEnabled()).toBe(false);
    });

    it("reads the token once, scrubs the environment and enables setup mode", () => {
      const tokenFile = writeTokenFile(tempDir);
      const env = baseEnv(tokenFile);
      expect(bootstrapSetupModeFromEnv(env)).toEqual({ ok: true });
      expect(isSetupModeEnabled()).toBe(true);
      expect(verifySetupBearerToken(`Bearer ${TOKEN}`)).toBe(true);
      expect(env.FLEET_SETUP_TOKEN_FILE).toBeUndefined();
    });

    it("refuses and never enables setup mode for a missing token file", () => {
      const env = baseEnv(join(tempDir, "absent-token"));
      const result = bootstrapSetupModeFromEnv(env);
      expect(result.ok).toBe(false);
      expect(isSetupModeEnabled()).toBe(false);
    });

    it("refuses a symlink token file", () => {
      const target = writeTokenFile(tempDir);
      const link = join(tempDir, "token-link");
      symlinkSync(target, link);
      const env = baseEnv(link);
      expect(bootstrapSetupModeFromEnv(env).ok).toBe(false);
      expect(isSetupModeEnabled()).toBe(false);
    });

    it("refuses a bad-mode token file", () => {
      const file = writeTokenFile(tempDir, 0o640);
      expect(bootstrapSetupModeFromEnv(baseEnv(file)).ok).toBe(false);
    });

    it("removes the token file variable from the environment on a refusal too", () => {
      const file = writeTokenFile(tempDir, 0o640);
      const env = baseEnv(file);
      expect(bootstrapSetupModeFromEnv(env).ok).toBe(false);
      expect(env.FLEET_SETUP_TOKEN_FILE).toBeUndefined();
      const refusedEarly: NodeJS.ProcessEnv = { ...baseEnv(file), FLEET_DEPLOYMENT: "x" };
      expect(bootstrapSetupModeFromEnv(refusedEarly).ok).toBe(false);
      expect(refusedEarly.FLEET_SETUP_TOKEN_FILE).toBeUndefined();
    });

    it("refuses a malformed token file and never echoes the value", () => {
      const file = join(tempDir, "short-token");
      writeFileSync(file, "too-short\n", { mode: 0o600 });
      const result = bootstrapSetupModeFromEnv(baseEnv(file));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain("too-short");
      }
    });

    it("still verifies the token after the file is gone (read once)", () => {
      const tokenFile = writeTokenFile(tempDir);
      const env = baseEnv(tokenFile);
      bootstrapSetupModeFromEnv(env);
      rmSync(tokenFile);
      expect(verifySetupBearerToken(`Bearer ${TOKEN}`)).toBe(true);
    });
  });

  describe("middleware behaviour", () => {
    it("404s /setup and /setup/* in normal mode", async () => {
      expect((await request("/setup")).status).toBe(404);
      expect((await request("/setup/state")).status).toBe(404);
      expect((await request("/setup")).body).toEqual({ error: "Not Found" });
    });

    it("lets normal traffic through in normal mode", async () => {
      expect((await request("/health")).status).toBe(200);
      expect((await request("/v1/runs")).status).toBe(200);
    });

    it("400s an invalid path on every request", async () => {
      // h3 normalises dot segments away before the middleware runs, so the
      // HTTP-observable refusal is the encoded slash; traversal refusals are
      // covered by the validateSetupPath unit tests above.
      const response = await request("/setup%2fstate");
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: "Bad Request: invalid path" });
    });

    it("lets an encoded-slash /v1 id reach the handler in normal mode while /setup%2f stays refused", async () => {
      const app = createApp();
      app.use(setupGuardMiddleware);
      const router = createRouter();
      router.post(
        "/v1/attempts/:id/stop",
        eventHandler((event) => ({ id: routeParam(event, "id") })),
      );
      app.use(router.handler);
      app.use(eventHandler(() => ({ ok: true })));
      const guarded = createServer(toNodeListener(app));
      await new Promise<void>((resolve) => guarded.listen(0, "127.0.0.1", () => resolve()));
      try {
        const port = (guarded.address() as { port: number }).port;
        const stop = await fetch(`http://127.0.0.1:${port}/v1/attempts/team%2Falpha/stop`, { method: "POST" });
        expect(stop.status).toBe(200);
        expect(await stop.json()).toEqual({ id: "team/alpha" });
        const refused = await fetch(`http://127.0.0.1:${port}/setup%2fstate`);
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({ error: "Bad Request: invalid path" });
        const upper = await fetch(`http://127.0.0.1:${port}/SETUP%2Fstate`);
        expect(upper.status).toBe(400);
      } finally {
        await new Promise<void>((resolve) => guarded.close(() => resolve()));
      }
    });

    it("404s every non-/setup path in setup mode, even when unconfigured", async () => {
      const tokenFile = writeTokenFile(tempDir);
      expect(bootstrapSetupModeFromEnv(baseEnv(tokenFile))).toEqual({ ok: true });
      for (const path of ["/", "/health", "/v1/runs"]) {
        expect((await request(path)).status).toBe(404);
      }
    });

    it("401s a missing, malformed or wrong setup bearer token", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      expect((await request("/setup/state")).status).toBe(401);
      expect(
        (await request("/setup/state", { headers: { authorization: "Basic x" } })).status,
      ).toBe(401);
      expect(
        (
          await request("/setup/state", {
            headers: { authorization: `Bearer ${"w".repeat(64)}` },
          })
        ).status,
      ).toBe(401);
    });

    it("passes an authenticated setup request through to the route", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const ok = await request("/setup/state", {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true });
    });

    it("415s a non-JSON content type on POST", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const response = await request("/setup/detect", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
        body: "{}",
      });
      expect(response.status).toBe(415);
    });

    it("413s a declared body over 256 KiB", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const response = await request("/setup/detect", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "content-length": String(MAX_SETUP_BODY_BYTES + 1),
        },
        body: "{}",
      });
      expect(response.status).toBe(413);
      expect(response.body).toEqual({ error: "Payload Too Large" });
    });

    it("413s a declared body over 256 KiB on a non-payload method", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      // An OPTIONS request with a body must not bypass the 256 KiB limit.
      const response = await request("/setup/state", {
        method: "OPTIONS",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "content-length": String(MAX_SETUP_BODY_BYTES + 1),
        },
        body: "{}",
      });
      expect(response.status).toBe(413);
      expect(response.body).toEqual({ error: "Payload Too Large" });
    });

    it("413s a declared body over 256 KiB on an authenticated GET", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const response = await request("/setup/state", {
        method: "GET",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-length": String(MAX_SETUP_BODY_BYTES + 1),
        },
        body: "{}",
      });
      expect(response.status).toBe(413);
      expect(response.body).toEqual({ error: "Payload Too Large" });
    });

    it("413s a chunked body streamed past 256 KiB on a non-payload method", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const chunk = JSON.stringify({ padding: "x".repeat(2048) }).slice(0, -1);
      const response = await request("/setup/state", {
        method: "OPTIONS",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          // Force chunked framing: Node's client only chunks when told to.
          "transfer-encoding": "chunked",
        },
        body: `${chunk},${chunk}`.repeat(64),
      });
      expect(response.status).toBe(413);
    });

    it("413s a chunked body streamed past 256 KiB", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const chunk = JSON.stringify({ padding: "x".repeat(2048) }).slice(0, -1);
      const response = await request("/setup/detect", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        // Chunked: no content-length header, more bytes than the limit.
        body: `${chunk},${chunk}`.repeat(64),
      });
      expect(response.status).toBe(413);
    });

    it("passes a small JSON POST through", async () => {
      const tokenFile = writeTokenFile(tempDir);
      bootstrapSetupModeFromEnv(baseEnv(tokenFile));
      const response = await request("/setup/detect", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
    });
  });

  describe("GET /setup/draft behind the guard", () => {
    const API_TOKEN = "a".repeat(64);
    let reached: Mock<() => void>;
    let draftServer: Server;
    let draftUrl: string;

    beforeEach(async () => {
      const installationFile = join(tempDir, "fleet.json");
      writeFileSync(
        installationFile,
        readFileSync(
          join(dirname(fileURLToPath(import.meta.url)), "../../../installation.example/single-machine/fleet.json"),
        ),
        { mode: 0o600 },
      );
      process.env.FLEET_INSTALLATION_FILE = installationFile;
      reached = vi.fn<() => void>();
      const app = createApp();
      app.use(setupGuardMiddleware);
      app.use(securityMiddleware);
      const router = createRouter();
      router.get(
        "/setup/draft",
        eventHandler((event) => {
          reached();
          return draftHandler(event);
        }),
      );
      app.use(router.handler);
      draftServer = createServer(toNodeListener(app));
      await new Promise<void>((resolve) => draftServer.listen(0, "127.0.0.1", () => resolve()));
      draftUrl = `http://127.0.0.1:${(draftServer.address() as { port: number }).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => draftServer.close(() => resolve()));
      delete process.env.FLEET_INSTALLATION_FILE;
    });

    it("refuses the draft without the setup credential", async () => {
      bootstrapSetupModeFromEnv(baseEnv(writeTokenFile(tempDir)));
      setActiveApiToken(API_TOKEN);
      const refused: Record<string, string>[] = [{}, { authorization: `Bearer ${API_TOKEN}` }];
      for (const headers of refused) {
        const response = await rawRequest(draftUrl, "/setup/draft", { headers });
        expect(response.status).toBe(401);
        expect(response.body).toEqual({ error: "Unauthorized" });
      }
      expect(reached).not.toHaveBeenCalled();
      const allowed = await rawRequest(draftUrl, "/setup/draft", {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(allowed.status).toBe(200);
      expect(reached).toHaveBeenCalledTimes(1);
    });

    it("does not serve the draft outside setup mode", async () => {
      async function expectNotFound(): Promise<void> {
        for (const token of [TOKEN, API_TOKEN]) {
          const response = await rawRequest(draftUrl, "/setup/draft", {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(response.status).toBe(404);
          expect(response.body).toEqual({ error: "Not Found" });
        }
      }
      // Unconfigured first, where the setup guard alone answers; then configured.
      await expectNotFound();
      configureFleetApiRuntime({ stateDir: tempDir });
      setActiveApiToken(API_TOKEN);
      await expectNotFound();
      expect(reached).not.toHaveBeenCalled();
    });
  });

  describe("security.ts second line", () => {
    it("404s /setup when the runtime is configured", async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      configureFleetApiRuntime({ stateDir: tempDir });
      setActiveApiToken(TOKEN);
      const app = createApp();
      app.use(securityMiddleware);
      app.use(eventHandler(() => ({ ok: true })));
      server = createServer(toNodeListener(app));
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      const response = await request("/setup");
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
    });
  });

  describe("encoded setup paths in normal mode", () => {
    let reached: Mock<() => void>;

    beforeEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      reached = vi.fn<() => void>();
      const app = createApp();
      app.use(setupGuardMiddleware);
      app.use(securityMiddleware);
      app.use(
        eventHandler(() => {
          reached();
          return { ok: true };
        }),
      );
      server = createServer(toNodeListener(app));
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    it("404s encoded setup paths in normal mode for both unconfigured and configured runtimes", async () => {
      const cases = [
        { method: "GET", path: "/%73etup/state" },
        { method: "POST", path: "/s%65tup/write" },
        { method: "POST", path: "/%73etup/detect" },
      ];
      const expectNotFound = async (): Promise<void> => {
        for (const { method, path } of cases) {
          const response = await request(path, { method });
          expect(response.status, `${method} ${path}`).toBe(404);
          expect(response.body, `${method} ${path}`).toEqual({ error: "Not Found" });
        }
        expect(reached).not.toHaveBeenCalled();
      };
      // Unconfigured first, where the setup guard alone answers; then configured.
      await expectNotFound();
      configureFleetApiRuntime({ stateDir: tempDir });
      setActiveApiToken(TOKEN);
      await expectNotFound();
    });
  });
});

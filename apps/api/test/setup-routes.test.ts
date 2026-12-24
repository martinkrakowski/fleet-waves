import { mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as h3 from "h3";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { bootstrapSetupModeFromEnv } from "../server/wiring/setup-mode.js";
import setupGuardMiddleware from "../server/middleware/00.setup-guard.js";
import stateHandler from "../server/routes/setup/state.get.js";
import detectHandler from "../server/routes/setup/detect.post.js";
import recommendHandler from "../server/routes/setup/recommend.post.js";
import validateHandler from "../server/routes/setup/validate.post.js";
import writeHandler from "../server/routes/setup/write.post.js";
import doctorHandler from "../server/routes/setup/doctor.post.js";

// Set by a test to replace the doctor's line source; unset, the real one runs.
const doctorLines = vi.hoisted(() => ({
  source: undefined as (() => AsyncGenerator<Record<string, unknown>>) | undefined,
}));
vi.mock("@fleet/onboarding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/onboarding")>();
  return {
    ...actual,
    runDoctor: (...args: Parameters<typeof actual.runDoctor>) =>
      doctorLines.source?.() ?? actual.runDoctor(...args),
  };
});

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
  getQuery: h3.getQuery,
});

const TOKEN = "s".repeat(64);
const VALID_INSTALLATION = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../../installation.example/single-machine/fleet.json"),
  "utf8",
);

describe("API /setup routes", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let installationFile: string;

  function setInstallationFileEnv(): void {
    process.env.FLEET_INSTALLATION_FILE = installationFile;
  }

  beforeAll(async () => {
    for (const [key, value] of Object.entries(h3)) {
      if (typeof value === "function") {
        vi.stubGlobal(key, value);
      }
    }
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-setup-routes-"));
    installationFile = join(tempDir, "installation", "fleet.json");
    mkdirSync(join(tempDir, "installation"), { recursive: true });
    setInstallationFileEnv();

    const app = createApp();
    app.use(setupGuardMiddleware);
    const router = createRouter();
    router.get("/setup/state", stateHandler);
    router.post("/setup/detect", detectHandler);
    router.post("/setup/recommend", recommendHandler);
    router.post("/setup/validate", validateHandler);
    router.post("/setup/write", writeHandler);
    router.post("/setup/doctor", doctorHandler);
    app.use(router.handler);
    app.use(() => ({ error: "No route" }));

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Enable setup mode with the known token.
    const tokenFile = join(tempDir, "setup-token");
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    bootstrapSetupModeFromEnv({
      FLEET_SETUP_MODE: "1",
      NITRO_UNIX_SOCKET: join(tempDir, "setup.sock"),
      FLEET_SETUP_TOKEN_FILE: tokenFile,
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.FLEET_INSTALLATION_FILE;
  });

  function post(
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> | unknown }> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }).then(async (response) => ({
      status: response.status,
      body: await response.json().catch(() => ({})),
    }));
  }

  function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
    return fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }).then(async (response) => ({
      status: response.status,
      body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    }));
  }

  describe("GET /setup/state", () => {
    it("reports an absent installation file", async () => {
      const result = await get("/setup/state");
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        exists: false,
        schemaVersion: null,
        hash: "absent",
        profile: null,
        valid: false,
      });
    });

    it("reports a valid v2 file with its hash and profile", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      const result = await get("/setup/state");
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        exists: true,
        schemaVersion: 2,
        profile: "single",
        valid: true,
      });
      expect(typeof result.body.hash).toBe("string");
      expect(result.body.hash).not.toBe("absent");
    });

    it("500s and reports unreadable rather than absent", async () => {
      rmSync(installationFile, { force: true });
      mkdirSync(installationFile); // reading a directory fails with EISDIR
      const result = await get("/setup/state");
      expect(result.status).toBe(500);
      expect(result.body).toMatchObject({ exists: true, readable: false, valid: false });
      expect(Array.isArray(result.body.errors)).toBe(true);
    });

    it("reports an invalid file with the loader's errors", async () => {
      writeFileSync(installationFile, JSON.stringify({ schemaVersion: 2, hosts: {} }), {
        mode: 0o600,
      });
      const result = await get("/setup/state");
      expect(result.body).toMatchObject({ exists: true, valid: false, schemaVersion: null });
      expect(Array.isArray(result.body.errors)).toBe(true);
    });
  });

  describe("POST /setup/detect", () => {
    it("refuses a non-array or non-string enabledTools", async () => {
      expect((await post("/setup/detect", { enabledTools: "opencode" })).status).toBe(400);
      expect((await post("/setup/detect", { enabledTools: [1] })).status).toBe(400);
    });

    it("detects the platform and platform tools with an empty list", async () => {
      const result = (await post("/setup/detect", { enabledTools: [] })) as unknown as {
        status: number;
        body: { platform: string; cwd: string; platformTools: unknown[] };
      };
      expect(result.status).toBe(200);
      expect(typeof result.body.platform).toBe("string");
      expect(typeof result.body.cwd).toBe("string");
      expect(result.body.platformTools).toHaveLength(8);
    });
  });

  describe("POST /setup/recommend", () => {
    it("refuses wrong field types", async () => {
      expect((await post("/setup/recommend", { tools: "x" })).status).toBe(400);
      expect((await post("/setup/recommend", { tools: [], models: [] })).status).toBe(400);
      expect((await post("/setup/recommend", { tools: [], models: {}, policy: [] })).status).toBe(
        400,
      );
      expect(
        (await post("/setup/recommend", { tools: [], models: {}, allowedRoutes: "x" })).status,
      ).toBe(400);
      expect(
        (await post("/setup/recommend", { tools: [], models: {}, agyMode: "everything" }))
          .status,
      ).toBe(400);
    });

    it("returns the recommender's no-valid-catalogue outcome for an empty pool", async () => {
      const result = await post("/setup/recommend", {
        tools: [],
        models: {},
        policy: {},
      });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ outcome: "no-valid-catalogue" });
    });
  });

  describe("POST /setup/validate", () => {
    it("refuses a non-object candidate", async () => {
      const result = await post("/setup/validate", { candidate: "x" });
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: "candidate must be a JSON object" });
    });

    it("500s on an unreadable installation file", async () => {
      rmSync(installationFile, { force: true });
      mkdirSync(installationFile);
      const result = await post("/setup/validate", { candidate: {} });
      expect(result.status).toBe(500);
      expect(result.body).toMatchObject({ ok: false, currentHash: "unknown" });
    });

    it("diffs an invalid candidate against an absent file", async () => {
      const result = await post("/setup/validate", {
        candidate: { schemaVersion: 2, hosts: {} },
      });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: false, currentHash: "absent" });
      expect(Array.isArray((result.body as { errors: unknown }).errors)).toBe(true);
      expect((result.body as { diff: { added: unknown[] } }).diff.added.length).toBeGreaterThan(0);
    });
  });

  describe("POST /setup/validate answers for a write", () => {
    const BASE = JSON.parse(VALID_INSTALLATION) as Record<string, unknown>;
    const SALT = "0123456789abcdef".repeat(4);
    const NEW_SALT = "fedcba9876543210".repeat(4);
    const MASKED = '"salt": "[salt not shown]"';

    function withSalt(salt: string | undefined): Record<string, unknown> {
      if (salt === undefined) return BASE;
      return { ...BASE, policy: { telemetry: { enabled: true, salt } } };
    }

    async function validate(candidate: unknown) {
      const result = (await post("/setup/validate", { candidate })) as {
        status: number;
        body: {
          ok: boolean;
          errors: string[];
          currentHash: string;
          diff: { removed: string[]; added: string[] };
        };
      };
      expect(result.status).toBe(200);
      return result.body;
    }

    it.each([
      ["added", undefined, SALT, 0, 1],
      ["removed", SALT, undefined, 1, 0],
      ["changed", SALT, NEW_SALT, 1, 1],
      ["unchanged", SALT, SALT, 0, 0],
    ])("shows no salt value when the salt is %s", async (_label, from, to, removed, added) => {
      writeFileSync(installationFile, `${JSON.stringify(withSalt(from), null, 2)}\n`);
      const body = await validate(withSalt(to));
      const masked = (lines: string[]) => lines.filter((line) => line.includes(MASKED)).length;
      expect(masked(body.diff.removed)).toBe(removed);
      expect(masked(body.diff.added)).toBe(added);
      const text = JSON.stringify(body);
      expect(text).not.toContain(SALT);
      expect(text).not.toContain(NEW_SALT);
    });

    it.each([
      [
        "a policy violation",
        {
          ...BASE,
          seats: [
            {
              id: "free-impl",
              tool: "opencode",
              model: "provider-b/free-model",
              roles: ["implementer"],
              costClass: "free",
            },
          ],
          chains: { implementer: [{ seatId: "free-impl" }] },
        },
      ],
      ["a schema version 1 candidate", { schemaVersion: 1 }],
    ])("gives the errors of the write for %s", async (_label, candidate) => {
      const checked = await validate(candidate);
      const written = await post("/setup/write", { candidate, expectedHash: "absent" });
      expect(written.status).toBe(422);
      expect(checked.ok).toBe(false);
      expect(checked.errors.length).toBeGreaterThan(0);
      expect(checked.errors).toEqual((written.body as { errors: string[] }).errors);
    });

    it("shows no line of a current file that is not JSON, and a write replaces it", async () => {
      writeFileSync(installationFile, `{\n  "salt": "${SALT}",\n  not-json-here\n`);
      const body = await validate(BASE);
      expect(body.ok).toBe(true);
      expect(body.diff.removed).toEqual([
        "(the current file is not readable JSON: 3 line(s) not shown; a write replaces them)",
      ]);
      expect(body.diff.added.length).toBeGreaterThan(0);
      const text = JSON.stringify(body);
      expect(text).not.toContain(SALT);
      expect(text).not.toContain("not-json-here");
      const written = await post("/setup/write", {
        candidate: BASE,
        expectedHash: body.currentHash,
      });
      expect(written.body).toMatchObject({ status: "written" });
      expect(readFileSync(installationFile, "utf8")).not.toContain("not-json-here");
    });
  });

  describe("POST /setup/write", () => {
    const CANDIDATE = JSON.parse(VALID_INSTALLATION);

    it("refuses a non-object candidate or a missing expectedHash", async () => {
      expect((await post("/setup/write", { candidate: "x", expectedHash: "absent" })).status).toBe(
        400,
      );
      expect((await post("/setup/write", { candidate: CANDIDATE })).status).toBe(400);
    });

    it("writes a valid candidate over an absent file", async () => {
      const result = await post("/setup/write", { candidate: CANDIDATE, expectedHash: "absent" });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ status: "written" });
      expect(readFileSync(installationFile, "utf8")).toContain("schemaVersion");
    });

    it("409s on a changed file", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      const result = await post("/setup/write", { candidate: CANDIDATE, expectedHash: "absent" });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ status: "refused", reason: "changed" });
    });

    it("409s on a held lock", async () => {
      writeFileSync(`${installationFile}.lock`, "held\n", { mode: 0o600 });
      const result = await post("/setup/write", { candidate: CANDIDATE, expectedHash: "absent" });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ status: "refused", reason: "locked" });
    });

    it("422s an invalid candidate", async () => {
      const result = await post("/setup/write", {
        candidate: { schemaVersion: 2, hosts: {} },
        expectedHash: "absent",
      });
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ status: "refused", reason: "invalid" });
      expect(Array.isArray((result.body as { errors: unknown }).errors)).toBe(true);
    });
  });

  describe("POST /setup/doctor", () => {
    it("refuses non-boolean flags", async () => {
      expect((await post("/setup/doctor", { probeSeats: "yes" })).status).toBe(400);
    });

    it("422s an invalid installation without streaming", async () => {
      writeFileSync(installationFile, JSON.stringify({ schemaVersion: 2, hosts: {} }), {
        mode: 0o600,
      });
      const result = await post("/setup/doctor", { probeSeats: false, probeServers: false });
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ ok: false });
      expect(Array.isArray((result.body as { errors: unknown }).errors)).toBe(true);
    });

    it("streams NDJSON doctor lines for a valid installation", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      const response = await fetch(`${baseUrl}/setup/doctor`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ probeSeats: false, probeServers: false }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      const text = await response.text();
      const lines = text.split("\n").filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const parsed = JSON.parse(line) as { check?: string; status?: string };
        expect(parsed.check).toBeDefined();
        expect(["PASS", "FAIL", "UNKNOWN"]).toContain(parsed.status);
      }
    });

    const LINE = { check: "one", status: "PASS" };
    const TWO_LINES = `${JSON.stringify(LINE)}\n${JSON.stringify(LINE)}\n`;

    /** Read the report over a real socket: the text received and whether the response ended whole. */
    function readReport(): Promise<{ text: string; complete: boolean }> {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      return new Promise((resolve, reject) => {
        const req = httpRequest(
          `${baseUrl}/setup/doctor`,
          {
            method: "POST",
            agent: false,
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          },
          (res) => {
            let text = "";
            res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
            res.on("error", () => undefined);
            res.on("close", () => resolve({ text, complete: res.complete }));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
    }

    afterEach(() => {
      doctorLines.source = undefined;
    });

    it("ends a finished report whole", async () => {
      doctorLines.source = async function* () {
        yield LINE;
        yield LINE;
      };
      expect(await readReport()).toEqual({ text: TWO_LINES, complete: true });
    });

    it("cuts the response when the report throws before the first line", async () => {
      doctorLines.source = async function* () {
        throw new Error("interrupted");
      };
      expect(await readReport()).toEqual({ text: "", complete: false });
    });

    it("delivers the written lines and then cuts the response when the report throws", async () => {
      doctorLines.source = async function* () {
        yield LINE;
        yield LINE;
        throw new Error("interrupted");
      };
      expect(await readReport()).toEqual({ text: TWO_LINES, complete: false });
    });

    it("stops the report when the reader goes away", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let pulledPastTheReader = false;
      let closed = (): void => undefined;
      const sourceClosed = new Promise<void>((resolve) => (closed = resolve));
      doctorLines.source = async function* () {
        try {
          yield LINE;
          await gate;
          yield LINE;
          pulledPastTheReader = true;
        } finally {
          closed();
        }
      };
      let connectionGone: Promise<unknown> = Promise.resolve();
      server.once("connection", (socket) => (connectionGone = once(socket, "close")));
      const req = httpRequest(`${baseUrl}/setup/doctor`, {
        method: "POST",
        agent: false,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      });
      req.on("error", () => undefined);
      req.on("response", (res) => res.once("data", () => req.destroy()));
      req.end("{}");
      await once(req, "close");
      await connectionGone;
      release();
      await sourceClosed;
      expect(pulledPastTheReader).toBe(false);
    });
  });

  describe("setup request body limit", () => {
    const pad = (bytes: number): string => "x".repeat(bytes);
    const routes = ["detect", "recommend", "validate", "write", "doctor"];

    it.each(routes)("reads a %s body between 64 and 256 KiB", async (route) => {
      // Each body is refused on its fields, which only a route that has read it can do.
      const result = await post(`/setup/${route}`, {
        enabledTools: 1,
        probeSeats: 1,
        pad: pad(200 * 1024),
      });
      expect(result.status).toBe(400);
    });

    it("refuses a body one byte over 256 KiB with 413", async () => {
      const body = { pad: pad(256 * 1024 + 1 - JSON.stringify({ pad: "" }).length) };
      expect((await post("/setup/validate", body)).status).toBe(413);
    });
  });
});

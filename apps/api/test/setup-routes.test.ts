import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as h3 from "h3";
import { createApp, createRouter, toNodeListener } from "h3";
import { positionedErrors } from "@fleet/installation";
import {
  detectInitEnvironment,
  diffInstallationText,
  draftFromCurrent,
  readInstallationFile,
  serialiseInstallationCandidate,
  writeInstallation as engineWrite,
} from "@fleet/onboarding";
import { recommendSeats } from "@fleet/tooling";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { bootstrapSetupModeFromEnv } from "../server/wiring/setup-mode.js";
import setupGuardMiddleware from "../server/middleware/00.setup-guard.js";
import stateHandler from "../server/routes/setup/state.get.js";
import draftHandler from "../server/routes/setup/draft.get.js";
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
    // The real read, wrapped so one test can change the file right after it.
    readInstallationFile: vi.fn(actual.readInstallationFile),
    writeInstallation: vi.fn(actual.writeInstallation),
    detectInitEnvironment: vi.fn(actual.detectInitEnvironment),
    runDoctor: (...args: Parameters<typeof actual.runDoctor>) =>
      doctorLines.source?.() ?? actual.runDoctor(...args),
  };
});

vi.mock("@fleet/installation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/installation")>();
  return { ...actual, positionedErrors: vi.fn(actual.positionedErrors) };
});
vi.mock("@fleet/tooling", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/tooling")>();
  return { ...actual, recommendSeats: vi.fn(actual.recommendSeats) };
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
    router.get("/setup/draft", draftHandler);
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
    vi.unstubAllEnvs();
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

  describe("GET /setup/draft", () => {
    const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
    const VERSION_1 = JSON.stringify({
      schemaVersion: 1,
      runner: { agent: "build", model: "example/model-one" },
      shelf: { baseUrl: "https://shelf.example.test", keyFile: "/example/shelf-key" },
    });

    function refusal(text: string): Record<string, unknown> {
      return {
        hash: sha256(text),
        kind: "refused",
        errors: expect.arrayContaining([expect.any(String)]),
      };
    }

    function writeInstallation(text: string): void {
      writeFileSync(installationFile, text, { mode: 0o600 });
    }

    it("answers the hash and the draft of a version 2 file", async () => {
      writeInstallation(VALID_INSTALLATION);
      const result = await get("/setup/draft");
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        hash: sha256(VALID_INSTALLATION),
        kind: "current",
        candidate: JSON.parse(VALID_INSTALLATION),
        withheld: [],
      });
    });

    it("answers a converted draft for a version 1 file and names what it does not hold", async () => {
      writeInstallation(VERSION_1);
      const result = await get("/setup/draft");
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        hash: sha256(VERSION_1),
        kind: "converted",
        candidate: { schemaVersion: 2 },
        isolationRequired: true,
        notCarried: ["shelf"],
        withheld: [],
      });
    });

    const SALT = "0123456789abcdef".repeat(4);

    async function getText(): Promise<{ status: number; text: string }> {
      const response = await fetch(`${baseUrl}/setup/draft`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      return { status: response.status, text: await response.text() };
    }

    function withPolicy(telemetry: unknown): string {
      const file = JSON.parse(VALID_INSTALLATION) as { policy: object };
      return JSON.stringify({ ...file, policy: { ...file.policy, telemetry } });
    }

    it.each([true, false])(
      "withholds the telemetry salt and keeps the rest when telemetry enabled is %s",
      async (enabled) => {
        const text = withPolicy({ enabled, projectName: "example", salt: SALT });
        writeInstallation(text);
        const result = await getText();
        expect(result.status).toBe(200);
        expect(result.text).not.toContain(SALT);
        expect(JSON.parse(result.text)).toEqual({
          hash: sha256(text),
          kind: "current",
          candidate: JSON.parse(withPolicy({ enabled, projectName: "example" })),
          withheld: ["policy.telemetry.salt"],
        });
      },
    );

    it("names nothing as withheld when the telemetry policy holds no salt", async () => {
      writeInstallation(withPolicy({ enabled: false }));
      const result = await get("/setup/draft");
      expect(result.body).toMatchObject({
        candidate: { policy: { telemetry: { enabled: false } } },
        withheld: [],
      });
    });

    const upperSalt = SALT.toUpperCase();
    it.each([
      ["in upper case", withPolicy({ enabled: true, salt: upperSalt })],
      ["in an array", withPolicy({ enabled: true, salt: [SALT] })],
      ["of an odd length", withPolicy({ enabled: true, salt: `${SALT}a` })],
      ["beside a wrong flag", withPolicy({ enabled: "yes", salt: SALT })],
      ["used as a telemetry key", withPolicy({ enabled: true, salt: SALT, [SALT]: 1 })],
      ["as the whole telemetry block", withPolicy([SALT])],
      ["in a file that is cut off", withPolicy({ enabled: true, salt: SALT }).slice(0, -1)],
      [
        "in a version 1 file",
        JSON.stringify({ ...JSON.parse(VERSION_1), policy: { telemetry: { enabled: true, salt: SALT } } }),
      ],
      [
        "in a version 1 file with telemetry off",
        JSON.stringify({ ...JSON.parse(VERSION_1), policy: { telemetry: { enabled: false, salt: SALT } } }),
      ],
    ])("keeps the salt out of a refusal when it is %s", async (_name, text) => {
      writeInstallation(text);
      const result = await getText();
      expect(result.status).toBe(422);
      expect(result.text.toLowerCase()).not.toContain(SALT);
      expect(JSON.parse(result.text)).toEqual(refusal(text));
    });

    it("answers 404 when there is no installation file", async () => {
      const result = await get("/setup/draft");
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ error: "no installation file" });
    });

    it("answers 500 in the shape of the state route for an unreadable file", async () => {
      mkdirSync(installationFile); // reading a directory fails with EISDIR
      const state = await get("/setup/state");
      const result = await get("/setup/draft");
      expect(result.status).toBe(500);
      expect(result.body).toEqual(state.body);
      expect(result.body).toMatchObject({
        readable: false,
        errors: ["installation file unreadable: EISDIR"],
      });
    });

    const marker = "marker-4417";
    it.each([
      ["text that is not JSON", `{ "${marker}": `],
      ["a null value", "null"],
      ["an array", `["${marker}"]`],
      ["an unknown key", JSON.stringify({ ...JSON.parse(VALID_INSTALLATION), extra: marker })],
      ["a reserved key", `{"schemaVersion":2,"__proto__":"${marker}"}`],
      ["a missing field", JSON.stringify({ schemaVersion: 2, tools: [marker] })],
      ["a wrong type", JSON.stringify({ schemaVersion: 2, hosts: marker })],
    ])("returns no contents for a refused file: %s", async (_name, text) => {
      writeInstallation(text);
      const result = await get("/setup/draft");
      expect(result.status).toBe(422);
      expect(result.body).toEqual(refusal(text));
    });

    type FileParts = { hosts: object; verification: { procedures: object }; policy: object };

    /** The example file with one wrong entry under `name`, in each place a file chooses a name. */
    const namedEntry: Record<string, (file: FileParts, name: string) => object> = {
      "a verification procedure": (file, name) => ({
        ...file,
        verification: { procedures: { ...file.verification.procedures, [name]: {} } },
      }),
      "a host": (file, name) => ({
        ...file,
        hosts: { ...file.hosts, [name]: null },
      }),
      "a repository in the merge policy": (file, name) => ({
        ...file,
        policy: { ...file.policy, merge: { repos: { [`example/${name}`]: null } } },
      }),
    };

    it.each(
      Object.keys(namedEntry).flatMap((place): [string, string, string][] => [
        [place, "a marker", marker],
        // The parser itself withholds a long unbroken run in a host name.
        ...(place === "a host" ? [] : [[place, "the salt", SALT] as [string, string, string]]),
      ]),
    )("keeps the name out of the errors when %s is named by %s", async (place, _what, name) => {
      const parts = JSON.parse(VALID_INSTALLATION) as FileParts;
      const text = JSON.stringify(namedEntry[place]!(parts, name));
      const loaded = draftFromCurrent(JSON.parse(text));
      expect(loaded.kind === "refused" ? loaded.errors.join("\n") : "").toContain(name);
      writeInstallation(text);
      const result = await get("/setup/draft");
      expect(result.status).toBe(422);
      expect(result.body).toEqual(refusal(text));
      expect(JSON.stringify(result.body)).not.toContain(name);
    });

    it("answers the same hash as the state route", async () => {
      writeInstallation(VALID_INSTALLATION);
      const state = await get("/setup/state");
      const result = await get("/setup/draft");
      expect(result.body.hash).toBe(state.body.hash);
      expect(result.body.hash).toBe(sha256(VALID_INSTALLATION));
    });

    it("takes the hash and the draft from one read when the file changes after it", async () => {
      writeInstallation(VALID_INSTALLATION);
      const actual = await vi.importActual<typeof import("@fleet/onboarding")>("@fleet/onboarding");
      vi.mocked(readInstallationFile).mockImplementationOnce(async (file) => {
        const read = await actual.readInstallationFile(file);
        writeInstallation(VERSION_1);
        return read;
      });
      const result = await get("/setup/draft");
      expect(readFileSync(installationFile, "utf8")).toBe(VERSION_1);
      expect(result.body).toMatchObject({ hash: sha256(VALID_INSTALLATION), kind: "current" });
    });

    it.each([
      ["a draft", VALID_INSTALLATION],
      ["a refusal", "null"],
    ])("forbids caching of %s", async (_name, text) => {
      writeInstallation(text);
      const response = await fetch(`${baseUrl}/setup/draft`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
    });
  });

  describe("POST /setup/detect", () => {
    it("refuses a non-array or non-string enabledTools", async () => {
      expect((await post("/setup/detect", { enabledTools: "opencode" })).status).toBe(400);
      expect((await post("/setup/detect", { enabledTools: [1] })).status).toBe(400);
    });

    it("detects the platform and platform tools with an empty list", async () => {
      // Small programs in place of the installed ones: a real one, such as a
      // yarn that looks for its release, can take longer than the time limit.
      const bin = join(tempDir, "bin");
      mkdirSync(bin);
      for (const name of ["node", "yarn", "git", "gh", "curl", "ssh"]) {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} 1.2.3"\n`, { mode: 0o755 });
      }
      writeFileSync(join(bin, "sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "uname"), "#!/bin/sh\necho TestOS\n", { mode: 0o755 });
      writeFileSync(join(bin, "pwd"), "#!/bin/sh\npwd\n", { mode: 0o755 });
      vi.stubEnv("PATH", bin);
      const result = (await post("/setup/detect", { enabledTools: [] })) as unknown as {
        status: number;
        body: { platform: string; cwd: string; platformTools: unknown[] };
      };
      expect(result.status).toBe(200);
      expect(result.body.platform).toBe("TestOS");
      expect(result.body.cwd).toBe(process.cwd());
      expect(result.body.platformTools).toEqual([
        ...["node", "yarn", "git", "gh"].map((name) => ({ name, present: true, version: `${name} 1.2.3` })),
        { name: "sh", present: true },
        { name: "nc", present: false },
        ...["curl", "ssh"].map((name) => ({ name, present: true, version: `${name} 1.2.3` })),
      ]);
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

  describe("a withheld setting is kept", () => {
    // Made up, and assembled so that no long literal sits in the code.
    const SALT = "9a8b7c6d5e4f3021".repeat(4);
    const KEEP = ["policy.telemetry.salt"];
    const BASE = JSON.parse(VALID_INSTALLATION) as { policy: object };
    const WITH_SALT = `${JSON.stringify(
      { ...BASE, policy: { ...BASE.policy, telemetry: { enabled: true, salt: SALT } } },
      null,
      2,
    )}\n`;

    type Draft = { policy: { telemetry: Record<string, unknown> } };
    interface Answer {
      ok?: boolean;
      status?: string;
      reason?: string;
      errors?: string[];
      diff?: { removed: string[]; added: string[] };
    }

    /** The answer, after a look at its whole text for any part of the salt. */
    async function send(path: string, body?: unknown): Promise<{ status: number; body: Answer }> {
      const response = await fetch(`${baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      expect(text).not.toContain(SALT.slice(0, 8));
      return { status: response.status, body: JSON.parse(text) as Answer };
    }

    async function draft(): Promise<{ hash: string; candidate: Draft }> {
      const result = await send("/setup/draft");
      expect(result.status).toBe(200);
      return result.body as unknown as { hash: string; candidate: Draft };
    }

    function fileText(): string {
      return readFileSync(installationFile, "utf8");
    }

    it("writes the old salt and the edit after draft and validate", async () => {
      writeFileSync(installationFile, WITH_SALT, { mode: 0o600 });
      const { hash, candidate } = await draft();
      candidate.policy.telemetry.projectName = "edited";

      const checked = await send("/setup/validate", { candidate, keep: KEEP });
      expect(checked.body).toMatchObject({ ok: true, errors: [] });
      expect(checked.body.diff!.added.join("\n")).toContain('"projectName": "edited"');
      // The salt did not change, so no line of the diff names it.
      expect([...checked.body.diff!.added, ...checked.body.diff!.removed].join("\n")).not.toContain('"salt"');

      const written = await send("/setup/write", { candidate, keep: KEEP, expectedHash: hash });
      expect(written.body).toMatchObject({ status: "written" });
      const expected = JSON.parse(WITH_SALT) as Draft;
      expected.policy.telemetry.projectName = "edited";
      expect(JSON.parse(fileText())).toEqual(expected);
    });

    it("takes an empty list as no field", async () => {
      writeFileSync(installationFile, WITH_SALT, { mode: 0o600 });
      const { hash, candidate } = await draft();
      const checked = await send("/setup/validate", { candidate, keep: [] });
      expect(checked.body).toMatchObject({ ok: false, errors: ["policy.telemetry.salt: required when enabled"] });
      const written = await send("/setup/write", { candidate, keep: [], expectedHash: hash });
      expect(written.status).toBe(422);
      expect(fileText()).toBe(WITH_SALT);
    });

    it.each([
      ["null", null],
      ["a string", "policy.telemetry.salt"],
      ["an unknown name", ["policy.telemetry.projectName"]],
      ["a duplicate", [...KEEP, ...KEEP]],
    ])("answers 400 to a keep that is %s", async (_label, keep) => {
      writeFileSync(installationFile, WITH_SALT, { mode: 0o600 });
      const { hash, candidate } = await draft();
      for (const route of ["validate", "write"]) {
        const result = await send(`/setup/${route}`, { candidate, keep, expectedHash: hash });
        expect(result.status).toBe(400);
        expect(result.body).toEqual({ error: 'keep must be a list that holds "policy.telemetry.salt" at most once' });
      }
      expect(fileText()).toBe(WITH_SALT);
    });

    const VERSION_1 = JSON.stringify({ schemaVersion: 1, runner: { agent: "build", model: "example/model-one" } });
    const OFF = { ...BASE, policy: { ...BASE.policy, telemetry: { enabled: false } } };

    it.each([
      ["the candidate holds its own value", WITH_SALT, { ...OFF, policy: { telemetry: { salt: null } } },
        "the candidate holds its own value"],
      ["the candidate has no telemetry policy", WITH_SALT, BASE, "the candidate has no telemetry policy"],
      ["there is no current file", undefined, OFF, "there is no current file"],
      ["the current file is refused", WITH_SALT.replace('"enabled": true', '"enabled": 5'), OFF,
        "the current file is not accepted"],
      ["the current file is version 1", VERSION_1, OFF, "the current file holds none"],
    ])("refuses when %s", async (_label, current, candidate, why) => {
      if (current !== undefined) writeFileSync(installationFile, current, { mode: 0o600 });
      const error = `policy.telemetry.salt: cannot be kept; ${why}`;
      const checked = await send("/setup/validate", { candidate, keep: KEEP });
      expect(checked.status).toBe(200);
      expect(checked.body).toMatchObject({ ok: false, errors: [error] });
      // The diff is of the candidate as it was received.
      expect(checked.body.diff).toEqual((await send("/setup/validate", { candidate })).body.diff);

      const expectedHash = current === undefined ? "absent" : createHash("sha256").update(current).digest("hex");
      const written = await send("/setup/write", { candidate, keep: KEEP, expectedHash });
      expect(written.status).toBe(422);
      expect(written.body).toMatchObject({ reason: "invalid", errors: [error] });
      expect(current === undefined ? existsSync(installationFile) : fileText() === current).toBe(
        current !== undefined,
      );
    });

    it("answers changed when the file changed after the draft, and writes nothing", async () => {
      writeFileSync(installationFile, WITH_SALT, { mode: 0o600 });
      const { hash, candidate } = await draft();
      writeFileSync(installationFile, VALID_INSTALLATION);
      const written = await send("/setup/write", { candidate, keep: KEEP, expectedHash: hash });
      expect(written.status).toBe(409);
      expect(written.body).toMatchObject({ reason: "changed" });
      expect(fileText()).toBe(VALID_INSTALLATION);
    });

    it("has nothing to keep for a converted draft of a version 1 file", async () => {
      writeFileSync(installationFile, VERSION_1, { mode: 0o600 });
      const { hash, candidate } = await draft();
      const edited = { ...candidate, policy: { telemetry: { enabled: false } } };
      const kept = await send("/setup/write", { candidate: edited, keep: KEEP, expectedHash: hash });
      expect(kept.body).toMatchObject({
        reason: "invalid",
        errors: ["policy.telemetry.salt: cannot be kept; the current file holds none"],
      });
      expect(fileText()).toBe(VERSION_1);
    });

    it("answers the rules of a kept candidate by position", async () => {
      writeFileSync(installationFile, WITH_SALT, { mode: 0o600 });
      const { hash, candidate } = await draft();
      const marked = { ...candidate, hosts: { Qz9xKv7wJq: { transport: "Qz9xKv7wJq" } } };
      const checked = await send("/setup/validate", { candidate: marked, keep: KEEP });
      const written = await send("/setup/write", { candidate: marked, keep: KEEP, expectedHash: hash });
      expect(checked.body.errors).toContain('hosts[0].transport: must be "local" or "ssh"');
      expect(written.body.errors).toEqual(checked.body.errors);
      expect(JSON.stringify(written.body)).not.toContain("Qz9xKv7wJq");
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

  describe("errors name places by position", () => {
    const MARK = "Qz9xKv7wJq";
    const base = JSON.parse(VALID_INSTALLATION) as { hosts: Record<string, object> };
    const CANDIDATE = { ...base, hosts: { ...base.hosts, [MARK]: { transport: MARK } } };
    const EXPECTED = [
      'hosts[1].transport: must be "local" or "ssh"',
      "hosts[1].worktreeRoot: required",
      "hosts[1].roles: required",
    ];
    const probes = { probeSeats: false, probeServers: false };

    it.each([
      ["state", 200, () => get("/setup/state")],
      ["draft", 422, () => get("/setup/draft")],
      ["doctor", 422, () => post("/setup/doctor", probes)],
      ["validate", 200, () => post("/setup/validate", { candidate: CANDIDATE })],
      ["write", 422, async () => {
        const current = (await get("/setup/state")).body.hash;
        return post("/setup/write", { candidate: CANDIDATE, expectedHash: current });
      }],
    ])("answers %s with neither the name nor the value", async (route, status, call) => {
      writeFileSync(installationFile, JSON.stringify(CANDIDATE), { mode: 0o600 });
      const result = await call();
      expect(result.status).toBe(status);
      const body = result.body as { errors: string[]; diff?: unknown };
      expect(body.errors).toEqual(EXPECTED);
      // The diff of validate shows lines of the candidate on purpose.
      const answered = route === "validate" ? { ...body, diff: undefined } : body;
      expect(JSON.stringify(answered)).not.toContain(MARK);
    });

    it.each([
      ["invalid JSON", `{ "${MARK}": `, "installation: invalid JSON"],
      ["a directory", undefined, "installation: not valid"],
    ])("answers doctor without the file path for %s", async (_label, text, line) => {
      if (text === undefined) mkdirSync(installationFile);
      else writeFileSync(installationFile, text, { mode: 0o600 });
      const result = await post("/setup/doctor", probes);
      expect(result.status).toBe(422);
      expect(result.body).toEqual({ ok: false, errors: [line] });
    });

    it("answers doctor at once when the path is a pipe", async () => {
      execFileSync("mkfifo", [installationFile]);
      try {
        const result = await post("/setup/doctor", probes);
        expect(result.status).toBe(422);
        expect(result.body).toEqual({ ok: false, errors: ["installation: not valid"] });
      } finally {
        // A read left waiting on the pipe ends once a writer has come and gone.
        try {
          closeSync(openSync(installationFile, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch {
          // Nothing is waiting.
        }
      }
    }, 5000);

    it("gives no position when the file changes while doctor loads it", async () => {
      writeFileSync(installationFile, JSON.stringify(CANDIDATE), { mode: 0o600 });
      const actual = await vi.importActual<typeof import("@fleet/onboarding")>("@fleet/onboarding");
      vi.mocked(readInstallationFile).mockImplementationOnce(async (file) => {
        const read = await actual.readInstallationFile(file);
        writeFileSync(installationFile, JSON.stringify({ ...CANDIDATE, tools: 5 }));
        return read;
      });
      const result = await post("/setup/doctor", probes);
      expect(result.status).toBe(422);
      const errors = (result.body as { errors: string[] }).errors;
      expect(errors).toEqual(Array.from({ length: 4 }, () => "installation: not valid"));
    });

    function writeWith(expectedHash: string) {
      return post("/setup/write", { candidate: base, expectedHash });
    }

    const RUNNING =
      "installation: another write holds the lock; retry when it has finished. If no fleet write is running, remove the .lock file beside the installation file and retry. Nothing was read or changed.";
    const STALE =
      "installation: the lock was left by a writer that is no longer running; if no fleet write is in progress, remove the .lock file beside the installation file and retry. Nothing was read or changed.";

    it.each([
      ["a running writer", `${process.pid} ${MARK}`, RUNNING],
      ["a writer that is gone", `2147483646 ${MARK}`, STALE],
      ["an unknown writer", MARK, RUNNING],
    ])("answers a lock of %s with a fixed text", async (_label, held, line) => {
      writeFileSync(`${installationFile}.lock`, `${held}\n`, { mode: 0o600 });
      const result = await writeWith(MARK);
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ reason: "locked", errors: [line] });
      expect(JSON.stringify(result.body)).not.toContain(MARK);
    });

    it("leaves the sent hash out of a changed file", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      const result = await writeWith(MARK);
      expect(result.body).toMatchObject({
        reason: "changed",
        errors: ["installation: changed on disk since it was read; reload and confirm again"],
      });
      expect(JSON.stringify(result.body)).not.toContain(MARK);
    });

    it("answers an unreadable file of a write with a fixed text", async () => {
      mkdirSync(installationFile);
      const result = await writeWith("absent");
      expect(result.status).toBe(500);
      expect(result.body).toMatchObject({ errors: ["installation: unreadable"] });
    });

    it.each([
      ["locked", `EACCES: permission denied, open '/srv/${MARK}'`, "installation: could not be locked (EACCES)"],
      ["written", `ENOSPC: no space left on device, write '${MARK}'`, "installation: could not be written (ENOSPC)"],
      ["written", MARK, "installation: could not be written"],
    ])("keeps only the error code of a file that could not be %s", async (step, message, line) => {
      vi.mocked(engineWrite).mockImplementationOnce(async ({ file }) => ({
        status: "refused",
        file,
        currentHash: "absent",
        reason: "write-failed",
        errors: [`${file}: could not be ${step} (${message})`],
      }));
      const result = await writeWith("absent");
      expect(result.status).toBe(500);
      expect(result.body).toMatchObject({ errors: [line] });
      expect(JSON.stringify(result.body)).not.toContain(MARK);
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

  describe("a candidate with very many errors", () => {
    it("is refused by validate like any other", async () => {
      const file = JSON.parse(VALID_INSTALLATION) as { policy: object; seats: object[] };
      const candidate = {
        ...file,
        policy: {
          ...file.policy,
          forbiddenRoutes: Array.from({ length: 100 }, () => ({ tool: "a", modelPattern: "*" })),
        },
        seats: [
          ...file.seats,
          ...Array.from({ length: 2500 }, (_, at) => ({
            id: `s${at}`,
            tool: "a",
            model: "m",
            roles: ["reviewer"],
            costClass: "paid",
          })),
        ],
      };
      const result = await post("/setup/validate", { candidate });
      expect(result.status).toBe(200);
      const body = result.body as { ok: boolean; errors: string[] };
      expect(body.ok).toBe(false);
      expect(body.errors).toHaveLength(101);
      expect(body.errors[0]).toMatch(/^policy\.forbiddenRoutes\[0\]: the seat seats\[\d+\] matches/);
      expect(body.errors[99]).toMatch(/^policy\.forbiddenRoutes\[0\]: the seat seats\[\d+\] matches/);
      expect(body.errors.at(-1)).toBe("more than 900 more lines are not listed");
    }, 60_000);
  });

  describe("the free texts of an answer", () => {
    // Made up, and assembled so that no such literal sits in the code.
    const PLANTED = "gh" + "p_" + "q".repeat(36);
    const LINES = [`bad ${PLANTED}`, ...Array.from({ length: 100 }, (_, at) => `line ${at}`)];
    const BOUNDED = ["bad <redacted>", ...LINES.slice(1, 100), "1 more lines are not listed"];
    const INVALID = JSON.stringify({ schemaVersion: 2, hosts: {} });
    const CANDIDATE = { schemaVersion: 2, hosts: {} };

    /** The answer's text, which must hold no part of the planted value, and its body. */
    async function answer(path: string, body?: unknown): Promise<Record<string, unknown>> {
      const response = await fetch(`${baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      expect(text).not.toContain(PLANTED.slice(0, 8));
      return JSON.parse(text) as Record<string, unknown>;
    }

    const REFUSALS: [string, () => Promise<Record<string, unknown>>][] = [
      ["state", () => answer("/setup/state")],
      ["draft", () => answer("/setup/draft")],
      ["validate", () => answer("/setup/validate", { candidate: CANDIDATE })],
      ["write", () => answer("/setup/write", { candidate: CANDIDATE, expectedHash: "absent" })],
      ["doctor", () => answer("/setup/doctor", {})],
    ];

    it.each(REFUSALS)("bounds the error lines of %s", async (route, send) => {
      // A write goes over an absent file, so that the candidate is what is refused.
      if (route !== "write") writeFileSync(installationFile, INVALID, { mode: 0o600 });
      vi.mocked(positionedErrors).mockReturnValueOnce(LINES);
      expect((await send()).errors).toEqual(BOUNDED);
    });

    it.each(REFUSALS.filter(([route]) => route === "state" || route === "draft" || route === "validate"))(
      "bounds why %s could not read the file",
      async (_route, send) => {
        vi.mocked(readInstallationFile).mockResolvedValueOnce({ status: "unreadable", reason: PLANTED });
        expect((await send()).errors).toEqual(["installation file unreadable: <redacted>"]);
      },
    );

    it("bounds both sides of the diff, line for line", async () => {
      writeFileSync(installationFile, `{\n  "old": "${PLANTED}"\n}\n`, { mode: 0o600 });
      const candidate = { ...CANDIDATE, note: PLANTED };
      const body = await answer("/setup/validate", { candidate });
      const diff = body.diff as { removed: string[]; added: string[] };
      expect(diff.removed).toContain('  "old": "<redacted>"');
      expect(diff.added).toContain('  "note": "<redacted>"');
    });

    it("shows what changed between a header text and a footer text", async () => {
      const header = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
      const footer = header.replace("BEGIN", "END");
      const candidate = {
        ...(JSON.parse(VALID_INSTALLATION) as object),
        verification: {
          procedures: {
            "first-gate": { command: "fleet-verify", args: [header] },
            "new-gate": { command: "/tmp/other-program", args: ["/tmp/other-program", "--flag"] },
          },
        },
        waves: { baseUrl: "https://elsewhere.example", tokenFile: footer },
      };
      const body = await answer("/setup/validate", { candidate });
      const added = (body.diff as { added: string[] }).added.join("\n");
      expect(added).toContain("[private key withheld]");
      for (const shown of ["new-gate", "/tmp/other-program", "--flag", "https://elsewhere.example"]) {
        expect(added).toContain(shown);
      }
    });

    it("answers the path of a written file unchanged", async () => {
      installationFile = join(tempDir, PLANTED, "fleet.json");
      mkdirSync(dirname(installationFile));
      setInstallationFileEnv();
      const candidate: unknown = JSON.parse(VALID_INSTALLATION);
      const result = await post("/setup/write", { candidate, expectedHash: "absent" });
      expect(result.body).toMatchObject({ status: "written", file: installationFile });
    });

    it("bounds what detection observed", async () => {
      vi.mocked(detectInitEnvironment).mockResolvedValueOnce({
        platform: PLANTED,
        cwd: `/srv/${PLANTED}`,
        platformTools: [{ name: "git", present: true, version: `git ${PLANTED}` }],
        enabledTools: [
          {
            id: "opencode",
            installed: true,
            detectOutput: `1.0 ${PLANTED}\n${PLANTED}`,
            signIn: "signed-in",
            models: [{ id: "p/one" }, { id: PLANTED }, { id: "p/two" }],
          },
        ],
      });
      const body = await answer("/setup/detect", { enabledTools: ["opencode"] });
      expect(body).toMatchObject({ cwd: "", enabledTools: [{ models: [{ id: "p/one" }, { id: "p/two" }] }] });
    });

    it("bounds the skipped lines and the reasons of a recommendation", async () => {
      const skipped = await answer("/setup/recommend", { tools: [{ id: "opencode", signIn: PLANTED }], models: {} });
      expect(JSON.stringify(skipped.skipped)).toContain("<redacted>");
      vi.mocked(recommendSeats).mockReturnValueOnce({
        version: "1",
        outcome: "no-valid-catalogue",
        reasons: [`why ${PLANTED}`],
        skipped: [],
      });
      expect((await answer("/setup/recommend", { tools: [], models: {} })).reasons).toEqual(["why <redacted>"]);
    });

    it("bounds the subject of each doctor line", async () => {
      writeFileSync(installationFile, VALID_INSTALLATION, { mode: 0o600 });
      const line = { scope: "host", subject: PLANTED, check: "c", status: "PASS", detail: "d" };
      doctorLines.source = async function* () {
        yield line;
      };
      const response = await fetch(`${baseUrl}/setup/doctor`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(await response.text()).toBe(`${JSON.stringify({ ...line, subject: "<redacted>" })}\n`);
      doctorLines.source = undefined;
    });

    it("answers an ordinary detection, recommendation and diff as the engine gives them", async () => {
      const detection = {
        platform: "Linux",
        cwd: "/srv/fleet",
        platformTools: [{ name: "git", present: true, version: "git version 2.50.0" }],
        enabledTools: [],
      };
      vi.mocked(detectInitEnvironment).mockResolvedValueOnce(detection);
      expect(JSON.stringify(await answer("/setup/detect", {}))).toBe(JSON.stringify(detection));

      const input = { tools: [{ id: "opencode" as const, signIn: "signed-out" as const }], models: {} };
      const engine = recommendSeats({ ...input, policy: {}, allAgyHostsFull: false });
      expect(JSON.stringify(await answer("/setup/recommend", input))).toBe(JSON.stringify(engine));

      const candidate: unknown = JSON.parse(VALID_INSTALLATION);
      const body = await answer("/setup/validate", { candidate });
      expect(body).toMatchObject({ ok: true, errors: [] });
      expect(body.diff).toEqual(diffInstallationText("", serialiseInstallationCandidate(candidate as never)));
    });
  });
});

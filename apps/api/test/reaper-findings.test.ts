import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../server/middleware/security.js";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV } from "../server/wiring/runner/runner-operator-config.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configureWorkComposition, workComposition } from "../server/wiring/work/composition.js";

const VALID_TOKEN = "a".repeat(32);
const EXTRA_FIELD_MARKER = "stored-extra-marker";

function record(findingId: string, subject: string, state = "open"): object {
  return {
    schemaVersion: 1,
    findingId,
    revision: 2,
    state,
    note: EXTRA_FIELD_MARKER,
    finding: {
      schemaVersion: 1,
      kind: "dead-attempt",
      subject,
      action: "report",
      sightings: 3,
      firstSightingIso: "2026-10-01T08:00:00.000Z",
      lastSightingIso: "2026-10-02T08:00:00.000Z",
      note: EXTRA_FIELD_MARKER,
    },
  };
}

const ID_1 = "01J0000000000000000000000A";
const ID_2 = "01J0000000000000000000000B";
const ID_3 = "01J0000000000000000000000C";
const RECORDS = [record(ID_1, "run-1"), record(ID_2, "run-2"), record(ID_3, "run-3", "closed")];

describe("GET /v1/reaper/findings", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let handler: EventHandler;

  beforeAll(async () => {
    handler = (await import("../server/routes/v1/reaper/findings.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-reaper-findings-")));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
    delete process.env.FLEET_STATE_DIR;
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/reaper/findings", eventHandler((event) => handler(event)));
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
    configureRunnerFromEnv({});
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
  });

  function configureApi(): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  function seed(text: string = JSON.stringify(RECORDS)): void {
    writeFileSync(join(tempDir, "reaper-findings.json"), text);
  }

  async function get(query = "", token = VALID_TOKEN): Promise<Response> {
    return fetch(`${baseUrl}/v1/reaper/findings${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }

  it("answers 501 unconfigured", async () => {
    const res = await fetch(`${baseUrl}/v1/reaper/findings`);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });

  it("lists the open findings as named fields only", async () => {
    configureApi();
    seed();
    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(EXTRA_FIELD_MARKER);
    const { code, result } = JSON.parse(text);
    expect(code).toBe("OK");
    expect(Object.keys(result).sort()).toEqual(["findings", "outcome", "store", "summary", "total", "truncated"]);
    expect(result.store).toBe("readable");
    expect(result.total).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.findings.map((f: { findingId: string }) => f.findingId)).toEqual([ID_1, ID_2]);
    expect(result.findings[0]).toEqual({
      findingId: ID_1,
      kind: "dead-attempt",
      subject: "run-1",
      action: "report",
      state: "open",
      sightings: 3,
      firstSightingIso: "2026-10-01T08:00:00.000Z",
      lastSightingIso: "2026-10-02T08:00:00.000Z",
      revision: 2,
    });

    const narrowed = await (await get("?limit=1")).json();
    expect(narrowed.result.findings).toHaveLength(1);
    expect(narrowed.result.total).toBe(2);
    expect(narrowed.result.truncated).toBe(true);
  });

  it("sends no field the use case result gains beyond the named ones", async () => {
    configureApi();
    vi.spyOn(workComposition().listReaperFindings, "execute").mockResolvedValue({
      outcome: "listed",
      store: "readable",
      findings: [{ findingId: ID_1, added: EXTRA_FIELD_MARKER }],
      total: 1,
      truncated: false,
      added: EXTRA_FIELD_MARKER,
    } as never);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(EXTRA_FIELD_MARKER);
  });

  it("refuses a bad limit", async () => {
    configureApi();
    seed();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["?limit=0", "invalid-limit"],
      ["?limit=201", "invalid-limit"],
      ["?limit=abc", "invalid-limit"],
      ["?limit=", "invalid-limit"],
      ["?limit=1&limit=2", "invalid-limit"],
      ["?unknown=1", "invalid-request"],
      ["?__proto__=1", "invalid-request"],
      ["?constructor=1", "invalid-request"],
      ["?prototype=1", "invalid-request"],
    ];
    for (const [query, reason] of cases) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      const body = await res.json();
      expect(body.code, query).toBe("INVALID_REQUEST");
      expect(body.result, query).toEqual({ outcome: "rejected", reason });
    }
  });

  it("reports an unreadable store and writes nothing", async () => {
    configureApi();
    const corrupt = "{ not valid json";
    seed(corrupt);
    const before = readdirSync(tempDir).sort();
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result).toEqual({
      outcome: "listed",
      store: "unreadable",
      findings: [],
      total: 0,
      truncated: false,
      reason: "unreadable",
      summary: null,
    });
    expect(readdirSync(tempDir).sort()).toEqual(before);
    expect(readFileSync(join(tempDir, "reaper-findings.json"), "utf8")).toBe(corrupt);
  });

  it("leaks no detail", async () => {
    configureApi();
    vi.spyOn(workComposition().listReaperFindings, "execute").mockRejectedValue(
      new Error(`cannot open ${tempDir}/reaper-findings.json`),
    );
    const res = await get();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(tempDir);
    expect(text).not.toContain("cannot open");
    expect(JSON.parse(text).code).toBe("INTERNAL_ERROR");
  });

  it("refuses an unauthenticated request when configured", async () => {
    configureApi();
    const res = await fetch(`${baseUrl}/v1/reaper/findings`);
    expect(res.status).toBe(401);
  });

  it("refuses both kinds of runner client token", async () => {
    configureApi();
    seed();
    const operate = randomBytes(32).toString("base64url");
    const read = randomBytes(32).toString("base64url");
    const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
    const file = join(tempDir, "clients");
    writeFileSync(file, `jobs operate ${digest(operate)}\nstatus read ${digest(read)}\n`);
    chmodSync(file, 0o600);
    expect(configureRunnerFromEnv({ [RUNNER_CLIENT_DIGEST_FILE_ENV]: file })).toEqual({ ok: true });
    for (const token of [operate, read]) {
      const res = await get("", token);
      // 403, not 401: the token authenticates and the route refuses it.
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("findings");
    }
  });
});

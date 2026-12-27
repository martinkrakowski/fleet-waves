/**
 * GET /v1/orchestrator/ticks: read-only summaries and a single redacted tick.
 * Requests go through the h3 web handler in process: no socket, no timer.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toWebHandler, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FileOrchestratorTickJournalAdapter, type OrchestratorTickRecord } from "@fleet/work-execution";

import { requiredScope } from "../server/wiring/route-scopes.js";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
} from "../server/wiring/work/composition.js";

const HOSTILE = "MARK-" + "HOSTILE-INPUT";
const SECRET = ["sk", "-", "a".repeat(24)].join("");
const REDACTED = "[withheld: credential-shaped text]";
const ID_A = "tick-" + "A".repeat(26);
const ID_B = "tick-" + "A".repeat(25) + "B";
const ID_MISSING = "tick-" + "A".repeat(25) + "C";
const START = "2026-12-19T10:00:00.000Z";

interface Envelope {
  operationId: string;
  code: string;
  result: Record<string, unknown> | null;
}

function tick(overrides: Partial<OrchestratorTickRecord> = {}): OrchestratorTickRecord {
  return {
    tickId: ID_A,
    startedAt: START,
    modeConfigured: "shadow",
    modeApplied: "shadow",
    snapshotHash: "a".repeat(64),
    snapshotBytes: 1_024,
    seatId: "seat-a",
    outcome: "no-op",
    reasoning: "plain reasoning text",
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

function snapshotDir(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    const key = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      Object.assign(out, snapshotDir(path, `${key}/`));
    } else {
      out[key] = readFileSync(path, "utf8");
    }
  }
  return out;
}

describe("GET /v1/orchestrator/ticks", () => {
  let tempDir: string;
  let webHandler: (request: Request) => Promise<Response>;
  let ticksGet: EventHandler;

  beforeAll(async () => {
    ticksGet = (await import("../server/routes/v1/orchestrator/ticks.get.js")).default;
  });

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-ticks-test-"));
    configureWorkComposition(null);
    const app = createApp();
    const router = createRouter();
    router.get("/v1/orchestrator/ticks", eventHandler((event) => ticksGet(event)));
    app.use(router.handler);
    webHandler = toWebHandler(app);
  });

  afterEach(() => {
    configureWorkComposition(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function get(path: string): Promise<{ status: number; text: string; body: Envelope }> {
    const response = await webHandler(new Request(`http://localhost${path}`));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Envelope };
  }

  function configureDurable(): FileOrchestratorTickJournalAdapter {
    configureWorkComposition({ stateDir: tempDir });
    return new FileOrchestratorTickJournalAdapter({ stateDir: tempDir });
  }

  it("maps the ticks route to the read scope", () => {
    expect(requiredScope("GET", "/v1/orchestrator/ticks")).toBe("read");
    expect(requiredScope("GET", "/v1/orchestrator/ticks/")).toBe("read");
    expect(requiredScope("POST", "/v1/orchestrator/ticks")).toBeNull();
    expect(requiredScope("PATCH", "/v1/orchestrator/ticks")).toBeNull();
    expect(requiredScope("GET", "/v1/orchestrator/ticks/extra")).toBeNull();
  });

  it("answers absent when no durable journal is configured", async () => {
    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(200);
    expect(res.body.code).toBe("OK");
    expect(res.body.result).toEqual({ outcome: "absent" });

    const byId = await get(`/v1/orchestrator/ticks?id=${ID_A}`);
    expect(byId.status).toBe(200);
    expect(byId.body.result).toEqual({ outcome: "absent" });
  });

  it("lists the newest summaries without reasoning", async () => {
    const adapter = configureDurable();
    expect(await adapter.append(tick({
      tickId: ID_A,
      startedAt: START,
      outcome: "no-op",
      reasoning: "reason oldest",
    }))).toEqual({ ok: true });
    expect(await adapter.append(tick({
      tickId: ID_B,
      startedAt: "2026-12-19T11:00:00.000Z",
      outcome: "proposed",
      reasoning: "reason newest",
    }))).toEqual({ ok: true });
    const before = snapshotDir(tempDir);

    const all = await get("/v1/orchestrator/ticks");
    expect(all.status).toBe(200);
    expect(all.body.code).toBe("OK");
    expect(all.body.result?.outcome).toBe("ok");
    expect(all.body.result?.kind).toBe("list");
    const summaries = all.body.result?.summaries as Array<Record<string, unknown>>;
    expect(summaries.map((item) => item.tickId)).toEqual([ID_B, ID_A]);
    expect(summaries[0]).toEqual({
      tickId: ID_B,
      startedAt: "2026-12-19T11:00:00.000Z",
      modeConfigured: "shadow",
      modeApplied: "shadow",
      outcome: "proposed",
      snapshotHash: "a".repeat(64),
      snapshotBytes: 1_024,
      seatId: "seat-a",
      appliedFor: null,
    });
    expect(all.text).not.toContain("reasoning");
    expect(all.text).not.toContain("reason ");

    const limited = await get("/v1/orchestrator/ticks?limit=1");
    expect(limited.status).toBe(200);
    expect((limited.body.result?.summaries as Array<Record<string, unknown>>).map((item) => item.tickId))
      .toEqual([ID_B]);
    expect(snapshotDir(tempDir)).toEqual(before);
  });

  it("returns one tick with its redacted reasoning by id", async () => {
    configureDurable();
    // A credential-shaped line is refused on append, so it is written directly
    // to the day file to exercise the journal's redaction on read.
    const dir = join(tempDir, "orchestrator-ticks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "ticks-2026-12-19.jsonl"),
      `${JSON.stringify(tick({ tickId: ID_B, outcome: "proposed", reasoning: `consider ${SECRET} then act` }))}\n`,
    );
    const before = snapshotDir(tempDir);

    const found = await get(`/v1/orchestrator/ticks?id=${ID_B}`);
    expect(found.status).toBe(200);
    expect(found.body.code).toBe("OK");
    expect(found.body.result?.outcome).toBe("ok");
    expect(found.body.result?.kind).toBe("tick");
    const detail = found.body.result?.tick as Record<string, unknown>;
    expect(detail.tickId).toBe(ID_B);
    expect(detail.outcome).toBe("proposed");
    expect(detail.reasoning).toBe(REDACTED);
    expect(found.text).not.toContain(SECRET);

    const missing = await get(`/v1/orchestrator/ticks?id=${ID_MISSING}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    expect(missing.body.result).toBeNull();
    expect(missing.text).not.toContain(ID_MISSING);
    expect(snapshotDir(tempDir)).toEqual(before);
  });

  it("refuses a malformed query with 400 without echoing input", async () => {
    const adapter = configureDurable();
    await adapter.append(tick());
    const queries = [
      "?id=tick-short",
      `?id=tick-${"A".repeat(60)}`,
      "?id=",
      "?limit=0",
      "?limit=101",
      "?limit=abc",
      "?limit=",
      `?id=${ID_A}&limit=2`,
      `?${HOSTILE}=1`,
      "?__proto__=x",
      "?constructor=x",
      "?prototype=x",
      `?${ID_A}`,
      `?id=${ID_A}&id=${ID_B}`,
    ];
    for (const query of queries) {
      const res = await get(`/v1/orchestrator/ticks${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.code, query).toBe("INVALID_REQUEST");
      expect(res.body.result, query).toBeNull();
      expect(res.text, query).not.toContain(HOSTILE);
      expect(res.text, query).not.toContain(SECRET);
    }
  });

  it("refuses a percent-encoded reserved key instead of dropping it", async () => {
    configureDurable();
    // The query parser drops `__proto__` and `constructor` once it has
    // decoded the name, so an encoded name would leave an empty query that
    // the use case would accept. Every one of these must be refused.
    const queries = [
      "?%5F%5Fproto%5F%5F=x",
      "?%5f%5fproto%5f%5f=x",
      "?%5F%5Fproto%5F%5F",
      "?%63onstructor=x",
      "?%63onstructor",
      "?%70%72%6F%74%6F%74%79%70%65=x",
      `?id=${ID_A}&%5F%5Fproto%5F%5F=x`,
      `?%5F%5Fproto%5F%5F=${HOSTILE}`,
    ];
    for (const query of queries) {
      const res = await get(`/v1/orchestrator/ticks${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.code, query).toBe("INVALID_REQUEST");
      expect(res.body.result, query).toBeNull();
      expect(res.text, query).not.toContain(HOSTILE);
    }

    // A query without a reserved key is still accepted: the guard refuses the
    // reserved name, not every encoded name.
    const accepted = await get("/v1/orchestrator/ticks?limit=2");
    expect(accepted.status).toBe(200);
    expect(accepted.body.code).toBe("OK");
    expect(accepted.body.result?.outcome).toBe("ok");
    expect(accepted.body.result?.kind).toBe("list");
  });

  it("maps an unreadable journal to 503 without echoing its content", async () => {
    configureDurable();
    const dir = join(tempDir, "orchestrator-ticks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticks-2026-12-19.jsonl"), `{ not json ${HOSTILE}\n`);
    const before = snapshotDir(tempDir);

    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("STORE_UNAVAILABLE");
    expect(res.body.result).toBeNull();
    expect(res.text).not.toContain(HOSTILE);
    expect(res.text).not.toContain(tempDir);
    expect(snapshotDir(tempDir)).toEqual(before);
  });

  function writeDayFile(content: string): void {
    const dir = join(tempDir, "orchestrator-ticks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticks-2026-12-19.jsonl"), content);
  }

  const TORN = JSON.stringify(tick({ tickId: ID_B })).slice(0, 60);

  it("marks a list as not complete when the journal holds only an unfinished last line", async () => {
    configureDurable();
    writeDayFile(TORN);
    const before = snapshotDir(tempDir);

    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(200);
    expect(res.body.code).toBe("OK");
    expect(res.body.result).toEqual({ outcome: "ok", kind: "list", summaries: [], complete: false });
    expect(snapshotDir(tempDir)).toEqual(before);
  });

  it("lists the good records and marks the list as not complete before an unfinished last line", async () => {
    configureDurable();
    writeDayFile(`${JSON.stringify(tick())}\n${TORN}`);
    const before = snapshotDir(tempDir);

    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(200);
    expect(res.body.result?.complete).toBe(false);
    expect((res.body.result?.summaries as Array<Record<string, unknown>>).map((item) => item.tickId)).toEqual([ID_A]);

    const found = await get(`/v1/orchestrator/ticks?id=${ID_A}`);
    expect(found.status).toBe(200);
    expect(found.body.result?.kind).toBe("tick");
    expect(found.body.result?.complete).toBe(false);

    const missing = await get(`/v1/orchestrator/ticks?id=${ID_B}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    expect(missing.body.result).toEqual({ outcome: "not-found", complete: false });
    expect(missing.text).not.toContain(ID_B);
    expect(snapshotDir(tempDir)).toEqual(before);
  });

  it("marks a found tick as not complete when an unfinished later line may replace it", async () => {
    configureDurable();
    const later = JSON.stringify(tick({ startedAt: "2026-12-19T11:00:00.000Z", outcome: "proposed" }));
    writeDayFile(`${JSON.stringify(tick())}\n${later.slice(0, -1)}`);

    const found = await get(`/v1/orchestrator/ticks?id=${ID_A}`);
    expect(found.status).toBe(200);
    expect((found.body.result?.tick as Record<string, unknown>).startedAt).toBe(START);
    expect(found.body.result?.complete).toBe(false);
  });

  it("answers 503 for a malformed line between good records", async () => {
    configureDurable();
    writeDayFile(`${JSON.stringify(tick())}\n${TORN}\n${JSON.stringify(tick({ tickId: ID_B }))}\n`);
    for (const query of ["", `?id=${ID_MISSING}`]) {
      const res = await get(`/v1/orchestrator/ticks${query}`);
      expect(res.status, query).toBe(503);
      expect(res.body.code, query).toBe("STORE_UNAVAILABLE");
      expect(res.body.result, query).toBeNull();
    }
  });

  it("marks a list and a found tick as complete when every line was read", async () => {
    configureDurable();
    writeDayFile(`${JSON.stringify(tick())}\n`);
    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(200);
    expect(res.body.result?.complete).toBe(true);
    expect(res.body.result?.summaries).toHaveLength(1);

    const found = await get(`/v1/orchestrator/ticks?id=${ID_A}`);
    expect(found.status).toBe(200);
    expect(found.body.result?.complete).toBe(true);

    const missing = await get(`/v1/orchestrator/ticks?id=${ID_MISSING}`);
    expect(missing.status).toBe(404);
    expect(missing.body.result).toBeNull();
  });

  it("returns bare 500 INTERNAL_ERROR on an unexpected throw", async () => {
    configureWorkComposition({
      ...createConfiguredWorkComposition({ stateDir: tempDir }),
      readOrchestratorTicks: {
        execute: async () => {
          throw new Error(`boom ${HOSTILE}`);
        },
      },
    });
    const res = await get("/v1/orchestrator/ticks");
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("INTERNAL_ERROR");
    expect(res.body.result).toBeNull();
    expect(res.text).not.toContain(HOSTILE);
  });
});

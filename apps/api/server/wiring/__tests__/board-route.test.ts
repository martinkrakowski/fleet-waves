// GET /v1/board serves the read-only work board through the real route
// handler on a loopback server with a temp state dir.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { LanePlanRepositoryAdapter, type LanePlanRecord } from "@fleet/work-execution";

import securityMiddleware from "../../middleware/security.js";
import { setActiveApiToken } from "../token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { configureWorkComposition } from "../work/composition.js";

const VALID_TOKEN = "d".repeat(32);

interface BoardLaneRow {
  key: string;
  projectId: string;
}

interface BoardResult {
  outcome: string;
  code?: string;
  reason?: string;
  board?: {
    schemaVersion: number;
    readAtIso: string;
    doneCutoffIso: string;
    complete: boolean;
    lanes: BoardLaneRow[];
    ownerItems: unknown[];
  };
}

interface BoardEnvelope {
  operationId: string;
  code: string;
  result: BoardResult | null;
}

function planRecord(projectId: string, planId: string): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: "a".repeat(64),
    doc: `${planId}.md`,
    featureSet: { id: planId, title: `Title ${planId}` },
    lanes: [
      {
        laneId: "L1",
        aliases: [],
        scope: "board route fixture scope",
        packages: ["work-execution"],
        sharedFiles: [],
        tier: 2,
        after: [],
        decisions: [],
        status: "planned",
        brief: null,
        mergedPr: null,
        rollupOf: false,
      },
    ],
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: "2026-12-27T10:00:00.000Z",
  };
}

describe("GET /v1/board route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/board.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-board-route-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId: "tok-owner", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/board", getHandler);
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
  });

  async function get(
    path: string,
    headers: Record<string, string> = { authorization: `Bearer ${VALID_TOKEN}` },
  ): Promise<{ status: number; body: BoardEnvelope; text: string }> {
    const response = await fetch(`${baseUrl}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as BoardEnvelope, text };
  }

  async function seedPlans(records: readonly LanePlanRecord[]): Promise<void> {
    const adapter = new LanePlanRepositoryAdapter({ stateDir: tempDir });
    for (const record of records) {
      await adapter.saveLanePlan(record);
    }
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  it("returns 401 without a valid bearer token", async () => {
    const absentResponse = await fetch(`${baseUrl}/v1/board`);
    const absentText = await absentResponse.text();
    expect(absentResponse.status).toBe(401);
    expect(JSON.parse(absentText)).toEqual({
      error: "Unauthorized: missing Authorization header",
    });

    const denied = await get("/v1/board", { authorization: "Bearer nope" });
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: "Unauthorized: invalid bearer token" });
    expect(denied.text).not.toContain("at ");
  });

  it("serves the work board for an empty state dir and narrows by projectId and sinceIso", async () => {
    const empty = await get("/v1/board");
    expect(empty.status).toBe(200);
    expect(empty.body.code).toBe("OK");
    expect(empty.body.result?.outcome).toBe("read");
    expect(empty.body.result?.board?.lanes).toEqual([]);
    expect(empty.body.result?.board?.ownerItems).toEqual([]);

    await seedPlans([
      planRecord("proj-a", "plan-a"),
      planRecord("proj-b", "plan-b"),
    ]);

    const whole = await get("/v1/board");
    expect(whole.status).toBe(200);
    expect(whole.body.code).toBe("OK");
    expect(typeof whole.body.operationId).toBe("string");
    expect(whole.body.result?.outcome).toBe("read");
    const wholeBoard = whole.body.result?.board;
    expect(wholeBoard?.schemaVersion).toBe(2);
    expect(Number.isFinite(Date.parse(wholeBoard?.readAtIso ?? ""))).toBe(true);
    expect(wholeBoard?.ownerItems).toEqual([]);
    expect(wholeBoard?.lanes.map((lane) => lane.projectId).sort()).toEqual(["proj-a", "proj-b"]);

    const narrowed = await get("/v1/board?projectId=proj-a&sinceIso=2026-12-30T00:00:00.000Z");
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.code).toBe("OK");
    expect(narrowed.body.result?.outcome).toBe("read");
    const narrowedBoard = narrowed.body.result?.board;
    expect(narrowedBoard?.lanes.map((lane) => lane.key)).toEqual(["proj-a/plan-a/L1"]);
    expect(narrowedBoard?.doneCutoffIso).toBe("2026-12-30T00:00:00.000Z");
  });

  it("refuses unknown query keys and invalid projectId or sinceIso through the use case", async () => {
    await seedPlans([planRecord("proj-a", "plan-a")]);

    for (const path of [
      "/v1/board?unknownKey=1",
      "/v1/board?projectId=",
      "/v1/board?sinceIso=not-a-date",
    ]) {
      const refused = await get(path);
      expect(refused.status).toBe(200);
      expect(refused.body.code).toBe("OK");
      expect(typeof refused.body.operationId).toBe("string");
      expect(refused.body.result?.outcome).toBe("refused");
      expect(refused.body.result?.code).toBe("invalid-request");
      expect(typeof refused.body.result?.reason).toBe("string");
    }
  });

  it("overwrites any caller-supplied nowIso with the server clock", async () => {
    await seedPlans([]);
    const answered = await get("/v1/board?nowIso=2000-01-01T00:00:00.000Z");
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result?.outcome).toBe("read");
    expect(answered.body.result?.board?.readAtIso).not.toBe("2000-01-01T00:00:00.000Z");
  });
});

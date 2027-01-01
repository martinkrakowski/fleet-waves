// GET /v1/board/lane serves the read-only single-lane waits-for view through
// the real route handler on a loopback server with a temp state dir.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  LanePlanRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  type LanePlanRecord,
  type SourceReading,
  type WorkOrderRecord,
} from "@fleet/work-execution";
import { ReadBoardLaneUseCase } from "@fleet/work-execution/use-cases";
import type { ReadBoardLaneRequest, ReadBoardLaneResult } from "@fleet/work-execution";

import securityMiddleware from "../../middleware/security.js";
import { setActiveApiToken } from "../token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { configureWorkComposition, workComposition } from "../work/composition.js";

const VALID_TOKEN = "d".repeat(32);
const PROJECT_ID = "proj-a";
const PLAN_ID = "plan-a";
const FULL_L1 = `${PROJECT_ID}/${PLAN_ID}/L1`;
const FULL_L2 = `${PROJECT_ID}/${PLAN_ID}/L2`;

interface LaneCard {
  key: string;
  label: string;
  projectId: string;
}

interface BoardLane {
  schemaVersion: number;
  card: LaneCard;
  lane: { label: string };
  waits: { truncated: { nodeCap: boolean } } | null;
  noWaits: string | null;
  unblocks: unknown[];
  readAtIso: string;
  sources: SourceReading[];
}

interface LaneResult {
  outcome: string;
  code?: string;
  reason?: string;
  candidates?: string[];
  readAtIso?: string;
  sources?: SourceReading[];
  boardLane?: BoardLane;
}

interface LaneEnvelope {
  operationId: string;
  code: string;
  result: LaneResult | null;
}

/** The plan the lane reads serve: two lanes, so a neighbour can be named. */
function planRecord(): LanePlanRecord {
  return {
    version: 1,
    projectId: PROJECT_ID,
    planId: PLAN_ID,
    revision: 1,
    digest: "a".repeat(64),
    doc: `${PLAN_ID}.md`,
    featureSet: { id: PLAN_ID, title: `Title ${PLAN_ID}` },
    lanes: ["L1", "L2"].map((laneId) => ({
      laneId,
      aliases: [],
      scope: "board lane route fixture scope",
      packages: ["work-execution"],
      sharedFiles: [],
      tier: 2,
      after: [],
      decisions: [],
      status: "planned" as const,
      brief: null,
      mergedPr: null,
      rollupOf: false,
    })),
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: "2026-12-27T10:00:00.000Z",
  };
}

/** A work order without a plan reference: its own card, keyed `wo:<id>`. */
function workOrderRecord(id: string, laneId: string): WorkOrderRecord {
  return {
    id,
    projectId: PROJECT_ID,
    taskId: "task-1",
    laneId,
    repository: "acme/app",
    baseCommit: "e".repeat(40),
    ownedPaths: ["packages/example/src"],
    policyRevision: "policy-1",
    prerequisiteWorkOrderIds: [],
    state: "approved",
    revision: 1,
    createdAtIso: "2026-12-20T06:00:00.000Z",
    updatedAtIso: "2026-12-20T06:00:00.000Z",
  };
}

/** A lane read that answers one fixed result, for the route's own mapping. */
class FixedLaneRead extends ReadBoardLaneUseCase {
  constructor(private readonly answer: ReadBoardLaneResult) {
    super();
  }

  override async readBoardLane(): Promise<ReadBoardLaneResult> {
    return this.answer;
  }
}

/** A lane read that records the request it received and answers the real read. */
class RecordingLaneRead extends ReadBoardLaneUseCase {
  readonly requests: (ReadBoardLaneRequest | undefined)[] = [];

  constructor(private readonly inner: ReadBoardLaneUseCase) {
    super();
  }

  override async readBoardLane(request?: ReadBoardLaneRequest): Promise<ReadBoardLaneResult> {
    this.requests.push(request);
    return this.inner.readBoardLane(request);
  }
}

describe("GET /v1/board/lane route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/board/lane.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-board-lane-route-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId: "tok-owner", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/board/lane", getHandler);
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
  ): Promise<{ status: number; body: LaneEnvelope; text: string }> {
    const response = await fetch(`${baseUrl}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as LaneEnvelope, text };
  }

  async function seedPlans(): Promise<void> {
    const adapter = new LanePlanRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveLanePlan(planRecord());
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  async function seedWorkOrder(id: string, laneId: string): Promise<void> {
    const adapter = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveWorkOrder(workOrderRecord(id, laneId));
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  it("returns 401 without a valid bearer token", async () => {
    const absentResponse = await fetch(`${baseUrl}/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`);
    const absentText = await absentResponse.text();
    expect(absentResponse.status).toBe(401);
    expect(JSON.parse(absentText)).toEqual({
      error: "Unauthorized: missing Authorization header",
    });

    const denied = await get(`/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`, {
      authorization: "Bearer nope",
    });
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: "Unauthorized: invalid bearer token" });
    expect(denied.text).not.toContain("at ");
  });

  it("serves a planned lane by its full encoded ref", async () => {
    await seedPlans();

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`);
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(typeof answered.body.operationId).toBe("string");
    expect(answered.body.result?.outcome).toBe("read");
    const boardLane = answered.body.result?.boardLane;
    expect(boardLane?.schemaVersion).toBe(2);
    // The lane that was asked for, not its neighbour in the same plan.
    expect(boardLane?.card.key).toBe(FULL_L1);
    expect(boardLane?.card.key).not.toBe(FULL_L2);
    expect(boardLane?.lane.label).toBe("L1");
    expect(Number.isFinite(Date.parse(boardLane?.readAtIso ?? ""))).toBe(true);
  });

  it("serves a work order by its wo: ref", async () => {
    await seedWorkOrder("wo-1", "L1");

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent("wo:wo-1")}`);
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result?.outcome).toBe("read");
    expect(answered.body.result?.boardLane?.card.key).toBe("wo:wo-1");
  });

  it("answers 404 for a lane that is not on the board and does not repeat the ref", async () => {
    await seedPlans();
    const missing = `${PROJECT_ID}/${PLAN_ID}/ZZ`;

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent(missing)}`);
    expect(answered.status).toBe(404);
    expect(answered.body.code).toBe("NOT_FOUND");
    expect(answered.body.result?.outcome).toBe("not-found");
    expect(answered.body.result?.code).toBe("lane-not-on-board");
    expect(typeof answered.body.result?.readAtIso).toBe("string");
    expect(answered.body.result?.sources?.length).toBeGreaterThan(0);
    expect(JSON.stringify(answered.body.result)).not.toContain(missing);
  });

  it("answers 400 for a bad query and does not repeat the value", async () => {
    await seedPlans();
    const badQueries: ReadonlyArray<{
      readonly path: string;
      readonly sent: string | null;
      readonly refusal: string;
    }> = [
      { path: "/v1/board/lane", sent: null, refusal: "invalid-request" },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&ref=${encodeURIComponent(FULL_L2)}`,
        sent: FULL_L1,
        refusal: "invalid-request",
      },
      { path: "/v1/board/lane?ref=a%2F..%2Fb", sent: "a/../b", refusal: "malformed-ref" },
      {
        path: `/v1/board/lane?ref=${"r".repeat(323)}`,
        sent: "r".repeat(323),
        refusal: "malformed-ref",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nodeCap=0`,
        sent: "0",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nodeCap=201`,
        sent: "201",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nodeCap=-1`,
        sent: "-1",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nodeCap=abc`,
        sent: "abc",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&sinceIso=not-a-date`,
        sent: "not-a-date",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&slotBudget=1`,
        sent: "1",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&policy=x`,
        sent: "x",
        refusal: "invalid-request",
      },
      {
        path: `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&projectId=${PROJECT_ID}`,
        sent: PROJECT_ID,
        refusal: "invalid-request",
      },
    ];

    for (const { path, sent, refusal } of badQueries) {
      const refused = await get(path);
      expect(refused.status, path).toBe(400);
      expect(refused.body.code, path).toBe("INVALID_REQUEST");
      expect(refused.body.result?.outcome, path).toBe("refused");
      expect(refused.body.result?.code, path).toBe(refusal);
      // The refusal carries a fixed reason, never the value that was sent.
      if (sent !== null) {
        expect(JSON.stringify(refused.body.result), path).not.toContain(sent);
      }
    }
  });

  it("passes a numeric nodeCap to the read", async () => {
    await seedPlans();
    const recorder = new RecordingLaneRead(workComposition().readBoardLane);
    configureWorkComposition({ ...workComposition(), readBoardLane: recorder });

    const answered = await get(
      `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nodeCap=200`,
    );
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result?.outcome).toBe("read");
    expect(recorder.requests).toHaveLength(1);
    expect(recorder.requests[0]?.nodeCap).toBe(200);
    expect(typeof recorder.requests[0]?.nodeCap).toBe("number");
  });

  it("answers 400 with the full refs for a short label", async () => {
    await seedPlans();
    await seedWorkOrder("wo-1", "L1");

    const refused = await get("/v1/board/lane?ref=L1");
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe("INVALID_REQUEST");
    expect(refused.body.result?.outcome).toBe("refused");
    expect(refused.body.result?.code).toBe("short-label-ref");
    expect(refused.body.result?.candidates).toEqual([FULL_L1, "wo:wo-1"]);
  });

  it("answers 200 and names the source that could not be read", async () => {
    await seedPlans();
    // The lane's own pull request: the forge reading of that repository is
    // part of the lane's closure, so an unread forge store shows up there.
    const links = new LanePlanRepositoryAdapter({ stateDir: tempDir });
    const linked = await links.savePullRequestLink({
      version: 1,
      repository: "acme/app",
      number: 7,
      projectId: PROJECT_ID,
      planId: PLAN_ID,
      laneId: "L1",
      source: "run",
      linkedAtIso: "2026-12-27T10:00:00.000Z",
    });
    expect(linked.outcome).toBe("saved");
    const file = join(tempDir, "forge-observations.json");
    writeFileSync(file, "{ not json");
    configureFleetApiRuntime({ stateDir: tempDir });

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`);
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result?.outcome).toBe("read");
    const readings = (answered.body.result?.boardLane?.sources ?? []).filter(
      (entry) => entry.source === "forge-observation",
    );
    expect(readings).toHaveLength(1);
    expect(readings[0]?.repository).toBe("acme/app");
    expect(readings[0]?.status).toBe("not-read");
    // The read moves nothing: the store is left exactly as it was written.
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("answers 500 when the board itself cannot be derived", async () => {
    configureWorkComposition({
      ...workComposition(),
      readBoardLane: new FixedLaneRead({
        outcome: "refused",
        code: "invalid-board",
        reason: "the board could not be derived",
      }),
    });

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`);
    expect(answered.status).toBe(500);
    expect(answered.body.code).toBe("INTERNAL_ERROR");
    expect(answered.body.result?.outcome).toBe("refused");
    expect(answered.body.result?.code).toBe("invalid-board");
  });

  it("uses the server clock and not a nowIso from the query", async () => {
    await seedPlans();

    const answered = await get(
      `/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}&nowIso=2000-01-01T00%3A00%3A00.000Z`,
    );
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result?.outcome).toBe("read");
    expect(answered.body.result?.boardLane?.readAtIso).not.toBe("2000-01-01T00:00:00.000Z");
    expect(Number.isFinite(Date.parse(answered.body.result?.boardLane?.readAtIso ?? ""))).toBe(true);
  });

  it("answers 501 when the work composition is not configured", async () => {
    configureWorkComposition(null);

    const answered = await get(`/v1/board/lane?ref=${encodeURIComponent(FULL_L1)}`);
    expect(answered.status).toBe(501);
    expect(answered.body.code).toBe("NOT_IMPLEMENTED");
    expect(answered.body.result).toBeNull();
  });
});

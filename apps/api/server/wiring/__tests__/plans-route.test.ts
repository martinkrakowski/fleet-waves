// GET /v1/plans serves the read-only lane plans through the real route
// handler on a loopback server with a temp state dir.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

interface PlanResult {
  outcome: string;
  code?: string;
  reason?: string;
  plans?: LanePlanRecord[];
}

interface PlanEnvelope {
  operationId: string;
  code: string;
  result: PlanResult | null;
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
        scope: "plans route fixture scope",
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

describe("GET /v1/plans route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/plans.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-plans-route-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId: "tok-owner", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/plans", getHandler);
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
  ): Promise<{ status: number; body: PlanEnvelope; text: string }> {
    const response = await fetch(`${baseUrl}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as PlanEnvelope, text };
  }

  async function seedPlans(records: readonly LanePlanRecord[]): Promise<void> {
    const adapter = new LanePlanRepositoryAdapter({ stateDir: tempDir });
    for (const record of records) {
      await adapter.saveLanePlan(record);
    }
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  it("returns 401 without a valid bearer token", async () => {
    const absentResponse = await fetch(`${baseUrl}/v1/plans`);
    const absentText = await absentResponse.text();
    expect(absentResponse.status).toBe(401);
    expect(JSON.parse(absentText)).toEqual({
      error: "Unauthorized: missing Authorization header",
    });

    const denied = await get("/v1/plans", { authorization: "Bearer nope" });
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: "Unauthorized: invalid bearer token" });
    expect(denied.text).not.toContain("at ");
  });

  it("lists plans for an empty state dir and narrows by projectId", async () => {
    const empty = await get("/v1/plans");
    expect(empty.status).toBe(200);
    expect(empty.body.operationId).toEqual(expect.any(String));
    expect(empty.body.code).toBe("OK");
    expect(empty.body.result).toEqual({ outcome: "read", plans: [] });

    const emptyFiltered = await get("/v1/plans?projectId=proj-a");
    expect(emptyFiltered.status).toBe(200);
    expect(emptyFiltered.body.code).toBe("OK");
    expect(emptyFiltered.body.result).toEqual({ outcome: "read", plans: [] });

    await seedPlans([planRecord("proj-a", "plan-a"), planRecord("proj-b", "plan-b")]);

    const all = await get("/v1/plans");
    expect(all.status).toBe(200);
    expect(all.body.code).toBe("OK");
    expect(all.body.result?.outcome).toBe("read");
    expect(all.body.result?.plans?.map((plan) => plan.planId)).toEqual(["plan-a", "plan-b"]);

    const narrowed = await get("/v1/plans?projectId=proj-a");
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.code).toBe("OK");
    expect(narrowed.body.result?.plans?.map((plan) => plan.projectId)).toEqual(["proj-a"]);
    expect(narrowed.body.result?.plans).not.toContainEqual(expect.objectContaining({ projectId: "proj-b" }));
  });

  it("refuses unknown query keys and invalid or repeated projectId", async () => {
    for (const path of [
      "/v1/plans?planId=plan-a",
      "/v1/plans?nowIso=2000-01-01T00:00:00.000Z",
    ]) {
      const unknownKey = await get(path);
      expect(unknownKey.status).toBe(200);
      expect(unknownKey.body.code).toBe("OK");
      expect(unknownKey.body.result).toEqual({
        outcome: "refused",
        code: "invalid-request",
        reason: "only projectId is accepted",
      });
    }

    for (const path of [
      "/v1/plans?projectId=",
      "/v1/plans?projectId=Bad!",
      "/v1/plans?projectId=nope%20x",
      "/v1/plans?projectId=proj-a&projectId=proj-b",
    ]) {
      const invalid = await get(path);
      expect(invalid.status).toBe(200);
      expect(invalid.body.code).toBe("OK");
      expect(invalid.body.result).toEqual({
        outcome: "refused",
        code: "invalid-request",
        reason: "projectId must be a valid project id",
      });
    }
  });

  it("answers not implemented, never an empty list, while the runtime is not configured", async () => {
    configureFleetApiRuntime(null);

    const unconfigured = await get("/v1/plans");

    expect(unconfigured.status).toBe(501);
    expect(unconfigured.body.code).toBe("NOT_IMPLEMENTED");
    expect(unconfigured.body.result).toBeNull();
    expect(unconfigured.text).not.toContain("LanePlanRepository");
  });

  it("answers an error without detail for a malformed plan store and leaves the file as it is", async () => {
    const storePath = join(tempDir, "lane-plans.json");
    const damaged = '{"plans": [ damaged-store-text';
    writeFileSync(storePath, damaged);
    configureFleetApiRuntime({ stateDir: tempDir });
    const filesBefore = readdirSync(tempDir).sort();

    const failed = await get("/v1/plans");

    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe("INTERNAL_ERROR");
    expect(failed.body.result).toBeNull();
    expect(failed.text).not.toContain(tempDir);
    expect(failed.text).not.toContain("damaged-store-text");
    expect(readFileSync(storePath, "utf8")).toBe(damaged);
    expect(readdirSync(tempDir).sort()).toEqual(filesBefore);
  });

  it("writes nothing while it reads", async () => {
    await seedPlans([planRecord("proj-a", "plan-a")]);
    const storePath = join(tempDir, "lane-plans.json");
    const before = readFileSync(storePath, "utf8");
    const filesBefore = readdirSync(tempDir).sort();

    const read = await get("/v1/plans");

    expect(read.body.result?.plans).toHaveLength(1);
    expect(readFileSync(storePath, "utf8")).toBe(before);
    expect(readdirSync(tempDir).sort()).toEqual(filesBefore);
  });

  it("returns 403 for a token without the read scope", async () => {
    configurePresentedTokenResolver(() => ({ tokenId: "tok-other", scopes: ["operate"] }));

    const denied = await get("/v1/plans");

    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain("plans\":");
  });
});

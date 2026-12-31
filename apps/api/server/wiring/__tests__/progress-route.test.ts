// GET /v1/progress serves the read-only feature-progress view through the
// real route handler on a loopback server with a temp state dir.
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
import { configureWorkComposition, type WorkComposition } from "../work/composition.js";

const VALID_TOKEN = "d".repeat(32);

interface FeatureSetRow {
  featureSetId: string | null;
  title: string;
  status: string;
  planIds: string[];
}

interface ProgressResult {
  outcome: string;
  reason?: string;
  progress?: {
    schemaVersion: number;
    readAtIso: string;
    complete: boolean;
    featureSets: FeatureSetRow[];
  };
}

interface ProgressEnvelope {
  operationId: string;
  code: string;
  result: ProgressResult | null;
}

function planRecord(
  projectId: string,
  planId: string,
  featureSetId: string,
): LanePlanRecord {
  return {
    version: 1,
    projectId,
    planId,
    revision: 1,
    digest: "a".repeat(64),
    doc: `${planId}.md`,
    featureSet: { id: featureSetId, title: `Title ${featureSetId}` },
    lanes: [
      {
        laneId: "L1",
        aliases: [],
        scope: "progress route fixture scope",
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

describe("GET /v1/progress route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  /** The route's documented bound on the raw query, in bytes. */
  const ROUTE_MAX_RAW_QUERY_BYTES = 14 * 1024;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/progress.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-progress-route-"));
    setActiveApiToken(VALID_TOKEN);
    configurePresentedTokenResolver(() => ({ tokenId: "tok-owner", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/progress", getHandler);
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

  async function get(path: string): Promise<{ status: number; body: ProgressEnvelope; text: string }> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as ProgressEnvelope, text };
  }

  async function seedPlans(records: readonly LanePlanRecord[]): Promise<void> {
    const adapter = new LanePlanRepositoryAdapter({ stateDir: tempDir });
    for (const record of records) {
      await adapter.saveLanePlan(record);
    }
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  it("serves feature progress from GET /v1/progress with a valid envelope", async () => {
    await seedPlans([
      planRecord("project-a", "plan-a", "alpha"),
      planRecord("project-b", "plan-b", "beta"),
    ]);

    const single = await get(
      "/v1/progress?projectIds=project-a&nowIso=2000-01-01T00:00:00.000Z",
    );
    expect(single.status).toBe(200);
    expect(single.body.code).toBe("OK");
    expect(typeof single.body.operationId).toBe("string");
    expect(single.body.result?.outcome).toBe("read");
    const singleProgress = single.body.result?.progress;
    expect(singleProgress?.schemaVersion).toBe(1);
    expect(Number.isFinite(Date.parse(singleProgress?.readAtIso ?? ""))).toBe(true);
    expect(singleProgress?.readAtIso).not.toBe("2000-01-01T00:00:00.000Z");
    expect(singleProgress?.featureSets.map((row) => row.planIds)).toEqual([
      ["project-a/plan-a"],
    ]);

    const repeated = await get("/v1/progress?projectIds=project-a&projectIds=project-b");
    expect(repeated.status).toBe(200);
    expect(repeated.body.code).toBe("OK");
    expect(repeated.body.result?.outcome).toBe("read");
    const repeatedPlanIds = repeated.body.result?.progress?.featureSets
      .flatMap((row) => row.planIds)
      .sort();
    expect(repeatedPlanIds).toEqual(["project-a/plan-a", "project-b/plan-b"]);

    const absent = await get("/v1/progress");
    expect(absent.status).toBe(200);
    expect(absent.body.code).toBe("OK");
    expect(absent.body.result?.outcome).toBe("read");
    expect(absent.body.result?.progress?.featureSets).toEqual([]);
  });

  it("refuses a raw query over the byte bound before it is parsed", async () => {
    await seedPlans([]);

    const prefix = "projectIds=";
    const overBound = `${prefix}${"x".repeat(ROUTE_MAX_RAW_QUERY_BYTES + 1 - prefix.length)}`;
    expect(Buffer.byteLength(overBound, "utf8")).toBe(ROUTE_MAX_RAW_QUERY_BYTES + 1);
    const refused = await get(`/v1/progress?${overBound}`);
    expect(refused.status).toBe(413);
    expect(refused.body.code).toBe("BAD_REQUEST");
    expect(refused.body.result).toBeNull();
    expect(typeof refused.body.operationId).toBe("string");
    expect(refused.text).not.toContain("x".repeat(64));

    const atBound = `${prefix}${"x".repeat(ROUTE_MAX_RAW_QUERY_BYTES - prefix.length)}`;
    expect(Buffer.byteLength(atBound, "utf8")).toBe(ROUTE_MAX_RAW_QUERY_BYTES);
    const answered = await get(`/v1/progress?${atBound}`);
    expect(answered.status).toBe(200);
    expect(answered.body.code).toBe("OK");
    expect(answered.body.result).toEqual({
      outcome: "rejected",
      reason: "invalid-request",
    });
  });

  it("returns typed refusal or error envelope on invalid query parameters or unconfigured state", async () => {
    await seedPlans([]);

    for (const path of [
      "/v1/progress?projectIds=Bad!",
      "/v1/progress?projectIds=__proto__",
      "/v1/progress?projectIds=project-a&unknown=1",
      "/v1/progress?projectIds=project-a&constructor=x",
      "/v1/progress?projectIds=project-a&__proto__=x",
      "/v1/progress?projectIds=project-a&prototype=x",
      "/v1/progress?projectIds=project-a&projectIds=bad%20id",
    ]) {
      const refused = await get(path);
      expect(refused.status).toBe(200);
      expect(refused.body.code).toBe("OK");
      expect(typeof refused.body.operationId).toBe("string");
      expect(refused.body.result).toEqual({
        outcome: "rejected",
        reason: "invalid-request",
      });
      expect(refused.text).not.toContain("at ");
    }

    configureFleetApiRuntime(null);
    const unconfigured = await get("/v1/progress?projectIds=project-a");
    expect(unconfigured.status).toBe(501);
    expect(unconfigured.body.code).toBe("NOT_IMPLEMENTED");
    expect(unconfigured.body.result).toBeNull();
    expect(typeof unconfigured.body.operationId).toBe("string");
    expect(unconfigured.text).not.toContain("Not implemented");

    await seedPlans([]);
    const throwing = {
      registerWorkOrder: {},
      readFeatureProgress: {
        readFeatureProgress: async () => {
          throw new Error("fixture failure with /tmp/secret-progress-path");
        },
      },
    } as unknown as WorkComposition;
    configureWorkComposition(throwing);
    const failed = await get("/v1/progress?projectIds=project-a");
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe("INTERNAL_ERROR");
    expect(failed.body.result).toBeNull();
    expect(failed.text).not.toContain("fixture failure");
    expect(failed.text).not.toContain("/tmp/secret-progress-path");
  });
});

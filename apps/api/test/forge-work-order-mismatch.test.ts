import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as h3 from "h3";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttemptRepositoryAdapter,
  ExecutionJournalAdapter,
  WorkOrderRepositoryAdapter,
  type AttemptRecord,
  type WorkOrderRecord,
} from "@fleet/work-execution";
import { configureWorkComposition } from "../server/wiring/work/composition.js";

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

const HEAD = "1".repeat(40);

function workOrder(id: string): WorkOrderRecord {
  return {
    id,
    projectId: "proj-1",
    taskId: `task-${id}`,
    laneId: "lane-1",
    repository: "git@example.org:acme/app.git",
    baseCommit: "abc123",
    ownedPaths: ["packages/app-a/**"],
    policyRevision: "policy-7",
    prerequisiteWorkOrderIds: [],
    state: "approved",
    revision: 1,
    createdAtIso: "2026-11-21T08:00:00.000Z",
    updatedAtIso: "2026-11-21T08:00:00.000Z",
  };
}

const ATTEMPT: AttemptRecord = {
  id: "att-1",
  workOrderId: "wo-1",
  kind: "initial",
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: "/tmp/worktree",
  baseCommit: "abc123",
  state: "collected",
  outcome: "done",
  briefDigest: "digest-1",
  briefPackagePath: ".lane/brief.md",
  sessionId: null,
  completionReceipt: null,
  artifacts: {
    headCommit: HEAD,
    commitsSinceBase: [HEAD],
    collectedArtifactPaths: [],
    notes: "present",
  },
  runner: null,
  createdAtIso: "2026-10-15T00:00:00.000Z",
  updatedAtIso: "2026-10-15T00:00:00.000Z",
};

describe("POST /v1/forge attempt and work order pairing", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let forgePostHandler: EventHandler;

  beforeAll(async () => {
    forgePostHandler = (await import("../server/routes/v1/forge/index.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-forge-pair-"));
    configureWorkComposition({ stateDir: tempDir });
    const app = createApp();
    const router = createRouter();
    router.post("/v1/forge", eventHandler((event) => forgePostHandler(event)));
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    configureWorkComposition(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("answers OK with the mismatch refusal and journals nothing when the named work order is not the attempt's", async () => {
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(workOrder("wo-1"));
    await new WorkOrderRepositoryAdapter({ stateDir: tempDir }).saveWorkOrder(workOrder("wo-2"));
    await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(ATTEMPT);

    const response = await fetch(`${baseUrl}/v1/forge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actionId: "act-1",
        attemptId: "att-1",
        workOrderId: "wo-2",
        kind: "push-and-open-pr",
        expectedHeadSha: HEAD,
        authorizationGrantId: "grant-1",
      }),
    });
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      code: "OK",
      result: { outcome: "refused", reason: "attempt-work-order-mismatch" },
    });
    const journal = new ExecutionJournalAdapter({ stateDir: tempDir, readOnly: true });
    expect(await journal.listJournalEntriesForAttempt("att-1")).toEqual([]);
  });
});

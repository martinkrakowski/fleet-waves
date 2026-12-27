import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureFleetApiRuntime } from "../runtime.js";
import { getOperatorComposition } from "../operator/composition.js";

const STORE = "orchestrator-requests.json";
const REQUEST_ID = "01JB0000000000000000000000";
const OTHER_REQUEST_ID = "01JB0000000000000000000001";
const PROJECT = "example-project";
const WORK_ORDER = "work-order-example-1";
const SESSION = "session-example-1";
const REQUESTED_BY = { via: "web", sessionId: SESSION };

/** The body a caller posts to open a request: an id, a kind, a project and its one target id. */
function createBody(): Record<string, unknown> {
  return {
    requestId: REQUEST_ID,
    kind: "start-lane-run",
    projectId: PROJECT,
    target: { workOrderId: WORK_ORDER },
  };
}

/** One stored request in the store's own file shape. */
function storedRecord(requestId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    requestId,
    revision: 1,
    kind: "start-lane-run",
    projectId: PROJECT,
    target: { workOrderId: WORK_ORDER },
    requestedBy: { via: "web", sessionId: SESSION },
    createdAtIso: "2026-10-01T08:00:00.000Z",
    expiresAtIso: "2026-10-01T08:30:00.000Z",
    updatedAtIso: "2026-10-01T08:00:00.000Z",
    state: "queued",
    fence: 0,
    claimCount: 0,
    claim: null,
    deferredUntilIso: null,
    reason: null,
    linked: null,
  };
}

/** The stored file's own records, read as plain data. */
function storedRecords(stateDir: string): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(join(stateDir, STORE), "utf8")) as Array<Record<string, unknown>>;
}

describe("the writable orchestrator request member", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-request-writes-")));
  });

  afterEach(() => {
    configureFleetApiRuntime(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("stores a created request through the writable member", async () => {
    configureFleetApiRuntime({ stateDir: tempDir });
    const composition = getOperatorComposition();

    const created = await composition.orchestratorRequestWrites.create(createBody(), REQUESTED_BY);

    expect(created.outcome).toBe("created");
    if (created.outcome === "created") {
      expect(created.request.requestId).toBe(REQUEST_ID);
      expect(created.request.state).toBe("queued");
      expect(created.request.revision).toBe(1);
    }
    const records = storedRecords(tempDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ requestId: REQUEST_ID, state: "queued", revision: 1 });
    const read = await composition.orchestratorRequests.get(REQUEST_ID);
    expect(read.outcome).toBe("found");
  });

  it("keeps the request reads on a read-only store", async () => {
    const storePath = join(tempDir, STORE);
    writeFileSync(storePath, JSON.stringify([storedRecord(OTHER_REQUEST_ID)]));
    configureFleetApiRuntime({ stateDir: tempDir });
    const composition = getOperatorComposition();
    const before = readFileSync(storePath, "utf8");
    const filesBefore = readdirSync(tempDir).sort();

    const listed = await composition.orchestratorRequests.list();
    expect(listed.outcome).toBe("ok");
    if (listed.outcome === "ok") {
      expect(listed.requests.map((request) => request.requestId)).toEqual([OTHER_REQUEST_ID]);
    }

    const refused = await composition.orchestratorRequests.create(createBody(), REQUESTED_BY);
    expect(refused.outcome).toBe("refused");
    if (refused.outcome === "refused") {
      expect(refused.code).toBe("read-only");
    }
    expect(readFileSync(storePath, "utf8")).toBe(before);
    expect(readdirSync(tempDir).sort()).toEqual(filesBefore);
  });

  it("refuses request writes while the API is unconfigured", async () => {
    configureFleetApiRuntime(null);
    const composition = getOperatorComposition();

    await expect(
      composition.orchestratorRequestWrites.create(createBody(), REQUESTED_BY),
    ).rejects.toThrow("Not implemented: OrchestratorRequests");
    await expect(
      composition.orchestratorRequestWrites.cancel(REQUEST_ID, { expectedRevision: 1 }),
    ).rejects.toThrow("Not implemented: OrchestratorRequests");
    await expect(composition.orchestratorRequests.list()).rejects.toThrow(
      "Not implemented: OrchestratorRequests",
    );
  });
});

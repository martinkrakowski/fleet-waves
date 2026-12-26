import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import securityMiddleware from "../server/middleware/security.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configureWorkComposition } from "../server/wiring/work/composition.js";

const VALID_TOKEN = "a".repeat(32);
const SECRET_REPOSITORY = "acme/secret-repo";
const SECRET_PATH = "/srv/private/owned/file.ts";

function record(id: string, projectId: string, state: string, updatedAtIso: string): object {
  return {
    id,
    projectId,
    taskId: "task-1",
    laneId: "lane-1",
    repository: SECRET_REPOSITORY,
    baseCommit: "b".repeat(40),
    ownedPaths: [SECRET_PATH],
    policyRevision: "policy-1",
    prerequisiteWorkOrderIds: [],
    state,
    revision: 1,
    createdAtIso: "2026-10-01T08:00:00.000Z",
    updatedAtIso,
  };
}

const RECORDS = [
  record("wo-1", "proj-a", "approved", "2026-10-01T08:00:00.000Z"),
  record("wo-2", "proj-a", "approved", "2026-10-03T08:00:00.000Z"),
  record("wo-3", "proj-b", "approved", "2026-10-02T08:00:00.000Z"),
];

describe("GET /v1/work-orders", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let handler: EventHandler;

  beforeAll(async () => {
    handler = (await import("../server/routes/v1/work-orders/index.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-work-orders-list-"));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
    delete process.env.FLEET_STATE_DIR;
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/work-orders", eventHandler((event) => handler(event)));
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
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
  });

  function configureApi(): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  function seed(text: string = JSON.stringify(RECORDS)): void {
    writeFileSync(join(tempDir, "work-orders.json"), text);
  }

  async function get(query = ""): Promise<Response> {
    return fetch(`${baseUrl}/v1/work-orders${query}`, {
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
  }

  it("maps each outcome to a status", async () => {
    // Unconfigured: 501.
    const unconfigured = await fetch(`${baseUrl}/v1/work-orders`);
    expect(unconfigured.status).toBe(501);
    expect((await unconfigured.json()).code).toBe("NOT_IMPLEMENTED");

    configureApi();
    seed();
    // Listed: 200, newest update first.
    const listed = await get();
    expect(listed.status).toBe(200);
    const body = await listed.json();
    expect(body.code).toBe("OK");
    expect(body.result.workOrders.map((v: { id: string }) => v.id)).toEqual(["wo-2", "wo-3", "wo-1"]);
    expect(body.result.total).toBe(3);

    // Filters and limit narrow the answer.
    const narrowed = await (await get("?projectId=proj-a&limit=1")).json();
    expect(narrowed.result.workOrders.map((v: { id: string }) => v.id)).toEqual(["wo-2"]);
    expect(narrowed.result.truncated).toBe(true);

    // Rejected: 400 for an unknown key, a repeated key and a bad value.
    for (const query of ["?unknown=1", "?limit=1&limit=2", "?limit=0", "?limit=501", "?state=nope", "?projectId=a&projectId=b"]) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      const refused = await res.json();
      expect(refused.code, query).toBe("INVALID_REQUEST");
      expect(refused.result.outcome, query).toBe("rejected");
    }

    // Unknown: 503 when the store cannot be read.
    seed("{ not valid json");
    const unknown = await get();
    expect(unknown.status).toBe(503);
    const unknownBody = await unknown.json();
    expect(unknownBody.code).toBe("STORE_UNAVAILABLE");
    expect(unknownBody.result).toEqual({ outcome: "unknown", reason: "store-unreadable" });
  });

  it("refuses every query name it does not know", async () => {
    configureApi();
    seed();
    const queries = [
      "?nowIso=2026-10-01T00:00:00.000Z",
      "?__proto__=x",
      "?constructor=x",
      "?prototype=x",
      "?%5F_proto__=x",
      "?LIMIT=1",
      "?limit=1&nowIso=x",
    ];
    for (const query of queries) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      const refused = await res.json();
      expect(refused.code, query).toBe("INVALID_REQUEST");
      expect(refused.result, query).toEqual({ outcome: "rejected", reason: "invalid-request" });
    }
  });

  it("answers 501 before it looks at the query when it is not configured", async () => {
    const res = await get("?nowIso=x&__proto__=x");
    expect(res.status).toBe(501);
    expect((await res.json()).code).toBe("NOT_IMPLEMENTED");
  });

  it("writes nothing for a corrupt store", async () => {
    configureApi();
    const corrupt = "{ not valid json";
    seed(corrupt);
    const before = readdirSync(tempDir).sort();
    const res = await get();
    expect(res.status).toBe(503);
    expect(readdirSync(tempDir).sort()).toEqual(before);
    expect(readFileSync(join(tempDir, "work-orders.json"), "utf8")).toBe(corrupt);
    expect(existsSync(join(tempDir, "work-orders.json.lock"))).toBe(false);
  });

  it("returns no paths", async () => {
    configureApi();
    seed();
    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_PATH);
    expect(text).not.toContain(SECRET_REPOSITORY);
    expect(text).not.toContain("ownedPaths");
    expect(text).not.toContain("repository");
    expect(text).not.toContain("baseCommit");
    const view = JSON.parse(text).result.workOrders[0] as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(
      ["createdAtIso", "id", "laneId", "projectId", "revision", "risk", "state", "taskId", "updatedAtIso"],
    );
  });

  it("refuses an unauthenticated request when configured", async () => {
    configureApi();
    const res = await fetch(`${baseUrl}/v1/work-orders`);
    expect(res.status).toBe(401);
  });
});

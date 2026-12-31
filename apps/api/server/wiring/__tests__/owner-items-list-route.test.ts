// GET /v1/owner-items serves the read-only owner item list through the real
// route handler on a loopback server with a temp state dir.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { OwnerItem, OwnerItemRepositoryAdapter } from "@fleet/operator-coordination";

import securityMiddleware from "../../middleware/security.js";
import { setActiveApiToken } from "../token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configurePresentedTokenResolver } from "../presented-token.js";

const VALID_TOKEN = "e".repeat(32);

interface OwnerItemEntry {
  item: { itemId: string; projectId: string; state: string };
  revision: number;
}

interface OwnerItemsResult {
  outcome: string;
  code?: string;
  reason?: string;
  items?: OwnerItemEntry[];
  truncated?: boolean;
}

interface OwnerItemsEnvelope {
  operationId: string;
  code: string;
  result: OwnerItemsResult | null;
}

describe("GET /v1/owner-items route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/owner-items/index.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-owner-items-list-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId: "tok-reader", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/owner-items", getHandler);
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
  });

  async function get(
    path: string,
    headers: Record<string, string> = { authorization: `Bearer ${VALID_TOKEN}` },
  ): Promise<{ status: number; body: OwnerItemsEnvelope; text: string }> {
    const response = await fetch(`${baseUrl}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as OwnerItemsEnvelope, text };
  }

  async function seedItem(
    itemId: string,
    projectId: string,
    kind: "other" | "secret",
    closed: boolean,
  ): Promise<void> {
    const opened = OwnerItem.open(
      {
        itemId,
        projectId,
        kind,
        subject: "fixture owner item",
        refs: [],
        blocks: [],
        createdBy: "fixture-owner",
      },
      new Date(Date.now() - 60_000).toISOString(),
    );
    expect(opened.success).toBe(true);
    if (!opened.success) {
      return;
    }
    let record = opened.value.toRecord();
    if (closed) {
      const done = opened.value.markDone({ via: "web", by: "fixture-owner", atIso: new Date().toISOString() });
      expect(done.success).toBe(true);
      if (!done.success) {
        return;
      }
      record = done.value.toRecord();
    }
    const adapter = new OwnerItemRepositoryAdapter({ stateDir: tempDir });
    await adapter.save(record, 0);
  }

  it("returns 401 without a valid bearer token", async () => {
    const absent = await fetch(`${baseUrl}/v1/owner-items`);
    const absentText = await absent.text();
    expect(absent.status).toBe(401);
    expect(JSON.parse(absentText)).toEqual({
      error: "Unauthorized: missing Authorization header",
    });

    const denied = await get("/v1/owner-items", { authorization: "Bearer nope" });
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: "Unauthorized: invalid bearer token" });
    expect(denied.text).not.toContain("at ");
  });

  it("lists owner items for an empty state dir and filters by projectId and state", async () => {
    const empty = await get("/v1/owner-items");
    expect(empty.status).toBe(200);
    expect(empty.body.code).toBe("OK");
    expect(typeof empty.body.operationId).toBe("string");
    expect(empty.body.result).toEqual({ outcome: "listed", items: [], truncated: false });

    await seedItem("oi-a-open", "proj-a", "other", false);
    await seedItem("oi-a-closed", "proj-a", "secret", true);
    await seedItem("oi-b-open", "proj-b", "other", false);

    const all = await get("/v1/owner-items");
    expect(all.status).toBe(200);
    expect(all.body.code).toBe("OK");
    expect(all.body.result?.outcome).toBe("listed");
    expect(all.body.result?.truncated).toBe(false);
    expect(all.body.result?.items?.map((entry) => entry.item.itemId).sort()).toEqual([
      "oi-a-closed",
      "oi-a-open",
      "oi-b-open",
    ]);

    const filtered = await get("/v1/owner-items?projectId=proj-a&state=open");
    expect(filtered.status).toBe(200);
    expect(filtered.body.code).toBe("OK");
    expect(filtered.body.result?.outcome).toBe("listed");
    expect(filtered.body.result?.items?.map((entry) => entry.item.itemId)).toEqual(["oi-a-open"]);
    expect(filtered.body.result?.items?.[0]?.item.projectId).toBe("proj-a");
    expect(filtered.body.result?.items?.[0]?.item.state).toBe("open");
  });

  it("refuses unknown query keys and invalid state or kind through ListOwnerItemsUseCase", async () => {
    await seedItem("oi-a-open", "proj-a", "other", false);

    for (const path of [
      "/v1/owner-items?unknownKey=1",
      "/v1/owner-items?state=not-a-state",
      "/v1/owner-items?kind=not-a-kind",
      "/v1/owner-items?projectId=",
      "/v1/owner-items?leftSinceIso=not-a-date&state=closed",
    ]) {
      const refused = await get(path);
      expect(refused.status).toBe(200);
      expect(refused.body.code).toBe("OK");
      expect(typeof refused.body.operationId).toBe("string");
      expect(refused.body.result?.outcome).toBe("refused");
      expect(refused.body.result?.code).toBe("request");
      expect(typeof refused.body.result?.reason).toBe("string");
      expect(refused.body.result?.items).toBeUndefined();
    }
  });

  it("answers not implemented while the runtime is not configured", async () => {
    configureFleetApiRuntime(null);
    const res = await get("/v1/owner-items");
    expect(res.status).toBe(501);
    expect(res.body.code).toBe("NOT_IMPLEMENTED");
    expect(res.body.result).toBeNull();
    expect(typeof res.body.operationId).toBe("string");
    expect(res.text).not.toContain("Not implemented");
  });

  it("never answers an empty list for a damaged owner item store, and leaves the file as it is", async () => {
    const storeFile = join(tempDir, "owner-items.json");
    const damaged = "{ this is not owner item json";
    writeFileSync(storeFile, damaged, "utf8");

    const res = await get("/v1/owner-items");
    expect(res.status).toBe(200);
    expect(res.body.code).toBe("OK");
    expect(typeof res.body.operationId).toBe("string");
    expect(res.body.result?.outcome).toBe("unknown");
    expect(typeof res.body.result?.reason).toBe("string");
    expect(res.body.result?.items).toBeUndefined();

    expect(readFileSync(storeFile, "utf8")).toBe(damaged);
    // The writable store would set a copy aside in a folder of its own: nothing may appear beside the file.
    expect(readdirSync(tempDir, { recursive: true })).toEqual(["owner-items.json"]);
  });

  it("returns 403 for a token without the read scope", async () => {
    configurePresentedTokenResolver(() => ({ tokenId: "tok-operate", scopes: ["operate"] }));
    const res = await get("/v1/owner-items");
    expect(res.status).toBe(403);
    expect(res.text).toContain("Forbidden");
    expect(res.body).not.toHaveProperty("result");
  });
});

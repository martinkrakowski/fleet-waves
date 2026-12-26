// The open-stream caps of GET /v1/attempts/:id/tail, through the security
// middleware and the real route handler on a loopback server.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AttemptRepositoryAdapter } from "@fleet/work-execution";

import securityMiddleware from "../../middleware/security";
import tailGet from "../../routes/v1/attempts/[id]/tail.get";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { configureFleetApiRuntime } from "../runtime";
import {
  openTailStreamCount,
  openTailStreamCountForToken,
  setTailStreamMaxOpenForTests,
  setTailStreamMaxOpenPerTokenForTests,
  TAIL_STREAM_MAX_OPEN,
  TAIL_STREAM_MAX_OPEN_PER_TOKEN,
} from "../tail/tail-stream";
import { setActiveApiToken } from "../token";

const TOKEN = "a".repeat(32);
const createdDirs = new Set<string>();
const openRequests = new Set<AbortController>();
let apiBaseUrl = "";
let apiServer: Server;
let stateDir = "";

beforeAll(async () => {
  const app = createApp();
  app.use(securityMiddleware);
  const router = createRouter();
  router.get("/v1/attempts/:id/tail", tailGet);
  app.use(router.handler);
  apiServer = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", () => resolve()));
  const address = apiServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  apiBaseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  apiServer.closeAllConnections();
  await new Promise<void>((resolve) => apiServer.close(() => resolve()));
});

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "fleet-tail-cap-"));
  createdDirs.add(stateDir);
  setActiveApiToken(TOKEN);
  configureFleetApiRuntime({ stateDir });
});

afterEach(async () => {
  for (const controller of openRequests) controller.abort();
  openRequests.clear();
  await vi.waitFor(() => expect(openTailStreamCount()).toBe(0));
  setTailStreamMaxOpenForTests(TAIL_STREAM_MAX_OPEN);
  setTailStreamMaxOpenPerTokenForTests(TAIL_STREAM_MAX_OPEN_PER_TOKEN);
  configurePresentedTokenResolver(null);
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  await Promise.all([...createdDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  createdDirs.clear();
});

async function seed(): Promise<void> {
  await new AttemptRepositoryAdapter({ stateDir }).saveAttempt({
    id: "att-1",
    workOrderId: "wo-1",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: join(stateDir, "lane"),
    baseCommit: "0".repeat(40),
    state: "running",
    revision: 1,
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: "opencode",
      remotePort: 4166,
      host: null,
      agent: "lane",
      model: "example/model",
      variant: null,
    },
    createdAtIso: "2026-10-20T09:00:00.000Z",
    updatedAtIso: "2026-10-20T09:30:00.000Z",
  });
}

/** Opens one stream as `tokenId` and returns the response once its headers are in. */
function open(tokenId: string): { response: Promise<Response>; leave: () => void } {
  configurePresentedTokenResolver((event) => ({
    tokenId: String(event.node.req.headers["x-test-token-id"]),
    scopes: ["tail"],
  }));
  const controller = new AbortController();
  openRequests.add(controller);
  const response = fetch(`${apiBaseUrl}/v1/attempts/att-1/tail`, {
    headers: { authorization: `Bearer ${TOKEN}`, "x-test-token-id": tokenId },
    signal: controller.signal,
  });
  return { response, leave: () => controller.abort() };
}

async function status(tokenId: string): Promise<number> {
  return (await open(tokenId).response).status;
}

async function expectTooMany(tokenId: string): Promise<void> {
  const response = await open(tokenId).response;
  expect(response.status).toBe(503);
  expect(((await response.json()) as { code: string }).code).toBe("TOO_MANY_STREAMS");
}

describe("GET /v1/attempts/:id/tail open-stream caps", () => {
  it("refuses a token at the per-token stream cap while allowing another token", async () => {
    await seed();
    setTailStreamMaxOpenPerTokenForTests(2);
    const first = open("token-a");
    expect((await first.response).status).toBe(200);
    expect(await status("token-a")).toBe(200);
    await expectTooMany("token-a");
    expect(await status("token-b")).toBe(200);

    first.leave();
    await vi.waitFor(() => expect(openTailStreamCountForToken("token-a")).toBe(1));
    expect(await status("token-a")).toBe(200);
  });

  it("holds the per-token cap for requests that arrive together", async () => {
    await seed();
    setTailStreamMaxOpenPerTokenForTests(1);
    const statuses = await Promise.all([1, 2, 3].map(() => status("token-a")));
    expect(statuses.sort()).toEqual([200, 503, 503]);
  });

  it("refuses a new stream when the global cap is full across distinct tokens", async () => {
    await seed();
    setTailStreamMaxOpenForTests(2);
    expect(await status("token-a")).toBe(200);
    expect(await status("token-b")).toBe(200);
    expect(openTailStreamCountForToken("token-c")).toBe(0);
    await expectTooMany("token-c");
  });
});

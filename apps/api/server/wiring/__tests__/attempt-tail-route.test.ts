// GET /v1/attempts/:id/tail through the security middleware and the real route
// handler, on a loopback server with a temp state dir.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AttemptRepositoryAdapter,
  ExecutionJournalAdapter,
  type LaneSessionEventPort,
} from "@fleet/work-execution";

import securityMiddleware from "../../middleware/security";
import tailGet from "../../routes/v1/attempts/[id]/tail.get";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { requiredScope } from "../route-scopes.js";
import { configureFleetApiRuntime } from "../runtime";
import {
  openTailStreamCount,
  setTailStreamMaxOpenForTests,
  TAIL_STREAM_MAX_OPEN,
  TAIL_STREAM_POLL_MS,
} from "../tail/tail-stream";
import { setActiveApiToken } from "../token";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
  type WorkComposition,
} from "../work/composition";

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
  stateDir = await mkdtemp(join(tmpdir(), "fleet-attempt-tail-route-"));
  createdDirs.add(stateDir);
  setActiveApiToken(TOKEN);
  configureFleetApiRuntime({ stateDir });
});

afterEach(async () => {
  for (const controller of openRequests) controller.abort();
  openRequests.clear();
  await vi.waitFor(() => expect(openTailStreamCount()).toBe(0));
  setTailStreamMaxOpenForTests(TAIL_STREAM_MAX_OPEN);
  configurePresentedTokenResolver(null);
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  await Promise.all([...createdDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  createdDirs.clear();
});

async function seed(details: readonly (string | null)[]): Promise<void> {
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
  const journal = new ExecutionJournalAdapter({ stateDir });
  for (const [index, detail] of details.entries()) {
    await journal.appendJournalEntry({
      id: `j-${index + 1}`,
      attemptId: "att-1",
      workOrderId: "wo-1",
      action: "dispatch",
      baseCommit: "0".repeat(40),
      recordedAtIso: `2026-10-20T09:0${index}:00.000Z`,
      status: "completed",
      sessionId: null,
      detail,
    });
  }
}

function compose(extra: Partial<WorkComposition>): void {
  configureWorkComposition({ ...createConfiguredWorkComposition({ stateDir }), ...extra });
}

function fullContent(): void {
  compose({ installation: { policy: { liveTail: { content: "full" } } } as never });
}

function get(path: string): Promise<Response> {
  const controller = new AbortController();
  openRequests.add(controller);
  return fetch(`${apiBaseUrl}${path}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: controller.signal,
  });
}

/** The first `want` non-empty lines of a stream, as text. */
async function readLines(response: Response, want: number): Promise<string[]> {
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let lines: string[] = [];
  while (lines.length < want) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    lines = text.split("\n").slice(0, -1).filter((line) => line !== "");
  }
  reader.releaseLock();
  return lines;
}

type Line = Record<string, unknown>;
const parsed = (lines: readonly string[]): Line[] => lines.map((line) => JSON.parse(line) as Line);

async function expectRefusal(path: string, status: number, code?: string): Promise<void> {
  const response = await get(path);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  if (code !== undefined) {
    expect(((await response.json()) as { code: string }).code).toBe(code);
  }
}

const UNAVAILABLE = { control: "unavailable", reason: "session-events-unavailable" };

describe("GET /v1/attempts/:id/tail", () => {
  it("refuses before streaming with the matching status", async () => {
    await seed([null]);
    await expectRefusal("/v1/attempts/%00/tail", 400);
    await expectRefusal("/v1/attempts/att-none/tail", 404, "NOT_FOUND");

    setTailStreamMaxOpenForTests(0);
    await expectRefusal("/v1/attempts/att-1/tail", 503, "TOO_MANY_STREAMS");
    // The cap is decided before the attempt is looked up.
    await expectRefusal("/v1/attempts/att-none/tail", 503, "TOO_MANY_STREAMS");
    setTailStreamMaxOpenForTests(TAIL_STREAM_MAX_OPEN);

    configureWorkComposition(null);
    await expectRefusal("/v1/attempts/att-1/tail", 501, "NOT_IMPLEMENTED");

    configureFleetApiRuntime(null);
    compose({});
    await expectRefusal("/v1/attempts/att-1/tail", 501, "NOT_IMPLEMENTED");

    configureFleetApiRuntime({ stateDir });
    await writeFile(join(stateDir, "attempts.json"), "{ not json");
    await expectRefusal("/v1/attempts/att-1/tail", 503, "STORE_UNAVAILABLE");
  });

  it("holds the stream cap for requests that arrive together", async () => {
    await seed([null]);
    setTailStreamMaxOpenForTests(1);
    const responses = await Promise.all([1, 2, 3].map(() => get("/v1/attempts/att-1/tail")));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 503, 503]);
  });

  it("maps the attempt tail route to the tail scope", async () => {
    await seed([null]);
    expect(requiredScope("GET", "/v1/attempts/att-1/tail")).toBe("tail");
    configurePresentedTokenResolver(() => ({ tokenId: "t-read", scopes: ["read"] }));
    expect((await get("/v1/attempts/att-1/tail")).status).toBe(403);
    configurePresentedTokenResolver(() => ({ tokenId: "t-tail", scopes: ["tail"] }));
    expect((await get("/v1/attempts/att-1/tail")).status).toBe(200);
  });

  it("streams the journal when no session port is composed", async () => {
    await seed([null, null]);
    const response = await get("/v1/attempts/att-1/tail");
    expect(response.headers.get("content-type")?.startsWith("application/x-ndjson")).toBe(true);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const [first, ...events] = parsed(await readLines(response, 3));
    expect(first).toEqual(UNAVAILABLE);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
  });

  it("starts after a given cursor and from the start for a repeated one", async () => {
    await seed([null, null]);
    const after = await readLines(await get("/v1/attempts/att-1/tail?after=conductor:1"), 2);
    expect(parsed(after).map((line) => line.seq)).toEqual([undefined, 2]);
    const repeated = await readLines(
      await get("/v1/attempts/att-1/tail?after=conductor:1&after=conductor:1"),
      3,
    );
    expect(parsed(repeated).map((line) => line.seq)).toEqual([undefined, 1, 2]);
  });

  it("streams events from a composed session port and reports the restarted source", async () => {
    await seed([null]);
    const laneSessionEvents: LaneSessionEventPort = {
      readEvents: async () => ({
        outcome: "read",
        cursor: "runner:1",
        events: [
          {
            schemaVersion: 1,
            source: { attemptId: "att-1", kind: "runner" },
            seq: 1,
            at: "2026-10-20T09:05:00.000Z",
            kind: "status",
            summary: { tool: "step" },
            redaction: "none",
          },
        ],
      }),
    };
    compose({ laneSessionEvents });
    const lines = parsed(await readLines(await get("/v1/attempts/att-1/tail?after=conductor:0"), 3));
    expect(lines[0]).toEqual({ control: "gap", reason: "other-source-restarted" });
    expect(lines.slice(1).map((line) => (line.source as Line).kind)).toEqual(["conductor", "runner"]);
  });

  it("sends no text under the default content policy", async () => {
    await seed(["plain detail"]);
    const byDefault = await readLines(await get("/v1/attempts/att-1/tail"), 2);
    expect(byDefault.join("\n")).not.toContain("plain detail");
    expect(parsed(byDefault).some((line) => "text" in line)).toBe(false);

    fullContent();
    const full = parsed(await readLines(await get("/v1/attempts/att-1/tail"), 2));
    expect(full[1]?.text).toBe("plain detail");
  });

  it("keeps a secret-shaped journal detail out of the stream", async () => {
    const secretShaped = ["ghp", "_", "A1b2".repeat(9)].join("");
    await seed([`push with ${secretShaped}`]);
    fullContent();
    const lines = await readLines(await get("/v1/attempts/att-1/tail"), 2);
    expect(lines.join("\n")).not.toContain(secretShaped);
    expect(parsed(lines)[1]?.redaction).toBe("redacted");
  });

  it("ends the stream when the composition is replaced", async () => {
    await seed([null]);
    const response = await get("/v1/attempts/att-1/tail");
    expect(openTailStreamCount()).toBe(1);
    configureWorkComposition(null);
    await response.text();
    expect(openTailStreamCount()).toBe(0);
  });

  it("opens no stream for a client that left during the journal listing", async () => {
    await seed([null]);
    const base = createConfiguredWorkComposition({ stateDir });
    let entered = (): void => {};
    let release = (): void => {};
    const listing = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const listAttemptJournal = {
      listAttemptJournal: async (request: { attemptId: string }) => {
        entered();
        await gate;
        return base.listAttemptJournal.listAttemptJournal(request);
      },
    } as WorkComposition["listAttemptJournal"];
    compose({ listAttemptJournal });
    const response = get("/v1/attempts/att-1/tail").catch(() => "left");
    await listing;
    for (const controller of openRequests) controller.abort();
    await expect(response).resolves.toBe("left");
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(openTailStreamCount()).toBe(0);
  });

  it("releases the stream slot when the client disconnects", async () => {
    await seed([null]);
    await readLines(await get("/v1/attempts/att-1/tail"), 2);
    expect(openTailStreamCount()).toBe(1);
    for (const controller of openRequests) controller.abort();
    await vi.waitFor(() => expect(openTailStreamCount()).toBe(0));
  });

  it("releases the attempt tail stream slot exactly once across overlapping disconnect and stream end", async () => {
    await seed([null, null]);
    const first = get("/v1/attempts/att-1/tail");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await vi.waitFor(() => expect(openTailStreamCount()).toBe(1));
      // The client disconnects while the stream is still open. The server has
      // not seen that disconnect yet, so the stream's own liveness poll below
      // ends the same stream while the disconnect is still in flight: both
      // teardown paths reach one stream.
      for (const controller of openRequests) controller.abort();
      configureWorkComposition(null);
      vi.advanceTimersByTime(TAIL_STREAM_POLL_MS);
      // The stream's own end released the one slot the open stream held.
      expect(openTailStreamCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    // The client left while the stream was open, so its body ends in the
    // abort and not in a complete response.
    await expect(first.then((response) => response.text())).rejects.toThrow();
    // The disconnect that was in flight lands on the closed stream and must
    // not release that slot a second time.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(openTailStreamCount()).toBe(0);

    // The slot is fully back: with a cap of one the next stream is accepted,
    // and its own disconnect returns the count to zero exactly once.
    compose({});
    setTailStreamMaxOpenForTests(1);
    const second = await get("/v1/attempts/att-1/tail");
    expect(second.status).toBe(200);
    expect(openTailStreamCount()).toBe(1);
    await readLines(second, 2);
    for (const controller of openRequests) controller.abort();
    await second.text().catch(() => "left");
    await vi.waitFor(() => expect(openTailStreamCount()).toBe(0));
  });
});

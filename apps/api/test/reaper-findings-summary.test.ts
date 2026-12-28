import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../server/middleware/security.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configureWorkComposition, workComposition } from "../server/wiring/work/composition.js";

const TOKEN = "b".repeat(32);
const RUN_ID = "run-01ARZ3NDEKTSV4RRFFQ69G5FAV";
const FID_1 = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const FID_2 = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const FID_3 = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const EXTRA_MARKER = "unasked-extra-marker";
const SECRET_MARKER = "findings-summary-secret-marker-9f8e7d";

function finding(kind: string, subject: string, findingId: string): object {
  return {
    schemaVersion: 1,
    findingId,
    revision: 1,
    state: "open",
    note: EXTRA_MARKER,
    finding: {
      schemaVersion: 1,
      kind,
      subject,
      action: "report",
      sightings: 1,
      firstSightingIso: "2026-12-27T08:00:00.000Z",
      lastSightingIso: "2026-12-27T09:00:00.000Z",
    },
  };
}

function journalEntry(key: string, outcome: string, recordedAtIso: string): object {
  return {
    schemaVersion: 1,
    version: 1,
    entryId: FID_1,
    kind: "result",
    key,
    runId: RUN_ID,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

const HOUR_MS = 3_600_000;

/** The route reads the real clock, so journal times are relative to it. */
function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

describe("GET /v1/reaper/findings summary", () => {
  let stateDir: string;
  let server: Server;
  let origin: string;
  let route: EventHandler;

  beforeAll(async () => {
    route = (await import("../server/routes/v1/reaper/findings.get.js")).default;
  });

  beforeEach(async () => {
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-findings-summary-")));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/reaper/findings", eventHandler((event) => route(event)));
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(stateDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configureWorkComposition(null);
  });

  function configure(): void {
    setActiveApiToken(TOKEN);
    configureFleetApiRuntime({ stateDir });
  }

  async function get(): Promise<Response> {
    return fetch(`${origin}/v1/reaper/findings`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
  }

  function seedFindings(records: readonly object[]): void {
    writeFileSync(join(stateDir, "reaper-findings.json"), JSON.stringify(records));
  }

  function seedJournal(entries: readonly object[]): void {
    writeFileSync(join(stateDir, "run-journal.json"), JSON.stringify(entries));
  }

  it("answers 501 unconfigured", async () => {
    const res = await fetch(`${origin}/v1/reaper/findings`);
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ operationId: expect.any(String), code: "NOT_IMPLEMENTED", result: null });
  });

  it("adds the named summary fields from the findings and the journal window", async () => {
    configure();
    seedFindings([
      finding("merged-worktree", "wt-0123456789ab", FID_1),
      finding("merged-worktree", "wt-0123456789ac", FID_2),
      finding("disk-pressure", "wt-0123456789ad", FID_3),
      finding("orphan-session", "attempt-1", "01ARZ3NDEKTSV4RRFFQ69G5FAY"),
    ]);
    seedJournal([
      journalEntry(`reaper/wt-0123456789ae/merged-worktree@${FID_1}`, "completed", hoursAgo(1)),
      journalEntry(`reaper/wt-0123456789af/merged-worktree@${FID_2}`, "ambiguous", hoursAgo(1)),
      journalEntry(`reaper/wt-0123456789ag/merged-worktree@${FID_3}`, "completed", hoursAgo(25)),
    ]);
    const summarySpy = vi.spyOn(workComposition().readReaperSummary, "execute");

    const res = await get();
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.store).toBe("readable");
    expect(result.findings).toHaveLength(4);
    expect(result.summary).toEqual({
      openMergedWorktreeCount: 2,
      openDiskPressureCount: 1,
      removed24h: { count: 1, unresolvedCount: 1 },
    });
    expect(Object.keys(result.summary).sort()).toEqual([
      "openDiskPressureCount",
      "openMergedWorktreeCount",
      "removed24h",
    ]);
    expect(Object.keys(result.summary.removed24h).sort()).toEqual(["count", "unresolvedCount"]);
    expect(summarySpy).toHaveBeenCalledTimes(1);
    const request = summarySpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(request)).toEqual(["nowIso"]);
    expect(Math.abs(Date.now() - Date.parse(request.nowIso as string))).toBeLessThan(60_000);
  });

  it("reports no summary for an unreadable journal", async () => {
    configure();
    seedFindings([finding("merged-worktree", "wt-0123456789ab", FID_1)]);
    writeFileSync(join(stateDir, "run-journal.json"), "{ not valid json");

    const res = await get();
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.store).toBe("readable");
    expect(result.findings.map((f: { findingId: string }) => f.findingId)).toEqual([FID_1]);
    expect(result.summary).toBeNull();
  });

  it("lists the findings when the summary read throws", async () => {
    configure();
    seedFindings([finding("merged-worktree", "wt-0123456789ab", FID_1)]);
    vi.spyOn(workComposition().readReaperSummary, "execute").mockRejectedValue(
      new Error(`summary failure ${SECRET_MARKER}`),
    );

    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_MARKER);
    expect(text).not.toContain("summary failure");
    const { result } = JSON.parse(text);
    expect(result.store).toBe("readable");
    expect(result.findings.map((f: { findingId: string }) => f.findingId)).toEqual([FID_1]);
    expect(result.summary).toBeNull();
  });

  it.each([
    ["an unreadable summary store", { outcome: "read", store: "unreadable", summary: null, reason: "unreadable" }],
    ["a rejected summary request", { outcome: "rejected", reason: "invalid-time" }],
  ])("lists the findings with a null summary for %s", async (_name, answer) => {
    configure();
    seedFindings([finding("merged-worktree", "wt-0123456789ab", FID_1)]);
    vi.spyOn(workComposition().readReaperSummary, "execute").mockResolvedValue(answer as never);

    const res = await get();
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.store).toBe("readable");
    expect(result.findings.map((f: { findingId: string }) => f.findingId)).toEqual([FID_1]);
    expect(result.summary).toBeNull();
  });

  it("does not read the summary when the findings store is unreadable", async () => {
    configure();
    writeFileSync(join(stateDir, "reaper-findings.json"), "{ not valid json");
    const summarySpy = vi.spyOn(workComposition().readReaperSummary, "execute");

    const res = await get();
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.store).toBe("unreadable");
    expect(result.reason).toBe("unreadable");
    expect(result.summary).toBeNull();
    expect(summarySpy).not.toHaveBeenCalled();
  });

  it("returns ids kinds and counts only", async () => {
    configure();
    seedFindings([finding("merged-worktree", "wt-0123456789ab", FID_1)]);
    vi.spyOn(workComposition().readReaperSummary, "execute").mockResolvedValue({
      outcome: "read",
      store: "readable",
      summary: {
        openMergedWorktreeCount: 2,
        openDiskPressureCount: 1,
        removed24h: { count: 3, unresolvedCount: 1, [EXTRA_MARKER]: SECRET_MARKER },
        [EXTRA_MARKER]: stateDir,
      },
      [EXTRA_MARKER]: stateDir,
    } as never);

    const res = await get();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(EXTRA_MARKER);
    expect(text).not.toContain(SECRET_MARKER);
    expect(text).not.toContain(stateDir);
    const { result } = JSON.parse(text);
    expect(result.summary).toEqual({
      openMergedWorktreeCount: 2,
      openDiskPressureCount: 1,
      removed24h: { count: 3, unresolvedCount: 1 },
    });
    expect(result.findings[0].kind).toBe("merged-worktree");
    expect(result.findings[0].findingId).toBe(FID_1);
  });
});

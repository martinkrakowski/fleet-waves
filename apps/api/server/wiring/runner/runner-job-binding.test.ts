import type { AttemptRecord } from "@fleet/work-execution";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureFleetApiRuntime } from "../runtime.js";
import { configureRunnerJobRecords, findStoredRecord, handleSubmitAttemptJob, type RunnerJobRecords } from "./runner-job-binding.js";
import type { RunnerRegistry } from "./runner-jobs.js";
import { JOB_MEMORY_MS, resetLeaseStore, type LeaseStore } from "./runner-leases.js";

const TARGETS = { "host-1": { runnerId: "runner-1", hostScope: "host-1" }, "host-2": { runnerId: "runner-2", hostScope: "host-2" } } as const;
const registry: RunnerRegistry = {
  resolveRunnerTarget: (repository, hostName) => (repository === "org/repo" && (hostName === "host-1" || hostName === "host-2") ? TARGETS[hostName] : null),
};
const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: "org/repo", worktree: "/work/a", briefRef: ".lane/brief.md", attemptId: "attempt-1", jobId: "attempt-1.p4", leaseId: "attempt-1.p4.l1", epoch: 1,
  seat: { model: "provider/model-1", agent: "lane" }, timeoutSeconds: 600, baseCommit: "a".repeat(40), ...over,
});
const RUNNER = { kind: "opencode", remotePort: 4166, host: "box", hostName: "host-1", agent: "lane", model: "provider/model-1", variant: null } as const;
const attempt = (over: Partial<AttemptRecord> = {}): AttemptRecord =>
  ({
    id: "attempt-1", workOrderId: "wo-1", worktreePath: "/work/a", baseCommit: "a".repeat(40), state: "dispatching", dispatchRevision: 4, sessionId: null,
    briefPackagePath: "/work/a/.lane/brief.md", dispatchedTimeLimitSeconds: 600, runner: RUNNER, ...over,
  }) as unknown as AttemptRecord;

describe("a submitted job is tied to its attempt", () => {
  let store: LeaseStore;
  beforeEach(() => void (store = resetLeaseStore()));
  afterEach(() => configureRunnerJobRecords(null));

  const submit = async (raw: unknown, record: AttemptRecord | null = attempt(), repository = "org/repo"): Promise<number> => {
    const records: RunnerJobRecords = { find: async (id) => (record !== null && id === "attempt-1" ? { attempt: record, repository } : null) };
    return (await handleSubmitAttemptJob(raw, { store, registry, records })).status;
  };

  it("the start job of the running dispatch is queued for the host the attempt is recorded on", async () => {
    expect(await submit(body())).toBe(202);
    expect(store.take(TARGETS["host-2"])).toBeNull();
    expect(store.take(TARGETS["host-1"])).not.toBeNull();
    resetLeaseStore();
    store = resetLeaseStore();
    expect(await submit(body(), attempt({ runner: { ...RUNNER, hostName: "host-2" }, briefPackagePath: ".lane/brief.md" }))).toBe(202);
    expect(store.take(TARGETS["host-2"])).not.toBeNull();
  });

  it("a job that differs from its attempt in any value is refused and nothing is queued", async () => {
    const other: ReadonlyArray<Record<string, unknown>> = [
      { attemptId: "attempt-2", jobId: "attempt-2.p4" }, { repository: "org/other" }, { worktree: "/work/b" }, { briefRef: ".lane/other.md" },
      { baseCommit: "b".repeat(40) }, { timeoutSeconds: 601 }, { seat: { model: "provider/model-2", agent: "lane" } }, { seat: { model: "provider/model-1" } },
      { seat: { model: "provider/model-1", agent: "lane", variant: "high" } },
    ];
    for (const over of other) expect(await submit(body(over)), JSON.stringify(over)).toBe(404);
    // A brief recorded relative to the worktree says nothing about which worktree it is.
    expect(await submit(body({ worktree: "/work/b", briefRef: ".lane/brief.md" }), attempt({ briefPackagePath: ".lane/brief.md" }))).toBe(404);
    expect(await submit(body(), null)).toBe(404);
    expect(await submit(body(), attempt(), "org/moved")).toBe(404);
    expect(await submit(body(), attempt({ runner: null }))).toBe(404);
    expect(await submit(body(), attempt({ runner: { ...RUNNER, hostName: null } }))).toBe(404);
    expect(await submit(body(), attempt({ briefPackagePath: null }))).toBe(404);
    expect(store.take(TARGETS["host-1"])).toBeNull();
  });

  it("a start job needs exactly the dispatch that runs now", async () => {
    for (const jobId of ["attempt-1.p3", "attempt-1.p5", "attempt-1.p", "attempt-1", "attempt-1.x1", "attempt-1.pundefined"]) expect(await submit(body({ jobId })), jobId).toBe(404);
    expect(await submit(body({ jobId: "attempt-1.pundefined" }), attempt({ dispatchRevision: undefined }))).toBe(404);
    for (const state of ["running", "reconciling", "blocked", "cancelled", "ended"] as const) expect(await submit(body(), attempt({ state })), state).toBe(404);
    expect(await submit(body(), attempt({ sessionId: "ses_1" }))).toBe(404);
  });

  it("after a lost memory only a job whose attempt was created later is queued, and the refusal says that nothing was queued", async () => {
    const lostAt = Date.now() - 60_000;
    const memory = { grants: [], cancels: [], outcomes: [], lateResults: [] };
    store = resetLeaseStore({
      memory: { load: () => ({ ok: true, memory, recovered: true, recoveredUntil: lostAt + JOB_MEMORY_MS }), save: () => true },
    });
    for (const createdAtIso of [new Date(lostAt).toISOString(), "no time", undefined]) {
      expect(await submit(body(), attempt({ createdAtIso })), String(createdAtIso)).toBe(429);
    }
    expect(store.take(TARGETS["host-1"])).toBeNull();
    expect(await submit(body(), attempt({ createdAtIso: new Date(lostAt + 1).toISOString() }))).toBe(202);
    expect(store.take(TARGETS["host-1"])).not.toBeNull();
  });

  it("a shadow job follows a start that already happened", async () => {
    expect(await submit(body({ jobId: "attempt-1.s2" }), attempt({ state: "running", sessionId: "ses_1" }))).toBe(202);
    for (const jobId of ["attempt-1.s0", "attempt-1.s", "attempt-1.s1x"]) expect(await submit(body({ jobId }), attempt({ state: "running" })), jobId).toBe(404);
  });

  it("records that cannot be read are a 503, and an unreadable body stays a 400", async () => {
    configureRunnerJobRecords({ find: async () => Promise.reject(new Error("/state/secret")) });
    const answer = await handleSubmitAttemptJob(body(), { store, registry });
    expect([answer.status, answer.body]).toEqual([503, { error: "Service Unavailable" }]);
    expect(await submit({ ...body(), token: "x" })).toBe(400);
  });

  it("an attempt that moves on while its work order is read is judged by its later state", async () => {
    let current = attempt();
    const work = {
      inspectAttempt: { inspectAttempt: async () => ({ outcome: "found", attempt: current }) },
      inspectWorkOrder: {
        inspectWorkOrder: async () => {
          current = attempt({ state: "running", sessionId: "ses_1" });
          return { outcome: "found", workOrder: { repository: "org/repo" } };
        },
      },
    } as unknown as Parameters<typeof findStoredRecord>[1];
    const records: RunnerJobRecords = { find: (id) => findStoredRecord(id, work) };
    expect((await handleSubmitAttemptJob(body(), { store, registry, records })).status).toBe(404);
    expect(store.take(TARGETS["host-1"])).toBeNull();
    current = attempt();
    expect((await handleSubmitAttemptJob(body({ jobId: "attempt-1.s1" }), { store, registry, records })).status).toBe(202);
  });

  it("reads the API's own records by default, where an unknown attempt is refused", async () => {
    configureFleetApiRuntime({});
    try {
      expect((await handleSubmitAttemptJob(body(), { store, registry })).status).toBe(404);
    } finally {
      configureFleetApiRuntime(null);
    }
  });
});

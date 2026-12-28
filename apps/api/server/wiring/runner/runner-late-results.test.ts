import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decodeLaneDispatchResult } from "@fleet/hostd-protocol";
import { PullRunnerAdapter, ShadowLedgerFileAdapter, type PullRunnerAdapterOptions } from "@fleet/work-execution";
import { describe, expect, it, vi } from "vitest";

import {
  JOB_MEMORY_MS,
  LeaseStore,
  MAX_LATE_RESULT_BYTES,
  MAX_LATE_RESULTS,
  MAX_LATE_RESULTS_PER_RUNNER,
  OUTCOME_ARTIFACT_NAME,
  type BatchFrame,
  type LateResultClaim,
  type LeaseSpec,
  type RunnerTarget,
} from "./runner-leases.js";
import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";

// The real decoder, wrapped so that one test can let a result past its field limits.
vi.mock("@fleet/hostd-protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fleet/hostd-protocol")>();
  return { ...actual, decodeLaneDispatchResult: vi.fn(actual.decodeLaneDispatchResult) };
});

const A: RunnerTarget = { runnerId: "runner-a", hostScope: "host-1" };
const B: RunnerTarget = { runnerId: "runner-b", hostScope: "host-1" };
const C: RunnerTarget = { runnerId: "runner-c", hostScope: "host-1" };
const D: RunnerTarget = { runnerId: "runner-d", hostScope: "host-1" };
const E: RunnerTarget = { runnerId: "runner-e", hostScope: "host-1" };

let clock = 1_000_000;
let counter = 0;
const make = (): LeaseStore => {
  clock = 1_000_000;
  counter = 0;
  return new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}` });
};

const START = { outcome: "started", sessionId: "session-1", reason: null };
const REFUSED = { outcome: "refused", sessionId: null, reason: "no seat" };
const BLOCKED = { outcome: "blocked", sessionId: null, reason: "quota" };
const FAILURE = { ok: false, code: "cancelled" };
const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const textOf = (bytes: Uint8Array): unknown => JSON.parse(Buffer.from(bytes).toString("utf8"));
const outcomeText = (store: LeaseStore, jobId: string): unknown => {
  const read = store.outcomeOf(jobId);
  if (read.state !== "complete") throw new Error(`outcome of ${jobId} is ${read.state}`);
  return textOf(read.bytes);
};

const spec = (over: Partial<LeaseSpec> = {}): LeaseSpec => ({
  jobId: "attempt-1.p1", leaseId: "lease-1", epoch: 1, ttlMs: 2_000, trailing: [], ...over,
});
const claim = (over: Partial<LateResultClaim> = {}): LateResultClaim => ({
  jobId: "attempt-1.p1", leaseId: "lease-1", epoch: 1, result: START, ...over,
});
const grant = (store: LeaseStore, identity: RunnerTarget = A, over: Partial<LeaseSpec> = {}) => {
  expect(store.enqueue(identity, spec(over)).ok).toBe(true);
  const frames = store.take(identity);
  const found = frames?.find((f) => f.type === "lease.grant");
  if (found?.type !== "lease.grant") throw new Error("no grant");
  return found;
};
const expire = (g: { readonly expiresAt: number }): void => {
  clock = g.expiresAt;
};
const postOutcome = (store: LeaseStore, jobId: string, token: string, payload: unknown): void => {
  const frame: BatchFrame = {
    kind: "chunk",
    frame: { jobId, leaseId: "lease-1", epoch: 1 },
    chunk: {
      type: "artifact", name: OUTCOME_ARTIFACT_NAME, offset: 0, final: true,
      data: bytesOf(payload),
    },
  };
  expect(store.applyBatch(jobId, token, [frame])).toBe("ok");
};

/** The job and lease the real pull runner submits for one dispatch of an attempt. */
const submittedStart = async (attemptId: string, dispatchRevision: number): Promise<Pick<LeaseSpec, "jobId" | "leaseId" | "epoch">> => {
  const submitted: Pick<LeaseSpec, "jobId" | "leaseId" | "epoch">[] = [];
  const unused = async (): Promise<never> => Promise.reject(new Error("not used"));
  const runner = new PullRunnerAdapter({
    inner: { startSession: unused, stopSession: unused, inspectSession: unused, describeCapabilities: unused } as unknown as PullRunnerAdapterOptions["inner"],
    client: {
      admitStart: async () => ({ admitted: true }),
      submitStart: async ({ jobId, leaseId, epoch }) => {
        submitted.push({ jobId, leaseId, epoch });
        return { outcome: "submitted" };
      },
      readStart: async () => ({ state: "ended", outcome: "started", sessionId: "session-1", reason: null }),
      cancelStart: async () => undefined,
    },
    ledger: { recordIntent: async () => "recorded", recordOutcome: async () => undefined } as unknown as PullRunnerAdapterOptions["ledger"],
    runnerId: A.runnerId,
    repository: async () => "org/repo",
  });
  await runner.startSession({
    attemptId, dispatchRevision, worktreePath: "/worktrees/a", briefPackagePath: "/worktrees/a/.lane/brief.md", baseCommit: "a".repeat(40),
    stepLimit: 1, timeLimitSeconds: 600, model: "provider/model-1", agent: "lane",
    requiredCapabilities: {
      filesystemScope: "unknown", networkEgressRestricted: false, cpuAndMemoryLimited: false,
      processTreeTermination: false, authoritativeCompletion: false, artifactPersistence: false,
    },
  });
  const [job] = submitted;
  if (job === undefined) throw new Error("the pull runner submitted nothing");
  return job;
};

/** The job id the real ledger gives the first shadow job of an attempt. */
const shadowJobId = async (attemptId: string): Promise<string> => {
  const stateDir = mkdtempSync(join(tmpdir(), "late-results-"));
  try {
    const appended = await new ShadowLedgerFileAdapter({ stateDir }).appendPending({
      attemptId, runId: "run-1", runnerId: A.runnerId, baseCommit: "a".repeat(40), sshSessionId: "session-1",
      at: "2026-12-19T10:00:00.000Z", repository: "https://example.test/owner/repository.git", worktree: "/worktrees/a",
      briefRef: "/worktrees/a/.lane/brief.md", seat: { agent: "lane", model: "provider/model-1", variant: null }, timeoutSeconds: 600,
    });
    if (!appended.ok) throw new Error("the ledger recorded nothing");
    return appended.entry.jobId;
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
};

describe("LeaseStore late start results", () => {
  it("accepts the result of every start the pull runner names, the first dispatch included", async () => {
    for (const dispatchRevision of [0, 1, 10, Number.MAX_SAFE_INTEGER]) {
      const store = make();
      const job = await submittedStart("attempt-1", dispatchRevision);
      expect(job.jobId.endsWith(`${dispatchRevision}`)).toBe(true);
      expire(grant(store, A, job));
      expect(store.acceptLateResult(A, { ...job, result: START }), job.jobId).toBe("ok");
      expect(outcomeText(store, job.jobId), job.jobId).toEqual({ ok: true, result: START });
    }
  });

  it("answers unknown for the shadow job the ledger names, also when its attempt id looks like a start", async () => {
    for (const attemptId of ["attempt-1", "attempt-1.p1"]) {
      const store = make();
      const jobId = await shadowJobId(attemptId);
      expect(jobId.startsWith(attemptId)).toBe(true);
      expire(grant(store, A, { jobId }));
      expect(store.acceptLateResult(A, claim({ jobId })), jobId).toBe("unknown");
      expect(store.outcomeOf(jobId), jobId).toEqual({ state: "absent" });
    }
  });

  it("records the result of a start whose lease has expired", () => {
    const store = make();
    const g = grant(store);
    expire(g);
    expect(store.isLive("attempt-1.p1", "lease-1", 1)).toBe(false);
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "complete", bytes: bytesOf({ ok: true, result: START }) });
    expect(store.outcomeOf("attempt-2.p1")).toEqual({ state: "absent" });
  });

  it("refuses the result of an older lease and keeps the newer outcome", () => {
    const store = make();
    expire(grant(store, A, { leaseId: "lease-1", epoch: 1 }));
    expire(grant(store, A, { leaseId: "lease-2", epoch: 2 }));
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1, result: START }))).toBe("stale");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-2", epoch: 2, result: REFUSED }))).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: REFUSED });
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1, result: START }))).toBe("stale");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: REFUSED });

    // The same lease id at an older epoch is refused by the epoch comparison.
    const sameLease = make();
    expire(grant(sameLease, A, { leaseId: "lease-1", epoch: 1 }));
    expire(grant(sameLease, A, { leaseId: "lease-1", epoch: 2 }));
    expect(sameLease.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1, result: START }))).toBe("stale");
    expect(sameLease.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 2, result: BLOCKED }))).toBe("ok");
    expect(outcomeText(sameLease, "attempt-1.p1")).toEqual({ ok: true, result: BLOCKED });
  });

  it("answers unknown to a runner that was not granted the job", () => {
    const store = make();
    expire(grant(store, A));
    expect(store.acceptLateResult(B, claim())).toBe("unknown");
    expect(store.acceptLateResult({ ...A, hostScope: "host-2" }, claim())).toBe("unknown");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });

    const other = make();
    expire(grant(other, B));
    expect(other.acceptLateResult(A, claim())).toBe("unknown");
    expect(other.acceptLateResult(B, claim())).toBe("ok");
  });

  it("answers unknown for a job that is not a lane start", () => {
    const store = make();
    const unsafe = `attempt-1.p${2 ** 53}`;
    for (const jobId of ["job-plain", "attempt-1.p", "attempt-1.p00", "attempt-1.p01", "attempt-1.p-1", "attempt-1.p1e3", "attempt-1.p1.extra", unsafe]) {
      expire(grant(store, A, { jobId }));
      expect(store.acceptLateResult(A, claim({ jobId })), jobId).toBe("unknown");
      expect(store.outcomeOf(jobId), jobId).toEqual({ state: "absent" });
    }
    expire(grant(store, A, { jobId: "attempt-9.p12" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-9.p12" }))).toBe("ok");
  });

  it("answers busy while the lease is live and leaves the lease as it is", () => {
    const store = make();
    const g = grant(store, A);
    expect(store.acceptLateResult(A, claim())).toBe("busy");
    expect(store.isLive("attempt-1.p1", "lease-1", 1)).toBe(true);
    expect(store.verifyToken(g.jobToken, "attempt-1.p1")).toBe(true);
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "pending" });
    expect(store.renew({
      v: 1, type: "lease.renew", jobId: "attempt-1.p1", leaseId: "lease-1", epoch: 1,
      jobToken: g.jobToken, requestedTtlMs: 2_000,
    })).toBe("ok");
    expire(g);
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
  });

  it("refuses the result while a later epoch is queued", () => {
    const store = make();
    expire(grant(store, A, { leaseId: "lease-1", epoch: 1 }));
    expect(store.enqueue(A, spec({ jobId: "attempt-1.p1", leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("stale");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "pending" });
  });

  it("answers full to one runner at its limit and still accepts another", () => {
    const store = make();
    for (let i = 0; i < MAX_LATE_RESULTS_PER_RUNNER; i += 1) {
      const jobId = `attempt-a${i}.p1`;
      expire(grant(store, A, { jobId }));
      expect(store.acceptLateResult(A, claim({ jobId })), jobId).toBe("ok");
    }
    const over = "attempt-a64.p1";
    expire(grant(store, A, { jobId: over }));
    expect(store.acceptLateResult(A, claim({ jobId: over }))).toBe("full");
    expect(store.outcomeOf(over)).toEqual({ state: "absent" });
    // At the limit a known result still answers for itself, and a known captured start takes no entry.
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-a0.p1" }))).toBe("ok");
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-a0.p1", result: REFUSED }))).toBe("stale");
    const captured = "attempt-a65.p1";
    postOutcome(store, captured, grant(store, A, { jobId: captured }).jobToken, { ok: true, result: START });
    expect(store.acceptLateResult(A, claim({ jobId: captured }))).toBe("ok");
    expect(outcomeText(store, "attempt-a0.p1")).toEqual({ ok: true, result: START });
    expect(outcomeText(store, `attempt-a${MAX_LATE_RESULTS_PER_RUNNER - 1}.p1`)).toEqual({ ok: true, result: START });

    const otherRunner = "attempt-b1.p1";
    expire(grant(store, B, { jobId: otherRunner }));
    expect(store.acceptLateResult(B, claim({ jobId: otherRunner }))).toBe("ok");
    expect(store.outcomeOf(otherRunner).state).toBe("complete");
    const otherScope: RunnerTarget = { ...A, hostScope: "host-2" };
    const otherScopeJob = "attempt-s1.p1";
    expire(grant(store, otherScope, { jobId: otherScopeJob }));
    expect(store.acceptLateResult(otherScope, claim({ jobId: otherScopeJob }))).toBe("ok");
    expect(store.outcomeOf(otherScopeJob).state).toBe("complete");
  });

  it("answers full at 256 late results", () => {
    expect(MAX_LATE_RESULTS).toBe(256);
    const store = make();
    const runners = [A, B, C, D];
    for (let i = 0; i < MAX_LATE_RESULTS; i += 1) {
      const identity = runners[Math.floor(i / MAX_LATE_RESULTS_PER_RUNNER)]!;
      expect(store.enqueue(identity, spec({ jobId: `attempt-${i}.p1` })).ok).toBe(true);
    }
    for (const identity of runners) {
      for (let i = 0; i < MAX_LATE_RESULTS_PER_RUNNER; i += 1) {
        expect(store.take(identity), identity.runnerId).not.toBeNull();
      }
    }
    clock += 2_000;
    for (let i = 0; i < MAX_LATE_RESULTS; i += 1) {
      const identity = runners[Math.floor(i / MAX_LATE_RESULTS_PER_RUNNER)]!;
      expect(store.acceptLateResult(identity, claim({ jobId: `attempt-${i}.p1` })), `attempt-${i}.p1`).toBe("ok");
    }
    // A runner with no entries of its own still hits the global cap.
    const overflow = "attempt-overflow.p1";
    expire(grant(store, E, { jobId: overflow }));
    expect(store.acceptLateResult(E, claim({ jobId: overflow }))).toBe("full");
    expect(store.outcomeOf(overflow)).toEqual({ state: "absent" });
    expect(store.outcomeOf("attempt-0.p1").state).toBe("complete");
    expect(store.outcomeOf(`attempt-${MAX_LATE_RESULTS - 1}.p1`).state).toBe("complete");
  });

  it("keeps a late result while many other jobs end", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-late.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-late.p1", result: REFUSED }))).toBe("ok");
    for (let i = 0; i < MAX_COMPLETED_OUTCOMES + 1; i += 1) {
      const jobId = `attempt-end${i}.p1`;
      const g = grant(store, B, { jobId });
      postOutcome(store, jobId, g.jobToken, FAILURE);
    }
    expect(store.outcomeOf("attempt-late.p1")).toEqual({
      state: "complete", bytes: bytesOf({ ok: true, result: REFUSED }),
    });
    expect(store.outcomeOf("attempt-end0.p1")).toEqual({ state: "absent" });
    expect(store.outcomeOf(`attempt-end${MAX_COMPLETED_OUTCOMES}.p1`).state).toBe("complete");
  });

  it("drops a late result together with its grant", () => {
    const store = make();
    expire(grant(store, A, { leaseId: "lease-1", epoch: 1 }));
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(store.outcomeOf("attempt-1.p1").state).toBe("complete");
    expire(grant(store, B, { leaseId: "lease-2", epoch: 2 }));
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("unknown");
    expect(store.acceptLateResult(B, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("stale");
    expect(store.acceptLateResult(B, claim({ leaseId: "lease-2", epoch: 2, result: REFUSED }))).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: REFUSED });
  });

  it("drops a late result when its grant ages out", () => {
    const store = make();
    expire(grant(store, A));
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    clock += JOB_MEMORY_MS;
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim())).toBe("unknown");
  });

  it("replaces a failed end but never a known start", () => {
    const store = make();
    const failed = grant(store, A, { jobId: "attempt-f.p1" });
    postOutcome(store, "attempt-f.p1", failed.jobToken, FAILURE);
    expect(store.outcomeOf("attempt-f.p1")).toEqual({ state: "complete", bytes: bytesOf(FAILURE) });
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-f.p1" }))).toBe("ok");
    expect(outcomeText(store, "attempt-f.p1")).toEqual({ ok: true, result: START });

    const tooLarge = grant(store, A, { jobId: "attempt-l.p1" });
    postOutcome(store, "attempt-l.p1", tooLarge.jobToken, "x".repeat(MAX_OUTCOME_BYTES + 1));
    expect(store.outcomeOf("attempt-l.p1")).toEqual({ state: "too-large" });
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-l.p1" }))).toBe("ok");
    expect(outcomeText(store, "attempt-l.p1")).toEqual({ ok: true, result: START });

    const known = grant(store, A, { jobId: "attempt-k.p1" });
    postOutcome(store, "attempt-k.p1", known.jobToken, { ok: true, result: START });
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-k.p1", result: REFUSED }))).toBe("stale");
    expect(outcomeText(store, "attempt-k.p1")).toEqual({ ok: true, result: START });
  });

  it("ignores a malformed captured start wrapper with extra keys", () => {
    const store = make();
    const g = grant(store, A, { jobId: "attempt-extra.p1" });
    postOutcome(store, "attempt-extra.p1", g.jobToken, { ok: true, result: START, extra: 1 });
    expect(outcomeText(store, "attempt-extra.p1")).toEqual({ ok: true, result: START, extra: 1 });
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-extra.p1", result: REFUSED }))).toBe("ok");
    expect(outcomeText(store, "attempt-extra.p1")).toEqual({ ok: true, result: REFUSED });
  });

  it("drops a late result when a higher epoch is queued and then cancelled or ages out", () => {
    const cancelled = make();
    expire(grant(cancelled, A, { leaseId: "lease-1", epoch: 1 }));
    expect(cancelled.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("ok");
    expect(cancelled.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(cancelled.outcomeOf("attempt-1.p1")).toEqual({ state: "pending" });
    expect(cancelled.cancel("attempt-1.p1", "operator")).toBe(true);
    expect(cancelled.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });

    const aged = make();
    expire(grant(aged, A, { leaseId: "lease-1", epoch: 1 }));
    expect(aged.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("ok");
    expect(aged.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    clock += 900_000;
    expect(aged.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });

  it("refuses the old claim after a higher epoch was queued and then cancelled or aged out", () => {
    const cancelled = make();
    expire(grant(cancelled, A, { leaseId: "lease-1", epoch: 1 }));
    expect(cancelled.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("ok");
    expect(cancelled.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(cancelled.cancel("attempt-1.p1", "operator")).toBe(true);
    // The newer epoch replaced the grant, so the dropped result must not come back.
    expect(cancelled.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("stale");
    expect(cancelled.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1, result: REFUSED }))).toBe("stale");
    expect(cancelled.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });

    const aged = make();
    expire(grant(aged, A, { leaseId: "lease-1", epoch: 1 }));
    expect(aged.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("ok");
    expect(aged.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    clock += 900_000;
    expect(aged.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("stale");
    expect(aged.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1, result: REFUSED }))).toBe("stale");
    expect(aged.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });

  it("keeps late result stale when a newer epoch ages out or was granted", () => {
    const aged = make();
    expect(aged.enqueue(A, spec({ ttlMs: 900_000 })).ok).toBe(true);
    const g = aged.take(A)?.find((frame) => frame.type === "lease.grant");
    if (g?.type !== "lease.grant") throw new Error("no grant");
    expect(aged.enqueue(B, spec({ leaseId: "lease-2", epoch: 2, maxQueueAgeMs: 1_000 })).ok).toBe(true);
    clock += 1_000;
    expect(aged.isLive("attempt-1.p1", "lease-1", 1)).toBe(true);
    expect(aged.acceptLateResult(A, claim())).toBe("stale");
    expire(g);
    expect(aged.acceptLateResult(A, claim())).toBe("stale");
    expect(aged.acceptLateResult(B, claim({ leaseId: "lease-2", epoch: 2 }))).toBe("unknown");
    expect(aged.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });

    const granted = make();
    grant(granted, A, { leaseId: "lease-1", epoch: 1 });
    expect(granted.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(granted.take(A)).toMatchObject([{ type: "cancel", reason: "superseded" }]);
    const second = granted.take(A)?.find((frame) => frame.type === "lease.grant");
    if (second?.type !== "lease.grant") throw new Error("no grant");
    expect(second.epoch).toBe(2);
    expire(second);
    expect(granted.acceptLateResult(A, claim())).toBe("stale");
    expect(granted.acceptLateResult(A, claim({ leaseId: "lease-2", epoch: 2 }))).toBe("ok");
    expect(outcomeText(granted, "attempt-1.p1")).toEqual({ ok: true, result: START });
  });

  it("accepts a late result from epoch 1 after an ungranted epoch 2 retry is cancelled while lease 1 is live", () => {
    const store = make();
    expect(store.enqueue(A, spec({ ttlMs: 900_000 })).ok).toBe(true);
    const g = store.take(A)?.find((frame) => frame.type === "lease.grant");
    if (g?.type !== "lease.grant") throw new Error("no grant");
    expect(store.enqueue(B, spec({ leaseId: "lease-2", epoch: 2, maxQueueAgeMs: 1_000 })).ok).toBe(true);
    expect(store.cancel("attempt-1.p1", "operator")).toBe(true);
    expect(store.isLive("attempt-1.p1", "lease-1", 1)).toBe(true);
    expect(store.acceptLateResult(A, claim())).toBe("busy");
    expire(g);
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
    expect(store.acceptLateResult(B, claim({ leaseId: "lease-2", epoch: 2 }))).toBe("unknown");
  });

  it("leaves the late result as it is when a later submit is refused", () => {
    const store = make();
    expire(grant(store));
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 1 }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2, ttlMs: Number.NaN }))).toEqual({ ok: false, reason: "invalid" });
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
    expect(store.acceptLateResult(A, claim())).toBe("ok");
  });

  it("never lets a late result contradict a known start whose captured outcome was pushed out", () => {
    const store = make();
    const g = grant(store);
    postOutcome(store, "attempt-1.p1", g.jobToken, { ok: true, result: START });
    for (let i = 0; i < MAX_COMPLETED_OUTCOMES; i += 1) {
      const jobId = `attempt-end${i}.p1`;
      postOutcome(store, jobId, grant(store, B, { jobId }).jobToken, FAILURE);
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim({ result: REFUSED }))).toBe("stale");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
  });

  it("answers unknown for every grant after the store was cleared", () => {
    const store = make();
    expire(grant(store));
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    store.clear();
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(store.acceptLateResult(A, claim())).toBe("unknown");
  });

  it("accepts the result of the newer grant that superseded the older one", () => {
    const store = make();
    expire(grant(store, A, { leaseId: "lease-1", epoch: 1 }));
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    const frames = store.take(A);
    const granted = frames?.find((frame) => frame.type === "lease.grant");
    if (granted?.type !== "lease.grant") throw new Error("no grant");
    expire(granted);
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-1", epoch: 1 }))).toBe("stale");
    expect(store.acceptLateResult(A, claim({ leaseId: "lease-2", epoch: 2 }))).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
  });

  it("answers ok to the same result twice", () => {
    const store = make();
    expire(grant(store, A));
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(store.acceptLateResult(A, claim({ result: { reason: null, sessionId: "session-1", outcome: "started" } }))).toBe("ok");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "complete", bytes: bytesOf({ ok: true, result: START }) });
  });

  it("accepts the result of a cancelled job and still refuses a new grant", () => {
    const store = make();
    grant(store, A);
    expect(store.cancel("attempt-1.p1", "operator")).toBe(true);
    clock += 2_000;
    expect(store.acceptLateResult(A, claim())).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: START });
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 }))).toEqual({ ok: false, reason: "cancelled" });
    expect(store.take(A)).toBeNull();
  });

  it("refuses a malformed result with invalid", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
    const bad: readonly unknown[] = [
      null, undefined, 5, "started", {}, { outcome: "started" },
      { outcome: "started", sessionId: null, reason: null },
      { ...START, extra: 1 }, { ...START, outcome: "bogus" },
      { ...START, sessionId: "" }, { ...START, reason: "a\nb" },
      { ...START, reason: "r".repeat(513) },
    ];
    for (const result of bad) {
      expect(store.acceptLateResult(A, claim({ result })), String(JSON.stringify(result))).toBe("invalid");
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    expect(outcomeText(store, "attempt-ok.p1")).toEqual({ ok: true, result: START });
  });
});

describe("LeaseStore late result hostile input", () => {
  it("accepts a canonical result of exactly 8 KiB and refuses one byte more with invalid", () => {
    expect(MAX_LATE_RESULT_BYTES).toBe(8 * 1024);
    const store = make();
    expire(grant(store));
    const overhead = bytesOf({ ok: true, result: { ...REFUSED, reason: "" } }).byteLength;
    // Two-byte characters: the limit counts bytes, not characters.
    const room = MAX_LATE_RESULT_BYTES - overhead;
    const fitting = { outcome: "refused" as const, sessionId: null, reason: "\u00e9".repeat(Math.floor(room / 2)) + "r".repeat(room % 2) };
    const tooLong = { ...fitting, reason: `${fitting.reason}r` };
    expect(bytesOf({ ok: true, result: fitting }).byteLength).toBe(MAX_LATE_RESULT_BYTES);
    // The decoder's own field limits are far below 8 KiB, so it is made to accept both results here.
    vi.mocked(decodeLaneDispatchResult).mockReturnValueOnce({ ok: true, value: tooLong });
    expect(store.acceptLateResult(A, claim({ result: tooLong }))).toBe("invalid");
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
    vi.mocked(decodeLaneDispatchResult).mockReturnValueOnce({ ok: true, value: fitting });
    expect(store.acceptLateResult(A, claim({ result: fitting }))).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: fitting });
  });

  it("accepts the longest result the protocol allows", () => {
    const store = make();
    expire(grant(store));
    const longest = { outcome: "refused", sessionId: "s".repeat(128), reason: "r".repeat(512) };
    expect(store.acceptLateResult(A, claim({ result: longest }))).toBe("ok");
    expect(outcomeText(store, "attempt-1.p1")).toEqual({ ok: true, result: longest });
  });

  it("refuses a missing field, null and wrong claim types with invalid, never throwing", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
    const valid = claim({ jobId: "attempt-1.p1" });
    const bad: readonly unknown[] = [
      null, undefined, 7, "claim", [],
      { leaseId: valid.leaseId, epoch: valid.epoch, result: valid.result },
      { jobId: valid.jobId, epoch: valid.epoch, result: valid.result },
      { jobId: valid.jobId, leaseId: valid.leaseId, result: valid.result },
      { jobId: valid.jobId, leaseId: valid.leaseId, epoch: valid.epoch },
      { ...valid, jobId: null }, { ...valid, jobId: 7 }, { ...valid, leaseId: null },
      { ...valid, epoch: "1" }, { ...valid, epoch: -1 }, { ...valid, epoch: 1.5 },
      { ...valid, epoch: Number.MAX_SAFE_INTEGER + 1 }, { ...valid, extra: 1 },
    ];
    for (const value of bad) {
      const label = String(JSON.stringify(value));
      expect(() => store.acceptLateResult(A, value as LateResultClaim), label).not.toThrow();
      expect(store.acceptLateResult(A, value as LateResultClaim), label).toBe("invalid");
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });

  it("refuses an unknown key in the result with invalid", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
    for (const result of [{ ...START, extra: 1 }, { ...START, sessionId2: "session-2" }]) {
      expect(store.acceptLateResult(A, claim({ result }))).toBe("invalid");
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });

  it("refuses reserved keys in a claim or result with invalid, never throwing", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const claimWithKey = Object.defineProperty({ ...claim({ jobId: "attempt-1.p1" }) }, key, { value: 1, enumerable: true });
      expect(() => store.acceptLateResult(A, claimWithKey), key).not.toThrow();
      expect(store.acceptLateResult(A, claimWithKey), key).toBe("invalid");
      const resultWithKey = Object.defineProperty({ ...START }, key, { value: 1, enumerable: true });
      expect(() => store.acceptLateResult(A, claim({ result: resultWithKey })), key).not.toThrow();
      expect(store.acceptLateResult(A, claim({ result: resultWithKey })), key).toBe("invalid");
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });

  it("refuses reserved names as job ids with invalid or unknown", () => {
    const store = make();
    expect(store.acceptLateResult(A, claim({ jobId: "__proto__" }))).toBe("invalid");
    expect(store.acceptLateResult(A, claim({ jobId: "constructor" }))).toBe("unknown");
    expect(store.acceptLateResult(A, claim({ jobId: "prototype" }))).toBe("unknown");
    expect(store.outcomeOf("__proto__")).toEqual({ state: "absent" });
    expect(store.outcomeOf("constructor")).toEqual({ state: "absent" });
    expect(store.outcomeOf("prototype")).toEqual({ state: "absent" });
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
  });

  it("refuses an array or array-like object as the result with invalid", () => {
    const store = make();
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1" }))).toBe("ok");
    const arrayLike = { 0: "started", 1: "session-1", 2: null, length: 3 };
    const wrapped = { 0: START, length: 1 };
    for (const result of [[], ["started", "session-1", null], arrayLike, wrapped]) {
      expect(store.acceptLateResult(A, claim({ result }))).toBe("invalid");
    }
    expect(store.outcomeOf("attempt-1.p1")).toEqual({ state: "absent" });
  });
});

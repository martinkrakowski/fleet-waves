import { describe, expect, it } from "vitest";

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

describe("LeaseStore late start results", () => {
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
    expire(grant(store, A, { jobId: "job-plain" }));
    expire(grant(store, A, { jobId: "attempt-1.p0" }));
    expire(grant(store, A, { jobId: "attempt-1.p01" }));
    for (const jobId of ["job-plain", "attempt-1.p0", "attempt-1.p01", "attempt-1.p", "attempt-1.p1.extra"]) {
      expect(store.acceptLateResult(A, claim({ jobId })), jobId).toBe("unknown");
    }
    expect(store.outcomeOf("job-plain")).toEqual({ state: "absent" });
    expect(store.outcomeOf("attempt-1.p01")).toEqual({ state: "absent" });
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
  it("pins the 8 KiB canonical byte ceiling and refuses an oversized result with invalid", () => {
    expect(MAX_LATE_RESULT_BYTES).toBe(8 * 1024);
    const store = make();
    const maxResult = { outcome: "refused", sessionId: "s".repeat(128), reason: "r".repeat(512) };
    expect(bytesOf({ ok: true, result: maxResult }).byteLength).toBeLessThan(MAX_LATE_RESULT_BYTES);
    expire(grant(store, A, { jobId: "attempt-ok.p1" }));
    expect(store.acceptLateResult(A, claim({ jobId: "attempt-ok.p1", result: maxResult }))).toBe("ok");
    expect(store.acceptLateResult(A, claim({
      jobId: "attempt-ok.p1", result: { ...maxResult, reason: "r".repeat(MAX_LATE_RESULT_BYTES) },
    }))).toBe("invalid");
    expect(outcomeText(store, "attempt-ok.p1")).toEqual({ ok: true, result: maxResult });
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

import { describe, expect, it } from "vitest";

import {
  LEASE_MAX_LIFE_MS,
  LEASE_MAX_TTL_MS,
  LEASE_MIN_TTL_MS,
  LeaseStore,
  MAX_QUEUED_BYTES,
  MAX_QUEUED_JOBS,
  MAX_CANCELLED_JOBS,
  MAX_EPOCH_MARKS,
  JOB_MEMORY_MS,
  MAX_FRAMES_PER_PULL,
  MAX_QUEUE_AGE_MS,
  MAX_SINK_BYTES_PER_JOB,
  MAX_SINK_BYTES_TOTAL,
  MAX_SINK_CHUNKS_PER_JOB,
  OUTCOME_ARTIFACT_NAME,
  TOKEN_GRACE_MS,
  readPullVerbs,
  type BatchFrame,
  type BatchResult,
  type LeaseSpec,
} from "./runner-leases.js";
import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";
import { createJobTokenVerifier } from "./runner-job-verifier.js";

const A = { runnerId: "runner-a", hostScope: "host-1" };
const B = { runnerId: "runner-b", hostScope: "host-1" };
let clock = 1_000_000;
let counter = 0;
const make = (): LeaseStore => {
  clock = 1_000_000;
  counter = 0;
  return new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}` });
};
const spec = (over: Partial<LeaseSpec> = {}): LeaseSpec => ({
  jobId: "job-1", leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [{ type: "job", verb: "host.probe", args: {} }], ...over,
});
const fillCancelledMemory = (store: LeaseStore): void => {
  for (let i = 0; i < MAX_CANCELLED_JOBS; i += 1) {
    const jobId = `cancelled-${i}`;
    if (!store.enqueue(A, spec({ jobId })).ok || !store.cancel(jobId, "operator")) {
      throw new Error(`failed to cancel ${jobId}`);
    }
  }
};
const grantOf = (frames: ReturnType<LeaseStore["take"]>) => {
  const grant = frames?.find((f) => f.type === "lease.grant");
  if (grant?.type !== "lease.grant") throw new Error("no grant");
  return grant;
};

describe("LeaseStore cancel", () => {
  it("drops a queued job so it is never granted, and says so", () => {
    const store = make();
    store.enqueue(A, spec({ jobId: "job-q" }));
    expect(store.cancel("job-q", "operator")).toBe(true);
    expect(store.take(A)).toBeNull();
    expect(store.cancel("job-q", "operator")).toBe(false);
  });
  it("cancelling a live epoch also drops a queued later epoch of the same job", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: 1 }));
    store.take(A);
    store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 }));
    expect(store.cancel("job-1", "operator")).toBe(true);
    expect(store.take(A)).toMatchObject([{ type: "cancel", reason: "superseded" }, { type: "cancel", reason: "operator" }]);
    expect(store.take(A)).toBeNull();
  });
});

describe("LeaseStore cancel tombstone", () => {
  it("never grants a later epoch of a cancelled job, queued or enqueued after the cancel", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: 1 }));
    store.take(A);
    expect(store.cancel("job-1", "operator")).toBe(true);
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 }))).toEqual({ ok: false, reason: "cancelled" });
    expect(store.take(A)!.map((f) => f.type)).toEqual(["cancel"]);
    expect(store.take(A)).toBeNull();
  });
  it("keeps every tombstone, however many jobs were cancelled", () => {
    const store = make();
    for (let i = 0; i < 4200; i += 1) {
      const jobId = `job-${i}`;
      expect(store.enqueue(A, spec({ jobId, leaseId: `lease-${i}`, epoch: i + 1 })).ok).toBe(true);
      store.take(A);
      expect(store.cancel(jobId, "operator")).toBe(true);
      store.finish(jobId);
    }
    for (const i of [0, 1, 4199]) {
      expect(store.enqueue(A, spec({ jobId: `job-${i}`, leaseId: "later", epoch: 9_999_999 }))).toEqual({ ok: false, reason: "cancelled" });
    }
  });
  it("applies a cancel completely or not at all", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: 1 }));
    store.take(A);
    store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 }));
    for (let i = 0; i < MAX_FRAMES_PER_PULL; i += 1) store.cancel("job-1", "operator");
    // The frame queue is full: the cancel is refused whole.
    expect(store.cancel("job-1", "operator")).toBe(false);
  });
});

describe("LeaseStore cancelled memory cap", () => {
  it("refuses a new job once the cancelled memory is full", () => {
    const store = make();
    expect(store.enqueue(A, spec({ jobId: "accepted-before-full" })).ok).toBe(true);
    fillCancelledMemory(store);

    expect(store.enqueue(A, spec({ jobId: "accepted-before-full" }))).toEqual({ ok: false, reason: "duplicate" });
    expect(store.enqueue(A, spec({ jobId: "new-job" }))).toEqual({ ok: false, reason: "queue-full" });
    expect(store.cancel("accepted-before-full", "operator")).toBe(true);
  });

  it("never grants a cancelled job after the memory is full", () => {
    const store = make();
    fillCancelledMemory(store);

    expect(store.enqueue(A, spec({ jobId: "cancelled-0" }))).toEqual({ ok: false, reason: "cancelled" });
    expect(store.take(A)).toBeNull();
    clock += JOB_MEMORY_MS;
    expect(store.enqueue(A, spec({ jobId: "new-job" })).ok).toBe(true);
  });
});

describe("LeaseStore queue", () => {
  it("hands a lease only to its runner, FIFO, and mints the token at take", () => {
    const store = make();
    store.enqueue(A, spec({ jobId: "job-a1" }));
    store.enqueue(A, spec({ jobId: "job-a2" }));
    store.enqueue(B, spec({ jobId: "job-b1" }));
    expect(counter).toBe(0);
    expect(grantOf(store.take(B)).jobId).toBe("job-b1");
    expect(grantOf(store.take(A)).jobId).toBe("job-a1");
    expect(grantOf(store.take(A)).jobId).toBe("job-a2");
    expect(store.take(A)).toBeNull();
    expect(store.take({ ...A, hostScope: "host-2" })).toBeNull();
  });
  it("answers grant plus the scripted job frame; a grant-only lease has no trailing frames", () => {
    const store = make();
    store.enqueue(A, spec());
    const frames = store.take(A)!;
    expect(frames.map((f) => f.type)).toEqual(["lease.grant", "job"]);
    store.enqueue(A, spec({ jobId: "job-2", trailing: [] }));
    expect(store.take(A)!.map((f) => f.type)).toEqual(["lease.grant"]);
  });
  it("skips a lease whose verb the runner does not serve, leaving it queued", () => {
    const store = make();
    store.enqueue(A, spec());
    expect(store.take(A, ["gate.poll"])).toBeNull();
    expect(store.take(A, ["host.probe"])).not.toBeNull();
  });
  it("scripts a stale-epoch job frame and a cancel frame", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: 2, trailing: [{ type: "job", verb: "host.probe", args: {}, epoch: 1 }, { type: "cancel", reason: "operator" }] }));
    const frames = store.take(A)!;
    expect(frames.map((f) => [f.type, f.epoch])).toEqual([["lease.grant", 2], ["job", 1], ["cancel", 2]]);
  });
  it("refuses invalid, duplicate and over-capacity entries", () => {
    const store = make();
    expect(store.enqueue(A, spec({ jobId: "bad id" }))).toEqual({ ok: false, reason: "invalid" });
    expect(store.enqueue(A, spec()).ok).toBe(true);
    expect(store.enqueue(A, spec())).toEqual({ ok: false, reason: "duplicate" });
    for (let i = 0; i < MAX_QUEUED_JOBS - 1; i++) expect(store.enqueue(A, spec({ jobId: `j${i}` })).ok).toBe(true);
    expect(store.enqueue(A, spec({ jobId: "over" }))).toEqual({ ok: false, reason: "queue-full" });
  });
  it("caps the queue by bytes", () => {
    const store = make();
    const big = { type: "job" as const, verb: "host.probe", args: { blob: "x".repeat(MAX_QUEUED_BYTES / 2) } };
    expect(store.enqueue(A, spec({ jobId: "j1", trailing: [big] })).ok).toBe(true);
    expect(store.enqueue(A, spec({ jobId: "j2", trailing: [big] }))).toEqual({ ok: false, reason: "queue-full" });
  });
});

describe("LeaseStore leases", () => {
  it("holds no token: the store never serialises one", () => {
    const store = make();
    store.enqueue(A, spec());
    const token = grantOf(store.take(A)).jobToken;
    expect(JSON.stringify(store, (_k, v) => (typeof v === "bigint" ? 0 : v))).not.toContain(token);
  });
  it("clamps the ttl and expires the token", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: 5 }));
    const g = grantOf(store.take(A));
    expect(g.expiresAt - clock).toBe(LEASE_MIN_TTL_MS);
    clock += LEASE_MIN_TTL_MS;
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(false);
    store.enqueue(A, spec({ jobId: "job-2", ttlMs: 10 ** 9 }));
    expect(grantOf(store.take(A)).expiresAt - clock).toBe(LEASE_MAX_TTL_MS);
  });
  it("a higher epoch re-grant revokes the previous token; an equal or lower epoch is refused", () => {
    const store = make();
    store.enqueue(A, spec());
    const first = grantOf(store.take(A));
    expect(store.enqueue(A, spec({ epoch: 1, leaseId: "lease-2" }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ epoch: 2, leaseId: "lease-2" })).ok).toBe(true);
    expect(store.take(A)!.map((f) => f.type)).toEqual(["cancel"]);
    expect(store.verifyToken(first.jobToken, "job-1")).toBe(true);
    const second = grantOf(store.take(A));
    expect(store.verifyToken(first.jobToken, "job-1")).toBe(false);
    expect(store.verifyToken(second.jobToken, "job-1")).toBe(true);
  });
  it("revoke and finish make the token unknown; cancel keeps the lease live and queues one frame", () => {
    const store = make();
    store.enqueue(A, spec());
    const g = grantOf(store.take(A));
    expect(store.cancel("job-1", "operator")).toBe(true);
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(true);
    expect(store.take(A)!.map((f) => f.type)).toEqual(["cancel"]);
    expect(store.take(A)).toBeNull();
    expect(store.finish("job-1")).toBe(true);
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(false);
    store.enqueue(A, spec({ jobId: "job-2" }));
    const h = grantOf(store.take(A));
    expect(store.revoke("job-2")).toBe(true);
    expect(store.verifyToken(h.jobToken, "job-2")).toBe(false);
  });
  it("renews by digest, clamps the ttl, caps total life and rotates the token on the next pull", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: 10_000 }));
    const g = grantOf(store.take(A));
    const renew = (token: string, over = {}) =>
      store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: token, requestedTtlMs: 10 ** 9, ...over });
    expect(renew("wrong-token-" + "y".repeat(30))).toBe("unknown");
    expect(renew(g.jobToken, { epoch: 2 })).toBe("stale");
    clock += 4_000;
    expect(renew(g.jobToken)).toBe("ok");
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(true);
    const regrant = grantOf(store.take(A));
    expect(regrant.expiresAt).toBe(clock + 10_000);
    expect(regrant.jobToken).not.toBe(g.jobToken);
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(true); // within the rotation grace
    expect(store.verifyToken(regrant.jobToken, "job-1")).toBe(true);
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(true); // a read-only check never ends the grace
    clock += TOKEN_GRACE_MS;
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(false);
    clock += LEASE_MAX_LIFE_MS;
    expect(store.verifyToken(regrant.jobToken, "job-1")).toBe(false);
  });
  it("scripts further frames for the next pull, bounded", () => {
    const store = make();
    store.enqueue(A, spec({ trailing: [] }));
    store.take(A);
    expect(store.script("job-1", [{ type: "job", verb: "host.probe", args: {} }])).toBe(true);
    expect(store.take(A)!.map((f) => f.type)).toEqual(["job"]);
    expect(store.script("job-x", [])).toBe(false);
  });
  it("applyBatch is atomic and re-checks token, lease, epoch and ceilings at apply time", () => {
    clock = 1_000_000;
    counter = 0;
    const store = new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, sinkPerJobBytes: 1_000 });
    store.enqueue(A, spec({ ttlMs: 600_000, trailing: [] }));
    const g = grantOf(store.take(A));
    const base = { jobId: "job-1", leaseId: "lease-1", epoch: 1 };
    const chunk = (n: number) => ({ kind: "chunk" as const, frame: base, chunk: { type: "log.chunk" as const, name: "s", offset: 0, data: new Uint8Array(n) } });
    const renew = (token: string) => ({ kind: "renew" as const, frame: { v: 1 as const, type: "lease.renew" as const, ...base, jobToken: token, requestedTtlMs: 5_000 } });
    expect(store.applyBatch("job-1", g.jobToken, [chunk(10), chunk(10)])).toBe("ok");
    expect(store.sinkOf("job-1").length).toBe(2);
    // one bad frame (cumulative ceiling) leaves nothing applied
    expect(store.applyBatch("job-1", g.jobToken, [chunk(10), chunk(900)])).toBe("full");
    expect(store.applyBatch("job-1", g.jobToken, [chunk(10), { ...chunk(10), frame: { ...base, epoch: 2 } }])).toBe("stale");
    expect(store.applyBatch("job-1", g.jobToken, [chunk(10), renew("w".repeat(40))])).toBe("unknown");
    expect(store.sinkOf("job-1").length).toBe(2);
    // a delayed batch after rotation and grace is refused
    expect(store.applyBatch("job-1", g.jobToken, [renew(g.jobToken)])).toBe("ok");
    const next = grantOf(store.take(A));
    clock += TOKEN_GRACE_MS;
    expect(store.applyBatch("job-1", g.jobToken, [chunk(1)])).toBe("unknown");
    expect(store.applyBatch("job-1", next.jobToken, [chunk(1)])).toBe("ok");
  });
  it("applyBatch refuses a batch for a lease that expired since the last call", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: 10_000 }));
    const g = grantOf(store.take(A));
    clock = g.expiresAt;
    const chunk = {
      kind: "chunk" as const,
      frame: { jobId: "job-1", leaseId: "lease-1", epoch: 1 },
      chunk: { type: "log.chunk" as const, name: "s", offset: 0, data: new Uint8Array(1) },
    };
    expect(store.applyBatch("job-1", g.jobToken, [chunk])).toBe("unknown");
    expect(store.sinkOf("job-1")).toEqual([]);
  });
  it("a rejected batch does not end the previous token's grace, and a second renew past the cap makes the batch stale", () => {
    clock = 1_000_000;
    counter = 0;
    const store = new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, sinkPerJobBytes: 1_000 });
    store.enqueue(A, spec({ ttlMs: 600_000, trailing: [] }));
    const t1 = grantOf(store.take(A));
    const base = { jobId: "job-1", leaseId: "lease-1", epoch: 1 };
    const renew = (token: string, ttl = 5_000) => ({ kind: "renew" as const, frame: { v: 1 as const, type: "lease.renew" as const, ...base, jobToken: token, requestedTtlMs: ttl } });
    const chunk = (n: number) => ({ kind: "chunk" as const, frame: base, chunk: { type: "log.chunk" as const, name: "s", offset: 0, data: new Uint8Array(n) } });
    expect(store.applyBatch("job-1", t1.jobToken, [renew(t1.jobToken)])).toBe("ok");
    const t2 = grantOf(store.take(A));
    // under T1 (in grace) a batch carrying T2's renewal and an oversized chunk is rejected as a whole
    expect(store.applyBatch("job-1", t1.jobToken, [renew(t2.jobToken), chunk(5_000)])).toBe("full");
    expect(store.applyBatch("job-1", t1.jobToken, [chunk(10)])).toBe("ok");
    expect(store.sinkOf("job-1").length).toBe(1);
    // a batch whose second renewal passes the total-life cap answers stale and applies nothing
    let token = t2.jobToken;
    for (let i = 0; i < 5; i += 1) {
      clock += 500_000;
      expect(store.applyBatch("job-1", token, [renew(token, 600_000)])).toBe("ok");
      token = grantOf(store.take(A)).jobToken;
    }
    clock += 500_000;
    const before = store.sinkOf("job-1").length;
    expect(store.applyBatch("job-1", token, [chunk(10), renew(token, 600_000), renew(token, 600_000)])).toBe("stale");
    expect(store.sinkOf("job-1").length).toBe(before);
  });
  it("applies the per-job byte ceiling including name and overhead, and frees it on finish", () => {
    const store = make();
    store.enqueue(A, spec());
    store.enqueue(A, spec({ jobId: "job-2" }));
    store.take(A);
    store.take(A);
    const chunk = (n: number) => ({ type: "log.chunk" as const, name: "stdout", offset: 0, data: new Uint8Array(n) });
    expect(store.append("job-1", "lease-1", 1, chunk(MAX_SINK_BYTES_PER_JOB - 200))).toBe("ok");
    expect(store.append("job-1", "lease-1", 1, chunk(100))).toBe("full");
    expect(store.append("job-1", "lease-1", 2, chunk(1))).toBe("stale");
    expect(MAX_SINK_BYTES_TOTAL).toBeGreaterThan(MAX_SINK_BYTES_PER_JOB);
    store.finish("job-1");
    expect(store.append("job-2", "lease-1", 1, chunk(MAX_SINK_BYTES_PER_JOB - 200))).toBe("ok");
  });
  it("zero-byte chunks are not free: repeated empty frames hit the chunk cap", () => {
    const store = make();
    store.enqueue(A, spec());
    store.take(A);
    const empty = { type: "log.chunk" as const, name: "stdout", offset: 0, data: new Uint8Array(0) };
    let ok = 0;
    for (let i = 0; i < MAX_SINK_CHUNKS_PER_JOB + 10; i += 1) {
      if (store.append("job-1", "lease-1", 1, empty) === "ok") ok += 1;
    }
    expect(ok).toBe(MAX_SINK_CHUNKS_PER_JOB);
    expect(store.append("job-1", "lease-1", 1, empty)).toBe("full");
  });
  it("enforces the global ceiling across jobs and frees it when a lease expires", () => {
    clock = 1_000_000;
    counter = 0;
    const store = new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, sinkPerJobBytes: 1_000, sinkTotalBytes: 1_500 });
    for (const jobId of ["job-1", "job-2"]) {
      store.enqueue(A, spec({ jobId, ttlMs: jobId === "job-1" ? 2_000 : 600_000 }));
      store.take(A);
    }
    const chunk = (n: number) => ({ type: "log.chunk" as const, name: "s", offset: 0, data: new Uint8Array(n) });
    expect(store.append("job-1", "lease-1", 1, chunk(800))).toBe("ok");
    expect(store.append("job-2", "lease-1", 1, chunk(800))).toBe("full");
    clock += 2_000;
    expect(store.append("job-2", "lease-1", 1, chunk(800))).toBe("ok");
    expect(store.sinkOf("job-1")).toEqual([]);
  });
  it("accepts a batch as the first call after another job's lease ends and frees its share of the global ceiling", () => {
    clock = 1_000_000;
    counter = 0;
    const store = new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, sinkPerJobBytes: 1_000, sinkTotalBytes: 1_500 });
    store.enqueue(A, spec({ ttlMs: 2_000, trailing: [] }));
    store.enqueue(A, spec({ jobId: "job-2", ttlMs: 600_000, trailing: [] }));
    const first = grantOf(store.take(A));
    const second = grantOf(store.take(A));
    const batch = (jobId: string) => [
      { kind: "chunk" as const, frame: { jobId, leaseId: "lease-1", epoch: 1 }, chunk: { type: "log.chunk" as const, name: "s", offset: 0, data: new Uint8Array(800) } },
    ];
    expect(store.applyBatch("job-1", first.jobToken, batch("job-1"))).toBe("ok");
    expect(store.applyBatch("job-2", second.jobToken, batch("job-2"))).toBe("full");
    expect(store.sinkOf("job-2")).toEqual([]);
    clock += 2_000;
    expect(store.applyBatch("job-2", second.jobToken, batch("job-2"))).toBe("ok");
    expect(store.sinkOf("job-2").length).toBe(1);
    expect(store.sinkOf("job-1")).toEqual([]);
  });
  it("bounds pending cancels and scripted frames", () => {
    const store = make();
    store.enqueue(A, spec({ trailing: [] }));
    store.take(A);
    let accepted = 0;
    for (let i = 0; i < 100_000; i += 1) if (store.cancel("job-1", "operator")) accepted += 1;
    expect(accepted).toBe(MAX_FRAMES_PER_PULL);
    expect(store.take(A)!.length).toBe(MAX_FRAMES_PER_PULL);
    expect(store.script("job-1", Array.from({ length: MAX_FRAMES_PER_PULL + 1 }, () => ({ type: "cancel" as const, reason: "operator" as const })))).toBe(false);
  });
  it("never answers more than MAX_FRAMES_PER_PULL frames and refuses an over-long trailing list", () => {
    const store = make();
    const job = { type: "job" as const, verb: "host.probe", args: {} };
    expect(store.enqueue(A, spec({ trailing: Array.from({ length: MAX_FRAMES_PER_PULL }, () => job) }))).toEqual({ ok: false, reason: "invalid" });
    store.enqueue(A, spec({ trailing: Array.from({ length: MAX_FRAMES_PER_PULL - 1 }, () => job) }));
    expect(store.take(A)!.length).toBe(MAX_FRAMES_PER_PULL);
  });
  it("keeps the previous token valid for a bounded grace, or until the new token is used", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: 600_000 }));
    const g = grantOf(store.take(A));
    const rotate = () => {
      expect(store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: "x".repeat(40), requestedTtlMs: 1000 })).toBe("unknown");
    };
    rotate();
    const renewWith = (token: string) => store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: token, requestedTtlMs: 60_000 });
    expect(renewWith(g.jobToken)).toBe("ok");
    const second = grantOf(store.take(A));
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(true);
    clock += TOKEN_GRACE_MS;
    expect(store.verifyToken(g.jobToken, "job-1")).toBe(false);
    expect(store.verifyToken(second.jobToken, "job-1")).toBe(true);
    // using the new token ends the grace early
    expect(renewWith(second.jobToken)).toBe("ok");
    const third = grantOf(store.take(A));
    expect(store.verifyToken(third.jobToken, "job-1")).toBe(true);
    expect(store.verifyToken(second.jobToken, "job-1")).toBe(true);
    clock += TOKEN_GRACE_MS;
    expect(store.verifyToken(second.jobToken, "job-1")).toBe(false);
  });
  it("verifying the new token (guard check) does not end the previous token's grace; a successful renew does", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: 600_000, trailing: [] }));
    const t1 = grantOf(store.take(A));
    const renew = (token: string) => store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: token, requestedTtlMs: 5_000 });
    expect(renew(t1.jobToken)).toBe("ok");
    const t2 = grantOf(store.take(A));
    // the guard verifies T2, then the body is refused: T1 must still be accepted
    expect(store.verifyToken(t2.jobToken, "job-1")).toBe(true);
    expect(store.verifyToken(t1.jobToken, "job-1")).toBe(true);
    expect(renew(t2.jobToken)).toBe("ok");
    expect(store.verifyToken(t1.jobToken, "job-1")).toBe(false);
  });
  it("refuses an equal or lower epoch after expiry, revoke and finish", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: 3, ttlMs: 2_000 }));
    store.take(A);
    clock += 2_000;
    expect(store.enqueue(A, spec({ epoch: 3, leaseId: "lease-2" }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ epoch: 2, leaseId: "lease-2" }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ epoch: 4, leaseId: "lease-2" })).ok).toBe(true);
    store.take(A);
    store.finish("job-1");
    expect(store.enqueue(A, spec({ epoch: 4, leaseId: "lease-3" }))).toEqual({ ok: false, reason: "stale-epoch" });
  });
  it("remembers every granted epoch for a day, refuses new jobs while that memory is full, and then recovers", () => {
    const store = make();
    for (let i = 0; i < MAX_EPOCH_MARKS; i += 1) {
      expect(store.enqueue(A, spec({ jobId: `job-${i}`, trailing: [] })).ok).toBe(true);
      expect(store.take(A)).not.toBeNull();
      store.finish(`job-${i}`);
    }
    expect(store.enqueue(A, spec({ jobId: "job-0", epoch: 1 }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ jobId: "new-job" }))).toEqual({ ok: false, reason: "queue-full" });
    expect(store.enqueue(A, spec({ jobId: "job-0", epoch: 2 })).ok).toBe(true);
    clock += JOB_MEMORY_MS;
    expect(store.enqueue(A, spec({ jobId: "new-job" })).ok).toBe(true);
  });
  it("a high epoch of one job does not hold back another", () => {
    const store = make();
    store.enqueue(A, spec({ epoch: Number.MAX_SAFE_INTEGER }));
    store.take(A);
    expect(store.enqueue(A, spec({ jobId: "job-2", epoch: 1 })).ok).toBe(true);
  });
  it("answers stale at the total-life cap instead of ok with an unchanged expiry", () => {
    const store = make();
    store.enqueue(A, spec({ ttlMs: LEASE_MAX_TTL_MS }));
    let g = grantOf(store.take(A));
    let result: string = "ok";
    for (let i = 0; i < 10 && result === "ok"; i += 1) {
      clock += 700_000;
      result = store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: g.jobToken, requestedTtlMs: LEASE_MAX_TTL_MS });
      if (result === "ok") g = grantOf(store.take(A));
    }
    expect(result).toBe("stale");
    expect(g.expiresAt).toBe(1_000_000 + LEASE_MAX_LIFE_MS);
  });
  it("ages out queued entries that no runner took", () => {
    const store = make();
    store.enqueue(A, spec());
    clock += MAX_QUEUE_AGE_MS;
    expect(store.take(A)).toBeNull();
    expect(store.enqueue(A, spec()).ok).toBe(true);
    // An entry may ask for less, never for more.
    store.enqueue(A, spec({ jobId: "short", maxQueueAgeMs: 5_000 }));
    store.enqueue(A, spec({ jobId: "long", maxQueueAgeMs: MAX_QUEUE_AGE_MS * 2 }));
    clock += 5_000;
    expect([store.outcomeOf("short").state, store.outcomeOf("long").state]).toEqual(["absent", "pending"]);
    clock += MAX_QUEUE_AGE_MS;
    expect(store.outcomeOf("long").state).toBe("absent");
  });
  it("tells a live lease to stop when a later epoch is accepted, or accepts nothing", () => {
    const store = make();
    store.enqueue(A, spec());
    store.take(A);
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(store.take(A)).toMatchObject([{ type: "cancel", reason: "superseded", leaseId: "lease-1", epoch: 1 }]);
    expect(grantOf(store.take(A)).epoch).toBe(2);
    store.script("job-1", Array.from({ length: MAX_FRAMES_PER_PULL }, () => ({ type: "cancel", reason: "operator" }) as const));
    expect(store.enqueue(A, spec({ leaseId: "lease-3", epoch: 3 }))).toEqual({ ok: false, reason: "queue-full" });
  });
  it("grants a later epoch to another runner only after the first runner has its cancel, or its lease has expired", () => {
    for (const end of ["cancel taken", "lease expired"]) {
      const store = make();
      store.enqueue(A, spec());
      const first = grantOf(store.take(A));
      expect(store.enqueue(B, spec({ leaseId: "lease-2", epoch: 2 })).ok, end).toBe(true);
      expect(store.enqueue(B, spec({ jobId: "job-2" })).ok, end).toBe(true);
      // The other runner pulls first: only a job without an older lease is granted to it.
      expect(grantOf(store.take(B)).jobId, end).toBe("job-2");
      expect(store.take(B), end).toBeNull();
      expect(store.verifyToken(first.jobToken, "job-1"), end).toBe(true);
      if (end === "cancel taken") {
        expect(store.take(A)).toMatchObject([{ type: "cancel", reason: "superseded", leaseId: "lease-1", epoch: 1 }]);
      } else {
        clock = first.expiresAt;
      }
      expect(grantOf(store.take(B)), end).toMatchObject({ jobId: "job-1", leaseId: "lease-2", epoch: 2 });
      expect(store.verifyToken(first.jobToken, "job-1"), end).toBe(false);
    }
  });
});

describe("LeaseStore completed outcomes", () => {
  const OUTCOME = { ok: true, result: { protocolVersion: 1 } };
  const textOf = (bytes: Uint8Array): unknown => JSON.parse(Buffer.from(bytes).toString("utf8"));
  const completeBytes = (read: ReturnType<LeaseStore["outcomeOf"]>): Uint8Array => {
    if (read.state !== "complete") throw new Error(`outcome is ${read.state}, not complete`);
    return read.bytes;
  };
  const grantJob = (store: LeaseStore, over: Partial<LeaseSpec> = {}) => {
    expect(store.enqueue(A, spec({ trailing: [], ...over })).ok).toBe(true);
    return grantOf(store.take(A))!;
  };
  const artifactFrame = (
    jobId: string,
    over: { name?: string; offset?: number; text?: string; final?: boolean } = {},
  ): Extract<BatchFrame, { kind: "chunk" }> => ({
    kind: "chunk",
    frame: { jobId, leaseId: "lease-1", epoch: 1 },
    chunk: {
      type: "artifact",
      name: over.name ?? OUTCOME_ARTIFACT_NAME,
      offset: over.offset ?? 0,
      final: over.final ?? false,
      data: new TextEncoder().encode(over.text ?? ""),
    },
  });
  const applyOutcome = (store: LeaseStore, jobId: string, token: string, text: string): BatchResult =>
    store.applyBatch(jobId, token, [artifactFrame(jobId, { text, final: true })]);
  const appendOutcome = (store: LeaseStore, jobId: string, text: string, offset = 0, final = true) =>
    store.append(jobId, "lease-1", 1, {
      type: "artifact",
      name: OUTCOME_ARTIFACT_NAME,
      offset,
      final,
      data: new TextEncoder().encode(text),
    });

  it("outcome.json is readable after finish and after release", () => {
    const store = make();
    // a queued, not-yet-granted job is pending, not lost
    expect(store.enqueue(A, spec({ jobId: "job-q", trailing: [] })).ok).toBe(true);
    expect(store.outcomeOf("job-q")).toEqual({ state: "pending" });
    expect(store.take(A)).not.toBeNull();
    const g = grantJob(store);
    expect(store.outcomeOf("job-1")).toEqual({ state: "pending" });
    expect(applyOutcome(store, "job-1", g.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    // capture finished the lease: the token no longer answers
    expect(store.isLive("job-1", "lease-1", 1)).toBe(false);
    expect(textOf(completeBytes(store.outcomeOf("job-1")))).toEqual(OUTCOME);
    // a second job: the outcome sits in the sink unfinished, and release captures it
    grantJob(store, { jobId: "job-2" });
    expect(appendOutcome(store, "job-2", JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.revoke("job-2")).toBe(true);
    expect(store.outcomeOf("job-2").state).toBe("complete");
    // mutating the returned copy leaves the stored bytes alone
    const first = completeBytes(store.outcomeOf("job-1"));
    first[0] = 0x7f;
    expect(completeBytes(store.outcomeOf("job-1"))[0]).toBe(0x7b);
    // unknown, empty, null, undefined, non-string and hostile job ids answer absent, never throw
    for (const bad of ["no-such-job", "", null, undefined, 7, {}, { toString(): string { throw new Error("boom"); } }]) {
      expect(store.outcomeOf(bad), JSON.stringify(bad)).toEqual({ state: "absent" });
    }
  });
  it("outcome is readable after lease expiry", () => {
    const store = make();
    grantJob(store, { ttlMs: 2_000 });
    expect(appendOutcome(store, "job-1", JSON.stringify(OUTCOME))).toBe("ok");
    clock += 2_000;
    expect(store.isLive("job-1", "lease-1", 1)).toBe(false);
    expect(textOf(completeBytes(store.outcomeOf("job-1")))).toEqual(OUTCOME);
  });
  it("outcome map evicts the oldest at 65 entries", () => {
    const store = make();
    for (let i = 1; i <= MAX_COMPLETED_OUTCOMES + 1; i += 1) {
      const jobId = `job-${i}`;
      const g = grantJob(store, { jobId });
      expect(applyOutcome(store, jobId, g.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    }
    expect(store.outcomeOf("job-1")).toEqual({ state: "absent" });
    for (let i = 2; i <= MAX_COMPLETED_OUTCOMES + 1; i += 1) {
      expect(store.outcomeOf(`job-${i}`).state, `job-${i}`).toBe("complete");
    }
  });
  it("an outcome over 16 KiB reports too-large, not a truncation", () => {
    const store = make();
    const exact = grantJob(store);
    expect(applyOutcome(store, "job-1", exact.jobToken, "x".repeat(MAX_OUTCOME_BYTES))).toBe("ok");
    const exactRead = store.outcomeOf("job-1");
    expect(exactRead.state).toBe("complete");
    expect(completeBytes(exactRead).byteLength).toBe(MAX_OUTCOME_BYTES);
    const over = grantJob(store, { jobId: "job-2" });
    expect(applyOutcome(store, "job-2", over.jobToken, "y".repeat(MAX_OUTCOME_BYTES + 1))).toBe("ok");
    expect(store.outcomeOf("job-2")).toEqual({ state: "too-large" });
  });
  it("incomplete outcome.json is not captured", () => {
    const incomplete = (apply?: (store: LeaseStore, jobId: string, token: string) => void) => {
      const store = make();
      const g = grantJob(store);
      apply?.(store, "job-1", g.jobToken);
      expect(store.isLive("job-1", "lease-1", 1)).toBe(true);
      expect(store.outcomeOf("job-1")).toEqual({ state: "pending" });
    };
    // no outcome frames sent at all
    incomplete();
    // only a non-outcome artifact, even final, is not captured and does not finish the lease
    incomplete((store, id, token) => expect(store.applyBatch(id, token, [artifactFrame(id, { name: "log.txt", text: "a", final: true })])).toBe("ok"));
    // outcome.json without a final chunk
    incomplete((store, id, token) => expect(store.applyBatch(id, token, [artifactFrame(id, { text: "ab" })])).toBe("ok"));
    // missing offset 0
    incomplete((store, id, token) => expect(store.applyBatch(id, token, [artifactFrame(id, { offset: 2, text: "cd", final: true })])).toBe("ok"));
    // a gap between chunks
    incomplete((store, id, token) =>
      expect(store.applyBatch(id, token, [artifactFrame(id, { text: "ab" }), artifactFrame(id, { offset: 3, text: "ef", final: true })])).toBe("ok"),
    );
    // an overlapping offset
    incomplete((store, id, token) =>
      expect(store.applyBatch(id, token, [artifactFrame(id, { text: "ab", final: true }), artifactFrame(id, { offset: 1, text: "cd", final: true })])).toBe("ok"),
    );
    // the final flag on an earlier non-terminal chunk is not the artifact's end
    incomplete((store, id, token) =>
      expect(store.applyBatch(id, token, [artifactFrame(id, { text: "ab", final: true }), artifactFrame(id, { offset: 2, text: "cd" })])).toBe("ok"),
    );
  });
  it("finish runs once after capture", () => {
    const store = make();
    const g = grantJob(store);
    expect(applyOutcome(store, "job-1", g.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.finish("job-1")).toBe(false);
    expect(store.revoke("job-1")).toBe(false);
    expect(textOf(completeBytes(store.outcomeOf("job-1")))).toEqual(OUTCOME);
  });
  it("a higher-epoch retry reports pending, never the previous attempt's outcome", () => {
    const store = make();
    const g = grantJob(store);
    expect(applyOutcome(store, "job-1", g.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.outcomeOf("job-1").state).toBe("complete");
    // re-enqueue at a higher epoch: the retry is pending and the stale result no longer answers
    expect(store.enqueue(A, spec({ epoch: 2, trailing: [], ttlMs: 2_000 })).ok).toBe(true);
    expect(store.outcomeOf("job-1")).toEqual({ state: "pending" });
    // a retry that never captures a new outcome leaves no stale result behind
    expect(store.take(A)).not.toBeNull();
    clock += 2_000;
    expect(store.outcomeOf("job-1")).toEqual({ state: "absent" });
    // a refused re-enqueue (equal epoch) leaves the captured outcome intact
    const g2 = grantJob(store, { jobId: "job-2" });
    expect(applyOutcome(store, "job-2", g2.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.enqueue(A, spec({ jobId: "job-2", epoch: 1, trailing: [] }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.outcomeOf("job-2").state).toBe("complete");
  });
  it("never reports an older epoch's outcome after the retry expires", () => {
    const sequences: ReadonlyArray<readonly [string, (store: LeaseStore, token: string) => void]> = [
      ["posted while the retry is queued", (store, token) => expect(applyOutcome(store, "job-1", token, JSON.stringify(OUTCOME))).toBe("ok")],
      ["too large, posted while the retry is queued", (store, token) => expect(applyOutcome(store, "job-1", token, "y".repeat(MAX_OUTCOME_BYTES + 1))).toBe("ok")],
      ["left in the sink until the retry is granted", (store) => expect(appendOutcome(store, "job-1", JSON.stringify(OUTCOME))).toBe("ok")],
    ];
    for (const [name, post] of sequences) {
      for (const end of ["expiry", "revoke"]) {
        const store = make();
        const first = grantJob(store);
        expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2, trailing: [], ttlMs: 2_000 })).ok).toBe(true);
        post(store, first.jobToken);
        expect(store.outcomeOf("job-1"), name).toEqual({ state: "pending" });
        // The first lease is told to stop before the retry is granted, unless it ended by itself.
        const next = store.take(A);
        expect(grantOf(next?.[0]?.type === "cancel" ? store.take(A) : next).epoch).toBe(2);
        if (end === "expiry") clock += 2_000;
        else expect(store.revoke("job-1")).toBe(true);
        expect(store.outcomeOf("job-1"), `${name}, ${end}`).toEqual({ state: "absent" });
      }
    }
  });
  it("never reports an older epoch's outcome after a queued retry ages out", () => {
    const store = make();
    const renewed = (epochToken: string): void => {
      expect(store.renew({ v: 1, type: "lease.renew", jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: epochToken, requestedTtlMs: LEASE_MAX_TTL_MS })).toBe("ok");
    };
    const first = grantJob(store, { ttlMs: LEASE_MAX_TTL_MS });
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2, trailing: [] })).ok).toBe(true);
    clock += MAX_QUEUE_AGE_MS / 2;
    renewed(first.jobToken);
    clock += MAX_QUEUE_AGE_MS / 2;
    // The retry has aged out and the older lease is still live: it stays pending and its late post is not kept.
    expect(store.isLive("job-1", "lease-1", 1)).toBe(true);
    expect(store.outcomeOf("job-1")).toEqual({ state: "pending" });
    expect(applyOutcome(store, "job-1", first.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.outcomeOf("job-1")).toEqual({ state: "absent" });
  });
  it("reports the retry's own outcome, and a refused retry leaves the live lease's outcome its own", () => {
    const store = make();
    const first = grantJob(store);
    // Refused submissions of a job do not supersede its live lease.
    expect(store.enqueue(A, spec({ epoch: 1, trailing: [] }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ epoch: Number.NaN, trailing: [] }))).toEqual({ ok: false, reason: "invalid" });
    expect(applyOutcome(store, "job-1", first.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.outcomeOf("job-1").state).toBe("complete");
    const second = grantJob(store, { epoch: 2 });
    const post = artifactFrame("job-1", { text: "{}", final: true });
    expect(store.applyBatch("job-1", second.jobToken, [{ ...post, frame: { ...post.frame, epoch: 2 } }])).toBe("ok");
    expect(textOf(completeBytes(store.outcomeOf("job-1")))).toEqual({});
  });
  it("a cancel of a job with a live lease and a queued retry closes both and reports the live lease's outcome", () => {
    const store = make();
    const first = grantJob(store);
    expect(store.enqueue(A, spec({ leaseId: "lease-2", epoch: 2 })).ok).toBe(true);
    expect(store.cancel("job-1", "operator")).toBe(true);
    expect(store.take(A)).toMatchObject([{ type: "cancel", epoch: 1, reason: "superseded" }, { type: "cancel", epoch: 1, reason: "operator" }]);
    expect(applyOutcome(store, "job-1", first.jobToken, JSON.stringify(OUTCOME))).toBe("ok");
    expect(store.take(A)).toBeNull();
    expect(textOf(completeBytes(store.outcomeOf("job-1")))).toEqual(OUTCOME);
    expect(store.enqueue(A, spec({ leaseId: "lease-3", epoch: 3 }))).toEqual({ ok: false, reason: "cancelled" });
  });
  it("a cancel that comes after the job aged out or expired changes nothing", () => {
    const store = make();
    expect(store.enqueue(A, spec()).ok).toBe(true);
    clock += MAX_QUEUE_AGE_MS;
    expect(store.cancel("job-1", "operator")).toBe(false);
    grantJob(store, { ttlMs: 2_000 });
    clock += 2_000;
    expect(store.cancel("job-1", "operator")).toBe(false);
    expect(store.enqueue(A, spec({ epoch: 2 })).ok).toBe(true);
  });
  it("stale epoch and duplicate job refusals unchanged", () => {
    clock = 1_000_000;
    counter = 0;
    const store = new LeaseStore({ now: () => clock, randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`, sinkPerJobBytes: 200 });
    const g = grantJob(store);
    const outcome = artifactFrame("job-1", { text: "x".repeat(100), final: true });
    // stale epoch, wrong lease id, unknown bearer, over-ceiling sink: refused with nothing applied and nothing captured
    expect(store.applyBatch("job-1", g.jobToken, [{ ...outcome, frame: { jobId: "job-1", leaseId: "lease-1", epoch: 2 } }])).toBe("stale");
    expect(store.applyBatch("job-1", g.jobToken, [{ ...outcome, frame: { jobId: "job-1", leaseId: "lease-9", epoch: 1 } }])).toBe("stale");
    expect(store.applyBatch("job-1", "w".repeat(40), [outcome])).toBe("unknown");
    expect(store.applyBatch("job-1", g.jobToken, [outcome])).toBe("full");
    expect(store.outcomeOf("job-1")).toEqual({ state: "pending" });
    // a queued job refused as a duplicate stays queued
    expect(store.enqueue(A, spec({ jobId: "job-2", trailing: [] })).ok).toBe(true);
    expect(store.enqueue(A, spec({ jobId: "job-2", trailing: [] }))).toEqual({ ok: false, reason: "duplicate" });
    // equal or lower epochs are refused after finish and after expiry
    expect(store.finish("job-1")).toBe(true);
    expect(store.enqueue(A, spec({ jobId: "job-1", epoch: 1, trailing: [] }))).toEqual({ ok: false, reason: "stale-epoch" });
    expect(store.enqueue(A, spec({ jobId: "job-1", epoch: 2, trailing: [] })).ok).toBe(true);
    while (store.take(A) !== null) { /* drain the queued re-grants so they do not disturb the expiry check */ }
    grantJob(store, { jobId: "job-3", ttlMs: 2_000 });
    clock += 2_000;
    expect(store.enqueue(A, spec({ jobId: "job-3", epoch: 1, trailing: [] }))).toEqual({ ok: false, reason: "stale-epoch" });
  });
});

describe("LeaseStore batch clock", () => {
  /** A store whose clock counts its reads and moves `step` on each one. */
  const counted = () => {
    const time = { at: 1_000_000, step: 0, reads: 0 };
    let tokens = 0;
    const store = new LeaseStore({
      now: () => {
        time.reads += 1;
        time.at += time.step;
        return time.at;
      },
      randomToken: () => `token-${(tokens += 1)}-${"x".repeat(40)}`,
    });
    store.enqueue(A, spec({ ttlMs: 2_000 }));
    return { store, time, first: grantOf(store.take(A)) };
  };
  const base = { jobId: "job-1", leaseId: "lease-1", epoch: 1 };
  const logChunk: BatchFrame = { kind: "chunk", frame: base, chunk: { type: "log.chunk", name: "s", offset: 0, data: new Uint8Array([1]) } };
  const renewWith = (jobToken: string): BatchFrame => ({ kind: "renew", frame: { v: 1, type: "lease.renew", ...base, jobToken, requestedTtlMs: 5_000 } });

  it("the number of clock reads does not grow with the frames of a batch", () => {
    const readsFor = (pairs: number): number => {
      const { store, time, first } = counted();
      store.renew({ v: 1, type: "lease.renew", ...base, jobToken: first.jobToken, requestedTtlMs: 5_000 });
      const second = grantOf(store.take(A));
      // Renewals under the previous token are judged against the clock.
      const frames = Array.from({ length: pairs }, () => [renewWith(first.jobToken), logChunk]).flat();
      time.reads = 0;
      expect(store.applyBatch("job-1", second.jobToken, frames)).toBe("ok");
      expect(store.sinkOf("job-1")).toHaveLength(pairs);
      return time.reads;
    };
    expect(readsFor(16)).toBe(readsFor(1));
  });
  it("a lease that ends while a batch is applied keeps the whole batch", () => {
    const { store, time, first } = counted();
    time.at = first.expiresAt - 3;
    time.step = 1;
    expect(store.applyBatch("job-1", first.jobToken, [logChunk, logChunk, logChunk])).toBe("ok");
    expect(store.sinkOf("job-1")).toHaveLength(3);
  });
});

describe("LeaseStore single clock reading", () => {
  /** A store whose first clock read of a call is `first` and every later one is long past it. */
  const jumping = () => {
    const time = { first: 1_000_000, reads: 0 };
    let tokens = 0;
    const store = new LeaseStore({
      now: () => (time.reads++ === 0 ? time.first : time.first + 60_000),
      randomToken: () => `token-${(tokens += 1)}-${"x".repeat(40)}`,
    });
    store.enqueue(A, spec({ ttlMs: 2_000 }));
    time.reads = 0;
    const grant = grantOf(store.take(A));
    /** Start a call one millisecond before the lease ends. */
    const arm = (): void => {
      time.first = grant.expiresAt - 1;
      time.reads = 0;
    };
    return { store, time, grant, arm };
  };
  const base = { jobId: "job-1", leaseId: "lease-1", epoch: 1 };
  const renewal = (jobToken: string) => ({ v: 1, type: "lease.renew", ...base, jobToken, requestedTtlMs: 2_000 }) as const;
  const chunk: BatchFrame = { kind: "chunk", frame: base, chunk: { type: "log.chunk", name: "s", offset: 0, data: new Uint8Array([1]) } };

  it.each([
    ["renew", (s: LeaseStore, token: string) => s.renew(renewal(token))],
    ["applyBatch", (s: LeaseStore, token: string) => s.applyBatch("job-1", token, [chunk, { kind: "renew", frame: renewal(token) }])],
  ])("%s extends the lease from the time its expiry was judged at", (_name, call) => {
    const { store, time, grant, arm } = jumping();
    arm();
    expect(call(store, grant.jobToken)).toBe("ok");
    expect(time.reads).toBe(1);
    time.first = grant.expiresAt - 1;
    time.reads = 0;
    expect(grantOf(store.take(A)).expiresAt).toBe(grant.expiresAt - 1 + 2_000);
  });
  it("take and verifyToken read the clock once", () => {
    const { store, time, grant, arm } = jumping();
    time.reads = 0;
    expect(store.renew(renewal(grant.jobToken))).toBe("ok");
    arm();
    grantOf(store.take(A));
    expect(time.reads).toBe(1);
    arm();
    expect(store.verifyToken(grant.jobToken, "job-1")).toBe(true);
    expect(time.reads).toBe(1);
  });
  it("applyBatch on an ended lease answers unknown and applies nothing", () => {
    let at = 1_000_000;
    const store = new LeaseStore({ now: () => at, randomToken: () => "t".repeat(48) });
    store.enqueue(A, spec({ ttlMs: 2_000 }));
    const grant = grantOf(store.take(A));
    at = grant.expiresAt;
    expect(store.applyBatch("job-1", grant.jobToken, [chunk, { kind: "renew", frame: renewal(grant.jobToken) }])).toBe("unknown");
    expect(store.sinkOf("job-1")).toHaveLength(0);
  });
});

describe("job token verifier", () => {
  it("answers ok only for the live token of that job; everything else is unknown", () => {
    const store = make();
    const verifier = createJobTokenVerifier(() => store);
    store.enqueue(A, spec());
    store.enqueue(A, spec({ jobId: "job-2" }));
    const g1 = grantOf(store.take(A));
    const g2 = grantOf(store.take(A));
    const unknown = { ok: false, reason: "unknown" };
    expect(verifier.verify(g1.jobToken, "job-1")).toEqual({ ok: true });
    expect(verifier.verify(g1.jobToken, "job-2")).toEqual(unknown);
    expect(verifier.verify(g2.jobToken, "job-1")).toEqual(unknown);
    expect(verifier.verify("nope-" + "z".repeat(40), "job-1")).toEqual(unknown);
    expect(verifier.verify(g1.jobToken, "job-missing")).toEqual(unknown);
    expect(verifier.verify(undefined as never, 7 as never)).toEqual(unknown);
    store.revoke("job-1");
    expect(verifier.verify(g1.jobToken, "job-1")).toEqual(unknown);
    clock += LEASE_MAX_TTL_MS;
    expect(verifier.verify(g2.jobToken, "job-2")).toEqual(unknown);
  });
  it("a throwing store is unknown, never a throw", () => {
    const verifier = createJobTokenVerifier(() => { throw new Error("boom"); });
    expect(verifier.verify("t".repeat(40), "job-1")).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("readPullVerbs", () => {
  it("accepts hostd's body and refuses other shapes", () => {
    expect(readPullVerbs({ v: 1, verbs: ["host.probe", "gate.poll"] })).toEqual(["host.probe", "gate.poll"]);
    expect(readPullVerbs({ v: 1, verbs: [] })).toEqual([]);
    for (const bad of [null, [], {}, { v: 1 }, { v: 2, verbs: [] }, { v: 1, verbs: "x" }, { v: 1, verbs: [1] }, { v: 1, verbs: ["bad verb"] },
      { v: 1, verbs: [], extra: 1 }, { v: 1, verbs: Array.from({ length: 65 }, () => "a") }]) {
      expect(readPullVerbs(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

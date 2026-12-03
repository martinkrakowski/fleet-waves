import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  INVARIANT_IDS,
  evaluateInvariants,
  type InvariantSnapshot,
  type InvariantThresholds,
} from "../invariant-checks.js";

const NOW = "2026-12-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const minutesAgo = (m: number, extraMs = 0): string =>
  new Date(NOW_MS - m * 60_000 - extraMs).toISOString();

function healthy(): Record<string, unknown> {
  return {
    gatingStalls: [],
    worktreeCapacity: { available: 10, active: 2 },
    diskFreeGiB: [{ root: "/a", freeGiB: 100 }],
    creditBalance: { usd: 50 },
    seatStats: [{ seat: "glm", errors: 0, total: 10 }],
    driverRestarts: [],
    driverLease: { present: true, lapsed: false, activeRuns: 3 },
    haltMarker: { state: "clear" },
    journalIntegrity: { corruptCount: 0 },
    activeRunWorktrees: [],
    passTimings: [
      { durationMs: 20_000, slowestPhase: "gate-poll", slowestPhaseCalls: 4 },
      { durationMs: 30_000, slowestPhase: "gate-poll", slowestPhaseCalls: 5 },
      { durationMs: 25_000, slowestPhase: "pr-ops", slowestPhaseCalls: 2 },
    ],
    seatChains: [{ role: "fix", steps: 2, usable: 2, unavailable: [] }],
    worktreeGc: { state: "enabled" },
  };
}

function run(
  overrides: Record<string, unknown> = {},
  thresholds: unknown = undefined,
  now = NOW,
) {
  const snap = { ...healthy(), ...overrides } as unknown as InvariantSnapshot;
  return evaluateInvariants(
    snap,
    (thresholds === undefined
      ? { minFreeDiskGiB: { "/a": 10 } }
      : thresholds) as Partial<InvariantThresholds> | undefined,
    now,
    types.isProxy,
  );
}

function verdictOf(
  id: string,
  overrides: Record<string, unknown>,
  thresholds?: unknown,
): string {
  return run(overrides, thresholds).find((r) => r.id === id)!.verdict;
}

const UNAVAILABLE = { unavailable: true, reason: "command-failed" };

describe("evaluateInvariants shape", () => {
  it("returns ok for every invariant on a healthy snapshot, in order", () => {
    const r = run();
    expect(r.map((x) => x.id)).toEqual([...INVARIANT_IDS]);
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("ok"));
    expect(r.every((x) => x.observedAt === NOW)).toBe(true);
  });

  it("returns an unknown verdict per check in order for an all-unavailable snapshot", () => {
    const all = Object.fromEntries(
      Object.keys(healthy()).map((k) => [k, { unavailable: true }]),
    );
    const r = run(all);
    expect(r.map((x) => x.id)).toEqual([...INVARIANT_IDS]);
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
  });

  it("bounds evidence to 8 items of at most 200 characters", () => {
    const roots = Array.from({ length: 30 }, (_, i) => ({
      root: `${"x".repeat(200)}${i}`,
      freeGiB: 0,
    }));
    const minFreeDiskGiB = Object.fromEntries(roots.map((x) => [x.root, 10]));
    const r = run({ diskFreeGiB: roots }, { minFreeDiskGiB });
    const inv3 = r[2]!;
    expect(inv3.verdict).toBe("fail");
    expect(inv3.evidence).toEqual(["roots-below-min=30"]);
    expect(JSON.stringify(inv3.evidence)).not.toContain("xxxx");
    expect(inv3.evidence.length).toBeLessThanOrEqual(8);
    for (const r2 of r)
      for (const e of r2.evidence) expect(e.length).toBeLessThanOrEqual(200);
  });
});

describe("INV1 gating stalls", () => {
  const stalls = (n: number, ageMin: number, jobPresent = true) =>
    Array.from({ length: n }, (_, i) => ({
      runId: `r${i}`,
      gatingSinceIso: minutesAgo(ageMin),
      jobPresent,
    }));
  it("fails at exactly the min count of stalled runs and ok one below", () => {
    expect(verdictOf("INV1", { gatingStalls: stalls(5, 31) })).toBe("fail");
    expect(verdictOf("INV1", { gatingStalls: stalls(4, 31) })).toBe("ok");
  });
  it("treats exactly the stall minutes as stalled and 1 ms less as not stalled", () => {
    expect(verdictOf("INV1", { gatingStalls: stalls(5, 30) })).toBe("fail");
    const young = Array.from({ length: 5 }, (_, i) => ({
      runId: `r${i}`,
      gatingSinceIso: minutesAgo(30, -1),
      jobPresent: true,
    }));
    expect(verdictOf("INV1", { gatingStalls: young })).toBe("ok");
  });
  it("counts a missing job as stalled only after the grace period", () => {
    expect(verdictOf("INV1", { gatingStalls: stalls(5, 0, false) })).toBe("ok");
    expect(verdictOf("INV1", { gatingStalls: stalls(5, 1, false) })).toBe("ok");
    expect(verdictOf("INV1", { gatingStalls: stalls(5, 2, false) })).toBe("fail");
    expect(
      verdictOf("INV1", { gatingStalls: stalls(5, 1, false) }, { missingJobGraceMinutes: 0 }),
    ).toBe("fail");
  });
  it("honours custom thresholds", () => {
    expect(
      verdictOf(
        "INV1",
        { gatingStalls: stalls(2, 11) },
        { gatingStallMinutes: 10, gatingStallMinCount: 2 },
      ),
    ).toBe("fail");
    expect(
      verdictOf(
        "INV1",
        { gatingStalls: stalls(2, 9) },
        { gatingStallMinutes: 10, gatingStallMinCount: 2 },
      ),
    ).toBe("ok");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV1", { gatingStalls: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV2 worktree margin", () => {
  it("fails below the margin and is ok at exactly the margin", () => {
    expect(
      verdictOf("INV2", { worktreeCapacity: { available: 5, active: 3 } }),
    ).toBe("ok");
    expect(
      verdictOf("INV2", { worktreeCapacity: { available: 5, active: 4 } }),
    ).toBe("fail");
  });
  it("honours a custom margin including zero", () => {
    expect(
      verdictOf(
        "INV2",
        { worktreeCapacity: { available: 3, active: 3 } },
        { worktreeMargin: 0 },
      ),
    ).toBe("ok");
    expect(
      verdictOf(
        "INV2",
        { worktreeCapacity: { available: 3, active: 4 } },
        { worktreeMargin: 0 },
      ),
    ).toBe("fail");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV2", { worktreeCapacity: UNAVAILABLE })).toBe(
      "unknown",
    );
  });
});

describe("INV3 free disk", () => {
  it("is unknown, not ok, when no minimum is configured", () => {
    const r = evaluateInvariants(
      { ...healthy(), diskFreeGiB: [{ root: "/a", freeGiB: 1000 }] } as unknown as InvariantSnapshot,
      undefined,
      NOW,
      types.isProxy,
    ).find((x) => x.id === "INV3")!;
    expect(r.verdict).toBe("unknown");
    expect(verdictOf("INV3", {}, { minFreeDiskGiB: {} })).toBe("unknown");
  });
  const thr = { minFreeDiskGiB: { "/a": 20 } };
  it("is ok at exactly the minimum and fails just below", () => {
    expect(
      verdictOf("INV3", { diskFreeGiB: [{ root: "/a", freeGiB: 20 }] }, thr),
    ).toBe("ok");
    expect(
      verdictOf("INV3", { diskFreeGiB: [{ root: "/a", freeGiB: 19.99 }] }, thr),
    ).toBe("fail");
  });
  it("names counts, never root paths, in the evidence", () => {
    const r = run(
      { diskFreeGiB: [{ root: "/secret/path", freeGiB: 1 }] },
      { minFreeDiskGiB: { "/secret/path": 20, "/other": 5 } },
    );
    expect(r[2]!.evidence).toEqual(["roots-below-min=1"]);
    const m = run(
      { diskFreeGiB: [{ root: "/a", freeGiB: 100 }] },
      { minFreeDiskGiB: { "/a": 20, "/secret/other": 5 } },
    );
    expect(m[2]).toMatchObject({ verdict: "unknown", evidence: ["roots-missing=1"] });
  });
  it("is unknown when a configured root is missing from the reading", () => {
    expect(
      verdictOf("INV3", { diskFreeGiB: [{ root: "/b", freeGiB: 100 }] }, thr),
    ).toBe("unknown");
  });
  it("fails rather than unknown when another root is below its minimum", () => {
    expect(
      verdictOf(
        "INV3",
        { diskFreeGiB: [{ root: "/b", freeGiB: 1 }] },
        { minFreeDiskGiB: { "/a": 20, "/b": 5 } },
      ),
    ).toBe("fail");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV3", { diskFreeGiB: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV4 credit", () => {
  it("is ok at exactly the minimum and fails below", () => {
    expect(verdictOf("INV4", { creditBalance: { usd: 5 } })).toBe("ok");
    expect(verdictOf("INV4", { creditBalance: { usd: 4.99 } })).toBe("fail");
  });
  it("honours a custom minimum", () => {
    expect(
      verdictOf("INV4", { creditBalance: { usd: 9 } }, { creditMinUsd: 10 }),
    ).toBe("fail");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV4", { creditBalance: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV5 seat error rate", () => {
  it("is ok at exactly the max rate and fails above it", () => {
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 3, total: 12 }] }),
    ).toBe("ok");
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 4, total: 12 }] }),
    ).toBe("fail");
  });
  it("does not fail below the minimum sample", () => {
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 1, total: 1 }] }),
    ).toBe("ok");
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 9, total: 9 }] }),
    ).toBe("ok");
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 10, total: 10 }] }),
    ).toBe("fail");
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 3, total: 3 }] }, { seatMinSample: 3 }),
    ).toBe("fail");
  });
  it("ignores seats with no traffic", () => {
    expect(
      verdictOf("INV5", { seatStats: [{ seat: "s", errors: 0, total: 0 }] }),
    ).toBe("ok");
  });
  it("fails when any one seat is over the rate", () => {
    const stats = [
      { seat: "a", errors: 0, total: 10 },
      { seat: "b", errors: 9, total: 10 },
    ];
    expect(verdictOf("INV5", { seatStats: stats })).toBe("fail");
  });
  it("puts counts in the evidence and never a seat id", () => {
    const r = run({ seatStats: [{ seat: "client-acme-secret-seat", errors: 9, total: 10 }] }).find((x) => x.id === "INV5")!;
    expect(r.verdict).toBe("fail");
    expect(JSON.stringify(r.evidence)).not.toContain("acme");
    expect(r.evidence[0]).toBe("seatsHigh=1 seats=1");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV5", { seatStats: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV6 driver restarts", () => {
  it("is ok at exactly the max restarts and fails one over", () => {
    expect(
      verdictOf("INV6", {
        driverRestarts: [1, 2, 3].map((m) => minutesAgo(m)),
      }),
    ).toBe("ok");
    expect(
      verdictOf("INV6", {
        driverRestarts: [1, 2, 3, 4].map((m) => minutesAgo(m)),
      }),
    ).toBe("fail");
  });
  it("counts a restart exactly at the window start and not 1 ms before it", () => {
    const at = [60, 2, 3, 4].map((m) => minutesAgo(m));
    expect(verdictOf("INV6", { driverRestarts: at })).toBe("fail");
    const before = [
      minutesAgo(60, 1),
      minutesAgo(2),
      minutesAgo(3),
      minutesAgo(4),
    ];
    expect(verdictOf("INV6", { driverRestarts: before })).toBe("ok");
  });
  it("does not count restarts in the future", () => {
    const future = [1, 2, 3, 4].map((m) => minutesAgo(-m));
    expect(verdictOf("INV6", { driverRestarts: future })).toBe("ok");
  });
  it("honours a custom window", () => {
    const r = [1, 2].map((m) => minutesAgo(m));
    expect(
      verdictOf(
        "INV6",
        { driverRestarts: r },
        { driverRestartWindow: { windowMinutes: 5, maxRestarts: 1 } },
      ),
    ).toBe("fail");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV6", { driverRestarts: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV7 driver lease", () => {
  it("fails when runs are active and the lease is absent or lapsed", () => {
    expect(
      verdictOf("INV7", {
        driverLease: { present: false, lapsed: false, activeRuns: 1 },
      }),
    ).toBe("fail");
  });
  const lapsedFor = (m: number | undefined, extra: Record<string, unknown> = {}) => ({
    driverLease: {
      present: true,
      lapsed: true,
      activeRuns: 3,
      ...(m === undefined ? {} : { leaseUntilIso: minutesAgo(m) }),
      ...extra,
    },
  });
  it("is ok when the lease lapsed 2 minutes ago", () => {
    expect(verdictOf("INV7", lapsedFor(2))).toBe("ok");
  });
  it("fails when the lease lapsed 20 minutes ago", () => {
    expect(verdictOf("INV7", lapsedFor(20))).toBe("fail");
  });
  it("fails at exactly the lapse threshold", () => {
    expect(verdictOf("INV7", lapsedFor(15))).toBe("fail");
  });
  it("honours a configured lapse threshold", () => {
    expect(verdictOf("INV7", lapsedFor(20), { driverLeaseLapseMinutes: 30 })).toBe("ok");
    expect(verdictOf("INV7", lapsedFor(5), { driverLeaseLapseMinutes: 1 })).toBe("fail");
  });
  it("is unknown when lapsed with no expiry time", () => {
    expect(verdictOf("INV7", lapsedFor(undefined))).toBe("unknown");
  });
  it("is malformed-unknown for an unparseable expiry and rejects a bad threshold", () => {
    expect(verdictOf("INV7", lapsedFor(2, { leaseUntilIso: "soon" }))).toBe("unknown");
    expect(verdictOf("INV7", lapsedFor(2), { driverLeaseLapseMinutes: 0 })).toBe("unknown");
  });
  it("is ok with no active runs even when the lease is lapsed", () => {
    expect(
      verdictOf("INV7", {
        driverLease: { present: false, lapsed: true, activeRuns: 0 },
      }),
    ).toBe("ok");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV7", { driverLease: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV8 halt marker", () => {
  it("fails only when unreadable", () => {
    expect(verdictOf("INV8", { haltMarker: { state: "unreadable" } })).toBe(
      "fail",
    );
    expect(verdictOf("INV8", { haltMarker: { state: "halted" } })).toBe("ok");
    expect(verdictOf("INV8", { haltMarker: { state: "clear" } })).toBe("ok");
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV8", { haltMarker: UNAVAILABLE })).toBe("unknown");
  });
});

describe("INV9 journal integrity", () => {
  it("fails at one corrupt record and is ok at zero", () => {
    expect(verdictOf("INV9", { journalIntegrity: { corruptCount: 1 } })).toBe(
      "fail",
    );
    expect(verdictOf("INV9", { journalIntegrity: { corruptCount: 0 } })).toBe(
      "ok",
    );
  });
  it("is unknown when unavailable", () => {
    expect(verdictOf("INV9", { journalIntegrity: UNAVAILABLE })).toBe(
      "unknown",
    );
  });
});

describe("INV10 active run without a worktree", () => {
  const run10 = (rows: unknown, thresholds?: unknown) => {
    const r = run({ activeRunWorktrees: rows }, thresholds).find((x) => x.id === "INV10")!;
    return r;
  };
  const placed = (existence: string, over: Record<string, unknown> = {}) => ({
    runId: "run-1",
    state: "gating",
    enteredAtIso: minutesAgo(60),
    hasPlacement: true,
    existence,
    ...over,
  });
  const unplaced = (minutes: number, over: Record<string, unknown> = {}) => ({
    runId: "run-2",
    state: "running",
    enteredAtIso: minutesAgo(minutes),
    hasPlacement: false,
    ...over,
  });

  it("is ok with no active run and with every recorded worktree present", () => {
    expect(run10([]).verdict).toBe("ok");
    const r = run10([placed("present"), placed("present", { runId: "run-3", state: "fixing" })]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["phantoms=0", "unknown=0", "active=2", "grace=15"]);
  });

  it("fails on a recorded worktree that is absent, whatever the grace", () => {
    const r = run10([placed("present"), placed("absent", { enteredAtIso: minutesAgo(1) })]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence[0]).toBe("phantoms=1");
  });

  it("judges a run with no recorded worktree by the grace window", () => {
    expect(run10([unplaced(14)]).verdict).toBe("ok");
    expect(run10([unplaced(15)]).verdict).toBe("fail");
    expect(run10([unplaced(5)], { phantomRunGraceMinutes: 5, minFreeDiskGiB: { "/a": 10 } }).verdict).toBe("fail");
  });

  it("is unknown, never ok, for an unanswered probe, and fail still wins over unknown", () => {
    expect(run10([placed("unknown")]).verdict).toBe("unknown");
    expect(run10([placed("present"), placed("unknown")]).evidence[1]).toBe("unknown=1");
    expect(run10([placed("unknown"), placed("absent", { runId: "run-9" })]).verdict).toBe("fail");
  });

  it("is unknown when the probe is unavailable and malformed on a bad row", () => {
    expect(verdictOf("INV10", { activeRunWorktrees: UNAVAILABLE })).toBe("unknown");
    for (const bad of [
      "x",
      {},
      [null],
      [{ runId: 1, state: "running", hasPlacement: true }],
      [placed("maybe")],
      [placed("present", { hasPlacement: "yes" })],
      [placed("present", { enteredAtIso: "later" })],
      [{ runId: "r", state: "running", hasPlacement: false }],
    ]) {
      const r = run10(bad);
      expect(r.verdict).toBe("unknown");
      expect(r.evidence).toEqual(["refusal:malformed-field"]);
    }
  });

  it("keeps ids out of the evidence and ignores states the guard does not cover", () => {
    const r = run10([placed("absent", { runId: "run-secret-id" }), placed("absent", { state: "parked" })]);
    expect(JSON.stringify(r.evidence)).not.toContain("run-secret-id");
    expect(r.evidence[0]).toBe("phantoms=1");
  });

  it("refuses an out-of-range grace threshold", () => {
    for (const bad of [0, -1, 1.5, 5000, "15"]) {
      const r = run({}, { phantomRunGraceMinutes: bad });
      expect(r.every((x) => x.verdict === "unknown")).toBe(true);
    }
  });

  it("refuses an array-hole or enormous probe like every other probe", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(run10([placed("present"), , placed("present")] as unknown as unknown[]).verdict).toBe("unknown");
    expect(run10(Array.from({ length: 600 }, () => placed("present"))).verdict).toBe("unknown");
  });
});

describe("INV11 slow pass", () => {
  const pass = (seconds: number, phase: string | null = "gate-poll", calls = 3) => ({
    durationMs: seconds * 1000,
    slowestPhase: phase,
    slowestPhaseCalls: calls,
  });
  const inv11 = (passTimings: unknown, thresholds?: unknown) =>
    run({ passTimings }, thresholds ?? { minFreeDiskGiB: { "/a": 10 } }).find((r) => r.id === "INV11")!;

  it("is ok when the median and the slowest pass are within their limits", () => {
    const r = inv11([pass(30), pass(60), pass(90)]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toContain("passes=3");
  });

  it("fails when the median of the window exceeds the limit, naming the slowest phase and its calls", () => {
    const r = inv11([pass(130), pass(200, "diff-check", 41), pass(150)]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("p50s=150 max=120");
    expect(r.evidence).toContain("slowestPhase=diff-check calls=41");
  });

  it("fails on any single pass over the hard limit even when the median is fine", () => {
    const r = inv11([pass(10), pass(20), pass(901, "remote-probe", 120)]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("slowestPhase=remote-probe calls=120");
  });

  it("is ok at exactly the limits", () => {
    expect(inv11([pass(120), pass(120), pass(900)]).verdict).toBe("ok");
  });

  it("judges a short window by its median too, so one slow pass fails", () => {
    expect(inv11([pass(500)]).verdict).toBe("fail");
    expect(inv11([pass(100), pass(900)]).verdict).toBe("fail");
    expect(inv11([pass(100)]).verdict).toBe("ok");
  });

  it("uses the mean of the two middle values for an even window", () => {
    const r = inv11([pass(10), pass(10), pass(130), pass(130)], { minFreeDiskGiB: { "/a": 10 }, slowPassP50Seconds: 60 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("p50s=70 max=60");
  });

  it("reads only the last window of passes", () => {
    const old = Array.from({ length: 5 }, () => pass(800));
    const recent = [pass(10), pass(10), pass(10)];
    expect(inv11([...old, ...recent], { minFreeDiskGiB: { "/a": 10 }, slowPassWindow: 3 }).verdict).toBe("ok");
    expect(inv11([...old, ...recent], { minFreeDiskGiB: { "/a": 10 }, slowPassWindow: 8 }).verdict).toBe("fail");
  });

  it("honours policy thresholds", () => {
    const passes = [pass(50), pass(50), pass(50)];
    expect(inv11(passes, { minFreeDiskGiB: { "/a": 10 }, slowPassP50Seconds: 40 }).verdict).toBe("fail");
    expect(inv11(passes, { minFreeDiskGiB: { "/a": 10 }, slowPassMaxSeconds: 40 }).verdict).toBe("fail");
  });

  it("is unknown when any of the last window passes has no timing, even if the timed rest looks fine", () => {
    const untimed = { durationMs: null, slowestPhase: null, slowestPhaseCalls: 0 };
    expect(inv11([pass(10), pass(10), untimed]).verdict).toBe("unknown");
    expect(inv11([untimed, pass(10), pass(10), pass(10)], { minFreeDiskGiB: { "/a": 10 }, slowPassWindow: 3 }).verdict).toBe("ok");
  });

  it("is unknown, never ok, with no timed pass, an unavailable probe, or a malformed row", () => {
    expect(inv11([]).verdict).toBe("unknown");
    expect(inv11({ unavailable: true }).verdict).toBe("unknown");
    expect(inv11([{ durationMs: -1, slowestPhase: null, slowestPhaseCalls: 0 }]).verdict).toBe("unknown");
    expect(inv11([{ durationMs: 1, slowestPhase: "Bad Phase!", slowestPhaseCalls: 0 }]).verdict).toBe("unknown");
    expect(inv11([{ durationMs: 1, slowestPhase: null, slowestPhaseCalls: 1.5 }]).verdict).toBe("unknown");
    expect(inv11("slow").verdict).toBe("unknown");
  });

  it("names no phase when none spent time, and refuses invalid thresholds as unknown", () => {
    expect(inv11([pass(1000, null, 0), pass(1, null, 0), pass(1, null, 0)]).evidence).toContain("slowestPhase=none calls=0");
    expect(inv11([pass(1)], { slowPassWindow: 0 }).verdict).toBe("unknown");
    expect(inv11([pass(1)], { slowPassP50Seconds: 1.5 }).verdict).toBe("unknown");
  });
});

describe("refusals", () => {
  it("returns unknown when a probe reports a failed or empty command", () => {
    for (const reason of ["command-failed", "command-empty"]) {
      const r = run({ creditBalance: { unavailable: true, reason } });
      expect(r[3]).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:probe-unavailable"],
      });
    }
  });
  it("returns unknown when a probe reports an unreadable file", () => {
    const r = run({
      haltMarker: { unavailable: true, reason: "unreadable-file" },
    });
    expect(r[7]).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:probe-unavailable"],
    });
  });
  it("returns unknown when a probe reports a timeout", () => {
    const r = run({
      journalIntegrity: { unavailable: true, reason: "timeout" },
    });
    expect(r[8]).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:probe-unavailable"],
    });
  });
  it("returns unknown when an optional port method is missing", () => {
    const r = run({
      driverLease: { unavailable: true, reason: "missing-port-method" },
    });
    expect(r[6]).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:probe-unavailable"],
    });
  });
  it("returns unknown for malformed probe records and invalid timestamps", () => {
    const cases: Record<string, unknown> = {
      creditBalance: { usd: "five" },
      worktreeCapacity: { available: -1, active: 1 },
      driverRestarts: ["not-a-time"],
      gatingStalls: [
        { runId: "r", gatingSinceIso: "yesterday", jobPresent: true },
      ],
      seatStats: [{ seat: "s", errors: 5, total: 2 }],
      haltMarker: { state: "weird" },
      journalIntegrity: { corruptCount: -1 },
      driverLease: { present: "yes", lapsed: false, activeRuns: 1 },
    };
    const r = run(cases);
    const byId = Object.fromEntries(r.map((x) => [x.id, x]));
    for (const id of [
      "INV1",
      "INV2",
      "INV4",
      "INV5",
      "INV6",
      "INV7",
      "INV8",
      "INV9",
    ]) {
      expect(byId[id]).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
    }
  });
  it("returns unknown when a non-array is supplied for an array probe", () => {
    const r = run({
      gatingStalls: {},
      driverRestarts: 42,
      diskFreeGiB: "x",
      seatStats: {},
    });
    for (const i of [0, 2, 4, 5]) {
      expect(r[i]).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
    }
  });
  it("returns unknown when snapshot or a probe field is null", () => {
    const r1 = run({ creditBalance: null });
    expect(r1[3]).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:invalid-snapshot"],
    });
    const r2 = evaluateInvariants(
      null as unknown as InvariantSnapshot,
      undefined,
      NOW,
      types.isProxy,
    );
    expect(r2.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
    expect(r2[0]!.evidence).toEqual(["refusal:invalid-snapshot"]);
  });
  it("returns unknown for an invalid clock with an empty observedAt", () => {
    const r = run({}, undefined, "not-a-date");
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
    expect(r[0]).toMatchObject({
      observedAt: "",
      evidence: ["refusal:invalid-clock"],
    });
  });
  it("returns unknown for invalid thresholds", () => {
    for (const bad of [
      { gatingStallMinutes: 0 },
      { gatingStallMinutes: 1441 },
      { gatingStallMinCount: 1_000_000_000 },
      { worktreeMargin: 1001 },
      { creditMinUsd: 1_000_001 },
      { minFreeDiskGiB: { "/a": 1_000_001 } },
      { driverRestartWindow: { windowMinutes: 1441, maxRestarts: 1 } },
      { driverRestartWindow: { windowMinutes: 5, maxRestarts: 1001 } },
      { gatingStallMinCount: 1.5 },
      { worktreeMargin: -1 },
      { creditMinUsd: -1 },
      { seatErrorRateMax: 1.1 },
      { minFreeDiskGiB: { "/a": -1 } },
      { driverRestartWindow: { windowMinutes: 0, maxRestarts: 1 } },
      "nope",
    ]) {
      const r = run({}, bad);
      expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
      expect(r[0]!.evidence).toEqual(["refusal:invalid-thresholds"]);
    }
  });
});

describe("hostile input", () => {
  const allUnknownHostile = (r: ReturnType<typeof run>) => {
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
    expect(r[0]!.evidence).toEqual(["refusal:hostile-input"]);
  };
  it("returns unknown without throwing when a getter throws", () => {
    const snap = healthy();
    Object.defineProperty(snap, "creditBalance", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    allUnknownHostile(
      evaluateInvariants(
        snap as unknown as InvariantSnapshot,
        undefined,
        NOW,
        types.isProxy,
      ),
    );
    const thr = {};
    Object.defineProperty(thr, "creditMinUsd", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    allUnknownHostile(
      evaluateInvariants(
        healthy() as unknown as InvariantSnapshot,
        thr,
        NOW,
        types.isProxy,
      ),
    );
    const nested = healthy();
    const el = {};
    Object.defineProperty(el, "root", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    nested.diskFreeGiB = [el];
    allUnknownHostile(
      evaluateInvariants(
        nested as unknown as InvariantSnapshot,
        undefined,
        NOW,
        types.isProxy,
      ),
    );
  });
  it("returns unknown, never ok, when a number is non-finite", () => {
    const r = run({ creditBalance: { usd: Number.NaN } });
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
  });
  it("refuses a Proxy snapshot or Proxy probe without reading it", () => {
    let reads = 0;
    const proxy = new Proxy(
      {},
      {
        get() {
          reads += 1;
          return undefined;
        },
        ownKeys() {
          reads += 1;
          return [];
        },
      },
    );
    allUnknownHostile(run({ creditBalance: proxy }));
    allUnknownHostile(
      evaluateInvariants(
        proxy as unknown as InvariantSnapshot,
        undefined,
        NOW,
        types.isProxy,
      ),
    );
    expect(reads).toBe(0);
  });
  it("returns unknown when snapshot exceeds PlainDataLimits budget", () => {
    const big = Array.from({ length: 600 }, (_, i) => ({
      runId: `r${i}`,
      gatingSinceIso: NOW,
      jobPresent: true,
    }));
    allUnknownHostile(run({ gatingStalls: big }));
    const wide = Array.from({ length: 512 }, (_, i) => ({
      seat: `s${i}`,
      errors: 0,
      total: 1,
    }));
    const nodes = run({
      seatStats: wide,
      gatingStalls: wide.map((w) => ({
        runId: w.seat,
        gatingSinceIso: NOW,
        jobPresent: true,
      })),
    });
    allUnknownHostile(nodes);
  });
  it("refuses an array hole, an array-like and an enormous length", () => {
    const holey: string[] = [minutesAgo(1)];
    holey[2] = minutesAgo(2);
    allUnknownHostile(run({ driverRestarts: holey }));
    const r = run({
      driverRestarts: { length: 2, 0: minutesAgo(1), 1: minutesAgo(2) },
    });
    expect(r[5]).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:malformed-field"],
    });
    allUnknownHostile(
      run({
        driverRestarts: { length: 2 ** 31 },
        gatingStalls: new Array(2 ** 31),
      }),
    );
  });
  it("is not corrupted by prototype-polluting keys and never reports them as probes", () => {
    const polluted = JSON.parse(
      '{"__proto__":{"usd":0},"constructor":{"usd":0},"prototype":{"usd":0}}',
    ) as Record<string, unknown>;
    const r = evaluateInvariants(
      polluted as unknown as InvariantSnapshot,
      undefined,
      NOW,
      types.isProxy,
    );
    expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
    expect(r[3]!.evidence).toEqual(["refusal:invalid-snapshot"]);
    expect(({} as Record<string, unknown>).usd).toBeUndefined();
    const inherited = Object.create({ creditBalance: { usd: 0 } }) as Record<
      string,
      unknown
    >;
    const r2 = evaluateInvariants(
      inherited as unknown as InvariantSnapshot,
      undefined,
      NOW,
      types.isProxy,
    );
    expect(r2[3]!.verdict).toBe("unknown");
  });
  it("does not honour a threshold key on a polluted prototype", () => {
    const thr = JSON.parse('{"__proto__":{"creditMinUsd":1000000}}') as Record<
      string,
      unknown
    >;
    expect(verdictOf("INV4", { creditBalance: { usd: 50 } }, thr)).toBe("ok");
  });
  it("survives undefined, wrong primitives and a non-object snapshot", () => {
    for (const bad of [undefined, 7, "x", true, []]) {
      const r = evaluateInvariants(
        bad as unknown as InvariantSnapshot,
        undefined,
        NOW,
        types.isProxy,
      );
      expect(r).toHaveLength(INVARIANT_IDS.length);
      expect(r.every((x) => x.verdict === "unknown")).toBe(true);
    }
  });
});

describe("INV12 seat chains", () => {
  const inv12 = (seatChains: unknown) => run({ seatChains }).find((r) => r.id === "INV12")!;
  const chain = (over: Record<string, unknown> = {}) => ({
    role: "fix",
    steps: 2,
    usable: 2,
    unavailable: [],
    ...over,
  });

  it("is ok when every chain keeps all its seats", () => {
    const r = inv12([chain(), chain({ role: "reviewer", steps: 1, usable: 1 })]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["chains=2"]);
  });

  it("fails and names the unavailable seat and its reason when a chain keeps a retired seat", () => {
    const r = inv12([chain({ usable: 1, unavailable: [{ seatId: "old-seat", reason: "unknown-seat" }] })]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual(["fix usable=1/2 old-seat:unknown-seat"]);
  });

  it("fails as an error when no seat of a chain is usable", () => {
    const r = inv12([chain({ usable: 0, unavailable: [{ seatId: "a", reason: "unhealthy" }, { seatId: "b", reason: "no-provider" }] })]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence[0]).toContain("usable=0/2 error");
  });

  it("is unknown, never ok, for an unavailable probe, a non-array, or a malformed row", () => {
    expect(inv12({ unavailable: true }).verdict).toBe("unknown");
    expect(inv12("fix").verdict).toBe("unknown");
    expect(inv12([chain({ role: "Bad Role!" })]).verdict).toBe("unknown");
    expect(inv12([chain({ usable: 3 })]).verdict).toBe("unknown");
    expect(inv12([chain({ steps: 2, usable: 1, unavailable: [] })]).verdict).toBe("unknown");
    expect(inv12([chain({ steps: 1, usable: 1, unavailable: [{ seatId: "a", reason: "unhealthy" }] })]).verdict).toBe("unknown");
    expect(inv12([chain({ steps: 1.5 })]).verdict).toBe("unknown");
    expect(inv12([chain({ usable: 1, unavailable: [{ seatId: "a b", reason: "unhealthy" }] })]).verdict).toBe("unknown");
    expect(inv12([chain({ usable: 1, unavailable: [{ seatId: "a", reason: "free text" }] })]).verdict).toBe("unknown");
    expect(inv12([chain({ unavailable: "x" })]).verdict).toBe("unknown");
    expect(inv12([null]).verdict).toBe("unknown");
  });

  it("is unknown for a hostile array-like, a sparse array hole and a prototype-polluting key", () => {
    expect(inv12({ length: 1, 0: chain() }).verdict).toBe("unknown");
    expect(inv12([undefined]).verdict).toBe("unknown");
    expect(inv12(JSON.parse('[{"__proto__":{"x":1},"role":"fix","steps":1,"usable":1,"unavailable":[]}]')).verdict).not.toBe("fail");
  });

  it("is unknown for an enormous array instead of reading it", () => {
    expect(inv12(Array.from({ length: 100_000 }, () => chain())).verdict).toBe("unknown");
  });
});

describe("INV13 worktree gc", () => {
  const inv13 = (worktreeGc: unknown) => run({ worktreeGc }).find((r) => r.id === "INV13")!;

  it("is ok when the reaper is enabled", () => {
    expect(inv13({ state: "enabled" }).verdict).toBe("ok");
  });

  it("fails when the reaper section is absent or disabled", () => {
    expect(inv13({ state: "absent" })).toMatchObject({ verdict: "fail", evidence: ["reaper=absent"] });
    expect(inv13({ state: "disabled" })).toMatchObject({ verdict: "fail", evidence: ["reaper=disabled"] });
  });

  it("is unknown when the section was unreadable, the probe unavailable or the value malformed", () => {
    expect(inv13({ state: "unreadable" }).verdict).toBe("unknown");
    expect(inv13({ unavailable: true }).verdict).toBe("unknown");
    expect(inv13({ state: "on" }).verdict).toBe("unknown");
    expect(inv13(true).verdict).toBe("unknown");
    expect(inv13([]).verdict).toBe("unknown");
  });
});

import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  INVARIANT_IDS,
  evaluateInvariants,
  type InvariantSnapshot,
  type InvariantThresholds,
} from "../invariant-checks.js";
import { computeMaterialSignature } from "../advisory-condition.js";
import { INVARIANT_ALLOWED_ACTIONS, INVARIANT_GLOSSARY } from "../invariant-doctor.js";

const NOW = "2026-12-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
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
    activeRunsBacklog: { activeRuns: 2, lastActiveRunAtIso: minutesAgo(1), parked: 0, held: 0, queued: 0 },
    premergePendingRuns: [],
    parkedRuns: [],
    defaultBranchCi: { baseBranch: "main", headSha: HEAD, state: "green" },
    telemetryExport: { configured: false, pending: 0, lastExportAtIso: null },
    gateRepeatFailures: [],
    scheduledJobs: { jobs: 2, hostsUnread: 0, hostsNotChecked: [], settling: 0, findingCount: 0, findings: [] },
    strandedWorkOrders: [],
    advisoryAge: [],
    reviewerSilence: [],
    legacyRootWrites: {
      armed: true,
      markerIso: "2026-12-01T00:00:00.000Z",
      checkedRoots: 2,
      violations: [],
    },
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

  it("INV1S: ten gating runs with eight gate slots - the two queued for a slot are not stalls", () => {
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => entry(`gate-${i}`, 10, true)),
      ...Array.from({ length: 2 }, (_, i) => ({ ...entry(`queued-${i}`, 10, false), waitingForSlot: true })),
    ];
    const r = inv1(rows);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toContain("stalled=0");
    expect(r.evidence).toContain("waitingForSlot=2");
    expect(r.evidence.join(" ")).not.toMatch(/\/|gate-1|run-/);
  });

  it("INV1S: two queued gates are not stalls even when the stall count would otherwise fail", () => {
    const rows = Array.from({ length: 2 }, (_, i) => ({
      ...entry(`queued-${i}`, 10, false),
      waitingForSlot: true,
    }));
    const r = inv1(rows, { gatingStallMinCount: 2 });
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toContain("stalled=0");
    expect(r.evidence).toContain("waitingForSlot=2");
  });

  it("INV1S: genuinely missing jobs past the grace still fail", () => {
    const r = inv1(stalls(5, 5, false));
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("stalled=5");
    expect(r.evidence).toContain("waitingForSlot=0");
  });

  it("INV1S: a queued run past the stall age and under slotWaitMaxMinutes is still not a stall", () => {
    const r = inv1([{ ...entry("queued", 31, true), waitingForSlot: true }]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toContain("stalled=0");
    expect(r.evidence).toContain("waitingForSlot=1");
  });

  it("INV1S: a queued run older than slotWaitMaxMinutes is stalled", () => {
    const queued = { ...entry("queued", 61, false), waitingForSlot: true };
    const stale = inv1([queued], { gatingStallMinCount: 1 });
    expect(stale.verdict).toBe("fail");
    expect(stale.evidence).toContain("stalled=1");
    const under = inv1([{ ...entry("queued", 59, false), waitingForSlot: true }]);
    expect(under.verdict).toBe("ok");
    expect(under.evidence).toContain("stalled=0");
  });

  it("INV1S: a row whose waitingForSlot is not a boolean is unknown, never ok", () => {
    const r = inv1([{ ...entry("queued", 10, false), waitingForSlot: "yes" }]);
    expect(r.verdict).toBe("unknown");
    expect(r.evidence).toEqual(["refusal:malformed-field"]);
  });

  it("INV1S: prototype-polluting keys in a gating row are refused as malformed input", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const row = { ...entry("polluted", 40, true) };
      Object.defineProperty(row, key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const r = inv1([row]);
      expect(r.verdict, key).toBe("unknown");
      expect(r.evidence, key).toEqual(["refusal:malformed-field"]);
    }
  });

  it("INV1S: a throwing getter in a row is refused as hostile input, never a pass", () => {
    let ran = false;
    const row = {
      runId: "queued",
      gatingSinceIso: minutesAgo(10),
      jobPresent: false,
      get waitingForSlot(): boolean {
        ran = true;
        throw new Error("boom");
      },
    };
    const r = run({ gatingStalls: [row] }).find((result) => result.id === "INV1")!;
    expect(r.verdict).toBe("unknown");
    expect(r.evidence).toEqual(["refusal:hostile-input"]);
    expect(ran).toBe(false);
  });

  it("INV1S: a sparse gating array is unknown, never ok", () => {
    const r = inv1(new Array(3));
    expect(r.verdict).toBe("unknown");
    expect(r.evidence).toEqual(["refusal:hostile-input"]);
  });

  it("INV1S2: five gating rows over 30 minutes old, each with a running job started under 30 minutes ago, are ok with exempt=5", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      ...entry(`running-${i}`, i < 3 ? 64 : 74, i % 2 === 0),
      newestJobState: "running",
      newestJobStartedAtIso: minutesAgo(5),
    }));
    const r = inv1(rows, { gatingStallMinCount: 1 });
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual([
      "stalled=0",
      "min=1",
      "noJob=0",
      "oldestMin=0",
      "waitingForSlot=0",
      "exempt=5",
    ]);
  });

  it("INV1S2: a row whose newest job is not running, or is unknown, is stalled past the age rule", () => {
    // Finished (whatever its exit code), died and timed out all read `other`; a swept job has no reading.
    const other = { ...entry("other", 64, true), newestJobState: "other", newestJobStartedAtIso: minutesAgo(5) };
    const otherWithoutJob = { ...other, runId: "other-no-job", jobPresent: false };
    const lost = entry("lost", 64, false);
    const r = inv1([other, otherWithoutJob, lost], { gatingStallMinCount: 1 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual([
      "stalled=3",
      "min=1",
      "noJob=2",
      "oldestMin=64",
      "waitingForSlot=0",
      "exempt=0",
    ]);
  });

  it("INV1S2: a running job started 30 minutes ago or more does not exempt its row", () => {
    const row = {
      ...entry("running-old", 64, true),
      newestJobState: "running",
      newestJobStartedAtIso: minutesAgo(30),
    };
    const r = inv1([row], { gatingStallMinCount: 1 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual([
      "stalled=1",
      "min=1",
      "noJob=0",
      "oldestMin=64",
      "waitingForSlot=0",
      "exempt=0",
    ]);
    // One millisecond inside the window is still progressing.
    const fresh = inv1([{ ...row, newestJobStartedAtIso: minutesAgo(30, -1) }], { gatingStallMinCount: 1 });
    expect(fresh.verdict).toBe("ok");
    expect(fresh.evidence).toContain("exempt=1");
  });

  it("INV1S2: a row without a job state or a usable start time is judged by age", () => {
    const plain = inv1([entry("plain", 64, false)], { gatingStallMinCount: 1 });
    expect(plain.verdict).toBe("fail");
    expect(plain.evidence).toEqual([
      "stalled=1",
      "min=1",
      "noJob=1",
      "oldestMin=64",
      "waitingForSlot=0",
      "exempt=0",
    ]);
    // A reading that cannot be completed is no reading: a running job without a start time.
    const noTime = inv1(
      [{ ...entry("no-time", 64, true), newestJobState: "running" }],
      { gatingStallMinCount: 1 },
    );
    expect(noTime.verdict).toBe("fail");
    expect(noTime.evidence).toContain("exempt=0");
    // A start time in the future proves nothing either.
    const future = inv1(
      [{ ...entry("future", 64, true), newestJobState: "running", newestJobStartedAtIso: minutesAgo(-1) }],
      { gatingStallMinCount: 1 },
    );
    expect(future.verdict).toBe("fail");
    expect(future.evidence).toContain("exempt=0");
  });

  it("INV1S2: a wrongly typed field or a malformed time is unknown, never ok", () => {
    const base = entry("a", 64, true);
    const bad: unknown[] = [
      { ...base, newestJobState: "RUNNING" },
      { ...base, newestJobState: 1 },
      { ...base, newestJobState: null },
      { ...base, newestJobState: "finished-ok" },
      { ...base, newestJobStartedAtIso: "yesterday" },
      { ...base, newestJobStartedAtIso: "2026-12-02T11:00:00" },
      { ...base, newestJobStartedAtIso: 5 },
    ];
    for (const probe of bad) {
      const r = inv1([probe]);
      expect(r.verdict, JSON.stringify(probe)).toBe("unknown");
      expect(r.evidence, JSON.stringify(probe)).toEqual(["refusal:malformed-field"]);
    }
    // A getter is never run: the bounded snapshot refuses the row and the whole check is unknown.
    let ran = false;
    const throwing = [
      {
        ...base,
        get newestJobState(): string {
          ran = true;
          throw new Error("boom");
        },
      },
    ];
    const refused = inv1(throwing);
    expect(refused.verdict).toBe("unknown");
    expect(refused.evidence).toEqual(["refusal:hostile-input"]);
    expect(ran).toBe(false);
  });

  it("is unknown when unavailable", () => {
    expect(verdictOf("INV1", { gatingStalls: UNAVAILABLE })).toBe("unknown");
    expect(run({ gatingStalls: UNAVAILABLE }).find((r) => r.id === "INV1")).toMatchObject({
      id: "INV1",
      verdict: "unknown",
      evidence: ["refusal:probe-unavailable"],
    });
  });

  const inv1 = (gatingStalls: unknown, thresholds?: unknown) =>
    run({ gatingStalls }, thresholds).find((r) => r.id === "INV1")!;
  const entry = (runId: string, ageMin: number, jobPresent: boolean, extraMs = 0) => ({
    runId,
    gatingSinceIso: minutesAgo(ageMin, extraMs),
    jobPresent,
  });

  it("reports noJob and oldestMin counted over the stalled entries only", () => {
    const r = inv1([
      entry("a", 31, true),
      entry("b", 3, false),
      entry("c", 45, true),
      entry("d", 1, false),
      entry("e", 29, true),
      entry("f", 40, false),
    ]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["stalled=4", "min=5", "noJob=2", "oldestMin=45", "waitingForSlot=0", "exempt=0"]);
  });

  it("does not let an unstalled entry set oldestMin or noJob", () => {
    const r = inv1([entry("a", 3, false), entry("b", 29, true), entry("c", 1, false)]);
    expect(r.evidence).toEqual(["stalled=1", "min=5", "noJob=1", "oldestMin=3", "waitingForSlot=0", "exempt=0"]);
  });

  it("floors oldestMin to whole minutes", () => {
    const r = inv1([entry("a", 31, true, 59_999)], { gatingStallMinCount: 1 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual(["stalled=1", "min=1", "noJob=0", "oldestMin=31", "waitingForSlot=0", "exempt=0"]);
  });

  it("reports noJob=0 and oldestMin=0 when nothing is stalled", () => {
    expect(inv1([]).evidence).toEqual(["stalled=0", "min=5", "noJob=0", "oldestMin=0", "waitingForSlot=0", "exempt=0"]);
    expect(inv1([entry("a", 29, true), entry("b", 1, false)]).evidence).toEqual([
      "stalled=0",
      "min=5",
      "noJob=0",
      "oldestMin=0",
      "waitingForSlot=0",
      "exempt=0",
    ]);
  });

  it("counts every stalled entry without a job in noJob on a failing pass", () => {
    const r = inv1([entry("a", 50, false), entry("b", 60, false), entry("c", 35, true)], {
      gatingStallMinCount: 3,
    });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual(["stalled=3", "min=3", "noJob=2", "oldestMin=60", "waitingForSlot=0", "exempt=0"]);
  });

  it("INV1 returns unknown with refusal:malformed-field for malformed gatingStalls entries", () => {
    const good = (n: number) => Array.from({ length: n }, (_, i) => entry(`r${i}`, 40, true));
    const bad: unknown[] = [
      "not-an-array",
      7,
      true,
      { length: 1, 0: entry("a", 40, true) },
      { length: 2 ** 31 },
      [null],
      ["x"],
      [[entry("a", 40, true)]],
      [{ ...entry("a", 40, true), runId: 5 }],
      [{ ...entry("a", 40, true), gatingSinceIso: 5 }],
      [{ ...entry("a", 40, true), jobPresent: "true" }],
      [{ ...entry("a", 40, true), jobPresent: 1 }],
      [{ ...entry("a", 40, true), gatingSinceIso: "yesterday" }],
      [{ ...entry("a", 40, true), gatingSinceIso: "2026-12-02T11:00:00" }],
      [{ gatingSinceIso: minutesAgo(40), jobPresent: true }],
      [{ runId: "a", jobPresent: true }],
      [{ runId: "a", gatingSinceIso: minutesAgo(40) }],
      [...good(5), { ...entry("z", 40, true), jobPresent: "no" }],
    ];
    for (const probe of bad) {
      const r = inv1(probe);
      expect(r.verdict, JSON.stringify(probe)).toBe("unknown");
      expect(r.evidence, JSON.stringify(probe)).toEqual(["refusal:malformed-field"]);
    }
  });

  it("reads only own fields: an inherited or __proto__ payload is never a reading", () => {
    const polluted = JSON.parse(
      `[{"__proto__":{"runId":"a","gatingSinceIso":"${minutesAgo(40)}","jobPresent":true}}]`,
    );
    expect(inv1(polluted)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const withCtor = JSON.parse(
      `[{"constructor":{"x":1},"prototype":{"y":2},"runId":"a","gatingSinceIso":"${minutesAgo(40)}","jobPresent":false}]`,
    );
    expect(inv1(withCtor, { gatingStallMinCount: 1 })).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:malformed-field"],
    });
  });

  it("INV1 refuses hostile gatingStalls input with refusal:hostile-input", () => {
    let ran = false;
    const throwing = [
      {
        runId: "a",
        gatingSinceIso: minutesAgo(40),
        get jobPresent() {
          ran = true;
          throw new Error("boom");
        },
      },
    ];
    const sparse = new Array(3);
    sparse[2] = entry("a", 40, true);
    const hostile: [string, unknown][] = [
      ["undefined", undefined],
      ["sparse array", sparse],
      ["throwing getter", throwing],
      ["proxy probe", new Proxy([entry("a", 40, true)], {})],
      ["proxy item", [new Proxy(entry("a", 40, true), {})]],
      ["oversized array", Array.from({ length: 513 }, (_, i) => entry(`r${i}`, 40, true))],
      ["enormous array", Array.from({ length: 100_000 }, () => 1)],
    ];
    for (const [label, probe] of hostile) {
      const r = run({ gatingStalls: probe });
      expect(r, label).toHaveLength(INVARIANT_IDS.length);
      expect(r.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
      expect(
        r.every((x) => x.verdict === "unknown" && x.evidence.length === 1 && x.evidence[0] === "refusal:hostile-input"),
        label,
      ).toBe(true);
    }
    expect(ran).toBe(false);
  });

  it("refuses every check with refusal:invalid-snapshot for a null or undefined snapshot", () => {
    const expected: [unknown, string][] = [
      [null, "refusal:invalid-snapshot"],
      [undefined, "refusal:invalid-snapshot"],
    ];
    for (const [snap, code] of expected) {
      const r = evaluateInvariants(snap as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
      expect(r.map((x) => x.id), code).toEqual([...INVARIANT_IDS]);
      for (const x of r) {
        expect(x.verdict, `${x.id} ${code}`).toBe("unknown");
        expect(x.evidence, `${x.id} ${code}`).toEqual([code]);
      }
    }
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
  it("fails once the fence-mark file is three quarters full", () => {
    const inv9 = (usedBytes: unknown, corruptCount = 0) =>
      run({ journalIntegrity: { corruptCount, fenceMarks: { usedBytes, maxBytes: 65536 } } }).find((r) => r.id === "INV9")!;
    expect(inv9(49_151)).toMatchObject({ verdict: "ok", evidence: ["corrupt=0", "fenceMarksPercent=74"] });
    expect(inv9(49_152)).toMatchObject({
      verdict: "fail",
      evidence: ["corrupt=0", "check=fence-marks-near-limit", "fenceMarksPercent=75"],
    });
    expect(inv9(0, 1)).toMatchObject({ verdict: "fail", evidence: ["corrupt=1", "fenceMarksPercent=0"] });
  });
  it("is unknown for a malformed fence-mark reading", () => {
    for (const fenceMarks of [null, "x", {}, { usedBytes: -1, maxBytes: 65536 }, { usedBytes: 1, maxBytes: 0 }]) {
      expect(verdictOf("INV9", { journalIntegrity: { corruptCount: 0, fenceMarks } })).toBe("unknown");
    }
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

  it("counts one absent reading as a phantom: the sentinel keeps no streak, the pass's debounce does not apply", () => {
    const r = run10([placed("absent")]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence[0]).toBe("phantoms=1");
    // Even when the reading carries an unrelated prior-absent field, a single snapshot is judged alone.
    expect(run10([placed("absent", { priorAbsents: 0, minAbsents: 5 })]).verdict).toBe("fail");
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
      evidence: ["refusal:malformed-field"],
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

describe("INV14 active-runs-nonzero-while-backlog", () => {
  const backlog = (over: Record<string, unknown> = {}) => ({
    activeRuns: 0,
    lastActiveRunAtIso: minutesAgo(90),
    parked: 0,
    held: 0,
    queued: 1,
    ...over,
  });
  const inv14 = (activeRunsBacklog: unknown, thresholds?: unknown) =>
    run({ activeRunsBacklog }, thresholds).find((r) => r.id === "INV14")!;

  it("is ok with the counts as evidence when runs are active, even with a long idle timestamp and a backlog", () => {
    const r = inv14(backlog({ activeRuns: 2, parked: 1, held: 3, queued: 4 }));
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["activeRuns=2", "parked=1", "held=3", "queued=4"]);
  });

  it("is ok with backlog=0 when nothing is parked, held or queued, even with no timestamp", () => {
    const r = inv14(backlog({ queued: 0, lastActiveRunAtIso: null }));
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["activeRuns=0", "backlog=0"]);
  });

  it("is ok below the threshold, reporting the floor of the idle minutes and the threshold", () => {
    const r = inv14(backlog({ lastActiveRunAtIso: minutesAgo(59, 59_999) }));
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["activeRuns=0", "idleMin=59", "threshold=60"]);
  });

  it("fails exactly at the threshold with the queued-not-dispatched category and all the counts", () => {
    const r = inv14(backlog({ lastActiveRunAtIso: minutesAgo(60), queued: 2 }));
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual([
      "check=active-runs-nonzero-while-backlog",
      "category=queued-not-dispatched",
      "idleMin=60",
      "threshold=60",
      "parked=0",
      "held=0",
      "queued=2",
    ]);
  });

  it("fails with category=parked-awaiting-rescue when anything is parked, ahead of held and queued", () => {
    const r = inv14(backlog({ parked: 1, held: 1, queued: 1 }));
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("category=parked-awaiting-rescue");
  });

  it("fails with category=held when something is held and nothing is parked, ahead of queued", () => {
    const r = inv14(backlog({ held: 1, queued: 1 }));
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("category=held");
  });

  it("fails with category=queued-not-dispatched when only units are queued", () => {
    const r = inv14(backlog({ queued: 5 }));
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("category=queued-not-dispatched");
    expect(r.evidence).toContain("idleMin=90");
  });

  it("honours a configured threshold: ok at 90 idle minutes under 120, fail at 90 under 90 and under 30", () => {
    expect(inv14(backlog(), { activeRunsStallMinutes: 120 }).verdict).toBe("ok");
    expect(inv14(backlog(), { activeRunsStallMinutes: 90 }).verdict).toBe("fail");
    const r = inv14(backlog(), { activeRunsStallMinutes: 30 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toContain("threshold=30");
  });

  it("is unknown with refusal:invalid-thresholds for every check when the threshold is 0, NaN, fractional or over 10080", () => {
    for (const bad of [0, -5, 1.5, 10_081, "60"]) {
      const r = run({}, { activeRunsStallMinutes: bad });
      expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
      expect(r.every((x) => x.evidence[0] === "refusal:invalid-thresholds")).toBe(true);
    }
    const nan = run({}, { activeRunsStallMinutes: Number.NaN });
    expect(nan.every((x) => x.verdict === "unknown")).toBe(true);
    expect(run({}, { activeRunsStallMinutes: 10_080 }).find((x) => x.id === "INV14")!.verdict).toBe("ok");
    expect(run({}, { activeRunsStallMinutes: 1 }).find((x) => x.id === "INV14")!.verdict).toBe("ok");
  });

  it("is unknown with refusal:probe-unavailable when the probe is unavailable", () => {
    expect(inv14(UNAVAILABLE)).toMatchObject({ verdict: "unknown", evidence: ["refusal:probe-unavailable"] });
  });

  it("is unknown with refusal:invalid-snapshot when the probe key is missing, refusal:malformed-field when it is null, and refuses every check as hostile input when it is undefined", () => {
    const missing = healthy();
    delete missing.activeRunsBacklog;
    const results = evaluateInvariants(missing as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(results.find((r) => r.id === "INV14")).toMatchObject({ verdict: "unknown", evidence: ["refusal:invalid-snapshot"] });
    expect(inv14(null)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const undef = run({ activeRunsBacklog: undefined });
    expect(undef).toHaveLength(INVARIANT_IDS.length);
    expect(undef.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input")).toBe(true);
  });

  it("is unknown with the no-run-journal-timestamp refusal and the counts when no run was ever journaled but work waits", () => {
    const r = inv14(backlog({ lastActiveRunAtIso: null, parked: 1, held: 2, queued: 3 }));
    expect(r.verdict).toBe("unknown");
    expect(r.evidence).toEqual([
      "refusal:no-run-journal-timestamp",
      "activeRuns=0",
      "parked=1",
      "held=2",
      "queued=3",
    ]);
  });

  it("is unknown with refusal:future-run-timestamp when the last run is after now, and ok at exactly now", () => {
    const future = inv14(backlog({ lastActiveRunAtIso: new Date(NOW_MS + 1).toISOString() }));
    expect(future).toMatchObject({ verdict: "unknown", evidence: ["refusal:future-run-timestamp"] });
    expect(inv14(backlog({ lastActiveRunAtIso: NOW })).verdict).toBe("ok");
  });

  it("is unknown with exactly one refusal code (malformed-field, or hostile-input for an undefined member) for a non-record, an array, wrong primitive types and bad counts", () => {
    const bad: unknown[] = [
      "x",
      7,
      true,
      [],
      [backlog()],
      backlog({ activeRuns: "2" }),
      backlog({ lastActiveRunAtIso: 5 }),
      backlog({ lastActiveRunAtIso: "yesterday" }),
      backlog({ lastActiveRunAtIso: "2026-12-02T11:00:00" }),
      backlog({ lastActiveRunAtIso: undefined }),
      backlog({ activeRuns: -1 }),
      backlog({ parked: 1.5 }),
      backlog({ held: Number.POSITIVE_INFINITY }),
      backlog({ queued: "1" }),
      backlog({ queued: null }),
      backlog({ held: -1 }),
      backlog({ held: 0.5 }),
      backlog({ parked: -1 }),
      backlog({ queued: -1 }),
      backlog({ queued: 0.5 }),
      { activeRuns: 0, lastActiveRunAtIso: null, parked: 0, held: 0 },
    ];
    for (const probe of bad) {
      const r = inv14(probe);
      expect(r.verdict, JSON.stringify(probe)).toBe("unknown");
      expect(r.evidence, JSON.stringify(probe)).toHaveLength(1);
      expect(r.evidence[0]).toMatch(/^refusal:(malformed-field|hostile-input)$/);
    }
    expect(inv14(backlog({ activeRuns: "2" })).evidence).toEqual(["refusal:malformed-field"]);
    expect(inv14(backlog({ lastActiveRunAtIso: 5 })).evidence).toEqual(["refusal:malformed-field"]);
  });

  it("reads only own fields: an inherited prototype-polluting key or a __proto__ payload is never a reading", () => {
    const polluted = JSON.parse(
      '{"__proto__":{"activeRuns":5,"parked":0,"held":0,"queued":0,"lastActiveRunAtIso":null}}',
    );
    expect(inv14(polluted)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const withCtor = JSON.parse(
      '{"constructor":{"x":1},"prototype":{"y":2},"activeRuns":0,"lastActiveRunAtIso":null,"parked":0,"held":0,"queued":0}',
    );
    expect(inv14(withCtor)).toMatchObject({ verdict: "ok", evidence: ["activeRuns=0", "backlog=0"] });
  });

  it("refuses with refusal:hostile-input for every check when the snapshot holds a throwing getter, without running it", () => {
    let ran = false;
    const hostile = {
      get activeRuns() {
        ran = true;
        throw new Error("boom");
      },
    };
    const r = run({ activeRunsBacklog: hostile });
    expect(ran).toBe(false);
    expect(r.map((x) => x.id)).toEqual([...INVARIANT_IDS]);
    expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input")).toBe(true);
  });

  it("refuses with refusal:hostile-input for every check when the INV14 probe is a Proxy over a valid record", () => {
    const proxy = new Proxy(backlog({ activeRuns: 1 }), {});
    const r = run({ activeRunsBacklog: proxy });
    expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input")).toBe(true);
  });

  it("is unknown with refusal:malformed-field for an array-like object with a lying length, and refuses a sparse array as hostile input", () => {
    const lying = { length: 2 ** 31, 0: backlog() };
    expect(inv14(lying)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const sparse = new Array(3);
    sparse[2] = 1;
    const r = run({ activeRunsBacklog: backlog(), gatingStalls: sparse });
    expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input")).toBe(true);
  });

  it("refuses with a typed all-unknown result when the snapshot is null or undefined", () => {
    const expected: [unknown, string][] = [
      [null, "refusal:invalid-snapshot"],
      [undefined, "refusal:invalid-snapshot"],
    ];
    for (const [snap, code] of expected) {
      const r = evaluateInvariants(snap as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
      expect(r).toHaveLength(INVARIANT_IDS.length);
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === code)).toBe(true);
    }
  });

  it("is bounded: an oversized snapshot is refused as hostile input instead of being walked", () => {
    const r = run({ activeRunsBacklog: backlog(), gatingStalls: Array.from({ length: 100_000 }, () => 1) });
    expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input")).toBe(true);
  });
});

describe("INV15 premerge-pending stall and INV16 parked-runs threshold", () => {
  const pending = (ageMin: number, extraMs = 0) => ({ sinceIso: minutesAgo(ageMin, extraMs) });
  const parked = (ageMin: number, extraMs = 0) => ({ parkedSinceIso: minutesAgo(ageMin, extraMs) });
  const inv15 = (premergePendingRuns: unknown, thresholds?: unknown) =>
    run({ premergePendingRuns }, thresholds).find((r) => r.id === "INV15")!;
  const inv16 = (parkedRuns: unknown, thresholds?: unknown) =>
    run({ parkedRuns }, thresholds).find((r) => r.id === "INV16")!;

  it("INV15 is ok at exactly the threshold age and fails one millisecond past it", () => {
    expect(inv15([pending(30)])).toMatchObject({ verdict: "ok", evidence: ["premergePending=1", "thresholdMin=30"] });
    expect(inv15([pending(30, 1)])).toMatchObject({
      verdict: "fail",
      evidence: ["check=premerge-pending-stall", "stalled=1", "thresholdMin=30", "oldestMin=30"],
    });
  });

  it("INV15 counts only the stalled runs and names the oldest in whole minutes", () => {
    const r = inv15([pending(10), pending(45), pending(31, 59_999), pending(29)]);
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual(["check=premerge-pending-stall", "stalled=2", "thresholdMin=30", "oldestMin=45"]);
  });

  it("INV15 is ok with the pending count when no run is over the threshold, and with none at all", () => {
    expect(inv15([]).evidence).toEqual(["premergePending=0", "thresholdMin=30"]);
    expect(inv15([pending(1), pending(29)])).toMatchObject({ verdict: "ok", evidence: ["premergePending=2", "thresholdMin=30"] });
  });

  it("INV15 honours a configured premergePendingMinutes", () => {
    expect(inv15([pending(11)], { premergePendingMinutes: 10 }).verdict).toBe("fail");
    expect(inv15([pending(9)], { premergePendingMinutes: 10 })).toMatchObject({
      verdict: "ok",
      evidence: ["premergePending=1", "thresholdMin=10"],
    });
  });

  it("INV16 is ok with up to parkedRunsMaxCount old parked runs and fails one more", () => {
    expect(inv16([parked(40), parked(40), parked(40)])).toMatchObject({
      verdict: "ok",
      evidence: ["parked=3", "maxCount=3", "thresholdMin=30"],
    });
    expect(inv16([parked(40), parked(40), parked(40), parked(50)])).toMatchObject({
      verdict: "fail",
      evidence: ["check=parked-runs-threshold", "parked=4", "maxCount=3", "thresholdMin=30", "oldestMin=50"],
    });
  });

  it("INV16 counts only runs parked strictly longer than the threshold", () => {
    expect(inv16([parked(30), parked(30), parked(30), parked(30)])).toMatchObject({
      verdict: "ok",
      evidence: ["parked=0", "maxCount=3", "thresholdMin=30"],
    });
    expect(inv16([parked(30, 1), parked(30, 1), parked(30, 1)])).toMatchObject({
      verdict: "ok",
      evidence: ["parked=3", "maxCount=3", "thresholdMin=30"],
    });
    expect(inv16([parked(30, 1), parked(30, 1), parked(30, 1), parked(30, 1)]).verdict).toBe("fail");
  });

  it("INV16 with a zero maximum fails on one old parked run and ignores young ones", () => {
    expect(inv16([parked(40)], { parkedRunsMaxCount: 0 })).toMatchObject({
      verdict: "fail",
      evidence: ["check=parked-runs-threshold", "parked=1", "maxCount=0", "thresholdMin=30", "oldestMin=40"],
    });
    expect(inv16([parked(5), parked(5)], { parkedRunsMaxCount: 0 })).toMatchObject({
      verdict: "ok",
      evidence: ["parked=0", "maxCount=0", "thresholdMin=30"],
    });
  });

  it("INV16 honours a configured parkedRunsMinutes", () => {
    expect(inv16([parked(12)], { parkedRunsMinutes: 10, parkedRunsMaxCount: 0 }).verdict).toBe("fail");
    expect(inv16([parked(8)], { parkedRunsMinutes: 10, parkedRunsMaxCount: 0 }).verdict).toBe("ok");
  });

  it("is unknown with refusal:probe-unavailable when the probe is unavailable", () => {
    expect(inv15(UNAVAILABLE)).toMatchObject({ verdict: "unknown", evidence: ["refusal:probe-unavailable"] });
    expect(inv16(UNAVAILABLE)).toMatchObject({ verdict: "unknown", evidence: ["refusal:probe-unavailable"] });
  });

  it("is unknown with refusal:malformed-field when a probe is null and only that check", () => {
    for (const [key, id] of [
      ["premergePendingRuns", "INV15"],
      ["parkedRuns", "INV16"],
    ] as const) {
      const r = run({ [key]: null });
      expect(r.find((x) => x.id === id)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
      expect(r.filter((x) => x.id !== id).every((x) => x.verdict === "ok")).toBe(true);
    }
  });

  it("is unknown with refusal:malformed-field for non-arrays, bad types, and invalid timestamps", () => {
    const badSince: unknown[] = [
      "not-an-array",
      7,
      true,
      {},
      { length: 1, 0: pending(40) },
      { length: 2 ** 31, 0: pending(40) },
      [null],
      ["x"],
      [[pending(40)]],
      [{ sinceIso: 5 }],
      [{ sinceIso: "yesterday" }],
      [{ sinceIso: "2026-12-02T11:00:00" }],
      [{ runId: "a" }],
      [pending(1), { sinceIso: 5 }],
    ];
    for (const probe of badSince) {
      expect(inv15(probe), JSON.stringify(probe)).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
      expect(inv16(probe), JSON.stringify(probe)).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
    }
    const badParked: unknown[] = [
      "not-an-array",
      { length: 2 ** 31, 0: parked(40) },
      [null],
      [{ parkedSinceIso: 5 }],
      [{ parkedSinceIso: "yesterday" }],
      [{ parkedSinceIso: "2026-12-02T11:00:00" }],
      [parked(40), { runId: "a" }],
    ];
    for (const probe of badParked) {
      expect(inv16(probe), JSON.stringify(probe)).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
    }
  });

  it("reads only own fields: an inherited __proto__ payload is never a reading", () => {
    const polluted = JSON.parse(`[{"__proto__":{"sinceIso":"${minutesAgo(90)}"}}]`);
    expect(inv15(polluted)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const pollutedParked = JSON.parse(`[{"__proto__":{"parkedSinceIso":"${minutesAgo(90)}"}}]`);
    expect(inv16(pollutedParked)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    expect(Object.prototype).not.toHaveProperty("sinceIso");
    expect(Object.prototype).not.toHaveProperty("parkedSinceIso");
  });

  it("is unknown with refusal:future-run-timestamp when sinceIso or parkedSinceIso exceeds clock slack", () => {
    for (const offset of [1, 60_000]) {
      const withinSlack = new Date(NOW_MS + offset).toISOString();
      expect(inv15([{ sinceIso: withinSlack }])).toMatchObject({
        verdict: "ok",
        evidence: ["premergePending=1", "thresholdMin=30"],
      });
      expect(inv16([{ parkedSinceIso: withinSlack }])).toMatchObject({
        verdict: "ok",
        evidence: ["parked=0", "maxCount=3", "thresholdMin=30"],
      });
    }
    const beyond = new Date(NOW_MS + 60_001).toISOString();
    expect(inv15([{ sinceIso: beyond }])).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:future-run-timestamp"],
    });
    expect(inv16([{ parkedSinceIso: beyond }])).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:future-run-timestamp"],
    });
    expect(inv15([{ sinceIso: NOW }])).toMatchObject({ verdict: "ok", evidence: ["premergePending=1", "thresholdMin=30"] });
    expect(inv16([{ parkedSinceIso: NOW }])).toMatchObject({ verdict: "ok", evidence: ["parked=0", "maxCount=3", "thresholdMin=30"] });
  });

  it("refuses every check as unknown with refusal:invalid-thresholds for invalid INV15/INV16 thresholds", () => {
    for (const bad of [
      { premergePendingMinutes: 0 },
      { premergePendingMinutes: 10_081 },
      { premergePendingMinutes: 1.5 },
      { premergePendingMinutes: "30" },
      { parkedRunsMaxCount: -1 },
      { parkedRunsMaxCount: 256 },
      { parkedRunsMaxCount: 2.5 },
      { parkedRunsMinutes: 0 },
      { parkedRunsMinutes: 10_081 },
      { parkedRunsMinutes: "x" },
    ]) {
      const r = run({}, bad);
      expect(r.map((x) => x.verdict), JSON.stringify(bad)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
      expect(r[0]!.evidence, JSON.stringify(bad)).toEqual(["refusal:invalid-thresholds"]);
    }
  });

  it("refuses a NaN INV15/INV16 threshold as hostile input, since the snapshot copy rejects non-finite numbers first", () => {
    for (const bad of [{ premergePendingMinutes: Number.NaN }, { parkedRunsMinutes: Number.NaN }]) {
      const r = run({}, bad);
      expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
      expect(r[0]!.evidence).toEqual(["refusal:hostile-input"]);
    }
  });

  it("evaluates a snapshot with 256 gate failure rows beside full pending and parked lists", () => {
    const rows = Array.from({ length: 256 }, (_, i) => ({ signature: `command-1:0123abcd:f${i}`, runId: `run-${i}`, failedAtIso: NOW }));
    const results = run({
      gateRepeatFailures: rows,
      premergePendingRuns: Array.from({ length: 256 }, () => pending(1)),
      parkedRuns: Array.from({ length: 256 }, () => parked(1)),
    });
    expect(results.find((r) => r.id === "INV8")!.verdict).toBe("ok");
    expect(results.flatMap((r) => r.evidence)).not.toContain("refusal:hostile-input");
  });

  it("refuses hostile inputs on INV15 and INV16 without invoking getters or Proxy traps", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const trap = {
      get: () => {
        trapRuns += 1;
        return undefined;
      },
      ownKeys: () => {
        trapRuns += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        trapRuns += 1;
        return undefined;
      },
    };
    const throwingItem = (key: string) => ({
      get [key](): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    });
    const sparse = (): unknown[] => {
      const holey = new Array(3);
      holey[2] = pending(40);
      return holey;
    };
    const oversized = (make: (i: number) => unknown) => Array.from({ length: 513 }, (_, i) => make(i));
    for (const key of ["premergePendingRuns", "parkedRuns"] as const) {
      const item = key === "parkedRuns" ? "parkedSinceIso" : "sinceIso";
      const cases: [string, unknown][] = [
        ["undefined probe", undefined],
        ["sparse array", sparse()],
        ["throwing getter", [throwingItem(item)]],
        ["proxy array", new Proxy([{ [item]: minutesAgo(40) }], trap)],
        ["proxy item", [new Proxy({ [item]: minutesAgo(40) }, trap)]],
        ["oversized array", oversized(() => ({ [item]: minutesAgo(40) }))],
        ["enormous array", new Array(2 ** 31)],
      ];
      for (const [label, probe] of cases) {
        const r = run({ [key]: probe });
        expect(r.map((x) => x.id), `${key} ${label}`).toEqual([...INVARIANT_IDS]);
        expect(
          r.every((x) => x.verdict === "unknown" && x.evidence.length === 1 && x.evidence[0] === "refusal:hostile-input"),
          `${key} ${label}`,
        ).toBe(true);
      }
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });
});

describe("INV17 default-branch required CI", () => {
  const ci = (state: unknown, extra: Record<string, unknown> = {}) => ({ baseBranch: "main", headSha: HEAD, state, ...extra });
  const inv17 = (probe: unknown) => run({ defaultBranchCi: probe }).find((r) => r.id === "INV17")!;

  it("is ok on green and on pending, with the branch, the head prefix and the state as evidence", () => {
    expect(inv17(ci("green"))).toMatchObject({
      id: "INV17",
      verdict: "ok",
      evidence: ["branch=main", "head=0123456789ab", "state=green"],
    });
    expect(inv17(ci("pending"))).toMatchObject({
      verdict: "ok",
      evidence: ["branch=main", "head=0123456789ab", "state=pending"],
    });
  });

  it("fails on red with the check code, the branch, the head prefix and state=red", () => {
    expect(inv17(ci("red"))).toMatchObject({
      verdict: "fail",
      evidence: ["check=default-branch-required-ci", "branch=main", "head=0123456789ab", "state=red"],
    });
  });

  it("is unknown with refusal:probe-unavailable when the forge reading is unavailable", () => {
    expect(inv17({ unavailable: true, reason: "ci-failed" })).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:probe-unavailable"],
    });
  });

  it("inv17-accepts-any-non-empty-baseBranch: a release/x or chain/feature-a branch is read as ok on green and fail on red", () => {
    for (const branch of ["release/x", "chain/feature-a"]) {
      expect(run({ defaultBranchCi: { baseBranch: branch, headSha: HEAD, state: "green" } }).find((x) => x.id === "INV17")!.verdict).toBe("ok");
      expect(run({ defaultBranchCi: { baseBranch: branch, headSha: HEAD, state: "red" } }).find((x) => x.id === "INV17")!.verdict).toBe("fail");
    }
  });

  it("inv17-unknown-malformed-and-null: a malformed INV17 probe is unknown with malformed-field, and a null probe with malformed-field and an undefined snapshot with invalid-snapshot", () => {
    const malformed: unknown[] = [
      { baseBranch: 5, headSha: HEAD, state: "green" },
      { baseBranch: "", headSha: HEAD, state: "green" },
      { baseBranch: "main", headSha: 123, state: "green" },
      { baseBranch: "main", headSha: HEAD.toUpperCase(), state: "green" },
      { baseBranch: "main", headSha: "a".repeat(39), state: "green" },
      { baseBranch: "main", headSha: HEAD, state: "blue" },
      { baseBranch: "main", headSha: HEAD, state: 1 },
      { baseBranch: "main", state: "green" },
      ci("green", { constructor: "x" }),
      [],
      5,
    ];
    for (const probe of malformed) {
      const r = run({ defaultBranchCi: probe });
      expect(r.find((x) => x.id === "INV17"), JSON.stringify(probe)).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:malformed-field"],
      });
      expect(r.filter((x) => x.id !== "INV17").every((x) => x.verdict === "ok")).toBe(true);
    }
    expect(inv17(null)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
    const wholeUndefined = evaluateInvariants(undefined as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(wholeUndefined).toHaveLength(INVARIANT_IDS.length);
    expect(wholeUndefined.find((x) => x.id === "INV17")).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:invalid-snapshot"],
    });
    expect(wholeUndefined.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:invalid-snapshot")).toBe(true);
  });

  it("inv17-unknown-hostile-input: a throwing getter, a Proxy, an enormous array, an over-wide record or an array hole refuses every check as hostile input without running it", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const trap = {
      get: () => {
        trapRuns += 1;
        return undefined;
      },
      ownKeys: () => {
        trapRuns += 1;
        return [];
      },
      getOwnPropertyDescriptor: () => {
        trapRuns += 1;
        return undefined;
      },
      getPrototypeOf: () => {
        trapRuns += 1;
        return null;
      },
    };
    const getterProbe = {
      baseBranch: "main",
      state: "green",
      get headSha(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 1]));
    const holey = new Array(2);
    holey[1] = { id: "x" };
    const cases: [string, unknown][] = [
      ["defaultBranchCi", getterProbe],
      ["defaultBranchCi", new Proxy(ci("green"), trap)],
      ["defaultBranchCi", new Array(2 ** 31)],
      ["defaultBranchCi", ci("green", wide)],
      ["gatingStalls", holey],
    ];
    for (const [key, value] of cases) {
      const r = run({ [key]: value });
      expect(r.map((x) => x.id), key).toEqual([...INVARIANT_IDS]);
      expect(
        r.every((x) => x.verdict === "unknown" && x.evidence.length === 1 && x.evidence[0] === "refusal:hostile-input"),
        key,
      ).toBe(true);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });

  it("a prototype-polluting key or an array-like with a lying length is malformed for INV17 alone and never reaches Object.prototype", () => {
    const polluted = JSON.parse(`{"baseBranch":"main","headSha":"${HEAD}","state":"green","__proto__":{"polluted":true}}`);
    const probes: unknown[] = [polluted, ci("green", { constructor: "x" }), ci("green", { prototype: "x" }), { length: 2 ** 31 }];
    for (const probe of probes) {
      const r = run({ defaultBranchCi: probe });
      expect(r.find((x) => x.id === "INV17")).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
      expect(r.filter((x) => x.id !== "INV17").every((x) => x.verdict === "ok")).toBe(true);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("INV19 run telemetry export", () => {
  const at = (minutesAgo: number) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
  const inv19 = (probe: unknown, thresholds?: object) => run({ telemetryExport: probe }, thresholds).find((r) => r.id === "INV19")!;

  it.each([
    [{ configured: false, pending: 9, lastExportAtIso: null }, "ok", ["state=not-configured"]],
    [{ configured: true, pending: 0, lastExportAtIso: null }, "ok", ["state=nothing-to-send"]],
    [{ configured: true, pending: 9, lastExportAtIso: at(59) }, "ok", ["state=sending", "pending=9", "lastExportMin=59", "thresholdMin=60"]],
    [{ configured: true, pending: 9, lastExportAtIso: at(60) }, "fail", ["state=failing", "pending=9", "lastExportMin=60", "thresholdMin=60"]],
    [{ configured: true, pending: 1, lastExportAtIso: null }, "fail", ["state=failing", "pending=1", "lastExportMin=never", "thresholdMin=60"]],
  ])("reads %j as %s", (probe, verdict, evidence) => {
    expect(inv19(probe)).toMatchObject({ verdict, evidence });
  });

  it("is unknown for a last export in the future, past the minute a running pass may be behind", () => {
    const probe = (minutesAgo: number) => ({ configured: true, pending: 1, lastExportAtIso: at(minutesAgo) });
    expect(inv19(probe(-1)).verdict).toBe("ok");
    expect(inv19(probe(-2))).toMatchObject({ verdict: "unknown", evidence: ["refusal:future-export-timestamp"] });
  });

  it("honours the threshold and refuses one out of range", () => {
    const probe = { configured: true, pending: 1, lastExportAtIso: at(60) };
    expect(inv19(probe, { telemetryStallMinutes: 61 }).verdict).toBe("ok");
    expect(inv19(probe, { telemetryStallMinutes: 0 }).verdict).toBe("unknown");
  });

  it.each([
    null,
    {},
    { configured: "yes", pending: 1, lastExportAtIso: null },
    { configured: true, pending: -1, lastExportAtIso: null },
    { configured: true, pending: 1, lastExportAtIso: "yesterday" },
    { configured: true, pending: 1, lastExportAtIso: null, extra: 1 },
  ])("is unknown for the malformed probe %j", (probe) => {
    expect(inv19(probe)).toMatchObject({ verdict: "unknown", evidence: ["refusal:malformed-field"] });
  });
});

describe("INV21 writes under a retired root", () => {
  const MARKER = "2026-12-01T00:00:00.000Z";
  const LATEST = "2026-12-02T11:00:00.000Z";
  const unarmed = { armed: false, reason: "marker-absent" };
  const armed = (violations: unknown[] = [], over: Record<string, unknown> = {}) => ({
    armed: true,
    markerIso: MARKER,
    checkedRoots: 3,
    violations,
    ...over,
  });
  const violation = (pathClass: string, count = 1, latestMtimeIso = LATEST) => ({
    pathClass,
    count,
    latestMtimeIso,
  });
  const inv21 = (probe: unknown) => run({ legacyRootWrites: probe }).find((r) => r.id === "INV21")!;
  const refused = (code: string) => ({ verdict: "unknown", evidence: [`refusal:${code}`] });
  const signatureFor = (probe: unknown) => {
    const read = computeMaterialSignature(
      { invariantId: "INV21", evidence: inv21(probe).evidence },
      types.isProxy,
    );
    if (!read.ok) throw new Error(read.reason);
    return read;
  };

  it("a clean armed probe is ok", () => {
    const clean = inv21(armed([]));
    expect(clean).toMatchObject({ verdict: "ok", evidence: ["violations=0"] });
    // The clean reading is not the answer of a reading that saw a write, so a constant
    // answer cannot pass this test.
    expect(inv21(armed([violation("state-dir")])).verdict).not.toBe(clean.verdict);
  });

  it("any violation fails with class, count and time only", () => {
    const r = inv21(armed([violation("state-dir", 4, LATEST)]));
    expect(r).toMatchObject({
      verdict: "fail",
      evidence: ["violations=1", `class=state-dir count=4 latest=${LATEST}`],
    });
    // The evidence names the class, the count and the time: never a path, never file content.
    expect(r.evidence).toHaveLength(2);
    expect(r.evidence.join(" ")).not.toContain("/");
    // Any violation fails, not one class only, and every class carries its own count and time.
    const other = inv21(armed([violation("config-dir", 1, LATEST)]));
    expect(other.verdict).toBe("fail");
    expect(other.evidence).toEqual(["violations=1", `class=config-dir count=1 latest=${LATEST}`]);
  });

  it("the new id sits in numeric order", () => {
    const numbers = INVARIANT_IDS.map((id) => Number(id.slice(3)));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(INVARIANT_IDS.indexOf("INV21")).toBe(INVARIANT_IDS.indexOf("INV19") + 1);
    expect(INVARIANT_IDS.indexOf("INV21")).toBeLessThan(INVARIANT_IDS.indexOf("INV23"));
    expect(new Set(INVARIANT_IDS).size).toBe(INVARIANT_IDS.length);
  });

  it("the signature keeps the classes and ignores counts and times", () => {
    const first = signatureFor(armed([violation("state-dir", 1, LATEST)]));
    expect(first.projectedTokens).toEqual(["class=state-dir"]);
    // The count and the time are jitter: the same classes keep the same signature.
    const jitter = signatureFor(armed([violation("state-dir", 900, "2026-12-02T11:59:59.000Z")]));
    expect(jitter.projectedTokens).toEqual(first.projectedTokens);
    expect(jitter.signature).toBe(first.signature);
    // A digit in a class name is a label, not a magnitude: two classes that differ only in it differ.
    expect(signatureFor(armed([violation("state-dir2")])).signature).not.toBe(
      signatureFor(armed([violation("state-dir3")])).signature,
    );
  });

  it("an unarmed probe is unknown", () => {
    expect(inv21(unarmed)).toMatchObject({ verdict: "unknown", evidence: ["state=not-armed"] });
    // The unarmed reading is told apart from a clean armed one, so a constant answer cannot pass.
    expect(inv21(unarmed).evidence).not.toEqual(inv21(armed([])).evidence);
  });

  it("an absent probe is unknown", () => {
    const absent = healthy();
    delete absent.legacyRootWrites;
    const results = evaluateInvariants(
      absent as unknown as InvariantSnapshot,
      { minFreeDiskGiB: { "/a": 10 } },
      NOW,
      types.isProxy,
    );
    expect(results.find((r) => r.id === "INV21")).toMatchObject(refused("invalid-snapshot"));
    expect(results.filter((r) => r.id !== "INV21").every((r) => r.verdict === "ok")).toBe(true);
  });

  it("a malformed legacy root probe is unknown", () => {
    const withViolations = (violations: unknown[]) => armed(violations);
    // The two well formed readings are not refused, so the refusals below are about the shape.
    expect(inv21(armed([])).verdict).toBe("ok");
    expect(inv21(unarmed).verdict).toBe("unknown");
    const cases: [string, unknown][] = [
      ["null", null],
      ["a number", 7],
      ["a string", "armed"],
      ["a boolean", true],
      ["an empty record", {}],
      ["an array", []],
      ["an array-like record", { length: 1, 0: violation("state-dir") }],
      ["an array-like with a lying length", { length: 1000, 0: violation("state-dir") }],
      ["an array-like with an enormous length", { length: 2 ** 31, 0: violation("state-dir") }],
      ["no armed flag", { markerIso: MARKER, checkedRoots: 1, violations: [] }],
      ["a non-boolean armed flag", { armed: "yes", reason: "marker-absent" }],
      ["an unknown reason", { armed: false, reason: "marker-lost" }],
      ["a reason that is not a string", { armed: false, reason: 7 }],
      ["an extra key beside the reason", { armed: false, reason: "marker-absent", extra: 1 }],
      ["an armed reading without a marker", { armed: true, checkedRoots: 1, violations: [] }],
      ["an armed reading without the roots", { armed: true, markerIso: MARKER, violations: [] }],
      ["an armed reading without the violations", { armed: true, markerIso: MARKER, checkedRoots: 1 }],
      ["an extra key on the armed reading", { armed: true, markerIso: MARKER, checkedRoots: 1, violations: [], extra: 1 }],
      ["no root watched", { armed: true, markerIso: MARKER, checkedRoots: 0, violations: [] }],
      ["too many roots", { armed: true, markerIso: MARKER, checkedRoots: 33, violations: [] }],
      ["a fractional root count", { armed: true, markerIso: MARKER, checkedRoots: 1.5, violations: [] }],
      ["a marker without a zone", { armed: true, markerIso: "2026-12-01T00:00:00", checkedRoots: 1, violations: [] }],
      ["a marker that is not a time", { armed: true, markerIso: "yesterday", checkedRoots: 1, violations: [] }],
      ["violations that are not a list", { armed: true, markerIso: MARKER, checkedRoots: 1, violations: 42 }],
      ["violations that are an array-like", { armed: true, markerIso: MARKER, checkedRoots: 1, violations: { length: 1, 0: violation("state-dir") } }],
      ["a violation that is not a record", withViolations([7])],
      ["a violation without a class", withViolations([{ count: 1, latestMtimeIso: LATEST }])],
      ["a violation without a count", withViolations([{ pathClass: "state-dir", latestMtimeIso: LATEST }])],
      ["a violation without a time", withViolations([{ pathClass: "state-dir", count: 1 }])],
      ["a violation with an extra key", withViolations([{ ...violation("state-dir"), path: "/old/root" }])],
      ["a class that is not lower case", withViolations([violation("State-Dir")])],
      ["an empty class", withViolations([violation("")])],
      ["a class with a slash", withViolations([violation("state/dir")])],
      ["a class with an underscore", withViolations([violation("state_dir")])],
      ["a class of 33 characters", withViolations([violation("a".repeat(33))])],
      ["a count of zero", withViolations([violation("state-dir", 0)])],
      ["a negative count", withViolations([violation("state-dir", -1)])],
      ["a fractional count", withViolations([violation("state-dir", 1.5)])],
      ["a count above the safe integer range", withViolations([violation("state-dir", 1e21)])],
      [
        "a repeated class count above the safe integer range",
        withViolations([violation("state-dir", Number.MAX_SAFE_INTEGER), violation("state-dir", 1)]),
      ],
      ["a time without a zone", withViolations([violation("state-dir", 1, "2026-12-02T11:00:00")])],
      ["33 violations", withViolations(Array.from({ length: 33 }, (_, i) => violation(`class-${String(i).padStart(2, "0")}`)))],
      ["a polluted probe", JSON.parse('{"armed":false,"reason":"marker-absent","__proto__":{"x":1}}')],
      ["a probe with the prototype key", { armed: true, markerIso: MARKER, checkedRoots: 1, violations: [], prototype: 1 }],
      ["a polluted violation", withViolations([{ ...violation("state-dir"), constructor: 1 }])],
    ];
    for (const [label, probe] of cases) {
      const all = run({ legacyRootWrites: probe });
      expect(all.find((r) => r.id === "INV21"), label).toMatchObject(refused("malformed-field"));
      expect(all.filter((r) => r.id !== "INV21").every((r) => r.verdict === "ok"), label).toBe(true);
    }
  });

  it("names the classes in code unit order and at most six of them", () => {
    const classes = ["zeta", "alpha", "beta", "gamma", "delta", "epsilon", "eta", "theta"];
    const r = inv21(armed(classes.map((pathClass) => violation(pathClass))));
    expect(r.verdict).toBe("fail");
    expect(r.evidence[0]).toBe("violations=8");
    expect(r.evidence.slice(1).map((line) => line.split(" ")[0])).toEqual([
      "class=alpha",
      "class=beta",
      "class=delta",
      "class=epsilon",
      "class=eta",
      "class=gamma",
    ]);
    expect(r.evidence).toHaveLength(7);
  });

  it("accepts 32 violation classes and refuses 33", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => violation(`class-${String(i).padStart(2, "0")}`));
    expect(inv21(armed(many(32))).evidence[0]).toBe("violations=32");
    expect(inv21(armed(many(33)))).toMatchObject(refused("malformed-field"));
  });

  it("reports a repeated class once with its total count and newest write", () => {
    const older = "2026-12-02T10:00:00.000Z";
    const probe = armed([violation("state-dir", 2, LATEST), violation("state-dir", 3, older)]);

    const r = inv21(probe);
    expect(r).toMatchObject({
      verdict: "fail",
      evidence: ["violations=1", `class=state-dir count=5 latest=${LATEST}`],
    });
    expect(r.evidence.filter((line) => line.startsWith("class="))).toHaveLength(1);
    expect(signatureFor(probe).projectedTokens).toEqual(["class=state-dir"]);
  });

  it("is unknown for a null or undefined snapshot", () => {
    for (const bad of [null, undefined]) {
      const r = evaluateInvariants(bad as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
      expect(r.map((x) => x.verdict)).toEqual(Array(INVARIANT_IDS.length).fill("unknown"));
      expect(r.find((x) => x.id === "INV21")).toMatchObject(refused("invalid-snapshot"));
    }
  });

  it("refuses a hostile legacy root reading as hostile input and runs no getter and no trap", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const count = () => {
      trapRuns += 1;
      return undefined;
    };
    const trap = {
      get: count,
      ownKeys: () => [String(count())],
      getOwnPropertyDescriptor: count,
      getPrototypeOf: () => count() ?? null,
    };
    const getterViolation = {
      pathClass: "state-dir",
      count: 1,
      get latestMtimeIso(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const holey = new Array(2);
    holey[1] = violation("state-dir");
    const cases: [string, unknown][] = [
      ["a getter in a violation", armed([getterViolation])],
      ["a proxy probe", new Proxy(armed([]), trap)],
      ["a proxy violation", armed([new Proxy(violation("state-dir"), trap)])],
      ["an array hole in the violations", armed(holey)],
      ["a symbol key in a violation", armed([{ ...violation("state-dir"), [Symbol("k")]: 1 }])],
      ["an enormous violations array", armed(new Array(2 ** 31))],
    ];
    for (const [label, probe] of cases) {
      const r = run({ legacyRootWrites: probe });
      expect(r.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
      expect(
        r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input"),
        label,
      ).toBe(true);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });

  it("has a glossary entry that says when it fails", () => {
    expect(INVARIANT_GLOSSARY.INV21).toContain("retired");
  });

  it("allows no doctor action", () => {
    expect(INVARIANT_ALLOWED_ACTIONS.INV21).toEqual(["none"]);
  });
});

describe("INV23 scheduled jobs", () => {
  const base = { jobs: 3, hostsUnread: 0, hostsNotChecked: [], settling: 0, findingCount: 0, findings: [] };
  const inv23 = (probe: unknown) => run({ scheduledJobs: probe }).find((r) => r.id === "INV23")!;
  const findings = ["a", "b", "c", "d", "e"].map((name) => `failing host-a/${name}.timer`);

  it("is ok with no finding once every listed host was read", () => {
    expect(inv23(base)).toMatchObject({ verdict: "ok", evidence: ["findings=0", "jobs=3 settling=0", "hostsUnread=0", "hostsNotChecked=0"] });
  });
  it("is unknown and names the hosts that are only listed, but a finding elsewhere still fails", () => {
    const listed = { ...base, hostsNotChecked: ["host-b", "host-c"] };
    expect(inv23(listed)).toMatchObject({
      verdict: "unknown",
      evidence: ["findings=0", "jobs=3 settling=0", "hostsUnread=0", "hostsNotChecked=2 host-b host-c"],
    });
    expect(inv23({ ...listed, findingCount: 1, findings: findings.slice(0, 1) }).verdict).toBe("fail");
    const many = Array.from({ length: 16 }, (_, i) => `${"h".repeat(30)}${i}`);
    expect(inv23({ ...listed, hostsNotChecked: many }).evidence.every((line) => line.length <= 200)).toBe(true);
  });
  it("fails on a finding, shows four and counts all", () => {
    expect(inv23({ ...base, findingCount: 5, findings })).toMatchObject({
      verdict: "fail",
      evidence: ["findings=5", "jobs=3 settling=0", "hostsUnread=0", "hostsNotChecked=0", ...findings.slice(0, 4)],
    });
  });
  it("is unknown and never ok while a host is unread, but a finding elsewhere still fails", () => {
    expect(inv23({ ...base, hostsUnread: 1 }).verdict).toBe("unknown");
    expect(inv23({ ...base, hostsUnread: 1, findingCount: 1, findings: findings.slice(0, 1) }).verdict).toBe("fail");
  });
  it.each([
    [{ unavailable: true }], [null], [{ ...base, jobs: 0 }], [{ ...base, jobs: "3" }], [{ ...base, findings: [1], findingCount: 1 }],
    [{ ...base, findingCount: 2 }], [{ ...base, findings: ["x"] }], [{ ...base, hostsUnread: undefined }], [{ ...base, hostsNotChecked: 1 }], [{ ...base, hostsNotChecked: [1] }],
  ])("is unknown for %j", (probe) => {
    expect(inv23(probe).verdict).toBe("unknown");
  });
});

describe("INV18 repeated gate failure", () => {
  const SIG = "slow-gate:tests/gate-slot.test.sh:124";
  const row = (runId: string, minutes = 1, signature = SIG) => ({ signature, runId, failedAtIso: minutesAgo(minutes) });
  const rowsFor = (signature: string, runs: number, minutes = 1) =>
    Array.from({ length: runs }, (_, i) => row(`run-${i}`, minutes, signature));
  const inv18 = (probe: unknown, thresholds?: object) =>
    run({ gateRepeatFailures: probe }, thresholds).find((r) => r.id === "INV18")!;
  const allRefused = (results: ReturnType<typeof run>, reason: string, label: string) => {
    expect(results.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
    expect(
      results.every((x) => x.verdict === "unknown" && x.evidence.length === 1 && x.evidence[0] === `refusal:${reason}`),
      label,
    ).toBe(true);
  };
  const onlyInv18Refused = (probe: unknown, reason: string, label: string) => {
    const results = run({ gateRepeatFailures: probe });
    expect(results.find((r) => r.id === "INV18"), label).toMatchObject({ verdict: "unknown", evidence: [`refusal:${reason}`] });
    expect(results.filter((r) => r.id !== "INV18").every((r) => r.verdict === "ok"), label).toBe(true);
  };
  const signatureFor = (evidence: readonly string[]) => {
    const result = computeMaterialSignature({ invariantId: "INV18", evidence }, types.isProxy);
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const many = (count: number, runs: (i: number) => number = () => 3, prefix = "check:file-") =>
    Array.from({ length: count }, (_, i) => rowsFor(`${prefix}${String(i).padStart(2, "0")}`, runs(i))).flat();

  it("INV18 fails at exactly the minimum number of distinct runs and is ok one below", () => {
    expect(inv18([row("run-a", 2), row("run-b", 1)])).toMatchObject({
      verdict: "ok",
      evidence: ["signatures=1", "minRuns=3", "windowMin=60"],
    });
    expect(inv18([row("run-a", 3), row("run-b", 2), row("run-c", 1)])).toMatchObject({
      verdict: "fail",
      evidence: [`sig=${SIG} runs=3 oldest=${minutesAgo(3)} newest=${minutesAgo(1)}`],
    });
  });

  it("writes the times of an entry in UTC whatever offset the row used", () => {
    const offset = { signature: SIG, runId: "run-c", failedAtIso: "2026-12-02T13:59:00+02:00" };
    expect(inv18([row("run-a", 1), row("run-b", 1), offset]).evidence).toEqual([
      `sig=${SIG} runs=3 oldest=${minutesAgo(1)} newest=${minutesAgo(1)}`,
    ]);
  });

  it("INV18 counts one run once when it has three rows with one signature", () => {
    expect(inv18([row("run-a", 3), row("run-a", 2), row("run-a", 1)])).toMatchObject({
      verdict: "ok",
      evidence: ["signatures=1", "minRuns=3", "windowMin=60"],
    });
  });

  it("INV18 includes a failure at the lower window boundary and excludes one a millisecond older", () => {
    const edge = (extraMs: number) => [row("run-a"), row("run-b"), { signature: SIG, runId: "run-c", failedAtIso: minutesAgo(60, extraMs) }];
    expect(inv18(edge(0)).verdict).toBe("fail");
    expect(inv18(edge(1)).verdict).toBe("ok");
  });

  it("INV18 counts a failure within a minute after now and is unknown past that", () => {
    const at = (extraMs: number) => [row("run-a"), row("run-b"), { signature: SIG, runId: "run-c", failedAtIso: new Date(NOW_MS + extraMs).toISOString() }];
    expect(inv18(at(60_000)).verdict).toBe("fail");
    onlyInv18Refused(at(60_001), "future-failure-timestamp", "past the slack");
    onlyInv18Refused([row("run-a", -2)], "future-failure-timestamp", "a single future row");
  });

  it("INV18 is unknown for a cut reading with no failing signature and still fails with one", () => {
    onlyInv18Refused({ rows: [], cut: true }, "incomplete-data", "empty and cut");
    onlyInv18Refused({ rows: rowsFor(SIG, 2), cut: true }, "incomplete-data", "below the minimum and cut");
    expect(inv18({ rows: rowsFor(SIG, 3), cut: true })).toMatchObject({ verdict: "fail" });
    const cases: [string, unknown][] = [
      ["rows not a list", { rows: {}, cut: true }],
      ["no rows", { cut: true }],
      ["no cut", { rows: [] }],
      ["cut false", { rows: [], cut: false }],
      ["extra key", { rows: [], cut: true, extra: 1 }],
      ["bad row", { rows: [null], cut: true }],
    ];
    for (const [label, probe] of cases) onlyInv18Refused(probe, "malformed-field", label);
  });

  it("INV18 reports only the signature that reaches the minimum", () => {
    const result = inv18([...rowsFor("check:one", 2), ...rowsFor("check:two", 3)]);
    expect(result.evidence).toEqual([`sig=check:two runs=3 oldest=${minutesAgo(1)} newest=${minutesAgo(1)}`]);
  });

  it("orders entries by distinct runs and then by signature in code unit order", () => {
    const result = inv18([...rowsFor("b", 3), ...rowsFor("a", 3), ...rowsFor("B", 3), ...rowsFor("z", 4)]);
    expect(result.evidence.map((line) => line.split(" ")[0])).toEqual(["sig=z", "sig=B", "sig=a", "sig=b"]);
  });

  it("INV18 evaluates 512 full rows, and 513 rows refuse the whole snapshot as hostile input", () => {
    const rows = Array.from({ length: 512 }, (_, i) => ({
      signature: "s".repeat(64),
      runId: `${"r".repeat(120)}${i}`,
      failedAtIso: NOW,
    }));
    expect(inv18(rows)).toMatchObject({ verdict: "fail", evidence: [`sig=${"s".repeat(64)} runs=512 oldest=${NOW} newest=${NOW}`] });
    allRefused(run({ gateRepeatFailures: [...rows, rows[0]] }), "hostile-input", "513 rows");
  });

  it("INV18 shows eight failing signatures without a count entry", () => {
    const { evidence } = inv18(many(8));
    expect(evidence).toHaveLength(8);
    expect(evidence.every((line) => line.startsWith("sig=check:file-"))).toBe(true);
  });

  it("INV18 above eight failing signatures shows the count first and then seven signatures", () => {
    const { verdict, evidence } = inv18(many(9));
    expect(verdict).toBe("fail");
    expect(evidence[0]).toBe("failingSignatures=9");
    expect(evidence.slice(1).map((line) => line.split(" ")[0])).toEqual(
      Array.from({ length: 7 }, (_, i) => `sig=check:file-0${i}`),
    );
  });

  it("INV18 is unknown when the probe is absent, unavailable or malformed", () => {
    const absent = healthy();
    delete absent.gateRepeatFailures;
    const results = evaluateInvariants(absent as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(results.find((r) => r.id === "INV18")).toMatchObject({ verdict: "unknown", evidence: ["refusal:invalid-snapshot"] });
    onlyInv18Refused({ unavailable: true, reason: "read-failed" }, "probe-unavailable", "unavailable");
    const cases: [string, unknown][] = [
      ["null", null],
      ["number", 5],
      ["string", "rows"],
      ["boolean", true],
      ["plain object", {}],
      ["array-like", { length: 1, 0: row("run-a") }],
    ];
    for (const [label, probe] of cases) onlyInv18Refused(probe, "malformed-field", label);
    const badClock = evaluateInvariants(healthy() as unknown as InvariantSnapshot, undefined, "today", types.isProxy);
    expect(badClock.find((r) => r.id === "INV18")).toMatchObject({ verdict: "unknown", evidence: ["refusal:invalid-clock"] });
  });

  it("INV18 is unknown when one row of many is malformed", () => {
    const good = row("run-d");
    const polluted = (key: string) =>
      Object.defineProperty({ ...good }, key, { value: "x", enumerable: true });
    const cases: [string, unknown][] = [
      ["null row", null],
      ["primitive row", 7],
      ["array row", []],
      ["missing key", { signature: SIG, runId: "run-d" }],
      ["extra key", { ...good, extra: 1 }],
      ["__proto__ key", polluted("__proto__")],
      ["constructor key", polluted("constructor")],
      ["prototype key", polluted("prototype")],
      ["numeric signature", { ...good, signature: 1 }],
      ["empty signature", { ...good, signature: "" }],
      ["signature outside the alphabet", { ...good, signature: "a b" }],
      ["signature of 65", { ...good, signature: "s".repeat(65) }],
      ["numeric run id", { ...good, runId: 1 }],
      ["empty run id", { ...good, runId: "" }],
      ["run id of 129", { ...good, runId: "r".repeat(129) }],
      ["run id with a control character", { ...good, runId: "run\nd" }],
      ["run id with a delete character", { ...good, runId: "run\u007f" }],
      ["numeric time", { ...good, failedAtIso: NOW_MS }],
      ["time without a zone", { ...good, failedAtIso: "2026-12-02T11:59:00" }],
      ["word as time", { ...good, failedAtIso: "yesterday" }],
    ];
    for (const [label, bad] of cases) {
      onlyInv18Refused([row("run-a"), row("run-b"), row("run-c"), bad], "malformed-field", label);
    }
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(inv18([row("r".repeat(128), 1, "s".repeat(64))]).verdict).toBe("ok");
  });

  it("INV18 accepts each threshold at its bounds and refuses every check for a value outside them", () => {
    const one = [row("run-a", 1)];
    expect(inv18(one, { gateRepeatMinRuns: 1 }).verdict).toBe("fail");
    expect(inv18(one, { gateRepeatMinRuns: 64 }).evidence).toEqual(["signatures=1", "minRuns=64", "windowMin=60"]);
    expect(inv18(one, { gateRepeatWindowMinutes: 1 }).evidence).toEqual(["signatures=1", "minRuns=3", "windowMin=1"]);
    expect(inv18(one, { gateRepeatWindowMinutes: 60 }).evidence).toEqual(["signatures=1", "minRuns=3", "windowMin=60"]);
    for (const [key, above] of [["gateRepeatMinRuns", 65], ["gateRepeatWindowMinutes", 61]] as const) {
      for (const value of [0, above, 1.5, "3"]) {
        allRefused(run({}, { [key]: value }), "invalid-thresholds", `${key} ${value}`);
      }
      allRefused(run({}, { [key]: Number.NaN }), "hostile-input", `${key} NaN`);
    }
  });

  it("INV18 allows no doctor action", () => {
    expect(INVARIANT_ALLOWED_ACTIONS.INV18).toEqual(["none"]);
    expect(INVARIANT_GLOSSARY.INV18).toContain("failure signature");
  });

  it("INV18 signatures that differ only in a line number are different conditions", () => {
    const at = (line: number) => inv18(rowsFor(`slow-gate:tests/gate-slot.test.sh:${line}`, 3)).evidence;
    expect(signatureFor(at(124)).signature).not.toBe(signatureFor(at(125)).signature);
    expect(signatureFor(at(124)).projectedTokens).toEqual(["sig=slow-gate:tests/gate-slot.test.sh:124"]);
  });

  it("INV18 keeps one condition when only the run count and the times change", () => {
    const first = inv18(rowsFor(SIG, 3, 1)).evidence;
    const later = inv18(rowsFor(SIG, 12, 30)).evidence;
    expect(first).not.toEqual(later);
    expect(signatureFor(first).signature).toBe(signatureFor(later).signature);
  });

  it("INV18 above eight failing signatures stays one condition when the count, the order or the shown signatures change", () => {
    const first = signatureFor(inv18(many(9)).evidence);
    expect(first.projectedTokens).toEqual(["failingSignatures>8"]);
    const others = [many(30), many(9, (i) => 3 + i), many(9, () => 3, "other:")];
    for (const rows of others) expect(signatureFor(inv18(rows).evidence).signature).toBe(first.signature);
    expect(signatureFor(inv18(many(8)).evidence).signature).not.toBe(first.signature);
  });

  it("INV18 refuses a hostile live probe value as hostile input and runs no getter and no trap", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const count = () => {
      trapRuns += 1;
      return undefined;
    };
    const trap = { get: count, ownKeys: () => [String(count())], getOwnPropertyDescriptor: count, getPrototypeOf: () => count() ?? null };
    const getterRow = {
      signature: SIG,
      failedAtIso: NOW,
      get runId(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const holey = new Array(2);
    holey[1] = row("run-a");
    class Rows extends Array<unknown> {}
    const cases: [string, unknown][] = [
      ["getter in a row", [getterRow]],
      ["proxy list", new Proxy([row("run-a")], trap)],
      ["proxy row", [new Proxy(row("run-a"), trap)]],
      ["array hole", holey],
      ["symbol key", [{ ...row("run-a"), [Symbol("k")]: 1 }]],
      ["513 rows", Array.from({ length: 513 }, () => row("run-a"))],
      ["enormous length", new Array(2 ** 31)],
      ["class instance", new Rows()],
      ["map", new Map([[0, row("run-a")]])],
      ["signature of 257", [{ ...row("run-a"), signature: "s".repeat(257) }]],
      ["present but undefined", undefined],
    ];
    for (const [label, probe] of cases) allRefused(run({ gateRepeatFailures: probe }), "hostile-input", label);
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });
});

describe("INV24 stranded work orders", () => {
  const row = (workOrderId: string, code: string, ageMin: number, extraMs = 0) => ({
    workOrderId,
    code,
    sinceIso: minutesAgo(ageMin, extraMs),
  });
  const dead = (workOrderId: string, ageMin = 0) => row(workOrderId, "dead-prerequisite", ageMin);
  const idle = (workOrderId: string, ageMin: number, extraMs = 0) => row(workOrderId, "never-started", ageMin, extraMs);
  const inv24 = (strandedWorkOrders: unknown, thresholds?: unknown) =>
    run({ strandedWorkOrders }, thresholds).find((r) => r.id === "INV24")!;
  const signatureFor = (rows: unknown) => {
    const read = computeMaterialSignature({ invariantId: "INV24", evidence: inv24(rows).evidence }, types.isProxy);
    if (!read.ok) throw new Error(read.reason);
    return read;
  };
  const none = (thresholdMin: number) => ({ verdict: "ok", evidence: ["stranded=0", `thresholdMin=${thresholdMin}`] });
  const refused = (code: string) => ({ verdict: "unknown", evidence: [`refusal:${code}`] });

  it("INV24 fails for a new order with a dead prerequisite", () => {
    for (const age of [0, -5]) {
      expect(inv24([dead("wo-a", age)], { strandedOrderMinutes: 10_080 }), String(age)).toMatchObject({
        verdict: "fail",
        evidence: ["stranded=1", "thresholdMin=10080", "wo-a=dead-prerequisite"],
      });
    }
  });

  it("INV24 fails at once for an order whose start was refused, as a condition of its own", () => {
    const refusedStart = row("wo-a", "start-refused", 0);
    expect(inv24([refusedStart])).toMatchObject({
      verdict: "fail",
      evidence: ["stranded=1", "thresholdMin=60", "wo-a=start-refused"],
    });
    expect(signatureFor([refusedStart]).projectedTokens).toEqual(["stranded#1-4", "start-refused"]);
  });

  it("INV24 fails for a never-started order at exactly the threshold and is ok a millisecond earlier", () => {
    expect(inv24([idle("wo-a", 60)])).toMatchObject({
      verdict: "fail",
      evidence: ["stranded=1", "thresholdMin=60", "wo-a=never-started"],
    });
    expect(inv24([idle("wo-a", 60, -1)])).toMatchObject(none(60));
  });

  it("INV24 is ok for an empty list", () => {
    expect(inv24([])).toMatchObject(none(60));
  });

  it("INV24 allows a never-started time up to 60 s after now and is unknown a millisecond beyond", () => {
    expect(inv24([idle("wo-a", 0)])).toMatchObject(none(60));
    expect(inv24([idle("wo-a", 0, -60_000)], { strandedOrderMinutes: 1 })).toMatchObject(none(1));
    expect(inv24([idle("wo-a", 0, -60_001)])).toMatchObject(refused("future-run-timestamp"));
    expect(inv24([idle("wo-a", -1440)])).toMatchObject(refused("future-run-timestamp"));
  });

  it("INV24 stays a failure when another row has a time far after now", () => {
    const future = idle("wo-future", -10);
    for (const [counted, entry] of [
      [dead("wo-dead"), "wo-dead=dead-prerequisite"],
      [idle("wo-late", 60), "wo-late=never-started"],
    ] as const) {
      for (const rows of [
        [future, counted],
        [counted, future],
      ]) {
        expect(inv24(rows)).toMatchObject({ verdict: "fail", evidence: ["stranded=1", "thresholdMin=60", entry] });
      }
    }
  });

  it("INV24 is unknown for a wait that is not known, and names a halt only when the marker was read as halted", () => {
    const unknown = row("wo-unknown", "wait-unknown", 500);
    const evidenceWith = (haltMarker: unknown) => {
      const result = run({ strandedWorkOrders: [unknown, idle("wo-young", 5)], haltMarker }).find((r) => r.id === "INV24")!;
      expect(result.verdict).toBe("unknown");
      return result.evidence;
    };
    expect(evidenceWith({ state: "halted" })).toEqual(["refusal:wait-unknown", "waitUnknown=1", "conductor=halted"]);
    for (const marker of [{ state: "clear" }, { state: "unreadable" }, UNAVAILABLE, null, "halted"]) {
      expect(evidenceWith(marker), JSON.stringify(marker)).toEqual(["refusal:wait-unknown", "waitUnknown=1"]);
    }
  });

  it("INV24 fails for a stranded order beside a wait that is not known, and a future time stays its own cause", () => {
    const unknown = row("wo-unknown", "wait-unknown", 500);
    expect(inv24([unknown, dead("wo-dead")])).toMatchObject({
      verdict: "fail",
      evidence: ["stranded=1", "thresholdMin=60", "waitUnknown=1", "wo-dead=dead-prerequisite"],
    });
    expect(signatureFor([unknown, dead("wo-dead")]).projectedTokens).toEqual(signatureFor([dead("wo-dead")]).projectedTokens);
    expect(inv24([unknown, idle("wo-future", -10)])).toMatchObject(refused("future-run-timestamp"));
  });

  it("INV24 is unknown as malformed when a malformed row stands beside a future one", () => {
    const future = idle("wo-future", -10);
    const bad = { ...idle("wo-bad", 90), code: "held" };
    for (const rows of [
      [future, bad],
      [bad, future],
      [future, bad, dead("wo-dead")],
    ]) {
      expect(inv24(rows)).toMatchObject(refused("malformed-field"));
    }
  });

  it("INV24 names the oldest orders first, whatever the order of the rows, and at most six of them", () => {
    const rows = [
      dead("wo-newest", 1),
      idle("wo-a", 100),
      idle("wo-young", 59),
      dead("wo-oldest", 500),
      idle("wo-B", 100),
      // The same instant as wo-second below, written with an offset so that its text differs.
      { workOrderId: "wo-offset", code: "never-started", sinceIso: "2026-12-02T10:40:00.000+02:00" },
      dead("wo-mid", 90),
      idle("wo-second", 200),
      dead("wo-eighth", 2),
    ];
    const expected = [
      "stranded=8",
      "thresholdMin=60",
      "wo-oldest=dead-prerequisite",
      "wo-offset=never-started",
      "wo-second=never-started",
      "wo-B=never-started",
      "wo-a=never-started",
      "wo-mid=dead-prerequisite",
    ];
    for (const probe of [rows, [...rows].reverse()]) {
      expect(inv24(probe)).toMatchObject({ verdict: "fail", evidence: expected });
    }
  });

  it("INV24 is unknown when the reading is absent, unavailable or malformed", () => {
    const absent = healthy();
    delete absent.strandedWorkOrders;
    const results = evaluateInvariants(absent as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(results.find((r) => r.id === "INV24")).toMatchObject(refused("invalid-snapshot"));
    expect(inv24(UNAVAILABLE)).toMatchObject(refused("probe-unavailable"));
    const good = idle("wo-a", 90);
    const without = (key: string) => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
    const malformed: [string, unknown][] = [
      ["null", null],
      ["number", 7],
      ["string", "rows"],
      ["boolean", true],
      ["empty record", {}],
      ["array-like", { length: 1, 0: good }],
      ["null row", [null]],
      ["string row", ["wo-a"]],
      ["array row", [[good]]],
      ["no id", [without("workOrderId")]],
      ["no code", [without("code")]],
      ["no time", [without("sinceIso")]],
      ["extra key", [{ ...good, extra: 1 }]],
      ["own __proto__", JSON.parse(`[{"__proto__":1,"workOrderId":"wo-a","code":"never-started","sinceIso":"${NOW}"}]`)],
      ["own constructor", [{ ...good, constructor: 1 }]],
      ["own prototype", [{ ...good, prototype: 1 }]],
      ["number id", [{ ...good, workOrderId: 5 }]],
      ["number code", [{ ...good, code: 5 }]],
      ["number time", [{ ...good, sinceIso: 5 }]],
      ["unknown code", [{ ...good, code: "held" }]],
      ["empty id", [idle("", 90)]],
      ["id with a leading hyphen", [idle("-wo", 90)]],
      ["id with a space", [idle("wo a", 90)]],
      ["id with a slash", [idle("wo/a", 90)]],
      ["id with a line break", [idle("wo\na", 90)]],
      ["id ending in a line break", [idle("wo-a\n", 90)]],
      ["id with an equals sign", [idle("wo=a", 90)]],
      ["id with a leading dot", [idle(".wo", 90)]],
      ["id of 129", [idle("w".repeat(129), 90)]],
      ["no ISO time", [{ ...good, sinceIso: "yesterday" }]],
      ["time without zone", [{ ...good, sinceIso: "2026-12-02T11:00:00" }]],
      ["65 rows", Array.from({ length: 65 }, (_, i) => idle(`wo-${i}`, 90))],
    ];
    for (const [label, probe] of malformed) {
      const all = run({ strandedWorkOrders: probe });
      expect(all.find((r) => r.id === "INV24"), label).toMatchObject(refused("malformed-field"));
      expect(all.filter((r) => r.id !== "INV24").every((r) => r.verdict === "ok"), label).toBe(true);
    }
    expect(inv24(Array.from({ length: 64 }, (_, i) => idle(`wo-${i}`, 90))).evidence[0]).toBe("stranded=64");
    expect(inv24([idle("w".repeat(128), 90)]).evidence[2]).toBe(`${"w".repeat(128)}=never-started`);
    const badClock = evaluateInvariants(healthy() as unknown as InvariantSnapshot, undefined, "today", types.isProxy);
    expect(badClock.find((r) => r.id === "INV24")).toMatchObject(refused("invalid-clock"));
  });

  it("INV24 counts an id with a colon and an at sign and shows it whole", () => {
    const longest = `wo:a@1${"x".repeat(122)}`;
    expect(inv24([idle("wo:a@1", 90), dead(longest)])).toMatchObject({
      verdict: "fail",
      evidence: ["stranded=2", "thresholdMin=60", "wo:a@1=never-started", `${longest}=dead-prerequisite`],
    });
  });

  it("INV24 is unknown when one row of many is malformed", () => {
    const bad = { ...idle("wo-bad", 90), code: "held" };
    for (const rows of [
      [bad, dead("wo-a"), idle("wo-b", 90)],
      [dead("wo-a"), bad, idle("wo-b", 90)],
      [dead("wo-a"), idle("wo-b", 90), bad],
    ]) {
      expect(inv24(rows)).toMatchObject(refused("malformed-field"));
    }
  });

  it("INV24 accepts its threshold at both bounds and refuses every check for a value outside them", () => {
    for (const minutes of [1, 10_080]) {
      const thresholds = { strandedOrderMinutes: minutes };
      expect(inv24([idle("wo-a", minutes)], thresholds).verdict).toBe("fail");
      expect(inv24([idle("wo-a", minutes, -1)], thresholds)).toMatchObject(none(minutes));
    }
    for (const bad of [0, -1, 10_081, 1.5, "60", null]) {
      const r = run({}, { strandedOrderMinutes: bad });
      expect(r.map((x) => x.id), String(bad)).toEqual([...INVARIANT_IDS]);
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:invalid-thresholds"), String(bad)).toBe(true);
    }
  });

  it("INV24 has a glossary entry that says when it fails", () => {
    expect(INVARIANT_GLOSSARY.INV24).toContain("approved work orders that nothing will start");
  });

  it("INV24 allows no doctor action", () => {
    expect(INVARIANT_ALLOWED_ACTIONS.INV24).toEqual(["none"]);
  });

  it("INV24 keeps one condition when only the order ids change", () => {
    const first = signatureFor([dead("wo-a", 90), idle("wo-b", 80)]);
    const renamed = signatureFor([idle("run-7", 90), dead("run-8", 80), idle("run-9", 70)]);
    expect(first.projectedTokens).toEqual(["stranded#1-4", "dead-prerequisite", "never-started"]);
    expect(renamed.projectedTokens).toEqual(first.projectedTokens);
    expect(renamed.signature).toBe(first.signature);
  });

  it("INV24 starts a new condition when the codes or the count bucket change", () => {
    const base = signatureFor([dead("wo-a")]).signature;
    expect(signatureFor([idle("wo-a", 90)]).signature).not.toBe(base);
    expect(signatureFor(Array.from({ length: 5 }, (_, i) => dead(`wo-${i}`))).signature).not.toBe(base);
  });

  it("INV24 refuses a hostile live probe value as hostile input and runs no getter and no trap", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const count = () => {
      trapRuns += 1;
      return undefined;
    };
    const trap = { get: count, ownKeys: () => [String(count())], getOwnPropertyDescriptor: count, getPrototypeOf: () => count() ?? null };
    const getterRow = {
      code: "never-started",
      sinceIso: NOW,
      get workOrderId(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const holey = new Array(2);
    holey[1] = dead("wo-a");
    const cases: [string, unknown][] = [
      ["getter in a row", [getterRow]],
      ["proxy list", new Proxy([dead("wo-a")], trap)],
      ["proxy row", [new Proxy(dead("wo-a"), trap)]],
      ["array hole", holey],
      ["symbol key", [{ ...dead("wo-a"), [Symbol("k")]: 1 }]],
      ["enormous length", new Array(2 ** 31)],
      ["present but undefined", undefined],
    ];
    for (const [label, probe] of cases) {
      const r = run({ strandedWorkOrders: probe });
      expect(r.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
      expect(r.find((x) => x.id === "INV24"), label).toMatchObject(refused("hostile-input"));
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input"), label).toBe(true);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });
});

describe("INV25 reviewer silence", () => {
  const row = (seat: string, noAnswer: number, spanMinutes = 0, runs = 0) => ({
    seat,
    noAnswer,
    spanMinutes,
    runs,
  });
  const silentSeat = () => row("review-seat-a", 5, 15, 2);
  const inv25 = (reviewerSilence: unknown) =>
    run({ reviewerSilence }).find((r) => r.id === "INV25")!;
  const okEvidence = (seats: number) => [
    "silentSeats=0",
    `seats=${seats}`,
    "minNoAnswer=5",
    "minSpanMin=15",
    "minRuns=2",
  ];
  const silentEvidence = (silentSeats: number, seats: number) => [
    "check=reviewer-silence",
    `silentSeats=${silentSeats}`,
    `seats=${seats}`,
    "minNoAnswer=5",
    "minSpanMin=15",
    "minRuns=2",
  ];
  const refused = (code: string) => ({ verdict: "unknown", evidence: [`refusal:${code}`] });

  it("INV25 fails with counts-only evidence when a reviewer seat is silent and is ok otherwise", () => {
    expect(inv25([])).toMatchObject({ verdict: "ok", evidence: okEvidence(0) });
    // A seat just below any single threshold is not silent, whatever the other fields.
    expect(inv25([row("a", 4, 30, 4)])).toMatchObject({ verdict: "ok", evidence: okEvidence(1) });
    expect(inv25([row("a", 5, 14, 2)])).toMatchObject({ verdict: "ok", evidence: okEvidence(1) });
    expect(inv25([row("a", 5, 15, 1)])).toMatchObject({ verdict: "ok", evidence: okEvidence(1) });
    // The summary's own rule: a trailing streak shorter than two attempts has no span.
    expect(inv25([row("a", 1, 0, 1)])).toMatchObject({ verdict: "ok", evidence: okEvidence(1) });
    // At every threshold together the seat is silent, and the evidence keeps counts only.
    const failing = inv25([silentSeat(), row("other", 0)]);
    expect(failing).toMatchObject({ verdict: "fail", evidence: silentEvidence(1, 2) });
    expect(failing.evidence.join("|")).not.toContain("review-seat-a");
    expect(failing.evidence.join("|")).not.toContain("other");
    expect(
      inv25(Array.from({ length: 7 }, (_, i) => row(`seat-${i}`, 6, 20, 3))),
    ).toMatchObject({ verdict: "fail", evidence: silentEvidence(7, 7) });
  });

  it("INV25 refuses malformed rows and hostile live inputs without throwing", () => {
    const good = silentSeat();
    const without = (key: string) =>
      Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
    const malformed: [string, unknown][] = [
      ["null", null],
      ["number", 7],
      ["string", "rows"],
      ["boolean", true],
      ["empty record", {}],
      ["array-like", { length: 1, 0: good }],
      ["array-like of enormous length", { length: 1e9 }],
      ["null row", [null]],
      ["string row", ["a"]],
      ["array row", [[good]]],
      ["no seat", [without("seat")]],
      ["no noAnswer", [without("noAnswer")]],
      ["no span", [without("spanMinutes")]],
      ["no runs", [without("runs")]],
      ["extra key", [{ ...good, extra: 1 }]],
      ["own __proto__", JSON.parse(`[{"__proto__":1,"seat":"a","noAnswer":0,"spanMinutes":0,"runs":0}]`)],
      ["own constructor", [{ ...good, constructor: 1 }]],
      ["own prototype", [{ ...good, prototype: 1 }]],
      ["number seat", [{ ...good, seat: 5 }]],
      ["empty seat", [row("", 0)]],
      ["blank seat", [row("   ", 0)]],
      ["negative noAnswer", [{ ...good, noAnswer: -1 }]],
      ["fractional runs", [{ ...good, runs: 1.5 }]],
      ["noAnswer 0 with runs 1", [row("a", 0, 0, 1)]],
      ["noAnswer 0 with a span", [row("a", 0, 3, 0)]],
      ["noAnswer with no runs", [row("a", 5, 15, 0)]],
      ["runs above noAnswer", [row("a", 5, 15, 6)]],
      ["noAnswer 1 with no runs", [row("a", 1, 0, 0)]],
      ["noAnswer 1 with two runs", [row("a", 1, 0, 2)]],
      ["noAnswer 1 with a span", [row("a", 1, 5, 1)]],
      ["257 rows", Array.from({ length: 257 }, () => row("a", 0))],
    ];
    for (const [label, probe] of malformed) {
      const all = run({ reviewerSilence: probe });
      expect(all.find((r) => r.id === "INV25"), label).toMatchObject(refused("malformed-field"));
      expect(all.filter((r) => r.id !== "INV25").every((r) => r.verdict === "ok"), label).toBe(true);
    }
    // Hostile live values: the whole snapshot run is refused as hostile input, no getter and no trap runs.
    let getterRuns = 0;
    let trapRuns = 0;
    const count = () => {
      trapRuns += 1;
      return undefined;
    };
    const trap = {
      get: count,
      ownKeys: () => [String(count())],
      getOwnPropertyDescriptor: count,
      getPrototypeOf: () => count() ?? null,
    };
    const getterRow = {
      noAnswer: 0,
      spanMinutes: 0,
      runs: 0,
      get seat(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const holey = new Array(2);
    holey[1] = good;
    const cases: [string, unknown][] = [
      ["getter in a row", [getterRow]],
      ["proxy list", new Proxy([good], trap)],
      ["proxy row", [new Proxy(good, trap)]],
      ["array hole", holey],
      ["seat over the snapshot string cap", [row("s".repeat(257), 0)]],
      ["symbol probe", Symbol("k")],
      ["present but undefined", undefined],
    ];
    for (const [label, probe] of cases) {
      const r = run({ reviewerSilence: probe });
      expect(r.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
      expect(r.find((x) => x.id === "INV25"), label).toMatchObject(refused("hostile-input"));
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input"), label).toBe(true);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });

  it("INV25 has a glossary entry and allows no doctor action", () => {
    expect(INVARIANT_GLOSSARY.INV25).toContain("review-stage reviewer seat");
    expect(INVARIANT_ALLOWED_ACTIONS.INV25).toEqual(["none"]);
  });
});

describe("INV22 advisory age", () => {
  const row = (state: string, openedAgeMin: number, actingAgeMin: number | null = null, extraMs = 0) => ({
    state,
    openedAtIso: minutesAgo(openedAgeMin, extraMs),
    actingAtIso: actingAgeMin === null ? null : minutesAgo(actingAgeMin, extraMs),
  });
  const inv22 = (advisoryAge: unknown, thresholds?: unknown) =>
    run({ advisoryAge }, thresholds).find((r) => r.id === "INV22")!;
  const signatureFor = (rows: unknown) => {
    const read = computeMaterialSignature({ invariantId: "INV22", evidence: inv22(rows).evidence }, types.isProxy);
    if (!read.ok) throw new Error(read.reason);
    return read;
  };
  const none = () => ({
    verdict: "ok",
    evidence: ["open=0", "acting=0", "oldestMin=0", "openLimitMin=120", "actingLimitMin=1440"],
  });
  const refused = (code: string) => ({ verdict: "unknown", evidence: [`refusal:${code}`] });

  it("an open advisory older than the limit fails the check", () => {
    expect(inv22([row("open", 121)])).toMatchObject({
      verdict: "fail",
      evidence: ["open=1", "acting=0", "oldestMin=121", "openLimitMin=120", "actingLimitMin=1440"],
    });
    expect(inv22([row("open", 10_081)], { advisoryOpenUnackedMinutes: 10_080 })).toMatchObject({
      verdict: "fail",
      evidence: ["open=1", "acting=0", "oldestMin=10081", "openLimitMin=10080", "actingLimitMin=1440"],
    });
    // The oldest open age wins, whatever the order of the rows.
    for (const rows of [[row("open", 121), row("open", 500)], [row("open", 500), row("open", 121)]]) {
      expect(inv22(rows).evidence[2]).toBe("oldestMin=500");
    }
  });

  it("an acting advisory older than the limit fails the check", () => {
    expect(inv22([row("acting", 0, 1441)])).toMatchObject({
      verdict: "fail",
      evidence: ["open=0", "acting=1", "oldestMin=1441", "openLimitMin=120", "actingLimitMin=1440"],
    });
    expect(inv22([row("acting", 0, 43_201)], { advisoryActingMinutes: 43_200 })).toMatchObject({
      verdict: "fail",
      evidence: ["open=0", "acting=1", "oldestMin=43201", "openLimitMin=120", "actingLimitMin=43200"],
    });
    // An acting row is judged by when it started acting, never by how long ago it opened.
    expect(inv22([row("acting", 100_000, 10)])).toMatchObject(none());
  });

  it("acknowledged, recovered and stale advisories never count", () => {
    for (const state of ["acknowledged", "recovered", "stale"] as const) {
      expect(inv22([row(state, 100_000, 100_000)]), state).toMatchObject(none());
    }
    expect(inv22([])).toMatchObject(none());
  });

  it("an advisory exactly at the limit does not count", () => {
    expect(inv22([row("open", 120)])).toMatchObject(none());
    expect(inv22([row("acting", 0, 1440)])).toMatchObject(none());
    expect(inv22([row("open", 1)], { advisoryOpenUnackedMinutes: 1 })).toMatchObject({
      verdict: "ok",
      evidence: ["open=0", "acting=0", "oldestMin=0", "openLimitMin=1", "actingLimitMin=1440"],
    });
    // One millisecond past the limit does count.
    expect(inv22([row("open", 120, null, 1)]).verdict).toBe("fail");
    expect(inv22([row("acting", 0, 1440)], { advisoryActingMinutes: 1440 }).verdict).toBe("ok");
    expect(inv22([row("acting", 0, 1440, 1)], { advisoryActingMinutes: 1440 }).verdict).toBe("fail");
  });

  it("an unreadable advisory store makes the check unknown", () => {
    expect(inv22(UNAVAILABLE)).toMatchObject(refused("probe-unavailable"));
    const absent = healthy();
    delete absent.advisoryAge;
    const results = evaluateInvariants(absent as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(results.find((r) => r.id === "INV22")).toMatchObject(refused("invalid-snapshot"));
    const badClock = evaluateInvariants(healthy() as unknown as InvariantSnapshot, undefined, "today", types.isProxy);
    expect(badClock.find((r) => r.id === "INV22")).toMatchObject(refused("invalid-clock"));
  });

  it("a malformed row or a future time is never ok", () => {
    const good = row("open", 90);
    const without = (key: string) => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
    const malformed: [string, unknown][] = [
      ["null", null],
      ["number", 7],
      ["string", "rows"],
      ["boolean", true],
      ["empty record", {}],
      ["array-like", { length: 1, 0: good }],
      ["null row", [null]],
      ["string row", ["open"]],
      ["array row", [[good]]],
      ["no state", [without("state")]],
      ["no opened time", [without("openedAtIso")]],
      ["no acting time", [without("actingAtIso")]],
      ["extra key", [{ ...good, extra: 1 }]],
      ["own __proto__", JSON.parse(`[{"__proto__":1,"state":"open","openedAtIso":"${NOW}","actingAtIso":null}]`)],
      ["own constructor", [{ ...good, constructor: 1 }]],
      ["own prototype", [{ ...good, prototype: 1 }]],
      ["number state", [{ ...good, state: 5 }]],
      ["number opened time", [{ ...good, openedAtIso: 5 }]],
      ["number acting time", [{ ...good, actingAtIso: 5 }]],
      ["unknown state", [{ ...good, state: "held" }]],
      ["acting without a time", [{ ...good, state: "acting" }]],
      ["no ISO time", [{ ...good, openedAtIso: "yesterday" }]],
      ["time without zone", [{ ...good, openedAtIso: "2026-12-02T11:00:00" }]],
      ["acting time without zone", [{ ...good, state: "acting", actingAtIso: "2026-12-02T11:00:00" }]],
    ];
    for (const [label, probe] of malformed) {
      const all = run({ advisoryAge: probe });
      expect(all.find((r) => r.id === "INV22"), label).toMatchObject(refused("malformed-field"));
      expect(all.filter((r) => r.id !== "INV22").every((r) => r.verdict === "ok"), label).toBe(true);
    }
    expect(inv22(Array.from({ length: 512 }, () => good)).evidence[0]).toBe("open=0");
    // A time after now is unknown, never ok, and nothing of the row is echoed.
    expect(inv22([row("open", -10)])).toMatchObject(refused("future-run-timestamp"));
    expect(inv22([row("acting", -10, -10)])).toMatchObject(refused("future-run-timestamp"));
    // A moment past now is unknown too, with no clock slack.
    expect(inv22([row("open", 0, null, -1)])).toMatchObject(refused("future-run-timestamp"));
    expect(inv22([row("acting", 0, 0, -1)])).toMatchObject(refused("future-run-timestamp"));
    // A future time beside a counted row is still unknown, never a failure.
    expect(inv22([row("open", -10), row("open", 500)])).toMatchObject(refused("future-run-timestamp"));
    expect(inv22([row("acting", 0, -10), row("open", 500)])).toMatchObject(refused("future-run-timestamp"));
  });

  it("accepts its thresholds at both bounds and refuses every check for a value outside them", () => {
    expect(inv22([row("open", 2)], { advisoryOpenUnackedMinutes: 1 }).verdict).toBe("fail");
    expect(inv22([row("open", 10_081)], { advisoryOpenUnackedMinutes: 10_080 }).verdict).toBe("fail");
    expect(inv22([row("acting", 0, 2)], { advisoryActingMinutes: 1 }).verdict).toBe("fail");
    expect(inv22([row("acting", 0, 43_201)], { advisoryActingMinutes: 43_200 }).verdict).toBe("fail");
    for (const bad of [0, -1, 10_081, 1.5, "120", null]) {
      const r = run({}, { advisoryOpenUnackedMinutes: bad });
      expect(r.map((x) => x.id), String(bad)).toEqual([...INVARIANT_IDS]);
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:invalid-thresholds"), String(bad)).toBe(true);
    }
    for (const bad of [0, -1, 43_201, 1.5, "1440", null]) {
      const r = run({}, { advisoryActingMinutes: bad });
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:invalid-thresholds"), String(bad)).toBe(true);
    }
  });

  it("has a glossary entry that says when it fails", () => {
    expect(INVARIANT_GLOSSARY.INV22).toContain("stuck too long in its state");
  });

  it("allows no doctor action", () => {
    expect(INVARIANT_ALLOWED_ACTIONS.INV22).toEqual(["none"]);
  });

  it("keeps one condition when only the ages change", () => {
    const first = signatureFor([row("open", 121), row("acting", 0, 1441)]);
    const older = signatureFor([row("open", 500), row("acting", 0, 9000)]);
    expect(first.projectedTokens).toEqual(["open#1-4", "acting#1-4"]);
    expect(older.projectedTokens).toEqual(first.projectedTokens);
    expect(older.signature).toBe(first.signature);
  });

  it("starts a new condition when a count bucket changes", () => {
    const base = signatureFor([row("open", 121)]).signature;
    expect(signatureFor([row("acting", 0, 1441)]).signature).not.toBe(base);
    expect(signatureFor(Array.from({ length: 5 }, () => row("open", 121))).signature).not.toBe(base);
  });

  it("refuses a hostile live probe value as hostile input and runs no getter and no trap", () => {
    let getterRuns = 0;
    let trapRuns = 0;
    const count = () => {
      trapRuns += 1;
      return undefined;
    };
    const trap = { get: count, ownKeys: () => [String(count())], getOwnPropertyDescriptor: count, getPrototypeOf: () => count() ?? null };
    const getterRow = {
      state: "open",
      actingAtIso: null,
      get openedAtIso(): string {
        getterRuns += 1;
        throw new Error("boom");
      },
    };
    const holey = new Array(2);
    holey[1] = row("open", 90);
    class Rows extends Array<unknown> {}
    const cases: [string, unknown][] = [
      ["getter in a row", [getterRow]],
      ["proxy list", new Proxy([row("open", 90)], trap)],
      ["proxy row", [new Proxy(row("open", 90), trap)]],
      ["array hole", holey],
      ["symbol key", [{ ...row("open", 90), [Symbol("k")]: 1 }]],
      ["enormous length", new Array(2 ** 31)],
      ["class instance", new Rows()],
      ["513 rows", Array.from({ length: 513 }, () => row("open", 90))],
      ["present but undefined", undefined],
    ];
    for (const [label, probe] of cases) {
      const r = run({ advisoryAge: probe });
      expect(r.map((x) => x.id), label).toEqual([...INVARIANT_IDS]);
      expect(r.find((x) => x.id === "INV22"), label).toMatchObject(refused("hostile-input"));
      expect(r.every((x) => x.verdict === "unknown" && x.evidence[0] === "refusal:hostile-input"), label).toBe(true);
    }
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
  });
});

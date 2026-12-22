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
    scheduledJobs: { jobs: 2, hostsUnread: 0, hostsNotChecked: [], settling: 0, findingCount: 0, findings: [] },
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

  it("INV1S2: the 04:35Z shape (five gating rows over 30 minutes old, each with a running job started under 30 minutes ago or a clean finish under 30 minutes ago and fewer than 3 passes) is ok with exempt=5", () => {
    // The 04:35Z reading: five gates older than the 30 minute window (64 and 74 minutes), four of them
    // without a job in the listing. Each one is visibly progressing, so none of them is a stall.
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => ({
        ...entry(`running-${i}`, 64, false),
        newestJobState: "running",
        newestJobAtIso: minutesAgo(5),
        driverPassesSince: 0,
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        ...entry(`finished-${i}`, 74, false),
        newestJobState: "finished-ok",
        newestJobAtIso: minutesAgo(4),
        driverPassesSince: 2,
      })),
    ];
    const r = inv1(rows, { gatingStallMinCount: 5 });
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual([
      "stalled=0",
      "min=5",
      "noJob=0",
      "oldestMin=0",
      "waitingForSlot=0",
      "exempt=5",
    ]);
  });

  it("INV1S2: a row whose newest job finished clean 30 minutes ago or more is stalled", () => {
    const row = {
      ...entry("finished-old", 64, true),
      newestJobState: "finished-ok",
      newestJobAtIso: minutesAgo(30),
      driverPassesSince: 0,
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
  });

  it("INV1S2: a row whose newest job finished clean with 3 driver passes since and no new job is stalled", () => {
    const row = {
      ...entry("finished-three-passes", 64, true),
      newestJobState: "finished-ok",
      newestJobAtIso: minutesAgo(5),
      driverPassesSince: 3,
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
    // Two passes are still a moving driver; the third one is the limit.
    const two = inv1([{ ...row, driverPassesSince: 2 }], { gatingStallMinCount: 1 });
    expect(two.verdict).toBe("ok");
    expect(two.evidence).toContain("exempt=1");
  });

  it("INV1S2: a row whose newest job died, was lost or finished with a non-zero exit is stalled past the age rule", () => {
    // A job without a live process reads `died`, a swept directory reads `lost` and a non-zero exit reads
    // `other`: the host's own states, all of which the domain knows as `other`.
    const died = {
      ...entry("died", 64, false),
      newestJobState: "other",
      newestJobAtIso: minutesAgo(5),
      driverPassesSince: 0,
    };
    const failed = {
      ...entry("failed", 64, false),
      newestJobState: "other",
      newestJobAtIso: minutesAgo(5),
      driverPassesSince: 0,
    };
    // A lost record has no job at all: the row carries no reading and is judged as today.
    const lost = entry("lost", 64, false);
    const r = inv1([died, failed, lost], { gatingStallMinCount: 1 });
    expect(r.verdict).toBe("fail");
    expect(r.evidence).toEqual([
      "stalled=3",
      "min=1",
      "noJob=3",
      "oldestMin=64",
      "waitingForSlot=0",
      "exempt=0",
    ]);
  });

  it("INV1S2: a running job started 30 minutes ago or more does not exempt its row", () => {
    const row = {
      ...entry("running-old", 64, true),
      newestJobState: "running",
      newestJobAtIso: minutesAgo(30),
      driverPassesSince: 0,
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
    const fresh = inv1([{ ...row, newestJobAtIso: minutesAgo(30, -1) }], { gatingStallMinCount: 1 });
    expect(fresh.verdict).toBe("ok");
    expect(fresh.evidence).toContain("exempt=1");
  });

  it("INV1S2: a row without the three fields is judged as today", () => {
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
    // A reading that cannot be completed is no reading: no time, or no pass count for a finished job.
    const noTime = inv1(
      [{ ...entry("no-time", 64, true), newestJobState: "running" }],
      { gatingStallMinCount: 1 },
    );
    expect(noTime.verdict).toBe("fail");
    expect(noTime.evidence).toContain("exempt=0");
    const noPasses = inv1(
      [{ ...entry("no-passes", 64, true), newestJobState: "finished-ok", newestJobAtIso: minutesAgo(2) }],
      { gatingStallMinCount: 1 },
    );
    expect(noPasses.verdict).toBe("fail");
    expect(noPasses.evidence).toContain("exempt=0");
  });

  it("INV1S2: a wrongly typed field, a malformed time or a negative pass count is unknown, never ok", () => {
    const base = entry("a", 64, true);
    const bad: unknown[] = [
      { ...base, newestJobState: "RUNNING" },
      { ...base, newestJobState: 1 },
      { ...base, newestJobState: null },
      { ...base, newestJobAtIso: "yesterday" },
      { ...base, newestJobAtIso: "2026-12-02T11:00:00" },
      { ...base, newestJobAtIso: 5 },
      { ...base, driverPassesSince: -1 },
      { ...base, driverPassesSince: 1.5 },
      { ...base, driverPassesSince: "2" },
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

  it("is unknown with refusal:future-run-timestamp when sinceIso or parkedSinceIso is after now", () => {
    const after = new Date(NOW_MS + 1).toISOString();
    expect(inv15([{ sinceIso: after }])).toMatchObject({
      verdict: "unknown",
      evidence: ["refusal:future-run-timestamp"],
    });
    expect(inv16([{ parkedSinceIso: after }])).toMatchObject({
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

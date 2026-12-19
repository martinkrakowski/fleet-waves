import { describe, expect, it, vi } from "vitest";

import type { DoctorFindingRecord } from "../../application/ports/out/FindingsLogPort.out-port.js";
import type { LaneRunJournalEntryRecord } from "../../domain/lane-run-journal.js";
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from "../../domain/lane-plan-records.js";
import type { LaneRunRecord } from "../../domain/lane-run-records.js";
import type { OrchestratorTickRecord } from "../../application/ports/out/OrchestratorTickJournalPort.out-port.js";
import {
  OrchestratorSnapshotSourceAdapter,
  type OrchestratorSnapshotSourceAdapterOptions,
} from "./OrchestratorSnapshotSourceAdapter.adapter.js";

const NOW = "2026-12-18T12:00:00.000Z";
const HEAD = "a".repeat(40);
const RUN_ID = "run-01MA5P0Y2ESBX4J0ZJJJRE8HS0";

type SnapshotRunRecord = LaneRunRecord & {
  readonly ownerHold?: boolean | null;
};

function runRecord(
  overrides: Partial<SnapshotRunRecord> = {},
): SnapshotRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: "work-1",
    tier: 2,
    seatPlanRef: "b".repeat(64),
    cursors: { "first-pass": null, fix: null, review: null },
    round: 1,
    attemptIds: ["attempt-1"],
    prNumber: 41,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 2,
    runPolicyRevision: "policy-1",
    ownerHold: false,
    ...overrides,
  };
}

function conductEntry(runId: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `entry-${runId}`,
    kind: "conduct",
    key: null,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: "running",
  };
}

function planLane(
  laneId: string,
  overrides: Partial<PlannedLaneRecord> = {},
): PlannedLaneRecord {
  return {
    laneId,
    aliases: [],
    scope: "packages/example",
    packages: ["packages/example"],
    sharedFiles: [],
    tier: 1,
    after: [],
    decisions: [],
    status: "planned",
    brief: null,
    mergedPr: null,
    ...overrides,
  };
}

function lanePlan(lanes: readonly PlannedLaneRecord[]): LanePlanRecord {
  return {
    version: 1,
    projectId: "project-1",
    planId: "plan-1",
    revision: 1,
    digest: "c".repeat(64),
    doc: "plan",
    lanes,
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: NOW,
  };
}

function finding(id: string): DoctorFindingRecord {
  return {
    invariantId: "INV1",
    evidenceDigest: id,
    recordedAtIso: NOW,
    category: "test",
    confidence: 1,
    action: "investigate" as never,
    summary: "a finding",
    escalated: false,
    reasonCode: null,
    model: null,
    promptVersion: null,
  };
}

function tick(
  actions: OrchestratorTickRecord["actions"],
): OrchestratorTickRecord {
  return {
    tickId: "tick-1",
    startedAt: NOW,
    modeConfigured: "shadow",
    modeApplied: "shadow",
    snapshotHash: "d".repeat(64),
    snapshotBytes: 100,
    seatId: "seat-1",
    outcome: "actions-applied",
    reasoning: "reason",
    proposals: [],
    verdicts: [],
    actions,
    usage: null,
    appliedFor: null,
  };
}

interface Harness {
  readonly options: OrchestratorSnapshotSourceAdapterOptions;
  readonly runList: ReturnType<typeof vi.fn>;
  readonly runJournalList: ReturnType<typeof vi.fn>;
  readonly haltRead: ReturnType<typeof vi.fn>;
  readonly reservationList: ReturnType<typeof vi.fn>;
  readonly attemptList: ReturnType<typeof vi.fn>;
  readonly forgeList: ReturnType<typeof vi.fn>;
  readonly planList: ReturnType<typeof vi.fn>;
  readonly findingsList: ReturnType<typeof vi.fn>;
  readonly tickList: ReturnType<typeof vi.fn>;
}

function harness(
  overrides: Partial<OrchestratorSnapshotSourceAdapterOptions> = {},
): Harness {
  const runList = vi.fn(async () => [runRecord()]);
  const runJournalList = vi.fn(
    async (runIds: readonly string[]) =>
      new Map(runIds.map((runId) => [runId, [conductEntry(runId)]])),
  );
  const haltRead = vi.fn(async () => ({
    state: "clear" as const,
    record: null,
  }));
  const reservationList = vi.fn(async () => []);
  const attemptList = vi.fn(async () => []);
  const forgeList = vi.fn(async () => ({
    outcome: "listed" as const,
    pullRequests: [
      { number: 41, headSha: HEAD, baseRef: "main", labels: ["tier:2"] },
    ],
  }));
  const planList = vi.fn(async () => [
    lanePlan([planLane("lane-ready", { tier: 2 })]),
  ]);
  const findingsList = vi.fn(async () => ({
    outcome: "listed" as const,
    findings: [finding("finding-1")],
  }));
  const tickList = vi.fn(async () => [tick([])]);

  const options: OrchestratorSnapshotSourceAdapterOptions = {
    runRepo: { list: runList },
    runJournal: { listForRuns: runJournalList },
    halt: { read: haltRead },
    executionJournal: { listActiveReservations: reservationList },
    attemptRepo: { listAllAttempts: attemptList },
    forgeRead: { listOpenPullRequestsByBase: forgeList },
    lanePlans: { listLanePlans: planList },
    findingsLog: { listRecentFindings: findingsList },
    tickJournal: { list: tickList },
    nowIso: () => NOW,
    ...overrides,
  };

  return {
    options,
    runList,
    runJournalList,
    haltRead,
    reservationList,
    attemptList,
    forgeList,
    planList,
    findingsList,
    tickList,
  };
}

describe("OrchestratorSnapshotSourceAdapter", () => {
  it("maps run, pull request, unit and finding sources to the snapshot input", async () => {
    const credentialLike = ["sk", "-", "live", "_", "not-a-real-key"].join("");
    const labelsBeyondCap = [
      "tier:2",
      ...Array.from({ length: 64 }, () => "label"),
      "tier:1",
    ];
    const run = runRecord({
      clientContent: credentialLike,
    } as Partial<SnapshotRunRecord>);
    const forgeList = vi.fn(async () => ({
      outcome: "listed" as const,
      pullRequests: [
        {
          number: 41,
          headSha: HEAD,
          baseRef: "main",
          labels: ["tier:2", credentialLike],
        },
        {
          number: 42,
          headSha: "e".repeat(40),
          baseRef: "main",
          labels: ["tier:1", "tier:2"],
        },
        {
          number: 43,
          headSha: "f".repeat(40),
          baseRef: "main",
          labels: ["tier:10", "tier:2"],
        },
        {
          number: 44,
          headSha: "1".repeat(40),
          baseRef: "main",
          labels: labelsBeyondCap,
        },
      ],
    }));
    const planList = vi.fn(async () => [
      lanePlan([
        planLane("lane-ready", { tier: 2 }),
        planLane("lane-blocked", {
          after: [
            { projectId: "project-1", planId: "plan-1", laneId: "lane-ready" },
          ],
        }),
        planLane("lane-merged", {
          mergedPr: { repository: "owner/repo", number: 7 },
        }),
        planLane("lane-wait", {
          after: [
            { projectId: "project-1", planId: "plan-1", laneId: "lane-merged" },
          ],
        }),
        planLane("lane-deferred", { status: "deferred" }),
        planLane("lane-dropped", { status: "dropped" }),
      ]),
    ]);
    const findingsList = vi.fn(async () => ({
      outcome: "listed" as const,
      findings: [finding("finding-1")],
    }));

    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      runRepo: { list: vi.fn(async () => [run]) },
      forgeRead: { listOpenPullRequestsByBase: forgeList },
      lanePlans: { listLanePlans: planList },
      findingsLog: { listRecentFindings: findingsList },
      tickJournal: { list: vi.fn(async () => [tick([])]) },
    });

    const input = await adapter.read();

    expect(input).toEqual({
      takenAt: NOW,
      halt: "clear",
      runs: [
        {
          runId: RUN_ID,
          workOrderId: "work-1",
          state: "running",
          round: 1,
          parkReason: null,
          ownerHold: false,
          prNumber: 41,
        },
      ],
      crashedStarts: 0,
      openPrs: [
        {
          number: 41,
          labels: ["tier:2"],
          headSha: HEAD,
          tier: 2,
          receiptHead: null,
        },
        {
          number: 42,
          labels: ["tier:1", "tier:2"],
          headSha: "e".repeat(40),
          tier: null,
          receiptHead: null,
        },
        {
          number: 43,
          labels: ["tier:2"],
          headSha: "f".repeat(40),
          tier: null,
          receiptHead: null,
        },
        {
          number: 44,
          labels: ["tier:2"],
          headSha: "1".repeat(40),
          tier: null,
          receiptHead: null,
        },
      ],
      units: [
        {
          lane: "lane-ready",
          ready: true,
          hold: false,
          tier2: true,
          fableReviewedBrief: false,
        },
        {
          lane: "lane-blocked",
          ready: false,
          hold: false,
          tier2: false,
          fableReviewedBrief: false,
        },
        {
          lane: "lane-wait",
          ready: true,
          hold: false,
          tier2: false,
          fableReviewedBrief: false,
        },
        {
          lane: "lane-deferred",
          ready: false,
          hold: true,
          tier2: false,
          fableReviewedBrief: false,
        },
      ],
      findings: [{ id: "finding-1", acked: false }],
      sourcesUnavailable: [],
    });
    expect(JSON.stringify(input)).not.toContain(credentialLike);
  });

  it("reports an unreadable owner hold as null and never as false", async () => {
    const accessorRun = runRecord();
    Object.defineProperty(accessorRun, "ownerHold", {
      configurable: true,
      enumerable: true,
      get: () => {
        throw new Error("unreadable");
      },
    });
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      runRepo: {
        list: vi.fn(async () => [
          runRecord({ ownerHold: undefined }),
          accessorRun,
          runRecord({ ownerHold: true }),
        ]),
      },
    });

    const input = await adapter.read();

    expect(input.runs).toEqual([
      {
        runId: RUN_ID,
        workOrderId: "work-1",
        state: "running",
        round: 1,
        parkReason: null,
        ownerHold: null,
        prNumber: 41,
      },
      {
        runId: RUN_ID,
        workOrderId: "work-1",
        state: "running",
        round: 1,
        parkReason: null,
        ownerHold: null,
        prNumber: 41,
      },
      {
        runId: RUN_ID,
        workOrderId: "work-1",
        state: "running",
        round: 1,
        parkReason: null,
        ownerHold: true,
        prNumber: 41,
      },
    ]);
    expect(input.sourcesUnavailable).toEqual([]);
  });

  it("lists an unreadable source in sourcesUnavailable and keeps the others", async () => {
    const failingRunRepo = {
      list: vi.fn(async () => {
        throw new Error("unreadable");
      }),
    };
    const unavailableForge = {
      listOpenPullRequestsByBase: vi.fn(async () => ({
        outcome: "unavailable" as const,
        reason: "unreadable",
      })),
    };
    const oversizedReservations = {
      listActiveReservations: vi.fn(
        async () =>
          Array.from({ length: 5001 }, (_, index) => ({
            attemptId: `attempt-${index}`,
            reservedAtIso: NOW,
          })) as never,
      ),
    };
    const failingPlans = {
      listLanePlans: vi.fn(async () => {
        throw new Error("unreadable");
      }),
    };
    const unreadableFindings = {
      listRecentFindings: vi.fn(async () => ({
        outcome: "unreadable" as const,
        reasonCode: "store-unreadable",
      })),
    };
    const scenarios = [
      {
        source: "runs",
        options: { runRepo: failingRunRepo },
        empty: "runs",
        intact: "openPrs",
      },
      {
        source: "runs",
        options: { runJournal: undefined },
        empty: "runs",
        intact: "openPrs",
      },
      {
        source: "runs",
        options: { executionJournal: oversizedReservations },
        empty: "runs",
        intact: "openPrs",
      },
      {
        source: "prs",
        options: { forgeRead: unavailableForge },
        empty: "openPrs",
        intact: "runs",
      },
      {
        source: "units",
        options: { lanePlans: failingPlans },
        empty: "units",
        intact: "runs",
      },
      {
        source: "findings",
        options: { findingsLog: unreadableFindings },
        empty: "findings",
        intact: "runs",
      },
    ];

    for (const scenario of scenarios) {
      const adapter = new OrchestratorSnapshotSourceAdapter({
        ...harness().options,
        ...scenario.options,
      });
      const input = await adapter.read();

      expect(input.sourcesUnavailable).toEqual([scenario.source]);
      expect(
        input[scenario.empty as "runs" | "openPrs" | "units" | "findings"],
      ).toEqual([]);
      expect(
        input[scenario.intact as "runs" | "openPrs" | "units" | "findings"],
      ).not.toEqual([]);
      expect(input.sourcesUnavailable).not.toEqual([
        "runs",
        "prs",
        "units",
        "findings",
      ]);
    }
  });

  it("marks the run source unavailable when the run list exceeds its bound", async () => {
    const records = Array.from({ length: 4097 }, (_, index) =>
      runRecord({
        runId: `run-${index}`,
        attemptIds: [`attempt-${index}`],
      }),
    );
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      runRepo: { list: vi.fn(async () => records) },
      executionJournal: {
        listActiveReservations: vi.fn(async () => [
          {
            id: "reservation-4096",
            attemptId: "attempt-4096",
            hostId: "host-1",
            slotIndex: 0,
            held: true,
            seatTool: null,
            reservedAtIso: "2026-12-18T11:00:00.000Z",
            releasedAtIso: null,
          },
        ]),
      },
    });

    const input = await adapter.read();

    expect(input.sourcesUnavailable).toEqual(["runs"]);
    expect(input.runs).toEqual([]);
    expect(input.crashedStarts).toBe(0);
  });

  it("marks a finding acked when the tick journal holds an applied ack for it", async () => {
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      findingsLog: {
        listRecentFindings: vi.fn(async () => ({
          outcome: "listed" as const,
          findings: [finding("finding-1"), finding("finding-2")],
        })),
      },
      tickJournal: {
        list: vi.fn(async () => [
          tick([
            {
              index: 0,
              kind: "ackFinding",
              ref: "finding-1",
              result: "applied",
              entryId: "entry-1",
            },
            {
              index: 1,
              kind: "ackFinding",
              ref: "finding-2",
              result: "refused",
              entryId: null,
            },
          ]),
        ]),
      },
    });

    const input = await adapter.read();

    expect(input.findings).toEqual([
      { id: "finding-1", acked: true },
      { id: "finding-2", acked: false },
    ]);
    expect(input.sourcesUnavailable).toEqual([]);
  });

  it("reads halt and crashed starts from the conductor status stores", async () => {
    const attemptList = vi.fn(async () => []);
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      halt: {
        read: vi.fn(async () => ({ state: "halted", record: null }) as never),
      },
      executionJournal: {
        listActiveReservations: vi.fn(
          async () =>
            [
              {
                attemptId: "attempt-crashed",
                reservedAtIso: "2026-12-18T11:00:00.000Z",
              },
              {
                attemptId: "attempt-crashed-2",
                reservedAtIso: "2026-12-18T11:00:00.000Z",
              },
            ] as never,
        ),
      },
      attemptRepo: {
        listAllAttempts: attemptList,
      },
    });

    const input = await adapter.read();

    expect(input.halt).toBe("halted");
    expect(input.crashedStarts).toBe(2);
    expect(attemptList).toHaveBeenCalledTimes(1);
    expect(input.sourcesUnavailable).toEqual([]);
  });

  it("calls only read methods and reads each source once", async () => {
    const runWrite = vi.fn(() => {
      throw new Error("write called");
    });
    const planWrite = vi.fn(() => {
      throw new Error("write called");
    });
    const findingsWrite = vi.fn(() => {
      throw new Error("write called");
    });
    const tickWrite = vi.fn(() => {
      throw new Error("write called");
    });
    const runRepo = {
      list: vi.fn(async () => [runRecord()]),
      create: runWrite,
      save: runWrite,
      acquireLease: runWrite,
      renewLease: runWrite,
      releaseLease: runWrite,
    };
    const runJournal = {
      listForRuns: vi.fn(
        async (runIds: readonly string[]) =>
          new Map(runIds.map((runId) => [runId, [conductEntry(runId)]])),
      ),
      append: runWrite,
    };
    const halt = {
      read: vi.fn(async () => ({ state: "clear" as const, record: null })),
      set: runWrite,
    };
    const executionJournal = {
      listActiveReservations: vi.fn(async () => []),
      appendJournalEntry: runWrite,
    };
    const attemptRepo = {
      listAllAttempts: vi.fn(async () => []),
      saveAttempt: runWrite,
    };
    const forgeRead = {
      listOpenPullRequestsByBase: vi.fn(async () => ({
        outcome: "listed" as const,
        pullRequests: [
          { number: 41, headSha: HEAD, baseRef: "main", labels: ["tier:2"] },
        ],
      })),
    };
    const lanePlans = {
      listLanePlans: vi.fn(async () => [lanePlan([planLane("lane-ready")])]),
      saveLanePlan: planWrite,
      savePullRequestLink: planWrite,
    };
    const findingsLog = {
      listRecentFindings: vi.fn(async () => ({
        outcome: "listed" as const,
        findings: [finding("finding-1")],
      })),
      appendFinding: findingsWrite,
    };
    const tickJournal = {
      list: vi.fn(async () => [tick([])]),
      append: tickWrite,
      prune: tickWrite,
    };
    const adapter = new OrchestratorSnapshotSourceAdapter({
      runRepo,
      runJournal,
      halt,
      executionJournal,
      attemptRepo,
      forgeRead,
      lanePlans,
      findingsLog,
      tickJournal,
      nowIso: () => NOW,
    });

    await adapter.read();

    expect(runRepo.list).toHaveBeenCalledTimes(1);
    expect(runJournal.listForRuns).toHaveBeenCalledTimes(1);
    expect(halt.read).toHaveBeenCalledTimes(1);
    expect(executionJournal.listActiveReservations).toHaveBeenCalledTimes(1);
    expect(attemptRepo.listAllAttempts).toHaveBeenCalledTimes(1);
    expect(forgeRead.listOpenPullRequestsByBase).toHaveBeenCalledTimes(1);
    expect(lanePlans.listLanePlans).toHaveBeenCalledTimes(1);
    expect(findingsLog.listRecentFindings).toHaveBeenCalledTimes(1);
    expect(tickJournal.list).toHaveBeenCalledTimes(1);
    expect(runWrite).not.toHaveBeenCalled();
    expect(planWrite).not.toHaveBeenCalled();
    expect(findingsWrite).not.toHaveBeenCalled();
    expect(tickWrite).not.toHaveBeenCalled();
  });

  it("lists every source when every source is absent", async () => {
    const adapter = new OrchestratorSnapshotSourceAdapter({});

    const input = await adapter.read();

    expect(input.sourcesUnavailable).toEqual([
      "runs",
      "prs",
      "units",
      "findings",
    ]);
    expect(input.runs).toEqual([]);
    expect(input.openPrs).toEqual([]);
    expect(input.units).toEqual([]);
    expect(input.findings).toEqual([]);
  });
});

import { describe, expect, it, vi, type Mock } from "vitest";

import type { DoctorFindingRecord } from "../../application/ports/out/FindingsLogPort.out-port.js";
import type { LaneRunJournalEntryRecord } from "../../domain/lane-run-journal.js";
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from "../../domain/lane-plan-records.js";
import type { LaneRunRecord } from "../../domain/lane-run-records.js";
import type { OrchestratorTickRecord } from "../../application/ports/out/OrchestratorTickJournalPort.out-port.js";
import {
  buildOrchestratorSnapshot,
  type OrchestratorSnapshotPr,
  type OrchestratorSnapshotRun,
} from "../../domain/orchestrator-snapshot.js";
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

function runIdOf(index: number): string {
  return `run-${index.toString(36).toUpperCase().padStart(26, "0")}`;
}

function isoMinutesBefore(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
}

function mergedRunEntries(
  runId: string,
  durationMinutes: number,
): readonly LaneRunJournalEntryRecord[] {
  const mergedAt = isoMinutesBefore(60);
  const startedAt = isoMinutesBefore(60 + durationMinutes);
  return [
    {
      ...conductEntry(runId),
      entryId: `started-${runId}`,
      recordedAtIso: startedAt,
      state: "running",
    },
    {
      ...conductEntry(runId),
      entryId: `merged-${runId}`,
      recordedAtIso: mergedAt,
      state: "merged",
    },
  ];
}

type MergedReadMode = "full" | "empty" | "over-bound" | "throw";

type JournalList = (
  runIds: readonly string[],
) => Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>>;

interface StageFixture {
  readonly records: readonly LaneRunRecord[];
  readonly mergedRunIds: readonly string[];
  readonly journalList: Mock<JournalList>;
}

function stageFixture(
  durations: readonly number[],
  mode: MergedReadMode = "full",
): StageFixture {
  const mergedRunIds = durations.map((_, index) => runIdOf(index + 1));
  const records = [
    runRecord(),
    ...mergedRunIds.map((runId) =>
      runRecord({ runId, attemptIds: [`attempt-${runId}`] }),
    ),
  ];
  let call = 0;
  const journalList = vi.fn<JournalList>(async (runIds: readonly string[]) => {
    call += 1;
    const grouped = new Map<string, readonly LaneRunJournalEntryRecord[]>();
    for (const runId of runIds) {
      if (runId === RUN_ID) {
        grouped.set(runId, [conductEntry(runId)]);
        continue;
      }
      const index = mergedRunIds.indexOf(runId);
      if (index < 0) {
        grouped.set(runId, []);
        continue;
      }
      if (call === 2 && mode === "throw") {
        throw new Error("unreadable merged journal");
      }
      if (call === 2 && mode === "empty") {
        grouped.set(runId, []);
        continue;
      }
      const entries = mergedRunEntries(runId, durations[index]!);
      if (call === 2 && mode === "over-bound") {
        grouped.set(
          runId,
          Array.from({ length: 2001 }, (_, entryIndex) => ({
            ...entries[0]!,
            entryId: `over-bound-${entryIndex}`,
          })),
        );
        continue;
      }
      grouped.set(runId, call === 1 ? [entries[1]!] : entries);
    }
    return grouped;
  });
  return { records, mergedRunIds, journalList };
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

function snapshotRuns(input: {
  readonly runs: readonly unknown[];
}): readonly OrchestratorSnapshotRun[] {
  return input.runs as readonly OrchestratorSnapshotRun[];
}

function snapshotPullRequests(input: {
  readonly openPrs: readonly unknown[];
}): readonly OrchestratorSnapshotPr[] {
  return input.openPrs as readonly OrchestratorSnapshotPr[];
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

class SnapshotAdapterFactory {
  build(
    overrides: Partial<OrchestratorSnapshotSourceAdapterOptions>,
  ): OrchestratorSnapshotSourceAdapter {
    return new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      ...overrides,
    });
  }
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
    baseBranch: "main",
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
  it("reads minutes in state, minutes since activity, pending intent and stop mode from the run journal including its tail", async () => {
    const entries: readonly LaneRunJournalEntryRecord[] = [
      {
        ...conductEntry(RUN_ID),
        entryId: "base-running",
        recordedAtIso: isoMinutesBefore(30),
        state: "running",
      },
      {
        ...conductEntry(RUN_ID),
        entryId: "tail-gating",
        recordedAtIso: isoMinutesBefore(10),
        state: "gating",
      },
      {
        ...conductEntry(RUN_ID),
        entryId: "repeated-gating",
        recordedAtIso: isoMinutesBefore(5),
        state: "gating",
      },
      {
        ...conductEntry(RUN_ID),
        entryId: "gate-intent",
        kind: "intent",
        key: `${RUN_ID}/r0/gate/0@${"a".repeat(12)}`,
        recordedAtIso: isoMinutesBefore(5),
        state: null,
      },
      {
        ...conductEntry(RUN_ID),
        entryId: "stop-intent",
        kind: "intent",
        key: `${RUN_ID}/stop@web`,
        recordedAtIso: isoMinutesBefore(5),
        mode: "graceful",
        state: null,
      },
    ];
    const adapter = new SnapshotAdapterFactory().build({
      runRepo: { list: vi.fn(async () => [runRecord()]) },
      runJournal: {
        listForRuns: vi.fn(
          async (runIds: readonly string[]) =>
            new Map<string, readonly LaneRunJournalEntryRecord[]>(
              runIds.map((runId) => [runId, runId === RUN_ID ? entries : []]),
            ),
        ),
      },
    });

    const input = await adapter.read();

    expect(snapshotRuns(input)[0]).toMatchObject({
      runId: RUN_ID,
      state: "gating",
      tier: 2,
      attemptCount: 1,
      minutesInState: 10,
      minutesSinceActivity: 5,
      stageLimitMinutes: null,
      pendingIntent: { step: "gate", reconciliation: "unread" },
      stopMode: "graceful",
    });
  });

  it("leaves a stage limit unknown below five merged samples and floors it at thirty minutes", async () => {
    const below = stageFixture([10, 20, 30, 40]);
    const belowInput = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => below.records) },
        runJournal: { listForRuns: below.journalList },
      })
      .read();
    expect(snapshotRuns(belowInput)[0]!.stageLimitMinutes).toBeNull();

    const five = stageFixture([10, 20, 30, 40, 50]);
    const fiveInput = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => five.records) },
        runJournal: { listForRuns: five.journalList },
      })
      .read();
    expect(snapshotRuns(fiveInput)[0]!.stageLimitMinutes).toBe(100);
    expect(snapshotRuns(fiveInput)[1]!.stageLimitMinutes).toBeNull();

    const fast = stageFixture([1, 1, 1, 1, 2]);
    const fastInput = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fast.records) },
        runJournal: { listForRuns: fast.journalList },
      })
      .read();
    expect(snapshotRuns(fastInput)[0]!.stageLimitMinutes).toBe(30);
  });

  it("leaves the stage limit unknown for a parked run", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50]);
    const records = [
      runRecord({
        parked: {
          reason: "halted",
          qualifier: null,
          parkedFrom: "running",
          questionId: null,
        },
      }),
      ...fixture.records.slice(1),
    ];
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => records) },
        runJournal: { listForRuns: fixture.journalList },
      })
      .read();

    expect(snapshotRuns(input)[0]).toMatchObject({
      parkReason: "halted",
      stageLimitMinutes: null,
    });
  });

  it("reads the journals of the merged runs to compute the limits", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50]);
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fixture.records) },
        runJournal: { listForRuns: fixture.journalList },
      })
      .read();

    expect(fixture.journalList).toHaveBeenCalledTimes(2);
    expect(fixture.journalList.mock.calls[0]?.[0]).toEqual([
      RUN_ID,
      ...fixture.mergedRunIds,
    ]);
    expect(fixture.journalList.mock.calls[1]?.[0]).toEqual(
      fixture.mergedRunIds,
    );
    expect(snapshotRuns(input)[0]!.stageLimitMinutes).toBe(100);
  });

  it("leaves every limit unknown when the merged run journals cannot be read", async () => {
    const unreadable = stageFixture([10, 20, 30, 40, 50], "throw");
    const unreadableInput = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => unreadable.records) },
        runJournal: { listForRuns: unreadable.journalList },
      })
      .read();
    expect(
      snapshotRuns(unreadableInput).every(
        (run) => run.stageLimitMinutes === null,
      ),
    ).toBe(true);

    const absent = stageFixture([10, 20, 30, 40, 50], "empty");
    const absentInput = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => absent.records) },
        runJournal: { listForRuns: absent.journalList },
      })
      .read();
    expect(
      snapshotRuns(absentInput).every((run) => run.stageLimitMinutes === null),
    ).toBe(true);
  });

  it("leaves every limit unknown when the first journal batch is incomplete", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50, 60]);
    const journalList = vi.fn<JournalList>(
      async (runIds: readonly string[]) => {
        const grouped = await fixture.journalList(runIds);
        const missingRunId = fixture.mergedRunIds[0]!;
        return new Map(
          [...grouped].filter(([runId]) => runId !== missingRunId),
        );
      },
    );
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fixture.records) },
        runJournal: { listForRuns: journalList },
      })
      .read();

    expect(journalList).toHaveBeenCalledTimes(1);
    expect(
      snapshotRuns(input).every((run) => run.stageLimitMinutes === null),
    ).toBe(true);
  });

  it("leaves every limit unknown when a merged journal read is over bound", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50], "over-bound");
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fixture.records) },
        runJournal: { listForRuns: fixture.journalList },
      })
      .read();

    expect(
      snapshotRuns(input).every((run) => run.stageLimitMinutes === null),
    ).toBe(true);
  });

  it("does not read more than three hundred merged run journals", async () => {
    const fixture = stageFixture(
      Array.from({ length: 301 }, (_, index) => index + 1),
    );
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fixture.records) },
        runJournal: { listForRuns: fixture.journalList },
      })
      .read();

    expect(fixture.journalList).toHaveBeenCalledTimes(1);
    expect(
      snapshotRuns(input).every((run) => run.stageLimitMinutes === null),
    ).toBe(true);
  });

  it("leaves every journal fact unknown when the journal port has no batch read", async () => {
    const adapter = new SnapshotAdapterFactory().build({
      runJournal: {},
    });

    const input = await adapter.read();

    expect(input.sourcesUnavailable).toEqual([]);
    expect(snapshotRuns(input)[0]).toMatchObject({
      state: "unknown",
      tier: 2,
      attemptCount: 1,
      minutesInState: null,
      minutesSinceActivity: null,
      stageLimitMinutes: null,
      pendingIntent: null,
      stopMode: null,
    });
  });

  it("emits null, never undefined, and only full heads", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({ runJournal: {} })
      .read();
    const run = snapshotRuns(input)[0]!;

    expect(run.tier).toBe(2);
    expect(run.attemptCount).toBe(1);
    for (const field of [
      "minutesInState",
      "minutesSinceActivity",
      "stageLimitMinutes",
      "pendingIntent",
      "stopMode",
    ] as const) {
      expect(run[field]).not.toBeUndefined();
      expect(run[field]).toBeNull();
    }
    const pullRequest = snapshotPullRequests(input)[0]!;
    expect(pullRequest.headSha).toBe(HEAD);
    expect(pullRequest.headSha).toHaveLength(40);
    expect(pullRequest.receiptHead).toBeNull();
  });

  it("distinguishes a known journal absence from an unreadable journal", async () => {
    const known = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(
            async (runIds: readonly string[]) =>
              new Map<string, readonly LaneRunJournalEntryRecord[]>(
                runIds.map((runId) => [runId, []]),
              ),
          ),
        },
      })
      .read();
    expect(snapshotRuns(known)[0]).toMatchObject({
      pendingIntent: "none",
      stopMode: "none",
    });

    const pendingOnly = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(
            async (runIds: readonly string[]) =>
              new Map<string, readonly LaneRunJournalEntryRecord[]>(
                runIds.map((runId) => [
                  runId,
                  [
                    {
                      ...conductEntry(runId),
                      entryId: "pending-only",
                      kind: "intent",
                      key: `${runId}/r0/gate/0@${"a".repeat(12)}`,
                      state: null,
                    },
                  ],
                ]),
              ),
          ),
        },
      })
      .read();
    expect(snapshotRuns(pendingOnly)[0]).toMatchObject({
      pendingIntent: { step: "gate", reconciliation: "unread" },
      stopMode: "none",
    });

    const missingRun = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(async () => new Map()),
        },
      })
      .read();
    expect(snapshotRuns(missingRun)[0]).toMatchObject({
      pendingIntent: null,
      stopMode: null,
    });

    const unreadable = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(async () => {
            throw new Error("unreadable");
          }),
        },
      })
      .read();
    expect(snapshotRuns(unreadable)[0]).toMatchObject({
      pendingIntent: null,
      stopMode: null,
    });
  });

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
          tier: 2,
          attemptCount: 1,
          minutesInState: 0,
          minutesSinceActivity: 0,
          stageLimitMinutes: null,
          pendingIntent: "none",
          stopMode: "none",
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
          lane: "lane-wait",
          ready: true,
          hold: false,
          tier2: false,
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
        tier: 2,
        attemptCount: 1,
        minutesInState: 0,
        minutesSinceActivity: 0,
        stageLimitMinutes: null,
        pendingIntent: "none",
        stopMode: "none",
      },
      {
        runId: RUN_ID,
        workOrderId: "work-1",
        state: "running",
        round: 1,
        parkReason: null,
        ownerHold: null,
        prNumber: 41,
        tier: 2,
        attemptCount: 1,
        minutesInState: 0,
        minutesSinceActivity: 0,
        stageLimitMinutes: null,
        pendingIntent: "none",
        stopMode: "none",
      },
      {
        runId: RUN_ID,
        workOrderId: "work-1",
        state: "running",
        round: 1,
        parkReason: null,
        ownerHold: true,
        prNumber: 41,
        tier: 2,
        attemptCount: 1,
        minutesInState: 0,
        minutesSinceActivity: 0,
        stageLimitMinutes: null,
        pendingIntent: "none",
        stopMode: "none",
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

  it("marks the run source unavailable when live runs alone exceed the bound", async () => {
    const records = Array.from({ length: 4097 }, (_, index) =>
      runRecord({
        runId: `run-${index}`,
        attemptIds: [`attempt-${index}`],
      }),
    );
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      runRepo: { list: vi.fn(async () => records) },
    });

    const input = await adapter.read();

    expect(input.sourcesUnavailable).toEqual(["runs"]);
    expect(input.runs).toEqual([]);
    expect(input.crashedStarts).toBe(0);
  });

  it("keeps every live run ahead of a long finished history", async () => {
    const ulid = (n: number): string =>
      `run-${"0".repeat(26 - String(n).length)}${n}`;
    const old = Array.from({ length: 700 }, (_, i) =>
      runRecord({ runId: ulid(i + 1000), attemptIds: [`old-${i}`] }),
    );
    const live = [ulid(5), ulid(6000)].map((runId, i) =>
      runRecord({ runId, attemptIds: [`live-${i}`] }),
    );
    const states = new Map<string, string>(
      old.map((record) => [record.runId, "merged"]),
    );
    const adapter = new OrchestratorSnapshotSourceAdapter({
      ...harness().options,
      runRepo: { list: vi.fn(async () => [...old, ...live]) },
      runJournal: {
        listForRuns: vi.fn(
          async (runIds: readonly string[]) =>
            new Map(
              runIds.map((runId) => [
                runId,
                [
                  {
                    ...conductEntry(runId),
                    state: states.get(runId) ?? "running",
                  },
                ],
              ]),
            ) as never,
        ),
      },
    });

    const input = await adapter.read();
    const runs = input.runs as readonly { runId: string; state: string }[];

    expect(input.sourcesUnavailable).toEqual([]);
    expect(runs).toHaveLength(702);
    expect(runs.slice(0, 2).map((run) => run.state)).toEqual([
      "running",
      "running",
    ]);
    expect(runs[2]!.runId).toBe(ulid(1699));
    expect(runs[701]!.runId).toBe(ulid(1000));

    const built = buildOrchestratorSnapshot(input, () => false);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.snapshot.truncated).toBe(true);
      expect(built.snapshot.runs).toHaveLength(200);
      expect(built.snapshot.runs.slice(0, 2).map((run) => run.state)).toEqual([
        "running",
        "running",
      ]);
    }
  });

  it("reads a run without journal entries as unknown and marks an unreadable round unavailable", async () => {
    const noEntries = new SnapshotAdapterFactory().build({
      runJournal: { listForRuns: vi.fn(async () => new Map() as never) },
    });
    const input = await noEntries.read();
    expect((input.runs as readonly { state: string }[])[0]!.state).toBe(
      "unknown",
    );

    const badRound = new SnapshotAdapterFactory().build({
      runRepo: {
        list: vi.fn(async () => [runRecord({ round: undefined as never })]),
      },
    });
    const failed = await badRound.read();
    expect(failed.sourcesUnavailable).toEqual(["runs"]);
    expect(failed.runs).toEqual([]);
  });

  it("marks prs unavailable when a pull request number or head is unreadable", async () => {
    const adapter = new SnapshotAdapterFactory().build({
      forgeRead: {
        listOpenPullRequestsByBase: vi.fn(async () => ({
          outcome: "listed" as const,
          pullRequests: [
            { number: 41, headSha: HEAD, baseRef: "main" },
            { number: "x", headSha: "", baseRef: "main" },
          ] as never,
        })),
      },
    });
    const input = await adapter.read();
    expect(input.sourcesUnavailable).toEqual(["prs"]);
    expect(input.openPrs).toEqual([]);
  });

  it("passes the required base branch and never reads the real clock", async () => {
    const forgeList = vi.fn(async () => ({
      outcome: "listed" as const,
      pullRequests: [],
    }));
    const adapter = new SnapshotAdapterFactory().build({
      baseBranch: "release",
      forgeRead: { listOpenPullRequestsByBase: forgeList },
      nowIso: () => {
        throw new Error("no clock");
      },
    });
    const input = await adapter.read();
    expect(forgeList).toHaveBeenCalledWith({ base: "release" });
    expect(input.takenAt).toBe("");
  });

  it("reads an unknown unit tier as Tier 2", async () => {
    const adapter = new SnapshotAdapterFactory().build({
      lanePlans: {
        listLanePlans: vi.fn(async () => [
          lanePlan([planLane("lane-odd", { tier: 7 as never })]),
        ]),
      },
    });
    const input = await adapter.read();
    expect((input.units as readonly { tier2: boolean }[])[0]!.tier2).toBe(true);
  });

  it("keeps the newest acks regardless of journal order and fails closed on a full page", async () => {
    const ack = (ref: string): OrchestratorTickRecord["actions"] => [
      {
        index: 0,
        kind: "ackFinding",
        ref,
        result: "applied",
        entryId: null,
      },
    ];
    const older = {
      ...tick(ack("finding-1")),
      startedAt: "2026-12-01T00:00:00.000Z",
    };
    const newer = { ...tick(ack("finding-2")), startedAt: NOW };
    const adapter = new SnapshotAdapterFactory().build({
      findingsLog: {
        listRecentFindings: vi.fn(async () => ({
          outcome: "listed" as const,
          findings: [finding("finding-1"), finding("finding-2")],
        })),
      },
      tickJournal: { list: vi.fn(async () => [newer, older]) },
    });
    const input = await adapter.read();
    expect(input.findings).toEqual([
      { id: "finding-1", acked: true },
      { id: "finding-2", acked: true },
    ]);

    const full = Array.from({ length: 4096 }, () => tick([]));
    const failed = await new SnapshotAdapterFactory()
      .build({
        tickJournal: { list: vi.fn(async () => full) },
      })
      .read();
    expect(failed.sourcesUnavailable).toEqual(["findings"]);
  });

  it("lets only closed park reasons into the snapshot", async () => {
    const parked = (reason: unknown, qualifier: unknown = null) =>
      ({
        reason,
        qualifier,
        parkedFrom: "running",
        questionId: null,
      }) as never;
    const reasonsOf = async (value: unknown): Promise<unknown> => {
      const adapter = new SnapshotAdapterFactory().build({
        runRepo: {
          list: vi.fn(async () => [runRecord({ parked: value as never })]),
        },
      });
      const input = await adapter.read();
      return (input.runs as readonly { parkReason: unknown }[])[0]!.parkReason;
    };
    expect(await reasonsOf(parked("halted"))).toBe("halted");
    expect(await reasonsOf(parked("step-refused", "push"))).toBe(
      "step-refused.push",
    );
    expect(await reasonsOf(parked("step-refused", "/etc/some/path"))).toBe(
      "step-refused",
    );
    expect(await reasonsOf(parked("free text /home/x"))).toBe("unknown");
    expect(await reasonsOf(null)).toBeNull();
  });

  it("keeps a ready unit that sits late in a large plan list", async () => {
    const lanes = Array.from({ length: 300 }, (_, i) =>
      planLane(`lane-${i}`, { status: "deferred" }),
    );
    const adapter = new SnapshotAdapterFactory().build({
      lanePlans: {
        listLanePlans: vi.fn(async () => [
          lanePlan(lanes),
          { ...lanePlan([planLane("lane-ready-late")]), planId: "plan-2" },
        ]),
      },
    });
    const input = await adapter.read();
    expect((input.units as readonly { lane: string }[])[0]!.lane).toBe(
      "lane-ready-late",
    );

    const tooMany = new SnapshotAdapterFactory().build({
      lanePlans: {
        listLanePlans: vi.fn(async () =>
          Array.from({ length: 1001 }, () => lanePlan([])),
        ),
      },
    });
    expect((await tooMany.read()).sourcesUnavailable).toEqual(["units"]);
  });

  it("states a truncation through the domain builder for 201 live runs", async () => {
    const ulid = (n: number): string =>
      `run-${"0".repeat(26 - String(n).length)}${n}`;
    const records = Array.from({ length: 201 }, (_, i) =>
      runRecord({ runId: ulid(i + 1), attemptIds: [`a-${i}`] }),
    );
    const adapter = new SnapshotAdapterFactory().build({
      runRepo: { list: vi.fn(async () => records) },
    });
    const built = buildOrchestratorSnapshot(await adapter.read(), () => false);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.snapshot.runs).toHaveLength(200);
      expect(built.snapshot.truncated).toBe(true);
      expect(built.snapshot.dropped).toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps live runs and the newest finished ones beyond 100,000 records", async () => {
    const ulid = (n: number): string =>
      `run-${"0".repeat(26 - String(n).length)}${n}`;
    const records = Array.from({ length: 100_001 }, (_, i) =>
      runRecord({ runId: ulid(i + 1), attemptIds: [] }),
    );
    const adapter = new SnapshotAdapterFactory().build({
      runRepo: { list: vi.fn(async () => records) },
      runJournal: {
        listForRuns: vi.fn(async (ids: readonly string[]) => {
          return new Map(
            ids.map((id) => [
              id,
              [
                {
                  ...conductEntry(id),
                  state: id === ulid(3) ? "running" : "merged",
                },
              ],
            ]),
          ) as never;
        }),
      },
    });
    const input = await adapter.read();
    const runs = input.runs as readonly { runId: string; state: string }[];
    expect(input.sourcesUnavailable).toEqual([]);
    expect(runs).toHaveLength(4096);
    expect(runs[0]!.runId).toBe(ulid(3));
    expect(runs[1]!.runId).toBe(ulid(100_001));
  });

  describe("every cut has a sign", () => {
    const ulid = (n: number): string =>
      `run-${"0".repeat(26 - String(n).length)}${n}`;

    it("marks units unavailable above the unit bound (14 plans of 300 ready lanes)", async () => {
      const plans = Array.from({ length: 14 }, (_, p) => ({
        ...lanePlan(
          Array.from({ length: 300 }, (_, i) => planLane(`lane-${p}-${i}`)),
        ),
        planId: `plan-${p}`,
      }));
      const input = await new SnapshotAdapterFactory()
        .build({ lanePlans: { listLanePlans: vi.fn(async () => plans) } })
        .read();
      expect(input.sourcesUnavailable).toEqual(["units"]);
      expect(input.units).toEqual([]);
    });

    it("marks units unavailable for a plan with more than 300 lanes", async () => {
      const lanes = Array.from({ length: 301 }, (_, i) => planLane(`l-${i}`));
      const input = await new SnapshotAdapterFactory()
        .build({
          lanePlans: { listLanePlans: vi.fn(async () => [lanePlan(lanes)]) },
        })
        .read();
      expect(input.sourcesUnavailable).toEqual(["units"]);
    });

    it("reads a lane with more than 32 after refs as not ready", async () => {
      const after = Array.from({ length: 33 }, (_, i) => ({
        projectId: "project-1",
        planId: "plan-1",
        laneId: `dep-${i}`,
      }));
      const lanes = [
        ...after.map((ref) =>
          planLane(ref.laneId, {
            mergedPr: { repository: "owner/repo", number: 1 },
          }),
        ),
        planLane("lane-many", { after }),
      ];
      const input = await new SnapshotAdapterFactory()
        .build({
          lanePlans: { listLanePlans: vi.fn(async () => [lanePlan(lanes)]) },
        })
        .read();
      const unit = (
        input.units as readonly { lane: string; ready: boolean }[]
      ).find((u) => u.lane === "lane-many");
      expect(unit?.ready).toBe(false);
    });

    it("states a cut of finished history through the domain builder", async () => {
      const records = Array.from({ length: 5000 }, (_, i) =>
        runRecord({ runId: ulid(i + 1), attemptIds: [] }),
      );
      const adapter = new SnapshotAdapterFactory().build({
        runRepo: { list: vi.fn(async () => records) },
        runJournal: {
          listForRuns: vi.fn(
            async (ids: readonly string[]) =>
              new Map(
                ids.map((id) => [
                  id,
                  [{ ...conductEntry(id), state: "merged" }],
                ]),
              ) as never,
          ),
        },
      });
      const input = await adapter.read();
      expect(input.runs).toHaveLength(4096);
      const built = buildOrchestratorSnapshot(input, () => false);
      expect(built.ok && built.snapshot.truncated).toBe(true);
    });

    it("reads the last conduct state of a run behind 5,000 later entries", async () => {
      const filler = Array.from({ length: 5000 }, (_, i) => ({
        ...conductEntry(RUN_ID),
        entryId: `f-${i}`,
        kind: "intent" as const,
        state: null,
      }));
      const adapter = new SnapshotAdapterFactory().build({
        runJournal: {
          listForRuns: vi.fn(
            async () =>
              new Map([[RUN_ID, [conductEntry(RUN_ID), ...filler]]]) as never,
          ),
        },
      });
      const input = await adapter.read();
      expect((input.runs as readonly { state: string }[])[0]!.state).toBe(
        "running",
      );
    });

    it("marks prs unavailable above 1,000 open pull requests", async () => {
      const pullRequests = Array.from({ length: 1001 }, (_, i) => ({
        number: i + 1,
        headSha: HEAD,
        baseRef: "main",
      }));
      const input = await new SnapshotAdapterFactory()
        .build({
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests,
            })),
          },
        })
        .read();
      expect(input.sourcesUnavailable).toEqual(["prs"]);
    });

    it("marks findings unavailable above 4,096 findings", async () => {
      const findings = Array.from({ length: 4097 }, (_, i) =>
        finding(`f-${i}`),
      );
      const input = await new SnapshotAdapterFactory()
        .build({
          findingsLog: {
            listRecentFindings: vi.fn(async () => ({
              outcome: "listed" as const,
              findings,
            })),
          },
        })
        .read();
      expect(input.sourcesUnavailable).toEqual(["findings"]);
    });

    it("marks findings unavailable when one tick holds more than 1,000 actions", async () => {
      const actions = Array.from({ length: 1001 }, (_, index) => ({
        index,
        kind: "ackFinding",
        ref: `f-${index}`,
        result: "applied" as const,
        entryId: null,
      }));
      const input = await new SnapshotAdapterFactory()
        .build({ tickJournal: { list: vi.fn(async () => [tick(actions)]) } })
        .read();
      expect(input.sourcesUnavailable).toEqual(["findings"]);
    });

    it("marks runs unavailable above 5,000 reservations or 50,000 attempts", async () => {
      const reservations = Array.from({ length: 5001 }, (_, i) => ({
        attemptId: `r-${i}`,
        reservedAtIso: "2026-12-18T11:00:00.000Z",
      }));
      const tooManyReservations = await new SnapshotAdapterFactory()
        .build({
          executionJournal: {
            listActiveReservations: vi.fn(async () => reservations as never),
          },
        })
        .read();
      expect(tooManyReservations.sourcesUnavailable).toEqual(["runs"]);

      const attempts = Array.from({ length: 50_001 }, (_, i) => ({
        id: `a-${i}`,
      }));
      const tooManyAttempts = await new SnapshotAdapterFactory()
        .build({
          attemptRepo: {
            listAllAttempts: vi.fn(async () => attempts as never),
          },
        })
        .read();
      expect(tooManyAttempts.sourcesUnavailable).toEqual(["runs"]);
    });

    it("reads more than 64 labels as an unknown tier", async () => {
      const labels = ["tier:2", ...Array.from({ length: 70 }, () => "x")];
      const input = await new SnapshotAdapterFactory()
        .build({
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests: [
                { number: 1, headSha: HEAD, baseRef: "main", labels },
              ] as never,
            })),
          },
        })
        .read();
      expect(
        (input.openPrs as readonly { tier: unknown }[])[0]!.tier,
      ).toBeNull();
    });
  });

  it("builds a valid snapshot from its own output through the domain builder", async () => {
    const adapter = new SnapshotAdapterFactory().build({});
    const input = await adapter.read();
    const built = buildOrchestratorSnapshot(input, () => false);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.snapshot.runs).toHaveLength(1);
      expect(built.snapshot.openPrs).toHaveLength(1);
      expect(built.snapshot.sourcesUnavailable).toEqual([]);
    }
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
      { id: "finding-2", acked: false },
      { id: "finding-1", acked: true },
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

  it("calls only read methods and reads the active and the merged run journals once each", async () => {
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
    const mergedRunId = runIdOf(1);
    const runRepo = {
      list: vi.fn(async () => [
        runRecord(),
        runRecord({ runId: mergedRunId, attemptIds: ["merged-attempt"] }),
      ]),
      create: runWrite,
      save: runWrite,
      acquireLease: runWrite,
      renewLease: runWrite,
      releaseLease: runWrite,
    };
    let journalCall = 0;
    const runJournal = {
      listForRuns: vi.fn(async (runIds: readonly string[]) => {
        journalCall += 1;
        return new Map(
          runIds.map((runId) => {
            if (runId !== mergedRunId) {
              return [runId, [conductEntry(runId)]];
            }
            const entries = mergedRunEntries(runId, 50);
            return [runId, journalCall === 1 ? [entries[1]!] : entries];
          }),
        );
      }),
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
      baseBranch: "main",
      nowIso: () => NOW,
      runRepo,
      runJournal,
      halt,
      executionJournal,
      attemptRepo,
      forgeRead,
      lanePlans,
      findingsLog,
      tickJournal,
    });

    await adapter.read();

    expect(runRepo.list).toHaveBeenCalledTimes(1);
    expect(runJournal.listForRuns).toHaveBeenCalledTimes(2);
    expect(runJournal.listForRuns.mock.calls[0]?.[0]).toEqual([
      RUN_ID,
      mergedRunId,
    ]);
    expect(runJournal.listForRuns.mock.calls[1]?.[0]).toEqual([mergedRunId]);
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
    const adapter = new OrchestratorSnapshotSourceAdapter({
      baseBranch: "main",
      nowIso: () => NOW,
    });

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

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { types } from "node:util";

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import type { DoctorFindingRecord } from "../../application/ports/out/FindingsLogPort.out-port.js";
import type {
  ReleaseOpenOperationPeek,
  ReleaseOperationAction,
  ReleaseStorePort,
} from "../../application/ports/out/ReleaseStorePort.out-port.js";
import {
  DEFAULT_ORCHESTRATOR_TICK_CAPS,
  evaluateProposals,
} from "../../domain/orchestrator-policy.js";
import type { ConductorPassTraceRecord } from "../../domain/conductor-pass-trace.js";
import type {
  CapacityReservationRecord,
  WorkOrderRecord,
} from "../../domain/execution-records.js";
import type { LaneRunJournalEntryRecord } from "../../domain/lane-run-journal.js";
import type {
  LanePlanRecord,
  PlannedLaneRecord,
} from "../../domain/lane-plan-records.js";
import type { LaneRunRecord } from "../../domain/lane-run-records.js";
import { WORK_ORDER_STATES } from "../../domain/value-objects/WorkOrderState.vo.js";
import type { OrchestratorTickRecord } from "../../application/ports/out/OrchestratorTickJournalPort.out-port.js";
import {
  buildOrchestratorSnapshot,
  type OrchestratorSnapshotFinding,
  type OrchestratorSnapshotOperations,
  type OrchestratorSnapshotPr,
  type OrchestratorSnapshotRun,
  type OrchestratorSnapshotUnit,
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
  const journalList = vi.fn<JournalList>(async (runIds: readonly string[]) => {
    if (mode === "throw") {
      throw new Error("unreadable merged journal");
    }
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
      if (mode === "empty") {
        grouped.set(runId, []);
        continue;
      }
      const entries = mergedRunEntries(runId, durations[index]!);
      if (mode === "over-bound") {
        grouped.set(
          runId,
          Array.from({ length: 2001 }, (_, entryIndex) => ({
            ...entries[0]!,
            entryId: `over-bound-${entryIndex}`,
          })),
        );
        continue;
      }
      grouped.set(runId, entries);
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

const DISPATCH_TEXT = "# One unit\n\nBody text.\n";

/** One lane of an operator tick directory. */
interface OperatorLane {
  readonly lane: string;
  /** The notes file; absent leaves the lane without brief files. */
  readonly notes?: string | null;
  /** The dispatch file; absent leaves the lane without brief files. */
  readonly dispatch?: string | null;
  /** The notes file is a folder, so it cannot be read. */
  readonly unreadable?: boolean;
  /** A review receipt that matches the lane's brief and notes. */
  readonly receipt?: boolean;
  /** A hold marker beside the lane's brief. */
  readonly held?: boolean;
}

const operatorDirectories: string[] = [];

afterEach(async () => {
  for (const dir of operatorDirectories.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The notes of one lane, in the form the unit facts read them. */
function unitNotes(options: {
  readonly title?: string;
  readonly tier?: string;
  readonly depends?: string;
  readonly owned?: string;
}): string {
  return [
    options.title === undefined ? null : `PR_TITLE: ${options.title}`,
    options.tier === undefined ? null : `TIER: ${options.tier}`,
    options.depends === undefined ? null : `DEPENDS: ${options.depends}`,
    options.owned === undefined ? null : `OWNED: ${options.owned}`,
    "",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/** A review receipt whose digests match the lane's brief and notes. */
async function writeReviewReceipt(dir: string, lane: string): Promise<void> {
  const brief = await fs.readFile(
    path.join(dir, "briefs", `${lane}.dispatch.md`),
  );
  const notes = await fs.readFile(path.join(dir, "briefs", `${lane}.notes.md`));
  await fs.mkdir(path.join(dir, "fable-receipts"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "fable-receipts", `${lane}.receipt`),
    [
      `Lane: ${lane}`,
      "Verdict: PASS",
      `Brief-SHA256: ${sha256Of(brief)}`,
      `Notes-SHA256: ${sha256Of(notes)}`,
      "",
    ].join("\n"),
  );
}

/** An operator tick directory with the briefs, receipts and holds of its lanes. */
async function operatorDirectory(
  lanes: readonly OperatorLane[],
  dayState?: string,
): Promise<string> {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "orchestrator-snapshot-units-"),
  );
  operatorDirectories.push(dir);
  await fs.mkdir(path.join(dir, "briefs"), { recursive: true });
  for (const lane of lanes) {
    const dispatch =
      lane.dispatch === undefined ? DISPATCH_TEXT : lane.dispatch;
    if (dispatch !== null) {
      await fs.writeFile(
        path.join(dir, "briefs", `${lane.lane}.dispatch.md`),
        dispatch,
      );
    }
    if (lane.unreadable === true) {
      await fs.mkdir(path.join(dir, "briefs", `${lane.lane}.notes.md`));
    } else if (lane.notes !== undefined && lane.notes !== null) {
      await fs.writeFile(
        path.join(dir, "briefs", `${lane.lane}.notes.md`),
        lane.notes,
      );
    }
    if (lane.held === true) {
      await fs.writeFile(path.join(dir, "briefs", `${lane.lane}.HELD`), "");
    }
    if (lane.receipt === true) {
      await writeReviewReceipt(dir, lane.lane);
    }
  }
  if (dayState !== undefined) {
    await fs.writeFile(path.join(dir, "day-state.md"), dayState);
  }
  return dir;
}

/** The options of a read whose units come from an operator directory. */
function unitFactsFixture(
  dir: string,
  overrides: Partial<OrchestratorSnapshotSourceAdapterOptions> = {},
): Partial<OrchestratorSnapshotSourceAdapterOptions> {
  return {
    operatorDir: dir,
    workOrderRepo: { listWorkOrdersByProject: vi.fn(async () => []) },
    forgeRead: {
      listOpenPullRequestsByBase: vi.fn(async () => ({
        outcome: "listed" as const,
        pullRequests: [],
      })),
      readPullRequestChangedFiles: vi.fn(async () => ({
        outcome: "found" as const,
        files: [],
      })),
    },
    ...overrides,
  };
}

function snapshotUnits(input: {
  readonly units: readonly unknown[];
}): readonly OrchestratorSnapshotUnit[] {
  return input.units as readonly OrchestratorSnapshotUnit[];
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

function workOrder(
  id: string,
  overrides: Partial<WorkOrderRecord> = {},
): WorkOrderRecord {
  return {
    id,
    projectId: "project-1",
    taskId: "task-1",
    laneId: "lane-1",
    repository: "owner/repo",
    baseCommit: HEAD,
    ownedPaths: [],
    policyRevision: "policy-1",
    prerequisiteWorkOrderIds: [],
    state: "approved",
    revision: 1,
    createdAtIso: isoMinutesBefore(60),
    updatedAtIso: isoMinutesBefore(30),
    ...overrides,
  };
}

function reservation(
  attemptId: string,
  hostId: string,
): CapacityReservationRecord {
  return {
    id: `reservation-${attemptId}`,
    attemptId,
    hostId,
    hostName: hostId,
    slotIndex: 0,
    held: true,
    seatTool: "opencode",
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

function conductorPassTrace(durationMs?: number): ConductorPassTraceRecord {
  return {
    schemaVersion: 1,
    passId: `pass-${durationMs ?? "none"}`,
    nowIso: NOW,
    holderId: "holder-1",
    halted: false,
    progressed: true,
    maxActiveRuns: 10,
    passConcurrency: 2,
    dispatchStaggerMs: 0,
    runs: [],
    attention: [],
    ...(durationMs === undefined ? {} : { timing: { durationMs, phases: [] } }),
  };
}

function snapshotRuns(input: {
  readonly runs: readonly unknown[];
}): readonly OrchestratorSnapshotRun[] {
  return input.runs as readonly OrchestratorSnapshotRun[];
}

function snapshotFindings(input: {
  readonly findings: readonly unknown[];
}): readonly OrchestratorSnapshotFinding[] {
  return input.findings as readonly OrchestratorSnapshotFinding[];
}

function snapshotPullRequests(input: {
  readonly openPrs: readonly unknown[];
}): readonly OrchestratorSnapshotPr[] {
  return input.openPrs as readonly OrchestratorSnapshotPr[];
}

function snapshotOperations(input: {
  readonly ops?: unknown;
}): OrchestratorSnapshotOperations {
  return input.ops as OrchestratorSnapshotOperations;
}

const RELEASE_ROOT = "/srv/releases";
const RELEASE_ACTIONS: readonly ReleaseOperationAction[] = [
  "install",
  "swap",
  "rollback",
];
const RELEASE_NOTE_PATTERN =
  /^(?:port-unwired:release|fact-unreadable:release|release-(?:open|stale):\d{1,6}|release-age-unknown)$/;

function releaseNotesOf(notes: readonly string[] | null | undefined): readonly string[] {
  return (notes ?? []).filter((note) => RELEASE_NOTE_PATTERN.test(note));
}

function openPeek(openedAtIso?: unknown): ReleaseOpenOperationPeek {
  return {
    outcome: "open",
    opId: "a".repeat(32),
    sha: HEAD,
    repointed: false,
    ...(openedAtIso === undefined ? {} : { openedAtIso: openedAtIso as string }),
  };
}

function releaseStore(
  answer: (action: ReleaseOperationAction) => unknown,
): Pick<ReleaseStorePort, "peekAnyOpenOperation"> {
  return {
    peekAnyOpenOperation: vi.fn(async ({ action }) => answer(action) as ReleaseOpenOperationPeek),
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
    hosts: [{ name: "host-a", maxLanes: 4, gateSlots: 8 }],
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
  it("leaves the release fact null with the port-unwired:release note", async () => {
    const input = await new SnapshotAdapterFactory().build({}).read();
    const operations = snapshotOperations(input);

    expect(operations.releaseRunning).toBeNull();
    expect(operations.notes).toContain("port-unwired:release");
  });

  it("reports no release running only when install, swap and rollback all read none", async () => {
    const peek = vi.fn(async () => ({ outcome: "none" as const }));
    const input = await new SnapshotAdapterFactory()
      .build({
        releaseStore: { peekAnyOpenOperation: peek },
        releaseRoot: RELEASE_ROOT,
      })
      .read();
    const operations = snapshotOperations(input);

    expect(operations.releaseRunning).toBe(false);
    expect(releaseNotesOf(operations.notes)).toEqual([]);
    expect(peek).toHaveBeenCalledTimes(3);
    for (const action of RELEASE_ACTIONS) {
      expect(peek).toHaveBeenCalledWith({ root: RELEASE_ROOT, action });
    }
  });

  it("reports an open or unreadable release store as unknown and never as running", async () => {
    const cases: readonly {
      readonly label: string;
      readonly store: Pick<ReleaseStorePort, "peekAnyOpenOperation"> | undefined;
      readonly root?: string;
      readonly note: string;
    }[] = [
      ...RELEASE_ACTIONS.map((openAction) => ({
        label: `open ${openAction}`,
        store: releaseStore((action) =>
          action === openAction ? openPeek(isoMinutesBefore(15)) : { outcome: "none" },
        ),
        root: RELEASE_ROOT,
        note: "release-open:15",
      })),
      {
        label: "unreadable answer",
        store: releaseStore((action) =>
          action === "rollback" ? { outcome: "unreadable" } : { outcome: "none" },
        ),
        root: RELEASE_ROOT,
        note: "fact-unreadable:release",
      },
      {
        label: "throwing peek",
        store: {
          peekAnyOpenOperation: vi.fn(async () => {
            throw new Error("unreadable");
          }),
        },
        root: RELEASE_ROOT,
        note: "fact-unreadable:release",
      },
      {
        label: "malformed answer",
        store: releaseStore(() => true),
        root: RELEASE_ROOT,
        note: "fact-unreadable:release",
      },
      {
        label: "missing store",
        store: undefined,
        root: RELEASE_ROOT,
        note: "port-unwired:release",
      },
      {
        label: "missing root",
        store: releaseStore(() => ({ outcome: "none" })),
        root: undefined,
        note: "port-unwired:release",
      },
    ];

    for (const testCase of cases) {
      const input = await new SnapshotAdapterFactory()
        .build({
          releaseStore: testCase.store,
          releaseRoot: testCase.root,
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.releaseRunning, testCase.label).toBeNull();
      expect(releaseNotesOf(operations.notes), testCase.label).toEqual([testCase.note]);
    }
  });

  it("reads openedAtIso once inside the release peek guard and reports a throwing getter as unreadable", async () => {
    for (const openAction of RELEASE_ACTIONS) {
      let reads = 0;
      const peek = openPeek();
      Object.defineProperty(peek, "openedAtIso", {
        enumerable: true,
        get() {
          reads += 1;
          throw new Error("unreadable timestamp");
        },
      });
      const input = await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore((action) =>
            action === openAction ? peek : { outcome: "none" },
          ),
          releaseRoot: RELEASE_ROOT,
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.releaseRunning, openAction).toBeNull();
      expect(releaseNotesOf(operations.notes), openAction).toEqual([
        "fact-unreadable:release",
      ]);
      expect(reads, openAction).toBe(1);
    }

    let reads = 0;
    const changing = openPeek();
    Object.defineProperty(changing, "openedAtIso", {
      enumerable: true,
      get() {
        reads += 1;
        if (reads === 1) {
          return isoMinutesBefore(15);
        }
        throw new Error("changed timestamp");
      },
    });
    const input = await new SnapshotAdapterFactory()
      .build({
        releaseStore: releaseStore((action) =>
          action === "rollback" ? changing : { outcome: "none" },
        ),
        releaseRoot: RELEASE_ROOT,
      })
      .read();
    const operations = snapshotOperations(input);

    expect(operations.releaseRunning).toBeNull();
    expect(releaseNotesOf(operations.notes)).toEqual(["release-open:15"]);
    expect(reads).toBe(1);
  });

  it("keeps an open release at fifty-nine minutes fifty-nine seconds open rather than stale", async () => {
    const cases: readonly [string, string][] = [
      ["2026-12-18T11:00:01.000Z", "release-open:59"],
      ["2026-12-18T11:00:00.000Z", "release-stale:60"],
    ];
    for (const [openedAtIso, note] of cases) {
      const input = await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore(() => openPeek(openedAtIso)),
          releaseRoot: RELEASE_ROOT,
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.releaseRunning, openedAtIso).toBeNull();
      expect(releaseNotesOf(operations.notes), openedAtIso).toEqual([note]);
    }
  });

  it("treats an empty releaseRoot as an unwired release source without peeking", async () => {
    const peek = vi.fn(async () => ({ outcome: "none" as const }));
    const input = await new SnapshotAdapterFactory()
      .build({
        releaseStore: { peekAnyOpenOperation: peek },
        releaseRoot: "",
      })
      .read();
    const operations = snapshotOperations(input);

    expect(operations.releaseRunning).toBeNull();
    expect(releaseNotesOf(operations.notes)).toEqual(["port-unwired:release"]);
    expect(peek).not.toHaveBeenCalled();
  });

  it("notes an open release under sixty minutes as open and an older one as stale", async () => {
    const cases: readonly [number, string][] = [
      [0, "release-open:0"],
      [59, "release-open:59"],
      [60, "release-stale:60"],
      [90, "release-stale:90"],
      [200_000, "release-stale:100000"],
    ];
    for (const [minutes, note] of cases) {
      const input = await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore(() => openPeek(isoMinutesBefore(minutes))),
          releaseRoot: RELEASE_ROOT,
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.releaseRunning, `${minutes} minutes`).toBeNull();
      expect(releaseNotesOf(operations.notes), `${minutes} minutes`).toEqual([note]);
    }

    const oldest = await new SnapshotAdapterFactory()
      .build({
        releaseStore: releaseStore((action) => {
          if (action === "install") {
            return openPeek(isoMinutesBefore(5));
          }
          if (action === "swap") {
            return openPeek(isoMinutesBefore(120));
          }
          return openPeek(isoMinutesBefore(30));
        }),
        releaseRoot: RELEASE_ROOT,
      })
      .read();

    expect(snapshotOperations(oldest).releaseRunning).toBeNull();
    expect(releaseNotesOf(snapshotOperations(oldest).notes)).toEqual([
      "release-stale:120",
    ]);
  });

  it("reports an unknown release age without inventing a time", async () => {
    for (const openedAtIso of [
      undefined,
      "not-a-time",
      isoMinutesBefore(-5),
      "2026-12-18T12:00:00",
    ]) {
      const input = await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore((action) =>
            action === "rollback" ? openPeek(openedAtIso) : { outcome: "none" },
          ),
          releaseRoot: RELEASE_ROOT,
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.releaseRunning, String(openedAtIso)).toBeNull();
      expect(releaseNotesOf(operations.notes), String(openedAtIso)).toEqual([
        "release-age-unknown",
      ]);
    }

    const ageUnknownBeatsStale = snapshotOperations(
      await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore((action) =>
            action === "swap" ? openPeek(undefined) : openPeek(isoMinutesBefore(120)),
          ),
          releaseRoot: RELEASE_ROOT,
        })
        .read(),
    );
    expect(releaseNotesOf(ageUnknownBeatsStale.notes)).toEqual([
      "release-age-unknown",
    ]);

    const unreadableBeatsAgeUnknown = snapshotOperations(
      await new SnapshotAdapterFactory()
        .build({
          releaseStore: releaseStore((action) => {
            if (action === "install") {
              return openPeek(isoMinutesBefore(120));
            }
            if (action === "swap") {
              return openPeek(undefined);
            }
            return { outcome: "unreadable" };
          }),
          releaseRoot: RELEASE_ROOT,
        })
        .read(),
    );
    expect(releaseNotesOf(unreadableBeatsAgeUnknown.notes)).toEqual([
      "fact-unreadable:release",
    ]);
  });

  it("refuses a dispatch with an open release through the real builder and policy", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-ready",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const evaluateDispatch = async (
      peek: Pick<ReleaseStorePort, "peekAnyOpenOperation">["peekAnyOpenOperation"],
    ): Promise<{ readonly notes: readonly string[]; readonly code: string }> => {
      const adapter = new SnapshotAdapterFactory().build({
        ...unitFactsFixture(dir),
        lanePlans: {
          listLanePlans: vi.fn(async () => [lanePlan([planLane("lane-ready")])]),
        },
        releaseStore: { peekAnyOpenOperation: peek },
        releaseRoot: RELEASE_ROOT,
      });
      const built = buildOrchestratorSnapshot(await adapter.read(), types.isProxy);
      expect(built.ok).toBe(true);
      if (!built.ok) {
        throw new Error("snapshot refused");
      }
      const result = evaluateProposals(
        {
          proposals: [
            { kind: "dispatch", lane: "lane-ready", reason: "the lane is ready" },
          ],
          snapshot: built.snapshot,
          mode: "shadow",
          caps: DEFAULT_ORCHESTRATOR_TICK_CAPS,
        },
        types.isProxy,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error("policy refused");
      }
      return {
        notes: built.snapshot.ops?.notes ?? [],
        code: result.verdicts[0]?.code ?? "missing",
      };
    };

    const openRelease = await evaluateDispatch(
      vi.fn(async ({ action }) =>
        action === "swap"
          ? openPeek(isoMinutesBefore(10))
          : { outcome: "none" as const },
      ),
    );
    expect(releaseNotesOf(openRelease.notes)).toEqual(["release-open:10"]);
    expect(openRelease.code).toBe("facts-unknown");

    const noRelease = await evaluateDispatch(
      vi.fn(async () => ({ outcome: "none" as const })),
    );
    expect(releaseNotesOf(noRelease.notes)).toEqual([]);
    expect(noRelease.code).toBe("accepted");
  });

  it("lists runs as unavailable when the journal read throws", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(async () => {
            throw new Error("unreadable");
          }),
        },
      })
      .read();

    expect(input.sourcesUnavailable).toContain("runs");
    expect(input.runs).toEqual([]);
  });

  it("reads the run journal once per snapshot", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50]);
    const adapter = new SnapshotAdapterFactory().build({
      runRepo: { list: vi.fn(async () => fixture.records) },
      runJournal: { listForRuns: fixture.journalList },
    });

    await adapter.read();

    expect(fixture.journalList).toHaveBeenCalledTimes(1);
  });

  it("gives a run with an empty entry list null pendingIntent and stopMode", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(
            async (runIds: readonly string[]) =>
              new Map(runIds.map((runId) => [runId, []])),
          ),
        },
        workOrderRepo: {
          listWorkOrdersByProject: vi.fn(async () => [workOrder("work-1")]),
        },
      })
      .read();
    const operations = snapshotOperations(input);

    expect(snapshotRuns(input)[0]).toMatchObject({
      pendingIntent: null,
      stopMode: null,
    });
    expect(operations.gateRuns).toBeNull();
    expect(operations.approvedWithoutRun).toBeNull();
  });

  it("reads operational sources after the run sources", async () => {
    const order: string[] = [];
    const adapter = new SnapshotAdapterFactory().build({
      runRepo: {
        list: vi.fn(async () => {
          order.push("runs");
          return [];
        }),
      },
      runJournal: {
        listForRuns: vi.fn(async () => {
          order.push("run-journal");
          return new Map();
        }),
      },
      executionJournal: {
        listActiveReservations: vi.fn(async () => {
          order.push("capacity");
          return [];
        }),
      },
      halt: {
        read: vi.fn(async () => {
          order.push("halt");
          return { state: "clear" as const, record: null };
        }),
      },
      passTrace: {
        list: vi.fn(async () => {
          order.push("passes");
          return { outcome: "listed" as const, traces: [] };
        }),
      },
      workOrderRepo: {
        listWorkOrdersByProject: vi.fn(async () => {
          order.push("orders");
          return [];
        }),
      },
    });

    await adapter.read();

    expect(order.indexOf("run-journal")).toBeLessThan(
      order.indexOf("capacity"),
    );
    expect(order.indexOf("run-journal")).toBeLessThan(order.indexOf("halt"));
    expect(order.indexOf("run-journal")).toBeLessThan(order.indexOf("passes"));
    expect(order.indexOf("run-journal")).toBeLessThan(order.indexOf("orders"));
  });

  it("reads halt age, pass durations, capacity and approved orders without a run", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => []) },
        runJournal: { listForRuns: vi.fn(async () => new Map()) },
        halt: {
          read: vi.fn(async () => ({
            state: "halted" as const,
            record: {
              version: 1 as const,
              halted: true,
              changedAtIso: isoMinutesBefore(45),
            },
          })),
        },
        passTrace: {
          list: vi.fn(async () => ({
            outcome: "listed" as const,
            traces: [
              conductorPassTrace(60_000),
              conductorPassTrace(120_000),
              conductorPassTrace(180_000),
              conductorPassTrace(),
            ],
          })),
        },
        executionJournal: {
          listActiveReservations: vi.fn(async () => [
            reservation("attempt-1", "host-a"),
            reservation("attempt-2", "host-a"),
            reservation("attempt-3", "host-b"),
          ]),
        },
        hosts: [{ name: "host-a", maxLanes: 4, gateSlots: 8 }],
        workOrderRepo: {
          listWorkOrdersByProject: vi.fn(async () => [workOrder("work-2")]),
        },
      })
      .read();
    const operations = snapshotOperations(input);

    expect(input.halt).toBe("halted");
    expect(operations).toMatchObject({
      haltSinceMinutes: 45,
      releaseRunning: null,
      passMinutes: [2, 3, null],
      capacity: [{ host: "host-a", lanesInUse: 2, lanesMax: 4, gateSlots: 8 }],
      gateRuns: 0,
      queuedStarts: null,
      approvedWithoutRun: {
        entries: [{ workOrderId: "work-2", minutes: 30 }],
        total: 1,
      },
      dayState: null,
    });
    expect(operations.notes).toContain("port-unwired:release");
  });

  it("keeps approved work orders unknown when a row has an invalid state or id", async () => {
    const malformedRows: readonly WorkOrderRecord[] = [
      {
        ...workOrder("work-invalid-state"),
        state: "flying",
      } as unknown as WorkOrderRecord,
      { state: "approved" } as unknown as WorkOrderRecord,
      {
        ...workOrder("work-empty-id"),
        id: "",
      },
    ];

    for (const malformed of malformedRows) {
      const input = await new SnapshotAdapterFactory()
        .build({
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [malformed]),
          },
        })
        .read();
      const operations = snapshotOperations(input);

      expect(operations.approvedWithoutRun).toBeNull();
      expect(operations.notes).toContain("fact-unreadable:workOrderRepo");
    }
  });

  it("adds a typed note for every unwired or unreadable port", async () => {
    const unwired = snapshotOperations(
      await new SnapshotAdapterFactory()
        .build({
          halt: undefined,
          passTrace: undefined,
          executionJournal: undefined,
          workOrderRepo: undefined,
          findingsLog: undefined,
        })
        .read(),
    );
    expect(unwired.haltSinceMinutes).toBeNull();
    expect(unwired.passMinutes).toBeNull();
    expect(unwired.capacity).toBeNull();
    expect(unwired.approvedWithoutRun).toBeNull();
    expect(unwired.notes).toEqual(
      expect.arrayContaining([
        "port-unwired:halt",
        "port-unwired:executionJournal",
        "port-unwired:findingsLog",
        "port-unwired:passTrace",
        "port-unwired:workOrderRepo",
        "port-unwired:release",
      ]),
    );

    const unreadable = snapshotOperations(
      await new SnapshotAdapterFactory()
        .build({
          halt: {
            read: vi.fn(async () => {
              throw new Error("unreadable");
            }),
          },
          passTrace: {
            list: vi.fn(async () => {
              throw new Error("unreadable");
            }),
          },
          executionJournal: {
            listActiveReservations: vi.fn(async () => {
              throw new Error("unreadable");
            }),
          },
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => {
              throw new Error("unreadable");
            }),
          },
          findingsLog: {
            listRecentFindings: vi.fn(async () => {
              throw new Error("unreadable");
            }),
          },
        })
        .read(),
    );
    expect(unreadable.notes).toEqual(
      expect.arrayContaining([
        "fact-unreadable:halt",
        "fact-unreadable:executionJournal",
        "fact-unreadable:findingsLog",
        "fact-unreadable:passTrace",
        "fact-unreadable:workOrderRepo",
      ]),
    );
  });

  it("reports invalid installation host capacity as unknown", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        executionJournal: {
          listActiveReservations: vi.fn(async () => []),
        },
        hosts: [
          { name: "host-a", maxLanes: 4, gateSlots: 8 },
          { name: "host-a", maxLanes: 2, gateSlots: 4 },
        ],
      })
      .read();
    const operations = snapshotOperations(input);

    expect(operations.capacity).toBeNull();
    expect(operations.notes).toContain("fact-unreadable:executionJournal");
  });

  it("marks lane use unknown when a reservation has no usable host name", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        executionJournal: {
          listActiveReservations: vi.fn(async () => [
            reservation("attempt-1", "host-a"),
            {
              ...reservation("attempt-legacy", "legacy-host-id"),
              hostName: null,
            },
          ]),
        },
        hosts: [
          { name: "host-a", maxLanes: 4, gateSlots: 8 },
          { name: "host-b", maxLanes: 4, gateSlots: 8 },
        ],
      })
      .read();
    const operations = snapshotOperations(input);

    expect(operations.capacity).toEqual([
      {
        host: "host-a",
        lanesInUse: null,
        lanesMax: 4,
        gateSlots: 8,
      },
      {
        host: "host-b",
        lanesInUse: null,
        lanesMax: 4,
        gateSlots: 8,
      },
    ]);
    expect(operations.notes).toContain("fact-unreadable:executionJournal");
  });

  it("carries finding time and summary and drops findings older than a day", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        findingsLog: {
          listRecentFindings: vi.fn(async () => ({
            outcome: "listed" as const,
            findings: [
              {
                ...finding("finding-old"),
                recordedAtIso: isoMinutesBefore(25 * 60),
                summary: "old finding",
              },
              {
                ...finding("finding-new"),
                recordedAtIso: isoMinutesBefore(10),
                summary: "new finding",
              },
            ],
          })),
        },
      })
      .read();

    expect(input.findings).toEqual([
      {
        id: "finding-new",
        acked: false,
        recordedAtIso: isoMinutesBefore(10),
        summary: "new finding",
      },
    ]);
  });

  it("keeps a finding summary on one line", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        findingsLog: {
          listRecentFindings: vi.fn(async () => ({
            outcome: "listed" as const,
            findings: [
              {
                ...finding("finding-1"),
                summary: "first line\u2028second line",
              },
            ],
          })),
        },
      })
      .read();

    expect(snapshotFindings(input)[0]?.summary).toBe("first line");
  });

  it("breaks a finding summary at every line separator the builder rejects", async () => {
    const separators = ["\n", "\r", "\u0085", "\u2028", "\u2029"];
    const input = await new SnapshotAdapterFactory()
      .build({
        findingsLog: {
          listRecentFindings: vi.fn(async () => ({
            outcome: "listed" as const,
            findings: separators.map((separator, index) => ({
              ...finding(`finding-${index}`),
              summary: `first line${separator}second line`,
            })),
          })),
        },
      })
      .read();

    expect(
      snapshotFindings(input).every((item) => item.summary === "first line"),
    ).toBe(true);
    expect(snapshotFindings(input)).toHaveLength(separators.length);
  });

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

    expect(fixture.journalList).toHaveBeenCalledTimes(1);
    expect(fixture.journalList.mock.calls[0]?.[0]).toEqual([
      RUN_ID,
      ...fixture.mergedRunIds,
    ]);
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
    expect(unreadableInput.sourcesUnavailable).toContain("runs");
    expect(unreadableInput.runs).toEqual([]);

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
    expect(input.sourcesUnavailable).toContain("runs");
    expect(input.runs).toEqual([]);
  });

  it("marks the run source unavailable when a journal entry list is over bound", async () => {
    const fixture = stageFixture([10, 20, 30, 40, 50], "over-bound");
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => fixture.records) },
        runJournal: { listForRuns: fixture.journalList },
      })
      .read();

    expect(input.sourcesUnavailable).toContain("runs");
    expect(input.runs).toEqual([]);
    expect(snapshotOperations(input).notes).toContain(
      "fact-unreadable:runJournal",
    );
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
                runIds.map((runId) => [runId, [conductEntry(runId)]]),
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
    expect(missingRun.sourcesUnavailable).toContain("runs");
    expect(missingRun.runs).toEqual([]);

    const unreadable = await new SnapshotAdapterFactory()
      .build({
        runJournal: {
          listForRuns: vi.fn(async () => {
            throw new Error("unreadable");
          }),
        },
      })
      .read();
    expect(unreadable.sourcesUnavailable).toContain("runs");
    expect(unreadable.runs).toEqual([]);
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
          ready: false,
          hold: false,
          tier2: true,
          fableReviewedBrief: false,
          title: null,
          tierText: null,
          why: "unknown",
          reviewEvidence: "none",
          pathsFree: null,
        },
        {
          lane: "lane-blocked",
          ready: false,
          hold: false,
          tier2: false,
          fableReviewedBrief: false,
          title: null,
          tierText: null,
          why: "unknown",
          reviewEvidence: "none",
          pathsFree: null,
        },
        {
          lane: "lane-wait",
          ready: false,
          hold: false,
          tier2: false,
          fableReviewedBrief: false,
          title: null,
          tierText: null,
          why: "unknown",
          reviewEvidence: "none",
          pathsFree: null,
        },
        {
          lane: "lane-deferred",
          ready: false,
          hold: true,
          tier2: false,
          fableReviewedBrief: false,
          title: null,
          tierText: null,
          why: "held",
          reviewEvidence: "none",
          pathsFree: null,
        },
      ],
      findings: [
        {
          id: "finding-1",
          acked: false,
          recordedAtIso: NOW,
          summary: "a finding",
        },
      ],
      sourcesUnavailable: [],
      ops: {
        haltSinceMinutes: null,
        releaseRunning: null,
        passMinutes: null,
        capacity: [
          {
            gateSlots: 8,
            host: "host-a",
            lanesInUse: 0,
            lanesMax: 4,
          },
        ],
        gateRuns: 0,
        queuedStarts: null,
        approvedWithoutRun: null,
        dayState: null,
        notes: [
          "port-unwired:passTrace",
          "port-unwired:workOrderRepo",
          "port-unwired:release",
        ],
      },
    });
    expect(JSON.stringify(input)).not.toContain(credentialLike);
  });

  it("marks a unit ready only when every fact says so", async () => {
    const dir = await operatorDirectory(
      [
        {
          lane: "lane-reviewed",
          notes: unitNotes({
            title: "One unit works",
            tier: "2",
            depends: "none",
            owned: "packages/one",
          }),
          receipt: true,
        },
        {
          lane: "lane-unreviewed",
          notes: unitNotes({ tier: "2", depends: "none", owned: "packages/two" }),
        },
      ],
      "# Day state\n",
    );
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-reviewed", { tier: 2 }),
              planLane("lane-unreviewed", { tier: 2 }),
            ]),
          ]),
        },
      })
      .read();

    expect(snapshotUnits(input)).toEqual([
      {
        lane: "lane-reviewed",
        ready: true,
        hold: false,
        tier2: true,
        fableReviewedBrief: true,
        title: "One unit works",
        tierText: "2",
        why: null,
        reviewEvidence: "receipt-unverified",
        pathsFree: true,
      },
      {
        lane: "lane-unreviewed",
        ready: false,
        hold: false,
        tier2: true,
        fableReviewedBrief: false,
        title: null,
        tierText: "2",
        why: "unknown",
        reviewEvidence: "none",
        pathsFree: true,
      },
    ]);
    expect(snapshotOperations(input).dayState).toBe("# Day state\n");
  });

  it("leaves every unit not ready without an operator directory", async () => {
    const input = await new SnapshotAdapterFactory()
      .build({
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-planned", { tier: 1 }),
              planLane("lane-deferred", { tier: 1, status: "deferred" }),
            ]),
          ]),
        },
      })
      .read();

    expect(snapshotUnits(input)).toEqual([
      {
        lane: "lane-planned",
        ready: false,
        hold: false,
        tier2: false,
        fableReviewedBrief: false,
        title: null,
        tierText: null,
        why: "unknown",
        reviewEvidence: "none",
        pathsFree: null,
      },
      {
        lane: "lane-deferred",
        ready: false,
        hold: true,
        tier2: false,
        fableReviewedBrief: false,
        title: null,
        tierText: null,
        why: "held",
        reviewEvidence: "none",
        pathsFree: null,
      },
    ]);
  });

  it("labels a matching receipt as unverified evidence", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-reviewed",
        notes: unitNotes({ tier: "2", depends: "none", owned: "packages/one" }),
        receipt: true,
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([planLane("lane-reviewed", { tier: 2 })]),
          ]),
        },
      })
      .read();

    const unit = snapshotUnits(input)[0]!;
    expect(unit.fableReviewedBrief).toBe(true);
    expect(unit.reviewEvidence).toBe("receipt-unverified");
  });

  it("reads an unreadable pull request file list as not ready", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-one",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const readFiles = vi.fn(async () => ({
      outcome: "unknown" as const,
      reason: "files-failed" as const,
    }));
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests: [{ number: 7, headSha: HEAD, baseRef: "main" }],
            })),
            readPullRequestChangedFiles: readFiles,
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([planLane("lane-one", { tier: 1 })]),
          ]),
        },
      })
      .read();

    expect(readFiles).toHaveBeenCalledWith({
      pullRequestNumber: 7,
      timeoutMs: 10_000,
    });
    const unit = snapshotUnits(input)[0]!;
    expect(unit.pathsFree).toBeNull();
    expect(unit.ready).toBe(false);
    expect(unit.why).toBe("unknown");
  });

  it("sets pathsFree to null and marks units not ready when more than 30 pull requests are open", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-one",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const readFiles = vi.fn(async () => ({
      outcome: "found" as const,
      files: [],
    }));
    const readWith = async (count: number) => {
      const pullRequests = Array.from({ length: count }, (_, index) => ({
        number: index + 1,
        headSha: HEAD,
        baseRef: "main",
      }));
      const input = await new SnapshotAdapterFactory()
        .build({
          ...unitFactsFixture(dir, {
            forgeRead: {
              listOpenPullRequestsByBase: vi.fn(async () => ({
                outcome: "listed" as const,
                pullRequests,
              })),
              readPullRequestChangedFiles: readFiles,
            },
          }),
          lanePlans: {
            listLanePlans: vi.fn(async () => [
              lanePlan([planLane("lane-one", { tier: 1 })]),
            ]),
          },
        })
        .read();
      return snapshotUnits(input)[0]!;
    };

    const overBound = await readWith(31);
    expect(readFiles).not.toHaveBeenCalled();
    expect(overBound.pathsFree).toBeNull();
    expect(overBound.ready).toBe(false);
    expect(overBound.why).toBe("unknown");

    const atBound = await readWith(30);
    expect(readFiles).toHaveBeenCalledTimes(30);
    expect(atBound.pathsFree).toBe(true);
    expect(atBound.ready).toBe(true);
  });

  it("reads the changed files of many pull requests together", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-one",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    let active = 0;
    let mostActive = 0;
    const readFiles = vi.fn(async () => {
      active += 1;
      mostActive = Math.max(mostActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { outcome: "found" as const, files: [] };
    });
    const pullRequests = Array.from({ length: 3 }, (_, index) => ({
      number: index + 1,
      headSha: HEAD,
      baseRef: "main",
    }));
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests,
            })),
            readPullRequestChangedFiles: readFiles,
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([planLane("lane-one", { tier: 1 })]),
          ]),
        },
      })
      .read();

    expect(readFiles).toHaveBeenCalledTimes(3);
    expect(mostActive).toBe(3);
    expect(snapshotUnits(input)[0]!.ready).toBe(true);
  });

  it("rejects too many units before reading their facts", async () => {
    const readFiles = vi.fn(async () => ({
      outcome: "found" as const,
      files: [],
    }));
    const plans = Array.from({ length: 14 }, (_, planIndex) => ({
      ...lanePlan(
        Array.from({ length: 300 }, (_, laneIndex) =>
          planLane(`lane-${planIndex}-${laneIndex}`, { tier: 1 }),
        ),
      ),
      planId: `plan-${planIndex}`,
    }));
    const input = await new SnapshotAdapterFactory()
      .build({
        operatorDir: "/nonexistent-operator-dir",
        forgeRead: {
          listOpenPullRequestsByBase: vi.fn(async () => ({
            outcome: "listed" as const,
            pullRequests: [{ number: 7, headSha: HEAD, baseRef: "main" }],
          })),
          readPullRequestChangedFiles: readFiles,
        },
        lanePlans: {
          listLanePlans: vi.fn(async () => plans),
        },
      })
      .read();

    expect(readFiles).not.toHaveBeenCalled();
    expect(input.sourcesUnavailable).toEqual(["units"]);
    expect(input.units).toEqual([]);
  });

  it("assigns why codes in precedence order and maps unreviewed tier 2 and null facts to unknown", async () => {
    const dir = await operatorDirectory([
      {
        lane: "lane-held",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/held" }),
        held: true,
      },
      {
        lane: "lane-order",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/order" }),
      },
      { lane: "lane-no-brief", notes: null, dispatch: null },
      {
        lane: "lane-deps",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/deps" }),
      },
      {
        lane: "lane-deps-open",
        notes: unitNotes({
          tier: "1",
          depends: "lane-open",
          owned: "packages/deps-open",
        }),
      },
      {
        lane: "lane-paths",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/busy" }),
      },
      {
        lane: "lane-unreviewed",
        notes: unitNotes({
          tier: "2",
          depends: "none",
          owned: "packages/unreviewed",
        }),
      },
      { lane: "lane-unreadable", notes: null, unreadable: true },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [
              workOrder("wo-fleet-v2-lane-held-001", {
                ownedPaths: ["packages/held"],
              }),
              workOrder("wo-fleet-v2-lane-order-001", {
                ownedPaths: ["packages/order"],
              }),
            ]),
          },
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests: [{ number: 9, headSha: HEAD, baseRef: "main" }],
            })),
            readPullRequestChangedFiles: vi.fn(async () => ({
              outcome: "found" as const,
              files: ["packages/busy/file.ts"],
            })),
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-held", { tier: 1 }),
              planLane("lane-order", { tier: 1 }),
              planLane("lane-no-brief", { tier: 1 }),
              planLane("lane-deps", {
                tier: 1,
                after: [
                  {
                    projectId: "project-1",
                    planId: "plan-1",
                    laneId: "lane-missing",
                  },
                ],
              }),
              planLane("lane-open", { tier: 1, status: "dropped" }),
              planLane("lane-deps-open", { tier: 1 }),
              planLane("lane-paths", { tier: 1 }),
              planLane("lane-unreviewed", { tier: 2 }),
              planLane("lane-unreadable", { tier: 1 }),
            ]),
          ]),
        },
      })
      .read();

    expect(
      snapshotUnits(input).map((unit) => [unit.lane, unit.why]),
    ).toEqual([
      ["lane-held", "held"],
      ["lane-order", "has-order"],
      ["lane-no-brief", "no-brief"],
      ["lane-deps", "deps-unmerged"],
      ["lane-deps-open", "deps-unmerged"],
      ["lane-paths", "paths-busy"],
      ["lane-unreviewed", "unknown"],
      ["lane-unreadable", "unknown"],
    ]);
  });

  it.each(WORK_ORDER_STATES)("blocks a unit and its paths by an order that is %s, unless it has ended", async (state) => {
    const dir = await operatorDirectory([
      {
        lane: "lane-order",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/order" }),
      },
      {
        lane: "lane-neighbour",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/order" }),
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [
              workOrder("wo-fleet-v2-lane-order-001", {
                state,
                ownedPaths: ["packages/order"],
              }),
            ]),
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-order", { tier: 1 }),
              planLane("lane-neighbour", { tier: 1 }),
            ]),
          ]),
        },
      })
      .read();

    const ended = state === "merged" || state === "stopped";
    expect(
      snapshotUnits(input).map((unit) => [unit.lane, unit.ready, unit.why]),
    ).toEqual([
      ["lane-order", ended, ended ? null : "has-order"],
      ["lane-neighbour", ended, ended ? null : "paths-busy"],
    ]);
  });

  it.each([
    ["no path", []],
    ["a blank path", [" "]],
    ["a blank path beside a real one", ["packages/other", ""]],
    ["a path with outer spaces", [" packages/one "]],
    ["a path with a dot part", ["packages/./one"]],
    ["a path that climbs", ["packages/two/../one"]],
    ["an absolute path", ["/packages/one"]],
    ["a path with a doubled slash", ["packages//one"]],
    ["a path with a backslash", ["packages\\one"]],
    ["a wildcard", ["packages/one/**"]],
    ["a wildcard for one character", ["packages/one/?"]],
    ["a choice of names", ["packages/{one,two}"]],
    ["a line end", ["packages/one\n"]],
  ])("leaves the paths of other units unknown when an active order names %s", async (_name, ownedPaths) => {
    const dir = await operatorDirectory([
      {
        lane: "lane-neighbour",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [
              workOrder("wo-fleet-v2-lane-order-001", { ownedPaths }),
            ]),
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-order", { tier: 1 }),
              planLane("lane-neighbour", { tier: 1 }),
            ]),
          ]),
        },
      })
      .read();

    const unit = snapshotUnits(input).find((entry) => entry.lane === "lane-neighbour")!;
    expect([unit.pathsFree, unit.ready, unit.why]).toEqual([null, false, "unknown"]);
  });

  it.each([
    ["with a trailing slash", "packages/one/", false],
    ["in a bracket folder", "packages/one/[id]/read.ts", false],
    ["beside it", "packages/one-more", true],
  ])("compares an active order's path %s", async (_name, path, free) => {
    const dir = await operatorDirectory([
      {
        lane: "lane-neighbour",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [
              workOrder("wo-fleet-v2-lane-order-001", { ownedPaths: [path] }),
            ]),
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-order", { tier: 1 }),
              planLane("lane-neighbour", { tier: 1 }),
            ]),
          ]),
        },
      })
      .read();

    const unit = snapshotUnits(input).find((entry) => entry.lane === "lane-neighbour")!;
    expect(unit.pathsFree).toBe(free);
  });

  it("names the earlier reason when two known reasons apply", async () => {
    const missing = {
      projectId: "project-1",
      planId: "plan-1",
      laneId: "lane-missing",
    };
    const dir = await operatorDirectory([
      { lane: "lane-order-no-brief", notes: null, dispatch: null },
      { lane: "lane-no-brief-deps", notes: null, dispatch: null },
      {
        lane: "lane-deps-paths",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/busy" }),
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          workOrderRepo: {
            listWorkOrdersByProject: vi.fn(async () => [
              workOrder("wo-fleet-v2-lane-order-no-brief-001", {
                ownedPaths: ["packages/order"],
              }),
            ]),
          },
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests: [{ number: 9, headSha: HEAD, baseRef: "main" }],
            })),
            readPullRequestChangedFiles: vi.fn(async () => ({
              outcome: "found" as const,
              files: ["packages/busy/file.ts"],
            })),
          },
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([
              planLane("lane-order-no-brief", { tier: 1 }),
              planLane("lane-no-brief-deps", { tier: 1, after: [missing] }),
              planLane("lane-deps-paths", { tier: 1, after: [missing] }),
            ]),
          ]),
        },
      })
      .read();

    const units = snapshotUnits(input);
    expect(units.map((unit) => [unit.lane, unit.why])).toEqual([
      ["lane-order-no-brief", "has-order"],
      ["lane-no-brief-deps", "no-brief"],
      ["lane-deps-paths", "deps-unmerged"],
    ]);
    expect(units[2]!.pathsFree).toBe(false);
  });

  it.each([
    [
      "a read that throws",
      vi.fn(async () => {
        throw new Error("unreachable");
      }),
    ],
    ["a forge without the read", undefined],
    [
      "a file name that is not text",
      vi.fn(async () => ({ outcome: "found" as const, files: ["a.ts", 7] })),
    ],
  ])("leaves the paths unknown and the unit not ready after %s", async (_name, readFiles) => {
    const dir = await operatorDirectory([
      {
        lane: "lane-one",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/one" }),
      },
    ]);
    const input = await new SnapshotAdapterFactory()
      .build({
        ...unitFactsFixture(dir, {
          forgeRead: {
            listOpenPullRequestsByBase: vi.fn(async () => ({
              outcome: "listed" as const,
              pullRequests: [{ number: 7, headSha: HEAD, baseRef: "main" }],
            })),
            readPullRequestChangedFiles: readFiles,
          } as unknown as OrchestratorSnapshotSourceAdapterOptions["forgeRead"],
        }),
        lanePlans: {
          listLanePlans: vi.fn(async () => [
            lanePlan([planLane("lane-one", { tier: 1 })]),
          ]),
        },
      })
      .read();

    const unit = snapshotUnits(input)[0]!;
    expect([unit.pathsFree, unit.ready, unit.why]).toEqual([null, false, "unknown"]);
    expect(input.sourcesUnavailable).not.toContain("prs");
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
    expect(input.sourcesUnavailable).toContain("runs");
    expect(input.runs).toEqual([]);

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
      {
        id: "finding-1",
        acked: true,
        recordedAtIso: NOW,
        summary: "a finding",
      },
      {
        id: "finding-2",
        acked: true,
        recordedAtIso: NOW,
        summary: "a finding",
      },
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
    expect(await reasonsOf(parked("receive-refused", "not-on-base"))).toBe(
      "receive-refused.not-on-base",
    );
    expect(await reasonsOf(parked("free text /home/x"))).toBe("unknown");
    expect(await reasonsOf(null)).toBeNull();
  });

  it("keeps a ready unit that sits late in a large plan list", async () => {
    const lanes = Array.from({ length: 300 }, (_, i) =>
      planLane(`lane-${i}`, { status: "deferred" }),
    );
    const dir = await operatorDirectory([
      {
        lane: "lane-ready-late",
        notes: unitNotes({ tier: "1", depends: "none", owned: "packages/late" }),
      },
    ]);
    const adapter = new SnapshotAdapterFactory().build({
      ...unitFactsFixture(dir),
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

  it("marks the run source unavailable above the run-list bound", async () => {
    const ulid = (n: number): string =>
      `run-${"0".repeat(26 - String(n).length)}${n}`;
    const records = Array.from({ length: 4097 }, (_, i) =>
      runRecord({ runId: ulid(i + 1), attemptIds: [] }),
    );
    const journalList = vi.fn(async (ids: readonly string[]) => {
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
    });
    const input = await new SnapshotAdapterFactory()
      .build({
        runRepo: { list: vi.fn(async () => records) },
        runJournal: { listForRuns: journalList },
      })
      .read();

    expect(input.sourcesUnavailable).toEqual(["runs"]);
    expect(input.runs).toEqual([]);
    expect(journalList).not.toHaveBeenCalled();
    expect(snapshotOperations(input).notes).toContain(
      "fact-unreadable:runRepo",
    );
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

    it("marks an over-bound run list unavailable instead of stating a cut", async () => {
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
      expect(input.sourcesUnavailable).toEqual(["runs"]);
      expect(input.runs).toEqual([]);
      const built = buildOrchestratorSnapshot(input, () => false);
      expect(built.ok && built.snapshot.truncated).toBe(false);
    });

    it("marks the run source unavailable above 2,000 journal entries", async () => {
      const filler = Array.from({ length: 2000 }, (_, i) => ({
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
      expect(input.sourcesUnavailable).toContain("runs");
      expect(input.runs).toEqual([]);
      expect(snapshotOperations(input).notes).toContain(
        "fact-unreadable:runJournal",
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
      {
        id: "finding-1",
        acked: true,
        recordedAtIso: NOW,
        summary: "a finding",
      },
      {
        id: "finding-2",
        acked: false,
        recordedAtIso: NOW,
        summary: "a finding",
      },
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
    const runJournal = {
      listForRuns: vi.fn(
        async (runIds: readonly string[]) =>
          new Map(
            runIds.map((runId) => {
              if (runId !== mergedRunId) {
                return [runId, [conductEntry(runId)]];
              }
              return [runId, mergedRunEntries(runId, 50)];
            }),
          ),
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
    const passTrace = {
      list: vi.fn(async () => ({
        outcome: "listed" as const,
        traces: [conductorPassTrace(60_000)],
      })),
      append: runWrite,
    };
    const workOrderRepo = {
      listWorkOrdersByProject: vi.fn(async () => [workOrder("work-2")]),
      saveWorkOrder: runWrite,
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
      passTrace,
      workOrderRepo,
      hosts: [{ name: "host-a", maxLanes: 4, gateSlots: 8 }],
    });

    await adapter.read();

    expect(runRepo.list).toHaveBeenCalledTimes(1);
    expect(runJournal.listForRuns).toHaveBeenCalledTimes(1);
    expect(runJournal.listForRuns.mock.calls[0]?.[0]).toEqual([
      RUN_ID,
      mergedRunId,
    ]);
    expect(halt.read).toHaveBeenCalledTimes(1);
    expect(executionJournal.listActiveReservations).toHaveBeenCalledTimes(1);
    expect(attemptRepo.listAllAttempts).toHaveBeenCalledTimes(1);
    expect(forgeRead.listOpenPullRequestsByBase).toHaveBeenCalledTimes(1);
    expect(lanePlans.listLanePlans).toHaveBeenCalledTimes(1);
    expect(findingsLog.listRecentFindings).toHaveBeenCalledTimes(1);
    expect(tickJournal.list).toHaveBeenCalledTimes(1);
    expect(passTrace.list).toHaveBeenCalledTimes(1);
    expect(workOrderRepo.listWorkOrdersByProject).toHaveBeenCalledTimes(1);
    expect(runWrite).not.toHaveBeenCalled();
    expect(planWrite).not.toHaveBeenCalled();
    expect(findingsWrite).not.toHaveBeenCalled();
    expect(tickWrite).not.toHaveBeenCalled();
  });

  it("lists every source when every source is absent", async () => {
    const adapter = new OrchestratorSnapshotSourceAdapter({
      baseBranch: "main",
      nowIso: () => NOW,
      hosts: [],
    });

    const input = await adapter.read();

    expect(input.sourcesUnavailable).toEqual([
      "runs",
      "prs",
      "units",
      "findings",
    ]);
    expect(snapshotOperations(input).notes).toEqual([
      "port-unwired:runRepo",
      "port-unwired:runJournal",
      "port-unwired:halt",
      "port-unwired:executionJournal",
      "port-unwired:attemptRepo",
      "port-unwired:forgeRead",
      "port-unwired:lanePlans",
      "port-unwired:findingsLog",
      "port-unwired:tickJournal",
      "port-unwired:passTrace",
      "port-unwired:workOrderRepo",
      "port-unwired:release",
    ]);
    expect(input.runs).toEqual([]);
    expect(input.openPrs).toEqual([]);
    expect(input.units).toEqual([]);
    expect(input.findings).toEqual([]);
  });
});

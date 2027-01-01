import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { types } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORGE_OBSERVATION_SCHEMA_VERSION,
  ForgeObservation,
  LanePlanRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LANE_RUN_JOURNAL_ENTRY_VERSION,
  ReadBoardLaneUseCase,
  ReadWorkBoardUseCase,
  ForgeObservationRepositoryAdapter,
  STORE_FILE_MAX_BYTES,
  WorkOrderRepositoryAdapter,
  type ChangeSignal,
  type ForgeObservationRecord,
  type LanePlanRecord,
  laneRunStopKey,
  type LaneRunJournalEntryRecord,
  type LaneRunJournalStateSummary,
  type LaneRunRecord,
  type MergeRecordRecord,
  type WorkOrderRecord,
  type WorkBoard,
} from "@fleet/work-execution";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import {
  BOARD_RUN_JOURNAL_READ_TIMEOUT_MS,
  configureWorkComposition,
  workComposition,
} from "../server/wiring/work/composition.js";

const NOW = "2026-12-20T08:00:00.000Z";

function lanePlan(overrides: Partial<LanePlanRecord> = {}): LanePlanRecord {
  return {
    version: 1,
    projectId: "proj-1",
    planId: "plan-1",
    revision: 1,
    digest: "a".repeat(64),
    doc: "docs/plan.md",
    lanes: [
      {
        laneId: "L1",
        aliases: [],
        scope: "scope one",
        packages: ["pkg-a"],
        sharedFiles: [],
        tier: 0,
        after: [],
        decisions: [],
        status: "planned",
        brief: null,
        mergedPr: null,
      },
    ],
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function mergeRecord(overrides: Partial<MergeRecordRecord> = {}): MergeRecordRecord {
  return {
    schemaVersion: 1,
    repository: "acme/app",
    number: 7,
    headSha: "b".repeat(40),
    mergedAtIso: "2026-12-05T10:00:00.000Z",
    firstSeenAtIso: "2026-12-05T10:01:00.000Z",
    source: "forge-observation",
    merger: "unknown",
    ...overrides,
  };
}

function forgeObservationRecord(
  overrides: Partial<ForgeObservationRecord> = {},
): ForgeObservationRecord {
  return {
    schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
    projectId: "proj-1",
    repository: "acme/app",
    readAtIso: NOW,
    outcome: "read",
    pullRequests: [
      {
        number: 7,
        state: "open",
        headSha: "c".repeat(40),
        headRef: "feature/one",
        baseRef: "main",
        title: "One",
        mergedAtIso: null,
        closedAtIso: null,
        ciState: "passed",
      },
    ],
    ...overrides,
  };
}

function forgeObservation(overrides: Partial<ForgeObservationRecord> = {}): ForgeObservation {
  const created = ForgeObservation.create(forgeObservationRecord(overrides), types.isProxy);
  if (!created.success) {
    throw created.error;
  }
  return created.value;
}

function runRecord(runId: string, workOrderId = "wo-1"): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: "d".repeat(64),
    cursors: { "first-pass": null, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: "policy-1",
  };
}

function workOrder(id: string): WorkOrderRecord {
  return {
    id,
    projectId: "proj-1",
    taskId: "task-1",
    laneId: `lane-${id}`,
    repository: "acme/app",
    baseCommit: "e".repeat(40),
    ownedPaths: ["packages/example/src"],
    policyRevision: "policy-1",
    prerequisiteWorkOrderIds: [],
    state: "approved",
    revision: 1,
    createdAtIso: "2026-12-20T06:00:00.000Z",
    updatedAtIso: "2026-12-20T06:00:00.000Z",
  };
}

/** A conduct entry: the state the driver entered, at its recorded instant. */
function conductEntry(runId: string, entryId: string, state: string, recordedAtIso: string): LaneRunJournalEntryRecord {
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId,
    kind: "conduct",
    key: null,
    runId,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: state as LaneRunJournalEntryRecord["state"],
  };
}

function stopIntentEntry(
  runId: string,
  entryId: string,
  recordedAtIso: string,
): LaneRunJournalEntryRecord {
  const built = laneRunStopKey(runId, "web");
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId,
    kind: "intent",
    key: built.key,
    runId,
    recordedAtIso,
    mode: "graceful",
    expectedRevision: 1,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

/**
 * The run-state map one board read gets back: one summary per run, so the
 * read's own run states are known.
 */
function runStateMap(
  runIds: readonly string[],
  state: LaneRunJournalStateSummary["state"],
): Map<string, LaneRunJournalStateSummary> {
  return new Map(
    runIds.map((runId) => [
      runId,
      { state, updatedAtIso: "2026-12-20T07:30:00.000Z" },
    ]),
  );
}

/** A promise the test releases by hand, so two reads can overlap on purpose. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

/** A promise the test fails by hand, so a read can answer after its deadline. */
function lateFailure(): { readonly promise: Promise<void>; readonly reject: (reason: Error) => void } {
  let fail: (reason: Error) => void = () => undefined;
  const promise = new Promise<void>((_, rejectPromise) => {
    fail = rejectPromise;
  });
  return { promise, reject: fail };
}

describe("read-only board composition", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-board-composition-"));
    configureFleetApiRuntime(null);
  });

  afterEach(() => {
    configureFleetApiRuntime(null);
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function board(): ReadWorkBoardUseCase {
    return workComposition().readWorkBoard;
  }

  function lane(): ReadBoardLaneUseCase {
    return workComposition().readBoardLane;
  }

  function readingOf(boardResult: WorkBoard, source: string): WorkBoard["sources"][number] {
    const reading = boardResult.sources.find((entry) => entry.source === source);
    expect(reading).toBeDefined();
    return reading!;
  }

  it("refuses unreadable-facts when unconfigured", async () => {
    configureFleetApiRuntime(null);
    await expect(workComposition().readWorkBoard.readWorkBoard()).resolves.toMatchObject({
      outcome: "refused",
      code: "unreadable-facts",
    });
  });

  // Two rows with different stored values: a board answering constants fails one.
  for (const stored of [
    { projectId: "proj-1", planId: "plan-1", repository: "acme/app", readAtIso: NOW },
    {
      projectId: "proj-2",
      planId: "plan-2",
      repository: "acme/site",
      readAtIso: "2026-12-20T07:45:00.000Z",
    },
  ]) {
    it(`a configured composition reads lanes and a stored observation (${stored.projectId})`, async () => {
      const { projectId, planId, repository, readAtIso } = stored;
      await new LanePlanRepositoryAdapter({ stateDir: tempDir }).saveLanePlan(
        lanePlan({ projectId, planId }),
      );
      await new ForgeObservationRepositoryAdapter({ stateDir: tempDir }).saveObservation({
        observation: forgeObservation({ projectId, repository, readAtIso }),
      });
      configureFleetApiRuntime({ stateDir: tempDir });
      const result = await board().readWorkBoard({ nowIso: NOW });
      expect(result.outcome).toBe("read");
      if (result.outcome !== "read") {
        return;
      }
      expect(readingOf(result.board, "plans").status).toBe("read");
      expect(result.board.lanes.map((lane) => [lane.projectId, lane.planId])).toEqual([
        [projectId, planId],
      ]);
      const observations = result.board.sources.filter(
        (entry) => entry.source === "forge-observation",
      );
      // The stored observation reaches the board through its source reading;
      // the derived board carries it as a lane's pull-request status only when
      // a link names the lane, so the reading is the board-level fact here.
      expect(observations).toEqual([
        { source: "forge-observation", repository, readAtIso, status: "read" },
      ]);
    });
  }

  it("a malformed owner items file is not moved by a board read", async () => {
    const file = join(tempDir, "owner-items.json");
    writeFileSync(file, "{ not json");
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const reading = readingOf(result.board, "owner-items");
    expect(reading.status).toBe("not-read");
    expect(reading.reason).toBe("unavailable");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    // A board read writes nothing: no quarantine copy either.
    expect(readdirSync(tempDir)).toEqual(["owner-items.json"]);
  });

  it("a malformed project profiles file is not moved by a board read", async () => {
    const file = join(tempDir, "project-profiles.json");
    writeFileSync(file, "{ not json");
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const reading = readingOf(result.board, "project-profiles");
    expect(reading.status).toBe("not-read");
    expect(reading.reason).toBe("quarantined");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(tempDir)).toEqual(["project-profiles.json"]);
  });

  it("reads a malformed store as not-read and leaves the file in place", async () => {
    const file = join(tempDir, "lane-plans.json");
    writeFileSync(file, "{ not json");
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const reading = readingOf(result.board, "plans");
    expect(reading.status).toBe("not-read");
    expect(reading.reason).toBe("quarantined");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(tempDir)).toEqual(["lane-plans.json"]);
  });

  it("the writable lane-plan and merge-record stores signal their saves", async () => {
    const signals: ChangeSignal[] = [];
    const changeSignal = { emit: (signal: ChangeSignal) => signals.push(signal) };
    configureWorkComposition({ stateDir: tempDir, changeSignal });
    await workComposition().lanePlanRepo.saveLanePlan(lanePlan());
    await workComposition().mergeRecordRepo.saveMergeRecord(mergeRecord());
    expect(signals.map((signal) => signal.kind).sort()).toEqual(["merge", "plan"]);
    for (const signal of signals) {
      expect(signal.stateFile).not.toBeNull();
      expect(signal.written).not.toBeNull();
    }
  });

  it("a board read over many runs reads the run journal once", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const journalRepo = new LaneRunJournalAdapter({ stateDir: tempDir });
    const runIds = [
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAW",
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAX",
    ];
    for (const [index, runId] of runIds.entries()) {
      await workOrderRepo.saveWorkOrder(workOrder(`wo-${index + 1}`));
      expect((await runsRepo.create(runRecord(runId, `wo-${index + 1}`))).outcome).toBe("saved");
      const lastState = index === 0 ? "collecting" : "running";
      await journalRepo.append(
        conductEntry(runId, `01ARZ3NDEKTSV4RRFFQ69G5FA${index}`, "running", "2026-12-20T07:00:00.000Z"),
      );
      await journalRepo.append(
        conductEntry(
          runId,
          `01ARZ3NDEKTSV4RRFFQ69G5FB${index}`,
          lastState,
          `2026-12-20T07:3${index}:00.000Z`,
        ),
      );
    }
    const readRunStates = vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates");
    const listForRuns = vi.spyOn(LaneRunJournalAdapter.prototype, "listForRuns");
    const listForRun = vi.spyOn(LaneRunJournalAdapter.prototype, "listForRun");
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const runsReading = readingOf(result.board, "runs");
    expect(runsReading.status).toBe("read");
    expect(result.board.lanes).toHaveLength(3);
    // Each run's projection comes from its own last conduct entry.
    const firstCard = result.board.lanes.find((lane) => lane.workOrderIds.includes("wo-1"));
    expect(firstCard?.started).toBe(true);
    expect(firstCard?.stepText).toContain("collecting");
    const secondCard = result.board.lanes.find((lane) => lane.workOrderIds.includes("wo-2"));
    expect(secondCard?.stepText).toContain("running");
    expect(readRunStates).toHaveBeenCalledTimes(1);
    expect(readRunStates.mock.calls[0]![0]).toEqual(runIds);
    expect(listForRuns).not.toHaveBeenCalled();
    expect(listForRun).not.toHaveBeenCalled();
  });

  it("a board read keeps the last conduct state when a later non-conduct entry follows and marks a run with no journal entries unavailable", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const journalRepo = new LaneRunJournalAdapter({ stateDir: tempDir });
    const runId = "run-01ARZ3NDEKTSV4RRFFQ69G5FC1";
    await workOrderRepo.saveWorkOrder(workOrder("wo-1"));
    expect((await runsRepo.create(runRecord(runId, "wo-1"))).outcome).toBe("saved");
    await journalRepo.append(
      conductEntry(runId, "01ARZ3NDEKTSV4RRFFQ69G5FC2", "running", "2026-12-20T07:00:00.000Z"),
    );
    await journalRepo.append(
      conductEntry(runId, "01ARZ3NDEKTSV4RRFFQ69G5FC3", "collecting", "2026-12-20T07:10:00.000Z"),
    );
    await journalRepo.append(
      stopIntentEntry(runId, "01ARZ3NDEKTSV4RRFFQ69G5FC4", "2026-12-20T07:20:00.000Z"),
    );
    configureFleetApiRuntime({ stateDir: tempDir });

    const firstResult = await board().readWorkBoard({ nowIso: NOW });
    expect(firstResult.outcome).toBe("read");
    if (firstResult.outcome !== "read") {
      return;
    }
    expect(readingOf(firstResult.board, "runs").status).toBe("read");
    const card = firstResult.board.lanes.find((lane) => lane.workOrderIds.includes("wo-1"));
    expect(card?.stepText ?? "").toContain("collecting");

    const emptyRunId = "run-01ARZ3NDEKTSV4RRFFQ69G5FC5";
    await workOrderRepo.saveWorkOrder(workOrder("wo-2"));
    expect((await runsRepo.create(runRecord(emptyRunId, "wo-2"))).outcome).toBe("saved");

    const secondResult = await board().readWorkBoard({ nowIso: NOW });
    expect(secondResult.outcome).toBe("read");
    if (secondResult.outcome !== "read") {
      return;
    }
    expect(readingOf(secondResult.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
  });

  it("a malformed run journal reads as a not-read source without any run and stays in place", async () => {
    const file = join(tempDir, "run-journal.json");
    writeFileSync(file, "{ not json");
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const reading = readingOf(result.board, "runs");
    expect(reading.status).toBe("not-read");
    expect(reading.reason).toBe("quarantined");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(tempDir)).toEqual(["run-journal.json"]);
  });

  it("a missing run journal without any run reads as read and creates no file", async () => {
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs").status).toBe("read");
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("marks runs not-read unavailable when readRunStates hangs past the board journal deadline", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const runId = "run-01ARZ3NDEKTSV4RRFFQ69G5FAV";
    await workOrderRepo.saveWorkOrder(workOrder("wo-1"));
    expect((await runsRepo.create(runRecord(runId, "wo-1"))).outcome).toBe("saved");
    // The board reads the journal once per pass, in one bulk read over the
    // run ids (the adapter's `readRunStates`); that read never answers and
    // fails long after the deadline.
    const reading = deferred();
    const late = lateFailure();
    vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates").mockImplementation(async () => {
      reading.resolve();
      await late.promise;
      return new Map<string, LaneRunJournalStateSummary>();
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await reading.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    // The runs are not read at all: the pass says so instead of stalling.
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    // The other sources still answer.
    expect(readingOf(result.board, "plans").status).toBe("read");
    // A read that fails after the deadline leaves nothing behind.
    late.reject(new Error("the journal read failed after the deadline"));
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("marks runs not-read unavailable when readRunStates hangs with no runs", async () => {
    // No run at all: the board still reads the journal once per pass, in one
    // bulk read over the run ids, and that read never answers.
    const reading = deferred();
    const never = deferred();
    vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates").mockImplementation(async () => {
      reading.resolve();
      await never.promise;
      return new Map<string, LaneRunJournalStateSummary>();
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await reading.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    expect(readingOf(result.board, "plans").status).toBe("read");
  });

  it("reads runs and clears the deadline timer when readRunStates finishes just before the deadline", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const journalRepo = new LaneRunJournalAdapter({ stateDir: tempDir });
    const runId = "run-01ARZ3NDEKTSV4RRFFQ69G5FAV";
    await workOrderRepo.saveWorkOrder(workOrder("wo-1"));
    expect((await runsRepo.create(runRecord(runId, "wo-1"))).outcome).toBe("saved");
    await journalRepo.append(
      conductEntry(runId, "01ARZ3NDEKTSV4RRFFQ69G5FA1", "running", "2026-12-20T07:00:00.000Z"),
    );
    // The bulk read over the run ids answers one millisecond before the
    // deadline.
    const reading = deferred();
    const release = deferred();
    vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates").mockImplementation(async () => {
      reading.resolve();
      await release.promise;
      return runStateMap([runId], "running");
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await reading.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS - 1);
    release.resolve();
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: NOW,
      status: "read",
    });
    // The deadline timer is cleared with the read: nothing is left pending.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks runs not-read unavailable when the run list hangs past the board journal deadline", async () => {
    const listing = deferred();
    const never = deferred();
    vi.spyOn(LaneRunRepositoryAdapter.prototype, "list").mockImplementation(async () => {
      listing.resolve();
      await never.promise;
      return [];
    });
    const readRunStates = vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates");
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await listing.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    expect(readingOf(result.board, "plans").status).toBe("read");
    expect(readRunStates).not.toHaveBeenCalled();
  });

  it("the run list and the journal read share one deadline", async () => {
    const runId = "run-01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const listing = deferred();
    const releaseList = deferred();
    vi.spyOn(LaneRunRepositoryAdapter.prototype, "list").mockImplementation(async () => {
      listing.resolve();
      await releaseList.promise;
      return [runRecord(runId, "wo-1")];
    });
    const journalReading = deferred();
    const never = deferred();
    const readRunStates = vi
      .spyOn(LaneRunJournalAdapter.prototype, "readRunStates")
      .mockImplementation(async () => {
        journalReading.resolve();
        await never.promise;
        return new Map<string, LaneRunJournalStateSummary>();
      });
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    let settled = false;
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await listing.promise;
    // The run list answers one second before the limit.
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS - 1_000);
    releaseList.resolve();
    await journalReading.promise;
    await vi.advanceTimersByTimeAsync(999);
    await Promise.resolve();
    expect(settled).toBe(false);
    // The journal never answers; the shared deadline ends the read at the limit.
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readRunStates).toHaveBeenCalledTimes(1);
    expect(readRunStates.mock.calls[0]![0]).toEqual([runId]);
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    expect(readingOf(result.board, "plans").status).toBe("read");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a run list that fails after the deadline changes nothing and leaves no timer", async () => {
    const listing = deferred();
    const late = lateFailure();
    vi.spyOn(LaneRunRepositoryAdapter.prototype, "list").mockImplementation(async () => {
      listing.resolve();
      await late.promise;
      return [];
    });
    const readRunStates = vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates");
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await listing.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    expect(readRunStates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // The list fails only after the pass already answered: nothing changes and
    // the late failure is handled.
    late.reject(new Error("the run list failed after the deadline"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a run list that resolves after the deadline changes nothing and leaves no timer", async () => {
    const listing = deferred();
    const release = deferred();
    vi.spyOn(LaneRunRepositoryAdapter.prototype, "list").mockImplementation(async () => {
      listing.resolve();
      await release.promise;
      return [];
    });
    const readRunStates = vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates");
    configureFleetApiRuntime({ stateDir: tempDir });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = board().readWorkBoard({ nowIso: NOW });
    await listing.promise;
    await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
    const result = await pending;
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    expect(readingOf(result.board, "runs")).toEqual({
      source: "runs",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    });
    expect(readRunStates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // The list answers only after the pass already answered: nothing changes
    // and the late answer leaves no unhandled rejection.
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a run list that answers after the deadline starts no journal read", async () => {
    const runId = "run-01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const listing = deferred();
    const release = deferred();
    vi.spyOn(LaneRunRepositoryAdapter.prototype, "list").mockImplementation(async () => {
      listing.resolve();
      await release.promise;
      return [runRecord(runId, "wo-1")];
    });
    const readRunStates = vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates");
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      configureFleetApiRuntime({ stateDir: tempDir });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = board().readWorkBoard({ nowIso: NOW });
      await listing.promise;
      await vi.advanceTimersByTimeAsync(BOARD_RUN_JOURNAL_READ_TIMEOUT_MS);
      const result = await pending;
      expect(result.outcome).toBe("read");
      if (result.outcome !== "read") {
        return;
      }
      // The pass has failed closed: the runs source reads as unavailable.
      expect(readingOf(result.board, "runs")).toEqual({
        source: "runs",
        repository: null,
        readAtIso: null,
        status: "not-read",
        reason: "unavailable",
      });
      // The run list answers only after the pass already answered: the
      // journal read is never started for that dead pass.
      release.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRunStates).not.toHaveBeenCalled();
      // The late answer leaves no unhandled rejection behind.
      expect(unhandled).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("two concurrent board reads keep their own run state map", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const runIds = [
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ];
    for (const [index, runId] of runIds.entries()) {
      await workOrderRepo.saveWorkOrder(workOrder(`wo-${index + 1}`));
      expect((await runsRepo.create(runRecord(runId, `wo-${index + 1}`))).outcome).toBe("saved");
    }
    // Each read's journal read waits for the test, so the second read's map
    // lands while the first read is still resolving its per-run projections.
    const firstReading = deferred();
    const secondReading = deferred();
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    let journalReads = 0;
    vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates").mockImplementation(async () => {
      journalReads += 1;
      if (journalReads === 1) {
        firstReading.resolve();
        await releaseFirst.promise;
        return runStateMap(runIds, "running");
      }
      secondReading.resolve();
      await releaseSecond.promise;
      return runStateMap(runIds, "collecting");
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    const first = board().readWorkBoard({ nowIso: NOW });
    await firstReading.promise;
    const second = board().readWorkBoard({ nowIso: NOW });
    await secondReading.promise;
    releaseFirst.resolve();
    releaseSecond.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.outcome).toBe("read");
    expect(secondResult.outcome).toBe("read");
    if (firstResult.outcome !== "read" || secondResult.outcome !== "read") {
      return;
    }
    expect(readingOf(firstResult.board, "runs").status).toBe("read");
    expect(readingOf(secondResult.board, "runs").status).toBe("read");
    // Each read projects the runs from the journal it read itself: the first
    // read keeps its own states, the second read keeps its own.
    for (const card of firstResult.board.lanes) {
      expect(card.stepText ?? "").toContain("running");
      expect(card.stepText ?? "").not.toContain("collecting");
    }
    for (const card of secondResult.board.lanes) {
      expect(card.stepText ?? "").toContain("collecting");
      expect(card.stepText ?? "").not.toContain("running");
    }
  });

  it("two concurrent lane reads keep their own run state map", async () => {
    const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir: tempDir });
    const runsRepo = new LaneRunRepositoryAdapter({ stateDir: tempDir });
    const runIds = [
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "run-01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ];
    for (const [index, runId] of runIds.entries()) {
      await workOrderRepo.saveWorkOrder(workOrder(`wo-${index + 1}`));
      expect((await runsRepo.create(runRecord(runId, `wo-${index + 1}`))).outcome).toBe("saved");
    }
    // Each read's journal read waits for the test, so the second read's map
    // lands while the first read is still resolving its per-run projections.
    const firstReading = deferred();
    const secondReading = deferred();
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    let journalReads = 0;
    vi.spyOn(LaneRunJournalAdapter.prototype, "readRunStates").mockImplementation(async () => {
      journalReads += 1;
      if (journalReads === 1) {
        firstReading.resolve();
        await releaseFirst.promise;
        return runStateMap(runIds, "running");
      }
      secondReading.resolve();
      await releaseSecond.promise;
      return runStateMap(runIds, "collecting");
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    const first = lane().readBoardLane({ ref: "wo:wo-1", nowIso: NOW });
    await firstReading.promise;
    const second = lane().readBoardLane({ ref: "wo:wo-1", nowIso: NOW });
    await secondReading.promise;
    releaseFirst.resolve();
    releaseSecond.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.outcome).toBe("read");
    expect(secondResult.outcome).toBe("read");
    if (firstResult.outcome !== "read" || secondResult.outcome !== "read") {
      return;
    }
    expect(firstResult.boardLane.sources.find((entry) => entry.source === "runs")?.status).toBe("read");
    expect(secondResult.boardLane.sources.find((entry) => entry.source === "runs")?.status).toBe("read");
    // Each read projects the runs from the journal it read itself: the first
    // read keeps its own states, the second read keeps its own.
    expect(firstResult.boardLane.card.stepText ?? "").toContain("running");
    expect(firstResult.boardLane.card.stepText ?? "").not.toContain("collecting");
    expect(secondResult.boardLane.card.stepText ?? "").toContain("collecting");
    expect(secondResult.boardLane.card.stepText ?? "").not.toContain("running");
  });

  describe("every refused forge-observations store reads as a not-read source in place", () => {
    /**
     * Each case writes one hostile `forge-observations.json`, reads the board
     * over it and asserts the typed refusal reaches the board as a `not-read`
     * source and the file is left exactly as written. The store adapters
     * decode the file with their own closed checks; the board adds no second
     * reader, so a refusal at the store is the board's only possible answer.
     */
    const CASES: ReadonlyArray<{ name: string; bytes: () => Buffer | string }> = [
      {
        // Bounded bytes: refused before it is parsed. The document is valid
        // JSON over the bound, so the byte cap is the only reason it can be
        // refused: under the cap the same document parses and validates.
        name: "an over-the-bound file is refused",
        bytes: () =>
          `${JSON.stringify([forgeObservationRecord()])}${" ".repeat(STORE_FILE_MAX_BYTES)}`,
      },
      {
        // Schema validation: text that does not parse.
        name: "text that does not parse is refused",
        bytes: () => "{ not json",
      },
      {
        // Schema validation: a missing field.
        name: "a record with a missing field is refused",
        bytes: () =>
          JSON.stringify([
            { ...forgeObservationRecord(), projectId: undefined },
          ]),
      },
      {
        // Schema validation: a null field.
        name: "a record with a null field is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), projectId: null }]),
      },
      {
        // Schema validation: a wrong type.
        name: "a record with a wrong-typed field is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), outcome: 7 }]),
      },
      {
        // Exact keys: an unknown key.
        name: "a record with an unknown key is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), unrelated: 1 }]),
      },
      {
        // Reserved keys.
        name: "a record with the reserved key __proto__ is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), ["__proto__"]: {} }]),
      },
      {
        // Reserved keys.
        name: "a record with the reserved key constructor is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), constructor: {} }]),
      },
      {
        // Reserved keys.
        name: "a record with the reserved key prototype is refused",
        bytes: () => JSON.stringify([{ ...forgeObservationRecord(), prototype: {} }]),
      },
      {
        // An array-like object where an array is declared.
        name: "an array-like object is refused",
        bytes: () =>
          JSON.stringify({
            0: forgeObservationRecord(),
            length: 1,
          }),
      },
    ];

    for (const { name, bytes } of CASES) {
      it(`a hostile forge-observations store: ${name}`, async () => {
        const file = join(tempDir, "forge-observations.json");
        const written = bytes();
        writeFileSync(file, written);
        const raw = readFileSync(file, "utf8");
        configureFleetApiRuntime({ stateDir: tempDir });
        const result = await board().readWorkBoard({ nowIso: NOW });
        expect(result.outcome).toBe("read");
        if (result.outcome !== "read") {
          return;
        }
        const readings = result.board.sources.filter(
          (entry) => entry.source === "forge-observation",
        );
        expect(readings).toHaveLength(1);
        expect(readings[0]!.status).toBe("not-read");
        expect(readings[0]!.reason).toBe("unavailable");
        expect(readFileSync(file, "utf8")).toBe(raw);
        expect(readdirSync(tempDir).filter((name) => name !== "forge-observations.json")).toEqual([]);
      });
    }
  });

  it("a valid forge-observations document under the byte cap is read", async () => {
    const file = join(tempDir, "forge-observations.json");
    writeFileSync(file, JSON.stringify([forgeObservationRecord()]));
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const readings = result.board.sources.filter((entry) => entry.source === "forge-observation");
    expect(readings).toHaveLength(1);
    expect(readings[0]!.status).toBe("read");
  });
});

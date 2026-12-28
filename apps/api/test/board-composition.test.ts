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
  ReadWorkBoardUseCase,
  ForgeObservationRepositoryAdapter,
  STORE_FILE_MAX_BYTES,
  WorkOrderRepositoryAdapter,
  type ChangeSignal,
  type ForgeObservationRecord,
  type LanePlanRecord,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
  type MergeRecordRecord,
  type WorkOrderRecord,
  type WorkBoard,
} from "@fleet/work-execution";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { configureWorkComposition, workComposition } from "../server/wiring/work/composition.js";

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

describe("read-only board composition", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-board-composition-"));
    configureFleetApiRuntime(null);
  });

  afterEach(() => {
    configureFleetApiRuntime(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  function board(): ReadWorkBoardUseCase {
    return workComposition().readWorkBoard;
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

  it("a configured composition reads lanes and a stored observation", async () => {
    await new LanePlanRepositoryAdapter({ stateDir: tempDir }).saveLanePlan(lanePlan());
    await new ForgeObservationRepositoryAdapter({ stateDir: tempDir }).saveObservation({
      observation: forgeObservation(),
    });
    configureFleetApiRuntime({ stateDir: tempDir });
    const result = await board().readWorkBoard({ nowIso: NOW });
    expect(result.outcome).toBe("read");
    if (result.outcome !== "read") {
      return;
    }
    const plans = readingOf(result.board, "plans");
    expect(plans.status).toBe("read");
    expect(result.board.lanes).toHaveLength(1);
    expect(result.board.lanes[0]!.projectId).toBe("proj-1");
    const observations = result.board.sources.filter(
      (entry) => entry.source === "forge-observation",
    );
    expect(observations).toEqual([
      {
        source: "forge-observation",
        repository: "acme/app",
        readAtIso: NOW,
        status: "read",
      },
    ]);
    // The stored observation reaches the board through its source reading;
    // the derived board carries it as a lane's pull-request status only when
    // a link names the lane, so the reading is the board-level fact here.
  });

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
    expect(listForRuns).toHaveBeenCalledTimes(1);
    expect(listForRuns.mock.calls[0]![0]).toEqual(runIds);
    expect(listForRun).not.toHaveBeenCalled();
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
        // Bounded bytes: refused before it is parsed.
        name: "an over-the-bound file is refused",
        bytes: () => Buffer.alloc(STORE_FILE_MAX_BYTES + 1, 0x20),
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
});

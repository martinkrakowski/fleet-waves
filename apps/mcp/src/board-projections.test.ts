// Allow-list projection tests for the work board and the board lane
// (MX5b-a): projectWorkBoard and projectBoardLane copy only the fields named
// in the work order, turn wrong-typed values into null (never coerce), leave
// malformed list entries out, cut each list at its limit and say so, and
// never let a dropped field — a file path, a summary, a host name — through.
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  MAX_BOARD_CARDS,
  MAX_CARD_PULL_REQUESTS,
  MAX_CARD_WORK_ORDER_IDS,
  MAX_CHAIN_STEPS,
  MAX_LANE_CHAINS,
  MAX_LANE_GUARDS,
  MAX_LANE_UNBLOCKS,
  MAX_SOURCES,
  MAX_TEXT_CHARS,
  projectBoardLane,
  projectWorkBoard,
  type BoardLaneProjection,
  type WorkBoardProjection,
} from "./board-projections.js";
import { MAX_RESULT_BYTES } from "./envelope.js";

/** Appears in every dropped field of the fixtures; no projection may carry it. */
const MARKER = "lane-plumbing-marker";
/** A file-path-shaped dropped value: no file path leaves through a tool. */
const PATH_MARKER = "/srv/secrets/brief-path.md";
const READ_AT = "2027-01-01T00:00:00.000Z";
const PLAN_REF = { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "lane-A" };
const HELD_REF = { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "lane-Z" };
const WO_REF = { kind: "work-order", projectId: "proj-1", workOrderId: "wo-77" };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const sourceReading = () => ({
  source: "forge-observation",
  repository: "repo-1",
  readAtIso: READ_AT,
  status: "read",
});
const notReadReading = () => ({
  source: "declarations",
  repository: null,
  readAtIso: null,
  status: "not-read",
  reason: "quarantined",
});
const READ_SOURCE = { source: "forge-observation", repository: "repo-1", status: "read", reason: null };
const NOT_READ_SOURCE = { source: "declarations", repository: null, status: "not-read", reason: "quarantined" };

/** A lane glance in the real form; only `ref`, `label` and `column` survive. */
function glance(ref: unknown, label: string, column: string): Record<string, unknown> {
  return {
    ref,
    label,
    column,
    step: MARKER,
    pr: { repository: "repo-1", number: 5, state: "open", asOfIso: READ_AT, stale: true },
    declared: { atIso: READ_AT, lapsed: true },
    waitingOn: { itemId: "oi-1", itemKind: "merge", subject: MARKER },
  };
}

/** The cleared-by shapes, one per kind; only the `kind` survives. */
function clearedBy(kind: string): Record<string, unknown> {
  if (kind === "done") return { kind, subject: HELD_REF };
  if (kind === "holder-ends") return { kind, lane: WO_REF, what: "package" };
  if (kind === "owner") return { kind, itemId: "oi-1" };
  if (kind === "release") return { kind, what: "project-slot" };
  if (kind === "record") return { kind, what: "brief-read" };
  if (kind === "edit") return { kind, what: "exclusive-order" };
  if (kind === "read") return { kind, source: "forge-observation" };
  return { kind, what: "cycle" };
}

function guard(subject: Record<string, unknown>, clearedByKind: string): Record<string, unknown> {
  return {
    reason: "package-occupied",
    state: "blocked",
    subject,
    clearedBy: clearedBy(clearedByKind),
    clearedByText: MARKER,
    sources: [sourceReading()],
    unreadBeside: [notReadReading()],
  };
}

/** One guard per subject kind: the lane text and the id come from the kind. */
const SUBJECT_GUARDS = [
  guard({ kind: "lane", lane: glance(HELD_REF, "lane-Z", "in-flight") }, "done"),
  guard({ kind: "package", name: "pkg-1", heldBy: glance(WO_REF, "lane-Q", "waiting") }, "holder-ends"),
  guard({ kind: "shared-file", path: PATH_MARKER, heldBy: glance(HELD_REF, "lane-Z", "in-flight") }, "holder-ends"),
  guard({ kind: "project-slots", projectId: "proj-1", held: 1, cap: 4 }, "release"),
  guard({ kind: "capacity", held: 2, budget: 8 }, "release"),
  guard({ kind: "seat", role: "implementer" }, "record"),
  guard({ kind: "brief", path: PATH_MARKER, sha256: "abc", readAtIso: READ_AT, lastFailedAtIso: null }, "record"),
  guard({ kind: "owner-item", itemId: "oi-1", itemKind: "merge", subject: MARKER, sinceIso: READ_AT }, "owner"),
  guard({ kind: "plan-decision", projectId: "proj-1", planId: "plan-1", decisionId: "dec-1" }, "edit"),
  guard({ kind: "plan", projectId: "proj-1", planId: "plan-1" }, "read"),
  guard({ kind: "cycle", path: [WO_REF, HELD_REF] }, "integrity"),
];
const SUBJECT_GUARD_PROJECTIONS = [
  { reason: "package-occupied", state: "blocked", clearedBy: "done", subject: { kind: "lane", lane: "proj-1/plan-1/lane-Z", id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "holder-ends", subject: { kind: "package", lane: "wo:wo-77", id: "pkg-1" } },
  // The `path` of a `shared-file` or `brief` subject never leaves.
  { reason: "package-occupied", state: "blocked", clearedBy: "holder-ends", subject: { kind: "shared-file", lane: "proj-1/plan-1/lane-Z", id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "release", subject: { kind: "project-slots", lane: null, id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "release", subject: { kind: "capacity", lane: null, id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "record", subject: { kind: "seat", lane: null, id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "record", subject: { kind: "brief", lane: null, id: null } },
  { reason: "package-occupied", state: "blocked", clearedBy: "owner", subject: { kind: "owner-item", lane: null, id: "oi-1" } },
  { reason: "package-occupied", state: "blocked", clearedBy: "edit", subject: { kind: "plan-decision", lane: null, id: "dec-1" } },
  { reason: "package-occupied", state: "blocked", clearedBy: "read", subject: { kind: "plan", lane: null, id: "plan-1" } },
  { reason: "package-occupied", state: "blocked", clearedBy: "integrity", subject: { kind: "cycle", lane: null, id: null } },
];

const LANE_GUARD_INPUT = guard({ kind: "lane", lane: glance(HELD_REF, "lane-Z", "in-flight") }, "done");
const LANE_GUARD_PROJECTION = {
  reason: "package-occupied",
  state: "blocked",
  clearedBy: "done",
  subject: { kind: "lane", lane: "proj-1/plan-1/lane-Z", id: null },
};

/** One chain step in the real form; only the lane ref text survives. */
const chainStep = (ref: unknown) => ({
  lane: glance(ref, "lane-step", "waiting"),
  via: "package-occupied",
  ownerAction: false,
  otherBlockedDependencies: 0,
  note: MARKER,
});

/** One card in the real form of `BoardLaneCard`, marker in every dropped field. */
function laneCard(placement: string): Record<string, unknown> {
  return {
    key: "proj-1/plan-1/lane-A",
    ref: clone(PLAN_REF),
    label: "lane-A",
    projectId: "proj-1",
    planId: "plan-1",
    planStatus: "planned",
    tier: 1,
    scope: MARKER,
    packages: [MARKER],
    workOrderIds: ["wo-77"],
    started: true,
    placement,
    done: null,
    waitingOn: [{ origin: "owner-item", id: "oi-1", kind: "merge", subject: MARKER, sinceIso: READ_AT }],
    notRead: [sourceReading()],
    step: { kind: "run", runId: "run-1", state: "running", round: 1, parkReason: null, baseBranch: "main" },
    stepText: MARKER,
    seat: { role: "implementer", model: "model-x", source: "run" },
    round: 2,
    // A pull request title never leaves.
    pullRequests: [{ repository: "repo-1", number: 5, state: "open", source: "forge-observation", asOfIso: READ_AT, ciState: "success", title: MARKER, stale: false }],
    reviewCounts: { approve: 1, reject: 0 },
    badges: [{ kind: "attempt-running", attemptId: "att-1", seatRole: "implementer" }],
    waitsOn: [clone(LANE_GUARD_INPUT)],
    waitCounts: { blocked: 1, unknown: 0, clear: 1 },
    firstBlocker: clone(LANE_GUARD_INPUT),
    summary: MARKER,
  };
}

function laneCardProjection(placement: string) {
  return {
    ref: "proj-1/plan-1/lane-A",
    projectId: "proj-1",
    planId: "plan-1",
    label: "lane-A",
    placement,
    tier: 1,
    round: 2,
    step: "run",
    workOrderIds: ["wo-77"],
    pullRequests: [{ repository: "repo-1", number: 5, state: "open", ciState: "success", stale: false }],
    waitCounts: { blocked: 1, unknown: 0, clear: 1 },
    firstBlocker: clone(LANE_GUARD_PROJECTION),
  };
}

/** A small well-formed card, for the limit and size tests. */
function smallCard(index: number, placement = "queued"): Record<string, unknown> {
  return {
    key: `proj-1/plan-1/lane-${index}`,
    ref: { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: `lane-${index}` },
    label: `lane-${index}`,
    projectId: "proj-1",
    planId: "plan-1",
    placement,
    tier: 0,
    round: 0,
    workOrderIds: [],
    pullRequests: [],
    waitCounts: { blocked: 0, unknown: 0, clear: 0 },
    firstBlocker: null,
  };
}

const BOARD_READ = {
  outcome: "read",
  board: {
    schemaVersion: 2,
    readAtIso: READ_AT,
    policy: { maxConcurrentLanes: 4, note: MARKER },
    doneCutoffIso: "2026-12-25T00:00:00.000Z",
    sources: [sourceReading(), notReadReading()],
    complete: true,
    lanes: [
      laneCard("done"),
      laneCard("waiting"),
      laneCard("in-flight"),
      laneCard("queued"),
      laneCard("dropped"),
      laneCard("deferred"),
    ],
    columns: {
      done: {
        entries: [
          { kind: "lane", key: "proj-1/plan-1/lane-A" },
          { kind: "unlinked-merge", repository: "repo-1", number: 5, projectId: null, headSha: "abc123", mergedAtIso: READ_AT, firstSeenAtIso: READ_AT, merger: "fleet", badges: [MARKER] },
        ],
        hiddenByWindow: 2,
        notRead: [sourceReading()],
      },
      waiting: {
        entries: [{ kind: "lane", key: "proj-1/plan-1/lane-A" }, { kind: "owner", origin: "owner-item", id: "oi-1" }],
        notRead: [],
      },
      inFlight: { keys: ["proj-1/plan-1/lane-A"], notRead: [] },
      queued: { keys: ["proj-1/plan-1/lane-A"], notRead: [] },
    },
    ownerItems: [{ id: "oi-1", kind: "merge", subject: MARKER, sinceIso: READ_AT, note: PATH_MARKER }],
  },
};

const BOARD_PROJECTION = {
  outcome: "read",
  schemaVersion: 2,
  readAtIso: READ_AT,
  complete: true,
  sources: [READ_SOURCE, NOT_READ_SOURCE],
  columns: { done: 2, doneHidden: 2, waiting: 2, inFlight: 1, queued: 1 },
  cards: [laneCardProjection("waiting"), laneCardProjection("in-flight"), laneCardProjection("queued")],
  totalCards: 3,
  truncated: false,
};

function boardResult(overrides: Record<string, unknown>): unknown {
  return { outcome: "read", board: { ...clone(BOARD_READ.board), ...overrides } };
}

function readBoard(result: unknown): Extract<WorkBoardProjection, { outcome: "read" }> {
  const projected = projectWorkBoard(result);
  if (projected.outcome !== "read") {
    throw new Error(`expected a read, got ${projected.outcome}`);
  }
  return projected;
}

/** The single queued card of a one-lane board, as the projection sees it. */
function projectCard(card: unknown) {
  return readBoard(boardResult({ lanes: [card], sources: [] })).cards[0];
}

const LANE_READ = {
  outcome: "read",
  boardLane: {
    schemaVersion: 2,
    card: laneCard("queued"),
    lane: glance(PLAN_REF, "lane-A", "queued"),
    waits: {
      lane: glance(HELD_REF, "lane-Z", "in-flight"),
      verdict: "blocked",
      summary: MARKER,
      counts: { blocked: 11, unknown: 0, clear: 0 },
      firstBlocker: clone(LANE_GUARD_INPUT),
      guards: SUBJECT_GUARDS.map(clone),
      chains: [
        {
          lanes: [chainStep(HELD_REF), chainStep(WO_REF), MARKER],
          head: { kind: "blocked-by-resource", reason: "capacity", subject: { kind: "capacity", held: 2, budget: 8 } },
          length: 2,
          atLeast: false,
          note: MARKER,
        },
      ],
      sources: [sourceReading()],
      truncated: { nodeCap: false },
      tree: { lane: glance(HELD_REF, "lane-Z", "in-flight"), children: [{ guard: clone(LANE_GUARD_INPUT), node: null, stop: "expanded", note: MARKER }] },
    },
    noWaits: null,
    unblocks: [glance(WO_REF, "lane-Q", "waiting")],
    readAtIso: READ_AT,
    sources: [sourceReading(), notReadReading()],
  },
};

const LANE_PROJECTION = {
  outcome: "read",
  schemaVersion: 2,
  readAtIso: READ_AT,
  card: laneCardProjection("queued"),
  verdict: "blocked",
  noWaits: null,
  waitsOn: SUBJECT_GUARD_PROJECTIONS.map(clone),
  chains: [{ length: 2, atLeast: false, head: "blocked-by-resource", lanes: ["proj-1/plan-1/lane-Z", "wo:wo-77"] }],
  unblocks: [{ ref: "wo:wo-77", label: "lane-Q", column: "waiting" }],
  sources: [READ_SOURCE, NOT_READ_SOURCE],
  truncated: false,
};

function laneResult(viewOverrides: Record<string, unknown>, waitsOverrides?: Record<string, unknown>): unknown {
  const base = clone(LANE_READ.boardLane);
  const merged = { ...base, ...viewOverrides };
  const waits =
    "waits" in viewOverrides
      ? viewOverrides.waits
      : waitsOverrides === undefined
        ? base.waits
        : { ...base.waits, ...waitsOverrides };
  return { outcome: "read", boardLane: { ...merged, waits } };
}

function readLane(result: unknown): Extract<BoardLaneProjection, { outcome: "read" }> {
  const projected = projectBoardLane(result);
  if (projected.outcome !== "read") {
    throw new Error(`expected a read, got ${projected.outcome}`);
  }
  return projected;
}

describe("work board and board lane projections", () => {
  it("projects a board to exactly the listed fields", () => {
    expect(projectWorkBoard(clone(BOARD_READ))).toEqual(BOARD_PROJECTION);
  });

  it("counts the four columns and leaves done, dropped and deferred lanes out of the cards", () => {
    const projected = readBoard(clone(BOARD_READ));
    // `columns` is an object of counts, never the column records.
    expect(projected.columns).toEqual({ done: 2, doneHidden: 2, waiting: 2, inFlight: 1, queued: 1 });
    expect(projected.cards.map((card) => card.placement)).toEqual(["waiting", "in-flight", "queued"]);
    expect(projected.totalCards).toBe(3);
  });

  it("projects a lane to exactly the listed fields", () => {
    expect(projectBoardLane(clone(LANE_READ))).toEqual(LANE_PROJECTION);
  });

  it("projects a lane that waits for nothing", () => {
    const projected = readLane(laneResult({ waits: null, noWaits: "started", unblocks: [] }));
    expect(projected.verdict).toBeNull();
    expect(projected.noWaits).toBe("started");
    expect(projected.waitsOn).toEqual([]);
    expect(projected.chains).toEqual([]);
    expect(projected.truncated).toBe(false);
  });

  it("no dropped field appears anywhere in either result", () => {
    const text =
      JSON.stringify(projectWorkBoard(clone(BOARD_READ))) +
      JSON.stringify(projectBoardLane(clone(LANE_READ)));
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(PATH_MARKER);
    expect(text).not.toContain("/srv/");
  });

  it("keeps the code and the reason of a refusal", () => {
    const refusal = {
      outcome: "refused",
      code: "invalid-request",
      reason: "the request is not a plain record with only lane-read keys",
      candidates: [MARKER],
    };
    const kept = {
      outcome: "refused",
      code: "invalid-request",
      reason: "the request is not a plain record with only lane-read keys",
    };
    expect(projectWorkBoard(clone(refusal))).toEqual(kept);
    expect(projectBoardLane(clone(refusal))).toEqual(kept);
  });

  it("answers unknown for anything else", () => {
    const unknownAnswer = { outcome: "unknown", code: null, reason: null };
    const values = [
      null,
      undefined,
      42,
      "text",
      [],
      {},
      { outcome: "other" },
      { outcome: "read" },
      { outcome: "read", board: null },
      { outcome: "read", boardLane: null },
    ];
    for (const value of values) {
      expect(projectWorkBoard(value)).toEqual(unknownAnswer);
      expect(projectBoardLane(value)).toEqual(unknownAnswer);
    }
  });

  it("a wrong type becomes null or is left out", () => {
    // --- one card field at a time -----------------------------------------
    const goodProjection = projectCard(clone(smallCard(0)));
    const cardCases: ReadonlyArray<[string, unknown, string, unknown]> = [
      ["key", 42, "ref", null],
      ["projectId", true, "projectId", null],
      ["planId", 1, "planId", null],
      ["label", [], "label", null],
      ["tier", "1", "tier", null],
      ["tier", Number.POSITIVE_INFINITY, "tier", null],
      ["round", Number.NaN, "round", null],
      ["step", "run", "step", null],
      ["workOrderIds", "wo-77", "workOrderIds", []],
      ["workOrderIds", [42, "wo-77"], "workOrderIds", ["wo-77"]],
      ["pullRequests", {}, "pullRequests", []],
      ["pullRequests", ["pr"], "pullRequests", []],
      [
        "pullRequests",
        [{ repository: 5, number: "5", state: true, ciState: {}, stale: "no" }],
        "pullRequests",
        [{ repository: null, number: null, state: null, ciState: null, stale: null }],
      ],
      ["waitCounts", "yes", "waitCounts", null],
      [
        "waitCounts",
        { blocked: "1", unknown: Number.NaN, clear: Number.POSITIVE_INFINITY },
        "waitCounts",
        { blocked: null, unknown: null, clear: null },
      ],
      ["firstBlocker", "blocked", "firstBlocker", null],
      [
        "firstBlocker",
        { reason: 1, state: [], clearedBy: "done", subject: "lane", clearedByText: MARKER },
        "firstBlocker",
        { reason: null, state: null, clearedBy: null, subject: { kind: null, lane: null, id: null } },
      ],
      [
        "firstBlocker",
        guard({ kind: "package", name: 42, heldBy: null }, "holder-ends"),
        "firstBlocker",
        { reason: "package-occupied", state: "blocked", clearedBy: "holder-ends", subject: { kind: "package", lane: null, id: null } },
      ],
      [
        "firstBlocker",
        guard({ kind: "branch", projectId: "proj-1" }, "done"),
        "firstBlocker",
        { reason: "package-occupied", state: "blocked", clearedBy: "done", subject: { kind: "branch", lane: null, id: null } },
      ],
      // `ref` itself is dropped; a wrong type there must not leak through `key`.
      [
        "ref",
        { kind: "plan", projectId: 1, planId: "plan-1", laneId: "lane-A" },
        "ref",
        "proj-1/plan-1/lane-0",
      ],
    ];
    for (const [field, value, expectedField, expectedValue] of cardCases) {
      expect(projectCard({ ...clone(smallCard(0)), [field]: value })).toEqual({
        ...goodProjection,
        [expectedField]: expectedValue,
      });
    }

    // --- one board field at a time ----------------------------------------
    expect(readBoard(boardResult({ schemaVersion: "2" })).schemaVersion).toBeNull();
    expect(readBoard(boardResult({ readAtIso: 5 })).readAtIso).toBeNull();
    expect(readBoard(boardResult({ complete: "yes" })).complete).toBeNull();
    expect(readBoard(boardResult({ sources: "nope" })).sources).toEqual([]);
    expect(readBoard(boardResult({ sources: [42] })).sources).toEqual([]);
    expect(readBoard(boardResult({ sources: [42, sourceReading()] })).sources).toEqual([READ_SOURCE]);
    expect(readBoard(boardResult({ columns: [] })).columns).toEqual({
      done: 0,
      doneHidden: null,
      waiting: 0,
      inFlight: 0,
      queued: 0,
    });
    expect(
      readBoard(
        boardResult({
          columns: { done: { entries: "nope", hiddenByWindow: "2" }, waiting: 2, inFlight: {}, queued: null },
        }),
      ).columns,
    ).toEqual({ done: 0, doneHidden: null, waiting: 0, inFlight: 0, queued: 0 });
    expect(readBoard(boardResult({ lanes: {} })).cards).toEqual([]);
    expect(readBoard(boardResult({ lanes: {} })).totalCards).toBe(0);
    expect(readBoard(boardResult({ lanes: [42, smallCard(0)] })).cards).toEqual([projectCard(smallCard(0))]);

    // --- one lane-view field at a time ------------------------------------
    expect(readLane(laneResult({ schemaVersion: "2" })).schemaVersion).toBeNull();
    expect(readLane(laneResult({ readAtIso: 5 })).readAtIso).toBeNull();
    expect(readLane(laneResult({ card: "card" })).card).toBeNull();
    // A wrong-typed placement: the board's card filter never sees it as a
    // projected placement, so this goes through the lane's card.
    expect(readLane(laneResult({ card: { ...clone(smallCard(0)), placement: {} } })).card?.placement).toBeNull();
    expect(readLane(laneResult({ noWaits: 1 })).noWaits).toBeNull();
    expect(readLane(laneResult({ sources: "nope" })).sources).toEqual([]);
    expect(readLane(laneResult({ unblocks: "nope" })).unblocks).toEqual([]);
    expect(readLane(laneResult({ unblocks: [42, glance(WO_REF, "lane-Q", "waiting")] })).unblocks).toEqual([
      { ref: "wo:wo-77", label: "lane-Q", column: "waiting" },
    ]);
    expect(readLane(laneResult({ unblocks: [{ ref: { kind: "branch" }, label: 1, column: [] }] })).unblocks).toEqual([
      { ref: null, label: null, column: null },
    ]);

    // --- one waits field at a time -----------------------------------------
    expect(readLane(laneResult({}, { guards: "nope" })).waitsOn).toEqual([]);
    expect(readLane(laneResult({}, { guards: [42] })).waitsOn).toEqual([]);
    expect(readLane(laneResult({}, { verdict: 5 })).verdict).toBeNull();
    expect(readLane(laneResult({}, { chains: "nope" })).chains).toEqual([]);
    expect(readLane(laneResult({}, { chains: [42] })).chains).toEqual([]);
    expect(
      readLane(
        laneResult({}, {
          chains: [{ lanes: [{ lane: 5 }, chainStep(WO_REF), 42], head: "blocked-by-resource", length: "2", atLeast: 1 }],
        }),
      ).chains,
    ).toEqual([{ length: null, atLeast: null, head: null, lanes: [null, "wo:wo-77"] }]);
    expect(readLane(laneResult({}, { truncated: "yes" })).truncated).toBe(false);
    expect(readLane(laneResult({}, { truncated: { nodeCap: "yes" } })).truncated).toBe(false);
  });

  it("cuts each list at its limit and says so", () => {
    // Cards: read to 200, counted beyond, and flagged.
    const many = Array.from({ length: MAX_BOARD_CARDS + 1 }, (_, i) => smallCard(i));
    const overFull = readBoard(boardResult({ lanes: many, sources: [] }));
    expect(overFull.cards).toHaveLength(MAX_BOARD_CARDS);
    expect(overFull.totalCards).toBe(MAX_BOARD_CARDS + 1);
    expect(overFull.truncated).toBe(true);
    const exact = readBoard(boardResult({ lanes: many.slice(0, MAX_BOARD_CARDS), sources: [] }));
    expect(exact.cards).toHaveLength(MAX_BOARD_CARDS);
    expect(exact.totalCards).toBe(MAX_BOARD_CARDS);
    expect(exact.truncated).toBe(false);

    // Board sources.
    const manySources = (n: number) => Array.from({ length: n }, sourceReading);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(MAX_SOURCES + 1) })).sources).toHaveLength(MAX_SOURCES);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(MAX_SOURCES + 1) })).truncated).toBe(true);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(MAX_SOURCES) })).sources).toHaveLength(MAX_SOURCES);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(MAX_SOURCES) })).truncated).toBe(false);

    // A card's work order ids and pull requests.
    const overWorkOrders = { ...smallCard(0), workOrderIds: Array.from({ length: MAX_CARD_WORK_ORDER_IDS + 1 }, (_, i) => `wo-${i}`) };
    expect(projectCard(overWorkOrders).workOrderIds).toHaveLength(MAX_CARD_WORK_ORDER_IDS);
    expect(readBoard(boardResult({ lanes: [smallCard(0)], sources: [] })).truncated).toBe(false);
    expect(readBoard(boardResult({ lanes: [overWorkOrders], sources: [] })).truncated).toBe(true);
    const overPullRequests = {
      ...smallCard(0),
      pullRequests: Array.from({ length: MAX_CARD_PULL_REQUESTS + 1 }, (_, i) => ({ repository: "repo-1", number: i, state: "open", stale: false })),
    };
    expect(projectCard(overPullRequests).pullRequests).toHaveLength(MAX_CARD_PULL_REQUESTS);
    expect(readBoard(boardResult({ lanes: [overPullRequests], sources: [] })).truncated).toBe(true);

    // Lane guards.
    const manyGuards = (n: number) => ({ guards: Array.from({ length: n }, () => clone(LANE_GUARD_INPUT)), chains: [] });
    expect(readLane(laneResult({ sources: [] }, manyGuards(MAX_LANE_GUARDS + 1))).waitsOn).toHaveLength(MAX_LANE_GUARDS);
    expect(readLane(laneResult({ sources: [] }, manyGuards(MAX_LANE_GUARDS + 1))).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [] }, manyGuards(MAX_LANE_GUARDS))).waitsOn).toHaveLength(MAX_LANE_GUARDS);
    expect(readLane(laneResult({ sources: [] }, manyGuards(MAX_LANE_GUARDS))).truncated).toBe(false);

    // Chains, and the steps of one chain.
    const chainAt = (steps: number) => ({
      lanes: Array.from({ length: steps }, () => chainStep(HELD_REF)),
      head: { kind: "unchecked-only" },
      length: steps,
      atLeast: false,
    });
    const manyChains = (n: number) => ({ guards: [], chains: Array.from({ length: n }, () => chainAt(1)) });
    expect(readLane(laneResult({ sources: [] }, manyChains(MAX_LANE_CHAINS + 1))).chains).toHaveLength(MAX_LANE_CHAINS);
    expect(readLane(laneResult({ sources: [] }, manyChains(MAX_LANE_CHAINS + 1))).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(MAX_CHAIN_STEPS + 1)] })).chains[0]?.lanes).toHaveLength(MAX_CHAIN_STEPS);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(MAX_CHAIN_STEPS + 1)] })).truncated).toBe(true);

    // Unblocked lanes and lane sources.
    const manyUnblocks = {
      sources: [],
      unblocks: Array.from({ length: MAX_LANE_UNBLOCKS + 1 }, (_, i) => glance({ ...clone(WO_REF), workOrderId: `wo-${i}` }, "lane-Q", "waiting")),
    };
    expect(readLane(laneResult(manyUnblocks, { guards: [], chains: [] })).unblocks).toHaveLength(MAX_LANE_UNBLOCKS);
    expect(readLane(laneResult(manyUnblocks, { guards: [], chains: [] })).truncated).toBe(true);
    const overLaneSources = laneResult(
      { sources: manySources(MAX_SOURCES + 1), unblocks: [] },
      { guards: [], chains: [] },
    );
    expect(readLane(overLaneSources).sources).toHaveLength(MAX_SOURCES);
    expect(readLane(overLaneSources).truncated).toBe(true);

    // A node cap the domain already recorded is reported as-is.
    expect(
      readLane(laneResult({ sources: [], unblocks: [] }, { guards: [], chains: [], truncated: { nodeCap: true } })).truncated,
    ).toBe(true);
  });

  it("a string of 1,025 characters becomes null and one of 1,024 stays", () => {
    expect(MAX_TEXT_CHARS).toBe(1_024);
    expect(projectCard({ ...smallCard(0), label: "l".repeat(1_025) }).label).toBeNull();
    expect(projectCard({ ...smallCard(0), label: "l".repeat(1_024) }).label).toBe("l".repeat(1_024));
    // The same rule on a guard reason, a source and a board field.
    const longReason = (n: number) => laneResult({}, { guards: [{ ...clone(LANE_GUARD_INPUT), reason: "r".repeat(n) }] });
    expect(readLane(longReason(1_025)).waitsOn[0]?.reason).toBeNull();
    expect(readLane(longReason(1_024)).waitsOn[0]?.reason).toBe("r".repeat(1_024));
    expect(readBoard(boardResult({ sources: [{ ...sourceReading(), reason: "q".repeat(1_025) }] })).sources[0]?.reason).toBeNull();
    expect(readBoard(boardResult({ readAtIso: "t".repeat(1_025) })).readAtIso).toBeNull();
    expect(readBoard(boardResult({ readAtIso: "t".repeat(1_024) })).readAtIso).toBe("t".repeat(1_024));
  });

  it("200 cards stay below 256 KiB as printed text", () => {
    // Ids of 40 characters, one work order id and one pull request per card.
    const id = "l".repeat(40);
    const cards = Array.from({ length: MAX_BOARD_CARDS }, (_, i) => ({
      ...smallCard(i),
      key: `${String(i).padStart(3, "0")}-${"l".repeat(36)}`,
      label: id,
      ref: { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: id },
      workOrderIds: [`wo-${String(i).padStart(3, "0")}-${"w".repeat(30)}`],
      pullRequests: [{ repository: "repo-1", number: i, state: "open", ciState: "success", stale: false }],
      firstBlocker: clone(LANE_GUARD_INPUT),
    }));
    const projected = readBoard(boardResult({ lanes: cards, sources: [sourceReading()] }));
    expect(projected.cards).toHaveLength(MAX_BOARD_CARDS);
    expect(projected.truncated).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(projected, null, 2), "utf8")).toBeLessThan(MAX_RESULT_BYTES);
  });

  it("drops reserved keys from JSON.parse and reads an array-like object as an empty list", () => {
    // An own `__proto__` from JSON.parse must be dropped, and no result may
    // inherit from it; the object literal would lose the key, so the input
    // is built by parsing text.
    const parsedBoard: unknown = JSON.parse(
      `{"outcome":"read","board":{"schemaVersion":2,"readAtIso":"${READ_AT}","complete":true,"sources":[],"lanes":[${JSON.stringify(
        smallCard(0),
      ).replace(
        /^{/,
        `{"__proto__":{"leak":"${MARKER}"},"constructor":{"leak":"${MARKER}"},"prototype":"${MARKER}",`,
      )}],"columns":{"done":{"entries":[],"hiddenByWindow":0},"waiting":{"entries":[]},"inFlight":{"keys":[]},"queued":{"keys":[]}}}}`,
    );
    const projected = readBoard(parsedBoard);
    expect(projected.cards).toEqual([projectCard(smallCard(0))]);
    expect(JSON.stringify(projected)).not.toContain(MARKER);
    expect(Object.getPrototypeOf(projected.cards[0])).toBe(Object.prototype);

    // An array-like object where an array is declared reads as an empty list.
    expect(readBoard(boardResult({ lanes: { length: 3, "0": smallCard(0) } })).cards).toEqual([]);
    expect(readBoard(boardResult({ lanes: { length: 3, "0": smallCard(0) } })).totalCards).toBe(0);
    expect(
      readLane(laneResult({ unblocks: { length: 1, "0": glance(WO_REF, "lane-Q", "waiting") } })).unblocks,
    ).toEqual([]);
    expect(
      readLane(laneResult({}, { guards: { length: 1, "0": clone(LANE_GUARD_INPUT) } })).waitsOn,
    ).toEqual([]);
  });
});

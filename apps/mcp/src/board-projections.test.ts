// Allow-list projection tests for the work board and the board lane (MX5b-a).
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { projectBoardLane, projectWorkBoard, type BoardLaneProjection, type WorkBoardProjection } from "./board-projections.js";
import { MAX_RESULT_BYTES } from "./envelope.js";

/** Marker in dropped fields; no projection may carry it or the path marker. */
const M = "lane-plumbing-marker";
const P = "/srv/secrets/brief-path.md";
const AT = "2027-01-01T00:00:00.000Z";
const PLAN = { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "lane-A" };
const HELD = { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "lane-Z" };
const WO = { kind: "work-order", projectId: "proj-1", workOrderId: "wo-77" };
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function set(target: object, key: string, value: unknown): void {
  (target as Record<string, unknown>)[key] = value;
}

const reading = () => ({ source: "forge-observation", repository: "repo-1", readAtIso: M, status: "read" });
const notRead = () => ({
  source: "declarations", repository: null, readAtIso: M, status: "not-read", reason: "quarantined",
});
const SOURCE = { source: "forge-observation", repository: "repo-1", status: "read", reason: null };
const NOT_READ = { source: "declarations", repository: null, status: "not-read", reason: "quarantined" };

function glance(ref: unknown, label: string, column: string): Record<string, unknown> {
  return {
    ref, label, column, step: "run",
    pr: { repository: "repo-1", number: 5, state: "open", asOfIso: AT, stale: true },
    declared: { atIso: AT, lapsed: true },
    waitingOn: { itemId: "oi-1", itemKind: "merge", subject: M },
  };
}
function clearedBy(kind: string): Record<string, unknown> {
  if (kind === "done") return { kind, subject: HELD };
  if (kind === "holder-ends") return { kind, lane: WO, what: "package" };
  if (kind === "owner") return { kind, itemId: "oi-1" };
  if (kind === "read") return { kind, source: "forge-observation" };
  return { kind, what: kind === "edit" ? "exclusive-order" : kind === "record" ? "brief-read" : "cycle" };
}
function guard(subject: Record<string, unknown>, kind = "done"): Record<string, unknown> {
  return {
    reason: "package-occupied", state: "blocked", subject, clearedBy: clearedBy(kind),
    clearedByText: M, sources: [reading()], unreadBeside: ["plans", "attempts"],
  };
}
const LANE_GUARD = guard({ kind: "lane", lane: glance(HELD, "lane-Z", "in-flight") });
const GUARD_OUT = {
  reason: "package-occupied", state: "blocked", clearedBy: "done",
  subject: { kind: "lane", lane: "proj-1/plan-1/lane-Z", id: null },
};
const chainStep = (ref: unknown) => ({
  lane: glance(ref, "lane-step", "waiting"), via: "package-occupied", ownerAction: false,
  otherBlockedDependencies: 0, note: M,
});

/** One card in the real form of `BoardLaneCard`; every dropped string field carries M. */
function card(placement: string): Record<string, unknown> {
  return {
    key: "proj-1/plan-1/lane-A", ref: clone(PLAN), label: "lane-A", projectId: "proj-1", planId: "plan-1",
    planStatus: "planned", tier: 1, scope: M, packages: [M], workOrderIds: ["wo-77"], started: true,
    placement, done: null,
    waitingOn: [{ origin: "owner-item", id: "oi-1", kind: "merge", subject: M, sinceIso: AT }],
    notRead: [notRead()],
    step: { kind: "run", runId: "run-1", state: "running", round: 1, parkReason: null, baseBranch: "main" },
    stepText: M, seat: { role: "implementer", model: "model-x", source: "run" }, round: 2,
    pullRequests: [{
      repository: "repo-1", number: 5, state: "open", source: "forge-observation", asOfIso: AT,
      ciState: "passed", title: M, stale: false,
    }],
    reviewCounts: { headSha: M, result: "pass", blocker: 0, major: 1, minor: 2, nit: 3, readAtIso: AT },
    badges: [{ kind: "attempt-running", attemptId: M, seatRole: "implementer", model: "model-x", state: "running" }],
    waitsOn: [clone(LANE_GUARD)], waitCounts: { blocked: 1, unknown: 0, clear: 1 },
    firstBlocker: clone(LANE_GUARD), summary: M,
  };
}
function cardOut(placement: string) {
  return {
    ref: "proj-1/plan-1/lane-A", projectId: "proj-1", planId: "plan-1", label: "lane-A", placement,
    tier: 1, round: 2, step: "run", workOrderIds: ["wo-77"],
    pullRequests: [{ repository: "repo-1", number: 5, state: "open", ciState: "passed", stale: false }],
    waitCounts: { blocked: 1, unknown: 0, clear: 1 }, firstBlocker: clone(GUARD_OUT),
  };
}
const smallCard = (index: number, placement = "queued"): Record<string, unknown> => ({
  key: `proj-1/plan-1/lane-${index}`,
  ref: { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: `lane-${index}` },
  label: `lane-${index}`, projectId: "proj-1", planId: "plan-1", placement, tier: 0, round: 0,
  workOrderIds: [], pullRequests: [], waitCounts: { blocked: 0, unknown: 0, clear: 0 }, firstBlocker: null,
});

const BOARD_READ = {
  outcome: "read",
  board: {
    schemaVersion: 2, readAtIso: AT,
    policy: { forgeStaleMinutes: 15, declarationTtlMinutes: 90, doneWindowDays: 14 },
    doneCutoffIso: "2026-12-25T00:00:00.000Z", sources: [reading(), notRead()], complete: true,
    lanes: ["done", "waiting", "in-flight", "queued", "dropped", "deferred"].map(card),
    columns: {
      done: {
        entries: [
          { kind: "lane", key: "proj-1/plan-1/lane-A" },
          {
            kind: "unlinked-merge", repository: "repo-1", number: 5, projectId: null, headSha: "abc123",
            mergedAtIso: AT, firstSeenAtIso: AT, merger: "fleet",
            badges: [{ kind: "merge-integrity", repository: "repo-1", number: 5, readAtIso: M }],
          },
        ],
        hiddenByWindow: 2, notRead: [reading()],
      },
      waiting: { entries: [{ kind: "lane", key: "proj-1/plan-1/lane-A" }, { kind: "owner", origin: "owner-item", id: "oi-1" }], notRead: [] },
      inFlight: { keys: ["proj-1/plan-1/lane-A"], notRead: [] },
      queued: { keys: ["proj-1/plan-1/lane-A"], notRead: [] },
    },
    ownerItems: [{
      origin: "owner-item", id: "oi-1", projectId: "proj-1", kind: "merge", subject: P, sinceIso: AT,
      gating: true, gatesLanes: ["proj-1/plan-1/lane-A"], namesLanes: [], placement: "lane-reason", questionIds: [],
    }],
  },
};
const BOARD_OUT = {
  outcome: "read", schemaVersion: 2, readAtIso: AT, complete: true, sources: [SOURCE, NOT_READ],
  columns: { done: 2, doneHidden: 2, waiting: 2, inFlight: 1, queued: 1 },
  cards: [cardOut("waiting"), cardOut("in-flight"), cardOut("queued")], totalCards: 3, truncated: false,
};
const LANE_READ = {
  outcome: "read",
  boardLane: {
    schemaVersion: 2, card: card("queued"), lane: glance(PLAN, "lane-A", "queued"),
    waits: {
      lane: glance(HELD, "lane-Z", "in-flight"), verdict: "blocked", summary: M,
      counts: { blocked: 1, unknown: 0, clear: 0 }, firstBlocker: clone(LANE_GUARD), guards: [clone(LANE_GUARD)],
      chains: [{
        lanes: [chainStep(HELD), chainStep(WO), M],
        head: { kind: "blocked-by-resource", reason: "capacity", subject: { kind: "capacity", held: 2, budget: 8 }, note: M },
        length: 2, atLeast: false, note: M,
      }],
      sources: [reading()], truncated: { nodeCap: false },
      tree: { lane: glance(HELD, "lane-Z", "in-flight"), children: [{ guard: clone(LANE_GUARD), node: null, stop: "expanded", note: M }] },
    },
    noWaits: null, unblocks: [glance(WO, "lane-Q", "waiting")], readAtIso: AT,
    sources: [reading(), notRead()],
  },
};
const LANE_OUT = {
  outcome: "read", schemaVersion: 2, readAtIso: AT, card: cardOut("queued"), verdict: "blocked",
  noWaits: null, waitsOn: [GUARD_OUT],
  chains: [{ length: 2, atLeast: false, head: "blocked-by-resource", lanes: ["proj-1/plan-1/lane-Z", "wo:wo-77"] }],
  unblocks: [{ ref: "wo:wo-77", label: "lane-Q", column: "waiting" }],
  sources: [SOURCE, NOT_READ], truncated: false,
};

const boardResult = (overrides: Record<string, unknown>): unknown =>
  ({ outcome: "read", board: { ...clone(BOARD_READ.board), ...overrides } });
const laneResult = (view: Record<string, unknown>, waits?: Record<string, unknown>): unknown => {
  const base = clone(LANE_READ.boardLane);
  const merged = { ...base, ...view };
  return { outcome: "read", boardLane: { ...merged, waits: "waits" in view ? view.waits : waits === undefined ? base.waits : { ...base.waits, ...waits } } };
};
function readBoard(result: unknown): Extract<WorkBoardProjection, { outcome: "read" }> {
  const projected = projectWorkBoard(result);
  if (projected.outcome !== "read") throw new Error(`expected read, got ${projected.outcome}`);
  return projected;
}
function readLane(result: unknown): Extract<BoardLaneProjection, { outcome: "read" }> {
  const projected = projectBoardLane(result);
  if (projected.outcome !== "read") throw new Error(`expected read, got ${projected.outcome}`);
  return projected;
}
const projectCard = (value: unknown) => readBoard(boardResult({ lanes: [value], sources: [] })).cards[0];

/** The marker in one dropped field; the kept fields of the same record stay real. */
function markDropped(target: unknown, field: string, value: unknown = M): void {
  if (typeof target !== "object" || target === null) return;
  set(target as Record<string, unknown>, field, value);
}

/**
 * Every dropped value of a nested lane glance carries the marker; its ref text
 * stays real. The label and the column of an unblocks entry are kept, so this
 * never touches one.
 */
function markGlanceDropped(glance: unknown): void {
  markDropped(glance, "label");
  markDropped(glance, "column");
  markDropped(glance, "step");
  markDropped(glance, "pr", { repository: M, number: 5, state: M, asOfIso: M, stale: M });
  markDropped(glance, "declared", { atIso: M, lapsed: M });
  markDropped(glance, "waitingOn", { itemId: M, itemKind: M, subject: M });
}

/** The id a subject kind keeps; every other id of the subject is dropped. */
const KEPT_SUBJECT_IDS: Record<string, string> = {
  package: "name", "owner-item": "itemId", "plan-decision": "decisionId", plan: "planId",
};

/** Every dropped value of a wait subject carries the marker; its kept id stays real. */
function markSubjectDropped(subject: unknown): void {
  if (typeof subject !== "object" || subject === null) return;
  const value = subject as Record<string, unknown>;
  const kept = KEPT_SUBJECT_IDS[String(value.kind)];
  const ids = ["name", "itemId", "decisionId", "planId", "projectId", "itemKind", "subject", "sinceIso",
    "role", "held", "cap", "budget", "sha256", "readAtIso", "lastFailedAtIso"];
  for (const field of ids) {
    if (field !== kept) markDropped(value, field);
  }
  markDropped(value, "path", P);
  markGlanceDropped(value.lane);
  markGlanceDropped(value.heldBy);
}

/** Every dropped value of a wait guard carries the marker; its kept fields stay real. */
function markGuardDropped(guard: unknown): void {
  if (typeof guard !== "object" || guard === null) return;
  const value = guard as Record<string, unknown>;
  markDropped(value, "clearedByText");
  markDropped(value, "sources", [{ source: M, repository: M, readAtIso: M, status: M, reason: M }]);
  markDropped(value, "unreadBeside", [M]);
  const clearedBy = value.clearedBy;
  markDropped(clearedBy, "subject", { kind: "plan", projectId: M, planId: M, laneId: M });
  markDropped(clearedBy, "lane", { kind: "work-order", projectId: M, workOrderId: M });
  markDropped(clearedBy, "what");
  markDropped(clearedBy, "itemId");
  markDropped(clearedBy, "source");
  markSubjectDropped(value.subject);
}

/** Every dropped value of a pull request carries the marker; its kept fields stay real. */
function markPullRequestDropped(pr: unknown): void {
  markDropped(pr, "source");
  markDropped(pr, "asOfIso");
  markDropped(pr, "title");
}

/** Every dropped value of a wait chain carries the marker; its kept fields stay real. */
function markChainDropped(chain: unknown): void {
  if (typeof chain !== "object" || chain === null) return;
  const value = chain as Record<string, unknown>;
  markDropped(value, "note");
  const head = value.head;
  markDropped(head, "reason");
  markDropped(head, "subject", { marker: M });
  markDropped(head, "note");
  markDropped(head, "itemId");
  for (const step of value.lanes as unknown[]) {
    markDropped(step, "via");
    markDropped(step, "ownerAction");
    markDropped(step, "otherBlockedDependencies");
    markDropped(step, "note");
    markGlanceDropped((step as Record<string, unknown>).lane);
  }
}

/** Every dropped value of an unblocked lane carries the marker; its kept fields stay real. */
function markUnblockDropped(unblock: unknown): void {
  markDropped(unblock, "step");
  markDropped(unblock, "pr", { repository: M, number: 5, state: M, asOfIso: M, stale: M });
  markDropped(unblock, "declared", { atIso: M, lapsed: M });
  markDropped(unblock, "waitingOn", { itemId: M, itemKind: M, subject: M });
}

/** Every dropped value of a card carries the marker; its kept fields stay real. */
function markCardDropped(value: Record<string, unknown>): void {
  markDropped(value, "scope");
  markDropped(value, "packages", [M]);
  markDropped(value, "started");
  markDropped(value, "done", { marker: M });
  markDropped(value, "waitingOn", [{ marker: M }]);
  markDropped(value, "notRead", [{ marker: M }]);
  markDropped(value, "reviewCounts", { marker: M });
  markDropped(value, "waitsOn", [{ marker: M }]);
  markDropped(value, "summary");
  markDropped(value, "ref", { kind: "plan", projectId: M, planId: M, laneId: M });
  markDropped(value, "planStatus");
  markDropped(value, "step", { kind: "run", runId: M, state: M, round: M, parkReason: M, baseBranch: M });
  markDropped(value, "stepText");
  markDropped(value, "seat", { role: M, model: M, source: M });
  markDropped(value, "badges", [{ kind: M, note: M }]);
  for (const pr of value.pullRequests as Record<string, unknown>[]) markPullRequestDropped(pr);
  markGuardDropped(value.firstBlocker);
}

describe("work board and board lane projections", () => {
  it("projects a board to exactly the listed fields", () => {
    expect(projectWorkBoard(clone(BOARD_READ))).toEqual(BOARD_OUT);
  });

  it("counts the four columns and leaves done, dropped and deferred lanes out of the cards", () => {
    const projected = readBoard(clone(BOARD_READ));
    expect(projected.columns).toEqual({ done: 2, doneHidden: 2, waiting: 2, inFlight: 1, queued: 1 });
    expect(projected.cards.map((entry) => entry.placement)).toEqual(["waiting", "in-flight", "queued"]);
    expect(projected.totalCards).toBe(3);
  });

  it("projects a lane to exactly the listed fields", () => {
    expect(projectBoardLane(clone(LANE_READ))).toEqual(LANE_OUT);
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
    const boardInput = clone(BOARD_READ);
    set(boardInput.board, "policy", { marker: M });
    set(boardInput.board, "doneCutoffIso", M);
    set(boardInput.board, "ownerItems", [{ marker: M }]);
    for (const lane of boardInput.board.lanes as Record<string, unknown>[]) markCardDropped(lane);
    for (const column of ["done", "waiting", "inFlight", "queued"]) {
      const value = (boardInput.board.columns as Record<string, unknown>)[column] as Record<string, unknown>;
      set(value, "entries", [{ marker: M }]);
      set(value, "keys", [M]);
      set(value, "notRead", [{ marker: M }]);
    }
    const laneInput = clone(LANE_READ);
    set(laneInput.boardLane, "lane", { marker: M });
    markCardDropped(laneInput.boardLane.card);
    const waits = laneInput.boardLane.waits as unknown as Record<string, unknown>;
    set(waits, "lane", { marker: M });
    set(waits, "summary", M);
    set(waits, "counts", { blocked: M, unknown: M, clear: M });
    set(waits, "sources", [{ marker: M }]);
    set(waits, "tree", { marker: M });
    markGuardDropped(waits.firstBlocker);
    for (const guard of waits.guards as Record<string, unknown>[]) {
      // A file-path subject stands in here: its path must never appear either.
      set(guard, "subject", { kind: "shared-file", path: P, heldBy: glance(HELD, "lane-Z", "in-flight") });
      markGuardDropped(guard);
    }
    for (const chain of waits.chains as Record<string, unknown>[]) markChainDropped(chain);
    for (const unblock of laneInput.boardLane.unblocks as Record<string, unknown>[]) markUnblockDropped(unblock);
    const text = JSON.stringify(projectWorkBoard(boardInput)) + JSON.stringify(projectBoardLane(laneInput));
    expect(text).not.toContain(M);
    expect(text).not.toContain(P);
    expect(text).not.toContain("/srv/");
  });

  it("projects each subject kind to its lane and id and drops its path", () => {
    const subjects: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{ kind: "lane", lane: glance(HELD, "lane-Z", "in-flight") }, { kind: "lane", lane: "proj-1/plan-1/lane-Z", id: null }, "done"],
      [{ kind: "package", name: "pkg-1", heldBy: glance(WO, "lane-Q", "waiting"), lane: glance(PLAN, "lane-A", "queued") }, { kind: "package", lane: "wo:wo-77", id: "pkg-1" }, "holder-ends"],
      [{ kind: "shared-file", path: P, heldBy: glance(HELD, "lane-Z", "in-flight") }, { kind: "shared-file", lane: "proj-1/plan-1/lane-Z", id: null }, "holder-ends"],
      [{ kind: "project-slots", projectId: "proj-1", held: 1, cap: 4 }, { kind: "project-slots", lane: null, id: null }, "release"],
      [{ kind: "capacity", held: 2, budget: 8 }, { kind: "capacity", lane: null, id: null }, "release"],
      [{ kind: "seat", role: "implementer" }, { kind: "seat", lane: null, id: null }, "record"],
      [{ kind: "brief", path: P, sha256: "abc", readAtIso: AT, lastFailedAtIso: null }, { kind: "brief", lane: null, id: null }, "record"],
      [{ kind: "owner-item", itemId: "oi-1", itemKind: "merge", subject: M, sinceIso: AT }, { kind: "owner-item", lane: null, id: "oi-1" }, "owner"],
      [{ kind: "plan-decision", projectId: "proj-1", planId: "plan-1", decisionId: "dec-1" }, { kind: "plan-decision", lane: null, id: "dec-1" }, "edit"],
      [{ kind: "plan", projectId: "proj-1", planId: "plan-1" }, { kind: "plan", lane: null, id: "plan-1" }, "read"],
      [{ kind: "cycle", path: [WO, HELD] }, { kind: "cycle", lane: null, id: null }, "integrity"],
    ];
    for (const [subject, expected, kind] of subjects) {
      expect(projectCard({ ...clone(smallCard(0)), firstBlocker: guard(subject, kind) }).firstBlocker?.subject).toEqual(expected);
    }
  });

  it("refuses a lane ref whose ids could name a path", () => {
    const unusable: unknown[] = [
      { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "/srv/secrets" },
      { kind: "plan", projectId: "proj/../etc", planId: "plan-1", laneId: "lane-A" },
      { kind: "plan", projectId: "proj-1", planId: "plan 1", laneId: "lane-A" },
      { kind: "plan", projectId: "proj-1", planId: "plan-1", laneId: "lane..A" },
      { kind: "plan", projectId: "proj-1", planId: "plan-1" },
      { kind: "work-order", projectId: "proj-1", workOrderId: "wo/77" },
      { kind: "work-order", projectId: "proj-1", workOrderId: "../wo-77" },
      { kind: "work-order", workOrderId: "wo-77" },
      { kind: "work-order", projectId: "", workOrderId: "wo-77" },
    ];
    for (const ref of unusable) {
      const subject = { kind: "lane", lane: glance(ref, "lane-Z", "in-flight") };
      expect(projectCard({ ...clone(smallCard(0)), firstBlocker: guard(subject) }).firstBlocker?.subject.lane).toBeNull();
      expect(readLane(laneResult({ unblocks: [glance(ref, "lane-Q", "waiting")] })).unblocks[0]?.ref).toBeNull();
    }
    // A work-order id may carry dots, as a work-order id of the domain does.
    const dotted = { kind: "work-order", projectId: "proj-1", workOrderId: "wo.1..2" };
    expect(readLane(laneResult({ unblocks: [glance(dotted, "lane-Q", "waiting")] })).unblocks[0]?.ref).toBe("wo:wo.1..2");
  });

  it("keeps the code and the reason of a refusal", () => {
    const refusal = { outcome: "refused", code: "invalid-request", reason: "the request is not a plain record", candidates: [M] };
    const kept = { outcome: "refused", code: "invalid-request", reason: "the request is not a plain record" };
    expect(projectWorkBoard(clone(refusal))).toEqual(kept);
    expect(projectBoardLane(clone(refusal))).toEqual(kept);
    for (const project of [projectWorkBoard, projectBoardLane]) {
      expect(project({ outcome: "refused", code: 42, reason: [] })).toEqual({ outcome: "refused", code: null, reason: null });
    }
  });

  it("keeps only a refusal code of the route that refused", () => {
    const boardCodes = ["invalid-request", "clock", "invalid-policy", "unreadable-facts"];
    const laneCodes = ["invalid-request", "malformed-ref", "short-label-ref", "ambiguous-ref", "invalid-board"];
    for (const code of boardCodes) {
      expect(projectWorkBoard({ outcome: "refused", code, reason: "text" })).toEqual({ outcome: "refused", code, reason: "text" });
    }
    for (const code of laneCodes) {
      expect(projectBoardLane({ outcome: "refused", code, reason: "text" })).toEqual({ outcome: "refused", code, reason: "text" });
    }
    // A code of the other route, an unknown token and a path are never echoed.
    const foreign = ["not-a-code", P, 42];
    for (const code of [...laneCodes.filter((code) => code !== "invalid-request"), ...foreign]) {
      expect(projectWorkBoard({ outcome: "refused", code, reason: "text" })).toEqual({ outcome: "refused", code: null, reason: "text" });
    }
    for (const code of [...boardCodes.filter((code) => code !== "invalid-request"), ...foreign]) {
      expect(projectBoardLane({ outcome: "refused", code, reason: "text" })).toEqual({ outcome: "refused", code: null, reason: "text" });
    }
  });

  it("answers unknown for anything else", () => {
    const unknown = { outcome: "unknown", code: null, reason: null };
    for (const value of [null, undefined, 42, "text", [], {}, { outcome: "other" }, { outcome: "read" },
      { outcome: "read", board: null }, { outcome: "read", boardLane: null }]) {
      expect(projectWorkBoard(value)).toEqual(unknown);
      expect(projectBoardLane(value)).toEqual(unknown);
    }
  });

  it("a wrong type becomes null or is left out", () => {
    const good = projectCard(clone(smallCard(0)));
    const cardCases: [string, unknown, string, unknown][] = [
      ["key", 42, "ref", null], ["projectId", true, "projectId", null], ["planId", 1, "planId", null],
      ["label", [], "label", null], ["tier", "1", "tier", null],
      ["tier", -1.5, "tier", null], ["tier", 1.5, "tier", null], ["tier", 3, "tier", null],
      ["round", -1, "round", null], ["round", 1.5, "round", null], ["round", Number.NaN, "round", null],
      ["step", "run", "step", null], ["workOrderIds", "wo", "workOrderIds", []],
      ["workOrderIds", [42, "wo"], "workOrderIds", ["wo"]], ["pullRequests", {}, "pullRequests", []],
      ["pullRequests", ["pr"], "pullRequests", []],
      ["pullRequests", [{ repository: 5, number: "5", state: true, ciState: {}, stale: "no" }],
        "pullRequests", [{ repository: null, number: null, state: null, ciState: null, stale: null }]],
      ["pullRequests", [{ repository: "r", number: -1.5, state: "bad", ciState: P, stale: true }],
        "pullRequests", [{ repository: "r", number: null, state: null, ciState: null, stale: true }]],
      ["waitCounts", "yes", "waitCounts", null],
      ["waitCounts", { blocked: -1, unknown: 1.5, clear: "1" }, "waitCounts", { blocked: null, unknown: null, clear: null }],
      ["firstBlocker", "blocked", "firstBlocker", null],
      ["firstBlocker", { reason: 1, state: [], clearedBy: "done", subject: "lane" }, "firstBlocker",
        { reason: null, state: null, clearedBy: null, subject: { kind: null, lane: null, id: null } }],
      ["firstBlocker", { reason: P, state: P, clearedBy: { kind: P }, subject: { kind: P } }, "firstBlocker",
        { reason: null, state: null, clearedBy: null, subject: { kind: null, lane: null, id: null } }],
      ["firstBlocker", guard({ kind: "package", name: 42, heldBy: null }, "holder-ends"), "firstBlocker",
        { reason: "package-occupied", state: "blocked", clearedBy: "holder-ends", subject: { kind: "package", lane: null, id: null } }],
      ["firstBlocker", guard({ kind: "owner-item", itemId: 5 }, "owner"), "firstBlocker",
        { reason: "package-occupied", state: "blocked", clearedBy: "owner", subject: { kind: "owner-item", lane: null, id: null } }],
      ["ref", { kind: "plan", projectId: 1, planId: "plan-1", laneId: "lane-A" }, "ref", "proj-1/plan-1/lane-0"],
    ];
    for (const [field, value, expectedField, expectedValue] of cardCases) {
      expect(projectCard({ ...clone(smallCard(0)), [field]: value })).toEqual({ ...good, [expectedField]: expectedValue });
    }
    expect(readBoard(boardResult({ schemaVersion: "2" })).schemaVersion).toBeNull();
    expect(readBoard(boardResult({ schemaVersion: 1.5 })).schemaVersion).toBeNull();
    expect(readBoard(boardResult({ readAtIso: 5 })).readAtIso).toBeNull();
    expect(readBoard(boardResult({ complete: "yes" })).complete).toBeNull();
    expect(readBoard(boardResult({ sources: "nope" })).sources).toEqual([]);
    expect(readBoard(boardResult({ sources: [42] })).sources).toEqual([]);
    expect(readBoard(boardResult({ sources: [{ source: 42, repository: 1, status: true, reason: [] }] })).sources)
      .toEqual([{ source: null, repository: null, status: null, reason: null }]);
    expect(readBoard(boardResult({ sources: [{ source: "plans-and-more", repository: "repo-1", status: "maybe", reason: "because" }] })).sources)
      .toEqual([{ source: null, repository: "repo-1", status: null, reason: null }]);
    expect(readLane(laneResult({ sources: [{ source: {}, repository: [], status: 1, reason: false }] })).sources)
      .toEqual([{ source: null, repository: null, status: null, reason: null }]);
    expect(readBoard(boardResult({ columns: [] })).columns).toEqual({ done: 0, doneHidden: null, waiting: 0, inFlight: 0, queued: 0 });
    expect(readBoard(boardResult({ columns: { done: { entries: "nope", hiddenByWindow: -1 }, waiting: 2, inFlight: {}, queued: null } })).columns)
      .toEqual({ done: 0, doneHidden: null, waiting: 0, inFlight: 0, queued: 0 });
    expect(readBoard(boardResult({ lanes: {} })).cards).toEqual([]);
    expect(readBoard(boardResult({ lanes: [42, smallCard(0)] })).cards).toEqual([projectCard(smallCard(0))]);
    expect(readLane(laneResult({ schemaVersion: "2" })).schemaVersion).toBeNull();
    expect(readLane(laneResult({ readAtIso: 5 })).readAtIso).toBeNull();
    expect(readLane(laneResult({ card: "card" })).card).toBeNull();
    expect(readLane(laneResult({ card: { ...clone(smallCard(0)), placement: {} } })).card?.placement).toBeNull();
    expect(readLane(laneResult({ noWaits: 1 })).noWaits).toBeNull();
    expect(readLane(laneResult({ noWaits: P })).noWaits).toBeNull();
    expect(readLane(laneResult({ sources: "nope" })).sources).toEqual([]);
    expect(readLane(laneResult({ unblocks: "nope" })).unblocks).toEqual([]);
    expect(readLane(laneResult({ unblocks: [42, glance(WO, "lane-Q", "waiting")] })).unblocks)
      .toEqual([{ ref: "wo:wo-77", label: "lane-Q", column: "waiting" }]);
    expect(readLane(laneResult({ unblocks: [{ ref: { kind: "branch" }, label: 1, column: P }] })).unblocks)
      .toEqual([{ ref: null, label: null, column: null }]);
    expect(readLane(laneResult({}, { verdict: 5 })).verdict).toBeNull();
    expect(readLane(laneResult({}, { verdict: P })).verdict).toBeNull();
    expect(readLane(laneResult({}, { guards: "nope" })).waitsOn).toEqual([]);
    expect(readLane(laneResult({}, { guards: [42] })).waitsOn).toEqual([]);
    expect(readLane(laneResult({}, { chains: "nope" })).chains).toEqual([]);
    expect(readLane(laneResult({}, { chains: [42] })).chains).toEqual([]);
    expect(readLane(laneResult({}, {
      chains: [{ lanes: [{ lane: 5 }, chainStep(WO), 42], head: { kind: P }, length: 1.5, atLeast: 1 }],
    })).chains).toEqual([{ length: null, atLeast: null, head: null, lanes: [null, "wo:wo-77"] }]);
    expect(readLane(laneResult({}, { truncated: "yes" })).truncated).toBe(false);
    expect(readLane(laneResult({}, { truncated: { nodeCap: "yes" } })).truncated).toBe(false);
  });

  it("returns the key and the ids of a card only when they cannot name a path", () => {
    const card = (fields: Record<string, unknown>) => projectCard({ ...clone(smallCard(0)), ...fields });
    const bad = ["p/q/../../srv/secrets/x.md", "/srv/a/b", "p/../lane", "p/q", "p/q/r/s", "p/q/a b", "p/q/a\\b", "//", "", "wo:", "wo:a/b", "wo:/etc/x"];
    for (const key of bad) expect(card({ key }).ref).toBeNull();
    for (const key of ["proj-1/plan-1/lane-A", "wo:wo-77"]) expect(card({ key }).ref).toBe(key);
    for (const id of ["../x", "a/b", "a b", "a..b"]) {
      expect(card({ projectId: id }).projectId).toBeNull();
      expect(card({ planId: id }).planId).toBeNull();
    }
    expect(card({ workOrderIds: ["wo-1", "/srv/x", "a b", "wo-2"] }).workOrderIds).toEqual(["wo-1", "wo-2"]);
  });

  it("cuts each list at its limit and says so", () => {
    const many = Array.from({ length: 201 }, (_, i) => smallCard(i));
    const over = readBoard(boardResult({ lanes: many, sources: [] }));
    expect(over.cards).toHaveLength(200);
    expect(over.totalCards).toBe(201);
    expect(over.truncated).toBe(true);
    const exact = readBoard(boardResult({ lanes: many.slice(0, 200), sources: [] }));
    expect(exact.cards).toHaveLength(200);
    expect(exact.totalCards).toBe(200);
    expect(exact.truncated).toBe(false);
    const manySources = (n: number) => Array.from({ length: n }, reading);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(101) })).sources).toHaveLength(100);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(101) })).truncated).toBe(true);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(100) })).sources).toHaveLength(100);
    expect(readBoard(boardResult({ lanes: [], sources: manySources(100) })).truncated).toBe(false);
    const workOrders = (n: number) => Array.from({ length: n }, (_, i) => `wo-${i}`);
    expect(projectCard({ ...smallCard(0), workOrderIds: workOrders(21) }).workOrderIds).toHaveLength(20);
    expect(readBoard(boardResult({ lanes: [{ ...smallCard(0), workOrderIds: workOrders(21) }], sources: [] })).truncated).toBe(true);
    expect(readBoard(boardResult({ lanes: [{ ...smallCard(0), workOrderIds: workOrders(20) }], sources: [] })).truncated).toBe(false);
    const prs = (n: number) => Array.from({ length: n }, (_, i) => ({ repository: "repo-1", number: i + 1, state: "open", stale: false }));
    expect(projectCard({ ...smallCard(0), pullRequests: prs(11) }).pullRequests).toHaveLength(10);
    expect(readBoard(boardResult({ lanes: [{ ...smallCard(0), pullRequests: prs(11) }], sources: [] })).truncated).toBe(true);
    expect(readBoard(boardResult({ lanes: [{ ...smallCard(0), pullRequests: prs(10) }], sources: [] })).truncated).toBe(false);
    const guards = (n: number) => ({ guards: Array.from({ length: n }, () => clone(LANE_GUARD)), chains: [] });
    expect(readLane(laneResult({ sources: [] }, guards(101))).waitsOn).toHaveLength(100);
    expect(readLane(laneResult({ sources: [] }, guards(101))).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [] }, guards(100))).waitsOn).toHaveLength(100);
    expect(readLane(laneResult({ sources: [] }, guards(100))).truncated).toBe(false);
    const chainAt = (steps: number) => ({ lanes: Array.from({ length: steps }, () => chainStep(HELD)), head: { kind: "unchecked-only" }, length: steps, atLeast: false });
    const chains = (n: number) => ({ guards: [], chains: Array.from({ length: n }, () => chainAt(1)) });
    expect(readLane(laneResult({ sources: [] }, chains(21))).chains).toHaveLength(20);
    expect(readLane(laneResult({ sources: [] }, chains(21))).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [] }, chains(20))).chains).toHaveLength(20);
    expect(readLane(laneResult({ sources: [] }, chains(20))).truncated).toBe(false);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(51)] })).chains[0]?.lanes).toHaveLength(50);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(51)] })).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(50)] })).chains[0]?.lanes).toHaveLength(50);
    expect(readLane(laneResult({ sources: [] }, { guards: [], chains: [chainAt(50)] })).truncated).toBe(false);
    const unblocks = (n: number) => Array.from({ length: n }, (_, i) => glance({ ...clone(WO), workOrderId: `wo-${i}` }, "lane-Q", "waiting"));
    expect(readLane(laneResult({ sources: [], unblocks: unblocks(101) }, { guards: [], chains: [] })).unblocks).toHaveLength(100);
    expect(readLane(laneResult({ sources: [], unblocks: unblocks(101) }, { guards: [], chains: [] })).truncated).toBe(true);
    expect(readLane(laneResult({ sources: [], unblocks: unblocks(100) }, { guards: [], chains: [] })).unblocks).toHaveLength(100);
    expect(readLane(laneResult({ sources: [], unblocks: unblocks(100) }, { guards: [], chains: [] })).truncated).toBe(false);
    expect(readLane(laneResult({ sources: manySources(101), unblocks: [] }, { guards: [], chains: [] })).sources).toHaveLength(100);
    expect(readLane(laneResult({ sources: manySources(101), unblocks: [] }, { guards: [], chains: [] })).truncated).toBe(true);
    expect(readLane(laneResult({ sources: manySources(100), unblocks: [] }, { guards: [], chains: [] })).sources).toHaveLength(100);
    expect(readLane(laneResult({ sources: manySources(100), unblocks: [] }, { guards: [], chains: [] })).truncated).toBe(false);
    expect(readLane(laneResult({ sources: [], unblocks: [] }, { guards: [], chains: [], truncated: { nodeCap: true } })).truncated).toBe(true);
  });

  it("a string of 1,025 characters becomes null and one of 1,024 stays", () => {
    expect(projectCard({ ...smallCard(0), label: "l".repeat(1025) }).label).toBeNull();
    expect(projectCard({ ...smallCard(0), label: "l".repeat(1024) }).label).toBe("l".repeat(1024));
    expect(projectCard({ ...smallCard(0), projectId: "p".repeat(1025) }).projectId).toBeNull();
    expect(projectCard({ ...smallCard(0), projectId: "p".repeat(1024) }).projectId).toBe("p".repeat(1024));
    expect(readBoard(boardResult({ sources: [{ ...reading(), repository: "q".repeat(1025) }] })).sources[0]?.repository).toBeNull();
    expect(readBoard(boardResult({ readAtIso: "t".repeat(1025) })).readAtIso).toBeNull();
    expect(readBoard(boardResult({ readAtIso: "t".repeat(1024) })).readAtIso).toBe("t".repeat(1024));
  });

  it("200 cards stay below 256 KiB as printed text", () => {
    const cards = Array.from({ length: 200 }, (_, i) => ({
      ...smallCard(i),
      workOrderIds: [`wo-${String(i).padStart(3, "0")}-${"w".repeat(33)}`],
      pullRequests: [{ repository: "repo-1", number: i + 1, state: "open", ciState: "passed", stale: false }],
      firstBlocker: clone(LANE_GUARD),
    }));
    const projected = readBoard(boardResult({ lanes: cards, sources: [reading()] }));
    expect(projected.cards).toHaveLength(200);
    expect(projected.truncated).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(projected, null, 2), "utf8")).toBeLessThan(MAX_RESULT_BYTES);
    const longest = "l".repeat(1024);
    const heavy = Array.from({ length: 200 }, (_, i) => ({
      ...smallCard(i), label: longest, workOrderIds: [longest],
    }));
    const capped = readBoard(boardResult({ lanes: heavy, sources: [] }));
    expect(capped.truncated).toBe(true);
    expect(capped.totalCards).toBe(200);
    expect(capped.cards.length).toBeGreaterThan(0);
    expect(capped.cards.length).toBeLessThan(200);
    expect(Buffer.byteLength(JSON.stringify(capped, null, 2), "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });

  it("drops reserved keys from JSON.parse and reads an array-like object as an empty list", () => {
    const parsed: unknown = JSON.parse(
      `{"outcome":"read","board":{"schemaVersion":2,"readAtIso":"${AT}","complete":true,"sources":[],"lanes":[${JSON.stringify(smallCard(0)).replace(
        /^{/,
        `{"__proto__":{"leak":"${M}"},"constructor":{"leak":"${M}"},"prototype":"${M}",`,
      )}],"columns":{"done":{"entries":[],"hiddenByWindow":0},"waiting":{"entries":[]},"inFlight":{"keys":[]},"queued":{"keys":[]}}}}`,
    );
    const projected = readBoard(parsed);
    expect(projected.cards).toEqual([projectCard(smallCard(0))]);
    expect(JSON.stringify(projected)).not.toContain(M);
    expect(Object.getPrototypeOf(projected.cards[0])).toBe(Object.prototype);
    const arrayLike = { length: 3, "0": smallCard(0) };
    expect(readBoard(boardResult({ lanes: arrayLike })).cards).toEqual([]);
    expect(readBoard(boardResult({ lanes: arrayLike })).totalCards).toBe(0);
    expect(readLane(laneResult({ unblocks: arrayLike })).unblocks).toEqual([]);
    expect(readLane(laneResult({}, { guards: arrayLike })).waitsOn).toEqual([]);
  });
});

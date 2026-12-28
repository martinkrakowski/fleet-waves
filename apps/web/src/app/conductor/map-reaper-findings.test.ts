import { describe, expect, it } from "vitest";
import { parseReaperFindingsEnvelope } from "./map-reaper-findings";

const FINDING = {
  findingId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  kind: "leaked-slot",
  subject: "attempt-1",
  action: "repair",
  state: "open",
  sightings: 2,
  firstSightingIso: "2026-10-13T14:02:10.000Z",
  lastSightingIso: null,
  revision: 1,
};

const RESULT = {
  outcome: "listed",
  store: "readable",
  findings: [FINDING],
  total: 1,
  truncated: false,
};

const UNREADABLE = {
  outcome: "listed",
  store: "unreadable",
  findings: [],
  total: 0,
  truncated: false,
  reason: "malformed",
};

function envelope(result: unknown): unknown {
  return { operationId: "op-1", code: "OK", result };
}

function withFinding(finding: unknown): unknown {
  return envelope({ ...RESULT, findings: [FINDING, finding], total: 3, truncated: true });
}

function findingList(count: number): unknown {
  return envelope({
    ...RESULT,
    findings: Array.from({ length: count }, () => FINDING),
    total: count,
  });
}

function withoutKey(record: Record<string, unknown>, key: string): unknown {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

describe("parseReaperFindingsEnvelope", () => {
  it("returns the listed findings of a readable store", () => {
    expect(parseReaperFindingsEnvelope(envelope(RESULT))).toEqual({
      store: "readable",
      findings: [FINDING],
      total: 1,
      truncated: false,
    });
  });

  it.each([
    "orphan-session",
    "dead-attempt",
    "driverless-run",
    "leaked-slot",
    "stale-stop",
    "orphan-worktree",
    "stale-attention",
    "merged-worktree",
    "disk-pressure",
  ])("accepts the kind %s", (kind) => {
    const view = parseReaperFindingsEnvelope(withFinding({ ...FINDING, kind }));
    expect(view?.findings[1]?.kind).toBe(kind);
  });

  it.each(["report", "repair", "wait"])("accepts the action %s", (action) => {
    const view = parseReaperFindingsEnvelope(withFinding({ ...FINDING, action }));
    expect(view?.findings[1]?.action).toBe(action);
  });

  it.each<[string, unknown]>([
    ["an unknown kind", { ...FINDING, kind: "other" }],
    ["an unknown action", { ...FINDING, action: "delete" }],
    ["a state other than open", { ...FINDING, state: "closed" }],
    ["a missing key", withoutKey(FINDING, "revision")],
    ["an extra key", { ...FINDING, extra: 1 }],
    ["a reserved key", JSON.parse(`{"__proto__":1,${JSON.stringify(FINDING).slice(1)}`)],
    ["a constructor key", { ...FINDING, constructor: 1 }],
    ["a prototype key", { ...FINDING, prototype: 1 }],
    ["a null id", { ...FINDING, findingId: null }],
    ["a malformed id", { ...FINDING, findingId: "abc" }],
    ["an overlong subject", { ...FINDING, subject: "a".repeat(129) }],
    ["a path subject", { ...FINDING, subject: "a/b" }],
    ["negative sightings", { ...FINDING, sightings: -1 }],
    ["a text revision", { ...FINDING, revision: "1" }],
    ["a non-time sighting", { ...FINDING, firstSightingIso: "yesterday" }],
    ["an overlong sighting", { ...FINDING, lastSightingIso: `2026-10-13T14:02:10.${"0".repeat(64)}Z` }],
    ["an array", Object.values(FINDING)],
    ["an array carrying the finding keys", Object.assign([], FINDING)],
    ["null", null],
  ])("refuses the whole envelope for one bad finding: %s", (_name, finding) => {
    expect(parseReaperFindingsEnvelope(withFinding(finding))).toBeNull();
  });

  it("refuses the whole envelope for one bad finding", () => {
    expect(parseReaperFindingsEnvelope(withFinding({ ...FINDING, kind: "other" }))).toBeNull();
  });

  it.each<[string, unknown]>([
    ["a non-OK code", { operationId: "op-1", code: "INTERNAL_ERROR", result: RESULT }],
    ["an empty operation id", { operationId: "", code: "OK", result: RESULT }],
    ["an overlong operation id", { operationId: "a".repeat(129), code: "OK", result: RESULT }],
    ["a missing operation id", { code: "OK", result: RESULT }],
    ["an extra envelope key", { operationId: "op-1", code: "OK", result: RESULT, extra: 1 }],
    ["another outcome", envelope({ ...RESULT, outcome: "rejected" })],
    ["an unknown store", envelope({ ...RESULT, store: "mystery" })],
    ["a text total", envelope({ ...RESULT, total: "1" })],
    ["a text truncated flag", envelope({ ...RESULT, truncated: "no" })],
    ["a total below the listed count", envelope({ ...RESULT, total: 0 })],
    ["a truncated flag that disagrees with the total", envelope({ ...RESULT, total: 3 })],
    ["array-like findings", envelope({ ...RESULT, findings: { 0: FINDING, length: 1 } })],
    ["a reason on a readable store", envelope({ ...RESULT, reason: "malformed" })],
    ["an extra result key", envelope({ ...RESULT, extra: 1 })],
    ["a summary and another extra key", envelope({ ...RESULT, summary: null, extra: 1 })],
    ["an array result", envelope([])],
    ["a missing result", { operationId: "op-1", code: "OK" }],
    ["unparsed text", "{"],
  ])("refuses %s", (_name, value) => {
    expect(parseReaperFindingsEnvelope(value)).toBeNull();
  });

  it("reads the findings with and without a summary", () => {
    const readable = {
      store: "readable",
      findings: [FINDING],
      total: 1,
      truncated: false,
    };
    const unreadable = {
      store: "unreadable",
      findings: [],
      total: 0,
      truncated: false,
      reason: "malformed",
    };
    const summaries = [
      {
        openMergedWorktreeCount: 2,
        openDiskPressureCount: 1,
        removed24h: { count: 3, unresolvedCount: 1 },
      },
      null,
      "not a summary",
      { openMergedWorktreeCount: -1 },
    ];
    for (const summary of summaries) {
      expect(parseReaperFindingsEnvelope(envelope({ ...RESULT, summary }))).toEqual(readable);
      expect(parseReaperFindingsEnvelope(envelope({ ...UNREADABLE, summary }))).toEqual(unreadable);
    }
    expect(parseReaperFindingsEnvelope(envelope(RESULT))).toEqual(readable);
    expect(parseReaperFindingsEnvelope(envelope(UNREADABLE))).toEqual(unreadable);
  });

  it("accepts an operation id at the length limit", () => {
    const value = { operationId: "a".repeat(128), code: "OK", result: RESULT };
    expect(parseReaperFindingsEnvelope(value)).toEqual({
      store: "readable",
      findings: [FINDING],
      total: 1,
      truncated: false,
    });
  });

  it("accepts 200 findings and refuses 201", () => {
    expect(parseReaperFindingsEnvelope(findingList(200))?.findings).toHaveLength(200);
    expect(parseReaperFindingsEnvelope(findingList(201))).toBeNull();
  });

  it("keeps unreadable distinct from empty", () => {
    const unreadable = parseReaperFindingsEnvelope(envelope(UNREADABLE));
    const empty = parseReaperFindingsEnvelope(
      envelope({ ...RESULT, findings: [], total: 0 }),
    );
    expect(unreadable).toEqual({
      store: "unreadable",
      findings: [],
      total: 0,
      truncated: false,
      reason: "malformed",
    });
    expect(empty).toEqual({ store: "readable", findings: [], total: 0, truncated: false });
  });

  it.each(["unreadable", "unknown-version", "malformed", "oversized", "unsafe-subject"])(
    "accepts the unreadable reason %s",
    (reason) => {
      const view = parseReaperFindingsEnvelope(envelope({ ...UNREADABLE, reason }));
      expect(view).toMatchObject({ store: "unreadable", reason });
    },
  );

  it.each<[string, object]>([
    ["no reason", { reason: undefined }],
    ["an unknown reason", { reason: "other" }],
    ["findings", { findings: [FINDING] }],
    ["a total", { total: 1 }],
    ["a truncated flag", { truncated: true }],
    ["an extra result key", { extra: 1 }],
    ["a summary and another extra key", { summary: null, extra: 1 }],
  ])("refuses an unreadable store with %s", (_name, change) => {
    const value = JSON.parse(JSON.stringify(envelope({ ...UNREADABLE, ...change })));
    expect(parseReaperFindingsEnvelope(value)).toBeNull();
  });
});

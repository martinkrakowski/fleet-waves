import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  parseReaperFindingsEnvelope,
  type ReaperFindingsView,
  type ReaperSummaryView,
} from "./map-reaper-findings";
import { ReaperFindingsPanel } from "./components/reaper-findings-panel";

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

/** The rendered findings panel, as the page would render it. */
function renderPanel(findings: ReaperFindingsView): string {
  return renderToStaticMarkup(createElement(ReaperFindingsPanel, { findings }));
}

/** The summary group of the rendered panel, its badges and its note. */
function summaryRegion(html: string): string {
  const match = html.match(
    /<div[^>]*aria-label="Reaper summary"[^>]*>([\s\S]*?)<\/div>/,
  );
  return match === null ? "" : match[1];
}

/** The text of every summary badge in the rendered panel. */
function badgeTexts(html: string): string[] {
  return [
    ...html.matchAll(/<span class="[^"]*badge[^"]*">([^<]*)<\/span>/g),
  ].map((match) => match[1]);
}

/** The visible text of the rendered markup, without its attributes. */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

/** A readable store, as the parser reads it, or a failure of the test. */
function readableView(result: unknown): ReaperFindingsView {
  const view = parseReaperFindingsEnvelope(envelope(result));
  if (view === null || view.store !== "readable") {
    throw new Error("the findings envelope did not parse as a readable store");
  }
  return view;
}

/** An unreadable store, as the parser reads it, or a failure of the test. */
function unreadableView(result: unknown): ReaperFindingsView {
  const view = parseReaperFindingsEnvelope(envelope(result));
  if (view === null || view.store !== "unreadable") {
    throw new Error("the findings envelope did not parse as an unreadable store");
  }
  return view;
}

describe("parseReaperFindingsEnvelope", () => {
  it("returns the listed findings of a readable store", () => {
    expect(parseReaperFindingsEnvelope(envelope(RESULT))).toEqual({
      store: "readable",
      findings: [FINDING],
      total: 1,
      truncated: false,
      summary: null,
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
      summary: null,
    };
    const unreadable = {
      store: "unreadable",
      findings: [],
      total: 0,
      truncated: false,
      reason: "malformed",
      summary: null,
    };
    const summary = {
      openMergedWorktreeCount: 2,
      openDiskPressureCount: 1,
      removed24h: { count: 3, unresolvedCount: 1 },
    };
    const cases: [unknown, ReaperSummaryView | null][] = [
      [summary, summary],
      [null, null],
      ["not a summary", null],
      [{ openMergedWorktreeCount: -1 }, null],
    ];
    for (const [given, expected] of cases) {
      expect(parseReaperFindingsEnvelope(envelope({ ...RESULT, summary: given }))).toEqual({
        ...readable,
        summary: expected,
      });
      expect(parseReaperFindingsEnvelope(envelope({ ...UNREADABLE, summary: given }))).toEqual(
        unreadable,
      );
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
      summary: null,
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
      summary: null,
    });
    expect(empty).toEqual({
      store: "readable",
      findings: [],
      total: 0,
      truncated: false,
      summary: null,
    });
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

describe("ReaperFindingsPanel summary badges", () => {
  it("shows the three summary counts as badges", () => {
    const html = renderPanel(
      readableView({
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 2,
          openDiskPressureCount: 1,
          removed24h: { count: 3, unresolvedCount: 1 },
        },
      }),
    );
    expect(badgeTexts(summaryRegion(html))).toEqual([
      "open merged-worktree: 2",
      "open disk-pressure: 1",
      "removed in 24h: 3 (1 unresolved)",
    ]);
    expect(summaryRegion(html)).not.toContain("summary not read");
  });

  it("leaves the unresolved removals out when there are none", () => {
    const html = renderPanel(
      readableView({
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 2,
          openDiskPressureCount: 1,
          removed24h: { count: 3, unresolvedCount: 0 },
        },
      }),
    );
    expect(badgeTexts(summaryRegion(html))).toEqual([
      "open merged-worktree: 2",
      "open disk-pressure: 1",
      "removed in 24h: 3",
    ]);
  });

  it("shows no counts for a missing or malformed summary", () => {
    const results: unknown[] = [
      RESULT,
      { ...RESULT, summary: null },
      { ...RESULT, summary: "not a summary" },
      { ...RESULT, summary: { openMergedWorktreeCount: -1 } },
      {
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 1,
          openDiskPressureCount: 1,
          removed24h: { count: 1 },
        },
      },
      {
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 1,
          openDiskPressureCount: 1,
          removed24h: { count: 1, unresolvedCount: 1, extra: 1 },
        },
      },
      {
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 1.5,
          openDiskPressureCount: 1,
          removed24h: { count: 1, unresolvedCount: 0 },
        },
      },
      {
        ...RESULT,
        summary: {
          openMergedWorktreeCount: 1,
          openDiskPressureCount: 1,
          removed24h: { count: -1, unresolvedCount: 0 },
        },
      },
      { ...RESULT, summary: [] },
      {
        ...RESULT,
        summary: JSON.parse(
          '{"__proto__":1,"openMergedWorktreeCount":2,"openDiskPressureCount":1,"removed24h":{"count":3,"unresolvedCount":1}}',
        ),
      },
    ];
    for (const result of results) {
      const view = readableView(result);
      expect(view.summary).toBeNull();
      expect(view.findings).toHaveLength(1);
      const html = renderPanel(view);
      expect(badgeTexts(summaryRegion(html))).toEqual([]);
      expect(summaryRegion(html)).toContain("summary not read");
      // The findings themselves are still shown.
      expect(html).toContain("leaked-slot");
    }
  });

  it("never shows zero for an unread summary", () => {
    const readable = readableView({ ...RESULT, summary: null });
    const unreadable = unreadableView({ ...UNREADABLE, summary: null });
    for (const view of [readable, unreadable]) {
      const html = renderPanel(view);
      expect(badgeTexts(summaryRegion(html))).toEqual([]);
      expect(summaryRegion(html)).toContain("summary not read");
      expect(visibleText(summaryRegion(html))).not.toMatch(/\d/);
    }
  });
});

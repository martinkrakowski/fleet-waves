/**
 * Rendering contracts for the read-only Progress view.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  ProgressCounts,
  ProgressData,
  ProgressRow,
  ProgressSourceReading,
} from "./live";
import { ProgressView } from "./progress-view";

function counts(overrides: Partial<ProgressCounts> = {}): ProgressCounts {
  return {
    merged: 12,
    inFlight: 3,
    parked: 4,
    queued: 5,
    excluded: 6,
    rollup: 7,
    totalCounted: 37,
    ...overrides,
  };
}

function source(
  overrides: Partial<ProgressSourceReading> = {},
): ProgressSourceReading {
  return {
    source: "plans",
    repository: null,
    readAtIso: null,
    status: "read",
    reason: null,
    ...overrides,
  };
}

function row(overrides: Partial<ProgressRow> = {}): ProgressRow {
  return {
    featureSetId: "FS-1",
    title: "Feature set one",
    status: "ready",
    percentDone: 50,
    counts: counts(),
    unlinkedMergedCount: 1,
    planIds: ["PLAN-1", "PLAN-2"],
    notRead: [],
    ...overrides,
  };
}

function listed(rows: readonly ProgressRow[], stale: boolean): ProgressData {
  return {
    view: "listed",
    stale,
    progress: {
      schemaVersion: 1,
      readAtIso: "2026-12-30T12:00:00.000Z",
      sources: [source()],
      complete: !stale,
      featureSets: rows,
    },
  };
}

function render(data: ProgressData): string {
  return renderToStaticMarkup(<ProgressView data={data} />);
}

describe("ProgressView", () => {
  it("renders listed, stale, empty, and not-read states on ProgressView without fabricating percentages", () => {
    const notRead = render({
      view: "not-read",
      reason: "api boundary is not configured or GET /v1/progress is not served",
    });
    expect(notRead).toContain(
      "api boundary is not configured or GET /v1/progress is not served",
    );
    expect(notRead).not.toContain("%");

    const emptyFresh = render({ view: "empty", stale: false });
    expect(emptyFresh).toContain("No feature progress is recorded");
    expect(emptyFresh).not.toContain("incomplete");
    expect(emptyFresh).not.toContain("%");

    const emptyStale = render({ view: "empty", stale: true });
    expect(emptyStale).toContain("incomplete");
    expect(emptyStale).not.toContain("%");

    const staleRow = row({
      featureSetId: null,
      title: "Plans without a feature set",
      status: "not-read",
      percentDone: null,
      counts: null,
      unlinkedMergedCount: null,
      planIds: [],
      notRead: [source({ status: "not-read", reason: "plans source unavailable" })],
    });
    const nullPercentRow = row({
      featureSetId: "FS-2",
      title: "Feature set two",
      status: "no-units",
      percentDone: null,
    });
    const staleHtml = render(listed([staleRow, nullPercentRow], true));
    expect(staleHtml).toContain("incomplete");
    expect(staleHtml).toContain("Plans without a feature set");
    expect(staleHtml).toContain("plans source unavailable");
    expect(staleHtml).toContain("Feature set two");
    expect(staleHtml).not.toContain("%");

    const freshHtml = render(listed([row()], false));
    expect(freshHtml).not.toContain("incomplete");
    expect(freshHtml).toContain("Feature set one");
    expect(freshHtml).toContain("FS-1");
    expect(freshHtml).toContain("ready");
    expect(freshHtml).toContain("50%");
    expect(freshHtml).toMatch(/<dt>merged<\/dt><dd[^>]*>12<\/dd>/);
    expect(freshHtml).toMatch(/<dt>in flight<\/dt><dd[^>]*>3<\/dd>/);
    expect(freshHtml).toMatch(/<dt>total counted<\/dt><dd[^>]*>37<\/dd>/);
    expect(freshHtml).toContain("unlinked merged: 1");
    expect(freshHtml).toContain("PLAN-1");
    expect(freshHtml).toContain("PLAN-2");
    expect(freshHtml).not.toContain("<button");
    expect(freshHtml).not.toContain("<form");
  });
});

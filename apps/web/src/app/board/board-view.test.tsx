/**
 * Rendering contracts for the read-only Board view.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  BoardLaneView,
  BoardLoadResult,
  BoardSourceReading,
  BoardViewData,
} from "./live";
import { BoardView } from "./board-view";

const READ_AT = "2026-12-20T08:00:00.000Z";
const CUTOFF = "2026-12-06T08:00:00.000Z";

function source(
  overrides: Partial<BoardSourceReading> = {},
): BoardSourceReading {
  return {
    source: "plans",
    repository: null,
    readAtIso: READ_AT,
    status: "read",
    reason: null,
    ...overrides,
  };
}

function lane(key: string, overrides: Partial<BoardLaneView> = {}): BoardLaneView {
  return {
    key,
    label: `Card ${key}`,
    projectId: "proj-a",
    tier: 1,
    placement: "queued",
    stepText: null,
    badges: [],
    ...overrides,
  };
}

function emptyData(
  overrides: Partial<BoardViewData> = {},
): BoardViewData {
  return {
    readAtIso: READ_AT,
    doneCutoffIso: CUTOFF,
    complete: true,
    sources: [source()],
    lanes: [],
    lanesByKey: {},
    columns: {
      queued: { keys: [] },
      inFlight: { keys: [] },
      waiting: { entries: [] },
      done: { entries: [], hiddenByWindow: 0 },
    },
    ownerItems: [],
    ...overrides,
  };
}

function render(result: BoardLoadResult): string {
  return renderToStaticMarkup(<BoardView result={result} />);
}

/** Refuses every control or link a reader could act on. */
function expectNoActions(html: string): void {
  for (const marker of ["<button", "<form", "<a ", "<input", 'role="button"']) {
    expect(html).not.toContain(marker);
  }
  expect(html.toLowerCase()).not.toContain("onclick");
}

function listItems(html: string): string[] {
  return [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((match) => match[1] ?? "");
}

/** The stale-notice banner, from its title through the first list after it. */
function staleBanner(html: string): { markup: string; end: number } {
  const start = html.indexOf("Incomplete board view");
  expect(start, "banner title missing").toBeGreaterThanOrEqual(0);
  const listEnd = html.indexOf("</ul>", start);
  expect(listEnd, "banner list missing").toBeGreaterThan(start);
  const end = listEnd + "</ul>".length;
  return { markup: html.slice(start, end), end };
}

describe("BoardView", () => {
  it("renders four columns from columns.* with unlinked-merge, owner lines, hiddenByWindow, and 200-card cap", () => {
    const queuedKeys = Array.from({ length: 201 }, (_, index) => `q-${index}`);
    const lanes: BoardLaneView[] = [
      ...queuedKeys.map((key) =>
        lane(key, {
          stepText: `step for ${key}`,
          badges: [{ kind: "ready" }],
        }),
      ),
      lane("in-1", {
        placement: "in-flight",
        stepText: "first pass running",
        badges: [{ kind: "owner-item" }],
      }),
      lane("w-1", { placement: "waiting", badges: [{ kind: "blocked" }] }),
      lane("d-1", { placement: "done" }),
      lane("hidden-1", {
        label: "Not in any column",
        placement: "hidden-by-window",
      }),
    ];
    const html = render({
      status: "listed",
      stale: false,
      data: emptyData({
        lanes,
        lanesByKey: Object.fromEntries(lanes.map((item) => [item.key, item])),
        sources: [
          source(),
          source({
            source: "forge",
            status: "not-read",
            reason: "not-configured",
          }),
        ],
        columns: {
          queued: { keys: queuedKeys },
          inFlight: { keys: ["in-1"] },
          waiting: {
            entries: [
              { kind: "lane", key: "w-1" },
              { kind: "owner", origin: "owner-item", id: "oi-1" },
            ],
          },
          done: {
            entries: [
              { kind: "lane", key: "d-1" },
              {
                kind: "unlinked-merge",
                repository: "acme/other",
                number: 99,
                projectId: "proj-a",
                headSha: "d".repeat(40),
                mergedAtIso: "2026-12-20T07:30:00.000Z",
                firstSeenAtIso: "2026-12-20T07:31:00.000Z",
                merger: "unknown",
                badges: [{ kind: "merge-integrity" }],
              },
            ],
            hiddenByWindow: 2,
          },
        },
        ownerItems: [
          {
            origin: "owner-item",
            id: "oi-1",
            projectId: "proj-a",
            kind: "decision",
            subject: "Choose <b>the approach</b>",
            sinceIso: "2026-12-20T06:00:00.000Z",
          },
        ],
      }),
    });

    for (const heading of ["Queued", "In flight", "Waiting", "Done"]) {
      expect(html).toContain(heading);
    }
    expect(html).toContain("Card q-0");
    expect(html).toContain("Card q-199");
    expect(html).not.toContain("Card q-200");
    expect(html).toContain("and 1 more");
    expect(html).toContain("step for q-0");
    expect(html).toContain("ready");
    expect(html).toContain("first pass running");
    expect(html).toContain("owner-item");
    expect(html).toContain("oi-1");
    expect(html).toContain("decision");
    expect(html).toContain("Choose &lt;b&gt;the approach&lt;/b&gt;");
    expect(html).not.toContain("<b>the approach</b>");
    expect(html).toContain("acme/other #99");
    expect(html).toContain("2026-12-20T07:30:00.000Z");
    expect(html).toContain("unknown");
    expect(html).toContain("merge-integrity");
    expect(html).toContain("hidden by window: 2");
    expect(html).toContain("as of 2026-12-20T08:00:00.000Z");
    expect(html).toContain("Sources");
    expect(html).toContain("not set up");
    expect(html).not.toContain("Not in any column");
    expectNoActions(html);
  });

  it("renders empty, stale, and not-read states cleanly without action buttons", () => {
    const notRead = render({
      status: "not-read",
      reason: "api-unavailable",
    });
    expect(notRead).toContain("could not be read");
    expect(notRead).toContain("api-unavailable");
    expect(notRead).not.toContain("Queued");
    expectNoActions(notRead);

    const emptyFresh = render({
      status: "listed",
      stale: false,
      data: emptyData({
        sources: [
          source(),
          source({
            source: "forge",
            status: "not-read",
            reason: "not-configured",
          }),
        ],
      }),
    });
    expect(emptyFresh).toContain("No board entries");
    expect(emptyFresh).toContain("as of 2026-12-20T08:00:00.000Z");
    expect(emptyFresh).toContain("Sources");
    expect(emptyFresh).toContain("not set up");
    expect(emptyFresh).not.toContain("incomplete");
    expect(emptyFresh).not.toContain("hidden by window");
    expectNoActions(emptyFresh);

    const staleLanes = [lane("in-1", { placement: "in-flight" })];
    const staleHtml = render({
      status: "listed",
      stale: true,
      data: emptyData({
        lanes: staleLanes,
        lanesByKey: Object.fromEntries(staleLanes.map((item) => [item.key, item])),
        sources: [
          source(),
          source({
            source: "runs",
            status: "not-read",
            reason: "unavailable",
          }),
          source({
            source: "forge",
            status: "not-read",
            reason: "not-configured",
          }),
        ],
        columns: {
          ...emptyData().columns,
          inFlight: { keys: ["in-1"] },
        },
      }),
    });
    expect(staleHtml).toContain("incomplete");
    expect(staleHtml).toContain("runs");
    expect(staleHtml).toContain("unavailable");
    expect(staleHtml).toContain("Card in-1");
    const { markup: banner } = staleBanner(staleHtml);
    expect(banner).toContain("runs");
    expect(banner).not.toContain("forge");
    expect(banner).not.toContain("not set up");
    expect(staleHtml).toContain("not set up");
    expectNoActions(staleHtml);
  });

  it("names only the unread repository in the banner and shows each source's own read time", () => {
    const olderReadAt = "2026-12-20T05:15:00.000Z";
    const html = render({
      status: "listed",
      stale: true,
      data: emptyData({
        sources: [
          source({
            source: "forge-observation",
            repository: "acme/unread",
            readAtIso: null,
            status: "not-read",
            reason: "unavailable",
          }),
          source({
            source: "forge-observation",
            repository: "acme/older",
            readAtIso: olderReadAt,
          }),
        ],
      }),
    });
    const { markup: banner, end: bannerEnd } = staleBanner(html);
    expect(listItems(banner)).toEqual([
      "forge-observation (acme/unread): unavailable",
    ]);
    expect(banner).not.toContain("acme/older");

    const summary = html.slice(bannerEnd);
    expect(summary).toContain(`board as of ${READ_AT}`);
    expect(listItems(summary)).toEqual([
      "forge-observation (acme/unread): unavailable",
      `forge-observation (acme/older): read, as of ${olderReadAt}`,
    ]);
  });

  it("shows the bare key when a column names a lane that was not sent", () => {
    const html = render({
      status: "listed",
      stale: false,
      data: emptyData({
        columns: { ...emptyData().columns, queued: { keys: ["missing-1"] } },
      }),
    });
    expect(html).toContain('<span class="mono">missing-1</span>');
    expect(html).not.toContain("No board entries");
  });

  it("shows the hidden-by-window count when every column is empty", () => {
    const html = render({
      status: "listed",
      stale: false,
      data: emptyData({
        columns: {
          ...emptyData().columns,
          done: { entries: [], hiddenByWindow: 3 },
        },
      }),
    });
    expect(html).toContain("No board entries");
    expect(html).toContain("hidden by window: 3");
  });
});

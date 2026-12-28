/**
 * Source-text assertions for the Conductor view wiring, in the style of
 * `questions-source.test.ts`.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CONDUCTOR_DIR = join(import.meta.dirname);

const read = (...parts: string[]) =>
  readFileSync(join(CONDUCTOR_DIR, ...parts), "utf8");

/**
 * Rough per-function cognitive complexity counter, used as a regression guard
 * for the brief's cap: every function stays at Sonar cognitive complexity 15
 * or below. Strips comments and string literals, slices each top-level
 * `function` body up to the next top-level declaration, then counts the
 * branching tokens Sonar charges (if, loops, case, catch, ternaries and each
 * logical operator sequence).
 */
function complexityByFunction(source: string): Record<string, number> {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/`(?:\\.|[^`\\])*`/g, "` `")
    .replace(/"(?:\\.|[^"\\])*"/g, '" "')
    .replace(/'(?:\\.|[^'\\])*'/g, "' '");
  const scores: Record<string, number> = {};
  const starts = [...stripped.matchAll(/(^|\n)(?:export )?(?:async )?function ([A-Za-z0-9_$]+)/g)];
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index][1] === "\n" ? starts[index].index + 1 : starts[index].index;
    const name = starts[index][2];
    const next =
      index + 1 < starts.length
        ? (starts[index + 1][1] === "\n" ? starts[index + 1].index + 1 : starts[index + 1].index)
        : stripped.length;
    const body = stripped.slice(start, next);
    const tokens = body.match(
      /\b(if|for|while|case|catch)\b|&&|\|\||\?\?|\?(?![.(\d])/g,
    );
    scores[name] = tokens === null ? 0 : tokens.length;
  }
  return scores;
}

function walk(dir: string): string[] {
  const entries: string[] = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) {
      entries.push(...walk(full));
    } else {
      entries.push(full);
    }
  }
  return entries;
}

const nonTestFiles = walk(CONDUCTOR_DIR).filter(
  (file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"),
);

describe("Conductor source wiring", () => {
  const page = read("page.tsx");
  const live = read("live.ts");
  const client = read("conductor-client.tsx");
  const board = read("components", "schedule-board.tsx");
  const halt = read("components", "halt-control.tsx");
  const runStop = read("components", "run-stop-control.tsx");
  const gauge = read("components", "cap-gauge.tsx");
  const strip = read("components", "session-strip.tsx");
  const strip2 = read("components", "concurrency-strip.tsx");
  const passes = read("components", "pass-list.tsx");
  const mapPasses = read("map-passes.ts");
  const css = read("conductor.module.css");

  it("keeps /conductor a dynamic server page", () => {
    expect(page).toContain('export const dynamic = "force-dynamic"');
    expect(page).not.toContain('"use client"');
  });

  it("keeps the loader on the server", () => {
    expect(live).not.toContain('"use client"');
    expect(live).toContain("NOT_CONFIGURED_REASON");
    expect(live).toContain("NOT_IMPLEMENTED_STATUS");
  });

  it("keeps the read-only view free of actions and links", () => {
    const readOnly = [page, live, gauge, strip, strip2, passes].join("\n");
    expect(readOnly).not.toContain("AlertBox");
    expect(readOnly).not.toContain("onConfirm");
    expect(readOnly).not.toContain("fetch(");
  });

  it("keeps the findings panel read-only", () => {
    const panel = read("components", "reaper-findings-panel.tsx");
    expect(panel).not.toContain("AlertBox");
    expect(panel).not.toContain("onConfirm");
    expect(panel).not.toContain("fetch(");
    expect(panel).toContain("read-only");
    expect(panel).toContain("conductor reap");
    // The action filter is an immediate view control, never a write action.
    expect(panel).toContain("useState");
    expect(panel).toContain("reaper findings action filter");
    // The three states stay distinct: unreadable, none, listed.
    expect(panel).toContain('findings.store === "unreadable"');
    expect(panel).toContain("No open reaper findings.");
    expect(panel).toContain("<Table");
    expect(panel).toContain("findings.truncated");
  });

  it("keeps the summary badges read-only", () => {
    const panel = read("components", "reaper-findings-panel.tsx");
    expect(panel).not.toContain("AlertBox");
    expect(panel).not.toContain("onConfirm");
    expect(panel).not.toContain("fetch(");
    // The badges are the existing read-only badge style, and an unread
    // summary is said to be unread.
    expect(panel).toContain("styles.badge");
    expect(panel).toContain("summary not read");
  });

  it("wires the findings panel into the conductor page", () => {
    expect(client).toContain("ReaperFindingsPanel");
    expect(client).toContain("findings={data.findings}");
    expect(live).toContain("parseReaperFindingsEnvelope");
    expect(live).toContain("findings: ReaperFindingsView");
  });

  it("keeps the control surfaces free of raw links and reads", () => {
    const controls = [client, board, halt, runStop].join("\n");
    expect(controls).not.toContain("fetch(");
    expect(controls).not.toContain("dangerouslySetInnerHTML");
    expect(controls).not.toContain("href=");
  });

  it("confirms every action through an AlertBox that states its scope", () => {
    const controls = [halt, runStop].join("\n");
    expect(controls).toContain("AlertBox");
    expect(controls).toContain("onConfirm");
    expect(controls).toContain("onCancel");
    // What the action does, what it does not do, and the live route.
    expect(halt).toContain("Does not stop a running lane, merge, push, or delete anything");
    expect(halt).toContain("POST /v1/runs/halt");
    expect(runStop).toContain("Does not ");
    expect(runStop).toContain("a stopped run cannot be resumed");
    expect(runStop).toContain("POST /v1/runs/:id/stop");
    expect(runStop).toContain("expectedRevision");
  });

  it("wires the typed outcomes and server refresh into the controls", () => {
    expect(halt).toContain("submitConductorHalt");
    expect(runStop).toContain("submitRunStop");
    expect(runStop).toContain("already-requested");
    expect(runStop).toContain("not found");
    expect(runStop).toContain("Busy: ");
    expect(runStop).toContain("stopStatusText");
    expect(client).toContain("router.refresh()");
    expect(client).toContain("HaltControl");
    expect(board).toContain("RunStopControl");
  });

  it("halt and stop dialogs are busy while their write runs", () => {
    for (const source of [halt, runStop]) {
      const dialog = source.slice(source.indexOf("<AlertBox"), source.indexOf("</AlertBox>"));
      expect(dialog).toMatch(/\sbusy=\{submitting\}\s/);
    }
  });

  it("halt and stop dialogs close on every answer and refresh only after a recorded one", () => {
    const confirmFunction = (source: string, name: string) => {
      const start = source.indexOf(`async function ${name}(`);
      expect(start).toBeGreaterThan(-1);
      return source.slice(start, source.indexOf("return (", start));
    };
    const haltConfirm = confirmFunction(halt, "confirmHalt");
    const stopConfirm = confirmFunction(runStop, "confirmStop");

    expect(haltConfirm).toMatch(
      /setResult\(outcomeText\(outcome\)\);\s*setOpen\(false\);\s*if \(outcome\.status === "ok"\) \{\s*onCompleted\(\);\s*\}/,
    );
    expect(stopConfirm).toMatch(
      /setResult\(outcomeText\(outcome\)\);\s*setOpen\(false\);\s*if \(outcome\.status === "ok" \|\| outcome\.status === "already-requested"\) \{\s*onCompleted\(\);\s*\}/,
    );
    for (const body of [haltConfirm, stopConfirm]) {
      expect(body.split("onCompleted()")).toHaveLength(2);
      expect(body.split("setOpen(false)")).toHaveLength(2);
    }
  });

  it("keeps the run board components free of actions", () => {
    const runCard = read("components", "run-card.tsx");
    const runDetail = read("components", "run-detail.tsx");
    const runBoard = read("components", "run-board.tsx");
    const all = [runCard, runDetail, runBoard].join("\n");
    expect(all).not.toContain("AlertBox");
    expect(all).not.toContain("onConfirm");
    expect(all).not.toContain("fetch(");
    expect(all).not.toContain("dangerouslySetInnerHTML");
  });

  it("keeps run card and detail links internal and read-only", () => {
    const runCard = read("components", "run-card.tsx");
    const runDetail = read("components", "run-detail.tsx");
    const allowed = [
      "href={`/conductor?id=",
      'href="/conductor"',
      "href={`/attempt?id=",
    ];
    for (const [file, text] of [
      ["run-card.tsx", runCard],
      ["run-detail.tsx", runDetail],
    ] as const) {
      const total = text.split("href=").length - 1;
      let allowedCount = 0;
      for (const prefix of allowed) {
        allowedCount += text.split(prefix).length - 1;
      }
      expect(allowedCount, file).toBe(total);
    }
  });

  it("wires the live routes and auto-refresh in the client", () => {
    expect(client).toContain("GET /v1/runs");
    expect(client).toContain("GET /v1/runs/passes");
    expect(client).toContain("useAutoRefresh");
    expect(client.match(/aria-live=/g)).toHaveLength(1);
  });

  it("keeps at most one aria-live region on the run detail", () => {
    const runDetail = read("components", "run-detail.tsx");
    const count = runDetail.match(/aria-live=/g)?.length ?? 0;
    expect(count).toBeLessThanOrEqual(1);
  });

  it("keeps wait reasons sourced only from traces, never sorted", () => {
    expect(mapPasses).not.toContain(".sort(");
    expect(passes).not.toContain(".sort(");
    for (const file of [mapPasses, passes, strip2]) {
      expect(file).not.toContain("holderId");
      expect(file).not.toContain("sshAlias");
      expect(file).not.toContain("worktreePath");
    }
  });

  it("mounts the concurrency strip with a semantic table fallback", () => {
    expect(strip2).toContain("use client");
    expect(strip2).toContain('role="img"');
    expect(strip2).toContain("TableContainer");
    expect(strip2).toContain("<Table");
    expect(strip2).toContain("<Thead");
  });

  it("draws the held count as a step chart with filled sample points", () => {
    expect(strip2).toContain("buildReservationStepSegments");
    expect(strip2).toContain("className={styles.reservationLine}");
    expect(strip2).toContain("className={styles.reservationPoint}");
    expect(css).toContain(".reservationPoint");
    expect(css).not.toMatch(/\.reservationPoint\s*{[^}]*fill:\s*none/);
  });

  it("shares one time axis between the held points and the session marks", () => {
    expect(strip2).toContain(
      "positionSessionMarks(sessionMarks, dispatchStaggerMs, domain)",
    );
  });

  it("keys attention badges per entry so repeats never collapse", () => {
    expect(passes).toContain('key={`${pass.passId}-${index}`}');
    expect(passes).not.toContain('key={`${item.runId}-${item.kind}`}');
  });

  it("wires the passes truncation and recorded stagger into the strip", () => {
    expect(client).toContain("truncated={data.passes.truncated}");
    expect(client).toContain(
      "dispatchStaggerMs={schedule.caps?.dispatchStaggerMs ?? null}",
    );
  });

  it("renders the pass list as an accordion of traces", () => {
    expect(passes).toContain("Accordion");
    expect(passes).toContain("unreadable");
    expect(passes).toContain("No passes recorded yet");
  });

  it("keeps truncation on the session strip only, never on the schedule", () => {
    expect(board).not.toContain("truncated");
    expect(board).toContain("Live runs in creation order");
    expect(client).not.toContain("list truncated");
    expect(client).toContain("truncated={schedule.truncated}");
    expect(strip).toContain("truncated");
  });

  it("never ships a fixture for the page", () => {
    expect(existsSync(join(CONDUCTOR_DIR, "fixture.ts"))).toBe(false);
    for (const file of nonTestFiles) {
      expect(file).toMatch(/conductor/);
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/from\s+["'][^"']*fixture/);
    }
  });

  it("renders the strip as svg plus a details table fallback", () => {
    expect(strip).toContain("role=\"img\"");
    expect(strip).toContain("<details");
    expect(strip).toContain("<table");
  });

  it("keeps the responsive and reduced-motion media rules", () => {
    expect(css).toContain("@media (max-width: 720px)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("spans the expanded detail across the seven table columns", () => {
    expect(board).toContain("colSpan={7}");
  });

  it("stacks the board rows as block-level boxes under 720px", () => {
    const start = css.indexOf("@media (max-width: 720px)");
    expect(start).toBeGreaterThanOrEqual(0);
    let depth = 0;
    let end = start;
    for (let i = start; i < css.length; i += 1) {
      if (css[i] === "{") {
        depth += 1;
      }
      if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const media = css.slice(start, end);
    expect(media).toContain(".boardWrap table tr");
    expect(media).toContain(".boardWrap table td");
    expect(media).toContain(".boardWrap table th");
    expect(media.match(/display: block;/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("keeps the session strip scrollable rather than scaled", () => {
    expect(strip).toContain("minWidth");
  });

  it("keeps every pure mapping and timeline function simple", () => {
    const files = [
      "map-schedule.ts",
      "map-passes.ts",
      "timeline-scale.ts",
      "map-runs.ts",
      "map-runs-fields.ts",
      "map-run-journal.ts",
      "run-board-view.ts",
      "live.ts",
      "conductor-client.tsx",
      "page.tsx",
    ];
    for (const file of files) {
      const scores = complexityByFunction(read(file));
      for (const [name, score] of Object.entries(scores)) {
        expect(
          score,
          `${file} ${name} has cognitive complexity ${score}, cap is 15`,
        ).toBeLessThanOrEqual(15);
      }
    }
  });

  it("never borrows the work board's Waiting column name", () => {
    for (const file of nonTestFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(/\bWaiting\b/);
    }
  });
});

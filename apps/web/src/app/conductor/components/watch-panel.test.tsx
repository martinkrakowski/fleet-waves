/**
 * Source-text assertions for the watch panel component.
 *
 * Rendering the TSX under vitest needs a JSX/test transform configuration
 * the workspace does not provide (and this lane may not add), so the same
 * contracts are pinned against the component sources, in the style of
 * `lanes-client.test.tsx`. The poller behaviour itself (serial polling,
 * visibility, cleanup) lives in `watch-client.ts` and is tested in
 * `watch-client.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const COMPONENTS_DIR = import.meta.dirname;

const read = (...parts: string[]) =>
  readFileSync(join(COMPONENTS_DIR, ...parts), "utf8");

describe("WatchPanel source contracts", () => {
  const panel = read("watch-panel.tsx");
  const runDetail = read("run-detail.tsx");
  const client = read("..", "conductor-client.tsx");

  it("the panel source has no dangerouslySetInnerHTML, anchor, Link, input or write operation", () => {
    expect(panel).not.toContain("dangerouslySetInnerHTML");
    expect(panel).not.toContain("<a ");
    expect(panel).not.toContain("<a>");
    expect(panel).not.toContain("import Link");
    expect(panel).not.toContain("next/link");
    expect(panel).not.toContain("href=");
    expect(panel).not.toContain("<input");
    expect(panel).not.toContain("<textarea");
    expect(panel).not.toContain("<form");
    expect(panel).not.toContain("fetch(");
    expect(panel).not.toContain("write-operations");
    expect(panel).not.toContain("readWebClientApiToken");
    expect(panel).not.toContain('method: "POST"');
    expect(panel).not.toContain("node:");
    expect(panel).not.toContain("console.");
    // The poller, and only the poller, owns the reads: the panel drives it
    // through its handle and holds no timer of its own.
    expect(panel).toMatch(
      /import\s*\{[^}]*\bcreateWatchController\b[^}]*\}\s*from\s*"\.\.\/watch-client"/,
    );
    expect(panel).not.toContain("setTimeout");
    expect(panel).not.toContain("setInterval");
    expect(panel).not.toContain("visibilityState");
    expect(panel).not.toContain("addEventListener");
  });

  it("the panel source passes lines only as a text child of pre and code", () => {
    expect(panel).toContain(
      '<pre className={styles.watchOutput} tabIndex={0} role="region" aria-label="Watch output">',
    );
    expect(panel).toContain("<code>{plainText}</code>");
    expect(panel).toMatch(
      /import\s*\{[^}]*\bformatPlainWatchText\b[^}]*\}\s*from\s*"\.\.\/map-watch"/,
    );
    expect(panel).toContain("formatPlainWatchText(state.lines)");
    // The output container renders only for a real stream with lines.
    expect(panel).toMatch(
      /\(state\.status === "streaming" \|\| state\.status === "eof"\) &&\s*state\.lines\.length > 0/,
    );
    // No line is ever routed through an anchor, a link or raw HTML.
    expect(panel).not.toContain("dangerouslySetInnerHTML");
    expect(panel).not.toContain("<Link");
    expect(panel).not.toContain("<RouteLink");
    expect(panel).not.toContain("href");
  });

  it("the panel source carries the this-tab-only captions and the unconfigured banner", () => {
    expect(panel).toContain(
      "Clears this tab's display buffer only; server logs are untouched",
    );
    expect(panel).toContain("this browser tab only");
    expect(panel).toContain("not a server record");
    expect(panel).toContain('title="api boundary is not configured"');
    expect(panel).toContain("configured === false");
    expect(panel).toContain(
      'title="Watch"\n        subtitle="read-only stream · secret spans redacted at ingestion · client view buffer only"',
    );
    expect(panel).toContain("live · GET /v1/runs/${runId}/watch");
    expect(panel).toContain("unavailable · not read");
    expect(panel).toContain("paused");
  });

  it("the panel source shows unavailable, unconfigured and not-found as missing data and says no log exists yet", () => {
    // Every non-stream answer is its own status with its reason on screen,
    // never an empty `ok` stream.
    expect(panel).toContain('state.status === "unavailable"');
    expect(panel).toContain('state.status === "refused"');
    expect(panel).toContain('state.status === "budget-exhausted"');
    expect(panel).toContain('state.status === "not-configured"');
    expect(panel).toContain('{state.reason}');
    expect(panel).toContain("No log exists for this run yet.");
    expect(panel).toContain("No output recorded yet.");
    expect(panel).toContain('state.status === "not-found"');
    expect(panel).toContain("state.notice !== null");
    // The wiring: the run detail renders the panel below its journal, and
    // the board only polls after an operator picks a run.
    expect(runDetail).toContain(
      '<WatchPanel runId={data.run.runId} configured={data.source === "api"} />',
    );
    expect(client).toContain("watchedRunId");
    expect(client).toContain("useState<string | null>(null)");
    expect(client).toContain("setWatchedRunId(null)");
  });

  it("the panel source shows the not-found and no-output-yet texts as plain information and not as a live stream", () => {
    expect(panel).toMatch(
      /<p className=\{styles\.watchMeta\}>No log exists for this run yet\.<\/p>/,
    );
    expect(panel).toMatch(
      /<p className=\{styles\.watchMeta\}>No output recorded yet\.<\/p>/,
    );
    // Neither is a banner, a warning, or part of the stream container: the
    // `<pre>` holds exactly one child, `<code>{plainText}</code>`, nothing else.
    expect(panel).not.toContain('title="No log exists');
    expect(panel).not.toContain('title="No output recorded');
    expect(panel).toMatch(
      /<pre className=\{styles\.watchOutput\} tabIndex=\{0\} role="region" aria-label="Watch output">\s*<code>\{plainText\}<\/code>\s*<\/pre>/,
    );
    // The `<pre>` stream renders only for `streaming` or `eof` with lines.
    expect(panel).toMatch(
      /\(state\.status === "streaming" \|\| state\.status === "eof"\) &&\s*state\.lines\.length > 0/,
    );
  });

  it("the panel source never renders a previous run's state under a new run id", () => {
    // Between a runId change and the effect publishing the new controller's
    // state, the render pass must fall back to the new run's empty state.
    expect(panel).toContain("current.runId === runId ? current : initialWatchState(runId)");
    expect(panel).toContain("if (next.runId === runId)");
  });
});

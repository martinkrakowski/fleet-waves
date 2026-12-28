/**
 * The attempt page's tail pane: the state it reads, the commands it offers,
 * the lines it shows and the wiring that mounts it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  initialConsoleState,
  reduceConsoleState,
  type ConsoleState,
  type TailControlFrame,
  type TailEventFrame,
  type TailRow,
} from "../console/console-view";
import {
  MAX_TAIL_EVENTS,
  SILENT_AFTER_MS,
  deriveTailPaneState,
  tailAgeText,
  tailPaneCommands,
  tailPaneLines,
  type TailPaneInput,
} from "./tail-state";

const ATTEMPT_DIR = join(import.meta.dirname);

const read = (...parts: string[]) =>
  readFileSync(join(ATTEMPT_DIR, ...parts), "utf8");

const ATTEMPT = "attempt-1";
const EVENT_AT = "2026-12-27T12:00:00.000Z";
const NOW_MS = Date.parse(EVENT_AT);

function eventFrame(overrides: Partial<TailEventFrame> = {}): TailEventFrame {
  return {
    type: "tail",
    attemptId: ATTEMPT,
    source: "runner",
    seq: 1,
    at: EVENT_AT,
    kind: "message",
    summary: {},
    redaction: "none",
    text: "a line of output",
    ...overrides,
  };
}

function controlFrame(
  control: TailControlFrame["control"],
  id: string | null = ATTEMPT,
): TailControlFrame {
  return {
    type: "control",
    control,
    reason: "stream-closed",
    target: id === null ? null : { type: "attempt", id },
  };
}

/** The stream of one attempt, in the state the console reducer keeps it in. */
function streamOf(...actions: Parameters<typeof reduceConsoleState>[1][]): ConsoleState {
  return actions.reduce(
    (state, action) => reduceConsoleState(state, action, [ATTEMPT]),
    reduceConsoleState(initialConsoleState, { type: "connect" }, [ATTEMPT]),
  );
}

function paneInput(overrides: Partial<TailPaneInput> = {}): TailPaneInput {
  return {
    attemptId: ATTEMPT,
    rows: [],
    stream: streamOf(),
    recordedState: null,
    nowMs: NOW_MS,
    ...overrides,
  };
}

describe("tail pane state", () => {
  it("reads no event as not started", () => {
    const state = deriveTailPaneState(paneInput());
    expect(state.phase).toBe("not-started");
    expect(state.ageMs).toBeNull();
    expect(state.lastEventAtIso).toBeNull();
  });

  it("reads an event of the last two minutes as running", () => {
    const state = deriveTailPaneState(
      paneInput({ rows: [eventFrame()], nowMs: NOW_MS + 30_000 }),
    );
    expect(state.phase).toBe("running");
    expect(state.ageMs).toBe(30_000);
    expect(state.lastEventAtIso).toBe(EVENT_AT);
  });

  it("reads an event of two minutes ago as silent", () => {
    const state = deriveTailPaneState(
      paneInput({ rows: [eventFrame()], nowMs: NOW_MS + SILENT_AFTER_MS }),
    );
    expect(state.phase).toBe("silent");
    expect(state.ageMs).toBe(SILENT_AFTER_MS);
  });

  it("reads an ended control as ended and nothing else as an end", () => {
    const ended = streamOf({
      type: "control",
      control: "ended",
      reason: "stream-closed",
      target: { type: "attempt", id: ATTEMPT },
    });
    expect(deriveTailPaneState(paneInput({ stream: ended })).phase).toBe(
      "ended",
    );
    const dropped = streamOf({ type: "stream-dropped" });
    expect(
      deriveTailPaneState(paneInput({ stream: dropped, rows: [eventFrame()] }))
        .phase,
    ).not.toBe("ended");
  });

  it("reads a failed stream as unavailable", () => {
    const failed = streamOf({ type: "stream-dropped" });
    const state = deriveTailPaneState(paneInput({ stream: failed }));
    expect(state.phase).toBe("unavailable");
    expect(state.phase).not.toBe("ended");
    const refused = streamOf({
      type: "control",
      control: "unavailable",
      reason: "runner-unreachable",
      target: { type: "attempt", id: ATTEMPT },
    });
    expect(deriveTailPaneState(paneInput({ stream: refused })).phase).toBe(
      "unavailable",
    );
  });

  it("reads old rows of a dropped stream as unavailable and not as silent", () => {
    const dropped = streamOf({ type: "stream-dropped" });
    const state = deriveTailPaneState(
      paneInput({
        rows: [eventFrame()],
        stream: dropped,
        nowMs: NOW_MS + SILENT_AFTER_MS,
      }),
    );
    expect(state.phase).toBe("unavailable");
    expect(state.phase).not.toBe("silent");
    const refused = streamOf({
      type: "control",
      control: "unavailable",
      reason: "runner-unreachable",
      target: { type: "attempt", id: ATTEMPT },
    });
    expect(
      deriveTailPaneState(
        paneInput({
          rows: [eventFrame()],
          stream: refused,
          nowMs: NOW_MS + SILENT_AFTER_MS,
        }),
      ).phase,
    ).toBe("unavailable");
  });

  it("takes the runner state from the record while the tail is unavailable", () => {
    const dropped = streamOf({ type: "stream-dropped" });
    const state = deriveTailPaneState(
      paneInput({
        rows: [eventFrame()],
        stream: dropped,
        recordedState: "running",
        nowMs: NOW_MS + SILENT_AFTER_MS,
      }),
    );
    expect(state.phase).toBe("unavailable");
    expect(state.runnerState).toBe("running");
  });

  it("does not guess the runner state", () => {
    const state = deriveTailPaneState(
      paneInput({ rows: [eventFrame()], nowMs: NOW_MS + SILENT_AFTER_MS }),
    );
    expect(state.phase).toBe("silent");
    expect(state.runnerState).toBe("unknown");
  });

  it("shows the recorded state of a silent tail", () => {
    const state = deriveTailPaneState(
      paneInput({
        rows: [eventFrame()],
        recordedState: "running",
        nowMs: NOW_MS + SILENT_AFTER_MS,
      }),
    );
    expect(state.phase).toBe("silent");
    expect(state.runnerState).toBe("running");
  });

  it("shows no age for an invalid time", () => {
    const state = deriveTailPaneState(
      paneInput({ rows: [eventFrame({ at: "not-a-time" })] }),
    );
    expect(state.ageMs).toBeNull();
    expect(tailAgeText(state.lastEventAtIso, NOW_MS)).toBe("");
    expect(tailAgeText(null, NOW_MS)).toBe("");
  });

  it("shows the age of a readable time", () => {
    const state = deriveTailPaneState(paneInput({ rows: [eventFrame()] }));
    expect(tailAgeText(state.lastEventAtIso, NOW_MS + 30_000)).toBe(
      "30 s ago",
    );
  });

  it("keeps the events of another attempt out of the reading", () => {
    const rows: TailRow[] = [
      eventFrame({ attemptId: "attempt-2", seq: 4, at: EVENT_AT }),
    ];
    const state = deriveTailPaneState(paneInput({ rows }));
    expect(state.phase).toBe("not-started");
    expect(state.lastEventAtIso).toBeNull();
  });
});

describe("tail pane commands", () => {
  const ended = streamOf({
    type: "control",
    control: "ended",
    reason: "stream-closed",
    target: { type: "attempt", id: ATTEMPT },
  });

  it("offers collect only for an ended uncollected attempt", () => {
    const uncollected = deriveTailPaneState(
      paneInput({ stream: ended, recordedState: "ended" }),
    );
    expect(tailPaneCommands(uncollected, ATTEMPT).map((c) => c.op)).toEqual([
      "collect",
    ]);
    expect(tailPaneCommands(uncollected, ATTEMPT)[0]?.command).toBe(
      "fleet-v2 attempt collect --attempt-id attempt-1",
    );
    for (const recordedState of ["collected", "cancelled"]) {
      const state = deriveTailPaneState(
        paneInput({ stream: ended, recordedState }),
      );
      expect(state.phase).toBe("ended");
      expect(tailPaneCommands(state, ATTEMPT).map((c) => c.op)).not.toContain(
        "collect",
      );
    }
  });

  it("offers reconcile for a silent tail and nothing for a running one", () => {
    const silent = deriveTailPaneState(
      paneInput({
        rows: [eventFrame()],
        nowMs: NOW_MS + SILENT_AFTER_MS,
      }),
    );
    expect(tailPaneCommands(silent, ATTEMPT).map((c) => c.op)).toEqual([
      "reconcile",
    ]);
    expect(tailPaneCommands(silent, ATTEMPT)[0]?.command).toBe(
      "fleet-v2 attempt reconcile --attempt-id attempt-1",
    );
    const running = deriveTailPaneState(paneInput({ rows: [eventFrame()] }));
    expect(tailPaneCommands(running, ATTEMPT)).toEqual([]);
  });

  it("offers no command while the tail is unavailable", () => {
    const failed = streamOf({ type: "stream-dropped" });
    const state = deriveTailPaneState(paneInput({ stream: failed }));
    expect(tailPaneCommands(state, ATTEMPT)).toEqual([]);
  });

  it("offers no reconcile while the pane cannot observe the tail", () => {
    const dropped = streamOf({ type: "stream-dropped" });
    const state = deriveTailPaneState(
      paneInput({
        rows: [eventFrame()],
        stream: dropped,
        nowMs: NOW_MS + SILENT_AFTER_MS,
      }),
    );
    expect(state.phase).toBe("unavailable");
    expect(tailPaneCommands(state, ATTEMPT).map((c) => c.op)).not.toContain(
      "reconcile",
    );
    expect(tailPaneCommands(state, ATTEMPT)).toEqual([]);
  });
});

describe("tail pane lines", () => {
  it("shows the text of the events", () => {
    expect(tailPaneLines([eventFrame({ text: "first\nsecond" })])).toEqual([
      "first",
      "second",
    ]);
  });

  it("shows at most the last two hundred events", () => {
    const rows = Array.from({ length: 250 }, (_unused, index) =>
      eventFrame({ seq: index, text: `line ${index}` }),
    );
    const lines = tailPaneLines(rows);
    expect(lines).toHaveLength(MAX_TAIL_EVENTS);
    expect(lines[0]).toBe("line 50");
    expect(lines[MAX_TAIL_EVENTS - 1]).toBe("line 249");
  });

  it("keeps every line of a multi-line event and the earlier events", () => {
    const text = Array.from({ length: 201 }, (_unused, index) =>
      `multi ${index}`,
    ).join("\n");
    const rows = [
      eventFrame({ seq: 1, text: "earlier" }),
      eventFrame({ seq: 2, text }),
    ];
    const lines = tailPaneLines(rows);
    expect(lines[0]).toBe("earlier");
    expect(lines).toHaveLength(202);
    expect(lines[1]).toBe("multi 0");
    expect(lines[lines.length - 1]).toBe("multi 200");
  });

  it("never shows a withheld text", () => {
    const lines = tailPaneLines([
      eventFrame({ redaction: "redacted", text: "withheld words" }),
    ]);
    expect(lines.join("\n")).not.toContain("withheld words");
    expect(lines[0]).toContain("text withheld");
  });

  it("shows an event without text and a control as a line of its own", () => {
    expect(
      tailPaneLines([
        eventFrame({ kind: "tool-result", text: null, summary: { exit: 0 } }),
      ]),
    ).toEqual(["#1 tool-result exit=0"]);
    expect(tailPaneLines([controlFrame("ended")])).toEqual([
      "— control ended attempt-1",
    ]);
  });
});

describe("tail pane wiring", () => {
  const pane = read("components", "live-tail-pane.tsx");
  const client = read("attempt-client.tsx");

  it("mounts the pane under the journal panel of the found and unknown views", () => {
    const record = client.slice(client.indexOf("function renderRecord("));
    const found = record.slice(
      record.indexOf('case "found":'),
      record.indexOf('case "unknown":'),
    );
    const unknown = record.slice(
      record.indexOf('case "unknown":'),
      record.indexOf('case "not-found":'),
    );
    for (const branch of [found, unknown]) {
      expect(branch).toContain("<LiveTailPane");
      expect(branch.indexOf("<LiveJournalPanel")).toBeLessThan(
        branch.indexOf("<LiveTailPane"),
      );
    }
    expect(found).toContain("recordedState={data.attempt.state}");
    expect(unknown).toContain("recordedState={null}");
  });

  it("keeps the page's one live region and adds none of its own", () => {
    expect([client, pane].join("\n").match(/aria-live=/g)).toHaveLength(1);
    expect(pane).not.toContain("aria-live");
  });

  it("opens the stream through the console's own builder and closes it", () => {
    expect(pane).toContain("buildTailStreamUrl([attemptId])");
    expect(pane).toContain("openLiveStream({");
    expect(pane).toMatch(
      /if \(session\.current\.stream\.phase === "ended"\) \{\s*source\.close\(\);/,
    );
    expect(pane).toMatch(/return \(\) => \{\s*source\.close\(\);\s*\};/);
  });

  it("opens every stream through the shared opener and installs no raw listener", () => {
    // A listener installed here would still handle a frame that was queued
    // when the stream was closed and would change the pane's state after the
    // pane was hidden or gone. The shared opener drops every frame after its
    // own close, so the pane holds no listener of its own.
    expect(pane).not.toContain("new EventSource");
    // The only listener the pane installs is the one on the document.
    expect(pane.match(/addEventListener\(/g) ?? []).toHaveLength(1);
    expect(pane).toContain('document.addEventListener("visibilitychange"');
    expect(pane.match(/openLiveStream\(/g) ?? []).toHaveLength(1);
    // The pane closes the stream it opened, and the shared opener drops every
    // frame that was queued before that close.
    expect(pane).toContain("inner?.close()");
    expect(pane).toMatch(
      /openLiveStream\(\{[\s\S]*?sessionId,[\s\S]*?events: \["tail", "control"\],[\s\S]*?onEvent: onFrame,[\s\S]*?onOpen: handleOpen,[\s\S]*?onFailure: handleFailure,/,
    );
  });

  it("counts a refused frame and a new row in the stream's own words", () => {
    expect(pane).toContain('dispatch({ type: "malformed-frame" })');
    expect(pane).toMatch(
      /if \(!isNewSequence\(session\.current\.buffer, frame\)\) \{\s*return;\s*\}[\s\S]*?dispatch\(\{ type: "tail-row" \}\);/,
    );
  });

  it("shows the lines in a pre, follows them and links to the console", () => {
    expect(pane).toContain("<pre");
    expect(pane).toContain('aria-label="Attempt tail lines"');
    expect(pane).toContain("<Switch");
    expect(pane).toContain('label="Follow new lines"');
    expect(pane).toContain(
      "href={`/console?attempt=${encodeURIComponent(attemptId)}`}",
    );
    expect(pane).toContain("Open in console");
  });

  it("says when the pane cannot observe new events", () => {
    expect(pane).toContain("the pane cannot observe new events");
  });

  it("changes nothing and runs no command", () => {
    expect(pane).not.toContain("fetch(");
    expect(pane).not.toContain("dangerouslySetInnerHTML");
    expect(pane).not.toContain("postWriteOperation");
    expect(pane).not.toContain("onConfirm");
    expect(pane).not.toMatch(/\bconsole\.(log|warn|error|info|debug|trace)\(/);
    expect(pane).toContain("navigator.clipboard.writeText(command.command)");
  });
});

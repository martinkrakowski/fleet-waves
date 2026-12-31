/**
 * The attempt page's tail pane: the state it reads, the commands it offers,
 * the lines it shows and the wiring that mounts it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The pane is called as a function; its effects run at once and are kept for cleanup. */
const react = vi.hoisted(() => ({ cleanups: [] as (() => void)[], held: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => [
    typeof initial === "function" ? initial() : initial,
    react.held,
  ],
  useRef: (current: unknown) => ({ current }),
  useLayoutEffect: () => {},
  useEffect: (effect: () => () => void) => {
    react.cleanups.push(effect());
  },
}));

import { WEB_SESSION_HEADER, WEB_SESSION_STORAGE_KEY } from "../../lib/web-session";
import { LiveTailPane } from "./components/live-tail-pane";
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

  it("caps expanded multi-line events at the last two hundred lines", () => {
    const multi = (count: number): string =>
      Array.from({ length: count }, (_unused, index) => `multi ${index}`).join(
        "\n",
      );
    // Exactly the bound: every line stays, the earlier one included.
    const exact = tailPaneLines([
      eventFrame({ seq: 1, text: "earlier" }),
      eventFrame({ seq: 2, text: multi(MAX_TAIL_EVENTS - 1) }),
    ]);
    expect(exact).toHaveLength(MAX_TAIL_EVENTS);
    expect(exact[0]).toBe("earlier");
    expect(exact[MAX_TAIL_EVENTS - 1]).toBe(`multi ${MAX_TAIL_EVENTS - 2}`);
    // One row's expansion past the bound: the oldest lines are dropped, not
    // the newest. Earlier plus 201 expanded lines reads as the last two hundred.
    const over = tailPaneLines([
      eventFrame({ seq: 1, text: "earlier" }),
      eventFrame({ seq: 2, text: multi(201) }),
    ]);
    expect(over).toHaveLength(MAX_TAIL_EVENTS);
    expect(over[0]).toBe("multi 1");
    expect(over[MAX_TAIL_EVENTS - 1]).toBe("multi 200");
    // A withheld text stays one refused line, whatever it held.
    const withheld = tailPaneLines([
      eventFrame({ redaction: "redacted", text: "secret one\nsecret two" }),
    ]);
    expect(withheld).toEqual(["#1 message · text withheld"]);
    expect(withheld.join("\n")).not.toContain("secret");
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

  it("counts a refused frame and a new row in the stream's own words", () => {
    expect(pane).toContain('dispatch({ type: "malformed-frame" })');
    expect(pane).toMatch(
      /if \(!isNewSequence\(session\.current\.buffer, frame\)\) \{\s*followControlReplay\(replay, session\.current\.buffer\.rows, frame\);\s*return;\s*\}[\s\S]*?dispatch\(\{ type: "tail-row", attemptId: frame\.attemptId \}\);/,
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

describe("tail pane stream", () => {
  const PATH = `/live/tail?attemptId=${ATTEMPT}`;
  const sources: {
    url: string;
    closed: boolean;
    listeners: Map<string, (event: unknown) => void>;
    onopen?: () => void;
    onerror?: () => void;
  }[] = [];
  const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const setTab = (visibilityState: string): void => {
    tab.visibilityState = visibilityState;
    tab.dispatchEvent(new Event("visibilitychange"));
  };
  const mount = (): void => {
    LiveTailPane({ attemptId: ATTEMPT, recordedState: null, onCopied: () => {} });
  };
  const unmount = (): void => react.cleanups.splice(0).forEach((cleanup) => cleanup());
  const rowData = (seq: number): string => JSON.stringify({
    schemaVersion: 1, source: { attemptId: ATTEMPT, kind: "runner" }, seq, at: EVENT_AT,
    kind: "message", summary: {}, redaction: "none", text: "line",
  });
  const store = (id: string | null): void => {
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => (key === WEB_SESSION_STORAGE_KEY ? id : null),
    });
  };
  const fetchImpl = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", tab);
    vi.stubGlobal("fetch", fetchImpl);
    vi.stubGlobal("EventSource", class {
      closed = false;
      listeners = new Map<string, (event: unknown) => void>();
      constructor(readonly url: string) {
        sources.push(this);
      }
      addEventListener(type: string, listener: (event: unknown) => void): void {
        this.listeners.set(type, listener);
      }
      close(): void {
        this.closed = true;
      }
    });
  });

  afterEach(() => {
    unmount();
    sources.length = 0;
    tab.visibilityState = "visible";
    fetchImpl.mockReset();
    react.held.mockClear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses the event source without a session and ignores a frame queued at close", () => {
    store(null);
    mount();
    expect(sources.map(({ url }) => url)).toEqual([PATH]);
    expect(fetchImpl).not.toHaveBeenCalled();
    const send = (seq: number): void =>
      sources[0]?.listeners.get("tail")?.({ type: "tail", data: rowData(seq), lastEventId: "" });
    send(1);
    expect(react.held).toHaveBeenCalledTimes(1);
    unmount();
    expect(sources[0]?.closed).toBe(true);
    send(2);
    expect(react.held).toHaveBeenCalledTimes(1);
  });

  it("leaves one event source to reconnect by itself without a session", () => {
    store(null);
    mount();
    // The clock's state goes through the same setter; it is a plain number.
    const phases = (): unknown[] =>
      react.held.mock.calls.flatMap(([held]) => (typeof held === "number" ? [] : [held.stream.phase]));
    sources[0]?.onopen?.();
    sources[0]?.onerror?.();
    sources[0]?.onerror?.();
    // Only the pane's clock runs; no retry of its own waits.
    expect(vi.getTimerCount()).toBe(1);
    setTab("hidden");
    setTab("visible");
    vi.advanceTimersByTime(300_000);
    expect(sources.map(({ closed }) => closed)).toEqual([false]);
    expect(phases()).toEqual(["open", "offline", "offline"]);
    sources[0]?.onopen?.();
    expect(phases()).toEqual(["open", "offline", "offline", "open"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("switches to fetch when a session is stored by the time the tab is shown again", async () => {
    store(null);
    mount();
    store("web-1");
    fetchImpl.mockResolvedValue(new Response(null, { status: 401 }));
    setTab("hidden");
    setTab("visible");
    await settle();
    expect(sources.map(({ closed }) => closed)).toEqual([true]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("waits longer after each stream without an event and leaves no timer when unmounted", async () => {
    store("web-1");
    const stream = (text: string) => async (): Promise<Response> =>
      new Response(text, { headers: { "content-type": "text/event-stream" } });
    fetchImpl.mockImplementation(stream(""));
    const opensAfter = async (delayMs: number): Promise<void> => {
      const before = fetchImpl.mock.calls.length;
      vi.advanceTimersByTime(delayMs - 1);
      await settle();
      expect(fetchImpl).toHaveBeenCalledTimes(before);
      vi.advanceTimersByTime(1);
      await settle();
      expect(fetchImpl).toHaveBeenCalledTimes(before + 1);
    };
    mount();
    await settle();
    await opensAfter(1_000);
    await opensAfter(2_000);
    fetchImpl.mockImplementationOnce(stream(`event: tail\ndata: ${rowData(1)}\n\n`));
    await opensAfter(4_000);
    await opensAfter(1_000);
    expect(vi.getTimerCount()).toBe(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(300_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("closes the stream for good once the attempt has ended", () => {
    store(null);
    mount();
    const data = JSON.stringify({
      control: "ended", reason: "stream-closed", target: { type: "attempt", id: ATTEMPT },
    });
    sources[0]?.listeners.get("control")?.({ type: "control", data, lastEventId: "" });
    expect(sources[0]?.closed).toBe(true);
    setTab("hidden");
    setTab("visible");
    expect(sources).toHaveLength(1);
  });

  it("sends a stored session in the header, resumes from the last id and stops at a 401", async () => {
    store("web-1");
    fetchImpl.mockResolvedValueOnce(
      new Response(`event: tail\nid: cursor-1\ndata: ${rowData(1)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    fetchImpl.mockResolvedValue(new Response(null, { status: 401 }));
    mount();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    await settle();
    vi.advanceTimersByTime(300_000);
    await settle();
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PATH, `${PATH}&after=cursor-1`]);
    store("web-2");
    setTab("hidden");
    setTab("visible");
    await settle();
    expect(
      fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get(WEB_SESSION_HEADER)),
    ).toEqual(["web-1", "web-1", "web-2"]);
    expect(sources).toHaveLength(0);
    // An ended session returns the pane to the event source, from the same id.
    store(null);
    setTab("hidden");
    setTab("visible");
    expect(sources.map(({ url }) => url)).toEqual([`${PATH}&after=cursor-1`]);
  });

  const snapshots = (): {
    stream: ConsoleState;
    buffer: { rows: readonly TailRow[] };
  }[] =>
    react.held.mock.calls.flatMap(([held]) =>
      typeof held === "number"
        ? []
        : [held as { stream: ConsoleState; buffer: { rows: readonly TailRow[] } }],
    );
  const lastSnapshot = (): {
    stream: ConsoleState;
    buffer: { rows: readonly TailRow[] };
  } | undefined => snapshots().at(-1);
  const panePhaseOf = (): string => {
    const snap = lastSnapshot();
    return deriveTailPaneState({
      attemptId: ATTEMPT,
      rows: snap?.buffer.rows ?? [],
      stream: snap?.stream ?? streamOf(),
      recordedState: null,
      nowMs: Date.now(),
    }).phase;
  };
  const freshRowData = (seq: number): string =>
    JSON.stringify({
      schemaVersion: 1,
      source: { attemptId: ATTEMPT, kind: "runner" },
      seq,
      at: new Date().toISOString(),
      kind: "message",
      summary: {},
      redaction: "none",
      text: "line",
    });
  const controlBody = (control: string, reason: string): string =>
    JSON.stringify({
      control,
      reason,
      target: { type: "attempt", id: ATTEMPT },
    });
  type FrameSink = { listeners: Map<string, (event: unknown) => void> };
  const sendTail = (sink: FrameSink, data: string): void =>
    sink.listeners.get("tail")?.({ type: "tail", data, lastEventId: "" });
  const sendControl = (sink: FrameSink, control: string, reason: string): void =>
    sink.listeners.get("control")?.({
      type: "control",
      data: controlBody(control, reason),
      lastEventId: "",
    });
  const sse = (frames: readonly (readonly [string, string])[]): Response =>
    new Response(
      frames.map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );

  it("marks the pane unavailable when the tail stream cannot be opened", () => {
    // A refused attempt id builds no url and opens no stream.
    LiveTailPane({ attemptId: "not an id", recordedState: null, onCopied: () => {} });
    expect(sources).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lastSnapshot()?.stream.phase).toBe("offline");
    expect(panePhaseOf()).toBe("unavailable");
    unmount();
    // Without a stored session and without EventSource nothing opens either.
    vi.stubGlobal("EventSource", undefined);
    store(null);
    mount();
    expect(sources).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Only the pane's own clock waits; no retry timer was scheduled.
    expect(vi.getTimerCount()).toBe(1);
    expect(lastSnapshot()?.stream.phase).toBe("offline");
    const paneState = deriveTailPaneState({
      attemptId: ATTEMPT,
      rows: lastSnapshot()?.buffer.rows ?? [],
      stream: lastSnapshot()!.stream,
      recordedState: null,
      nowMs: Date.now(),
    });
    expect(paneState.phase).toBe("unavailable");
    expect(tailPaneCommands(paneState, ATTEMPT)).toEqual([]);
  });

  it("returns to running when new tail events arrive after an unavailable control", () => {
    store(null);
    mount();
    const first = sources[0]!;
    first.onopen?.();
    sendTail(first, rowData(1));
    expect(lastSnapshot()?.stream.phase).toBe("open");
    sendControl(first, "unavailable", "stream-closed");
    expect(lastSnapshot()?.stream.phase).toBe("unavailable");
    expect(panePhaseOf()).toBe("unavailable");
    // A repeated row and a foreign one never clear it.
    sendTail(first, rowData(1));
    const foreign = JSON.parse(rowData(2)) as Record<string, unknown>;
    foreign.source = { attemptId: "other-1", kind: "runner" };
    sendTail(first, JSON.stringify(foreign));
    expect(lastSnapshot()?.stream.phase).toBe("unavailable");
    // A new row of the attempt does.
    sendTail(first, freshRowData(2));
    expect(lastSnapshot()?.stream.phase).toBe("open");
    expect(panePhaseOf()).toBe("running");
    // While the connection is offline a row clears the run, but the pane
    // still cannot observe.
    first.onerror?.();
    sendTail(first, freshRowData(3));
    expect(lastSnapshot()?.stream.phase).toBe("offline");
    expect(panePhaseOf()).toBe("unavailable");
  });

  it("ignores repeated control frames after a reconnect without hiding new ones", async () => {
    store("web-1");
    fetchImpl.mockResolvedValueOnce(
      sse([
        ["tail", rowData(1)],
        ["control", controlBody("unavailable", "stream-closed")],
      ]),
    );
    fetchImpl.mockResolvedValueOnce(
      sse([
        ["tail", rowData(1)],
        ["control", controlBody("unavailable", "stream-closed")],
        ["control", controlBody("unavailable", "stream-failed")],
      ]),
    );
    mount();
    await settle();
    expect(lastSnapshot()?.buffer.rows).toHaveLength(2);
    // The stream ends and a retry reopens it one second later.
    vi.advanceTimersByTime(1_000);
    await settle();
    // The repeated row and control are shown once; the new control is shown.
    const rows = lastSnapshot()?.buffer.rows ?? [];
    expect(rows).toHaveLength(3);
    const controls = rows.filter((row) => row.type === "control");
    expect(controls.map((row) => (row as TailControlFrame).reason)).toEqual([
      "stream-closed",
      "stream-failed",
    ]);
    expect(panePhaseOf()).toBe("unavailable");
  });

  it("shows a held control again once the repeated row left the view", async () => {
    store("web-1");
    const bigRow = (seq: number): string =>
      JSON.stringify({
        schemaVersion: 1,
        source: { attemptId: ATTEMPT, kind: "runner" },
        seq,
        at: EVENT_AT,
        kind: "message",
        summary: {},
        redaction: "none",
        text: "y".repeat(60_000),
      });
    fetchImpl.mockResolvedValueOnce(
      sse([
        ["tail", bigRow(1)],
        ["tail", bigRow(2)],
        ["tail", bigRow(3)],
        ["tail", bigRow(4)],
        ["tail", bigRow(5)],
        ["control", controlBody("unavailable", "stream-closed")],
      ]),
    );
    fetchImpl.mockResolvedValueOnce(
      sse([
        ["tail", bigRow(1)],
        ["control", controlBody("unavailable", "stream-closed")],
      ]),
    );
    mount();
    await settle();
    // The text bound evicted the oldest row behind one dropped marker.
    const rows = lastSnapshot()?.buffer.rows ?? [];
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({ type: "dropped" });
    vi.advanceTimersByTime(1_000);
    await settle();
    // The repeated row is gone from the view, so the held control is shown.
    const after = lastSnapshot()?.buffer.rows ?? [];
    expect(after).toHaveLength(7);
    expect((after[after.length - 1] as TailControlFrame).reason).toBe(
      "stream-closed",
    );
  });
});

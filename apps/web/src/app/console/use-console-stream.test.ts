import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Just enough of the hook runtime: state, refs and one effect run after a render. */
const react = vi.hoisted(() => ({
  slots: [] as unknown[],
  next: 0,
  effect: null as null | { key: string; cleanup: (() => void) | undefined },
  pending: null as null | (() => void),
}));

vi.mock("react", () => {
  const slot = (initial: () => unknown): number => {
    const index = react.next;
    react.next += 1;
    if (react.slots.length === index) {
      react.slots.push(initial());
    }
    return index;
  };
  return {
    useState: (initial: unknown) => {
      const index = slot(() => initial);
      const set = (value: unknown): void => {
        react.slots[index] = value;
      };
      return [react.slots[index], set];
    },
    useRef: (initial: unknown) => react.slots[slot(() => ({ current: initial }))],
    useCallback: (callback: unknown) => react.slots[slot(() => callback)],
    useEffect: (effect: () => (() => void) | undefined, deps: unknown[]): void => {
      const key = JSON.stringify(deps);
      if (react.effect?.key !== key) {
        react.pending = () => {
          react.effect?.cleanup?.();
          react.effect = { key, cleanup: effect() };
        };
      }
    },
  };
});

import { WEB_SESSION_HEADER, WEB_SESSION_STORAGE_KEY } from "../../lib/web-session";
import type { TailRow } from "./console-view";
import {
  connectConsoleStream,
  useConsoleStream,
  type ConsoleStream,
  type ConsoleStreamConnection,
  type ConsoleStreamSnapshot,
  type UseConsoleStreamOptions,
} from "./use-console-stream";

type Listener = (event: unknown) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Listener>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  close(): void {
    this.closed = true;
  }

  /** Delivered even after `close`, as an event that was already queued would be. */
  send(type: string, data: string, lastEventId = ""): void {
    this.listeners.get(type)?.({ type, data, lastEventId });
  }

  row(id: string, seq: number, kind = "runner"): void {
    const frame = {
      schemaVersion: 1,
      source: { attemptId: id, kind },
      seq,
      at: "2026-01-01T00:00:00.000Z",
      kind: "message",
      summary: {},
      redaction: "none",
      text: `line ${seq}`,
    };
    this.send("tail", JSON.stringify(frame), `attempt:${id}:${kind}:${seq}`);
  }

  control(control: string, id: string, reason = "stream-closed"): void {
    this.send("control", JSON.stringify({ control, reason, target: { type: "attempt", id } }));
  }
}

const sources = FakeEventSource.instances;
const tab = { visibilityState: "visible", listeners: new Set<() => void>() };

function setTab(visibilityState: "visible" | "hidden"): void {
  tab.visibilityState = visibilityState;
  for (const listener of [...tab.listeners]) {
    listener();
  }
}
const hide = (): void => setTab("hidden");
const show = (): void => setTab("visible");

function source(index: number): FakeEventSource {
  const found = sources[index];
  if (found === undefined) {
    throw new Error(`source ${index} was not opened`);
  }
  return found;
}
const latest = (): FakeEventSource => source(sources.length - 1);

function describeRow(row: TailRow): string {
  if (row.type === "tail") {
    return `${row.attemptId}${row.seq}`;
  }
  return row.type === "control" ? `${row.control}:${row.target?.id}` : row.type;
}

/** `unknown`, or the kind followed by the rows it holds. */
function rowsOf({ rows }: ConsoleStreamSnapshot): string {
  return rows.kind === "unknown"
    ? "unknown"
    : [rows.kind, ...rows.buffer.rows.map((row) => describeRow(row))].join(" ");
}

class Page {
  readonly snapshots: ConsoleStreamSnapshot[] = [];
  /** Runs inside every report made after the connection was handed over. */
  onReport: (() => void) | null = null;
  readonly connection: ConsoleStreamConnection;

  constructor(targets: readonly string[] = ["a"], configured = true) {
    this.connection = connectConsoleStream({
      targets,
      configured,
      onSnapshot: (snapshot) => {
        this.snapshots.push(snapshot);
        this.onReport?.();
      },
    });
  }

  get last(): ConsoleStreamSnapshot {
    const snapshot = this.snapshots.at(-1);
    if (snapshot === undefined) {
      throw new Error("nothing was reported");
    }
    return snapshot;
  }

  get phase(): string {
    return this.last.state.phase;
  }

  get rows(): string {
    return rowsOf(this.last);
  }
}

const openSources = (): number => sources.filter((candidate) => !candidate.closed).length;

beforeEach(() => {
  vi.useFakeTimers();
  tab.visibilityState = "visible";
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("document", {
    get visibilityState() {
      return tab.visibilityState;
    },
    addEventListener: (_type: string, listener: () => void) => tab.listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => tab.listeners.delete(listener),
  });
});

afterEach(() => {
  sources.length = 0;
  tab.listeners.clear();
  react.slots.length = 0;
  react.next = 0;
  react.effect = null;
  react.pending = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Brings a page that follows `a` to each place, holding the row `a1` when asked. */
const PLACES: Record<string, (page: Page) => void> = {
  connecting: () => {},
  open: () => latest().onopen?.(),
  offline: () => latest().onerror?.(),
  unavailable: () => latest().control("unavailable", "a"),
  hidden: () => {
    latest().onopen?.();
    hide();
  },
  "hidden after unavailable": () => {
    latest().control("unavailable", "a");
    hide();
  },
  ended: () => latest().control("ended", "a"),
  stopped: (page) => page.connection.stop(),
};

const EVENTS: Record<string, (page: Page) => void> = {
  open: () => latest().onopen?.(),
  row: () => latest().row("a", 2),
  malformed: () => latest().send("tail", "not json"),
  ended: () => latest().control("ended", "a"),
  unavailable: () => latest().control("unavailable", "a"),
  error: () => latest().onerror?.(),
  "retry time": () => vi.advanceTimersByTime(1_000),
  hide,
  show,
  stop: (page) => page.connection.stop(),
};

/** What holds after an event: the phase, the rows, open sources, waiting timers, sources ever opened. */
type Outcome = readonly [phase: string, rows: string, open: number, timers: number, opened: number];

const CONNECTING: Outcome = ["connecting", "last-known a1", 1, 0, 1];
const OPEN: Outcome = ["open", "live a1", 1, 0, 1];
const OFFLINE: Outcome = ["offline", "last-known a1", 0, 1, 1];
const UNAVAILABLE: Outcome = ["unavailable", "last-known a1 unavailable:a", 0, 1, 1];
const HIDDEN: Outcome = ["offline", "last-known a1", 0, 0, 1];
const HIDDEN_UNAVAILABLE: Outcome = ["unavailable", "last-known a1 unavailable:a", 0, 0, 1];
const ENDED: Outcome = ["ended", "final a1 ended:a", 0, 0, 1];
const REOPENED: Outcome = ["connecting", "last-known a1", 1, 0, 2];
const REOPENED_UNAVAILABLE: Outcome = ["connecting", "last-known a1 unavailable:a", 1, 0, 2];
/** A stopped connection reports nothing more, so its last report stays the one before. */
const stoppedFrom = ([phase, rows, , , opened]: Outcome): Outcome => [phase, rows, 0, 0, opened];

/** Only what changes a place is listed; every other event must leave it as it is. */
const TRANSITIONS: Record<string, { at: Outcome; to: Record<string, Outcome> }> = {
  connecting: {
    at: CONNECTING,
    to: {
      open: OPEN,
      row: ["connecting", "last-known a1 a2", 1, 0, 1],
      ended: ENDED,
      unavailable: UNAVAILABLE,
      error: OFFLINE,
      hide: HIDDEN,
      stop: stoppedFrom(CONNECTING),
    },
  },
  open: {
    at: OPEN,
    to: {
      row: ["open", "live a1 a2", 1, 0, 1],
      ended: ENDED,
      unavailable: UNAVAILABLE,
      error: OFFLINE,
      hide: HIDDEN,
      stop: stoppedFrom(OPEN),
    },
  },
  offline: {
    at: OFFLINE,
    to: { "retry time": REOPENED, hide: HIDDEN, stop: stoppedFrom(OFFLINE) },
  },
  unavailable: {
    at: UNAVAILABLE,
    to: {
      "retry time": REOPENED_UNAVAILABLE,
      hide: HIDDEN_UNAVAILABLE,
      stop: stoppedFrom(UNAVAILABLE),
    },
  },
  hidden: { at: HIDDEN, to: { show: REOPENED } },
  "hidden after unavailable": { at: HIDDEN_UNAVAILABLE, to: { show: REOPENED_UNAVAILABLE } },
  ended: { at: ENDED, to: {} },
  stopped: { at: stoppedFrom(CONNECTING), to: {} },
};

const EVERY_STEP = Object.keys(PLACES).flatMap((place) =>
  Object.keys(EVENTS).map((event) => [place, event] as const),
);

function outcome(page: Page): Outcome {
  return [page.phase, page.rows, openSources(), vi.getTimerCount(), sources.length];
}

describe("the console stream's places and transitions", () => {
  it.each(EVERY_STEP)("%s, then %s", (place, event) => {
    const page = new Page();
    latest().row("a", 1);
    PLACES[place]?.(page);
    const row = TRANSITIONS[place];
    expect(outcome(page)).toEqual(row?.at);

    EVENTS[event]?.(page);
    expect(outcome(page)).toEqual(row?.to[event] ?? row?.at);
  });

  it.each(EVERY_STEP)("shows no unknown stream as empty or live: %s, then %s", (place, event) => {
    const page = new Page();
    PLACES[place]?.(page);
    EVENTS[event]?.(page);
    for (const { state, rows } of page.snapshots) {
      const expectedKind = { open: "live", ended: "final" }[state.phase as string];
      if (expectedKind === undefined || state.malformedFrames > 0) {
        expect(rows.kind === "unknown" || rows.buffer.rows.length > 0).toBe(true);
      }
      expect([expectedKind ?? "last-known", "unknown"]).toContain(rows.kind);
    }
  });

  const REPORTING_STEPS = Object.entries(TRANSITIONS).flatMap(([place, { to }]) =>
    Object.keys(to)
      .filter((event) => event !== "stop" && event !== "hide")
      .map((event) => [place, event] as const),
  );

  it.each([...REPORTING_STEPS, ["connecting", "malformed"], ["open", "hide"]] as const)(
    "may be stopped from inside the report of an event: %s, then %s",
    (place, event) => {
      const page = new Page();
      PLACES[place]?.(page);
      const onReport = vi.fn(() => page.connection.stop());
      page.onReport = onReport;
      EVENTS[event]?.(page);
      expect(onReport).toHaveBeenCalledTimes(1);
      expect(openSources()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(tab.listeners.size).toBe(0);
    },
  );

  it.each(EVERY_STEP)("calls a connection open only while it has a source: %s, then %s", (place, event) => {
    const page = new Page();
    PLACES[place]?.(page);
    const reports = page.snapshots.length;
    EVENTS[event]?.(page);
    if (page.snapshots.length > reports) {
      const expected = openSources() === 1 ? ["connecting", "open"] : ["offline"];
      expect(expected).toContain(page.last.state.connection);
    }
  });

  const LATE: Record<string, (old: FakeEventSource) => void> = {
    open: (old) => old.onopen?.(),
    row: (old) => old.row("a", 9),
    malformed: (old) => old.send("tail", "not json"),
    ended: (old) => old.control("ended", "a"),
    unavailable: (old) => old.control("unavailable", "a"),
    error: (old) => old.onerror?.(),
  };

  it.each(
    ["retry time", "show"].flatMap((way) => Object.keys(LATE).map((event) => [way, event] as const)),
  )("ignores a late event of the source before: %s, then %s", (way, event) => {
    const page = new Page();
    latest().row("a", 1);
    PLACES[way === "show" ? "hidden" : "offline"]?.(page);
    EVENTS[way]?.(page);
    const reports = page.snapshots.length;

    LATE[event]?.(source(0));
    expect(outcome(page)).toEqual(REOPENED);
    expect(page.snapshots).toHaveLength(reports);

    latest().onerror?.();
    vi.advanceTimersByTime(2_000);
    expect(latest().url).toBe("/live/tail?attemptId=a&after=attempt%3Aa%3Arunner%3A1");
  });
});

describe("the console stream connection", () => {
  it("opens the stream once for the page's targets", () => {
    const page = new Page(["a", "b"]);
    expect(sources.map(({ url }) => url)).toEqual(["/live/tail?attemptId=a&attemptId=b"]);
    expect(page.snapshots).toHaveLength(1);
    expect([page.phase, page.rows]).toEqual(["connecting", "unknown"]);
  });

  it("reads as connecting again after hide and show, until the new source opens", () => {
    const page = new Page();
    latest().onopen?.();
    expect([page.phase, page.rows]).toEqual(["open", "live"]);
    hide();
    expect([page.phase, page.rows]).toEqual(["offline", "unknown"]);
    show();
    expect([page.phase, page.rows]).toEqual(["connecting", "unknown"]);
    latest().onopen?.();
    expect([page.phase, page.rows]).toEqual(["open", "live"]);
  });

  it("follows an unavailable target again after hide and show", () => {
    const page = new Page();
    latest().control("unavailable", "a");
    hide();
    show();
    latest().onopen?.();
    latest().row("a", 1);
    latest().control("gap", "a", "line-too-long");
    expect(page.phase).toBe("open");
    expect(source(1).closed).toBe(false);
    expect(page.rows).toBe("live unavailable:a a1 gap:a");
  });

  it("closes the stream only when every target has ended", () => {
    const page = new Page(["a", "b"]);
    latest().onopen?.();
    latest().control("ended", "a", "ended");
    expect(latest().closed).toBe(false);
    expect(page.phase).toBe("open");

    latest().control("ended", "b", "ended");
    expect(latest().closed).toBe(true);
    expect(page.phase).toBe("ended");

    vi.advanceTimersByTime(120_000);
    hide();
    show();
    expect(sources).toHaveLength(1);
  });

  it("opens a refused stream again with a growing delay", () => {
    const page = new Page();
    latest().row("a", 1);
    for (const delay of [1_000, 2_000, 4_000]) {
      const opened = sources.length;
      latest().onerror?.();
      expect([page.phase, page.rows]).toEqual(["offline", "last-known a1"]);
      vi.advanceTimersByTime(delay - 1);
      expect(sources).toHaveLength(opened);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(opened + 1);
      expect(latest().url).toBe("/live/tail?attemptId=a&after=attempt%3Aa%3Arunner%3A1");
    }
  });

  it("does not reopen in a tight loop while a target is unavailable", () => {
    const page = new Page(["a", "b"]);
    latest().row("a", 1);
    for (const delay of [1_000, 2_000, 4_000]) {
      const opened = sources.length;
      latest().onopen?.();
      latest().row("a", 1);
      latest().control("ended", "b", "ended");
      latest().control("unavailable", "a");
      expect(page.phase).toBe("unavailable");
      vi.advanceTimersByTime(delay - 1);
      expect(sources).toHaveLength(opened);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(opened + 1);
    }
    expect(page.rows).toBe("last-known a1 ended:b unavailable:a");
  });

  it("recovers when an unavailable target sends a new row", () => {
    const page = new Page();
    latest().row("a", 1);
    latest().control("unavailable", "a");
    vi.advanceTimersByTime(1_000);
    // The control before carried no id, so the row's id is still the one to resume from.
    expect(latest().url).toBe("/live/tail?attemptId=a&after=attempt%3Aa%3Arunner%3A1");
    latest().onopen?.();
    const reports = page.snapshots.length;
    latest().row("a", 1);
    expect(page.snapshots).toHaveLength(reports);
    latest().row("a", 2);
    expect(page.phase).toBe("open");
    expect(page.rows).toBe("live a1 unavailable:a a2");

    latest().onerror?.();
    vi.advanceTimersByTime(1_000);
    expect(sources).toHaveLength(3);
  });

  it("opens nothing when not configured or without a target", () => {
    for (const [page, phase] of [
      [new Page(["a"], false), "not-configured"],
      [new Page([]), "idle"],
    ] as const) {
      hide();
      show();
      expect([page.phase, page.rows]).toEqual([phase, "unknown"]);
    }
    expect(sources).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not read as connecting when no source can be opened", () => {
    expect(new Page(["not an id"]).phase).toBe("offline");
    vi.stubGlobal("EventSource", undefined);
    const page = new Page();
    expect([page.phase, page.rows]).toEqual(["offline", "unknown"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("opens nothing in a hidden tab until it is shown", () => {
    tab.visibilityState = "hidden";
    const page = new Page();
    expect(sources).toHaveLength(0);
    expect([page.phase, page.rows]).toEqual(["offline", "unknown"]);
    vi.advanceTimersByTime(120_000);
    expect(sources).toHaveLength(0);
    show();
    expect(sources).toHaveLength(1);
    expect(page.phase).toBe("connecting");
  });

  it("counts a malformed frame and keeps the stream", () => {
    const page = new Page();
    latest().onopen?.();
    latest().send("tail", "not json");
    latest().send("control", "{");
    expect(page.last.state.malformedFrames).toBe(2);
    expect(page.rows).toBe("unknown");
    expect(latest().closed).toBe(false);
    latest().row("a", 1);
    expect(page.rows).toBe("live a1");
  });

  it("ignores a frame of another target", () => {
    const page = new Page();
    page.connection.setFollowing(false);
    latest().onerror?.();
    vi.advanceTimersByTime(1_000);
    latest().onopen?.();
    latest().row("b", 5);
    latest().control("ended", "b");
    expect([page.phase, page.rows]).toEqual(["open", "live"]);
    expect(page.last.state.newLines).toBe(0);

    latest().onerror?.();
    vi.advanceTimersByTime(1_999);
    expect(sources).toHaveLength(2);
  });

  it("reports every new row while following", () => {
    const page = new Page();
    latest().onopen?.();
    latest().row("a", 1);
    const reports = page.snapshots.length;
    latest().row("a", 2);
    expect(page.snapshots).toHaveLength(reports + 1);
    expect(page.last.state).toMatchObject({ following: true, newLines: 0 });
    expect(page.rows).toBe("live a1 a2");
  });

  it("counts new rows only while not following", () => {
    const page = new Page();
    latest().row("a", 1);
    page.connection.setFollowing(false);
    latest().row("a", 2);
    latest().row("a", 2);
    expect(page.last.state).toMatchObject({ following: false, newLines: 1 });
    page.connection.setFollowing(true);
    expect(page.last.state).toMatchObject({ following: true, newLines: 0 });
    page.connection.stop();
    page.connection.setFollowing(false);
    expect(page.last.state.following).toBe(true);
  });

  it("cancels a waiting retry on unmount", () => {
    const page = new Page();
    latest().onerror?.();
    expect(vi.getTimerCount()).toBe(1);
    page.connection.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(tab.listeners.size).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(sources).toHaveLength(1);
  });
});

describe("the controls among the rows", () => {
  /** `a1` is a row, `gap:a` a dropped line, `outage:a` a session outage, `unavailable:a` a closed stream. */
  function send(...frames: string[]): void {
    for (const frame of frames) {
      const [control = "", id] = frame.split(":");
      if (id === undefined) {
        latest().row(frame.slice(0, 1), Number(frame.slice(1)));
      } else if (control === "outage") {
        latest().control("unavailable", id, "session-events-unavailable");
      } else {
        latest().control(control, id, control === "gap" ? "malformed-line" : "stream-closed");
      }
    }
  }
  function reconnect(): void {
    hide();
    show();
    latest().onopen?.();
  }
  function shown(page: Page): string {
    return page.rows.replace(/^\S+ /, "");
  }

  it("shows the same control each time it comes on one connection", () => {
    const page = new Page();
    send("a1", "gap:a", "a2", "gap:a", "gap:a", "a3", "outage:a", "a4", "outage:a");
    expect(shown(page)).toBe(
      "a1 gap:a a2 gap:a gap:a a3 unavailable:a a4 unavailable:a",
    );
  });

  it("shows a second outage after a recovery", () => {
    const page = new Page();
    send("a1", "unavailable:a");
    vi.advanceTimersByTime(1_000);
    send("a2", "unavailable:a");
    expect(shown(page)).toBe("a1 unavailable:a a2 unavailable:a");
  });

  it.each([
    ["from the start", ["a1", "gap:a", "a2", "gap:a"]],
    ["from the last row", ["gap:a"]],
  ])("does not show a repeated control again: %s", (_from, replay) => {
    const page = new Page();
    send("a1", "gap:a", "a2", "gap:a");
    for (let round = 0; round < 3; round += 1) {
      reconnect();
      send(...replay);
      expect(shown(page)).toBe("a1 gap:a a2 gap:a");
    }
  });

  it.each([
    ["after the repeated ones", ["a1", "gap:a", "a2", "gap:a"], "a1 gap:a a2 gap:a"],
    ["resumed after the last row", ["gap:a"], "a1 gap:a a2 gap:a"],
    ["after the first new row", ["a1", "gap:a", "a2", "a3", "gap:a"], "a1 gap:a a2 a3 gap:a"],
    ["and one more after it", ["a1", "gap:a", "gap:a", "a2"], "a1 gap:a a2 gap:a"],
  ])("shows a new control that equals an old one: %s", (_where, frames, expected) => {
    const page = new Page();
    send("a1", "gap:a", "a2");
    reconnect();
    send(...frames);
    expect(shown(page)).toBe(expected);
  });

  it("accounts for a trailing control only once", () => {
    const page = new Page();
    send("a1", "gap:a");
    reconnect();
    send("a1", "gap:a", "gap:a", "a2");
    expect(shown(page)).toBe("a1 gap:a gap:a a2");
  });

  it("tells the controls of two targets apart", () => {
    const page = new Page(["a", "b"]);
    send("a1", "gap:a", "b1", "gap:b");
    reconnect();
    send("a2", "gap:a", "b1", "gap:b", "b2", "gap:b");
    expect(shown(page)).toBe("a1 gap:a b1 gap:b a2 gap:a b2 gap:b");
  });

  it("takes only the same control with the same reason for a repeated one", () => {
    const page = new Page();
    send("a1");
    latest().control("gap", "a", "stream-closed");
    reconnect();
    latest().control("gap", "a", "line-too-long");
    send("unavailable:a");
    expect(shown(page)).toBe("a1 gap:a gap:a unavailable:a");
  });

  it("compares a control only with those between the same two rows of its target", () => {
    const page = new Page(["a", "b"]);
    send("a1", "gap:b", "a2", "gap:a", "a3");
    reconnect();
    send("a1", "gap:a");
    expect(shown(page)).toBe("a1 gap:b a2 gap:a a3 gap:a");
  });

  it("tells rows of the two sources of a target apart", () => {
    const page = new Page();
    send("a1", "gap:a");
    latest().row("a", 1, "conductor");
    send("a2");
    reconnect();
    send("a1", "gap:a");
    expect(shown(page)).toBe("a1 gap:a a1 a2");
  });

  it("shows a control again when the row before it is no longer held", () => {
    const page = new Page(["a", "b"]);
    send("a1", "a2", "gap:a", "a3");
    for (let seq = 1; seq <= 1_997; seq += 1) {
      send(`b${seq}`);
    }
    expect(shown(page)).toMatch(/^dropped gap:a a3 b1 .* b1997$/);
    reconnect();
    send("a1", "gap:a");
    expect(shown(page)).toMatch(/ b1997 gap:a$/);
  });

  it("settles when a repeated control comes at another place", () => {
    const page = new Page();
    send("gap:a", "a1");
    for (let round = 0; round < 5; round += 1) {
      reconnect();
      send("gap:a", "a1");
    }
    expect(shown(page)).toBe("gap:a a1 gap:a");
  });

  it("keeps the rows bounded when only controls come", () => {
    const page = new Page();
    for (let count = 0; count < 2_100; count += 1) {
      send("gap:a");
    }
    const { rows } = page.last;
    expect(rows.kind === "last-known" && rows.buffer.rows.length).toBe(2_000);
  });
});

describe("the console stream hook", () => {
  function render(options: UseConsoleStreamOptions): ConsoleStream {
    react.next = 0;
    return useConsoleStream(options);
  }
  function commit(): void {
    react.pending?.();
    react.pending = null;
  }

  it("gives the rows, the state and the counts to its caller", () => {
    const options = { targets: ["a"], configured: true };
    const first = render(options);
    expect([first.state.phase, rowsOf(first)]).toEqual(["connecting", "unknown"]);
    commit();
    latest().onopen?.();
    first.setFollowing(false);
    latest().row("a", 1);
    const shown = render({ targets: ["a"], configured: true });
    expect([shown.state.phase, rowsOf(shown)]).toEqual(["open", "live a1"]);
    expect(shown.state.newLines).toBe(1);
    commit();
    expect(sources).toHaveLength(1);
  });

  it("never shows the rows of the previous targets", () => {
    render({ targets: ["a"], configured: true });
    commit();
    latest().onopen?.();
    latest().row("a", 1);

    const changed = render({ targets: ["b"], configured: true });
    expect([changed.state.phase, rowsOf(changed)]).toEqual(["connecting", "unknown"]);
    commit();
    expect(source(0).closed).toBe(true);
    expect(latest().url).toBe("/live/tail?attemptId=b");

    const off = render({ targets: ["b"], configured: false });
    expect([off.state.phase, rowsOf(off)]).toEqual(["not-configured", "unknown"]);
  });

  it("stops the connection when the effect is cleaned up", () => {
    const { setFollowing } = render({ targets: ["a"], configured: true });
    commit();
    react.effect?.cleanup?.();
    setFollowing(false);
    expect(latest().closed).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(sources).toHaveLength(1);
  });
});

describe("the console stream with a stored web session", () => {
  const settle = async (): Promise<void> => {
    for (let step = 0; step < 12; step += 1) {
      await Promise.resolve();
    }
  };

  function store(id: string): (next: string) => void {
    let stored = id;
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => (key === WEB_SESSION_STORAGE_KEY ? stored : null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    return (next: string) => {
      stored = next;
    };
  }

  function answer(chunks: readonly string[] = [], status = 200): Response {
    const encoder = new TextEncoder();
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
      },
    });
    return new Response(body, {
      status,
      headers:
        status === 200
          ? { "content-type": "text/event-stream; charset=utf-8" }
          : {},
    });
  }

  function frame(seq: number): string {
    return `event: tail\nid: attempt:a:runner:${seq}\ndata: ${JSON.stringify({
      schemaVersion: 1,
      source: { attemptId: "a", kind: "runner" },
      seq,
      at: "2026-01-01T00:00:00.000Z",
      kind: "message",
      summary: {},
      redaction: "none",
      text: `line ${seq}`,
    })}\n\n`;
  }

  it("does not retry after an unauthenticated answer", async () => {
    store("web-1");
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => answer([], 401),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const page = new Page();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/live/tail?attemptId=a");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { [WEB_SESSION_HEADER]: "web-1" },
    });
    expect(page.phase).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sources).toHaveLength(0);
  });

  it("retries a dropped stream from the last id", async () => {
    store("web-1");
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => answer([frame(1)]),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const page = new Page();
    await settle();
    expect([page.phase, page.rows]).toEqual(["offline", "last-known a1"]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      "/live/tail?attemptId=a&after=attempt%3Aa%3Arunner%3A1",
    );
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      headers: { [WEB_SESSION_HEADER]: "web-1" },
    });
    expect(String(fetchImpl.mock.calls[1]?.[0])).not.toContain("web-1");
    expect(sources).toHaveLength(0);
  });

  it("re-reads the stored session when the tab is shown again", async () => {
    const update = store("web-1");
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => answer(),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const page = new Page();
    await settle();
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      headers: { [WEB_SESSION_HEADER]: "web-1" },
    });
    hide();
    update("web-2");
    show();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      headers: { [WEB_SESSION_HEADER]: "web-2" },
    });
    expect(page.phase).toBe("offline");
    expect(sources).toHaveLength(0);
  });
});

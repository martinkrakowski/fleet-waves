import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const effectHarness = vi.hoisted(() => ({
  cleanup: null as null | (() => void),
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void)): void => {
    effectHarness.cleanup = effect() ?? null;
  },
  useRef: (value: unknown) => ({ current: value }),
}));

import { initialConsoleState, type ConsoleState } from "./console-view";
import { connectConsoleStream, useConsoleStream } from "./use-console-stream";

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly close = vi.fn();
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(handler);
    this.listeners.set(type, set);
  }

  emit(type: string, data: string, lastEventId = ""): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) {
      handler({ type, data, lastEventId });
    }
  }
}

function tailFrame(attemptId: string, seq: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    source: { attemptId, kind: "runner" },
    seq,
    at: "2026-01-01T00:00:00.000Z",
    kind: "message",
    summary: {},
    redaction: "none",
    text: "line",
  });
}

function controlFrame(
  control: string,
  id: string | null,
  reason = "attempt-stopped",
): string {
  return JSON.stringify({
    control,
    reason,
    target: id === null ? null : { type: "attempt", id },
  });
}

interface Fixture {
  readonly states: ConsoleState[];
  readonly stop: () => void;
  readonly documentStub: {
    visibilityState: string;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
  };
  readonly show: () => void;
  readonly hide: () => void;
  readonly source: (index?: number) => FakeEventSource | undefined;
  readonly state: () => ConsoleState;
}

function setup(targets: string[], configured = true): Fixture {
  const documentStub = {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("document", documentStub);
  const states: ConsoleState[] = [];
  const stop = connectConsoleStream({
    targets,
    configured,
    onState: (state) => states.push(state),
  });
  const show = (): void => {
    documentStub.visibilityState = "visible";
    for (const call of documentStub.addEventListener.mock.calls) {
      if (call[0] === "visibilitychange") {
        (call[1] as () => void)();
      }
    }
  };
  const hide = (): void => {
    documentStub.visibilityState = "hidden";
    for (const call of documentStub.addEventListener.mock.calls) {
      if (call[0] === "visibilitychange") {
        (call[1] as () => void)();
      }
    }
  };
  return {
    states,
    stop,
    documentStub,
    show,
    hide,
    source: (index = 0) => FakeEventSource.instances[index],
    state: () => states[states.length - 1] ?? initialConsoleState,
  };
}

describe("the console stream connection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  afterEach(() => {
    FakeEventSource.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens the stream once for the page's targets", () => {
    const fx = setup(["a", "b"]);
    expect(fx.source()?.url).toBe("/live/tail?attemptId=a&attemptId=b");
    expect(fx.state().phase).toBe("connecting");
  });

  it("closes the stream only when every target has ended", () => {
    const fx = setup(["a", "b"]);
    const first = fx.source();
    first?.emit("control", controlFrame("ended", "a"));
    expect(first?.close).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);

    first?.emit("control", controlFrame("ended", "b"));
    expect(first?.close).toHaveBeenCalled();
    expect(fx.state().phase).toBe("ended");

    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    fx.hide();
    fx.show();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("opens a refused stream again with a growing delay", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.emit("tail", tailFrame("a", 1), "1");
    first?.onerror?.();

    expect(fx.state().phase).toBe("offline");
    expect(first?.close).toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    const second = fx.source(1);
    expect(second?.url).toBe("/live/tail?attemptId=a&after=1");
    second?.onerror?.();

    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    const third = fx.source(2);
    expect(third).toBeDefined();
    third?.onerror?.();

    expect(fx.state().phase).toBe("offline");
    expect(fx.state().phase).not.toBe("ended");
    vi.advanceTimersByTime(4_000);
    expect(FakeEventSource.instances).toHaveLength(4);
  });

  it("does not reopen in a tight loop while a target is unavailable", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.emit("tail", tailFrame("a", 1), "1");
    first?.emit("control", controlFrame("unavailable", "a", "session-outage"));

    expect(first?.close).toHaveBeenCalled();
    expect(fx.state().phase).toBe("unavailable");

    vi.advanceTimersByTime(1_000);
    const second = fx.source(1);
    // The reopened stream reports the target's state again.
    second?.emit("tail", tailFrame("a", 1), "1");
    second?.emit("control", controlFrame("unavailable", "a", "session-outage"));

    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    const third = fx.source(2);
    expect(third).toBeDefined();
    third?.emit("control", controlFrame("unavailable", "a", "session-outage"));

    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(3);
    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(4);
  });

  it("recovers when an unavailable target sends a new row", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.emit("tail", tailFrame("a", 1), "1");
    first?.emit("control", controlFrame("unavailable", "a", "session-outage"));

    vi.advanceTimersByTime(1_000);
    const second = fx.source(1);
    second?.emit("tail", tailFrame("a", 1), "1");
    second?.emit("tail", tailFrame("a", 2), "2");
    second?.onopen?.();
    expect(fx.state().phase).toBe("open");

    second?.onerror?.();
    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("opens nothing when not configured or without a target", () => {
    const unconfigured = setup(["a"], false);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(unconfigured.state().phase).toBe("not-configured");
    unconfigured.hide();
    unconfigured.show();
    expect(FakeEventSource.instances).toHaveLength(0);

    const withoutTarget = setup([], true);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(withoutTarget.state().phase).toBe("idle");
  });

  it("counts a malformed frame and keeps the stream", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.emit("tail", "not json");
    first?.emit("control", "{");
    expect(fx.state().malformedFrames).toBe(2);
    expect(first?.close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("ignores a frame of another target", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.emit("tail", tailFrame("a", 1), "1");
    first?.onerror?.();

    vi.advanceTimersByTime(1_000);
    const second = fx.source(1);
    second?.emit("tail", tailFrame("b", 5), "9");
    second?.onerror?.();

    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    const third = fx.source(2);
    expect(third).toBeDefined();
    expect(fx.state().malformedFrames).toBe(0);
  });

  it("cancels a waiting retry on unmount", () => {
    const fx = setup(["a"]);
    fx.source()?.onerror?.();
    expect(vi.getTimerCount()).toBe(1);

    fx.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("closes the stream and cancels the retry while the tab is hidden", () => {
    const fx = setup(["a"]);
    const first = fx.source();
    first?.onerror?.();
    expect(vi.getTimerCount()).toBe(1);

    fx.hide();
    expect(vi.getTimerCount()).toBe(0);
    expect(first?.close).toHaveBeenCalled();

    fx.show();
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(fx.state().connection).toBe("connecting");
  });
});

describe("the console stream hook", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    FakeEventSource.instances = [];
    effectHarness.cleanup = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stops the connection when the effect is cleaned up", () => {
    useConsoleStream({ targets: ["a"], configured: true, onState: () => {} });
    expect(FakeEventSource.instances).toHaveLength(1);
    effectHarness.cleanup?.();
    effectHarness.cleanup = null;
    expect(FakeEventSource.instances[0]?.close).toHaveBeenCalled();
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

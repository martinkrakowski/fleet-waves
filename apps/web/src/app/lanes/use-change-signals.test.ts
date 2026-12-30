import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WEB_SESSION_HEADER, WEB_SESSION_STORAGE_KEY } from "../../lib/web-session";

const effectHarness = vi.hoisted(() => ({
  cleanup: null as null | (() => void),
  refresh: vi.fn(),
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void)): void => {
    effectHarness.cleanup = effect() ?? null;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: effectHarness.refresh }),
}));

import {
  CHANGE_SIGNAL_DEBOUNCE_MS,
  CHANGE_SIGNAL_PATH,
  CHANGE_SIGNAL_STABLE_MS,
  TODO_SIGNAL_KINDS,
  matchesSignalKind,
  parseSignalData,
  refreshDelayMs,
  resolveChangeSignalOptions,
  useChangeSignals,
} from "./use-change-signals";

function holey(): unknown[] {
  const a: unknown[] = ["a", "a"];
  delete a[0];
  return a;
}

describe("change-signal helpers", () => {
  it("parses an SSE data payload and rejects garbage", () => {
    expect(parseSignalData('{"seq":3,"kind":"attempt","id":"att_1"}')).toEqual({
      seq: 3,
      kind: "attempt",
      id: "att_1",
    });
    expect(parseSignalData("not json")).toBeNull();
    expect(parseSignalData("")).toBeNull();
  });

  it("refreshes a resync immediately and everything else after the debounce", () => {
    expect(refreshDelayMs("resync")).toBe(0);
    expect(refreshDelayMs("attempt")).toBe(CHANGE_SIGNAL_DEBOUNCE_MS);
  });
});

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe("parseSignalData hostile payloads", () => {
  it("refuses malformed and hostile signal payloads", () => {
    for (const text of [
      "{",
      "null",
      "1",
      "[]",
      '{"seq":1,"kind":"a","extra":1}',
      '{"seq":1,"kind":"a","__proto__":{"x":1}}',
      '{"seq":"1","kind":"a"}',
      '{"seq":1,"kind":2}',
      '{"seq":1,"kind":"a","id":3}',
      '{"kind":"a"}',
    ]) {
      expect(parseSignalData(text), text).toBeNull();
    }
    expect(parseSignalData(undefined as unknown as string)).toBeNull();
    expect(parseSignalData('{"seq":1,"kind":"a"}')).toEqual({
      seq: 1,
      kind: "a",
      id: null,
    });
    expect(parseSignalData('{"seq":1,"kind":"a","id":null}')?.id).toBeNull();
  });
});

describe("resolveChangeSignalOptions", () => {
  const off = { enabled: false, kinds: [] };

  it("keeps the default when there are no options", () => {
    expect(resolveChangeSignalOptions(undefined)).toEqual({
      enabled: true,
      kinds: undefined,
    });
    expect(resolveChangeSignalOptions({})).toEqual({
      enabled: true,
      kinds: undefined,
    });
    expect(resolveChangeSignalOptions({ kinds: ["a"], enabled: true })).toEqual(
      { enabled: true, kinds: ["a"] },
    );
    expect(resolveChangeSignalOptions({ enabled: false })).toEqual(off);
  });

  it("refuses hostile options with getter, extra key, __proto__ key, non-string kind element, or hole in kinds", () => {
    let calls = 0;
    const getter = {
      get enabled() {
        calls += 1;
        return true;
      },
    };
    const protoKey = JSON.parse('{"__proto__":{"x":1}}') as unknown;
    const cases: unknown[] = [
      null,
      1,
      "x",
      [],
      revokedProxy({}),
      getter,
      { extra: 1 },
      protoKey,
      { enabled: "yes" },
      { kinds: "a" },
      { kinds: [1] },
      { kinds: holey() },
      { kinds: new Array(1025).fill("a") },
      { kinds: { length: 0 } },
    ];
    for (const c of cases) {
      expect(resolveChangeSignalOptions(c)).toEqual(off);
    }
    expect(calls).toBe(0);
  });
});

describe("matchesSignalKind", () => {
  const sig = (kind: string) => ({ seq: 1, kind, id: null });

  it("filters signal kinds, always allows resync, and refuses hostile signal or kinds", () => {
    expect(matchesSignalKind(sig("owner-item"), ["owner-item"])).toBe(true);
    expect(matchesSignalKind(sig("attempt"), ["owner-item"])).toBe(false);
    expect(matchesSignalKind(sig("resync"), ["owner-item"])).toBe(true);
    expect(matchesSignalKind(sig("attempt"))).toBe(true);
    let calls = 0;
    const getter = {
      seq: 1,
      get kind() {
        calls += 1;
        return "resync";
      },
    };
    expect(matchesSignalKind(getter, undefined)).toBe(false);
    expect(calls).toBe(0);
    expect(matchesSignalKind(null)).toBe(false);
    expect(matchesSignalKind({ seq: NaN, kind: "resync" })).toBe(false);
    expect(matchesSignalKind({ seq: 1, kind: 1 })).toBe(false);
    expect(matchesSignalKind(revokedProxy({}), [])).toBe(false);
    expect(matchesSignalKind(sig("a"), ["a", 1])).toBe(false);
    expect(matchesSignalKind(sig("a"), holey())).toBe(false);
    expect(matchesSignalKind(sig("a"), null)).toBe(false);
    expect(matchesSignalKind(sig("a"), "a")).toBe(false);
  });

  it("lists the to-do kinds and always includes resync", () => {
    expect(TODO_SIGNAL_KINDS).toContain("resync");
    expect(TODO_SIGNAL_KINDS).toContain("owner-item");
  });
});

describe("change-signal retry lifecycle", () => {
  it("clears a waiting retry when hidden or unmounted", () => {
    class FakeEventSource {
      static instances: FakeEventSource[] = [];

      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      readonly addEventListener = vi.fn();
      readonly close = vi.fn();

      constructor(readonly url: string) {
        FakeEventSource.instances.push(this);
      }
    }

    const visibilityListeners = new Set<() => void>();
    const documentStub = {
      visibilityState: "visible",
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.add(listener);
        }
      }),
      removeEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === "visibilitychange") {
          visibilityListeners.delete(listener);
        }
      }),
    };
    const emitVisibilityChange = (): void => {
      for (const listener of visibilityListeners) {
        listener();
      }
    };

    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", documentStub);
    vi.stubGlobal("EventSource", FakeEventSource);

    try {
      useChangeSignals();

      const first = FakeEventSource.instances[0];
      expect(first).toBeDefined();
      first?.onerror?.();
      expect(vi.getTimerCount()).toBe(1);

      documentStub.visibilityState = "hidden";
      emitVisibilityChange();
      expect(vi.getTimerCount()).toBe(0);
      expect(first?.close).toHaveBeenCalled();

      documentStub.visibilityState = "visible";
      emitVisibilityChange();
      const second = FakeEventSource.instances[1];
      expect(second).toBeDefined();
      second?.onerror?.();
      expect(vi.getTimerCount()).toBe(1);

      effectHarness.cleanup?.();
      effectHarness.cleanup = null;
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(120_000);
      expect(FakeEventSource.instances).toHaveLength(2);
    } finally {
      effectHarness.cleanup?.();
      effectHarness.cleanup = null;
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("change-signal source wiring", () => {
  const LANES_DIR = join(import.meta.dirname);
  const read = (...parts: string[]) =>
    readFileSync(join(LANES_DIR, ...parts), "utf8");

  const client = read("lanes-client.tsx");

  it("adds signals next to the kept 30 s poll", () => {
    expect(client).toContain("useChangeSignals(");
    expect(client).toContain(
      "useAutoRefresh(data.source, data.fallbackReason)",
    );
    expect(client).toContain("refreshes on change signals");
    expect(client).toContain("30 s poll as fallback");
  });

  it("keeps the declared relay path and debounce", () => {
    expect(CHANGE_SIGNAL_PATH).toBe("/live/changes");
    expect(CHANGE_SIGNAL_DEBOUNCE_MS).toBe(250);
    expect(CHANGE_SIGNAL_STABLE_MS).toBe(10_000);
  });
});

describe("change-signal stored session", () => {
  class FakeEventSource {
    static instances: FakeEventSource[] = [];
    readonly addEventListener = vi.fn();
    readonly close = vi.fn();
    constructor(readonly url: string) {
      FakeEventSource.instances.push(this);
    }
  }

  const listeners = new Set<() => void>();
  const documentStub = {
    visibilityState: "visible",
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "visibilitychange") {
        listeners.add(listener);
      }
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "visibilitychange") {
        listeners.delete(listener);
      }
    }),
  };
  const emitVisibilityChange = (): void => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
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

  function stream(
    status = 200,
    end = false,
  ): {
    readonly response: Response;
    readonly push: (chunk: string) => void;
    readonly close: () => void;
  } {
    const encoder = new TextEncoder();
    let push: (chunk: string) => void = () => {};
    let close: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(encoder.encode(chunk));
        close = () => controller.close();
        if (end) {
          controller.close();
        }
      },
    });
    return {
      response: new Response(body, {
        status,
        headers:
          status === 200
            ? { "content-type": "text/event-stream; charset=utf-8" }
            : {},
      }),
      push: (chunk) => push(chunk),
      close: () => close(),
    };
  }

  beforeEach(() => {
    effectHarness.refresh.mockClear();
    listeners.clear();
    documentStub.visibilityState = "visible";
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", documentStub);
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  afterEach(() => {
    effectHarness.cleanup?.();
    effectHarness.cleanup = null;
    FakeEventSource.instances.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends the stored session in the header and refreshes on change signals", async () => {
    store("web-1");
    const opened = stream();
    const fetchImpl = vi.fn<typeof fetch>(async () => opened.response);
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/live/changes");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { [WEB_SESSION_HEADER]: "web-1" },
    });
    expect(FakeEventSource.instances).toHaveLength(0);
    opened.push('event: change\ndata: {"seq":1,"kind":"resync","id":null}\n\n');
    await settle();
    vi.advanceTimersByTime(0);
    expect(effectHarness.refresh).toHaveBeenCalledTimes(1);
  });

  it("sends the stored session in the header when EventSource is unavailable", async () => {
    store("web-1");
    vi.stubGlobal("EventSource", undefined);
    const opened = stream();
    const fetchImpl = vi.fn<typeof fetch>(async () => opened.response);
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      headers: { [WEB_SESSION_HEADER]: "web-1" },
    });
    opened.push('event: change\ndata: {"seq":1,"kind":"resync","id":null}\n\n');
    await settle();
    vi.advanceTimersByTime(0);
    expect(effectHarness.refresh).toHaveBeenCalledTimes(1);
  });

  it("uses the event source without a session and refreshes debounced", () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals({ kinds: ["attempt"] });
    expect(FakeEventSource.instances.map(({ url }) => url)).toEqual([CHANGE_SIGNAL_PATH]);
    expect(fetchImpl).not.toHaveBeenCalled();
    const listeners = new Map(
      FakeEventSource.instances[0]?.addEventListener.mock.calls as [string, (event: unknown) => void][],
    );
    expect([...listeners.keys()]).toEqual(["change", "message"]);
    const send = (type: string, kind: string): void =>
      listeners.get(type)?.({ type, data: JSON.stringify({ seq: 1, kind, id: null }) });
    send("change", "work-order");
    expect(vi.getTimerCount()).toBe(0);
    send("change", "attempt");
    send("message", "attempt");
    vi.advanceTimersByTime(CHANGE_SIGNAL_DEBOUNCE_MS - 1);
    expect(effectHarness.refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(effectHarness.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not retry after an unauthenticated answer", async () => {
    store("web-1");
    const fetchImpl = vi.fn<typeof fetch>(async () => stream(401).response);
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a dropped stream and re-reads the stored session when shown again", async () => {
    const update = store("web-1");
    const fetchImpl = vi.fn<typeof fetch>(async () => stream(200, true).response);
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    documentStub.visibilityState = "hidden";
    emitVisibilityChange();
    update("web-2");
    documentStub.visibilityState = "visible";
    emitVisibilityChange();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[2]?.[1]).toMatchObject({
      headers: { [WEB_SESSION_HEADER]: "web-2" },
    });
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("backs off when a live stream opens and drops before becoming stable", async () => {
    store("web-1");
    const fetchImpl = vi.fn<typeof fetch>(async () => stream(200, true).response);
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(1_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(1_999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(3_999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("resets backoff after a matching change signal or after the stability window", async () => {
    store("web-1");
    const opened: ReturnType<typeof stream>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const next = stream();
      opened.push(next);
      return next.response;
    });
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    opened[0]!.close();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(CHANGE_SIGNAL_STABLE_MS - 1);
    opened[1]!.close();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(CHANGE_SIGNAL_STABLE_MS);
    await settle();
    opened[2]!.close();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(4);

    opened[3]!.push('event: change\ndata: {"seq":1,"kind":"attempt","id":null}\n\n');
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CHANGE_SIGNAL_DEBOUNCE_MS);
    expect(effectHarness.refresh).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    opened[3]!.close();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("keeps backing off when every open sends a resync and drops, and still refreshes each time", async () => {
    store("web-1");
    const opened: ReturnType<typeof stream>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const next = stream();
      opened.push(next);
      return next.response;
    });
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals();
    await settle();
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      opened[index]!.push('event: change\ndata: {"seq":1,"kind":"resync","id":null}\n\n');
      await settle();
      opened[index]!.close();
      await settle();
      vi.advanceTimersByTime(wait - 1);
      await settle();
      expect(effectHarness.refresh).toHaveBeenCalledTimes(index + 1);
      expect(fetchImpl).toHaveBeenCalledTimes(index + 1);
      vi.advanceTimersByTime(1);
      await settle();
      expect(fetchImpl).toHaveBeenCalledTimes(index + 2);
    }
  });

  it("does not reset backoff on non-matching or malformed events and clears the stability timer on hide or unmount", async () => {
    store("web-1");
    const opened: ReturnType<typeof stream>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const next = stream();
      opened.push(next);
      return next.response;
    });
    vi.stubGlobal("fetch", fetchImpl);
    useChangeSignals({ kinds: ["attempt"] });
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    opened[0]!.close();
    await settle();
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    opened[1]!.push("event: change\ndata: not-json\n\n");
    opened[1]!.push('event: change\ndata: {"seq":1,"kind":"work-order","id":null}\n\n');
    await settle();
    expect(effectHarness.refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    opened[1]!.close();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_999);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(effectHarness.refresh).not.toHaveBeenCalled();

    expect(vi.getTimerCount()).toBe(1);
    documentStub.visibilityState = "hidden";
    emitVisibilityChange();
    expect(vi.getTimerCount()).toBe(0);

    documentStub.visibilityState = "visible";
    emitVisibilityChange();
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(1);

    effectHarness.cleanup?.();
    effectHarness.cleanup = null;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

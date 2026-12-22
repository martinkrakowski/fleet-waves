import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const effectHarness = vi.hoisted(() => ({
  cleanup: null as null | (() => void),
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void)): void => {
    effectHarness.cleanup = effect() ?? null;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import {
  CHANGE_SIGNAL_DEBOUNCE_MS,
  CHANGE_SIGNAL_PATH,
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

  const hook = read("use-change-signals.ts");
  const client = read("lanes-client.tsx");

  it("subscribes to the same-origin relay and refreshes debounced", () => {
    expect(hook).toContain("new EventSource(CHANGE_SIGNAL_PATH)");
    // The relay frames carry `event: change`; named SSE events never fire
    // `onmessage`, so the hook must listen for the named event as well.
    expect(hook).toContain('addEventListener("change", onSignal)');
    expect(hook).toContain("router.refresh()");
    expect(hook).toContain("matchesSignalKind(signal, kinds)");
    expect(hook).toContain("document.visibilityState");
    expect(hook).toContain("createRetrySchedule(");
    expect(hook).toContain("retrySchedule.failed(subscribe)");
    expect(hook).toContain("retrySchedule.opened()");
    expect(hook).toContain("retrySchedule.cancel()");
    expect(hook).toContain(".close()");
  });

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
  });
});

import { describe, expect, it, vi } from "vitest";

import {
  announcementOn,
  createAttemptWriteStore,
  FINISHED_ATTEMPT_LIMIT,
  IDLE_ATTEMPT_WRITE,
  spokenResult,
  attemptWrites,
  mayStart,
  useAttemptWrite,
  type AttemptWriteName,
} from "./attempt-write-state";

vi.mock("react", () => ({
  useSyncExternalStore: (subscribe: unknown, read: () => unknown, serverRead: () => unknown) => ({
    subscribe,
    read,
    serverRead,
  }),
}));

type Store = ReturnType<typeof createAttemptWriteStore>;

/** Starts a write that answers when the test says so. */
function held(store: Store, id: string, write: AttemptWriteName = "stop", reload = true) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const perform = vi.fn(async () => {
    await gate;
    const title = write === "stop" ? `${id} answered` : `${id} ${write} answered`;
    store.setBanner(id, write, { tone: "ok", title, detail: "detail" });
    store.finish(id, write, `${id} announced`, reload);
  });
  const done = store.start(id, write, write === "stop" ? "Stop" : write, perform, 1_000);
  return { perform, done, answer: () => (release(), done) };
}

describe("attempt write store", () => {
  it("keeps each attempt's write and result apart, with no subscriber left", async () => {
    const store = createAttemptWriteStore();
    const heard: string[] = [];
    store.subscribe(() => {})();
    store.onResult((id, text) => heard.push(`${id}:${text}`));
    const first = held(store, "a");
    const second = held(store, "__proto__");
    await second.answer();
    expect(store.get("a").stop).toMatchObject({ running: "stop", banner: null });
    expect(store.get("__proto__").stop.banner?.title).toBe("__proto__ answered");
    await first.answer();
    expect(store.get("a").stop.banner?.title).toBe("a answered");
    expect(heard).toEqual([
      "a:Stop started for attempt a",
      "__proto__:Stop started for attempt __proto__",
      "__proto__:__proto__ announced",
      "a:a announced",
    ]);
  });

  it("marks the write running while its answer is still held, with its start time", () => {
    const store = createAttemptWriteStore();
    const write = held(store, "a");
    expect(write.done).toBeInstanceOf(Promise);
    expect(write.perform).toHaveBeenCalledTimes(1);
    expect(store.get("a").stop).toMatchObject({ running: "stop", startedAtMs: 1_000 });
  });

  it("announces the start before a write that ends at once announces its result", () => {
    const store = createAttemptWriteStore();
    const heard: string[] = [];
    store.onResult((_, text) => heard.push(text));
    void store.start("a", "collect", "Collect artifacts", async () => store.finish("a", "collect", "refused", false), 0);
    expect(heard).toEqual(["Collect artifacts started for attempt a", "refused"]);
  });

  it("starts one write for two confirms in the same tick, of either kind", async () => {
    const store = createAttemptWriteStore();
    const heard: string[] = [];
    store.onResult((_, text) => heard.push(text));
    const write = held(store, "a");
    expect(store.start("a", "acceptance", "Request acceptance", write.perform, 2_000)).toBeNull();
    expect(heard).toEqual(["Stop started for attempt a"]);
    expect(store.get("a").stop.startedAtMs).toBe(1_000);
    await write.answer();
    expect(write.perform).toHaveBeenCalledTimes(1);
  });

  it("keeps a result until the next write starts, and asks for one reload", async () => {
    const store = createAttemptWriteStore();
    await held(store, "a").answer();
    expect([store.takeReload("a"), store.takeReload("a")]).toEqual([true, false]);
    expect(store.get("a").stop.banner?.title).toBe("a answered");
    held(store, "a");
    expect(store.get("a").stop.banner).toBeNull();
  });

  it("ends a write that throws as outcome unknown, not as running for ever", async () => {
    const store = createAttemptWriteStore();
    await store.start("a", "stop", "Stop", () => Promise.reject(new Error("boom")), 0);
    expect(store.get("a")).toMatchObject({ stop: { running: null }, reload: true });
    expect(store.get("a").stop.banner?.title).toBe("Stop: no answer");
  });

  it("says once that a write with a long limit has no answer after 10 s", async () => {
    const store = createAttemptWriteStore();
    const heard: string[] = [];
    store.onResult((_, text) => heard.push(text));
    store.noteSlow("a", "stop", "Stop", 150_000, 60_000);
    const write = held(store, "a");
    for (const nowMs of [10_999, 11_000, 12_000]) store.noteSlow("a", "stop", "Stop", 150_000, nowMs);
    expect(heard.slice(1)).toEqual(["Stop: no answer after 10 seconds, still waiting"]);
    await write.answer();
    void held(store, "a");
    store.noteSlow("a", "stop", "Stop", 10_000, 60_000);
    expect(heard).toHaveLength(4);
    store.noteSlow("a", "stop", "Stop", 150_000, 60_000);
    expect(heard).toHaveLength(5);
  });

  it("stops telling a result listener that unsubscribed", async () => {
    const store = createAttemptWriteStore();
    const heard = vi.fn();
    store.onResult(heard)();
    await held(store, "a").answer();
    expect(heard).not.toHaveBeenCalled();
  });

  it("drops the oldest finished result over the limit, never a running one", async () => {
    const store = createAttemptWriteStore();
    held(store, "stuck");
    const late = held(store, "late");
    for (let index = 0; index < FINISHED_ATTEMPT_LIMIT; index += 1) {
      await held(store, `done-${index}`).answer();
    }
    await late.answer();
    expect(store.get("done-0")).toBe(IDLE_ATTEMPT_WRITE);
    expect(store.get("late").stop.banner).not.toBeNull();
    expect(store.get("stuck").stop.running).toBe("stop");
  });

  it("says title and detail, keeping a server's lower-case detail as it is", () => {
    const said = [
      { title: "Stop failed", detail: "no web session is stored in this tab" },
      { title: "Stop refused", detail: "run-owned" },
      { title: "Acceptance rejected.", detail: "head moved." },
    ].map((banner) => spokenResult({ tone: "warn", ...banner }));
    expect(said).toEqual([
      "Stop failed: no web session is stored in this tab",
      "Stop refused: run-owned",
      "Acceptance rejected: head moved.",
    ]);
  });

  it("names the written attempt only when another one is shown", () => {
    const heard = ["a", "b"].map((shown) => announcementOn(shown, "a", "Done."));
    expect(heard).toEqual(["Done.", "Attempt a: Done."]);
  });
});

const OTHERS = ["reconcile", "collect", "acceptance"] as const;

describe("a stop beside another write", () => {
  it.each(OTHERS)("starts while %s waits, once", (write) => {
    const store = createAttemptWriteStore();
    held(store, "a", write);
    expect(mayStart(store.get("a"), "stop")).toBe(true);
    expect(held(store, "a").perform).toHaveBeenCalledTimes(1);
    expect(store.get("a")).toMatchObject({ action: { running: write }, stop: { running: "stop" } });
    const second = held(store, "a");
    expect(second.done).toBeNull();
    expect(second.perform).not.toHaveBeenCalled();
  });

  it.each(OTHERS)("keeps %s from starting while a stop, or any other write, waits", (write) => {
    for (const running of ["stop", ...OTHERS] as const) {
      const store = createAttemptWriteStore();
      held(store, "a", running);
      const next = held(store, "a", write);
      expect(next.done).toBeNull();
      expect(next.perform).not.toHaveBeenCalled();
    }
  });

  it.each(OTHERS)("keeps the stop waiting, and all others back, when the answer of %s comes first", async (write) => {
    const store = createAttemptWriteStore();
    const other = held(store, "a", write);
    const stop = held(store, "a", "stop", false);
    await other.answer();
    expect(store.get("a").stop).toEqual({ running: "stop", startedAtMs: 1_000, banner: null });
    expect(store.get("a").action).toMatchObject({ running: null, banner: { title: `a ${write} answered` } });
    for (const next of ["stop", ...OTHERS] as const) expect(held(store, "a", next).done).toBeNull();
    await stop.answer();
    expect(store.get("a").action.banner?.title).toBe(`a ${write} answered`);
    expect(store.get("a").stop).toMatchObject({ running: null, banner: { title: "a answered" } });
    // The stop asked for no reload; the one the other write asked for is still due.
    expect(store.takeReload("a")).toBe(true);
  });

  it.each(OTHERS)("keeps the result of the stop when the answer of %s comes last", async (write) => {
    const store = createAttemptWriteStore();
    const other = held(store, "a", write);
    await held(store, "a").answer();
    expect(store.get("a").action).toEqual({ running: write, startedAtMs: 1_000, banner: null });
    for (const next of OTHERS) expect(held(store, "a", next).done).toBeNull();
    expect(mayStart(store.get("a"), "stop")).toBe(true);
    await other.answer();
    expect(store.get("a").stop.banner?.title).toBe("a answered");
    expect(store.get("a").action.banner?.title).toBe(`a ${write} answered`);
    held(store, "a", write);
    expect([store.get("a").action.banner, store.get("a").stop.banner]).toEqual([null, null]);
  });

  it("ends only the write that throws as unknown", async () => {
    const store = createAttemptWriteStore();
    const failing = store.start("a", "collect", "Collect artifacts", () => Promise.reject(new Error("boom")), 0);
    held(store, "a");
    await failing;
    expect(store.get("a").action.banner?.title).toBe("Collect artifacts: no answer");
    expect(store.get("a").stop).toMatchObject({ running: "stop", banner: null });
  });

  it("says for each of the two writes that it has no answer yet", () => {
    const store = createAttemptWriteStore();
    held(store, "a", "collect");
    held(store, "a");
    const heard: string[] = [];
    store.onResult((_, text) => heard.push(text));
    for (const nowMs of [11_000, 12_000]) {
      store.noteSlow("a", "collect", "Collect", 150_000, nowMs);
      store.noteSlow("a", "stop", "Stop", 150_000, nowMs);
    }
    expect(heard).toEqual(["Collect", "Stop"].map((label) => `${label}: no answer after 10 seconds, still waiting`));
  });

  it("does not drop an attempt whose other write still runs", async () => {
    const store = createAttemptWriteStore();
    held(store, "a", "collect");
    await held(store, "a").answer();
    for (let index = 0; index <= FINISHED_ATTEMPT_LIMIT; index += 1) await held(store, `done-${index}`).answer();
    expect(store.get("a").action.running).toBe("collect");
  });
});

describe("attempt write subscribers", () => {
  it("calls a subscriber at the start and the finish, and not after it unsubscribed", async () => {
    const store = createAttemptWriteStore();
    const seen: unknown[] = [];
    const unsubscribe = store.subscribe(() => seen.push(store.get("a").stop.running));
    const write = held(store, "a");
    expect(seen).toEqual(["stop"]);
    await write.answer();
    expect(seen.at(-1)).toBeNull();
    const calls = seen.length;
    unsubscribe();
    await held(store, "a").answer();
    expect(seen).toHaveLength(calls);
  });

  it("gives the hook its own attempt and a stable server snapshot", async () => {
    const hook = (id: string) =>
      useAttemptWrite(id) as unknown as { subscribe: unknown; read: () => unknown; serverRead: () => unknown };
    const own = hook("hook-own");
    await attemptWrites.start("hook-other", "stop", "Stop", async () => {}, 0);
    expect(own.read()).toBe(IDLE_ATTEMPT_WRITE);
    expect(hook("hook-other").read()).toBe(attemptWrites.get("hook-other"));
    expect(own.subscribe).toBe(attemptWrites.subscribe);
    expect(hook("hook-other").serverRead()).toBe(IDLE_ATTEMPT_WRITE);
    expect(own.serverRead()).toBe(own.serverRead());
  });
});

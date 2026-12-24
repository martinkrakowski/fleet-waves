import { describe, expect, it, vi } from "vitest";

import {
  announcementOn,
  createAttemptWriteStore,
  FINISHED_ATTEMPT_LIMIT,
  IDLE_ATTEMPT_WRITE,
  attemptWrites,
  useAttemptWrite,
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
function held(store: Store, id: string) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const perform = vi.fn(async () => {
    await gate;
    store.setBanner(id, { tone: "ok", title: `${id} answered`, detail: "detail" });
    store.finish(id, `${id} announced`, true);
  });
  const done = store.run(id, "stop", "Stop", perform);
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
    expect(store.get("a")).toMatchObject({ running: "stop", banner: null });
    expect(store.get("__proto__").banner?.title).toBe("__proto__ answered");
    await first.answer();
    expect(store.get("a").banner?.title).toBe("a answered");
    expect(heard).toEqual(["__proto__:__proto__ announced", "a:a announced"]);
  });

  it("starts one write for two confirms in the same tick, of either kind", async () => {
    const store = createAttemptWriteStore();
    const write = held(store, "a");
    const second = store.run("a", "acceptance", "Request acceptance", write.perform);
    await write.answer();
    expect([await write.done, await second]).toEqual([true, false]);
    expect(write.perform).toHaveBeenCalledTimes(1);
  });

  it("keeps a result until the next write starts, and asks for one reload", async () => {
    const store = createAttemptWriteStore();
    await held(store, "a").answer();
    expect([store.takeReload("a"), store.takeReload("a")]).toEqual([true, false]);
    expect(store.get("a").banner?.title).toBe("a answered");
    held(store, "a");
    expect(store.get("a").banner).toBeNull();
  });

  it("ends a write that throws as outcome unknown, not as running for ever", async () => {
    const store = createAttemptWriteStore();
    await store.run("a", "stop", "Stop", () => Promise.reject(new Error("boom")));
    expect(store.get("a")).toMatchObject({ running: null, reload: true });
    expect(store.get("a").banner?.title).toBe("Stop outcome unknown");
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
    expect(store.get("late").banner).not.toBeNull();
    expect(store.get("stuck").running).toBe("stop");
  });

  it("names the written attempt only when another one is shown", () => {
    const heard = ["a", "b"].map((shown) => announcementOn(shown, "a", "Done."));
    expect(heard).toEqual(["Done.", "Attempt a: Done."]);
  });
});

describe("attempt write subscribers", () => {
  it("calls a subscriber at the start and the finish, and not after it unsubscribed", async () => {
    const store = createAttemptWriteStore();
    const seen: unknown[] = [];
    const unsubscribe = store.subscribe(() => seen.push(store.get("a").running));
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
    await attemptWrites.run("hook-other", "stop", "Stop", async () => {});
    expect(own.read()).toBe(IDLE_ATTEMPT_WRITE);
    expect(hook("hook-other").read()).toBe(attemptWrites.get("hook-other"));
    expect(own.subscribe).toBe(attemptWrites.subscribe);
    expect(hook("hook-other").serverRead()).toBe(IDLE_ATTEMPT_WRITE);
    expect(own.serverRead()).toBe(own.serverRead());
  });
});

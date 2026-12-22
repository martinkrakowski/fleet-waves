/**
 * Unit tests for the watch panel's poller (`watch-client.ts`).
 *
 * The poller is the part of the watch panel that needs real tests: the serial
 * poll loop, the cursor, the refusals and the cleanup. The panel itself is
 * rendered by the view unit, which reads the component source.
 *
 * Every answer below is untrusted and every transport is a fake: nothing here
 * touches the network, and no answer is ever allowed to pass as an empty
 * `ok`.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_WATCH_POLL_MS,
  WATCH_FETCH_TIMEOUT_MS,
  applyWatchPollOutcome,
  createWatchController,
  initialWatchState,
  pollWatchOnce,
  type WatchFetch,
  type WatchPanelState,
  type WatchResponse,
  type WatchTimerHandle,
} from "./watch-client";

/** A run id the local pattern accepts: `run-` + one digit + 25 ULID characters. */
const RUN_ID = `run-01JB${"0".repeat(22)}`;

/** Another accepted run id, for a run change. */
const OTHER_RUN_ID = `run-01JB${"1".repeat(22)}`;

/** A well-formed `ok` answer with the given lines. */
function okBody(
  lines: readonly string[],
  nextCursor: number,
  eof = false,
): unknown {
  return {
    operationId: "operation-1",
    code: "OK",
    result: {
      outcome: "ok",
      exitCode: 0,
      lines,
      nextCursor,
      eof,
      redactedCount: 0,
    },
  };
}

/** A typed envelope around a result. */
function envelope(code: string, result: unknown): unknown {
  return { operationId: "operation-1", code, result };
}

/** A JSON answer of the fake transport. */
function jsonResponse(status: number, body: unknown): WatchResponse {
  return { status, json: () => Promise.resolve(body) };
}

/** A promise a test settles by hand. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

/** A promise the test settles by hand. */
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Lets every pending promise continuation run before the next assertion. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** The timers of a controller: the test decides when a poll is due. */
class FakeTimers {
  private nextHandle = 1;
  private readonly pending = new Map<WatchTimerHandle, () => void>();

  readonly set = (callback: () => void): WatchTimerHandle => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.pending.set(handle, callback);
    return handle;
  };

  readonly clear = (handle: WatchTimerHandle): void => {
    this.pending.delete(handle);
  };

  get scheduled(): number {
    return this.pending.size;
  }

  /** Runs every poll that is due, as the browser's timer would. */
  tick(): void {
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) {
      callback();
    }
  }
}

/** One read the fake transport was asked for. */
interface RecordedCall {
  readonly url: string;
  readonly signal: AbortSignal;
}

describe("watch panel poller", () => {
  it("advances cursor on ok polls and recovers cursor on cursor-expired with a gap notice", async () => {
    const bodies: unknown[] = [
      okBody(["first", "second"], 12),
      okBody(["third"], 13),
      envelope("CURSOR_EXPIRED", {
        outcome: "cursor-expired",
        exitCode: 1,
        earliestCursor: 40,
      }),
    ];
    const urls: string[] = [];
    const fetchImpl: WatchFetch = (url) => {
      urls.push(url);
      const body = bodies.shift();
      return Promise.resolve(jsonResponse(200, body));
    };

    const first = await pollWatchOnce(initialWatchState(RUN_ID), { fetchImpl });
    expect(first.status).toBe("streaming");
    expect(first.lines).toEqual(["first", "second"]);
    expect(first.cursor).toBe(12);
    expect(first.eof).toBe(false);
    expect(first.reason).toBeNull();
    expect(urls[0]).toBe(`/conductor/watch?runId=${RUN_ID}`);

    const second = await pollWatchOnce(first, { fetchImpl });
    expect(second.lines).toEqual(["first", "second", "third"]);
    expect(second.cursor).toBe(13);
    expect(urls[1]).toBe(`/conductor/watch?runId=${RUN_ID}&cursor=12`);

    const third = await pollWatchOnce(second, { fetchImpl });
    expect(third.status).toBe("cursor-expired");
    expect(third.cursor).toBe(40);
    expect(third.notice).toBe("earlier output expired; resumed at cursor 40");
    expect(third.lines).toEqual(["first", "second", "third"]);
    expect(third.reason).toBeNull();

    // The same transition as a pure function: the cursor recovers and the gap
    // is named, so dropped lines are never hidden.
    const recovered = applyWatchPollOutcome(first, {
      outcome: "cursor-expired",
      earliestCursor: 40,
    });
    expect(recovered.cursor).toBe(40);
    expect(recovered.notice).toBe("earlier output expired; resumed at cursor 40");
    expect(recovered.lines).toEqual(["first", "second"]);
  });

  it("surfaces unavailable, not-found, budget-exhausted, refused, and transport failures without treating unknown as ok", async () => {
    const read = (response: WatchResponse) =>
      pollWatchOnce(initialWatchState(RUN_ID), {
        fetchImpl: () => Promise.resolve(response),
      });

    for (const reason of ["unreadable", "transport-error", "timeout"] as const) {
      const unavailable = await read(
        jsonResponse(
          200,
          envelope("UNAVAILABLE", {
            outcome: "unavailable",
            exitCode: 1,
            reason,
          }),
        ),
      );
      expect(unavailable.status).toBe("unavailable");
      expect(unavailable.reason).toBe(reason);
      expect(unavailable.lines).toEqual([]);
    }

    const notFound = await read(
      jsonResponse(
        404,
        envelope("NOT_FOUND", { outcome: "not-found", exitCode: 1 }),
      ),
    );
    expect(notFound.status).toBe("not-found");
    expect(notFound.reason).toBe("no run log is recorded for this run yet");

    const budget = await read(
      jsonResponse(
        429,
        envelope("BUDGET_EXHAUSTED", {
          outcome: "budget-exhausted",
          exitCode: 1,
        }),
      ),
    );
    expect(budget.status).toBe("budget-exhausted");
    expect(budget.reason).toBe("the watch read budget is exhausted");

    const refused = await read(
      jsonResponse(
        400,
        envelope("INVALID_REQUEST", {
          outcome: "refused",
          exitCode: 1,
          reasonCode: "invalid-request",
        }),
      ),
    );
    expect(refused.status).toBe("refused");
    expect(refused.reason).toBe("invalid-request");

    const notImplemented = await read(jsonResponse(501, null));
    expect(notImplemented.status).toBe("not-configured");
    expect(notImplemented.lines).toEqual([]);

    const badGateway = await read(jsonResponse(502, null));
    expect(badGateway.status).toBe("unavailable");
    expect(badGateway.reason).toBe("the watch endpoint answered 502");
    expect(badGateway.lines).toEqual([]);

    // An error status carrying a well-formed `ok` envelope is still an error:
    // the HTTP status is authoritative and never becomes a successful stream.
    const notImplementedWithOk = await read(jsonResponse(501, okBody(["a"], 1)));
    expect(notImplementedWithOk.status).toBe("not-configured");
    expect(notImplementedWithOk.lines).toEqual([]);
    expect(notImplementedWithOk.cursor).toBeNull();

    const badGatewayWithOk = await read(jsonResponse(502, okBody(["a"], 1)));
    expect(badGatewayWithOk.status).toBe("unavailable");
    expect(badGatewayWithOk.reason).toBe("the watch endpoint answered 502");
    expect(badGatewayWithOk.lines).toEqual([]);
    expect(badGatewayWithOk.cursor).toBeNull();

    // A failed transport never echoes the failure text.
    const transport = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () => Promise.reject(new Error("upstream said secret-token-abc")),
    });
    expect(transport.status).toBe("unavailable");
    expect(transport.reason).not.toContain("secret-token-abc");
    expect(transport.lines).toEqual([]);

    // A late answer cannot turn an expired request into an ok answer.
    const timedOut = await pollWatchOnce(initialWatchState(RUN_ID), {
      timeoutMs: 1,
      fetchImpl: () =>
        new Promise<WatchResponse>((resolve) => {
          setTimeout(() => resolve(jsonResponse(200, okBody(["late"], 1))), 10);
        }),
    });
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.reason).toContain("timed out");
    expect(timedOut.lines).toEqual([]);

    // A body that is not JSON is never an empty stream.
    const unreadable = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () =>
        Promise.resolve({
          status: 200,
          json: () => Promise.reject(new Error("not json")),
        }),
    });
    expect(unreadable.status).toBe("unavailable");
    expect(unreadable.lines).toEqual([]);

    // An answer the mapper does not know is never an empty stream.
    const unknown = await read(
      jsonResponse(200, { code: "SOMETHING_NEW", result: { outcome: "ok" } }),
    );
    expect(unknown.status).toBe("unavailable");
    expect(unknown.lines).toEqual([]);
    expect(unknown.noOutputYet).toBe(false);

    // The proxy's own refusal: an unconfigured boundary is not an empty stream.
    const unconfigured = await read(
      jsonResponse(503, { reason: "api boundary is not configured" }),
    );
    expect(unconfigured.status).toBe("not-configured");
    expect(unconfigured.lines).toEqual([]);

    // A body whose reflection throws is refused, never read as an answer.
    const hostile = await read(
      jsonResponse(
        200,
        new Proxy(
          {},
          {
            getPrototypeOf: () => {
              throw new Error("hostile trap");
            },
          },
        ),
      ),
    );
    expect(hostile.status).toBe("unavailable");
    expect(hostile.lines).toEqual([]);
  });

  it("a slow poll does not overlap or append duplicate lines, and a response after a runId change or unmount is ignored", async () => {
    const timers = new FakeTimers();
    const calls: RecordedCall[] = [];
    const answers: Deferred<WatchResponse>[] = [];
    const fetchImpl: WatchFetch = (url, init) => {
      calls.push({ url, signal: init.signal });
      const answer = answers.shift();
      if (answer === undefined) {
        return Promise.reject(new Error("no answer was prepared"));
      }
      return answer.promise;
    };
    const published: WatchPanelState[] = [];
    const controller = createWatchController({
      runId: RUN_ID,
      configured: true,
      fetchImpl,
      setTimer: timers.set,
      clearTimer: timers.clear,
      isVisible: () => true,
      onState: (state) => published.push(state),
    });

    const first = deferred<WatchResponse>();
    answers.push(first);
    controller.start();
    expect(calls.length).toBe(1);

    // A manual refresh while the read is in flight is skipped: the poll is
    // serial, so no second read starts and no line is appended twice.
    controller.refresh();
    expect(calls.length).toBe(1);

    first.resolve(jsonResponse(200, okBody(["line-1"], 1)));
    await flush();
    expect(calls.length).toBe(1);
    expect(published[published.length - 1].lines).toEqual(["line-1"]);
    expect(published[published.length - 1].cursor).toBe(1);

    // The scheduled poll asks for the next cursor and appends the new line.
    const second = deferred<WatchResponse>();
    answers.push(second);
    timers.tick();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toBe(`/conductor/watch?runId=${RUN_ID}&cursor=1`);

    second.resolve(jsonResponse(200, okBody(["line-2"], 2)));
    await flush();
    expect(published[published.length - 1].lines).toEqual(["line-1", "line-2"]);
    expect(published[published.length - 1].cursor).toBe(2);

    // A read that answers after the run changed is dropped.
    const stale = deferred<WatchResponse>();
    answers.push(stale);
    timers.tick();
    expect(calls.length).toBe(3);

    const afterChange = deferred<WatchResponse>();
    answers.push(afterChange);
    controller.setRunId(OTHER_RUN_ID);
    expect(calls.length).toBe(4);
    expect(calls[2].signal.aborted).toBe(true);
    expect(calls[3].url).toBe(`/conductor/watch?runId=${OTHER_RUN_ID}`);

    stale.resolve(jsonResponse(200, okBody(["stale-line"], 3)));
    await flush();
    expect(
      published.some((state) => state.lines.includes("stale-line")),
    ).toBe(false);
    expect(published[published.length - 1].runId).toBe(OTHER_RUN_ID);

    afterChange.resolve(jsonResponse(200, okBody(["new-line"], 1)));
    await flush();
    expect(published[published.length - 1].lines).toEqual(["new-line"]);

    // A read that answers after the panel was unmounted is dropped as well.
    const afterUnmount = deferred<WatchResponse>();
    answers.push(afterUnmount);
    timers.tick();
    expect(calls.length).toBe(5);

    controller.stop();
    expect(calls[4].signal.aborted).toBe(true);
    expect(timers.scheduled).toBe(0);

    afterUnmount.resolve(jsonResponse(200, okBody(["unmounted-line"], 2)));
    await flush();
    expect(
      published.some((state) => state.lines.includes("unmounted-line")),
    ).toBe(false);
  });

  it("clear while a read is in flight drops that read and restarts from the beginning", async () => {
    const timers = new FakeTimers();
    const calls: RecordedCall[] = [];
    const answers: Deferred<WatchResponse>[] = [];
    const fetchImpl: WatchFetch = (url, init) => {
      calls.push({ url, signal: init.signal });
      const answer = answers.shift();
      if (answer === undefined) {
        return Promise.reject(new Error("no answer was prepared"));
      }
      return answer.promise;
    };
    const published: WatchPanelState[] = [];
    const controller = createWatchController({
      runId: RUN_ID,
      configured: true,
      fetchImpl,
      setTimer: timers.set,
      clearTimer: timers.clear,
      isVisible: () => true,
      onState: (state) => published.push(state),
    });

    // The first read answers: the panel holds one line at cursor 1.
    const first = deferred<WatchResponse>();
    answers.push(first);
    controller.start();
    first.resolve(jsonResponse(200, okBody(["line-1"], 1)));
    await flush();
    expect(published[published.length - 1].lines).toEqual(["line-1"]);

    // The second read is in flight when the operator clears the panel.
    const second = deferred<WatchResponse>();
    answers.push(second);
    timers.tick();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toBe(`/conductor/watch?runId=${RUN_ID}&cursor=1`);

    const publishedBefore = published.length;
    controller.clear();
    expect(calls[1].signal.aborted).toBe(true);
    expect(timers.scheduled).toBe(1);
    expect(published.length).toBe(publishedBefore + 1);
    expect(published[published.length - 1].lines).toEqual([]);
    expect(published[published.length - 1].cursor).toBeNull();

    // The read in flight answers late: it is dropped, never published over
    // the cleared state, and the old lines or cursor never come back.
    second.resolve(jsonResponse(200, okBody(["line-2"], 2)));
    await flush();
    expect(published.length).toBe(publishedBefore + 1);
    expect(published[published.length - 1].lines).toEqual([]);
    expect(published[published.length - 1].cursor).toBeNull();

    // The next poll restarts from the beginning of the retained log.
    const third = deferred<WatchResponse>();
    answers.push(third);
    timers.tick();
    expect(calls.length).toBe(3);
    expect(calls[2].url).toBe(`/conductor/watch?runId=${RUN_ID}`);

    third.resolve(jsonResponse(200, okBody(["line-3"], 1)));
    await flush();
    expect(published[published.length - 1].lines).toEqual(["line-3"]);
    expect(published[published.length - 1].cursor).toBe(1);
  });

  it("pauses while the document is hidden and while paused, and clears its timer and request on unmount", async () => {
    const timers = new FakeTimers();
    let visible = false;
    const calls: RecordedCall[] = [];
    const answers: Deferred<WatchResponse>[] = [];
    const fetchImpl: WatchFetch = (url, init) => {
      calls.push({ url, signal: init.signal });
      const answer = answers.shift();
      if (answer === undefined) {
        return Promise.reject(new Error("no answer was prepared"));
      }
      return answer.promise;
    };
    const published: WatchPanelState[] = [];
    const controller = createWatchController({
      runId: RUN_ID,
      configured: true,
      fetchImpl,
      setTimer: timers.set,
      clearTimer: timers.clear,
      isVisible: () => visible,
      onState: (state) => published.push(state),
    });

    controller.start();
    expect(calls.length).toBe(0);
    expect(timers.scheduled).toBe(1);

    // The document is still hidden: the loop stays alive but reads nothing.
    timers.tick();
    expect(calls.length).toBe(0);
    expect(timers.scheduled).toBe(1);

    visible = true;
    const answer = deferred<WatchResponse>();
    answers.push(answer);
    timers.tick();
    expect(calls.length).toBe(1);

    // Paused: the timer is cleared and no further read is made.
    controller.pause();
    expect(timers.scheduled).toBe(0);
    expect(published[published.length - 1].paused).toBe(true);
    timers.tick();
    expect(calls.length).toBe(1);

    // Resumed: the poll reads again.
    const resumed = deferred<WatchResponse>();
    answers.push(resumed);
    controller.resume();
    expect(calls.length).toBe(2);
    expect(published[published.length - 1].paused).toBe(false);

    // Unmounted: the timer is cleared and the read in flight is aborted.
    controller.stop();
    expect(timers.scheduled).toBe(0);
    expect(calls[1].signal.aborted).toBe(true);

    const publishedBefore = published.length;
    resumed.resolve(jsonResponse(200, okBody(["late-line"], 1)));
    await flush();
    expect(published.length).toBe(publishedBefore);
  });

  it("refuses an invalid runId locally without fetching", async () => {
    let called = 0;
    const fetchImpl: WatchFetch = () => {
      called += 1;
      return Promise.resolve(jsonResponse(200, okBody(["never"], 1)));
    };

    const state = await pollWatchOnce(initialWatchState("not-a-run-id"), {
      fetchImpl,
    });
    expect(called).toBe(0);
    expect(state.status).toBe("refused");
    expect(state.reason).toBe("the run id is not a run id");
    expect(state.lines).toEqual([]);

    // The controller refuses the same way and asks for nothing.
    const timers = new FakeTimers();
    const controller = createWatchController({
      runId: "not-a-run-id",
      configured: true,
      fetchImpl,
      setTimer: timers.set,
      clearTimer: timers.clear,
      isVisible: () => true,
      onState: () => undefined,
    });
    controller.start();
    await flush();
    expect(called).toBe(0);
  });

  it("makes no fetch when configured is false", async () => {
    let called = 0;
    const fetchImpl: WatchFetch = () => {
      called += 1;
      return Promise.resolve(jsonResponse(200, okBody([], 0)));
    };
    const timers = new FakeTimers();
    const published: WatchPanelState[] = [];
    const controller = createWatchController({
      runId: RUN_ID,
      configured: false,
      fetchImpl,
      setTimer: timers.set,
      clearTimer: timers.clear,
      isVisible: () => true,
      onState: (state) => published.push(state),
    });

    controller.start();
    await flush();
    expect(called).toBe(0);
    expect(timers.scheduled).toBe(0);
    expect(published[published.length - 1].status).toBe("not-configured");

    // Even an explicit refresh makes no request.
    controller.refresh();
    await flush();
    expect(called).toBe(0);

    expect(DEFAULT_WATCH_POLL_MS).toBe(2_000);
    expect(WATCH_FETCH_TIMEOUT_MS).toBe(5_000);
  });

  it("flags not-found and an empty ok at cursor 0 separately from a live stream", async () => {
    const empty = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () => Promise.resolve(jsonResponse(200, okBody([], 0))),
    });
    expect(empty.status).toBe("streaming");
    expect(empty.noOutputYet).toBe(true);
    expect(empty.lines).toEqual([]);
    expect(empty.cursor).toBe(0);

    const missing = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse(
            404,
            envelope("NOT_FOUND", { outcome: "not-found", exitCode: 1 }),
          ),
        ),
    });
    expect(missing.status).toBe("not-found");
    expect(missing.noOutputYet).toBe(false);
    expect(missing.lines).toEqual([]);

    const live = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () => Promise.resolve(jsonResponse(200, okBody(["a line"], 1))),
    });
    expect(live.status).toBe("streaming");
    expect(live.noOutputYet).toBe(false);
    expect(live.lines).toEqual(["a line"]);

    // The end of the retained log is its own status and keeps the lines.
    const ended = await pollWatchOnce(initialWatchState(RUN_ID), {
      fetchImpl: () => Promise.resolve(jsonResponse(200, okBody(["a line"], 1, true))),
    });
    expect(ended.status).toBe("eof");
    expect(ended.eof).toBe(true);
    expect(ended.lines).toEqual(["a line"]);
  });
});

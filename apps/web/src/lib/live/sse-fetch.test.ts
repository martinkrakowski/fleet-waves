import { describe, expect, it, vi } from "vitest";

import { WEB_SESSION_HEADER } from "../web-session";
import {
  InvalidEventNamesError,
  MAX_LIVE_SESSION_ID_LENGTH,
  MAX_SSE_DATA_BYTES,
  MAX_SSE_OTHER_BYTES,
  openLiveStream,
  type LiveStreamEvent,
  type LiveStreamFailure,
  type OpenLiveStreamOptions,
} from "./sse-fetch";

/**
 * Hostile input is read once, at the boundary in `openLiveStream`; no codec is
 * added. `parseSignalData` and `parseTailFrame` still decode the parsed text, so
 * text that does not parse, a missing field, a `null` and a wrong type are their
 * typed results and are not tested here. Every refusal of `openLiveStream` is a
 * typed `unauthenticated` or `dropped` failure, except an array-like `events`
 * list, which throws the named `InvalidEventNamesError`.
 *
 * A single "no event" assertion would still pass if the reader were replaced by
 * a constant that never delivers, so every no-event case is paired with a valid
 * frame in the same stream that must be delivered; a single "delivers" assertion
 * would still pass under an identity reader, so each refusal asserts its exact
 * typed failure or named error and that no fetch or EventSource was opened.
 * prove each fix by breaking the code and watching the test fail, then restore it, and say which you proved this way.
 */

interface Collected {
  readonly events: LiveStreamEvent[];
  readonly failures: LiveStreamFailure[];
  readonly opens: number;
  readonly options: (
    overrides: Partial<OpenLiveStreamOptions> & { readonly url: string },
  ) => OpenLiveStreamOptions;
}

function collect(): Collected {
  const events: LiveStreamEvent[] = [];
  const failures: LiveStreamFailure[] = [];
  let opens = 0;
  return {
    events,
    failures,
    get opens() {
      return opens;
    },
    options: (overrides) => ({
      sessionId: null,
      events: ["tail", "control"],
      ...overrides,
      onEvent: (event) => events.push(event),
      onOpen: () => {
        opens += 1;
      },
      onFailure: (reason) => failures.push(reason),
    }),
  };
}

const settle = async (): Promise<void> => {
  for (let step = 0; step < 12; step += 1) {
    await Promise.resolve();
  }
};

interface StreamAnswer {
  readonly status?: number;
  readonly contentType?: string | null;
  /** Close the body once every chunk was read, as a normal end of stream does. */
  readonly end?: boolean;
}

function responseStream(chunks: readonly string[] = [], answer: StreamAnswer = {}): Response {
  const { status = 200, contentType = "text/event-stream; charset=utf-8", end = false } = answer;
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        if (end) {
          controller.close();
        }
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]));
      index += 1;
    },
  });
  const headers = new Headers();
  if (contentType !== null) {
    headers.set("content-type", contentType);
  }
  return new Response(body, { status, headers });
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly listeners = new Map<string, (event: Event) => void>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, listener);
  }

  close(): void {
    this.closed = true;
  }

  send(type: string, data: string, lastEventId = ""): void {
    this.listeners.get(type)?.(new MessageEvent(type, { data, lastEventId }));
  }
}

describe("openLiveStream without a stored session id", () => {
  it("uses the event source when no session is stored", () => {
    const seen: { readonly url: string; readonly init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return responseStream();
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    try {
      const log = collect();
      const handle = openLiveStream(
        log.options({ url: "/live/changes", sessionId: null, fetchImpl }),
      );
      expect(FakeEventSource.instances).toHaveLength(1);
      const source = FakeEventSource.instances[0] as FakeEventSource;
      expect(source.url).toBe("/live/changes");
      expect([...source.listeners.keys()]).toEqual(["tail", "control"]);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(seen).toEqual([]);

      source.onopen?.();
      source.send("tail", '{"seq":1}', "cursor-1");
      expect(log.opens).toBe(1);
      expect(log.events).toEqual([
        { type: "tail", data: '{"seq":1}', lastEventId: "cursor-1" },
      ]);
      expect(log.failures).toEqual([]);

      source.onerror?.();
      expect(log.failures).toEqual(["dropped"]);
      expect(source.closed).toBe(true);
      handle.close();
    } finally {
      FakeEventSource.instances.length = 0;
      vi.unstubAllGlobals();
    }
  });

  it("fires no callback after close in event source mode", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    try {
      const log = collect();
      const handle = openLiveStream(log.options({ url: "/live/changes" }));
      const source = FakeEventSource.instances[0] as FakeEventSource;
      handle.close();
      expect(source.closed).toBe(true);
      source.onopen?.();
      source.send("tail", "{}");
      source.onerror?.();
      expect(log.opens).toBe(0);
      expect(log.events).toEqual([]);
      expect(log.failures).toEqual([]);
    } finally {
      FakeEventSource.instances.length = 0;
      vi.unstubAllGlobals();
    }
  });
});

describe("openLiveStream with a stored session id", () => {
  it("sends the session id only in the header and refuses redirects", async () => {
    const log = collect();
    const fetchImpl = vi.fn(async () => responseStream());
    const handle = openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-session-1",
        fetchImpl,
      }),
    );
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/live/tail?attemptId=a");
    expect(url).not.toContain("web-session-1");
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({
      accept: "text/event-stream",
      [WEB_SESSION_HEADER]: "web-session-1",
    });
    expect(log.opens).toBe(1);
    expect(log.failures).toEqual([]);
    handle.close();
  });

  it("reports a 401 answer as unauthenticated without a retry", async () => {
    const log = collect();
    const fetchImpl = vi.fn(async () =>
      responseStream([], { status: 401, contentType: "application/json" }),
    );
    openLiveStream(
      log.options({ url: "/live/changes", sessionId: "web-1", fetchImpl }),
    );
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(log.failures).toEqual(["unauthenticated"]);
    expect(log.opens).toBe(0);
    expect(log.events).toEqual([]);
  });

  it("rejects a stored id over 256 characters or invalid as a header without a fetch", () => {
    const badIds = [
      "",
      "x".repeat(MAX_LIVE_SESSION_ID_LENGTH + 1),
      "a\nb",
      "a\rb",
      "a\0b",
      "a b",
      "a\tb",
      "café",
    ];
    vi.stubGlobal("EventSource", FakeEventSource);
    try {
      for (const sessionId of badIds) {
        const log = collect();
        const fetchImpl = vi.fn(async () => responseStream());
        openLiveStream(
          log.options({ url: "/live/changes", sessionId, fetchImpl }),
        );
        expect(log.failures, sessionId).toEqual(["unauthenticated"]);
        expect(fetchImpl, sessionId).not.toHaveBeenCalled();
        expect(FakeEventSource.instances, sessionId).toHaveLength(0);
      }
    } finally {
      FakeEventSource.instances.length = 0;
      vi.unstubAllGlobals();
    }
  });

  it("reports another status, a wrong content type, a network error or a normal end as dropped", async () => {
    const cases: readonly {
      readonly answer: () => Promise<Response>;
      readonly opens: number;
    }[] = [
      { answer: async () => responseStream([], { status: 503 }), opens: 0 },
      { answer: async () => responseStream([], { contentType: "application/json" }), opens: 0 },
      {
        answer: async () => {
          throw new Error("offline");
        },
        opens: 0,
      },
      { answer: async () => responseStream([], { end: true }), opens: 1 },
    ];
    for (const { answer, opens } of cases) {
      const log = collect();
      openLiveStream(
        log.options({
          url: "/live/changes",
          sessionId: "web-1",
          fetchImpl: answer as typeof fetch,
        }),
      );
      await settle();
      expect(log.failures).toEqual(["dropped"]);
      expect(log.opens).toBe(opens);
      expect(log.events).toEqual([]);
    }
  });

  it("delivers type, data and lastEventId across chunks and line endings", async () => {
    const log = collect();
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        events: ["tail", "control", "message"],
        fetchImpl: async () =>
          responseStream([
            "event: tai",
            'l\nid: cursor-1\ndata: {"seq":',
            '1}\ndata: line 2\n\n: keep-alive\n\n',
            'event: control\r\ndata: {"control":"ended"}\r\n\r\n',
            "data: unnamed\n\n",
          ]),
      }),
    );
    await settle();
    expect(log.opens).toBe(1);
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([
      { type: "tail", data: '{"seq":1}\nline 2', lastEventId: "cursor-1" },
      { type: "control", data: '{"control":"ended"}', lastEventId: "cursor-1" },
      { type: "message", data: "unnamed", lastEventId: "cursor-1" },
    ]);
  });

  it("fires no callback after close in fetch mode", async () => {
    const control: {
      push: ((chunk: string) => void) | null;
      finish: (() => void) | null;
    } = { push: null, finish: null };
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        control.push = (chunk) => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            // Closing the handle cancels the reader; nothing may be delivered after it.
          }
        };
        control.finish = () => {
          try {
            controller.close();
          } catch {
            // The reader was already cancelled by close.
          }
        };
      },
    });
    const log = collect();
    const handle = openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () =>
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      }),
    );
    await settle();
    expect(log.opens).toBe(1);
    handle.close();
    control.push?.("event: tail\ndata: {}\n\n");
    control.finish?.();
    await settle();
    expect(log.events).toEqual([]);
    expect(log.failures).toEqual([]);
  });
});

describe("openLiveStream hostile frame input", () => {
  it("ends on an oversized frame", async () => {
    for (const frame of [
      `event: tail\ndata: ${"a".repeat(MAX_SSE_DATA_BYTES + 1)}\n\n`,
      `event: tail\n: ${"x".repeat(MAX_SSE_OTHER_BYTES)}\ndata: {}\n\n`,
    ]) {
      const log = collect();
      openLiveStream(
        log.options({
          url: "/live/tail?attemptId=a",
          sessionId: "web-1",
          fetchImpl: async () => responseStream([frame, "event: tail\ndata: valid\n\n"]),
        }),
      );
      await settle();
      expect(log.failures).toEqual(["dropped"]);
      expect(log.events).toEqual([]);
    }
  });

  it("ends on an unterminated oversized line", async () => {
    for (const line of [
      `data: ${"a".repeat(MAX_SSE_DATA_BYTES + 1)}`,
      `: ${"x".repeat(MAX_SSE_OTHER_BYTES)}`,
    ]) {
      const log = collect();
      openLiveStream(
        log.options({
          url: "/live/tail?attemptId=a",
          sessionId: "web-1",
          fetchImpl: async () => responseStream([line]),
        }),
      );
      await settle();
      expect(log.failures).toEqual(["dropped"]);
      expect(log.events).toEqual([]);
    }
  });

  it("accepts a frame at the exact data bound and emits its data", async () => {
    const data = "a".repeat(MAX_SSE_DATA_BYTES);
    const log = collect();
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () => responseStream([`event: tail\ndata: ${data}\n\n`]),
      }),
    );
    await settle();
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([{ type: "tail", data, lastEventId: "" }]);
  });

  it("bounded bytes: input over the frame bound is refused before it is parsed with a typed dropped failure", async () => {
    const log = collect();
    const overData = "b".repeat(MAX_SSE_DATA_BYTES + 1);
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () =>
          responseStream([
            `event: tail\ndata: ${overData}\n\n`,
            "event: tail\ndata: {}\n\n",
          ]),
      }),
    );
    await settle();
    expect(log.failures).toEqual(["dropped"]);
    expect(log.events).toEqual([]);
  });

  it("schema validation: a frame with no data line or an unknown event name is ignored (typed result: no event)", async () => {
    const log = collect();
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () =>
          responseStream([
            "event: tail\nid: cursor-1\n\n",
            "event: other\ndata: {}\n\n",
            "event: tail\ndata: {}\n\n",
          ]),
      }),
    );
    await settle();
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([{ type: "tail", data: "{}", lastEventId: "cursor-1" }]);
  });

  it("exact keys: an unknown field line is ignored as the SSE format requires (typed result: no event without data)", async () => {
    const log = collect();
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () =>
          responseStream([
            "event: tail\nx-unknown: value\n\n",
            "event: tail\nx-unknown: value\ndata: {}\n\n",
          ]),
      }),
    );
    await settle();
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([{ type: "tail", data: "{}", lastEventId: "" }]);
    expect(Object.keys(log.events[0] as LiveStreamEvent)).toEqual([
      "type",
      "data",
      "lastEventId",
    ]);
  });

  it("reserved keys: __proto__, constructor and prototype field lines are matched against a closed list and never used as object keys (typed result: no event without data)", async () => {
    const log = collect();
    openLiveStream(
      log.options({
        url: "/live/tail?attemptId=a",
        sessionId: "web-1",
        fetchImpl: async () =>
          responseStream([
            "event: tail\n__proto__: polluted\nconstructor: polluted\nprototype: polluted\n\n",
            "event: tail\n__proto__: polluted\nconstructor: polluted\nprototype: polluted\ndata: {}\n\n",
          ]),
      }),
    );
    await settle();
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([{ type: "tail", data: "{}", lastEventId: "" }]);
    expect(Object.keys(log.events[0] as LiveStreamEvent)).toEqual([
      "type",
      "data",
      "lastEventId",
    ]);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("array-like events: an array-like object where a list is declared throws InvalidEventNamesError", () => {
    const arrayLike = { 0: "tail", length: 1 } as unknown as readonly string[];
    vi.stubGlobal("EventSource", FakeEventSource);
    try {
      for (const sessionId of [null, "web-1"]) {
        const log = collect();
        const fetchImpl = vi.fn(async () => responseStream());
        expect(() =>
          openLiveStream(
            log.options({ url: "/live/tail?attemptId=a", sessionId, events: arrayLike, fetchImpl }),
          ),
        ).toThrow(InvalidEventNamesError);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(FakeEventSource.instances).toHaveLength(0);
      }
    } finally {
      FakeEventSource.instances.length = 0;
      vi.unstubAllGlobals();
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createChangeRelay,
  parseChangeSignal,
  toServerSentEvent,
} from "./changes-relay";

const TOKEN = "test-token-value-not-a-real-bearer";
const SIGNAL_LINE =
  '{"stream":"s_1","seq":12,"kind":"attempt","id":"att_1","at":"2026-11-03T00:00:00Z"}';

function signalBody(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeFetch(
  status: number,
  body: ReadableStream<Uint8Array> | null,
  calls: FetchCall[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    if (body === null) {
      return new Response(null, { status });
    }
    return new Response(body, { status });
  }) as typeof fetch;
}

async function readFrames(body: ReadableStream<Uint8Array>): Promise<string[]> {
  const text = await new Response(body).text();
  return text.split("\n\n").filter((frame) => frame.length > 0);
}

describe("parseChangeSignal", () => {
  it("drops the upstream stream id and at timestamp", () => {
    expect(parseChangeSignal(SIGNAL_LINE)).toEqual({
      seq: 12,
      kind: "attempt",
      id: "att_1",
    });
  });

  it("returns null for the keep-alive blank line, garbage, and lines without a numeric seq", () => {
    expect(parseChangeSignal("")).toBeNull();
    expect(parseChangeSignal("not json")).toBeNull();
    expect(parseChangeSignal('{"seq":"12","kind":"attempt"}')).toBeNull();
    expect(parseChangeSignal('{"kind":"attempt"}')).toBeNull();
  });
});

describe("toServerSentEvent", () => {
  it("writes one event: change frame carrying only {seq, kind, id}", () => {
    const frame = toServerSentEvent({ seq: 12, kind: "attempt", id: "att_1" });
    expect(frame).toBe(
      'event: change\ndata: {"seq":12,"kind":"attempt","id":"att_1"}\n\n',
    );
    expect(frame).not.toContain('"stream"');
    expect(frame).not.toContain('"at"');
    expect(frame).not.toContain(TOKEN);
  });
});

describe("createChangeRelay", () => {
  it("streams one SSE frame per upstream signal line with the bearer header", async () => {
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(200, signalBody([SIGNAL_LINE, SIGNAL_LINE]), calls),
    });
    expect(relay.status).toBe("streaming");
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    const frames = await readFrames(relay.body);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toContain(
      'data: {"seq":12,"kind":"attempt","id":"att_1"}',
    );
    expect(frames[1]).toContain(
      'data: {"seq":12,"kind":"attempt","id":"att_1"}',
    );
    expect(calls[0]?.url.endsWith("/v1/changes")).toBe(true);
    expect(
      (calls[0]?.init?.headers as Record<string, string>)?.authorization,
    ).toBe(`Bearer ${TOKEN}`);
  });

  it("answers unavailable with the status named for a non-200 answer", async () => {
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(501, null, calls),
    });
    expect(relay.status).toBe("unavailable");
    if (relay.status !== "unavailable") {
      throw new Error("relay unexpectedly streamed");
    }
    expect(relay.reason).toContain("501");
    expect("body" in relay).toBe(false);
  });

  it("reads the upstream only as fast as the consumer pulls (backpressure)", async () => {
    let pulls = 0;
    const line = new TextEncoder().encode(
      JSON.stringify({ seq: 1, kind: "run", id: "run-a" }) + "\n",
    );
    const upstreamBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls > 100) {
            controller.close();
            return;
          }
          controller.enqueue(line);
        },
      },
      { highWaterMark: 0 },
    );
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(200, upstreamBody, calls),
    });
    expect(relay.status).toBe("streaming");
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    const reader = relay.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulls).toBeLessThan(5);
    await reader.cancel();
  });

  it("joins a base URL with a trailing slash without doubling it", async () => {
    const calls: FetchCall[] = [];
    await createChangeRelay({
      url: "https://api.example/",
      token: TOKEN,
      fetchImpl: fakeFetch(502, null, calls),
    });
    expect(String(calls[0]?.url)).toBe("https://api.example/v1/changes");
  });

  it("cancels the upstream body and aborts when the upstream answers non-200", async () => {
    const cancelSpy = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(502, body, calls),
    });
    expect(relay.status).toBe("unavailable");
    if (relay.status !== "unavailable") {
      throw new Error("relay unexpectedly streamed");
    }
    expect(relay.reason).toContain("502");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("answers unavailable even when the upstream body cancel throws", async () => {
    const cancelSpy = vi.fn(() => {
      throw new Error("upstream cancel failed");
    });
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(503, body, calls),
    });
    expect(relay.status).toBe("unavailable");
    if (relay.status !== "unavailable") {
      throw new Error("relay unexpectedly streamed");
    }
    expect(relay.reason).toContain("503");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("answers unavailable with a host-free reason when the fetch throws", async () => {
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: (async () => {
        throw new Error("fetch failed");
      }) as typeof fetch,
    });
    expect(relay.status).toBe("unavailable");
    if (relay.status !== "unavailable") {
      throw new Error("relay unexpectedly streamed");
    }
    expect(relay.reason).not.toContain("127.0.0.1");
    expect(relay.reason).not.toContain("3001");
    expect(relay.reason).not.toContain("http");
  });

  it("aborts the upstream fetch when the relay body is cancelled", async () => {
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(200, signalBody([SIGNAL_LINE]), calls),
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    const signal = calls[0]?.init?.signal;
    expect(signal?.aborted).toBe(false);
    await relay.body.cancel();
    expect(signal?.aborted).toBe(true);
  });

  it("never relays the bearer token in a frame", async () => {
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: TOKEN,
      fetchImpl: fakeFetch(200, signalBody([SIGNAL_LINE]), []),
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    for (const frame of await readFrames(relay.body)) {
      expect(frame).not.toContain(TOKEN);
    }
  });
});

describe("createChangeRelay bounds", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function manualUpstream() {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      body,
      push: (text: string) => ctrl.enqueue(new TextEncoder().encode(text)),
      close: () => ctrl.close(),
      wasCancelled: () => cancelled,
    };
  }

  it("emits an error frame, aborts upstream and closes when a line outgrows the buffer", async () => {
    const upstream = manualUpstream();
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: fakeFetch(200, upstream.body, calls),
      maxLineBufferBytes: 100,
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    upstream.push("x".repeat(500));
    const text = await new Response(relay.body).text();
    expect(text).toBe('event: error\ndata: {"reason":"line buffer exceeded"}\n\n');
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(upstream.wasCancelled()).toBe(true);
  });

  it("relays every frame of a 100 kB chunk of complete lines", async () => {
    const lines = Array.from({ length: 1500 }, (_, i) =>
      JSON.stringify({ seq: i, kind: "run", id: "r".repeat(40) }),
    );
    const chunk = lines.join("\n") + "\n";
    expect(chunk.length).toBeGreaterThan(65_536);
    const upstream = manualUpstream();
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: fakeFetch(200, upstream.body, []),
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    upstream.push(chunk);
    upstream.close();
    const frames = await readFrames(relay.body);
    expect(frames).toHaveLength(1500);
    expect(frames[1499]).toContain('"seq":1499');
  });

  it("sends a keep-alive comment while the upstream is idle", async () => {
    vi.useFakeTimers();
    const upstream = manualUpstream();
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: fakeFetch(200, upstream.body, []),
      heartbeatIntervalMs: 1000,
      idleTimeoutMs: 60_000,
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    const reader = relay.body.getReader();
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;
    expect(new TextDecoder().decode(result.value)).toBe(": keep-alive\n\n");
    await reader.cancel();
  });

  it("aborts upstream and closes after the idle timeout", async () => {
    vi.useFakeTimers();
    const upstream = manualUpstream();
    const calls: FetchCall[] = [];
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: fakeFetch(200, upstream.body, calls),
      heartbeatIntervalMs: 60_000,
      idleTimeoutMs: 5000,
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    const reader = relay.body.getReader();
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.done).toBe(true);
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(upstream.wasCancelled()).toBe(true);
  });
});

describe("createChangeRelay open bounds", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function hangingFetch(calls: FetchCall[]): typeof fetch {
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as typeof fetch;
  }

  it("abandons an open in progress when the caller signal aborts", async () => {
    const calls: FetchCall[] = [];
    const caller = new AbortController();
    const pending = createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: hangingFetch(calls),
      signal: caller.signal,
    });
    caller.abort();
    const relay = await pending;
    expect(relay.status).toBe("unavailable");
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("answers unavailable without fetching when the caller signal is already aborted", async () => {
    const calls: FetchCall[] = [];
    const caller = new AbortController();
    caller.abort();
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: hangingFetch(calls),
      signal: caller.signal,
    });
    expect(relay.status).toBe("unavailable");
    expect(calls).toHaveLength(0);
  });

  it("abandons an open that the upstream never answers after openTimeoutMs", async () => {
    vi.useFakeTimers();
    const calls: FetchCall[] = [];
    const pending = createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: hangingFetch(calls),
      openTimeoutMs: 2000,
    });
    await vi.advanceTimersByTimeAsync(2000);
    const relay = await pending;
    expect(relay.status).toBe("unavailable");
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("cancels the upstream body when the caller aborts as the open completes", async () => {
    let cancelled = false;
    const caller = new AbortController();
    const fetchImpl = (async () => {
      caller.abort();
      return new Response(
        new ReadableStream<Uint8Array>({
          start() {},
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl,
      signal: caller.signal,
    });
    expect(relay.status).toBe("unavailable");
    expect(cancelled).toBe(true);
  });
});

describe("createChangeRelay redirects", () => {
  it("asks fetch to refuse a redirect", async () => {
    const calls: FetchCall[] = [];
    // As fetch does: a redirected answer rejects when the request says so.
    const redirected = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (init?.redirect === "error") {
        throw new TypeError("unexpected redirect");
      }
      return new Response(signalBody([SIGNAL_LINE]), { status: 200 });
    }) as typeof fetch;
    const relay = await createChangeRelay({ url: "http://127.0.0.1:3001", token: TOKEN, fetchImpl: redirected });
    expect(relay.status).toBe("unavailable");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(calls[0]?.init?.headers).toEqual({ accept: "application/x-ndjson", authorization: `Bearer ${TOKEN}` });
  });
});

describe("createChangeRelay caller signal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function listening(body: ReadableStream<Uint8Array>) {
    const caller = new AbortController();
    const added = vi.spyOn(caller.signal, "addEventListener");
    const removed = vi.spyOn(caller.signal, "removeEventListener");
    const relay = await createChangeRelay({
      url: "http://127.0.0.1:3001",
      token: null,
      fetchImpl: fakeFetch(200, body, []),
      signal: caller.signal,
      maxLineBufferBytes: 100,
      heartbeatIntervalMs: 60_000,
      idleTimeoutMs: 5000,
    });
    if (relay.status !== "streaming") {
      throw new Error("relay did not stream");
    }
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    const listener = added.mock.calls[0]?.[1];
    return { body: relay.body, expectReleased: () => expect(removed.mock.calls).toEqual([["abort", listener]]) };
  }

  const unterminated = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
      },
    });

  const broken = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("broken"));
      },
    });

  it.each<[string, () => ReadableStream<Uint8Array>]>([
    ["the upstream ends", () => signalBody([SIGNAL_LINE])],
    ["the upstream breaks", broken],
    ["the upstream falls silent", () => new ReadableStream<Uint8Array>({})],
    ["a line outgrows the buffer", () => unterminated("x".repeat(500))],
  ])("stops listening to the caller when the stream ends: %s", async (_name, upstream) => {
    vi.useFakeTimers();
    const relay = await listening(upstream());
    const text = new Response(relay.body).text();
    await vi.advanceTimersByTimeAsync(5000);
    await text;
    relay.expectReleased();
  });

  it("stops listening to the caller when the stream is cancelled", async () => {
    const relay = await listening(new ReadableStream<Uint8Array>({}));
    await relay.body.cancel();
    relay.expectReleased();
  });
});


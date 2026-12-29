import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
 * Every refusal of `openLiveStream` is a typed `unauthenticated` or `dropped`
 * failure, except an array-like `events` list, which throws the named
 * `InvalidEventNamesError`. `parseSignalData` and `parseTailFrame` decode the
 * delivered text and are tested on their own. A frame that must be ignored is
 * always followed or preceded by one that must arrive, so a reader that never
 * delivers fails too.
 */

const SESSION = "web-session-1";
const URL_PATH = "/live/tail?attemptId=a";
const encoder = new TextEncoder();
const bytesOf = (text: string): Uint8Array => encoder.encode(text);

/** Everything a stream does settles in microtasks, which all run before this resolves. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function collect(): {
  readonly events: LiveStreamEvent[];
  readonly failures: LiveStreamFailure[];
  opens: number;
  readonly options: (overrides: Partial<OpenLiveStreamOptions>) => OpenLiveStreamOptions;
} {
  const log = {
    events: [] as LiveStreamEvent[],
    failures: [] as LiveStreamFailure[],
    opens: 0,
    options: (overrides: Partial<OpenLiveStreamOptions>): OpenLiveStreamOptions => ({
      url: URL_PATH,
      sessionId: SESSION,
      events: ["tail", "control"],
      onEvent: (event) => log.events.push(event),
      onOpen: () => {
        log.opens += 1;
      },
      onFailure: (reason) => log.failures.push(reason),
      ...overrides,
    }),
  };
  return log;
}

/** A body that gives one chunk per read, then stays open unless `end` is set. */
function streamBody(chunks: readonly Uint8Array[], end = false) {
  const cancel = vi.fn();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk !== undefined) {
        controller.enqueue(chunk);
      } else if (end) {
        controller.close();
      }
    },
    cancel,
  });
  return { body, cancel };
}

function answer(
  body: ReadableStream<Uint8Array> | null = streamBody([]).body,
  status = 200,
  contentType = "text/event-stream; charset=utf-8",
): Response {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

async function readAll(chunks: readonly Uint8Array[], end = false, events?: readonly string[]) {
  const log = collect();
  const { body, cancel } = streamBody(chunks, end);
  const fetchImpl = async (): Promise<Response> => answer(body);
  const handle = openLiveStream(log.options({ fetchImpl, ...(events && { events }) }));
  await settle();
  return { log, cancel, handle };
}

const tail = (data: string, lastEventId = ""): LiveStreamEvent => ({
  type: "tail",
  data,
  lastEventId,
});

beforeEach(() => {
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  FakeEventSource.instances.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    const log = collect();
    const fetchImpl = vi.fn(async () => answer());
    openLiveStream(log.options({ sessionId: null, fetchImpl }));
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.instances[0] as FakeEventSource;
    expect(source.url).toBe(URL_PATH);
    expect([...source.listeners.keys()]).toEqual(["tail", "control"]);
    // Only `fetch` could carry a header, and it is never called.
    expect(fetchImpl).not.toHaveBeenCalled();

    source.onopen?.();
    source.send("tail", '{"seq":1}', "cursor-1");
    expect(log.opens).toBe(1);
    expect(log.events).toEqual([tail('{"seq":1}', "cursor-1")]);
    expect(log.failures).toEqual([]);

    source.onerror?.();
    expect(log.failures).toEqual(["dropped"]);
    expect(source.closed).toBe(true);
  });

  it("fires no callback after close in event source mode", () => {
    const log = collect();
    const handle = openLiveStream(log.options({ sessionId: null }));
    const source = FakeEventSource.instances[0] as FakeEventSource;
    handle.close();
    expect(source.closed).toBe(true);
    source.onopen?.();
    source.send("tail", "{}");
    source.onerror?.();
    expect([log.opens, log.events, log.failures]).toEqual([0, [], []]);
  });
});

describe("openLiveStream with a stored session id", () => {
  it("sends the session id only in the header and refuses redirects", async () => {
    const log = collect();
    const fetchImpl = vi.fn<typeof fetch>(async () => answer());
    openLiveStream(log.options({ fetchImpl }));
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(URL_PATH);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: { accept: "text/event-stream", [WEB_SESSION_HEADER]: SESSION },
    });
    expect([log.opens, log.failures]).toEqual([1, []]);
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("rejects a stored id over 256 characters or invalid as a header without a fetch", async () => {
    const fetchImpl = vi.fn(async () => answer());
    const tooLong = "x".repeat(MAX_LIVE_SESSION_ID_LENGTH + 1);
    for (const sessionId of ["", tooLong, "a\nb", "a\rb", "a\0b", "a b", "a\tb", "caf\u00e9"]) {
      const log = collect();
      openLiveStream(log.options({ sessionId, fetchImpl }));
      expect(log.failures, JSON.stringify(sessionId)).toEqual(["unauthenticated"]);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(0);
    openLiveStream(collect().options({ sessionId: tooLong.slice(1), fetchImpl }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Response, LiveStreamFailure]>([
    ["a 401", () => answer(undefined, 401), "unauthenticated"],
    ["a 403", () => answer(undefined, 403), "dropped"],
    ["a 500", () => answer(undefined, 500), "dropped"],
    ["a redirect status", () => answer(undefined, 302), "dropped"],
    ["a wrong content type", () => answer(undefined, 200, "application/json"), "dropped"],
    ["a similar content type", () => answer(undefined, 200, "text/event-stream-x"), "dropped"],
    ["an answer without a body", () => answer(null), "dropped"],
    [
      "a refused redirect or network error",
      () => {
        throw new TypeError(`failed with ${SESSION}`);
      },
      "dropped",
    ],
  ])("reports %s once by its reason alone and logs nothing", async (_name, respond, reason) => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const log = collect();
    const fetchImpl = vi.fn<typeof fetch>(async () => respond());
    openLiveStream(log.options({ fetchImpl }));
    await settle();
    expect([log.opens, log.events, log.failures]).toEqual([0, [], [reason]]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("fires no callback after close during the fetch, during a read or twice", async () => {
    const log = collect();
    let respond: (response: Response) => void = () => {};
    const fetchImpl = vi.fn<typeof fetch>(
      () => new Promise((resolve) => { respond = resolve; }),
    );
    const late = streamBody([bytesOf("event: tail\ndata: late\n\n")]);
    const fetching = openLiveStream(log.options({ fetchImpl }));
    fetching.close();
    fetching.close();
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    respond(answer(late.body));
    await settle();
    expect(late.cancel).toHaveBeenCalledTimes(1);
    expect([log.opens, log.events, log.failures]).toEqual([0, [], []]);

    const reading = await readAll([bytesOf("event: tail\ndata: 1\n\nevent: tail\nda")]);
    reading.handle.close();
    reading.handle.close();
    await settle();
    expect(reading.cancel).toHaveBeenCalledTimes(1);
    expect(reading.log.events).toEqual([tail("1")]);
    expect(reading.log.failures).toEqual([]);
  });

  it("delivers nothing more when the caller closes from inside a callback", async () => {
    const log = collect();
    const { body, cancel } = streamBody([bytesOf("event: tail\ndata: 1\n\n".repeat(2))]);
    const onEvent = vi.fn(() => handle.close());
    const handle = openLiveStream(log.options({ onEvent, fetchImpl: async () => answer(body) }));
    await settle();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(log.failures).toEqual([]);
  });
});

describe("openLiveStream frames", () => {
  it.each<[string, string, readonly LiveStreamEvent[]]>([
    ["LF line ends", "event: tail\nid: 1\ndata: a\ndata: b\n\n", [tail("a\nb", "1")]],
    ["CR line ends", "event: tail\rid: 1\rdata: a\rdata: b\r\r", [tail("a\nb", "1")]],
    ["CRLF line ends", "event: tail\r\ndata: a\r\ndata: b\r\n\r\n", [tail("a\nb")]],
    ["mixed line ends", "event: tail\rdata: a\n\nevent: tail\ndata: b\r\n\r", [tail("a"), tail("b")]],
    ["multi-byte characters", "event: tail\ndata: \u00e9\u20ac\u{1f600}\n\n", [tail("\u00e9\u20ac\u{1f600}")]],
    ["a byte order mark, removed only at the start", "\ufeffevent: tail\ndata: \ufeffa\n\ufeffdata: b\n\n", [tail("\ufeffa")]],
    ["several frames", "event: tail\nid: 1\ndata: a\n\n: ping\n\nevent: control\ndata: b\n\ndata: c\n\n", [
      tail("a", "1"),
      { type: "control", data: "b", lastEventId: "1" },
      { type: "message", data: "c", lastEventId: "1" },
    ]],
    ["a frame without data", "event: tail\nid: 1\n\nevent: tail\ndata: a\n\n", [tail("a", "1")]],
    ["an unknown event name", "event: other\ndata: x\n\nevent: tail\ndata: a\n\n", [tail("a")]],
    ["an end in the middle of a frame", "event: tail\ndata: a\n\nevent: tail\ndata: b\n", [tail("a")]],
  ])("reads %s the same however the bytes are split", async (_name, text, expected) => {
    const bytes = bytesOf(text);
    const splits: Uint8Array[][] = [[bytes], Array.from(bytes, (byte) => Uint8Array.of(byte))];
    for (let at = 1; at < bytes.length; at += 1) {
      const halves = [bytes.subarray(0, at), bytes.subarray(at)] as const;
      // An empty chunk between the halves must change nothing either.
      splits.push([...halves], [halves[0], new Uint8Array(0), halves[1]]);
    }
    for (const [index, chunks] of splits.entries()) {
      const { log } = await readAll(chunks, true, ["tail", "control", "message"]);
      expect(log.events, `split ${index}`).toEqual(expected);
      expect([log.opens, log.failures]).toEqual([1, ["dropped"]]);
    }
  });

  const full = "a".repeat(MAX_SSE_DATA_BYTES);
  const half = "a".repeat(MAX_SSE_DATA_BYTES / 2);
  const other = (bytes: number): string => `:${"x".repeat(bytes - 1)}`;

  it.each<[string, string]>([
    ["one data line", `data: ${full}a\n\n`],
    ["one other line", `${other(MAX_SSE_OTHER_BYTES + 1)}\ndata: {}\n\n`],
    ["an unterminated data line", `data: ${full}a`],
    ["an unterminated other line", other(MAX_SSE_OTHER_BYTES + 1)],
    ["an unterminated data line after another", `data: ${half}\ndata: ${half}`],
    ["an unterminated other line after another", `${other(600)}\n${other(425)}`],
    ["other lines shorter than a field name", "d\nda\ndat\n".repeat(171)],
    ["data lines without a value", "data\n".repeat(MAX_SSE_DATA_BYTES + 2)],
    ["multi-byte data", `data: ${"\u00e9".repeat(MAX_SSE_DATA_BYTES / 2)}a`],
  ])("ends on an oversized frame: %s", async (_name, frame) => {
    const good = "event: tail\ndata: ok\n\n";
    const { log, cancel } = await readAll([bytesOf(good + frame)]);
    expect(log.events).toEqual([tail("ok")]);
    expect(log.failures).toEqual(["dropped"]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("bounds unfinished d, da and dat prefixes across chunks by the non-data limit", async () => {
    const good = "event: tail\ndata: ok\n\n";
    for (const prefix of ["d", "da", "dat"]) {
      const prefixChunks = Array.from(prefix, (ch) => bytesOf(ch));

      const exact = [
        bytesOf(
          `event: tail\n${other(MAX_SSE_OTHER_BYTES - "event: tail".length - prefix.length)}\n`,
        ),
        ...prefixChunks,
        bytesOf("\ndata: ok\n\n"),
      ];
      const accepted = await readAll(exact);
      expect(accepted.log.events, prefix).toEqual([tail("ok")]);
      expect(accepted.log.failures, prefix).toEqual([]);

      const terminated = [
        bytesOf(`${good}${other(MAX_SSE_OTHER_BYTES - prefix.length + 1)}\n`),
        ...prefixChunks,
        bytesOf("\n"),
      ];
      const refusedTermination = await readAll(terminated);
      expect(refusedTermination.log.events, prefix).toEqual([tail("ok")]);
      expect(refusedTermination.log.failures, prefix).toEqual(["dropped"]);
      expect(refusedTermination.cancel, prefix).toHaveBeenCalledTimes(1);

      const continued = [
        bytesOf(`${good}${other(MAX_SSE_OTHER_BYTES - prefix.length)}\n`),
        ...prefixChunks,
        bytesOf("x"),
      ];
      const refusedContinuation = await readAll(continued);
      expect(refusedContinuation.log.events, prefix).toEqual([tail("ok")]);
      expect(refusedContinuation.log.failures, prefix).toEqual(["dropped"]);
      expect(refusedContinuation.cancel, prefix).toHaveBeenCalledTimes(1);

      const completed = [
        bytesOf(`event: tail\n${other(MAX_SSE_OTHER_BYTES - "event: tail".length)}\n`),
        ...prefixChunks,
        bytesOf(`${"data:".slice(prefix.length)} ok\n\n`),
      ];
      const acceptedCompletion = await readAll(completed);
      expect(acceptedCompletion.log.events, prefix).toEqual([tail("ok")]);
      expect(acceptedCompletion.log.failures, prefix).toEqual([]);
    }
  });

  it("accepts a frame at the exact bounds, also after a byte order mark", async () => {
    const lines = [`data: ${full}`, `data:${full}`, `data:${half}\ndata: ${half.slice(1)}`];
    for (const line of lines) {
      const comment = other(MAX_SSE_OTHER_BYTES - "event: tail".length);
      const frame = `\ufeff${line}\nevent: tail\n${comment}\n\n`;
      const { log } = await readAll([bytesOf(frame)]);
      expect(log.failures).toEqual([]);
      expect(log.events).toEqual([tail(line.replace(/^data: ?/gm, ""))]);
    }
  });

  it("refuses an oversized chunk before any of the oversized line is decoded", async () => {
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const { log } = await readAll([bytesOf(`event: tail\ndata: ok\n\ndata: ${full.repeat(8)}\n\n`)]);
    expect([log.events, log.failures]).toEqual([[tail("ok")], ["dropped"]]);
    const sizes = decode.mock.calls.map(([input]) => input?.byteLength ?? 0);
    expect(Math.max(0, ...sizes)).toBeLessThanOrEqual("event: tail".length);
  });

  it("ignores unknown and reserved field lines, which are never used as object keys", async () => {
    const fields = "x-unknown: v\n__proto__: polluted\nconstructor: polluted\nprototype: polluted\n";
    const { log } = await readAll([
      bytesOf(`event: tail\n${fields}\nevent: tail\n${fields}data: {}\n\n`),
    ]);
    expect(log.failures).toEqual([]);
    expect(log.events).toEqual([tail("{}")]);
    expect(Object.keys(log.events[0] as LiveStreamEvent)).toEqual(["type", "data", "lastEventId"]);
  });

  it("throws InvalidEventNamesError for an array-like event list and opens nothing", () => {
    const events = { 0: "tail", length: 1 } as unknown as readonly string[];
    const fetchImpl = vi.fn(async () => answer());
    for (const sessionId of [null, SESSION]) {
      expect(() =>
        openLiveStream(collect().options({ sessionId, events, fetchImpl })),
      ).toThrow(InvalidEventNamesError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});

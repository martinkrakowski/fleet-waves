import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createTailRelay, type TailRelayOptions, type TailTarget } from "./tail-relay";

const TOKEN = "test-token-value-not-a-real-bearer";
const URL_BASE = "http://api.test/";
const AT = "2026-11-03T00:00:00.000Z";

const attempt = (id: string): TailTarget => ({ type: "attempt", id });

function event(id: string, seq: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: { attemptId: id, kind: "runner" },
    seq,
    at: AT,
    kind: "status",
    summary: {},
    redaction: "none",
    ...extra,
  };
}

const line = (value: unknown): string => `${typeof value === "string" ? value : JSON.stringify(value)}\n`;

interface Upstream {
  readonly response: Response;
  readonly push: (text: string) => void;
  readonly pushBytes: (bytes: Uint8Array) => void;
  readonly close: () => void;
  readonly fail: () => void;
  cancelled: boolean;
}

function upstream(lines: readonly unknown[] = [], options: { open?: boolean; status?: number } = {}): Upstream {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const item of lines) {
        c.enqueue(encoder.encode(line(item)));
      }
      if (options.open !== true) {
        c.close();
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(body, { status: options.status ?? 200 }),
    push: (text) => controller.enqueue(encoder.encode(text)),
    pushBytes: (bytes) => controller.enqueue(bytes),
    close: () => controller.close(),
    fail: () => controller.error(new Error("boom")),
    get cancelled() {
      return state.cancelled;
    },
  };
}

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** Answers by the attempt id in the path; an id with no entry never answers until aborted. */
function fakeFetch(byId: Record<string, Upstream | Response | Error>, calls: Call[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    const id = new URL(String(input)).pathname.split("/")[3] ?? "";
    const entry = byId[id];
    if (entry instanceof Error) {
      throw entry;
    }
    if (entry === undefined) {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return entry instanceof Response ? entry : entry.response;
  }) as typeof fetch;
}

interface FrameData {
  readonly control?: string;
  readonly reason?: string;
  readonly target?: TailTarget | null;
  readonly redaction?: string;
  readonly text?: string;
}

interface Frame {
  readonly event: string;
  readonly id: string | null;
  readonly data: FrameData;
}

function parseFrames(text: string): Frame[] {
  return text
    .split("\n\n")
    .filter((block) => block.startsWith("event: "))
    .map((block) => {
      const fields = new Map(
        block.split("\n").map((row) => [row.slice(0, row.indexOf(": ")), row.slice(row.indexOf(": ") + 2)]),
      );
      return {
        event: fields.get("event") ?? "",
        id: fields.get("id") ?? null,
        data: JSON.parse(fields.get("data") ?? "null"),
      };
    });
}

async function open(options: Partial<TailRelayOptions> & Pick<TailRelayOptions, "fetchImpl">) {
  const relay = await createTailRelay({
    url: URL_BASE,
    token: TOKEN,
    targets: [attempt("a1")],
    after: null,
    ...options,
  });
  if (relay.status !== "streaming") {
    throw new Error(`expected a stream, got ${relay.status}`);
  }
  return relay.body;
}

async function frames(body: ReadableStream<Uint8Array>): Promise<Frame[]> {
  return parseFrames(await new Response(body).text());
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

const controls = (all: Frame[]) => all.filter((f) => f.event === "control").map((f) => f.data);
const tails = (all: Frame[]) => all.filter((f) => f.event === "tail");

afterEach(() => {
  vi.useRealTimers();
});

describe("createTailRelay targets", () => {
  const bad: ReadonlyArray<readonly [string, unknown]> = [
    ["an empty list", []],
    ["more than 16", Array.from({ length: 17 }, (_v, i) => attempt(`a${i}`))],
    ["an array-like", { length: 1, 0: attempt("a1") }],
    ["a repeated target", [attempt("a1"), attempt("a1")]],
    ["another type", [{ type: "orchestrator", id: "o1" }]],
    ["an extra key", [{ type: "attempt", id: "a1", x: 1 }]],
    ["a null entry", [null]],
    ["a slash in an id", [attempt("a/b")]],
    ["a colon in an id", [attempt("a:b")]],
    ["an empty id", [attempt("")]],
    ["a long id", [attempt("a".repeat(129))]],
    ["a dot id", [attempt(".")]],
    ["a double dot id", [attempt("..")]],
    ["a number as id", [{ type: "attempt", id: 7 }]],
  ];

  it.each(bad)("refuses bad targets without fetching: %s", async (_name, targets) => {
    const calls: Call[] = [];
    const relay = await createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: targets as TailTarget[],
      after: null,
      fetchImpl: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        calls.push({ url: String(input), init });
        throw new Error("not expected");
      }) as typeof fetch,
    });
    expect(relay).toEqual({ status: "refused", reason: "bad-targets" });
    expect(calls).toHaveLength(0);
  });

  it("opens one stream per target with the bearer, up to 16", async () => {
    const calls: Call[] = [];
    const targets = Array.from({ length: 16 }, (_v, i) => attempt(`a.${i}_-`));
    const byId = Object.fromEntries(targets.map((t) => [t.id, upstream()]));
    await frames(await open({ targets, fetchImpl: fakeFetch(byId, calls) }));
    expect(calls.map((c) => c.url)).toEqual(targets.map((t) => `http://api.test/v1/attempts/${t.id}/tail`));
    expect(calls[0]?.init.headers).toEqual({ accept: "application/x-ndjson", authorization: `Bearer ${TOKEN}` });
    expect(calls[0]?.init.redirect).toBe("error");
  });
});

describe("createTailRelay frames", () => {
  it("writes each event as a tail frame with a per-target id", async () => {
    const sent = event("a1", 3, { kind: "message", text: "hello", summary: { tool: "read", bytes: 5 } });
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: upstream([sent, ""]) }) }));
    expect(tails(all)).toEqual([{ event: "tail", id: "attempt:a1:runner:3", data: sent }]);
  });

  it("relays upstream control lines for their target and adds no second ending", async () => {
    const source = upstream([{ control: "ended", reason: "ended" }]);
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: source }) }));
    expect(controls(all)).toEqual([{ control: "ended", reason: "ended", target: attempt("a1") }]);
  });

  it("reports a stream that closes without an ending as unavailable", async () => {
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: upstream([event("a1", 1)]) }) }));
    expect(controls(all)).toEqual([{ control: "unavailable", reason: "stream-closed", target: attempt("a1") }]);
  });

  it("still reports the close after a session outage notice", async () => {
    const source = upstream([{ control: "unavailable", reason: "session-events-unavailable" }]);
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: source }) }));
    expect(controls(all).map((c) => c.reason)).toEqual(["session-events-unavailable", "stream-closed"]);
  });

  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["text that is not JSON", "{oops"],
    ["a JSON null", "null"],
    ["an array", "[]"],
    ["a missing seq", { ...event("a1", 1), seq: undefined }],
    ["a string seq", { ...event("a1", 1), seq: "1" }],
    ["a negative seq", event("a1", -1)],
    ["an unknown kind", event("a1", 1, { kind: "other" })],
    ["an unknown schema version", event("a1", 1, { schemaVersion: 2 })],
    ["an extra key", event("a1", 1, { extra: true })],
    ["a reserved key", line(event("a1", 1)).replace("{", '{"__proto__":{},').trim()],
    ["a reserved summary key", line(event("a1", 1)).replace('"summary":{', '"summary":{"constructor":"x"').trim()],
    ["a wrong summary type", event("a1", 1, { summary: { bytes: "5" } })],
    ["a missing count off a gap", event("a1", 1, { summary: { missing: 2 } })],
    ["a gap without a count", event("a1", 1, { kind: "gap" })],
    ["a gap with text", event("a1", 1, { kind: "gap", summary: { missing: 1 }, text: "x" })],
    ["a null text", event("a1", 1, { text: null })],
    ["a bad timestamp", event("a1", 1, { at: "yesterday" })],
    ["a bad redaction", event("a1", 1, { redaction: "some" })],
    ["another attempt", event("a2", 1)],
    ["an unknown source", event("a1", 1, { source: { attemptId: "a1", kind: "other" } })],
    ["an unknown control", { control: "other", reason: "ended" }],
    ["an unknown control reason", { control: "gap", reason: "free words" }],
    ["a control with an extra key", { control: "gap", reason: "ended", at: AT }],
  ];

  it.each(malformed)("drops a malformed line with a gap: %s", async (_name, bad) => {
    const source = upstream([bad, event("a1", 9)]);
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: source }) }));
    expect(tails(all).map((f) => f.id)).toEqual(["attempt:a1:runner:9"]);
    expect(controls(all)[0]).toEqual({ control: "gap", reason: "malformed-line", target: attempt("a1") });
  });

  it("drops a line that is not valid UTF-8 with a gap", async () => {
    const source = upstream([], { open: true });
    const body = await open({ fetchImpl: fakeFetch({ a1: source }) });
    // A well-formed event line with one byte of its text replaced by a byte no UTF-8 sequence holds.
    const bytes = new TextEncoder().encode(line(event("a1", 1, { text: "?" })));
    bytes[bytes.indexOf("?".charCodeAt(0))] = 0xff;
    source.pushBytes(bytes);
    source.close();
    const all = await frames(body);
    expect(tails(all)).toEqual([]);
    expect(controls(all)[0]?.reason).toBe("malformed-line");
  });

  it("drops a line over the buffer bound with one gap and reads the next", async () => {
    const source = upstream([], { open: true });
    const body = await open({ fetchImpl: fakeFetch({ a1: source }) });
    const long = JSON.stringify(event("a1", 1, { text: "y ".repeat(40_000) }));
    source.push(long.slice(0, 50_000));
    source.push(long.slice(50_000, 70_000));
    source.push(`${long.slice(70_000)}\n${line(event("a1", 2))}`);
    source.close();
    const all = await frames(body);
    expect(tails(all).map((f) => f.id)).toEqual(["attempt:a1:runner:2"]);
    expect(controls(all).filter((c) => c.control === "gap")).toEqual([
      { control: "gap", reason: "line-too-long", target: attempt("a1") },
    ]);
  });

  it("joins a line split across chunks", async () => {
    const source = upstream([], { open: true });
    const body = await open({ fetchImpl: fakeFetch({ a1: source }) });
    const text = line(event("a1", 4));
    source.push(text.slice(0, 10));
    source.push(text.slice(10));
    source.close();
    expect(tails(await frames(body)).map((f) => f.id)).toEqual(["attempt:a1:runner:4"]);
  });

  // Built at run time so no secret-shaped literal sits in the file.
  const shaped = ["gh", "p_", "a".repeat(30)].join("");
  const spread = ["pass", "word =\n", "'abcdefgh'"].join("");

  it.each([
    ["a token shape", `see ${shaped} here`],
    ["a shape split over lines", spread],
  ])("withholds text holding %s", async (_name, text) => {
    const source = upstream([event("a1", 1, { kind: "message", text })]);
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: source }) }));
    const [frame] = tails(all);
    expect(frame?.data.redaction).toBe("redacted");
    expect(frame?.data).not.toHaveProperty("text");
    expect(JSON.stringify(all)).not.toContain("abcdefgh");
    expect(JSON.stringify(all)).not.toContain(shaped);
  });

  it("drops an event whose summary holds a token shape", async () => {
    const source = upstream([event("a1", 1, { summary: { path: `/x/${shaped}` } })]);
    const all = await frames(await open({ fetchImpl: fakeFetch({ a1: source }) }));
    expect(tails(all)).toEqual([]);
    expect(JSON.stringify(all)).not.toContain(shaped);
  });
});

describe("createTailRelay resume cursor", () => {
  async function urlsFor(after: unknown): Promise<string[]> {
    const calls: Call[] = [];
    const byId = { a1: upstream(), a2: upstream() };
    const body = await open({
      targets: [attempt("a1"), attempt("a2")],
      after: after as string,
      fetchImpl: fakeFetch(byId, calls),
    });
    await frames(body);
    return calls.map((c) => c.url.slice("http://api.test/v1/attempts/".length));
  }

  it("never sends one target the cursor of another", async () => {
    expect(await urlsFor("attempt:a2:conductor:12")).toEqual(["a1/tail", "a2/tail?after=conductor%3A12"]);
  });

  it.each([
    "attempt:a3:runner:1",
    "orchestrator:a1:runner:1",
    "attempt:a1:other:1",
    "attempt:a1:runner:-1",
    "attempt:a1:runner:01",
    "attempt:a1:runner:9999999999999999",
    "attempt:a1:runner:1:2",
    "attempt:a1:runner",
    "runner:1",
    "",
    `attempt:a1:runner:1${" ".repeat(300)}`,
    42,
    ["attempt:a1:runner:1"],
  ])("ignores a cursor that is malformed or names no target: %j", async (after) => {
    expect(await urlsFor(after)).toEqual(["a1/tail", "a2/tail"]);
  });
});

describe("createTailRelay failures", () => {
  it.each([
    ["a thrown fetch", new Error("host name in here")],
    ["a non-200 answer", new Response("no", { status: 401 })],
    ["a 200 without a body", new Response(null, { status: 200 })],
  ])("is unavailable when every upstream fails: %s", async (_name, answer) => {
    const relay = await createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: [attempt("a1")],
      after: null,
      fetchImpl: fakeFetch({ a1: answer }),
    });
    expect(relay).toEqual({ status: "unavailable", reason: "no tail stream could be opened" });
  });

  it("cancels every refused upstream body", async () => {
    const sources = { a1: upstream([], { status: 503, open: true }), a2: upstream([], { status: 404, open: true }) };
    const calls: Call[] = [];
    const relay = await createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: [attempt("a1"), attempt("a2")],
      after: null,
      fetchImpl: fakeFetch(sources, calls),
    });
    expect(relay.status).toBe("unavailable");
    expect([sources.a1.cancelled, sources.a2.cancelled]).toEqual([true, true]);
    expect(calls.map((c) => c.init.signal?.aborted)).toEqual([true, true]);
  });

  it("keeps the others when one upstream fails", async () => {
    const byId = { a1: new Error("x"), a2: upstream([event("a2", 1)]) };
    const all = await frames(await open({ targets: [attempt("a1"), attempt("a2")], fetchImpl: fakeFetch(byId) }));
    expect(controls(all)[0]).toEqual({ control: "unavailable", reason: "open-failed", target: attempt("a1") });
    expect(tails(all).map((f) => f.id)).toEqual(["attempt:a2:runner:1"]);
  });

  it("reports a stream that errors and keeps reading the others", async () => {
    const byId = { a1: upstream([], { open: true }), a2: upstream([], { open: true }) };
    const body = await open({ targets: [attempt("a1"), attempt("a2")], fetchImpl: fakeFetch(byId) });
    byId.a1.fail();
    await settle();
    byId.a2.push(line(event("a2", 1)));
    byId.a2.close();
    const all = await frames(body);
    expect(controls(all)[0]).toEqual({ control: "unavailable", reason: "stream-failed", target: attempt("a1") });
    expect(tails(all).map((f) => f.id)).toEqual(["attempt:a2:runner:1"]);
  });

  it("abandons an upstream that does not answer within the open limit", async () => {
    vi.useFakeTimers();
    const pending = createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: [attempt("a1")],
      after: null,
      fetchImpl: fakeFetch({}),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).status).toBe("unavailable");
  });

  it("ends an upstream that stays silent past the idle limit", async () => {
    vi.useFakeTimers();
    const source = upstream([], { open: true });
    const body = await open({ fetchImpl: fakeFetch({ a1: source }) });
    const text = new Response(body).text();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(source.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const all = parseFrames(await text);
    expect(controls(all)).toEqual([{ control: "unavailable", reason: "idle", target: attempt("a1") }]);
    expect(source.cancelled).toBe(true);
  });

  it("sends a keep-alive comment while nothing arrives", async () => {
    vi.useFakeTimers();
    const source = upstream([], { open: true });
    const reader = (await open({ fetchImpl: fakeFetch({ a1: source }) })).getReader();
    const first = reader.read();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(new TextDecoder().decode((await first).value)).toBe(": keep-alive\n\n");
    await reader.cancel();
  });

  /** An open-ended upstream that produces one line each time it is read. */
  function counted(total: number, extra: Record<string, unknown> = {}) {
    const state = { reads: 0 };
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          state.reads += 1;
          controller.enqueue(encoder.encode(line(event("a1", state.reads, extra))));
          if (state.reads === total) {
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    return { response: new Response(body), state };
  }

  it.each([
    ["256 frames", 600, {}, 250, 260],
    ["256 KiB", 40, { text: "y ".repeat(20_000) }, 6, 9],
  ])("stops reading at %s until the consumer reads, then delivers every frame", async (_name, total, extra, min, max) => {
    const source = counted(total, extra);
    const body = await open({ fetchImpl: fakeFetch({ a1: source.response }) });
    await settle();
    expect(source.state.reads).toBeGreaterThanOrEqual(min);
    expect(source.state.reads).toBeLessThanOrEqual(max);
    const all = await frames(body);
    expect(tails(all).map((f) => f.id)).toEqual(Array.from({ length: total }, (_v, i) => `attempt:a1:runner:${i + 1}`));
    expect(controls(all).map((c) => c.reason)).toEqual(["stream-closed"]);
  });

  it("does not count the time spent waiting for the consumer as upstream silence", async () => {
    vi.useFakeTimers();
    const source = counted(600);
    const body = await open({ fetchImpl: fakeFetch({ a1: source.response }) });
    await vi.advanceTimersByTimeAsync(600_000);
    const all = await frames(body);
    expect(tails(all)).toHaveLength(600);
    expect(controls(all).map((c) => c.reason)).toEqual(["stream-closed"]);
  });

  it("delivers every event and every ending of 16 targets to a slow reader over HTTP", async () => {
    const targets = Array.from({ length: 16 }, (_v, i) => attempt(`a${i}`));
    const api = createServer((request, response) => {
      const id = request.url?.split("/")[3] ?? "";
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      for (let seq = 1; seq <= 20; seq += 1) {
        response.write(line(event(id, seq, { text: "y ".repeat(2_000) })));
      }
      response.end(line({ control: "ended", reason: "ended" }));
    });
    const web = createServer((_request, response) => {
      void (async () => {
        const body = await open({ url: apiUrl, targets, fetchImpl: fetch });
        response.writeHead(200, { "content-type": "text/event-stream" });
        await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), response);
      })();
    });
    const listen = async (server: Server): Promise<string> => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const apiUrl = await listen(api);
    try {
      const response = await fetch(await listen(web));
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        text += decoder.decode(chunk.value, { stream: true });
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const all = parseFrames(text);
      expect(tails(all)).toHaveLength(320);
      expect(
        controls(all)
          .map((c) => `${c.control} ${c.target?.id}`)
          .sort(),
      ).toEqual(targets.map((t) => `ended ${t.id}`).sort());
    } finally {
      for (const server of [web, api]) {
        server.closeAllConnections();
        server.close();
      }
    }
  }, 30_000);

  it("closes cleanly when the caller aborts while an upstream is still opening", async () => {
    vi.useFakeTimers();
    const opened = upstream([], { open: true });
    const calls: Call[] = [];
    const caller = new AbortController();
    const added = vi.spyOn(caller.signal, "addEventListener");
    const removed = vi.spyOn(caller.signal, "removeEventListener");
    const pending = createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: [attempt("a1"), attempt("a2")],
      after: null,
      fetchImpl: fakeFetch({ a1: opened }, calls),
      signal: caller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    expect(await pending).toEqual({ status: "unavailable", reason: "the request was abandoned" });
    expect(opened.cancelled).toBe(true);
    expect(calls.map((c) => c.init.signal?.aborted)).toEqual([true, true]);
    expect(removed.mock.calls.map((c) => c[1])).toEqual(added.mock.calls.map((c) => c[1]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts every upstream when the body is cancelled", async () => {
    const byId = { a1: upstream([], { open: true }), a2: upstream([], { open: true }) };
    const calls: Call[] = [];
    const body = await open({ targets: [attempt("a1"), attempt("a2")], fetchImpl: fakeFetch(byId, calls) });
    await body.cancel();
    expect([byId.a1.cancelled, byId.a2.cancelled]).toEqual([true, true]);
    expect(calls.map((c) => c.init.signal?.aborted)).toEqual([true, true]);
  });

  it("closes the body and aborts every upstream when the caller's signal aborts", async () => {
    const source = upstream([], { open: true });
    const caller = new AbortController();
    const body = await open({ fetchImpl: fakeFetch({ a1: source }), signal: caller.signal });
    const text = new Response(body).text();
    caller.abort();
    expect(await text).toBe("");
    expect(source.cancelled).toBe(true);
  });

  it("is unavailable, without fetching, when the caller's signal has already aborted", async () => {
    const calls: Call[] = [];
    const relay = await createTailRelay({
      url: URL_BASE,
      token: TOKEN,
      targets: [attempt("a1")],
      after: null,
      fetchImpl: fakeFetch({}, calls),
      signal: AbortSignal.abort(),
    });
    expect(relay).toEqual({ status: "unavailable", reason: "the request was abandoned" });
    expect(calls).toHaveLength(0);
  });
});

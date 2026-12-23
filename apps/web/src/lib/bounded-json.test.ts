import { describe, expect, it, vi } from "vitest";

import { readBoundedUpstreamJson } from "./bounded-json";

const TOO_LARGE = { ok: false, reason: "too-large" };
const UNREADABLE = { ok: false, reason: "unreadable" };

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A response over a stream that hands out the given chunks, then closes. */
function streamed(chunks: readonly unknown[], headers: Record<string, string> = {}) {
  const cancel = vi.fn();
  let next = 0;
  const body = new ReadableStream<unknown>(
    {
      pull(controller) {
        if (next === chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[next]);
        next += 1;
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const response = { headers: new Headers(headers), body } as unknown as Response;
  return { response, cancel, pulled: () => next };
}

/** A response whose reader answers every `read` with the given function. */
function scripted(read: () => unknown, cancel: () => unknown = () => Promise.resolve()) {
  const reader = { read: vi.fn(read), cancel: vi.fn(cancel) };
  const response = {
    headers: new Headers(),
    body: { getReader: () => reader },
  } as unknown as Response;
  return { response, reader };
}

const nested = (levels: number): string => `${"[".repeat(levels)}${"]".repeat(levels)}`;

describe("readBoundedUpstreamJson", () => {
  it("decodes a value split across chunks, and takes arrays and primitives", async () => {
    const split = streamed([encode('{"a":'), encode(""), encode('[1,"é"]}')]);
    await expect(readBoundedUpstreamJson(split.response)).resolves.toEqual({
      ok: true,
      value: { a: [1, "é"] },
    });
    expect(split.cancel).not.toHaveBeenCalled();
    await expect(readBoundedUpstreamJson(new Response("[true,null]"))).resolves.toEqual({
      ok: true,
      value: [true, null],
    });
    await expect(readBoundedUpstreamJson(new Response("7"))).resolves.toEqual({ ok: true, value: 7 });
  });

  it("refuses an oversized answer and cancels it", async () => {
    for (const length of ["65537", "1e300"]) {
      const declared = streamed([encode("{}")], { "content-length": length });
      await expect(readBoundedUpstreamJson(declared.response)).resolves.toEqual(TOO_LARGE);
      expect(declared.cancel).toHaveBeenCalledTimes(1);
      expect(declared.pulled()).toBe(0);
    }

    const measured = streamed([new Uint8Array(65_536), new Uint8Array(1), new Uint8Array(1)]);
    await expect(readBoundedUpstreamJson(measured.response)).resolves.toEqual(TOO_LARGE);
    expect(measured.cancel).toHaveBeenCalledTimes(1);
    expect(measured.pulled()).toBe(2);
  });

  it("ignores a length header that is not a finite number over the limit", async () => {
    for (const length of ["abc", "Infinity", "9".repeat(400), "-1", "", "2"]) {
      const { response } = streamed([encode('{"a":1}')], { "content-length": length });
      await expect(readBoundedUpstreamJson(response)).resolves.toEqual({ ok: true, value: { a: 1 } });
    }
  });

  it("reads an answer at the limit and refuses one byte more", async () => {
    await expect(readBoundedUpstreamJson(new Response('"abc"'), 5)).resolves.toEqual({
      ok: true,
      value: "abc",
    });
    await expect(readBoundedUpstreamJson(new Response('"abcd"'), 5)).resolves.toEqual(TOO_LARGE);
    const full = `"${"a".repeat(65_534)}"`;
    await expect(readBoundedUpstreamJson(new Response(full))).resolves.toMatchObject({ ok: true });
    await expect(readBoundedUpstreamJson(new Response(`${full} `))).resolves.toEqual(TOO_LARGE);
  });

  it("refuses a non-empty chunk when the limit is not a number", async () => {
    await expect(readBoundedUpstreamJson(new Response("{}"), Number.NaN)).resolves.toEqual(TOO_LARGE);
  });

  it("stops after the fixed number of reads", async () => {
    const endless = scripted(() => Promise.resolve({ done: false, value: new Uint8Array(0) }));
    await expect(readBoundedUpstreamJson(endless.response)).resolves.toEqual(UNREADABLE);
    expect(endless.reader.read).toHaveBeenCalledTimes(4096);
    expect(endless.reader.cancel).toHaveBeenCalledTimes(1);

    const spaces = Array.from({ length: 4094 }, () => encode(" "));
    const atLimit = streamed([encode("1"), ...spaces]);
    await expect(readBoundedUpstreamJson(atLimit.response)).resolves.toEqual({ ok: true, value: 1 });
    const overLimit = streamed([encode("1"), ...spaces, encode(" ")]);
    await expect(readBoundedUpstreamJson(overLimit.response)).resolves.toEqual(UNREADABLE);
  });

  it("answers unreadable for a body it cannot accept", async () => {
    await expect(readBoundedUpstreamJson(new Response(null))).resolves.toEqual(UNREADABLE);
    const bodies = [
      new Uint8Array([0x22, 0xff, 0x22]),
      encode(""),
      encode("{"),
      encode('{"__proto__":{}}'),
      encode('{"a":[{"constructor":1}]}'),
      encode('{"prototype":1}'),
      encode(nested(9)),
    ];
    for (const bytes of bodies) {
      await expect(readBoundedUpstreamJson(streamed([bytes]).response)).resolves.toEqual(UNREADABLE);
    }
    await expect(readBoundedUpstreamJson(new Response(nested(8)))).resolves.toMatchObject({ ok: true });
  });

  it("never throws for a hostile response", async () => {
    const fail = (): never => {
      throw new Error("hostile");
    };
    const headers = new Headers();
    const responses: unknown[] = [
      undefined,
      7,
      { headers: { get: fail }, body: null },
      {
        headers,
        get body() {
          return fail();
        },
      },
      { headers, body: undefined },
      { headers, body: 5 },
      { headers, body: { getReader: fail } },
      new Proxy({}, { get: fail }),
    ];
    for (const response of responses) {
      await expect(readBoundedUpstreamJson(response as Response)).resolves.toEqual(UNREADABLE);
    }
  });

  it("answers unreadable and cancels when a read fails or yields no result", async () => {
    const reads: (() => unknown)[] = [
      () => {
        throw new Error("hostile");
      },
      () => Promise.reject(new Error("hostile")),
      () => Promise.resolve(undefined),
      () => Promise.resolve(3),
    ];
    const cancels: (() => unknown)[] = [
      () => Promise.resolve(),
      () => {
        throw new Error("hostile");
      },
      () => Promise.reject(new Error("hostile")),
    ];
    for (const read of reads) {
      for (const cancel of cancels) {
        const { response, reader } = scripted(read, cancel);
        await expect(readBoundedUpstreamJson(response)).resolves.toEqual(UNREADABLE);
        expect(reader.cancel).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("answers unreadable for a chunk that is not a plain byte array", async () => {
    const holed: number[] = [49, 49];
    delete holed[0];
    const chunks: unknown[] = [
      undefined,
      "1",
      49,
      {},
      { byteLength: 1, length: 1, 0: 49 },
      holed,
      new ArrayBuffer(1),
      new Uint16Array([49]),
      Buffer.from("1"),
      Object.create(Uint8Array.prototype),
      new Proxy(encode("1"), {}),
    ];
    for (const chunk of chunks) {
      const { response, cancel } = streamed([chunk, encode("1")]);
      await expect(readBoundedUpstreamJson(response)).resolves.toEqual(UNREADABLE);
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it("counts the real byte length of a chunk that claims another", async () => {
    const chunk = encode('"abcd"');
    Object.defineProperty(chunk, "byteLength", { value: 0 });
    await expect(readBoundedUpstreamJson(streamed([chunk]).response, 5)).resolves.toEqual(TOO_LARGE);
  });

  it("keeps the refusal when cancelling fails or never settles", async () => {
    const cancels: (() => unknown)[] = [
      () => {
        throw new Error("hostile");
      },
      () => Promise.reject(new Error("hostile")),
      () => new Promise(() => {}),
    ];
    for (const cancel of cancels) {
      const over = scripted(() => Promise.resolve({ done: false, value: new Uint8Array(2) }), cancel);
      await expect(readBoundedUpstreamJson(over.response, 1)).resolves.toEqual(TOO_LARGE);
      const declared = {
        headers: new Headers({ "content-length": "2" }),
        body: { cancel },
      } as unknown as Response;
      await expect(readBoundedUpstreamJson(declared, 1)).resolves.toEqual(TOO_LARGE);
    }
  });
});

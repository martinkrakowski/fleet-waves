import { describe, expect, it, vi } from "vitest";

import { MAX_TEXT_BODY_BYTES, asTextBodyFetch } from "./text-body";
import { createEndpointReader } from "./transport";

const FALLBACK = "fallback";

/** A body of the given chunks that fails with `error` after them, or ends. */
function streamOf(chunks: readonly Uint8Array[], error?: Error) {
  const cancel = vi.fn();
  let next = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[next++];
        if (chunk !== undefined) {
          controller.enqueue(chunk);
        } else if (error !== undefined) {
          controller.error(error);
        } else {
          controller.close();
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return { body, cancel };
}

const read = (body: ReadableStream<Uint8Array> | null, status = 200) =>
  createEndpointReader({
    baseUrl: "http://localhost:3001",
    fetchImpl: asTextBodyFetch(async () => new Response(body, { status })),
    timeoutMs: 5_000,
    token: null,
  })<string>("/v1/requests", FALLBACK);

describe("asTextBodyFetch", () => {
  it("yields the exact text, also when a character is split over two chunks", async () => {
    const bytes = new TextEncoder().encode("\ufeff{\"a\":\"é\"}");
    const split = bytes.indexOf(0xc3) + 1;

    const result = await read(streamOf([bytes.slice(0, split), bytes.slice(split)]).body);

    expect(result).toMatchObject({ source: "api", status: 200, data: "\ufeff{\"a\":\"é\"}" });
  });

  it("falls back when a body is not valid UTF-8", async () => {
    const invalid = streamOf([new Uint8Array([0x22, 0xff, 0x22]), new Uint8Array([0x20])]);
    const cutShort = streamOf([new Uint8Array([0x22, 0xc3])]);

    for (const { body } of [invalid, cutShort]) {
      const result = await read(body);
      expect(result).toMatchObject({ source: "fixture-fallback", status: 200, data: FALLBACK });
      expect(result.fallbackReason).toContain("unparseable");
    }
    expect(invalid.cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps a body at the limit and drops one byte more without decoding the last chunk", async () => {
    const full = new Uint8Array(MAX_TEXT_BODY_BYTES).fill(0x20);
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      const kept = await read(streamOf([full]).body);
      expect(kept.data).toHaveLength(MAX_TEXT_BODY_BYTES);

      decode.mockClear();
      const crossing = new Uint8Array(4 * MAX_TEXT_BODY_BYTES);
      const over = streamOf([new Uint8Array([0x20]), crossing, full]);
      expect(await read(over.body)).toMatchObject({ source: "api", data: "" });
      expect(over.cancel).toHaveBeenCalledTimes(1);
      expect(decode.mock.calls.some(([input]) => input === crossing)).toBe(false);
      expect(decode).toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it("reports a body that times out as a timeout and a broken one as unreachable", async () => {
    const late = Object.assign(new Error("late"), { name: "TimeoutError" });
    const start = new Uint8Array([0x7b]);

    expect((await read(streamOf([start], late).body)).fallbackReason).toContain("timed out");
    expect((await read(streamOf([start], new Error("reset")).body)).fallbackReason).toContain("unreachable: reset");
  });

  it("yields empty text for an answer without a body and passes a failed answer through", async () => {
    expect(await read(null)).toMatchObject({ source: "api", data: "" });
    expect(await read(streamOf([]).body, 500)).toMatchObject({ source: "fixture-fallback", status: 500 });
  });
});

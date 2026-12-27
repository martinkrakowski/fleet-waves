/**
 * Line framing tests. Every title states what its body asserts; boundary
 * lengths are built at runtime and every failure is checked against its exact
 * `DecodeErrorCode`.
 */

import { describe, expect, it } from 'vitest';
import { FrameDecoder, MAX_FRAME_BYTES, encodeFrame } from '../index.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A JSON object line body of exactly `size` bytes (ASCII padding in one string). */
function objectOfSize(size: number): Uint8Array {
  const overhead = '{"p":""}'.length;
  return bytes(`{"p":"${'a'.repeat(size - overhead)}"}`);
}

function withNewline(body: Uint8Array): Uint8Array {
  const line = new Uint8Array(body.length + 1);
  line.set(body);
  line[body.length] = 0x0a;
  return line;
}

describe('encodeFrame', () => {
  it('encodes one compact JSON object as a newline-terminated line', () => {
    expect(new TextDecoder().decode(encodeFrame({ a: 1, b: ['x'] }))).toBe('{"a":1,"b":["x"]}\n');
    expect(new TextDecoder().decode(encodeFrame({ s: 'é✓' }))).toBe('{"s":"é✓"}\n');
  });

  it('throws for an object whose JSON form is not an object', () => {
    expect(() => encodeFrame(new Date(0))).toThrow(TypeError);
    expect(() => encodeFrame({ toJSON: () => 'x' })).toThrow(TypeError);
  });

  it('throws for non-objects and for a frame over the limit', () => {
    for (const frame of [null, undefined, [], 'x', 1, true]) {
      expect(() => encodeFrame(frame)).toThrow(TypeError);
    }
    expect(encodeFrame(JSON.parse(new TextDecoder().decode(objectOfSize(MAX_FRAME_BYTES)))).length).toBe(MAX_FRAME_BYTES + 1);
    expect(() => encodeFrame(JSON.parse(new TextDecoder().decode(objectOfSize(MAX_FRAME_BYTES + 1))))).toThrow(RangeError);
  });
});

describe('FrameDecoder', () => {
  it('FrameDecoder reassembles a frame split across three chunks', () => {
    const decoder = new FrameDecoder();
    const line = encodeFrame({ v: 1, id: 'split', note: 'é✓' });
    const first = decoder.push(line.subarray(0, 5));
    const second = decoder.push(line.subarray(5, 18));
    const third = decoder.push(line.subarray(18));
    expect(first).toEqual({ frames: [] });
    expect(second).toEqual({ frames: [] });
    expect(third).toEqual({ frames: [{ v: 1, id: 'split', note: 'é✓' }] });
  });

  it('reassembles a multi-byte character split between chunks', () => {
    const decoder = new FrameDecoder();
    const line = encodeFrame({ s: '✓' });
    const cut = line.indexOf(0xe2) + 1;
    expect(decoder.push(line.subarray(0, cut))).toEqual({ frames: [] });
    expect(decoder.push(line.subarray(cut))).toEqual({ frames: [{ s: '✓' }] });
  });

  it('FrameDecoder yields two frames delivered in one chunk', () => {
    const decoder = new FrameDecoder();
    const a = encodeFrame({ n: 1 });
    const b = encodeFrame({ n: 2 });
    const both = new Uint8Array(a.length + b.length);
    both.set(a);
    both.set(b, a.length);
    expect(decoder.push(both)).toEqual({ frames: [{ n: 1 }, { n: 2 }] });
  });

  it('buffers an unterminated fragment until its newline arrives', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(bytes('{"n":1}\n{"n"'))).toEqual({ frames: [{ n: 1 }] });
    expect(decoder.push(bytes(':2}'))).toEqual({ frames: [] });
    expect(decoder.push(bytes('\n'))).toEqual({ frames: [{ n: 2 }] });
    expect(decoder.push(new Uint8Array(0))).toEqual({ frames: [] });
  });

  it('copies buffered bytes so a caller may reuse its chunk', () => {
    const decoder = new FrameDecoder();
    const chunk = bytes('{"n":');
    decoder.push(chunk);
    chunk.fill(0x78);
    expect(decoder.push(bytes('1}\n'))).toEqual({ frames: [{ n: 1 }] });
  });

  it('accepts a line of exactly 1048576 bytes and refuses one of 1048577', () => {
    const exact = new FrameDecoder().push(withNewline(objectOfSize(MAX_FRAME_BYTES)));
    expect(exact.error).toBeUndefined();
    expect(exact.frames).toHaveLength(1);

    const over = new FrameDecoder().push(withNewline(objectOfSize(MAX_FRAME_BYTES + 1)));
    expect(over).toEqual({ frames: [], error: 'frame-too-long' });

    const unterminatedExact = new FrameDecoder();
    expect(unterminatedExact.push(objectOfSize(MAX_FRAME_BYTES))).toEqual({ frames: [] });
    expect(unterminatedExact.push(bytes('\n')).frames).toHaveLength(1);

    const unterminatedOver = new FrameDecoder();
    expect(unterminatedOver.push(objectOfSize(MAX_FRAME_BYTES))).toEqual({ frames: [] });
    expect(unterminatedOver.push(bytes('x'))).toEqual({ frames: [], error: 'frame-too-long' });
  });

  it('FrameDecoder fails the stream on a line longer than the frame limit and yields nothing after', () => {
    const decoder = new FrameDecoder();
    const line = withNewline(objectOfSize(MAX_FRAME_BYTES + 1));
    const result = decoder.push(line);
    expect(result).toEqual({ frames: [], error: 'frame-too-long' });
    expect(decoder.push(encodeFrame({ n: 1 }))).toEqual({ frames: [], error: 'stream-failed' });

    const chunked = new FrameDecoder();
    const chunks = [objectOfSize(700_000), objectOfSize(700_000), encodeFrame({ n: 1 })];
    const outcomes = chunks.map((chunk) => chunked.push(chunk));
    expect(outcomes[0]).toEqual({ frames: [] });
    expect(outcomes[1]).toEqual({ frames: [], error: 'frame-too-long' });
    expect(outcomes[2]).toEqual({ frames: [], error: 'stream-failed' });

    const twoMiB = new FrameDecoder();
    expect(twoMiB.push(new Uint8Array(2 * 1024 * 1024).fill(0x61)).error).toBe('frame-too-long');
  });

  it('delivers frames completed before an over-long line in the same chunk', () => {
    const decoder = new FrameDecoder();
    const good = encodeFrame({ n: 1 });
    const long = withNewline(objectOfSize(MAX_FRAME_BYTES + 1));
    const chunk = new Uint8Array(good.length + long.length);
    chunk.set(good);
    chunk.set(long, good.length);
    expect(decoder.push(chunk)).toEqual({ frames: [{ n: 1 }], error: 'frame-too-long' });
  });

  it('FrameDecoder fails the stream on invalid UTF-8', () => {
    const cases: Uint8Array[] = [
      Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]),
      Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x22, 0x7d, 0x0a]),
      Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d, 0x0a]),
      Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc0, 0x80, 0x22, 0x7d, 0x0a]),
    ];
    for (const invalid of cases) {
      const decoder = new FrameDecoder();
      expect(decoder.push(invalid)).toEqual({ frames: [], error: 'invalid-utf8' });
      expect(decoder.push(encodeFrame({ n: 1 }))).toEqual({ frames: [], error: 'stream-failed' });
    }
    const afterGood = new FrameDecoder();
    const good = encodeFrame({ n: 1 });
    const chunk = new Uint8Array(good.length + cases[0].length);
    chunk.set(good);
    chunk.set(cases[0], good.length);
    expect(afterGood.push(chunk)).toEqual({ frames: [{ n: 1 }], error: 'invalid-utf8' });
  });

  it('fails the stream on invalid JSON with invalid-json', () => {
    for (const text of ['{"a":\n', 'not json\n', '{"a":1,}\n', '   \n', "{'a':1}\n"]) {
      const decoder = new FrameDecoder();
      expect(decoder.push(bytes(text))).toEqual({ frames: [], error: 'invalid-json' });
    }
    const decoder = new FrameDecoder();
    expect(decoder.push(bytes('{"n":1}\n{"a":\n{"n":3}\n'))).toEqual({ frames: [{ n: 1 }], error: 'invalid-json' });
  });

  it('fails the stream on an empty line and on non-object JSON with not-an-object', () => {
    for (const text of ['\n', 'null\n', '[]\n', '123\n', '"x"\n', 'true\n', '[{"a":1}]\n']) {
      const decoder = new FrameDecoder();
      expect(decoder.push(bytes(text))).toEqual({ frames: [], error: 'not-an-object' });
      expect(decoder.push(bytes('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
    }
    const decoder = new FrameDecoder();
    expect(decoder.push(bytes('{"n":1}\n\n{"n":2}\n'))).toEqual({ frames: [{ n: 1 }], error: 'not-an-object' });
  });

  it('FrameDecoder refuses non-Uint8Array chunk with not-an-object', () => {
    for (const chunk of [null, undefined, 'text', 5, {}, [1, 2], new ArrayBuffer(4)]) {
      const decoder = new FrameDecoder();
      expect(decoder.push(chunk as unknown as Uint8Array)).toEqual({ frames: [], error: 'not-an-object' });
      expect(decoder.push(bytes('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
    }
  });

  it('refuses a Proxy-wrapped chunk without throwing, even with a throwing length getter', () => {
    const hostile = new Proxy(new Uint8Array(4), {
      get(target, key, receiver) {
        if (key === 'length') throw new Error('length trap invoked');
        return Reflect.get(target, key, receiver);
      },
    });
    const decoder = new FrameDecoder();
    expect(decoder.push(hostile)).toEqual({ frames: [], error: 'not-an-object' });
    expect(decoder.push(bytes('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('reads a Uint8Array subclass through intrinsics and never calls its overridden methods', () => {
    class Hostile extends Uint8Array {
      override indexOf(): number {
        throw new Error('indexOf invoked');
      }
      override subarray(): Uint8Array<ArrayBuffer> {
        throw new Error('subarray invoked');
      }
      override slice(): Uint8Array<ArrayBuffer> {
        throw new Error('slice invoked');
      }
    }
    const line = bytes('{"n":1}\n{"m":2}');
    const hostile = new Hostile(line.length);
    hostile.set(line);
    Object.defineProperty(hostile, 'length', {
      get() {
        throw new Error('length invoked');
      },
    });
    const decoder = new FrameDecoder();
    expect(decoder.push(hostile)).toEqual({ frames: [{ n: 1 }] });
    expect(decoder.push(bytes('\n'))).toEqual({ frames: [{ m: 2 }] });
  });

  it('FrameDecoder poisons the stream after failure and returns stream-failed', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(bytes('\n')).error).toBe('not-an-object');
    for (let i = 0; i < 3; i += 1) {
      expect(decoder.push(encodeFrame({ n: i }))).toEqual({ frames: [], error: 'stream-failed' });
    }
    expect(decoder.push(new Uint8Array(0))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('keeps a decoder that has not failed usable across many frames', () => {
    const decoder = new FrameDecoder();
    for (let i = 0; i < 1000; i += 1) {
      expect(decoder.push(encodeFrame({ n: i }))).toEqual({ frames: [{ n: i }] });
    }
  });

  it('decodes a frame delivered one byte at a time', () => {
    const expected = { v: 1, id: 'one-byte', note: 'é✓' };
    const line = encodeFrame(expected);
    expect(new FrameDecoder().push(line)).toEqual({ frames: [expected] });

    const decoder = new FrameDecoder();
    const chunk = new Uint8Array(1);
    for (let i = 0; i < line.length - 1; i += 1) {
      chunk.set(line.subarray(i, i + 1));
      expect(decoder.push(chunk)).toEqual({ frames: [] });
    }
    chunk.set(line.subarray(line.length - 1));
    expect(decoder.push(chunk)).toEqual({ frames: [expected] });
    expect(decoder.push(encodeFrame({ after: true }))).toEqual({ frames: [{ after: true }] });
  });

  it('refuses an over-long line delivered one byte at a time', () => {
    const line = withNewline(objectOfSize(MAX_FRAME_BYTES + 1));
    const decoder = new FrameDecoder();
    const chunk = new Uint8Array(1);
    let outcome = decoder.push(chunk);
    for (let i = 0; i < line.length && outcome.error === undefined; i += 1) {
      chunk.set(line.subarray(i, i + 1));
      outcome = decoder.push(chunk);
    }
    expect(outcome).toEqual({ frames: [], error: 'frame-too-long' });
    expect(decoder.push(encodeFrame({ n: 1 }))).toEqual({ frames: [], error: 'stream-failed' });
  }, 30_000);

  it('is unaffected by a chunk mutated after push', () => {
    const expected = { p: 'a'.repeat(400), tail: 'é✓' };
    const line = encodeFrame(expected);
    expect(line.length).toBeGreaterThan(256);
    const decoder = new FrameDecoder();
    for (const piece of [
      line.subarray(0, 20),
      line.subarray(20, 120),
      line.subarray(120, 300),
      line.subarray(300, line.length - 1),
    ]) {
      const chunk = new Uint8Array(piece);
      expect(decoder.push(chunk)).toEqual({ frames: [] });
      chunk.fill(0x78);
    }
    const terminator = bytes('\n');
    expect(decoder.push(terminator)).toEqual({ frames: [expected] });
    terminator.fill(0x78);
    expect(decoder.push(encodeFrame({ n: 2 }))).toEqual({ frames: [{ n: 2 }] });
  });

  it('refuses an array-like object in place of a chunk with not-an-object', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push({ 0: 0x7b, length: 1 } as unknown as Uint8Array)).toEqual({
      frames: [],
      error: 'not-an-object',
    });
    expect(decoder.push(encodeFrame({ n: 1 }))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('decodes objects with missing, extra, or reserved keys unchanged', () => {
    const decoder = new FrameDecoder();
    const lines = [
      '{}',
      '{"a":1}',
      '{"__proto__":1,"constructor":2,"prototype":3,"extra":4}',
    ];
    for (const text of lines) {
      const result = decoder.push(bytes(`${text}\n`));
      expect(result.error).toBeUndefined();
      expect(result.frames).toEqual([JSON.parse(text)]);
      expect(Object.keys(result.frames[0] ?? {}).sort()).toEqual(
        Object.keys(JSON.parse(text)).sort(),
      );
    }
    expect(decoder.push(encodeFrame({ n: 1 }))).toEqual({ frames: [{ n: 1 }] });
  });
});

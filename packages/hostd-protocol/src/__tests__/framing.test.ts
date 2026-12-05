import { describe, expect, it } from 'vitest';
import { FrameDecoder, MAX_FRAME_BYTES, decodeHello, encodeFrame } from '../index.js';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A JSON object line body of exactly `size` bytes, without the trailing newline. */
function lineOfSize(size: number): Uint8Array {
  const prefix = '{"p":"';
  const suffix = '"}';
  const body = `${prefix}${'a'.repeat(size - prefix.length - suffix.length)}${suffix}`;
  expect(body.length).toBe(size);
  return text(body);
}

function withNewline(line: Uint8Array): Uint8Array {
  const out = new Uint8Array(line.length + 1);
  out.set(line);
  out[line.length] = 0x0a;
  return out;
}

describe('encodeFrame', () => {
  it('writes one JSON line terminated by a newline', () => {
    expect(new TextDecoder().decode(encodeFrame({ a: 1, b: 'é\n' }))).toBe('{"a":1,"b":"é\\n"}\n');
  });

  it('throws only when the value has no JSON form', () => {
    expect(() => encodeFrame(undefined)).toThrow(TypeError);
    expect(new TextDecoder().decode(encodeFrame(null))).toBe('null\n');
  });
});

describe('FrameDecoder', () => {
  it('FrameDecoder reassembles a frame split across three chunks', () => {
    const decoder = new FrameDecoder();
    const bytes = text('{"a":"héllo","b":[1,2,3]}\n');
    const first = bytes.subarray(0, 8);
    const second = bytes.subarray(8, 15);
    const third = bytes.subarray(15);
    expect(decoder.push(first)).toEqual({ frames: [] });
    expect(decoder.push(second)).toEqual({ frames: [] });
    expect(decoder.push(third)).toEqual({ frames: [{ a: 'héllo', b: [1, 2, 3] }] });
  });

  it('reassembles a multi-byte character split between chunks', () => {
    const decoder = new FrameDecoder();
    const bytes = text('{"a":"é€😀"}\n');
    for (let split = 1; split < bytes.length; split++) {
      const fresh = new FrameDecoder();
      expect(fresh.push(bytes.subarray(0, split)).frames).toEqual([]);
      expect(fresh.push(bytes.subarray(split))).toEqual({ frames: [{ a: 'é€😀' }] });
    }
    expect(decoder.push(bytes)).toEqual({ frames: [{ a: 'é€😀' }] });
  });

  it('copies buffered fragments so a reused chunk buffer cannot change them', () => {
    const decoder = new FrameDecoder();
    const buffer = text('{"a":1');
    expect(decoder.push(buffer).frames).toEqual([]);
    buffer.fill(0x7a);
    expect(decoder.push(text('}\n'))).toEqual({ frames: [{ a: 1 }] });
  });

  it('FrameDecoder yields two frames delivered in one chunk', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(text('{"n":1}\n{"n":2}\n'))).toEqual({ frames: [{ n: 1 }, { n: 2 }] });
  });

  it('buffers an unterminated fragment until its newline arrives', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(text('{"n":1}\n{"n"'))).toEqual({ frames: [{ n: 1 }] });
    expect(decoder.push(text(':2}'))).toEqual({ frames: [] });
    expect(decoder.push(text('\n'))).toEqual({ frames: [{ n: 2 }] });
    expect(decoder.push(new Uint8Array(0))).toEqual({ frames: [] });
  });

  it('accepts a line of exactly 1048576 bytes and refuses one of 1048577 bytes', () => {
    expect(MAX_FRAME_BYTES).toBe(1_048_576);
    const exact = new FrameDecoder().push(withNewline(lineOfSize(1_048_576)));
    expect(exact.error).toBeUndefined();
    expect(exact.frames).toHaveLength(1);

    const over = new FrameDecoder().push(withNewline(lineOfSize(1_048_577)));
    expect(over).toEqual({ frames: [], error: 'frame-too-long' });
  });

  it('accepts a line at the limit that arrives in many small chunks', () => {
    const bytes = withNewline(lineOfSize(1_048_576));
    const decoder = new FrameDecoder();
    let frames = 0;
    for (let offset = 0; offset < bytes.length; offset += 65_537) {
      const result = decoder.push(bytes.subarray(offset, offset + 65_537));
      expect(result.error).toBeUndefined();
      frames += result.frames.length;
    }
    expect(frames).toBe(1);
  });

  it('FrameDecoder fails the stream on a line longer than the frame limit and yields nothing after', () => {
    const decoder = new FrameDecoder();
    const first = decoder.push(lineOfSize(1_048_576));
    expect(first).toEqual({ frames: [] });
    expect(decoder.push(text('x'))).toEqual({ frames: [], error: 'frame-too-long' });
    expect(decoder.push(text('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });

    const huge = new FrameDecoder();
    expect(huge.push(new Uint8Array(2 * 1_048_576).fill(0x61))).toEqual({ frames: [], error: 'frame-too-long' });
    expect(huge.push(text('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('fails an oversize line before its newline arrives and holds no more than the cap', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(new Uint8Array(1_048_576).fill(0x61))).toEqual({ frames: [] });
    expect(decoder.push(new Uint8Array(1).fill(0x61))).toEqual({ frames: [], error: 'frame-too-long' });
  });

  it('refuses an oversize hello verbs list while it accumulates', () => {
    const verbs = Array.from({ length: 150_000 }, (_, index) => `verb-${index}`);
    const bytes = encodeFrame({ hello: 'fleet-hostd', protocol: 1, agent: '1.0.0', verbs });
    expect(bytes.length).toBeGreaterThan(MAX_FRAME_BYTES + 1);
    const decoder = new FrameDecoder();
    expect(decoder.push(bytes.subarray(0, MAX_FRAME_BYTES + 1))).toEqual({ frames: [], error: 'frame-too-long' });
    expect(decoder.push(bytes.subarray(MAX_FRAME_BYTES + 1))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('FrameDecoder fails the stream on invalid UTF-8', () => {
    const cases: number[][] = [[0xff], [0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80]];
    for (const invalid of cases) {
      const decoder = new FrameDecoder();
      const line = Uint8Array.from([...text('{"a":"'), ...invalid, ...text('"}\n')]);
      expect(decoder.push(line)).toEqual({ frames: [], error: 'invalid-utf8' });
      expect(decoder.push(text('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
    }
  });

  it('refuses a byte order mark as invalid JSON', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(Uint8Array.from([0xef, 0xbb, 0xbf, ...text('{}\n')]))).toEqual({ frames: [], error: 'invalid-json' });
  });

  it('delivers earlier frames of a failing chunk and then fails', () => {
    const decoder = new FrameDecoder();
    const chunk = Uint8Array.from([...text('{"n":1}\n{"n":2}\n'), 0xff, 0x0a, ...text('{"n":3}\n')]);
    expect(decoder.push(chunk)).toEqual({ frames: [{ n: 1 }, { n: 2 }], error: 'invalid-utf8' });
    expect(decoder.push(text('{"n":4}\n'))).toEqual({ frames: [], error: 'stream-failed' });
  });

  it('FrameDecoder poisons the stream after failure and returns stream-failed', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(text('{not json}\n'))).toEqual({ frames: [], error: 'invalid-json' });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(decoder.push(text('{"n":1}\n'))).toEqual({ frames: [], error: 'stream-failed' });
      expect(decoder.push(new Uint8Array(0))).toEqual({ frames: [], error: 'stream-failed' });
    }
  });

  it('refuses an empty line and non-object lines with not-an-object', () => {
    for (const line of ['\n', 'null\n', '[]\n', '[{"a":1}]\n', '123\n', '"x"\n', 'true\n']) {
      const decoder = new FrameDecoder();
      expect(decoder.push(text(line))).toEqual({ frames: [], error: 'not-an-object' });
      expect(decoder.push(text('{}\n'))).toEqual({ frames: [], error: 'stream-failed' });
    }
    const afterFrame = new FrameDecoder();
    expect(afterFrame.push(text('{"n":1}\n\n{"n":2}\n'))).toEqual({ frames: [{ n: 1 }], error: 'not-an-object' });
  });

  it('refuses a line that is not JSON with invalid-json', () => {
    for (const line of ['{\n', '{"a":}\n', 'nope\n', '   \n', '{"a":1} x\n', "{'a':1}\n"]) {
      expect(new FrameDecoder().push(text(line))).toEqual({ frames: [], error: 'invalid-json' });
    }
  });

  it('FrameDecoder refuses non-Uint8Array chunk with not-an-object', () => {
    for (const chunk of [null, undefined, 'text', 5, [1, 2], {}, new ArrayBuffer(2)]) {
      const decoder = new FrameDecoder();
      expect(decoder.push(chunk as unknown as Uint8Array)).toEqual({ frames: [], error: 'not-an-object' });
      expect(decoder.push(text('{}\n'))).toEqual({ frames: [], error: 'stream-failed' });
    }
  });

  it('yields frames that keep a __proto__ key as data without touching prototypes', () => {
    const decoder = new FrameDecoder();
    const result = decoder.push(text('{"hello":"fleet-hostd","protocol":1,"agent":"1","verbs":[],"__proto__":{"polluted":1}}\n'));
    expect(result.frames).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(decodeHello(result.frames[0])).toEqual({ ok: false, code: 'unknown-key' });
  });

  it('FrameDecoder reads a Uint8Array subclass with a throwing indexOf override', () => {
    class Hostile extends Uint8Array {
      override indexOf(searchElement: number, fromIndex?: number): number {
        void searchElement;
        void fromIndex;
        throw new Error('indexOf must not be called');
      }
    }
    const decoder = new FrameDecoder();
    const hostile = new Hostile(text('{"n":1}\n'));
    expect(() => hostile.indexOf(0x7b)).toThrow();
    expect(decoder.push(hostile)).toEqual({ frames: [{ n: 1 }] });
  });
});

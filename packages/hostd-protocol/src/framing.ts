import { types } from 'node:util';
import { MAX_FRAME_BYTES, type DecodeErrorCode } from './errors.js';

const NEWLINE = 0x0a;
const INITIAL_CAPACITY = 64;
const EMPTY: Uint8Array = new Uint8Array(0);

const TYPED_ARRAY_PROTOTYPE: object = Object.getPrototypeOf(Uint8Array.prototype);

function intrinsicGetter(name: string): () => unknown {
  const getter = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, name)?.get;
  if (getter === undefined) throw new TypeError(`missing typed array getter ${name}`);
  return getter;
}

const bufferOf = intrinsicGetter('buffer');
const byteOffsetOf = intrinsicGetter('byteOffset');
const byteLengthOf = intrinsicGetter('byteLength');

/**
 * A plain Uint8Array view of the chunk's bytes, read through the intrinsic
 * getters so a subclass or instance that overrides `length`, `indexOf`,
 * `subarray` or `slice` cannot run code of its own.
 */
function plainView(chunk: Uint8Array): Uint8Array | undefined {
  const buffer = bufferOf.call(chunk);
  const offset = byteOffsetOf.call(chunk);
  const length = byteLengthOf.call(chunk);
  if (!(buffer instanceof ArrayBuffer) && !(buffer instanceof SharedArrayBuffer)) return undefined;
  if (typeof offset !== 'number' || typeof length !== 'number') return undefined;
  return new Uint8Array(buffer, offset, length);
}

export interface FrameDecoderResult {
  /** Frames completed by this chunk, in order, including those before a failure. */
  readonly frames: readonly Record<string, unknown>[];
  /** Set once the stream has failed; every later push repeats `stream-failed`. */
  readonly error?: DecodeErrorCode;
}

/**
 * One frame as a line: compact JSON, UTF-8, terminated by a newline. Throws a
 * TypeError for a value that is not a JSON object and a RangeError for a line
 * the decoder would refuse as too long.
 */
export function encodeFrame(frame: unknown): Uint8Array {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    throw new TypeError('a frame must be a JSON object');
  }
  const text = JSON.stringify(frame);
  if (typeof text !== 'string' || !text.startsWith('{')) throw new TypeError('a frame must be a JSON object');
  const body = new TextEncoder().encode(text);
  if (body.byteLength > MAX_FRAME_BYTES) throw new RangeError('frame exceeds the frame limit');
  const line = new Uint8Array(body.byteLength + 1);
  line.set(body);
  line[body.byteLength] = NEWLINE;
  return line;
}

/**
 * Incremental line framing. Bytes are buffered only up to the frame limit; a
 * line is decoded as strict UTF-8 only once its newline has arrived, so a
 * multi-byte character split across chunks is handled. The first failure
 * poisons the decoder permanently.
 */
export class FrameDecoder {
  private buffer: Uint8Array = EMPTY;
  private pendingBytes = 0;
  private failed = false;

  push(chunk: Uint8Array): FrameDecoderResult {
    if (this.failed) return { frames: [], error: 'stream-failed' };
    const frames: Record<string, unknown>[] = [];
    try {
      // A Proxy around a Uint8Array passes `instanceof`, yet its `length` or
      // typed-array methods may throw or report nonsense; untrusted chunks are
      // refused as a typed result, never an exception.
      if (types.isProxy(chunk) || !types.isUint8Array(chunk)) return this.fail(frames, 'not-an-object');
      const view = plainView(chunk);
      if (view === undefined) return this.fail(frames, 'not-an-object');
      let start = 0;
      while (start < view.length) {
        const newline = view.indexOf(NEWLINE, start);
        const end = newline === -1 ? view.length : newline;
        if (this.pendingBytes + (end - start) > MAX_FRAME_BYTES) return this.fail(frames, 'frame-too-long');
        this.append(view, start, end);
        if (newline === -1) break;
        const decoded = this.finishLine();
        if (typeof decoded === 'string') return this.fail(frames, decoded);
        frames.push(decoded);
        start = newline + 1;
      }
      return { frames };
    } catch {
      return this.fail(frames, 'not-an-object');
    }
  }

  private fail(frames: readonly Record<string, unknown>[], error: DecodeErrorCode): FrameDecoderResult {
    this.failed = true;
    this.release();
    return { frames, error };
  }

  private release(): void {
    this.buffer = EMPTY;
    this.pendingBytes = 0;
  }

  /** Copy one piece into the single growing buffer, doubling up to the frame limit. */
  private append(view: Uint8Array, start: number, end: number): void {
    const length = end - start;
    if (length === 0) return;
    const required = this.pendingBytes + length;
    let buffer = this.buffer;
    if (required > buffer.length) {
      let capacity = buffer.length === 0 ? INITIAL_CAPACITY : buffer.length;
      while (capacity < required) capacity = Math.min(capacity * 2, MAX_FRAME_BYTES);
      const grown = new Uint8Array(capacity);
      grown.set(buffer.subarray(0, this.pendingBytes));
      buffer = grown;
      this.buffer = grown;
    }
    buffer.set(view.subarray(start, end), this.pendingBytes);
    this.pendingBytes = required;
  }

  private finishLine(): Record<string, unknown> | DecodeErrorCode {
    const line = this.buffer.subarray(0, this.pendingBytes);
    this.release();
    if (line.length === 0) return 'not-an-object';
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(line);
    } catch {
      return 'invalid-utf8';
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'invalid-json';
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'not-an-object';
    return parsed as Record<string, unknown>;
  }
}

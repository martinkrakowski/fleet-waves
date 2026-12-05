import { types } from 'node:util';
import { MAX_FRAME_BYTES, type DecodeErrorCode, type DecodeResult } from './errors.js';

const NEWLINE = 0x0a;

export interface FrameDecoderResult {
  readonly frames: readonly Record<string, unknown>[];
  readonly error?: DecodeErrorCode;
}

/** Encodes one frame as a single UTF-8 JSON line terminated by a newline. */
export function encodeFrame(frame: unknown): Uint8Array {
  const text: string | undefined = JSON.stringify(frame);
  if (typeof text !== 'string') throw new TypeError('frame is not JSON serializable');
  return new TextEncoder().encode(`${text}\n`);
}

function parseLine(line: Uint8Array): DecodeResult<Record<string, unknown>> {
  if (line.length === 0) return { ok: false, code: 'not-an-object' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(line);
  } catch {
    return { ok: false, code: 'invalid-utf8' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'invalid-json' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, code: 'not-an-object' };
  return { ok: true, value: parsed as Record<string, unknown> };
}

function join(parts: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Splits a byte stream into JSON object lines. The cap is enforced while a line accumulates, so no
 * more than the cap plus one chunk is ever held. After any failure the decoder is poisoned: every
 * later push yields no frames and `stream-failed`.
 */
export class FrameDecoder {
  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private failed = false;

  push(chunk: Uint8Array): FrameDecoderResult {
    if (this.failed) return { frames: [], error: 'stream-failed' };
    if (!types.isUint8Array(chunk)) return this.fail([], 'not-an-object');
    // A Uint8Array subclass may override `indexOf` or the view getters to throw. Copying through the
    // typed-array constructor reads only internal slots, so every later method call lands on a plain
    // instance the decoder controls and hostile overrides cannot make `push` throw.
    const data = new Uint8Array(chunk);
    const frames: Record<string, unknown>[] = [];
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(NEWLINE, offset);
      const end = newline === -1 ? data.length : newline;
      if (this.pendingLength + (end - offset) > MAX_FRAME_BYTES) return this.fail(frames, 'frame-too-long');
      if (newline === -1) {
        this.pending.push(data.slice(offset, end));
        this.pendingLength += end - offset;
        break;
      }
      const tail = data.subarray(offset, end);
      const line = this.pendingLength === 0 ? tail : join([...this.pending, tail], this.pendingLength + tail.length);
      this.pending = [];
      this.pendingLength = 0;
      const parsed = parseLine(line);
      if (!parsed.ok) return this.fail(frames, parsed.code);
      frames.push(parsed.value);
      offset = newline + 1;
    }
    return { frames };
  }

  private fail(frames: readonly Record<string, unknown>[], error: DecodeErrorCode): FrameDecoderResult {
    this.failed = true;
    this.pending = [];
    this.pendingLength = 0;
    return { frames, error };
  }
}

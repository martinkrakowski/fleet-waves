import { FrameDecoder, encodeFrame } from '@fleet/hostd-protocol';
import type { HostdTransport } from './transport.js';

export interface StdioTransportOptions {
  readonly input: AsyncIterable<Uint8Array>;
  readonly output: { write(chunk: Uint8Array): unknown };
}

/** Newline-delimited frames over a byte input and a byte output. */
export function createStdioTransport(options: StdioTransportOptions): HostdTransport {
  let closed = false;
  return {
    async *receive() {
      const decoder = new FrameDecoder();
      for await (const chunk of options.input) {
        const result = decoder.push(chunk);
        if (result.error !== undefined) {
          // Closed before the throw, so nothing is written while the iterators unwind.
          closed = true;
          throw new Error(result.error);
        }
        for (const frame of result.frames) yield frame;
      }
    },
    send(frame) {
      if (closed) return;
      options.output.write(encodeFrame(frame));
    },
    close() {
      closed = true;
    },
  };
}

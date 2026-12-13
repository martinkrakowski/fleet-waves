/**
 * The seam between a session and whatever carries its frames.
 *
 * `receive()` frames are untrusted; every implementation enforces
 * `MAX_FRAME_BYTES` and yields only parsed JSON objects.
 */
export interface HostdTransport {
  receive(): AsyncIterable<Record<string, unknown>>;
  /** Synchronous; a throw means the transport failed. */
  send(frame: Record<string, unknown>): void;
  /** Optional: how many more frames `send` would accept right now. A transport with no bounded queue omits it. */
  headroom?(): number;
  /** Optional: true once a queued frame could not be delivered (a refused or failed post). Stays true after `close`. */
  failed?(): boolean;
  close(): void | Promise<void>;
}

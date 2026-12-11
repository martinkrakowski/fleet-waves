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
  close(): void | Promise<void>;
}

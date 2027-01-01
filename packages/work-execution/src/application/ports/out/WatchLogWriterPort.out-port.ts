/**
 * WatchLogWriterPort appends to, measures and removes the watch log of one lane
 * run. The log is append-only: it is never truncated or replaced, because it is
 * read by byte cursor. Every call returns a typed result and never throws; a
 * refusal carries a fixed reason, never a path, a content or an error message.
 */

export type WatchLogRefusalReason =
  | 'invalid-run-id'
  | 'invalid-text'
  | 'unsafe-root'
  | 'unsafe-file'
  | 'short-write'
  | 'io-error';

export interface WatchLogRefusal {
  readonly outcome: 'refused';
  readonly reason: WatchLogRefusalReason;
}

export type WatchLogAppendResult =
  | { readonly outcome: 'appended'; readonly bytes: number }
  | WatchLogRefusal;

/** Text, or the UTF-8 bytes of a text from any byte on: a write can stop inside a character. */
export type WatchLogPiece = string | Uint8Array;

export type WatchLogSizeResult =
  | { readonly outcome: 'ok'; readonly size: number }
  | { readonly outcome: 'absent' }
  | WatchLogRefusal;

export type WatchLogRemoveResult =
  | { readonly outcome: 'removed' }
  | { readonly outcome: 'absent' }
  | WatchLogRefusal;

export interface WatchLogWriterPort {
  /**
   * Appends the piece in one write. `appended` means every byte is in the log.
   * After any other end, a failed call included, the log may hold the first bytes
   * of the piece: `size` says how many, and the caller appends the rest.
   */
  append(runId: string, piece: WatchLogPiece): Promise<WatchLogAppendResult>;
  /** The size of the run's log. `absent` means no log; a failed read is refused, never `absent`. */
  size(runId: string): Promise<WatchLogSizeResult>;
  removeForRun(runId: string): Promise<WatchLogRemoveResult>;
}

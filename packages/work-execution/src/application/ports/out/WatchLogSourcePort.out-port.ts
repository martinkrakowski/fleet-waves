/**
 * WatchLogSourcePort reads the output file of one lane session on the lane
 * host: `<worktreePath>/.lane/ocm-run.<sessionId>.log`. Offsets are bytes. A
 * missing file is `none`; every other failure is `unavailable` with a fixed
 * reason, never a path or an error message.
 */

export interface WatchLogSourceRef {
  readonly host: string;
  readonly worktreePath: string;
  readonly sessionId: string;
}

export interface WatchLogReadRequest extends WatchLogSourceRef {
  readonly runId: string;
  readonly offset: number;
  /** The window size in bytes, 8 to 262_144. */
  readonly maxBytes: number;
}

export type WatchLogSourceUnavailableReason =
  | 'invalid-request'
  | 'host-unresolved'
  | 'unsafe-source'
  | 'command-failed'
  | 'invalid-output';

export interface WatchLogSourceUnavailable {
  readonly outcome: 'unavailable';
  readonly reason: WatchLogSourceUnavailableReason;
}

export type WatchLogReadResult =
  | {
      readonly outcome: 'ok';
      /** Whole lines only, each ending in a line feed. */
      readonly text: string;
      /**
       * Text that `nextOffset` moves past without returning it as lines. Not
       * redacted and never to be written: it is for scanning the state a
       * skipped line leaves behind. Pieces of successive answers do not overlap.
       */
      readonly skipped: string;
      readonly nextOffset: number;
      /** The file is shorter than the offset: the next read starts at zero. */
      readonly reset: boolean;
      /** The offset did not follow a line feed. */
      readonly misaligned: boolean;
      /** A full window held no line feed. */
      readonly overlong: boolean;
    }
  | { readonly outcome: 'none' }
  | WatchLogSourceUnavailable;

export type WatchLogSourceSizeResult =
  | { readonly outcome: 'ok'; readonly size: number }
  | { readonly outcome: 'none' }
  | WatchLogSourceUnavailable;

export interface WatchLogSourcePort {
  /** The new lines from `offset`, at most `maxBytes` of them. */
  readNew(request: WatchLogReadRequest): Promise<WatchLogReadResult>;
  /** The current size of the file in bytes. */
  sizeOf(ref: WatchLogSourceRef): Promise<WatchLogSourceSizeResult>;
}

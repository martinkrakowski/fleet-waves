/**
 * HostThrottleShadowJournalPort: the append-only journal of the raw host-throttle shadow rows.
 *
 * A row records what one lane host looked like once, during one conductor pass: the counts the
 * host was asked to work with and the pressure signals that were read from it. The row is a
 * record of an observation, never a decision: nothing reads a row to admit, refuse, stop or
 * delay a run, and the admission rule is replayed offline over the rows instead.
 *
 * The row holds ids, codes, a zoned ISO time and finite numbers only: never a path, never a
 * command line, never a raw probe output. An unreadable or damaged journal is a typed refusal,
 * never an empty list: the caller must not read "could not read" as "nothing was recorded".
 */

export type HostThrottleShadowReasonCode = 'ok' | 'sample-unavailable' | 'facts-unavailable';

/**
 * The raw signals of one observation. Every field is a measured number or `null` when the signal
 * could not be read; `null` never stands for a healthy value. The pressure averages (`psi*`) are
 * percent, 0 to 100, never a fraction; every other number is a non-negative safe integer or a
 * finite non-negative number. The pass duration is deliberately
 * not a field: a limit that reacted to pass length would shorten passes by starting fewer lanes
 * and feed itself, so the duration is joined at judging time from the pass trace.
 */
export interface HostThrottleShadowSignals {
  readonly memAvailableBytes: number | null;
  readonly psiCpuSome10: number | null;
  readonly psiCpuSome300: number | null;
  readonly psiCpuFull10: number | null;
  readonly psiCpuFull300: number | null;
  readonly psiMemorySome10: number | null;
  readonly psiMemorySome300: number | null;
  readonly psiMemoryFull10: number | null;
  readonly psiMemoryFull300: number | null;
  readonly psiIoSome10: number | null;
  readonly psiIoSome300: number | null;
  readonly psiIoFull10: number | null;
  readonly psiIoFull300: number | null;
  readonly worktreeFreeBytes: number | null;
  readonly rootFreeBytes: number | null;
  /**
   * The duration of the host filesystem's last commit, in milliseconds: a duration, never a time of
   * day.
   */
  readonly btrfsCommitMs: number | null;
  readonly gateQueueDepth: number | null;
  readonly gateWaitMs: number | null;
  readonly gateHeldSlots: number | null;
}

/** One recorded observation of one lane host. */
export interface HostThrottleShadowRow {
  readonly kind: 'host-throttle-shadow';
  /** When the observation was taken, a zoned ISO time the caller supplies. */
  readonly recordedAtIso: string;
  /** The host the observation belongs to, an id and never a path. */
  readonly hostName: string;
  readonly configuredMaxLanes: number;
  readonly activeRuns: number;
  readonly continuingPending: number;
  readonly lookAheadGateDemand: number;
  /**
   * Why the signals look as they do: `sample-unavailable` means no signal could be read (every
   * signal is `null`), `ok` means at least one signal was read, `facts-unavailable` means the
   * counts could not be completed from the facts.
   */
  readonly reasonCode: HostThrottleShadowReasonCode;
  readonly signals: HostThrottleShadowSignals;
}

/** Which rows to read back. */
export interface HostThrottleShadowQuery {
  /** Only rows recorded at or after this zoned ISO time. */
  readonly sinceIso?: string;
  /**
   * Only rows recorded at or before this zoned ISO time, so a replay can page backwards. With
   * `skipAtUntil` the newest rows of exactly this time are left out too.
   */
  readonly untilIso?: string;
  /**
   * How many of the newest rows recorded at exactly `untilIso` were already read: a page cursor that
   * also orders within one time. Needs `untilIso`.
   */
  readonly skipAtUntil?: number;
  /** Only rows of this host. */
  readonly hostName?: string;
  /**
   * Newest rows kept, 1 to 500; default 100. When more rows match, the answer says `truncated` and
   * carries `next`: the same query with `untilIso` and `skipAtUntil` set to it reads the next older
   * page, with no row skipped or repeated even when many rows share one time.
   */
  readonly max?: number;
}

/** The cursor of the next older page of a cut list. */
export interface HostThrottleShadowPageCursor {
  readonly untilIso: string;
  readonly skipAtUntil: number;
}

export type HostThrottleShadowAppendRefusalCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'invalid-row'
  | 'store-unreadable'
  | 'lock-timeout'
  | 'unsafe-directory'
  | 'log-budget-exhausted'
  /** A failed append could not be undone: the journal may no longer be as it was before. */
  | 'journal-restore-failed';

export type HostThrottleShadowReadRefusalCode =
  | 'hostile-input'
  | 'invalid-input'
  | 'store-unreadable'
  | 'store-too-large'
  | 'malformed-row'
  | 'unsafe-directory'
  | 'lock-timeout';

export type HostThrottleShadowAppendResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'refused'; readonly reasonCode: HostThrottleShadowAppendRefusalCode };

export type HostThrottleShadowListResult =
  | {
      readonly outcome: 'listed';
      readonly rows: readonly HostThrottleShadowRow[];
      /** True when older matching rows exist that were left out because of `max`. */
      readonly truncated: boolean;
      /** Present exactly when `truncated`: the cursor of the next older page. */
      readonly next?: HostThrottleShadowPageCursor;
    }
  | { readonly outcome: 'unreadable'; readonly reasonCode: HostThrottleShadowReadRefusalCode };

export type HostThrottleShadowLatestResult =
  | { readonly outcome: 'found'; readonly row: HostThrottleShadowRow }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unreadable'; readonly reasonCode: HostThrottleShadowReadRefusalCode };

export interface HostThrottleShadowJournalPort {
  /** Append one row. Nothing else is written, and a refused row leaves the journal as it was. */
  append(row: HostThrottleShadowRow): Promise<HostThrottleShadowAppendResult>;
  /** The newest row of one host, for the replay and the status reader. */
  latestForHost(hostName: string): Promise<HostThrottleShadowLatestResult>;
  /** The newest matching rows, oldest first. */
  list(query: HostThrottleShadowQuery): Promise<HostThrottleShadowListResult>;
}

/**
 * SyncWatchLogsPort copies the new output of the running lanes into their
 * watch logs.
 *
 * The copy is best effort: a missing lane log, an unreadable source, a
 * refused writer and a broken planner are counted and never thrown, and no
 * run is failed, parked or held back by them. Every line that reaches a watch
 * log has been through the redaction planner first, so no secret shape can
 * leave the lane host unredacted.
 *
 * The result holds counters only. Nothing is journalled: the copy is a
 * read-only side effect of a pass, not a record of its own.
 */

export interface SyncWatchLogsRun {
  readonly runId: string;
  readonly host: string;
  readonly worktreePath: string;
  readonly sessionId: string;
}

export interface SyncWatchLogsRequest {
  /** The running runs to copy; at most the first four are read in one call. */
  readonly runs: readonly SyncWatchLogsRun[];
}

export interface SyncWatchLogsResult {
  /** 1 when an earlier call had not returned: this call did nothing at all. */
  readonly overlapped: number;
  /** The runs whose new lines were written to their watch log. */
  readonly synced: number;
  /** The runs whose lane log does not exist: not an error, but not an empty log either. */
  readonly missing: number;
  /** The runs whose copy was skipped because the log had reached its cap. */
  readonly skippedByCap: number;
  /** The runs whose next step was not started because the call's deadline had passed. */
  readonly skippedByDeadline: number;
  /** The runs with a read or write that had not settled, of this call or an earlier one. */
  readonly unsettled: number;
  /** The answers the source reported as overlong. */
  readonly overlong: number;
  /** The runs whose watch log was removed because it held not exactly what this process wrote. */
  readonly restarted: number;
  /** The source, writer and planner failures of this call; one that settles late is not counted. */
  readonly errors: number;
  /** The copies that reached the log's byte cap. */
  readonly cut: number;
}

export interface SyncWatchLogsPort {
  /** Copies the new lane output of the given runs; never throws past the port boundary. */
  syncWatchLogs(request: SyncWatchLogsRequest): Promise<SyncWatchLogsResult>;
}

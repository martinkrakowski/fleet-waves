/**
 * PullStartLedgerPort: the durable record of lane starts handed to a pull runner, one record per job. The intent is
 * written before the job is submitted and is written once, so a job that has a record is never submitted again.
 */
export interface PullStartJob {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly attemptId: string;
  readonly repository: string;
  readonly worktree: string;
  readonly briefRef: string;
  readonly baseCommit: string;
  readonly timeoutSeconds: number;
  readonly seat: { readonly model: string; readonly agent?: string; readonly variant?: string };
}

/** `exists`: this job was recorded before. `failed`: nothing usable was recorded. */
export type PullStartIntentResult = 'recorded' | 'exists' | 'failed';

export interface PullStartOutcomeRecord {
  readonly outcome: 'started' | 'refused' | 'blocked' | 'runner-unavailable' | 'unknown';
  readonly reason: string | null;
  readonly sessionId: string | null;
  readonly at: string;
}

export interface PullStartLedgerPort {
  recordIntent(job: PullStartJob, at: string): Promise<PullStartIntentResult>;
  /** Best effort: the attempt record and its journal hold the authoritative outcome. Never throws. */
  recordOutcome(jobId: string, record: PullStartOutcomeRecord): Promise<boolean>;
  /** The stored intent, or null when it is missing, unreadable or malformed. Never throws. */
  readIntent?(jobId: string): Promise<(PullStartJob & { readonly at: string }) | null>;
}

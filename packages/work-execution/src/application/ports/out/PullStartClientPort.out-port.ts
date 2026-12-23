/**
 * PullStartClientPort: hand one lane start to a pull runner and read how it ended. Every answer is a closed union;
 * an answer that does not say what happened is never turned into "not started".
 */
import type { PullStartJob } from './PullStartLedgerPort.out-port.js';

export type PullStartAdmission = { readonly admitted: true } | { readonly admitted: false; readonly reason: string };

/** `refused` only when the job was certainly not accepted. */
export type PullStartSubmission =
  | { readonly outcome: 'submitted' }
  | { readonly outcome: 'refused'; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

export type PullStartRead =
  | { readonly state: 'pending' }
  | {
      readonly state: 'ended';
      readonly outcome: 'started' | 'refused' | 'blocked' | 'runner-unavailable' | 'unknown';
      readonly sessionId: string | null;
      readonly reason: string | null;
    }
  /** The runner ended the job with a code instead of a start result. */
  | { readonly state: 'failed'; readonly code: string }
  /** No usable answer this time; `reason` is a fixed code. */
  | { readonly state: 'unreadable'; readonly reason: string };

export interface PullStartClientPort {
  /** Whether the runner of this host can take a start now. */
  admitStart(runnerId: string): Promise<PullStartAdmission>;
  submitStart(job: PullStartJob): Promise<PullStartSubmission>;
  readStart(jobId: string): Promise<PullStartRead>;
  cancelStart(jobId: string): Promise<void>;
}

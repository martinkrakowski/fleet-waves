/**
 * RunHealthLogPort: the per-run log of run-health samples. `append` takes a batch of untrusted
 * samples, `read` returns one run's samples (corrupt lines skipped and counted, never silently
 * dropped), and `prune` removes logs not written for a day whatever the run's state. Never throws;
 * every refusal is typed and echoes no input.
 */
import type { RunHealthSample } from '../../../domain/run-health-sample.js';

export type RunHealthLogAppendResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-input' | 'invalid-run-id' | 'write-failed' };

export type RunHealthLogReadResult =
  | { readonly outcome: 'read'; readonly samples: readonly RunHealthSample[]; readonly skippedCorruptLines: number }
  | { readonly outcome: 'missing' }
  | { readonly outcome: 'unreadable'; readonly reason: 'invalid-run-id' | 'read-failed' };

export type RunHealthLogPruneResult =
  | { readonly outcome: 'pruned'; readonly removedCount: number }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-timestamp' | 'prune-failed' };

export interface RunHealthLogPort {
  append(samples: readonly RunHealthSample[]): Promise<RunHealthLogAppendResult>;
  read(runId: string): Promise<RunHealthLogReadResult>;
  prune(nowMs: number): Promise<RunHealthLogPruneResult>;
}

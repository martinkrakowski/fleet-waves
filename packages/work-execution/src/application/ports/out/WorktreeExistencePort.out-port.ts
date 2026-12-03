/**
 * WorktreeExistencePort (PF2): one batched, read-only existence probe of the
 * worktrees an active run records. One request per run; the answer is one
 * value per request, in the same order, so a caller can never mistake one
 * run's answer for another's. `absent` is returned only when the host answered
 * and the path is definitely missing under a readable parent; any failed,
 * short or malformed read is `unknown`, never `present` and never `absent`.
 * The probe never writes, and ids, codes and counts only are exchanged.
 */

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { WorktreeExistence } from '../../../domain/phantom-run-guard.js';

export interface WorktreeExistenceRequest {
  /** The attempt's recorded runner block; it names the host the worktree lives on. */
  readonly runner: AttemptRunnerRecord;
  /** The recorded absolute worktree path. */
  readonly worktreePath: string;
}

export interface WorktreeExistencePort {
  /** One answer per request, in order. Never throws; a failure is `unknown` for the affected requests. */
  probeExistence(requests: readonly WorktreeExistenceRequest[]): Promise<readonly WorktreeExistence[]>;
}

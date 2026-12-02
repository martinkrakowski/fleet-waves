/**
 * PullRequestOrphanMarkPort (H21): mark one open conducted pull request whose
 * run is no longer conducting it, with a neutral comment and a label. It never
 * closes, merges, pushes or edits a pull request's content. Idempotent: the
 * label is the marker, so a pull request that already carries it is left
 * alone. The comment text is fixed here from a cause code and numbers; never
 * lane output, a title or a path. A failed call is a value, never a throw.
 */

import type { OrphanCause } from '../../../domain/orphan-pull-requests.js';

export interface MarkOrphanPullRequestRequest {
  readonly number: number;
  /** The head branch the pull request must still have; a changed head refuses the mark. */
  readonly expectedHeadRef: string;
  readonly cause: OrphanCause;
  /** The pull request of the run that now conducts the work order, when it has one. */
  readonly successorPrNumber: number | null;
  readonly timeoutMs?: number;
  /**
   * An absolute deadline (epoch ms): the adapter starts no further forge call once it has
   * passed and bounds each call by the time left, so a late mark never writes after the
   * pass that asked for it was abandoned.
   */
  readonly deadlineAtMs?: number;
}

export type MarkOrphanPullRequestResult =
  | { readonly outcome: 'marked' | 'already-marked' }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface PullRequestOrphanMarkPort {
  markOrphanPullRequest(request: MarkOrphanPullRequestRequest): Promise<MarkOrphanPullRequestResult>;
}

/**
 * ReconcileOrphanPullRequestsPort (H21): one bounded pass lists the open pull
 * requests of the conductor's repository and flags every `fleet/<runId>` one
 * whose run is unknown, stopped, merged or superseded: an attention item per
 * orphan and, when a mark port is wired, a neutral comment and a label. A
 * pull request on any other branch is listed in the report and never touched.
 * Nothing is closed. The pass never throws and never waits past its deadline.
 */

import type { OrphanCause } from '../../../domain/orphan-pull-requests.js';

export interface ReconcileOrphanPullRequestsRequest {
  /** Run even when the minimum interval since the last pass has not elapsed. */
  readonly force?: boolean;
}

export interface OrphanPullRequestReportEntry {
  readonly number: number;
  readonly cause: OrphanCause;
  readonly runId: string | null;
  readonly successorPrNumber: number | null;
  readonly notice: 'raised' | 'refreshed' | 'reopened' | 'refused' | 'not-wired';
  /** `not-eligible`: a run the conductor has no record of is flagged only, never labelled (the state directory may be the wrong one). */
  readonly mark: 'marked' | 'already-marked' | 'refused' | 'not-wired' | 'not-eligible' | 'capped';
}

export type ReconcileOrphanPullRequestsResult =
  | {
      readonly outcome: 'completed';
      readonly openPullRequests: number;
      readonly live: number;
      readonly orphans: readonly OrphanPullRequestReportEntry[];
      /** Open pull requests on other branches: listed, never judged or touched. */
      readonly notConducted: readonly { readonly number: number; readonly headRef: string }[];
      readonly clearedNotices: number;
    }
  | { readonly outcome: 'skipped'; readonly reason: 'not-due' | 'in-flight' | 'not-wired' }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface ReconcileOrphanPullRequestsPort {
  reconcileOrphanPullRequests(request?: ReconcileOrphanPullRequestsRequest): Promise<ReconcileOrphanPullRequestsResult>;
}

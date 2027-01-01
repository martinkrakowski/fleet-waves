// The forge observation sync (work-board plan §3.4).
/**
 * RecordForgeObservationPort: read the forge once for each named project, keep
 * one observation per project and repository, record each merge it sees for the
 * first time, and tell the owner items which pull requests are open or closed.
 * A sync whose result is not `recorded` left something undone and says what.
 */

/** Why one repository's sync is incomplete; fixed codes, never forge text or a path. */
export type ForgeSyncProblem =
  | 'forge-read-unavailable'
  | 'observation-refused'
  | 'observation-conflict'
  | 'observation-not-saved'
  | 'observation-superseded'
  | 'pull-request-not-found'
  | 'linked-pull-requests-left'
  /** Too many pull requests ended in the merge window, and only the last day was listed. */
  | 'merge-window-shortened'
  | 'merge-record-conflict'
  | 'merge-record-not-saved'
  | 'owner-item-not-updated'
  /** The merge items could not be read, so a pull request outside the listing may have been missed. */
  | 'owner-items-not-read'
  /** One pull request a merge item waits for could not be read; the others were settled. */
  | 'awaited-pull-request-not-read'
  /** More pull requests are waited for than one sync reads; the oldest items were settled first. */
  | 'awaited-pull-requests-left'
  /** A merge item names a repository that neither the project nor one of its work orders names; it was not read. */
  | 'awaited-repository-unknown'
  /** The project's work orders could not be read, so an item's other repository could not be confirmed. */
  | 'work-orders-not-read'
  /** The project's or an item's repository is no repository address of the forge; its text is not repeated. */
  | 'repository-not-readable';

export interface RecordForgeObservationRequest {
  /** One active project; absent means every active project. */
  readonly projectId?: string;
  /** Read only this pull request; the repository must be a named active project's own. */
  readonly pr?: { readonly repository: string; readonly number: number };
  /** Pull requests merged or closed at or after this instant are listed; absent means the merge window. */
  readonly mergedSinceIso?: string;
}

/** What the sync did for one project's repository. */
export interface ForgeRepositorySync {
  readonly projectId: string;
  readonly repository: string;
  /** The pull requests read. */
  readonly pullRequests: number;
  /** Merges recorded for the first time. */
  readonly mergeRecords: number;
  /** Owner items closed or reopened. */
  readonly ownerItems: number;
  /** Each problem once; empty when the sync is complete. */
  readonly problems: readonly ForgeSyncProblem[];
}

export type RecordForgeObservationRefusalReason =
  | 'invalid-request'
  | 'invalid-clock'
  | 'profiles-unreadable'
  | 'project-not-active'
  | 'repository-not-registered'
  | 'repository-ambiguous'
  | 'links-unreadable';

export type RecordForgeObservationResult =
  /** Every repository was read and nothing was left undone. */
  | { readonly outcome: 'recorded'; readonly repositories: readonly ForgeRepositorySync[] }
  /** At least one repository has a problem; the others are recorded. */
  | {
      readonly outcome: 'unavailable';
      readonly reason: 'sync-incomplete';
      readonly repositories: readonly ForgeRepositorySync[];
    }
  /** Nothing was read from the forge and nothing was written. */
  | { readonly outcome: 'refused'; readonly reason: RecordForgeObservationRefusalReason };

export interface RecordForgeObservationPort {
  /**
   * `request` is untrusted. During a bare/full sync, a linked pull request that the forge answers
   * `not-found` does not mark the sync `unavailable`; an explicit `--pr` request whose pull request
   * is `not-found` returns `outcome: 'unavailable'` with problem `pull-request-not-found`.
   */
  recordForgeObservation(request: RecordForgeObservationRequest): Promise<RecordForgeObservationResult>;
}

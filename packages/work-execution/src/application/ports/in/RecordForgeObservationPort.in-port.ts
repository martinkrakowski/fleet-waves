/**
 * RecordForgeObservationPort: record one forge observation for the project or
 * pull request the operator names, then write the merge records and owner
 * decisions the sighting implies.
 */

/** What one project's observation recorded. */
export interface RecordedForgeObservation {
  readonly projectId: string;
  readonly repository: string;
  readonly pullRequests: number;
  readonly mergeRecords: number;
  readonly decisionItems: number;
}

/** The one observation request the forge sync command makes. */
export interface RecordForgeObservationRequest {
  /** The one project to observe; absent when the repository names it. */
  readonly projectId?: string;
  /** The `owner/repo` to read; absent reads the project's own repository. */
  readonly repository?: string;
  /** The one pull request to read; absent reads every pull request of the repository. */
  readonly pullRequestNumber?: number;
}

export type RecordForgeObservationResult =
  | { readonly outcome: 'recorded'; readonly observations: readonly RecordedForgeObservation[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface RecordForgeObservationPort {
  recordForgeObservation(
    request: RecordForgeObservationRequest,
  ): Promise<RecordForgeObservationResult>;
}

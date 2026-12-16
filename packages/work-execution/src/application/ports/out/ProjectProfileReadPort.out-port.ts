/**
 * ProjectProfileReadPort reads one project profile and its revision from the
 * coordination context. Known absence is null; rejected or malformed answers
 * surface as thrown errors through the adapter.
 */

export interface ProjectProfileView {
  readonly projectId: string;
  readonly status: 'active' | 'retired';
  readonly repository: string;
  readonly clones: Readonly<
    Record<string, { readonly path: string; readonly worktreeRoot: string; readonly barePath?: string }>
  >;
  readonly gateProcedures: readonly string[];
  readonly revision: number;

  /**
   * AD-1: the project's lane cap — how many lanes the project may hold at
   * once. Absent means the profile declares no cap.
   */
  readonly maxConcurrentLanes?: number | null;

  /**
   * RP1: the profile's declared default base branch. `null` when the profile
   * declares none; work orders registered without an explicit base branch
   * resolve against it.
   */
  readonly defaultBranch?: string | null;

  /**
   * True only when the operator-set runner capability `shellTestRunner` is the boolean `true`: the
   * project's gates may run `sh tests/<name>.test.sh`. Absent means false.
   */
  readonly shellTestRunner?: boolean;

  /**
   * True only when the profile's `allowFreeSeats` is the boolean `true`: seats with
   * `costClass: "free"` may run this project's lanes (public repositories only).
   * Absent means false (fail closed): a profile that never declared it allows none.
   */
  readonly allowFreeSeats?: boolean;
}

export interface ProjectProfileReadPort {
  readProjectProfile(projectId: string): Promise<ProjectProfileView | null>;
  /**
   * Every active profile, for the work board's `project-profiles` source
   * (WB6). Optional: when the delegate does not declare the list, the board
   * reports the source `not-read` with `not-configured`. Malformed or
   * rejected supplier answers surface as thrown errors through the adapter.
   */
  listActiveProfiles?(): Promise<readonly ProjectProfileView[]>;
}

// @generated outbound contract scaffold — refined for lane AM4b-2.
/**
 * Read-only PR-state read port (AM4b-2): reads one pull request's state by
 * number or head branch without mutating anything. Used by auto-merge A13
 * and the conductor's reconcile; the work board (WB5c) adds the list read
 * here.
 */

/** One pull request, by number or by its head branch. */
export type PullRequestRef =
  | { readonly kind: 'number'; readonly number: number }
  | { readonly kind: 'branch'; readonly branchName: string };

/** Overrides the adapter's configured repository for one read. */
export interface ForgeRepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

export interface ReadPullRequestRequest {
  readonly ref: PullRequestRef;
  readonly repository?: ForgeRepositoryRef;
  /**
   * Optional per-read timeout cap (ms). When set, the read is bounded to
   * `min(adapter normal timeout, timeoutMs)` so a pass's deadline is never
   * overrun by a re-read. The daemon merge path sets it from the remaining
   * budget.
   */
  readonly timeoutMs?: number;
}

export type PullRequestState = 'open' | 'merged' | 'closed';

/**
 * Whether the branch merges without conflict (clean), is behind the base
 * (behind), or is blocked by conflict or failing checks (blocked); unknown
 * when the forge does not answer.
 */
export type PullRequestMergeState = 'clean' | 'behind' | 'blocked' | 'unknown';

export interface PullRequestSnapshot {
  readonly number: number;
  readonly state: PullRequestState;
  /** The forge's merge state: CLEAN → clean, BEHIND → behind, BLOCKED/DIRTY/UNSTABLE → blocked, else unknown. */
  readonly mergeState: PullRequestMergeState;
  /** True when the forge reports a merge conflict with the base branch (`DIRTY`); absent in every other state. */
  readonly conflicted?: true;
  /** The PR's current head commit (40 hex). */
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  /**
   * Whether the pull request's head branch lives in a repository other than
   * the base repository (a fork). Absent or unreadable is never read from the
   * forge: the adapter refuses the whole read, so a consumer never assumes
   * same-repository.
   */
  readonly isCrossRepository: boolean;
  /** The login of the head repository's owner; the same fail-closed rule as `isCrossRepository`. */
  readonly headRepositoryOwner: string;
  /** Set exactly when `state` is `merged`. */
  readonly mergedAtIso: string | null;
  readonly closedAtIso: string | null;
  readonly mergeCommitSha: string | null;
}

export type ReadPullRequestResult =
  | { readonly outcome: 'found'; readonly pullRequest: PullRequestSnapshot }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface ListOpenPullRequestsByBaseRequest {
  /** `main` or `chain/<name>`; anything else is unavailable (`invalid-request`). */
  readonly base: string;
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** One open pull request: number, head and base only; no title, body, author, label or path. */
export interface OpenPullRequestSummary {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
}

/** A partial or unreadable answer is `unavailable`, never an empty list. */
export type ListOpenPullRequestsByBaseResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly OpenPullRequestSummary[] }
  | { readonly outcome: 'unavailable'; readonly reason: string };

// --- H21: read-only open-PR head listing -------------------------------------

export interface ListOpenPullRequestHeadsRequest {
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** One open pull request of the base repository: number and branch names only; forks are never listed. */
export interface OpenPullRequestHeadSummary {
  readonly number: number;
  readonly headRef: string;
  readonly baseRef: string;
}

/** A partial or unreadable answer is `unavailable`, never a shorter list. */
export type ListOpenPullRequestHeadsResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly OpenPullRequestHeadSummary[] }
  | { readonly outcome: 'unavailable'; readonly reason: string };

// --- Read-only open-PR review facts and diff --------------------------------

/** The forge's maximum open-pull-request listing size. */
export const MAX_OPEN_PULL_REQUEST_REVIEW_FACTS = 1000;

/** The maximum UTF-8 size of one unified pull-request diff. */
export const MAX_PULL_REQUEST_DIFF_BYTES = 120_000;

/** One check's normalized conclusion; an in-flight check is `pending`. */
export type PullRequestCheckConclusion =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'skipped'
  | 'timed-out'
  | 'action-required'
  | 'neutral'
  | 'stale'
  | 'pending'
  | 'other';

/** One named check and its conclusion. */
export interface PullRequestCheckFact {
  readonly name: string;
  readonly conclusion: PullRequestCheckConclusion;
}

/** The review facts of one same-repository open pull request. */
export interface OpenPullRequestReviewFacts {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly labelNames: readonly string[];
  readonly checks: readonly PullRequestCheckFact[];
  readonly draft: boolean;
}

export interface ListOpenPullRequestReviewFactsRequest {
  /** Overrides the adapter's configured repository for one read. */
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** Fixed reason codes only: never forge text, a label, a check name or an error message. */
export type OpenPullRequestReviewFactsUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'timed-out'
  | 'forge-failed'
  | 'too-large'
  | 'page-limit'
  | 'unreadable-review-facts';

/** A partial, oversized or unreadable answer is unavailable, never a shorter list. */
export type ListOpenPullRequestReviewFactsResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly OpenPullRequestReviewFacts[] }
  | { readonly outcome: 'unavailable'; readonly reason: OpenPullRequestReviewFactsUnavailableReason };

export interface ReadPullRequestDiffRequest {
  readonly pullRequestNumber: number;
  /** Overrides the adapter's configured repository for one read. */
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** Fixed reason codes only: never forge text, a diff fragment or an error message. */
export type PullRequestDiffUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'timed-out'
  | 'forge-failed'
  | 'too-large'
  | 'secret-shape'
  | 'unreadable-diff';

/** The complete unified diff, or a fixed refusal; a partial diff is never returned. */
export type ReadPullRequestDiffResult =
  | { readonly outcome: 'found'; readonly diff: string }
  | { readonly outcome: 'unavailable'; readonly reason: PullRequestDiffUnavailableReason };

// --- CO20: read-only merged-PR CI cost --------------------------------------

export interface ReadPullRequestCiCostRequest {
  readonly pullRequestNumber: number;
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** One workflow's share of a merged pull request's CI cost. */
export interface WorkflowCiCost {
  readonly workflowName: string;
  readonly checkRuns: number;
  readonly billedMinutes: number;
}

/** The whole CI cost of one merged pull request. */
export interface PullRequestCiCost {
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly totalCheckRuns: number;
  readonly totalBilledMinutes: number;
  readonly workflows: readonly WorkflowCiCost[];
}

/** Fixed reason codes only: never a path, a stderr line or an error message. */
export type PullRequestCiCostUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'pull-request-not-merged'
  | 'different-pull-request'
  | 'ci-cost-timed-out'
  | 'ci-cost-failed'
  | 'ci-cost-too-large'
  | 'partial-ci-cost'
  | 'unreadable-ci-cost';

export type ReadPullRequestCiCostResult =
  | { readonly outcome: 'found'; readonly cost: PullRequestCiCost }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: PullRequestCiCostUnavailableReason };

// --- SH10: one named check context at one exact commit ----------------------

/** One named check context at one exact commit. */
export interface ReadCommitContextRequest {
  readonly headSha: string;
  readonly contextName: string;
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/**
 * `missing` means every page was read and no node carried that name, or the
 * commit has no rollup. `ambiguous` means the name matched more than one
 * state. Neither is a pass.
 */
export type CommitContextState = 'success' | 'failure' | 'pending' | 'missing' | 'other' | 'ambiguous';

/** Fixed reason codes only: never a path, a stderr line, a cursor or a context name. */
export type CommitContextUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'context-timed-out'
  | 'context-failed'
  | 'context-too-large'
  | 'partial-contexts'
  | 'unreadable-contexts';

/**
 * The state of the context named exactly `contextName` at commit `headSha`.
 * An unreadable or partial answer is `unavailable`, never `missing`.
 */
export type ReadCommitContextResult =
  | { readonly outcome: 'found'; readonly headSha: string; readonly state: CommitContextState }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: CommitContextUnavailableReason };

// --- PT1ca: read-only open-PR changed files ---------------------------------

export { MAX_PULL_REQUEST_CHANGED_FILES } from '../../../domain/held-work-order.js';

export interface ReadPullRequestChangedFilesRequest {
  readonly pullRequestNumber: number;
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** Fixed reason codes only: never a path, a stderr line or an error message. */
export type PullRequestChangedFilesUnknownReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'files-timed-out'
  | 'files-failed'
  | 'files-too-large'
  | 'too-many-files'
  | 'unreadable-files';

/** A failed, partial, oversized or unscreened read is `unknown`, never an empty list. */
export type ReadPullRequestChangedFilesResult =
  | {
      readonly outcome: 'found';
      readonly files: readonly string[];
    }
  | {
      readonly outcome: 'unknown';
      readonly reason: PullRequestChangedFilesUnknownReason;
    };

// --- PREREQ-1: read-only pull-request body -----------------------------------

export interface ReadPullRequestBodyRequest {
  readonly pullRequestNumber: number;
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** Fixed reason codes only: never a path, a stderr line or an error message. */
export type PullRequestBodyUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'body-timed-out'
  | 'body-failed'
  | 'body-too-large'
  | 'unreadable-body';

/**
 * An unreadable, oversized or absent body is `unavailable`, never an empty
 * body: a pull request without a body and a pull request whose body could not
 * be read are different answers.
 */
export type ReadPullRequestBodyResult =
  | { readonly outcome: 'found'; readonly body: string }
  | { readonly outcome: 'unavailable'; readonly reason: PullRequestBodyUnavailableReason };

// --- Base-branch CI state -----------------------------------------------------

/** The folded CI state of one base branch's head commit. */
export type BaseBranchCiState = 'green' | 'red' | 'pending';

/** Fixed reason codes only: never a path, a stderr line, a cursor or a check name. */
export type BaseBranchCiUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'ci-timed-out'
  | 'ci-failed'
  | 'ci-too-large'
  | 'partial-ci'
  | 'unreadable-ci';

export interface ReadBaseBranchCiStateRequest {
  readonly baseBranch: string;
  /**
   * The check names whose conclusion decides the state; bounded to
   * `1..MAX_REQUIRED_BASE_CHECKS` entries. Absent, empty or oversized is
   * refused without calling the forge.
   */
  readonly requiredChecks?: readonly string[];
  readonly repository?: ForgeRepositoryRef;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/**
 * `pending` is never held: a required check in progress, missing from the
 * rollup or a `null` `statusCheckRollup` all read as pending. An unreadable,
 * partial or mismatched answer is `unavailable`, never a guess.
 */
export type ReadBaseBranchCiStateResult =
  | {
      readonly outcome: 'found';
      readonly baseBranch: string;
      readonly headSha: string;
      readonly state: BaseBranchCiState;
    }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: BaseBranchCiUnavailableReason };

// --- PV6-1: read-only merged-PR listing -------------------------------------

/** One merged pull request: number, head branch, screened title and merge time. */
export interface MergedPullRequestSummary {
  readonly number: number;
  readonly headRef: string;
  readonly title: string;
  readonly mergedAtIso: string;
}

export interface ListMergedPullRequestsRequest {
  /** Overrides the adapter's configured repository for one read. */
  readonly repository?: ForgeRepositoryRef;
  /**
   * The read stops early (and refuses as partial) when the forge's merged
   * list reaches this count before it is exhausted; absent reads up to
   * `MAX_MERGED_PULL_REQUESTS`. A safe integer in `1..MAX_MERGED_PULL_REQUESTS`.
   */
  readonly limit?: number;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** Fixed reason codes only: never a path, a stderr line or an error message. */
export type MergedPullRequestUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'timed-out'
  | 'forge-failed'
  | 'too-large'
  | 'partial-pull-requests'
  | 'unreadable-pull-requests';

/** A partial or unreadable answer is `unavailable`, never an empty or truncated list. */
export type ListMergedPullRequestsResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly MergedPullRequestSummary[] }
  | { readonly outcome: 'unavailable'; readonly reason: MergedPullRequestUnavailableReason };

/** The port's declared bound on one merged-PR listing, shared with the adapter. */
export const MAX_MERGED_PULL_REQUESTS = 500;

// --- PRL1a: read-only merged-PR listing since a cutoff ------------------------

/** The result bound of one since-listing when the request names no `limit`. */
export const DEFAULT_MERGED_PULL_REQUESTS_SINCE_LIMIT = 200;

/** The largest `limit` the callers that decide on one merge ask for. */
export const MAX_MERGED_PULL_REQUESTS_SINCE = 500;

/** The largest `limit` a since-listing accepts: for recording the merges of a whole window. */
export const MAX_MERGE_RECORD_BACKFILL = 2500;

/** One merged pull request: number, head branch and commit, base branch and merge time. */
export interface MergedPullRequestSinceSummary {
  readonly number: number;
  readonly headRef: string;
  /** The head commit: 40 lowercase hex characters. */
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly mergedAtIso: string;
}

export interface ListMergedPullRequestsSinceRequest {
  /** A strict ISO-8601 UTC instant (`YYYY-MM-DDTHH:MM:SS[.mmm]Z`); a PR merged at or after it is listed. */
  readonly sinceIso: string;
  /** Overrides the adapter's configured repository for one read. */
  readonly repository?: ForgeRepositoryRef;
  /** A safe integer in `1..MAX_MERGE_RECORD_BACKFILL`; absent reads up to `DEFAULT_MERGED_PULL_REQUESTS_SINCE_LIMIT`. */
  readonly limit?: number;
  /** Optional per-read timeout cap (ms), as for `ReadPullRequestRequest`. */
  readonly timeoutMs?: number;
}

/** A partial or unreadable answer is `unavailable`, never an empty or truncated list. */
export type ListMergedPullRequestsSinceResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly MergedPullRequestSinceSummary[] }
  | { readonly outcome: 'unavailable'; readonly reason: MergedPullRequestUnavailableReason };

// --- WB5c1b: open, plus recently merged or closed, pull requests -------------

/**
 * The folded CI state of one pull request's head. `unknown` covers no rollup,
 * no contexts, more contexts than one read carries and a stale check.
 */
export type ListedPullRequestCiState = 'pending' | 'passed' | 'failed' | 'unknown';

export interface ForgeListedPullRequest {
  readonly number: number;
  readonly state: PullRequestState;
  /** The head commit: 40 lowercase hex characters. */
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  /** Capped to 200 UTF-8 bytes; a secret-shaped title is withheld. */
  readonly title: string;
  /** Set only for a merged pull request. */
  readonly mergedAtIso: string | null;
  /** Null for an open pull request, set for a closed unmerged one. */
  readonly closedAtIso: string | null;
  readonly ciState: ListedPullRequestCiState;
}

export interface ListPullRequestsRequest {
  /** Overrides the adapter's configured repository for one read. */
  readonly repository?: ForgeRepositoryRef;
  /** A strict ISO-8601 UTC instant; a pull request merged or closed at or after it is listed. */
  readonly mergedSince: string;
  /** Bound on the whole result, in `1..MAX_MERGED_PULL_REQUESTS`; absent means that maximum. */
  readonly limit?: number;
  /** Optional cap (ms) on the whole read, every query together. */
  readonly timeoutMs?: number;
}

/** A partial or unreadable answer is `unavailable`, never an empty or truncated list. */
export type ListPullRequestsResult =
  | { readonly outcome: 'listed'; readonly pullRequests: readonly ForgeListedPullRequest[] }
  | { readonly outcome: 'unavailable'; readonly reason: MergedPullRequestUnavailableReason };

// --- Reads for the merge rules ----------------------------------------------

/** The states the forge gives a changed file. */
export const CHANGED_FILE_STATUSES = ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'] as const;

export type ChangedFileStatus = (typeof CHANGED_FILE_STATUSES)[number];

/** Fixed reason codes only: never a path, a stderr line or an error message. */
export type MergeRuleReadUnavailableReason =
  | 'forge-not-configured'
  | 'invalid-request'
  | 'invalid-repository'
  | 'timed-out'
  | 'forge-failed'
  | 'too-large'
  | 'unreadable-answer';

export interface CommitChangedFile {
  readonly path: string;
  readonly status: ChangedFileStatus;
  readonly previousPath: string | null;
}

/** A comparison of the forge lists at most this many files: a longer one has exactly this many, with no sign of the cut. */
export const MAX_COMMIT_CHANGED_FILES = 300;

export interface ReadCommitChangesRequest {
  /** Two full commit ids. */
  readonly fromSha: string;
  readonly toSha: string;
  readonly repository?: ForgeRepositoryRef;
  readonly timeoutMs?: number;
}

/** `files` is what `toSha` changed since the merge base of both commits. */
export type ReadCommitChangesResult =
  | {
      readonly outcome: 'found';
      readonly mergeBaseSha: string;
      readonly files: readonly CommitChangedFile[];
      /** True from `MAX_COMMIT_CHANGED_FILES` files on: the forge may have left out others. */
      readonly listMayBeCut: boolean;
    }
  | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason };

export interface ReadFileFirstLineRequest {
  readonly path: string;
  /** A full commit id. */
  readonly atSha: string;
  readonly repository?: ForgeRepositoryRef;
  readonly timeoutMs?: number;
}

/**
 * `not-found`: the forge shows the repository, and it has no such commit or the commit has no such file. A
 * repository that is missing or not shown is `unavailable`, and so is a path that is a link and not a file.
 * The line is the text as the forge decodes it, up to the first line feed; a carriage return before it stays.
 */
export type ReadFileFirstLineResult =
  | { readonly outcome: 'found'; readonly firstLine: string }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason };

export interface ReadPullRequestSizeRequest {
  readonly pullRequestNumber: number;
  readonly repository?: ForgeRepositoryRef;
  readonly timeoutMs?: number;
}

/** `changedLines` is additions plus deletions; all three facts belong to `headSha`. */
export type ReadPullRequestSizeResult =
  | {
      readonly outcome: 'found';
      readonly headSha: string;
      readonly changedFiles: number;
      readonly changedLines: number;
    }
  | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason };

export interface ListPullRequestFileSizesRequest extends ReadPullRequestSizeRequest {
  /** The head the caller judges; a list of another head is `head-moved`. */
  readonly expectedHeadSha: string;
}

export interface PullRequestFileSize {
  readonly path: string;
  readonly status: ChangedFileStatus;
  readonly changedLines: number;
}

export type PullRequestFileSizesUnavailableReason = MergeRuleReadUnavailableReason | 'head-moved' | 'too-many-files';

/** Every changed file of `headSha`, never a part of them. */
export type ListPullRequestFileSizesResult =
  | { readonly outcome: 'found'; readonly headSha: string; readonly files: readonly PullRequestFileSize[] }
  | { readonly outcome: 'unavailable'; readonly reason: PullRequestFileSizesUnavailableReason };

/** Whether the repository is public, or private (including internal). */
export type ReadRepositoryVisibilityResult =
  | { readonly outcome: 'found'; readonly visibility: 'public' | 'private' }
  | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason };

export interface ReadRepositoryVisibilityRequest {
  readonly repository?: ForgeRepositoryRef;
  readonly timeoutMs?: number;
}

/** `packages/<name>` or `apps/<name>` with a README.md or a docs folder, sorted by code units, each once. */
export type ListDocumentedPackagesResult =
  | { readonly outcome: 'found'; readonly packages: readonly string[] }
  | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason };

export interface ListDocumentedPackagesRequest {
  /** A full commit id. */
  readonly atSha: string;
  readonly repository?: ForgeRepositoryRef;
  readonly timeoutMs?: number;
}

export interface ForgeReadPort {
  /** The number of changed files and lines of one pull request with the head they belong to; mutates nothing. */
  readPullRequestSize?(request: ReadPullRequestSizeRequest): Promise<ReadPullRequestSizeResult>;
  /** Every changed file with its state and lines at one head, in three calls under one deadline; mutates nothing. */
  listPullRequestFileSizes?(request: ListPullRequestFileSizesRequest): Promise<ListPullRequestFileSizesResult>;
  /** What changed between two commits, in one call; mutates nothing. One unreadable file makes the whole answer unavailable. */
  readCommitChanges?(request: ReadCommitChangesRequest): Promise<ReadCommitChangesResult>;
  /** The first line of one file at one commit, without its line feed; mutates nothing. */
  readFileFirstLine?(request: ReadFileFirstLineRequest): Promise<ReadFileFirstLineResult>;
  /** Whether the repository is public or private (`internal` is private); mutates nothing. */
  readRepositoryVisibility?(request: ReadRepositoryVisibilityRequest): Promise<ReadRepositoryVisibilityResult>;
  /**
   * The packages and apps with documentation at one commit, in two calls under one deadline (the commit names its
   * tree first, because the forge's tree read takes the id of a tree); mutates nothing.
   */
  listDocumentedPackages?(request: ListDocumentedPackagesRequest): Promise<ListDocumentedPackagesResult>;
  /**
   * Read one pull request's changed file paths (fewer than
   * `MAX_PULL_REQUEST_CHANGED_FILES`, every path screened); mutates nothing.
   * Anything that cannot be read in full is `unknown`, never an empty list.
   */
  readPullRequestChangedFiles?(
    request: ReadPullRequestChangedFilesRequest,
  ): Promise<ReadPullRequestChangedFilesResult>;
  /**
   * Read one merged pull request's CI cost (check runs and billed minutes per
   * workflow), fully paginated; mutates nothing. An unreadable or partial
   * answer is unavailable, never an empty list or zero.
   */
  readPullRequestCiCost?(request: ReadPullRequestCiCostRequest): Promise<ReadPullRequestCiCostResult>;
  /**
   * The state of the context named exactly `contextName` at commit `headSha`,
   * every page read; mutates nothing. An unreadable or partial answer is
   * unavailable, never `missing`.
   */
  readCommitContext?(request: ReadCommitContextRequest): Promise<ReadCommitContextResult>;
  /**
   * The folded CI state of one base branch's head commit, every required
   * check across every page read; mutates nothing. An unreadable or partial
   * answer is unavailable, never a guessed state.
   */
  readBaseBranchCiState?(request: ReadBaseBranchCiStateRequest): Promise<ReadBaseBranchCiStateResult>;
  /** Read one pull request's state; mutates nothing. */
  readPullRequest(request: ReadPullRequestRequest): Promise<ReadPullRequestResult>;
  /**
   * Read one pull request's body text; mutates nothing. An unreadable,
   * oversized or absent body is `unavailable`, never an empty body. Optional
   * so a port without it refuses instead of pretending the body carries no
   * line.
   */
  readPullRequestBody?(request: ReadPullRequestBodyRequest): Promise<ReadPullRequestBodyResult>;
  /**
   * List the repository's merged pull requests (number, head branch, screened
   * title and merge time) for the backfill matcher, fully paginated up to
   * `MAX_MERGED_PULL_REQUESTS`; mutates nothing. An unreadable, partial or
   * oversized answer is unavailable, never a truncated list. Optional so
   * installations without the read refuse (`forge-unavailable`) instead of
   * breaking the port's other consumers.
   */
  listMergedPullRequests?(request: ListMergedPullRequestsRequest): Promise<ListMergedPullRequestsResult>;
  /**
   * List the repository's pull requests merged at or after `sinceIso` (number,
   * head branch and commit, base branch, merge time), ordered by merge time
   * then number; mutates nothing and is never cached. A partial, oversized or
   * unreadable answer is unavailable, never a truncated list. Optional so a
   * caller without it refuses instead of assuming success.
   */
  listMergedPullRequestsSince?(request: ListMergedPullRequestsSinceRequest): Promise<ListMergedPullRequestsSinceResult>;
  /**
   * List every open pull request whatever its age, plus those merged or closed
   * at or after `mergedSince`, each with title and CI state, ordered by number;
   * mutates nothing. A partial, oversized or unreadable answer is unavailable,
   * never a shorter list, and so is one that a change during the read left
   * incomplete or out of date. Optional so a caller without it refuses.
   */
  listPullRequests?(request: ListPullRequestsRequest): Promise<ListPullRequestsResult>;
  /**
   * List every open pull request against one base branch (fully paginated);
   * mutates nothing.
   */
  listOpenPullRequestsByBase(request: ListOpenPullRequestsByBaseRequest): Promise<ListOpenPullRequestsByBaseResult>;
  /**
   * List every open pull request of the base repository whose head branch
   * lives in that repository (number, head and base branch names), fully
   * paginated; mutates nothing. Optional so a port without it refuses the
   * orphan reconciliation instead of breaking the port's other consumers.
   */
  listOpenPullRequestHeads?(request: ListOpenPullRequestHeadsRequest): Promise<ListOpenPullRequestHeadsResult>;
  /**
   * List every open pull request of the base repository whose head lives in
   * that repository, with its number, head commit, base branch, labels, check
   * conclusions and draft state. Mutates nothing. A partial, oversized or
   * unreadable answer is unavailable, never a shorter list.
   */
  listOpenPullRequestReviewFacts?(
    request: ListOpenPullRequestReviewFactsRequest,
  ): Promise<ListOpenPullRequestReviewFactsResult>;
  /**
   * Read one pull request's complete unified diff. Mutates nothing. A partial,
   * oversized, unreadable or secret-shaped diff is unavailable, never a cut or
   * redacted diff. A cut exactly between two files, two hunks or two metadata
   * lines cannot be seen in the text; there the forge's exit code is the only
   * guard.
   */
  readPullRequestDiff?(request: ReadPullRequestDiffRequest): Promise<ReadPullRequestDiffResult>;
  /** Whether a transport and a repository are configured. */
  isConfigured(): boolean;
}

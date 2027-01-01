// @generated outbound contract scaffold — refined for migration step 1.
/**
 * AttemptArtifactPort: place frozen briefs and templates under verified
 * ignored paths and collect bounded immutable artifacts after lane completion.
 */

import type {
  AttemptRunnerRecord,
  CollectedAttemptArtifacts,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import type { ArtifactManifest, ArtifactManifestVerdict } from '../../../domain/artifact-manifest.js';
import type { ChangedFileLines } from '../../../domain/converging-review.js';

export interface PlaceFrozenBriefRequest {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly proseMarkdown: string;
  readonly manifestJson: string;
  /**
   * KF-8. The attempt's recorded runner block, as the reservation recorded
   * it: the recorded host is the truth, so the placement writes through that
   * host's executor. Absent (manual prepare) keeps the configured executor.
   */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

/** Paths must be ignored by the worktree's index before the package is placed. */
export type PlaceFrozenBriefResult =
  | {
      readonly outcome: 'placed';
      readonly prosePath: string;
      readonly manifestPath: string;
    }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface VerifyIgnoredPathsRequest {
  readonly worktreePath: string;
  readonly candidatePaths: readonly string[];
  /**
   * KF-8. The attempt's recorded runner block, as the reservation recorded
   * it: the recorded host is the truth, so the ignored-path check runs on
   * that host's executor. Absent (manual prepare) keeps the configured
   * executor.
   */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type VerifyIgnoredPathsResult =
  | { readonly outcome: 'ignored'; readonly checkedPaths: readonly string[] }
  | { readonly outcome: 'not-ignored'; readonly offendingPaths: readonly string[] };

export interface CollectCompletedAttemptArtifactsRequest {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly expectedArtifactPaths: readonly string[];
  readonly completionReceipt: CommandCompletionReceipt;
  /**
   * H9b2. The attempt's recorded runner block: the recorded host is the
   * truth, so the artifact read goes through that host's executor. A legacy
   * record (no host name) keeps the configured executor.
   */
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type CollectCompletedAttemptArtifactsResult =
  | { readonly outcome: 'collected'; readonly artifacts: CollectedAttemptArtifacts }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface SealArtifactManifestRequest {
  readonly attemptId: string;
  readonly worktreePath: string;
  /** The collected worktree-relative paths, as recorded by collection. */
  readonly artifactPaths: readonly string[];
  readonly recordedHost?: AttemptRunnerRecord | null;
}

export type SealArtifactManifestResult =
  | {
      readonly outcome: 'sealed';
      readonly manifestPath: string;
      readonly manifestSha256: string;
      readonly manifest: ArtifactManifest;
    }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface VerifyArtifactManifestRequest {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly recordedHost?: AttemptRunnerRecord | null;
  /** The relative path recorded on the attempt at collection. */
  readonly manifestPath?: string;
  /** The digest recorded on the attempt; when given, a rewritten manifest is a mismatch. */
  readonly expectedManifestSha256?: string;
}

export type VerifyArtifactManifestResult = ArtifactManifestVerdict;

/**
 * C2': the answer of the fail-closed removal check. It is the plain verify
 * verdict (`sealed` / `missing` / `mismatch`) or, when the executor, probes or
 * reads could not answer, `{ outcome: 'unknown', reason }` — unknown is never
 * collapsed into missing or sealed.
 */
export type ArtifactManifestRemovalCheckResult =
  | ArtifactManifestVerdict
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * The four reads at a commit (`readChangedPaths`, `readChangedLineRanges`, `readTrackedPaths`, `readFileLineCount`) are
 * made in the project's clone when the recorded folder is a repository of its own. They then reject with an error named
 * `LaneCommitNotReceivedError` for a head the clone has not received; it is never null and never an empty answer.
 */
export interface AttemptArtifactPort {
  /** Verify candidate paths are ignored before placing anything in the worktree. */
  verifyIgnoredPaths(request: VerifyIgnoredPathsRequest): Promise<VerifyIgnoredPathsResult>;

  /** Place the frozen brief package in the ignored worktree path. */
  placeFrozenBrief(request: PlaceFrozenBriefRequest): Promise<PlaceFrozenBriefResult>;

  /** Collect artifacts only after an authoritative matching completion. */
  collectCompletedAttemptArtifacts(
    request: CollectCompletedAttemptArtifactsRequest,
  ): Promise<CollectCompletedAttemptArtifactsResult>;

  /** Read a brief manifest from the worktree, locally or remotely. Returns null if missing. */
  readBriefManifest?(
    worktreePath: string,
    manifestPath?: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null>;

  /**
   * Read one worktree-relative brief file (for example the frozen prose at
   * `.lane/brief.md`), locally or remotely, with the same containment and
   * null-if-missing contract as `readBriefManifest`. Returns null if missing.
   */
  readBriefFile?(
    worktreePath: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<string | null>;

  /**
   * KF-33a: the worktree-relative paths changed between the two commits,
   * read locally or remotely. Returns null when they cannot be read; callers
   * treat null as "unknown" and fail closed (every finding stays in scope).
   */
  readChangedPaths?(
    worktreePath: string,
    baseCommit: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly string[] | null>;

  /**
   * The lines of each file that differ between the two commits, on the side of `headCommit`, read locally or
   * remotely. A file without such lines (deleted, or only its mode changed) has an entry without ranges. Null means
   * unknown, never "nothing changed" and never a partial list; the caller then narrows nothing.
   */
  readChangedLineRanges?(
    worktreePath: string,
    baseCommit: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly ChangedFileLines[] | null>;

  /**
   * The exact tracked file paths of the repository at `headCommit` (git's own
   * spelling), read locally or remotely. Returns null when they cannot be
   * read; callers then treat every finding path as in scope (fail closed).
   */
  readTrackedPaths?(
    worktreePath: string,
    headCommit: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<readonly string[] | null>;

  /**
   * CRI C7: the number of lines of one tracked file at `headCommit` (a final line without a newline
   * counts; an empty file has 0). `relativePath` must already be a tracked repository path. Null when it
   * cannot be read, and callers then treat the citation as valid (fail closed toward no re-review).
   */
  readFileLineCount?(
    worktreePath: string,
    headCommit: string,
    relativePath: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<number | null>;

  /**
   * Whether the output the runner wrote for this session ends with its own record of a provider rate limit, read
   * locally or remotely. False for any other end and for an output that is missing or cannot be read.
   */
  sessionEndedOnRateLimit?(
    worktreePath: string,
    sessionId: string,
    recordedHost?: AttemptRunnerRecord | null,
  ): Promise<boolean>;

  /** Write the attempt's artifact manifest atomically and read it back (C1). */
  sealArtifactManifest?(request: SealArtifactManifestRequest): Promise<SealArtifactManifestResult>;

  /** Re-hash every file the manifest lists: sealed, missing (no manifest) or mismatch. */
  verifyArtifactManifest?(request: VerifyArtifactManifestRequest): Promise<VerifyArtifactManifestResult>;

  /**
   * C2': the fail-closed removal check. Answers `sealed` only when the
   * manifest file is present, byte-identical to its recorded digest and every
   * listed artifact still matches; `missing` when there is no manifest at
   * all; `mismatch` for a rewritten manifest or a changed artifact; and
   * `unknown` (never missing, never sealed) whenever a probe, read, hash or
   * the executor itself fails to answer.
   */
  checkArtifactManifestForRemoval?(
    request: VerifyArtifactManifestRequest,
  ): Promise<ArtifactManifestRemovalCheckResult>;
}

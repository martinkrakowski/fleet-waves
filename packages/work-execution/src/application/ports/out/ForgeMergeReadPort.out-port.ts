// @generated outbound contract scaffold — refined for lane DT5.
/**
 * ForgeMergeReadPort reads the merge pass's forge facts for one exact head
 * (daemon-tick plan §3.3): PR state and live head, merge state status,
 * required contexts by name with creator login, and fully paginated review
 * threads. Every fact is read fail-closed: an unreadable or unknown answer
 * is never presented as complete, and `unknown` never merges.
 */

import type { MergeCheckConclusion } from '../../../domain/merge-rule-checks.js';

/** One repository the merge pass reads forge facts for. */
export interface ForgeMergeRepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

export interface ReadForgeMergeRequest {
  readonly repository: ForgeMergeRepositoryRef;
  readonly pullRequestNumber: number;
  /**
   * The exact head the facts must be read at. The adapter reports the live
   * head; the decider compares it to this value itself (plan §3.3).
   */
  readonly headSha: string;
  /** Required context names at the exact head (default `['gate', 'premerge']`). */
  readonly requiredContexts: readonly string[];
  /** The D-DT8 poster identity; required to judge `premerge`. */
  readonly posterLogin?: string;
  /** The tick's start; the adapter's clock supplies fresher time for later pages. */
  readonly nowIso: string;
  /** Budget rule: every call takes min(timeoutMs, deadlineIso − now). */
  readonly deadlineIso: string;
  /** Asks for `allChecks` and `mergeStateDetail` as well; without it neither is in the answer. */
  readonly withAllChecks?: true;
}

export type ForgePrState = 'open' | 'merged' | 'closed';
export type ForgeMergeState = 'clean' | 'behind' | 'blocked' | 'unknown';
/** The merge state with a conflict (`dirty`) and a failed other check (`unstable`) kept apart from `blocked`. */
export type ForgeMergeStateDetail = 'clean' | 'behind' | 'blocked' | 'dirty' | 'unstable' | 'unknown';

/** One check as the forge lists it, required or not. Two runs of one name are two entries. */
export interface MergeCheckSnapshot {
  readonly name: string;
  readonly conclusion: MergeCheckConclusion;
  /** When the check began; null while it waits to start, and when the forge gives no readable time. */
  readonly startedAtIso: string | null;
}

/** One required context, normalized from the rollup. */
export interface MergeContextSnapshot {
  readonly name: string;
  /**
   * Raw GraphQL state (`SUCCESS`, `FAILURE`, `SKIPPED`, `NEUTRAL`, ...) or
   * `'missing'` when the name never appears in any fully read page (aligns
   * with `MergeContextState` in merge-queue-decider.ts).
   */
  readonly state: string;
  /** `state === 'SUCCESS'` and, for `premerge`, the creator equals the poster. */
  readonly isGreen: boolean;
  readonly creatorLogin: string | null;
  /**
   * The deciding status's own creation time (the rollup node's `createdAt`)
   * as the forge reported it; null when the node carried no parsable
   * timestamp. EV2's shadow retro check reads it.
   */
  readonly createdAtIso?: string | null;
}

export type ReadForgeMergeResult =
  | {
      readonly outcome: 'ok';
      readonly prState: ForgePrState;
      readonly liveHeadSha: string;
      readonly mergeState: ForgeMergeState;
      /** Only with `withAllChecks`. */
      readonly mergeStateDetail?: ForgeMergeStateDetail;
      /** The base branch the forge reports for the pull request (`baseRefName`); absent when the reader did not observe it. */
      readonly baseRef?: string;
      /**
       * The merge-commit time the forge reported (`mergedAt`); null when the
       * pull request carries none or it was not parsable. EV2's shadow
       * retro check reads it.
       */
      readonly mergedAtIso?: string | null;
      /**
       * The merge-commit oid the forge reported (`mergeCommit { oid }`); null
       * when the pull request carries none or it is not a 40-hex oid. The
       * external-merge reconciliation reads it; a null never fails the read.
       */
      readonly mergeCommitOid?: string | null;
      readonly contexts: readonly MergeContextSnapshot[];
      /** Only with `withAllChecks`: every check of every page, in the order of the forge. */
      readonly allChecks?: readonly MergeCheckSnapshot[];
      readonly unresolvedThreads: number | 'unknown';
    }
  | { readonly outcome: 'not-found' }
  | { readonly outcome: 'budget-exhausted' }
  | {
      readonly outcome: 'unavailable';
      readonly code: 'forge-error' | 'unreadable' | 'unknown';
      readonly reason: string;
    };

export interface ForgeMergeReadPort {
  /** Read the merge-pass forge facts for one PR at its live head. */
  readForgeMerge(request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult>;
  /** Whether a transport delegate is configured. */
  isConfigured(): boolean;
}

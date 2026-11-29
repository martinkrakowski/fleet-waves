// Implemented for lane PV6-1 — `plan backfill-links` (feature-progress view plan §5).
/**
 * BackfillPlanLinksPort: propose (dry run) or apply lane links for a
 * project's merged pull requests that predate the links. Proposals come from
 * the pure domain matcher; applying goes one proposal at a time through the
 * existing `LinkPullRequestPort` rules, one proposal per pull request, and an
 * ambiguous or unmatched pull request is never applied.
 */
import type {
  BackfillAmbiguous,
  BackfillProposal,
} from '../../../domain/backfill-links.js';

export interface BackfillPlanLinksRequest {
  readonly projectId: string;
  /** Narrow the backfill to one imported plan; the whole project when absent. */
  readonly planId?: string;
  /** Absent or false is the dry run: proposals only, nothing is written. */
  readonly apply?: boolean;
  /** The merged-PR listing's cap; a safe integer in `1..MAX_MERGED_PULL_REQUESTS`. */
  readonly limit?: number;
}

export type BackfillPlanLinksRefusalCode =
  | 'invalid'
  | 'unknown-project'
  | 'project-retired'
  | 'invalid-repository'
  | 'unknown-plan'
  | 'forge-unavailable'
  | 'store';

/** One applied proposal's per-pull-request outcome. */
export interface BackfillAppliedLink {
  readonly repository: string;
  readonly number: number;
  readonly projectId: string;
  readonly planId: string;
  readonly laneId: string;
  readonly outcome: 'linked' | 'unchanged' | 'refused';
  /** `pr-already-linked` exactly when the link store refused for that reason. */
  readonly code: 'pr-already-linked' | null;
  readonly reason: string | null;
}

export type BackfillPlanLinksResult =
  | {
      readonly outcome: 'proposed';
      readonly dryRun: true;
      readonly proposals: readonly BackfillProposal[];
      readonly ambiguous: readonly BackfillAmbiguous[];
      readonly unmatchedCount: number;
      readonly alreadyLinkedCount: number;
    }
  | {
      readonly outcome: 'applied';
      readonly dryRun: false;
      readonly applied: readonly BackfillAppliedLink[];
      readonly ambiguous: readonly BackfillAmbiguous[];
      readonly unmatchedCount: number;
      readonly alreadyLinkedCount: number;
    }
  | {
      readonly outcome: 'refused';
      readonly code: BackfillPlanLinksRefusalCode;
      readonly reason: string;
    };

export interface BackfillPlanLinksPort {
  /** Backfill one project's merged pull requests: dry run by default, apply only on `apply: true`. */
  backfillPlanLinks(request: BackfillPlanLinksRequest): Promise<BackfillPlanLinksResult>;
}

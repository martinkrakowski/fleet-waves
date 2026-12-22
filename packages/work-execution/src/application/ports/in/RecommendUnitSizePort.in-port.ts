/**
 * RecommendUnitSizePort: the size budget of one planned work unit and, per model, the size that finished runs or
 * the seat's declared context size support. Read-only advice: it never refuses a unit for its size.
 */
import type { LaneRunTier } from '../../../domain/lane-run-records.js';
import type { ResolvedUnitSizeBudget } from '../../../domain/unit-size-budget.js';
import type { UnitSizeRecommendation } from '../../../domain/unit-size-recommendation.js';

export interface RecommendUnitSizeRequest {
  readonly tier: LaneRunTier;
  /** The model that will implement; absent answers for every implementer seat of the installation. */
  readonly model?: string;
  readonly ownedFiles?: number;
  /** The developer's own estimate; the size is only known after the first commit. */
  readonly changedLines?: number;
  /** The brief's text, for its `Size-budget:` line and its length. */
  readonly briefMarkdown?: string;
  /** Tokens of the files the brief says to read; absent takes a typical amount. */
  readonly readTokens?: number;
}

export type RecommendUnitSizeResult =
  | {
      readonly outcome: 'sized';
      readonly tier: LaneRunTier;
      readonly budget: ResolvedUnitSizeBudget;
      readonly warnings: readonly string[];
      readonly recommendations: readonly UnitSizeRecommendation[];
    }
  /** Only for a `Size-budget:` line that cannot be read. */
  | { readonly outcome: 'refused'; readonly reason: string };

export interface RecommendUnitSizePort {
  recommendUnitSize(request: RecommendUnitSizeRequest): Promise<RecommendUnitSizeResult>;
}

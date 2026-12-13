/**
 * LandShadowLandingRowsPort supplies the landing side of the shadow
 * comparison: one row per head move (up to three per pull request). It reads
 * only. A row exists only for a definite answer: evidence that is unknown or
 * transient makes the whole read `unavailable`, never a `park` row.
 * `evidence-derived` rows are computed from current evidence and do not come
 * from the merge pass's own decisions, so they can never meet the exit bar;
 * only `journal` rows (the pass's journaled would-* rows) can.
 */
import type { LandShadowReason } from '../../../domain/land-shadow-comparator.js';

export const LAND_SHADOW_ROWS_SOURCES = ['evidence-derived', 'journal'] as const;
export type LandShadowRowsSource = (typeof LAND_SHADOW_ROWS_SOURCES)[number];

export interface LandShadowLandingRow {
  readonly pullRequest: number;
  readonly oldHeadOid: string;
  readonly newHeadOid: string;
  readonly verdict: 'carry' | 'park';
  readonly reason: LandShadowReason;
}

export type LandShadowLandingRowsResult =
  | { readonly outcome: 'found'; readonly source: LandShadowRowsSource; readonly rows: readonly LandShadowLandingRow[] }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface LandShadowLandingRowsPort {
  read(request: { readonly repositoryDigest: string; readonly deadlineIso: string }): Promise<LandShadowLandingRowsResult>;
}

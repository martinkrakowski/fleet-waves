// Refined inbound contract for the read-only list of open reaper findings.

import type { ReaperFindingKind } from '../../../domain/lane-run-keys.js';
import type { ReaperFindingAction } from '../../../domain/reaper-findings.js';

export const LIST_REAPER_FINDINGS_DEFAULT_LIMIT = 100;
export const LIST_REAPER_FINDINGS_MAX_LIMIT = 200;

/** One listed open finding, built from the stored record without the stored holder. */
export interface ListedReaperFinding {
  readonly findingId: string;
  readonly kind: ReaperFindingKind;
  readonly subject: string;
  readonly action: ReaperFindingAction;
  readonly state: 'open';
  readonly sightings: number;
  readonly firstSightingIso: string | null;
  readonly lastSightingIso: string | null;
  readonly revision: number;
}

export type ListReaperFindingsStoreReason =
  | 'unreadable'
  | 'unknown-version'
  | 'malformed'
  | 'oversized'
  | 'unsafe-subject';

export interface ListReaperFindingsRequest {
  readonly limit?: number | string;
}

export type ListReaperFindingsResult =
  | {
      readonly outcome: 'listed';
      readonly store: 'readable';
      readonly findings: readonly ListedReaperFinding[];
      readonly total: number;
      readonly truncated: boolean;
    }
  | {
      readonly outcome: 'listed';
      readonly store: 'unreadable';
      readonly findings: readonly [];
      readonly total: 0;
      readonly truncated: false;
      readonly reason: ListReaperFindingsStoreReason;
    }
  | { readonly outcome: 'rejected'; readonly reason: 'invalid-request' | 'invalid-limit' };

export interface ListReaperFindingsPort {
  listReaperFindings(request: ListReaperFindingsRequest): Promise<ListReaperFindingsResult>;
}

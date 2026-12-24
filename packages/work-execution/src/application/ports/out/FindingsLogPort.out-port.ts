/**
 * FindingsLogPort: the append-only log of Lane Doctor findings, read back for the debounce
 * window and appended once per finding. An unreadable log is `unreadable`, never an empty list:
 * the caller must not treat "could not read" as "nothing recorded".
 */
import type { InvariantId } from '../../../domain/invariant-checks.js';
import type { DoctorSuggestedAction } from '../../../domain/invariant-doctor.js';

export interface DoctorFindingRecord {
  readonly invariantId: InvariantId;
  readonly evidenceDigest: string;
  readonly recordedAtIso: string;
  readonly category: string;
  readonly confidence: number;
  readonly action: DoctorSuggestedAction;
  readonly summary: string;
  /** True when the answer was unusable and the finding is an escalation, not a diagnosis. */
  readonly escalated: boolean;
  /** The named refusal or failure reason of an escalation; null for a diagnosis. */
  readonly reasonCode: string | null;
  /** The diagnosis seat's model id; null on a row written before the field existed or when unknown. */
  readonly model: string | null;
  /** The prompt version that produced the row; null as above. */
  readonly promptVersion: string | null;
}

/** A stored finding of a check that this build does not list. It is listed apart and never judged. */
export type UnknownCheckFindingRecord = Omit<DoctorFindingRecord, 'invariantId'> & { readonly invariantId: string };

export type ListFindingsResult =
  | {
      readonly outcome: 'listed';
      readonly findings: readonly DoctorFindingRecord[];
      /** Left out when there are none. */
      readonly unknownCheckFindings?: readonly UnknownCheckFindingRecord[];
    }
  | { readonly outcome: 'unreadable'; readonly reasonCode: string };

export type AppendFindingResult =
  | { readonly outcome: 'appended' }
  | { readonly outcome: 'refused'; readonly reasonCode: string };

export interface FindingsLogPort {
  listRecentFindings(query: { readonly sinceIso: string }): Promise<ListFindingsResult>;
  appendFinding(record: DoctorFindingRecord): Promise<AppendFindingResult>;
}

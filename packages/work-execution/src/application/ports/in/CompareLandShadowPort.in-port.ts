/**
 * CompareLandShadowPort compares the landing path's shadow carry decisions with
 * the shell train's recorded premerge-carry decisions and reports agreement,
 * disagreement and the exit-bar evidence. It reads only: it writes, enqueues,
 * labels, comments and merges nothing and cannot enable a live landing. A
 * report from `evidence-derived` rows never meets the bar. An unreadable
 * input is `unavailable`, never a clean report.
 */
import type { LandShadowReport } from '../../../domain/land-shadow-comparator.js';
import type { LandShadowRowsSource } from '../out/LandShadowLandingRowsPort.out-port.js';

export interface CompareLandShadowRequest {
  /** 64-hex lowercase digest of the repository. */
  readonly repositoryDigest: string;
  /** Directory holding the shell train's state files. */
  readonly legacyStateDir: string;
  /** ISO 8601 with an explicit zone. */
  readonly nowIso: string;
  /** ISO 8601 with an explicit zone; nothing is started at or after it. */
  readonly deadlineIso: string;
}

export type CompareLandShadowUnavailableReason =
  | 'invalid-request'
  | 'deadline-exceeded'
  | 'shell-events-unavailable'
  | 'shell-events-invalid'
  | 'landing-rows-unavailable'
  | 'comparison-invalid';

export type CompareLandShadowResult =
  | {
      readonly outcome: 'report';
      readonly rowsSource: LandShadowRowsSource;
      /** The comparator's report; `barEvidence.meetsBar` is forced false unless the rows come from the journal. */
      readonly report: Extract<LandShadowReport, { readonly ok: true }>;
    }
  | { readonly outcome: 'unavailable'; readonly reason: CompareLandShadowUnavailableReason };

export interface CompareLandShadowPort {
  compare(request: CompareLandShadowRequest): Promise<CompareLandShadowResult>;
}

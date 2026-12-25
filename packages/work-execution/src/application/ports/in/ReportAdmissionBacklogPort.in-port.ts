// @generated inbound contract scaffold — refined.
/** See this context's contracts registry in manifest.yaml. */
import type { AdmissionTally } from '../../../domain/admission-tally.js';

export type ReportAdmissionBacklogResult =
  | AdmissionTally
  | { readonly outcome: 'unknown'; readonly reason: 'store-unreadable' };

export interface ReportAdmissionBacklogPort {
  execute(): Promise<ReportAdmissionBacklogResult>;
}

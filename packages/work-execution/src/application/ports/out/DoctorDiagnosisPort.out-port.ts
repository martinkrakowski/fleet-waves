/**
 * DoctorDiagnosisPort: asks the diagnosis seat (Luna, read-only, never an implementer's model)
 * about one redacted evidence bundle. The answer is untrusted and returned unparsed; the caller
 * schema-validates it against the closed action menu. The caller bounds each await with the
 * remaining call budget. An empty or failed call is `unavailable`, never an empty answer.
 */
import type { DoctorEvidenceBundle } from '../../../domain/invariant-doctor.js';

export type DoctorDiagnosisPortResult =
  | { readonly outcome: 'answered'; readonly answer: unknown }
  | { readonly outcome: 'timeout' }
  | { readonly outcome: 'unavailable'; readonly reasonCode: string };

export interface DoctorDiagnosisPort {
  /** The seat's model id and prompt version, recorded on every finding; absent when unknown. */
  readonly identity?: { readonly model: string; readonly promptVersion: string };
  diagnose(bundle: DoctorEvidenceBundle, deadlineIso: string): Promise<DoctorDiagnosisPortResult>;
}

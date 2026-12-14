// @generated outbound contract scaffold — refined for lane SSHR-L5a.
/**
 * ShadowAdmissionPort decides whether a started SSH session may record a
 * shadow job. It is consulted by the shadow observer (SSHR-L5b), never on the
 * dispatch path: the shadow runner decorator records a pending entry without
 * asking. A failed, timed-out or unrecognised answer is never admitted; the
 * caller maps it to `admission-unavailable` or `admission-invalid` as a fixed
 * ledger reason. Registry names and reason codes are closed.
 */

export type ShadowAdmissionReasonCode =
  | 'runner-not-enrolled'
  | 'doctor-not-ok'
  | 'liveness-stale'
  | 'runner-busy'
  | 'unavailable';

/** Reasons a shadow job can be skipped, including the two fixed failure codes. */
export type ShadowAdmissionFailureCode = 'admission-invalid' | 'admission-unavailable';

export type ShadowAdmissionRefusalCode = ShadowAdmissionReasonCode | ShadowAdmissionFailureCode;

export interface ShadowAdmissionRequest {
  readonly attemptId: string;
  readonly runnerId: string;
  readonly sshSessionId: string;
}

export type ShadowAdmissionResult =
  | { readonly outcome: 'admitted'; readonly reasonCode: null }
  | { readonly outcome: 'refused'; readonly reasonCode: ShadowAdmissionReasonCode };

export interface ShadowAdmissionPort {
  /** Bounded and read-only; never submits a job and never throws. */
  check(request: ShadowAdmissionRequest): Promise<ShadowAdmissionResult>;
}

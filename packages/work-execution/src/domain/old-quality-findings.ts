/** The fields of a CI failure details answer the rule reads; each may be missing or hold anything. */
export interface QualityFailureFacts {
  readonly headSha?: unknown;
  readonly failureClass?: unknown;
  readonly qualityOnChangedLines?: unknown;
  readonly qualityCheckRequired?: unknown;
  readonly mustPassPassed?: unknown;
}

/**
 * Whether a sign-off may pass the red checks of `headSha`: `policy.conductor.attestAllowOldQualityFindings` is exactly
 * `true`, every check ended, only quality checks that are not required failed, no finding is on a changed line, and
 * each check of the CI rule is present and passed. The one rule of the owner attestation and the premerge carry.
 * Pure; a missing or partial answer is `false`.
 */
export function signOffPassesOldQualityFindings(setting: unknown, details: QualityFailureFacts, headSha: string): boolean {
  return (
    setting === true &&
    details.headSha === headSha &&
    details.failureClass === 'quality-only' &&
    details.qualityOnChangedLines === 'none' &&
    details.qualityCheckRequired === false &&
    details.mustPassPassed === true
  );
}

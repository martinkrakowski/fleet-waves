// @generated outbound contract scaffold — refined for step 4.
/**
 * Read current CI/check/thread status through the forge without opening,
 * merging or mutating PRs.
 */

import type { EvidenceResultValue } from '../../../domain/value-objects/EvidenceResult.vo.js';

/** How the required-check list was read: anything but `known` makes every failing check block. */
export const REQUIRED_CONTEXTS_STATUSES = ['known', 'absent', 'empty', 'malformed', 'unreadable'] as const;
export type RequiredContextsStatus = (typeof REQUIRED_CONTEXTS_STATUSES)[number];

/**
 * What a caller forwards as `requiredContexts` when it could not read the list at all (a throwing
 * accessor): the adapter answers `requiredContextsStatus: 'unreadable'` and every failing check blocks.
 */
export const UNREADABLE_REQUIRED_CONTEXTS: readonly string[] = Object.freeze([]) as readonly string[];

/** The stricter CI rule of an owner attestation; absent for every other reader. */
export interface AttestationCiRule {
  /** Checks that must each be present and passed (skipped is not passed). */
  readonly mustPass: readonly string[];
  /**
   * The one commit status whose `pending` state does not count: matched by exact context name, only
   * while no check run carries that name and its latest status was posted by `posterLogin`.
   */
  readonly ignorePendingStatus?: { readonly context: string; readonly posterLogin: string };
  /**
   * For a name listed here, the check passes only when that app made it: each entry stands for one `mustPass`
   * name once, and a commit status never passes. Without the field every check passes by name alone; a list
   * that is present but empty or malformed makes the rule unusable.
   */
  readonly mustPassApps?: readonly { readonly context: string; readonly appSlug: string }[];
}

export interface ReadForgeCheckStatusRequest {
  readonly candidateHeadSha: string;
  /** Required check names (merge policy shape); absent, empty or malformed fails closed. */
  readonly requiredContexts?: readonly string[];
  readonly attestation?: AttestationCiRule;
}

export interface ForgeCheckStatus {
  readonly candidateHeadSha: string;
  readonly ciState: EvidenceResultValue;
  /** Unresolved review threads on the candidate head; null when they could not be read. */
  readonly unresolvedThreadCount: number | null;
  /**
   * The pull-request head observed AFTER the CI buckets were read; null when
   * the follow-up read failed. It equals the requested head only when the PR
   * did not move between the two reads.
   */
  readonly observedHeadSha: string | null;
  /** Failing checks that are not required; reported, never blocking. */
  readonly nonRequiredFailingChecks?: readonly string[];
  readonly requiredContextsStatus?: RequiredContextsStatus;
}

export interface ForgeEvidencePort {
  readForgeCheckStatus(request: ReadForgeCheckStatusRequest): Promise<ForgeCheckStatus>;
}

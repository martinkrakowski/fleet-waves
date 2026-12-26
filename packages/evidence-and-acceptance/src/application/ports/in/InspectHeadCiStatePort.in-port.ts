/**
 * Read the CI state of one exact head through the forge, read-only (conductor plan §3.3, CI row).
 * Unknown is never a pass: an unreadable forge, no checks, or an answer for another head is `unknown`.
 */
import type { AttestationCiRule } from '../out/ForgeEvidencePort.out-port.js';

export const HEAD_CI_STATES = ['pending', 'passed', 'failed', 'unknown'] as const;
export type HeadCiState = (typeof HEAD_CI_STATES)[number];

export const HEAD_CI_REASONS = ['read', 'not-configured', 'invalid-head', 'unreadable', 'head-moved'] as const;
export type HeadCiReason = (typeof HEAD_CI_REASONS)[number];

export const HEAD_REQUIRED_CONTEXTS_STATUSES = ['known', 'absent', 'empty', 'malformed', 'unreadable'] as const;
export type HeadRequiredContextsStatus = (typeof HEAD_REQUIRED_CONTEXTS_STATUSES)[number];

/** One own property read for what it is: a data value, nothing there, or an accessor (never run). */
export type OwnDataRead =
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'absent' }
  | { readonly kind: 'accessor' };

/** Reads one own property of `source` without running a getter or a Proxy trap. */
export type ReadOwnData = (source: object, key: string) => OwnDataRead;

export interface InspectHeadCiStateRequest {
  /** 40 lowercase hex. */
  readonly candidateHeadSha: string;
  /** Required check names; absent, empty or malformed makes every failing check block. */
  readonly requiredContexts?: readonly string[];
  /** The owner attestation's CI rule, forwarded to the forge-evidence port. */
  readonly attestation?: AttestationCiRule;
}

export interface InspectHeadCiStateResult {
  readonly candidateHeadSha: string;
  readonly state: HeadCiState;
  /** `read` exactly when `state` is `pending`, `passed` or `failed`. */
  readonly reason: HeadCiReason;
  /** Failing checks that are not required (reported, never blocking). */
  readonly nonRequiredFailingChecks?: readonly string[];
  readonly requiredContextsStatus?: HeadRequiredContextsStatus;
}

export interface InspectHeadCiStatePort {
  inspectHeadCiState(request: InspectHeadCiStateRequest): Promise<InspectHeadCiStateResult>;
}

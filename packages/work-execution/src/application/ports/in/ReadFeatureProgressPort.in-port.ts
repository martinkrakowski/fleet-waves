// Implemented for lane UI-PV3a (the feature-progress read; feature-progress view plan §3, §4).
/**
 * ReadFeatureProgressPort: the read-only feature-progress model for the
 * requested projects. The result is derived from gathered board facts by the
 * pure progress rule; an invalid request or a refused derivation is a typed
 * rejection. Reading writes nothing and never calls a forge.
 */

import type { FeatureProgressFailureReason, FeatureProgressView } from '../../../domain/feature-progress.js';

/** The most project ids one request may name. */
export const READ_FEATURE_PROGRESS_MAX_PROJECTS = 100;

export interface ReadFeatureProgressRequest {
  /** The read instant; a canonical ISO-8601 UTC timestamp. */
  readonly nowIso: string;
  /** The projects to keep; at most `READ_FEATURE_PROGRESS_MAX_PROJECTS` ids. */
  readonly projectIds: readonly string[];
}

export type ReadFeatureProgressResult =
  | { readonly outcome: 'read'; readonly progress: FeatureProgressView }
  | {
      readonly outcome: 'rejected';
      readonly reason: 'invalid-request' | FeatureProgressFailureReason;
    };

export interface ReadFeatureProgressPort {
  readFeatureProgress(request: ReadFeatureProgressRequest): Promise<ReadFeatureProgressResult>;
}

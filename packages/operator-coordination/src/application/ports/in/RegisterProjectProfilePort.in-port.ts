// @generated inbound contract scaffold — refined for step 5.
/**
 * RegisterProjectProfilePort: validate installation references, designated
 * dispatcher, runner capabilities and approved policy without persisting
 * credential values.
 */

import type { ProjectCloneRecord, ProjectProfileRecord } from '../../../domain/coordination-records.js';

export interface RegisterProjectProfileRequest {
  readonly projectId: string;
  readonly displayName: string;
  readonly repository: string;
  readonly designatedDispatcherHost: string;
  readonly policyRevision: string;
  readonly maxConcurrentLanes: number;
  readonly runnerCapabilities: Readonly<Record<string, boolean | string>>;
  /** The `project:capabilities` grant id; required only when `runnerCapabilities` is non-empty. */
  readonly capabilityGrantId?: string;
  readonly nowIso?: string;
  readonly defaultBranch?: string | null;
  /** Free seats may run this project's lanes. Absent means false: set it only for a public repository. */
  readonly allowFreeSeats?: boolean;
  readonly clones?: Readonly<Record<string, ProjectCloneRecord>>;
  readonly gateProcedures?: readonly string[];
  readonly defaultAllowedPathPrefixes?: readonly string[];
}

export type RegisterProjectProfileResult =
  | {
      readonly outcome: 'registered';
      readonly profile: ProjectProfileRecord;
    }
  | {
      readonly outcome: 'rejected';
      readonly reason: string;
    };

export interface RegisterProjectProfilePort {
  registerProjectProfile(
    request: RegisterProjectProfileRequest,
  ): Promise<RegisterProjectProfileResult>;
}

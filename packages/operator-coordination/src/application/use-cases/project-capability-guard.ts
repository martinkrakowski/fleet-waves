/**
 * The owner-grant check for a change of a project profile's `runnerCapabilities`.
 *
 * A registration with a non-empty capability map, and an update that changes
 * the map, each need an approved, signed `project:capabilities` grant bound to
 * the project, to the exact proposed map and to the profile revision the
 * change applies on (`create` for a registration). The check resolves the
 * grant through the existing action-authorization use case; the SHA-256 is
 * injected, so this layer stays free of `node:crypto`. Without a configured
 * guard a capability change is refused.
 */

import {
  PROJECT_CAPABILITIES_ACTION_SCOPE,
  PROJECT_CAPABILITIES_CREATE_MARKER,
  projectCapabilitiesProposalPayload,
} from '../../domain/coordination-records.js';
import type {
  ResolveActionAuthorizationPort,
} from '../ports/in/ResolveActionAuthorizationPort.in-port.js';

export interface ProjectCapabilityChange {
  readonly projectId: string;
  /** The one descriptor-safe snapshot that is also the map the write persists. */
  readonly capabilities: Readonly<Record<string, boolean | string>>;
  /** The stored revision the change applies on, or `create` for a registration. */
  readonly baseRevision: number | typeof PROJECT_CAPABILITIES_CREATE_MARKER;
  readonly grantId: string | undefined;
}

export type ProjectCapabilityGuardResult =
  | { readonly outcome: 'authorized' }
  | { readonly outcome: 'refused'; readonly reason: string };

export type ProjectCapabilityGuard = (change: ProjectCapabilityChange) => Promise<ProjectCapabilityGuardResult>;

export interface ProjectCapabilityGuardDependencies {
  readonly resolveActionAuthorization: ResolveActionAuthorizationPort;
  readonly computeDigest: (payload: string) => string;
}

export const CAPABILITY_GRANT_REFUSAL_PREFIX = 'runnerCapabilities change needs an owner grant';

export function createProjectCapabilityGuard(deps: ProjectCapabilityGuardDependencies): ProjectCapabilityGuard {
  return async (change) => {
    if (change.grantId === undefined || change.grantId.trim() === '') {
      return {
        outcome: 'refused',
        reason: `${CAPABILITY_GRANT_REFUSAL_PREFIX} (${PROJECT_CAPABILITIES_ACTION_SCOPE}); none was supplied`,
      };
    }
    const proposalDigest = deps.computeDigest(
      projectCapabilitiesProposalPayload({
        capabilities: change.capabilities,
        baseRevision: change.baseRevision,
      }),
    );
    const result = await deps.resolveActionAuthorization.resolveActionAuthorization({
      projectId: change.projectId,
      actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
      expectedHeadSha: '',
      authorizationGrantId: change.grantId.trim(),
      proposalDigest,
    });
    if (result.outcome === 'authorized') {
      return { outcome: 'authorized' };
    }
    return {
      outcome: 'refused',
      reason:
        `${CAPABILITY_GRANT_REFUSAL_PREFIX} (${PROJECT_CAPABILITIES_ACTION_SCOPE}): ${result.reason}; ` +
        'a grant covers one exact capability map on one profile revision, and a probe raises the revision',
    };
  };
}

/** True when two capability maps hold the same keys and values, whatever their key order. */
export function sameCapabilities(
  a: Readonly<Record<string, boolean | string>>,
  b: Readonly<Record<string, boolean | string>>,
): boolean {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

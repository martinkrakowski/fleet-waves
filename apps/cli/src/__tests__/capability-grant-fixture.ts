/**
 * Test helper: the owner flow for a `project:capabilities` grant through the
 * production composition. It requests the scoped decision with the runtime's
 * own use case, then writes the owner's signed answer under an ephemeral
 * Ed25519 key that the runtime pins (`ownerPublicKey`). No production key is
 * involved; the key lives in this process only.
 */

import { createHash } from 'node:crypto';

import {
  RegisterProjectProfileUseCase,
  PROJECT_CAPABILITIES_ACTION_SCOPE,
  PROJECT_CAPABILITIES_CREATE_MARKER,
  PROJECT_CAPABILITIES_DIGEST_PREFIX,
  projectCapabilitiesDigestPayload,
  projectCapabilitiesProposalPayload,
} from '@fleet/operator-coordination';
import type { RegisterProjectProfileResult } from '@fleet/operator-coordination';

import type { FleetCliRuntime } from '../composition.js';
import { approvedAnswerFields, writeSignedAnswer, type EphemeralOwnerKey } from './signed-decision-fixture.js';

const sha256 = (payload: string): string => createHash('sha256').update(payload).digest('hex');

export interface CapabilityGrantFixture {
  readonly runtime: FleetCliRuntime;
  readonly stateDir: string;
  readonly ownerKey: EphemeralOwnerKey;
}

/** Requests and signs a grant for one exact map on one base revision; returns the grant id. */
export async function grantCapabilities(
  fixture: CapabilityGrantFixture,
  projectId: string,
  capabilities: Readonly<Record<string, boolean | string>>,
  baseRevision: number | typeof PROJECT_CAPABILITIES_CREATE_MARKER,
): Promise<string> {
  const createdAtIso = new Date().toISOString();
  const proposalDigest = sha256(projectCapabilitiesProposalPayload({ capabilities, baseRevision }));
  const requestId = `${PROJECT_CAPABILITIES_DIGEST_PREFIX}${sha256(
    projectCapabilitiesDigestPayload({ projectId, proposalDigest, createdAtIso }),
  )}`;
  const requested = await fixture.runtime.coordination.requestScopedDecision.execute({
    requestId,
    projectId,
    kind: 'action-decision',
    actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
    expectedHeadSha: null,
    proposalDigest,
    policyRevision: 'pol-capabilities',
    nowIso: createdAtIso,
  } as never);
  if (requested.outcome !== 'requested') {
    throw new Error(`capability grant request was not recorded: ${JSON.stringify(requested)}`);
  }
  const grantId = `grant-${requestId}`;
  writeSignedAnswer(
    fixture.stateDir,
    approvedAnswerFields({
      id: requestId,
      projectId,
      actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
      expectedHeadSha: null,
      decisionRevision: 'dec-capabilities',
      grantId,
    }),
    fixture.ownerKey,
  );
  return grantId;
}

/**
 * Seeds a profile the way an operator's own state write would, for tests whose
 * subject is not the capability grant: the same registration use case over the
 * runtime's own profile repository, with the grant check stood in by a permit.
 * Tests of the grant itself never use this.
 */
export async function seedProfile(
  runtime: FleetCliRuntime,
  request: Record<string, unknown>,
): Promise<RegisterProjectProfileResult> {
  return new RegisterProjectProfileUseCase({
    profileRepo: runtime.coordination.projectProfileRepository,
    capabilityGuard: async () => ({ outcome: 'authorized' }),
  }).execute(request);
}

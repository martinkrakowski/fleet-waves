/**
 * Unavailable and unbound fact-port constants, kept as test doubles. The
 * production bindings are real read-only readers (GhLandPullRequestMetaReadAdapter,
 * conductor-land-receipt.ts, conductor-land-carry.ts, conductor-land-restricted.ts);
 * an unavailable or rejecting port is mapped by the use case to an unknown fact
 * and a refusal. Nothing here reads or writes anything.
 */

import { createHash } from 'node:crypto';

import type {
  LandCarryVerdictPort,
  LandPullRequestMetaPort,
  LandReceiptHeadPort,
} from '@fleet/work-execution';

export const LAND_NO_SOURCE_REASON = 'no-source-on-main';

export const unavailableLandMeta: LandPullRequestMetaPort = {
  read: async () => ({ outcome: 'unavailable', reason: LAND_NO_SOURCE_REASON }),
};

export const unavailableLandReceipt: LandReceiptHeadPort = {
  read: async () => ({ outcome: 'unavailable', reason: LAND_NO_SOURCE_REASON }),
};

export const unavailableLandCarry: LandCarryVerdictPort = {
  read: async () => ({ outcome: 'unavailable', reason: LAND_NO_SOURCE_REASON }),
};

/**
 * A restricted-path reader that always rejects, which the use case reads as
 * `invalid-input`. It never answers an empty list. Test double only: the
 * production reader is conductor-land-restricted.ts.
 */
export const unboundRestrictedPaths = async (): Promise<readonly string[]> => {
  throw new Error('restricted-paths-unbound');
};

/** The 64-hex repository digest the adoption store is keyed by. */
export function landRepositoryDigest(repository: { readonly owner: string; readonly repo: string }): string {
  return createHash('sha256').update(`${repository.owner}/${repository.repo}`).digest('hex');
}

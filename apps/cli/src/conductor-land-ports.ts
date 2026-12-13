/**
 * Stub bindings of the landing fact ports. The meta and receipt-head ports have
 * real read-only bindings (GhLandPullRequestMetaRead, conductor-land-receipt.ts);
 * the carry port and the restricted-path reader still have no source on main, so
 * they answer `unavailable` or reject, which the use case maps to an unknown
 * fact and a refusal. The unavailable constants stay exported as test doubles.
 * Nothing here reads or writes anything.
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
 * No restricted-path reader exists on main and this slice defines no path or
 * key for one: the binding rejects, which the use case reads as `invalid-input`.
 * It never answers an empty list.
 */
export const unboundRestrictedPaths = async (): Promise<readonly string[]> => {
  throw new Error('restricted-paths-unbound');
};

/** The 64-hex repository digest the adoption store is keyed by. */
export function landRepositoryDigest(repository: { readonly owner: string; readonly repo: string }): string {
  return createHash('sha256').update(`${repository.owner}/${repository.repo}`).digest('hex');
}

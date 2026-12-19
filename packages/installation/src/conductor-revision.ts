import { createHash } from 'node:crypto';

import { CONDUCTOR_REAPER_REPAIR_KINDS } from './policy.js';
import type { ResolvedConductorPolicy } from './types.js';

/** Length of a conductor revision: the first 12 hex characters of sha256. */
export const CONDUCTOR_REVISION_LENGTH = 12;

/**
 * The canonical JSON the revision hashes: `enabled`, `stopGraceMinutes`, `premergeMode` (only
 * when `'auto-attest'`, so `'human-gate'` and absent hash identically), then `reaper` with
 * `enabled`, `intervalMinutes`, `graceMinutes`, `staleStopMinutes`, `repairs` (every kind, in
 * CONDUCTOR_REAPER_REPAIR_KINDS order; `park-release` only when it is on), `worktrees` (`retentionHours`, `maxRemovalsPerPass`,
 * `passBudgetSeconds`) and `disk` (`minFreePercent`, `clearFreePercent`), no whitespace. Pass a
 * resolved policy (`resolveConductorPolicy`) so an absent block hashes as the default.
 */
export function canonicalConductorJson(policy: ResolvedConductorPolicy): string {
  const repairs: Record<string, boolean> = {};
  for (const kind of CONDUCTOR_REAPER_REPAIR_KINDS) {
    // GCPARK1d: `park-release` is hashed only when it is on, so every existing installation keeps its revision
    // (the revision names which setting authorised a conductor grant; a default-off key must not change it).
    if (kind === 'park-release' && policy.reaper.repairs[kind] !== true) {
      continue;
    }
    repairs[kind] = policy.reaper.repairs[kind];
  }
  return JSON.stringify({
    enabled: policy.enabled,
    stopGraceMinutes: policy.stopGraceMinutes,
    // PF2: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.phantomRunGraceMinutes === 15 ? {} : { phantomRunGraceMinutes: policy.phantomRunGraceMinutes }),
    // CB42: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.fixNoProgressCapMinutes === 25 ? {} : { fixNoProgressCapMinutes: policy.fixNoProgressCapMinutes }),
    // CB43: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.reviewSeatUnavailableWindowMinutes === 120 ? {} : { reviewSeatUnavailableWindowMinutes: policy.reviewSeatUnavailableWindowMinutes }),
    ...(policy.premergeMode === 'auto-attest' ? { premergeMode: 'auto-attest' } : {}),
    // CB41: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.ciFixRounds === 1 ? {} : { ciFixRounds: policy.ciFixRounds }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.maxSeatParks === 3 ? {} : { maxSeatParks: policy.maxSeatParks }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.waitAttentionHours === 24 ? {} : { waitAttentionHours: policy.waitAttentionHours }),
    // C2: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.workOrders.approvedTtlMinutes === 120 ? {} : { workOrders: { approvedTtlMinutes: policy.workOrders.approvedTtlMinutes } }),
    reaper: {
      enabled: policy.reaper.enabled,
      intervalMinutes: policy.reaper.intervalMinutes,
      graceMinutes: policy.reaper.graceMinutes,
      staleStopMinutes: policy.reaper.staleStopMinutes,
      repairs,
      worktrees: {
        retentionHours: policy.reaper.worktrees.retentionHours,
        maxRemovalsPerPass: policy.reaper.worktrees.maxRemovalsPerPass,
        passBudgetSeconds: policy.reaper.worktrees.passBudgetSeconds,
      },
      disk: {
        minFreePercent: policy.reaper.disk.minFreePercent,
        clearFreePercent: policy.reaper.disk.clearFreePercent,
      },
    },
  });
}

/**
 * First 12 hex characters of sha256 over `canonicalConductorJson(policy)`.
 *
 * The revision names which conductor setting authorised a policy grant for `push-and-open-pr` or
 * `push-to-pr` (`decisionRevision: policy:conductor@<rev>`, AM3a), so a change of the setting can
 * cancel outstanding conductor grants (auto-merge plan A7 applied to the conductor); it is
 * unrelated to the work order's `policyRevision`.
 */
export function conductorRevision(policy: ResolvedConductorPolicy): string {
  return createHash('sha256')
    .update(canonicalConductorJson(policy))
    .digest('hex')
    .slice(0, CONDUCTOR_REVISION_LENGTH);
}

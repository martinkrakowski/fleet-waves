import { createHash } from 'node:crypto';

import {
  CONDUCTOR_REAPER_REPAIR_KINDS,
  DEFAULT_CONDUCTOR_AUTO_LAND_CLASSES,
  DEFAULT_CONDUCTOR_ESCALATION_COST_CAP_USD,
  DEFAULT_CONDUCTOR_ESCALATION_TRIAGE,
  DEFAULT_CONDUCTOR_POLICY,
} from './policy.js';
import type { ResolvedConductorPolicy } from './types.js';

/** Length of a conductor revision: the first 12 hex characters of sha256. */
export const CONDUCTOR_REVISION_LENGTH = 12;

/** Orders two class names by code unit, so the hash never depends on the order they were listed in. */
function byCodeUnit(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function canonicalOrchestratorTick(policy: ResolvedConductorPolicy): Record<string, unknown> {
  const tick = policy.orchestratorTick;
  const scratch: Record<string, { host: string; cloneDir: string }> = {};
  const opencode = tick.scratch.opencode;
  if (opencode !== undefined) {
    scratch.opencode = { host: opencode.host, cloneDir: opencode.cloneDir };
  }
  const agy = tick.scratch.agy;
  if (agy !== undefined) {
    scratch.agy = { host: agy.host, cloneDir: agy.cloneDir };
  }
  return {
    mode: tick.mode,
    actEnabled: tick.actEnabled,
    everyPasses: tick.everyPasses,
    chain: [...tick.chain],
    caps: {
      dispatch: tick.caps.dispatch,
      stop: tick.caps.stop,
      resume: tick.caps.resume,
      close: tick.caps.close,
      ack: tick.caps.ack,
      escalate: tick.caps.escalate,
    },
    timeoutMinutes: tick.timeoutMinutes,
    keepDays: tick.keepDays,
    scratch,
    // Hashed only when set, so an installation without the key keeps its revision.
    ...(tick.operatorDir === null ? {} : { operatorDir: tick.operatorDir }),
  };
}

function hasNonDefaultOrchestratorTick(policy: ResolvedConductorPolicy): boolean {
  return (
    JSON.stringify(canonicalOrchestratorTick(policy)) !==
    JSON.stringify(canonicalOrchestratorTick(DEFAULT_CONDUCTOR_POLICY))
  );
}

/**
 * The canonical JSON the revision hashes: `enabled`, `stopGraceMinutes`, `premergeMode` (only
 * when `'auto-attest'`, so `'human-gate'` and absent hash identically), any non-default escalation
 * policy keys, then `reaper` with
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
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.codeReviewBesideBriefCheck ? { codeReviewBesideBriefCheck: true } : {}),
    ...(policy.premergeMode === 'auto-attest' ? { premergeMode: 'auto-attest' } : {}),
    // Hashed only when they differ from their defaults, so existing installations keep their revision.
    ...(policy.escalationTriage === DEFAULT_CONDUCTOR_ESCALATION_TRIAGE
      ? {}
      : { escalationTriage: policy.escalationTriage }),
    ...(policy.escalationCostCapUsd === DEFAULT_CONDUCTOR_ESCALATION_COST_CAP_USD
      ? {}
      : { escalationCostCapUsd: policy.escalationCostCapUsd }),
    ...(policy.autoLandClasses.length === DEFAULT_CONDUCTOR_AUTO_LAND_CLASSES.length
      ? {}
      : { autoLandClasses: [...policy.autoLandClasses].sort(byCodeUnit) }),
    // CB41: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.ciFixRounds === 1 ? {} : { ciFixRounds: policy.ciFixRounds }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.slowSuites === 'ci' ? { slowSuites: 'ci' } : {}),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.reviewFixRounds.tier1 === 2 && policy.reviewFixRounds.tier2 === 2
      ? {}
      : { reviewFixRounds: { tier1: policy.reviewFixRounds.tier1, tier2: policy.reviewFixRounds.tier2 } }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.maxSeatParks === 3 ? {} : { maxSeatParks: policy.maxSeatParks }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.waitAttentionHours === 24 ? {} : { waitAttentionHours: policy.waitAttentionHours }),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.gateSequence ? { gateSequence: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.detachedReviews ? { detachedReviews: true } : {}),
    // C2: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.workOrders.approvedTtlMinutes === 120 ? {} : { workOrders: { approvedTtlMinutes: policy.workOrders.approvedTtlMinutes } }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(hasNonDefaultOrchestratorTick(policy) ? { orchestratorTick: canonicalOrchestratorTick(policy) } : {}),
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

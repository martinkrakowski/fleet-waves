import { createHash } from 'node:crypto';

import {
  CONDUCTOR_REAPER_REPAIR_KINDS,
  DEFAULT_CONDUCTOR_POLICY,
} from './policy.js';
import type { ResolvedConductorPolicy } from './types.js';

/** Length of a conductor revision: the first 12 hex characters of sha256. */
export const CONDUCTOR_REVISION_LENGTH = 12;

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

function canonicalRepairs(policy: ResolvedConductorPolicy): Record<string, boolean> {
  const repairs: Record<string, boolean> = {};
  for (const kind of CONDUCTOR_REAPER_REPAIR_KINDS) {
    // GCPARK1d: `park-release` is hashed only when it is on, so every existing installation keeps its revision
    // (the revision names which setting authorised a conductor grant; a default-off key must not change it).
    if (kind === 'park-release' && policy.reaper.repairs[kind] !== true) {
      continue;
    }
    repairs[kind] = policy.reaper.repairs[kind];
  }
  return repairs;
}

function canonicalGraceOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // PF2: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.phantomRunGraceMinutes === 15 ? {} : { phantomRunGraceMinutes: policy.phantomRunGraceMinutes }),
    // CB42: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.fixNoProgressCapMinutes === 25 ? {} : { fixNoProgressCapMinutes: policy.fixNoProgressCapMinutes }),
    // CB43: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.reviewSeatUnavailableWindowMinutes === 120 ? {} : { reviewSeatUnavailableWindowMinutes: policy.reviewSeatUnavailableWindowMinutes }),
  };
}

function canonicalToggleOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.codeReviewBesideBriefCheck ? { codeReviewBesideBriefCheck: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision. A change of the switch changes the
    // revision and so cancels open conductor grants, as every hashed switch does.
    ...(policy.convergingReviews ? { convergingReviews: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.testsOnlyFixRound ? { testsOnlyFixRound: true } : {}),
    ...(policy.premergeMode === 'auto-attest' ? { premergeMode: 'auto-attest' } : {}),
  };
}

function canonicalRoundOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // CB41: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.ciFixRounds === 1 ? {} : { ciFixRounds: policy.ciFixRounds }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.slowSuites === 'ci' ? { slowSuites: 'ci' } : {}),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.reviewFixRounds.tier1 === 2 && policy.reviewFixRounds.tier2 === 2
      ? {}
      : { reviewFixRounds: { tier1: policy.reviewFixRounds.tier1, tier2: policy.reviewFixRounds.tier2 } }),
  };
}

function canonicalLimitOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.maxSeatParks === 3 ? {} : { maxSeatParks: policy.maxSeatParks }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.waitAttentionHours === 24 ? {} : { waitAttentionHours: policy.waitAttentionHours }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.maxDiffLines === 1500 ? {} : { maxDiffLines: policy.maxDiffLines }),
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.maxDiffFiles === 30 ? {} : { maxDiffFiles: policy.maxDiffFiles }),
  };
}

function canonicalSwitchOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.gateSequence ? { gateSequence: true } : {}),
    ...(policy.attestAllowOldQualityFindings ? { attestAllowOldQualityFindings: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.detachedReviews ? { detachedReviews: true } : {}),
    // F4w: hashed only when it is on, so existing installations keep their revision.
    ...(policy.reviewQueueCap ? { reviewQueueCap: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.ciRerunFailedOnce ? { ciRerunFailedOnce: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.salvageResume ? { salvageResume: true } : {}),
    // Hashed only when it is on, so existing installations keep their revision.
    ...(policy.mergeOwnerItems ? { mergeOwnerItems: true } : {}),
  };
}

function canonicalWorkOrderOptions(policy: ResolvedConductorPolicy): Record<string, unknown> {
  return {
    // Hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.laneRepository === 'own' ? { laneRepository: 'own' } : {}),
    // C2: hashed only when it differs from the default, so existing installations keep their revision.
    ...(policy.workOrders.approvedTtlMinutes === 120 ? {} : { workOrders: { approvedTtlMinutes: policy.workOrders.approvedTtlMinutes } }),
  };
}

function canonicalWatchLogsOption(policy: ResolvedConductorPolicy): Record<string, unknown> {
  // Hashed only when the watch log switch is on, so existing installations keep their revision.
  return policy.watchLogs?.enabled ? { watchLogs: true } : {};
}

function canonicalAutoStartOption(policy: ResolvedConductorPolicy): Record<string, unknown> {
  // Hashed only when it is on, so existing installations keep their revision.
  if (!policy.autoStart.enabled) {
    return {};
  }
  return {
    autoStart: {
      enabled: policy.autoStart.enabled,
      maxPerPass: policy.autoStart.maxPerPass,
      staleAfterDays: policy.autoStart.staleAfterDays,
    },
  };
}

function canonicalOrchestratorTickOption(policy: ResolvedConductorPolicy): Record<string, unknown> {
  // Hashed only when it differs from the default, so existing installations keep their revision.
  return hasNonDefaultOrchestratorTick(policy) ? { orchestratorTick: canonicalOrchestratorTick(policy) } : {};
}

/**
 * The canonical JSON the revision hashes: `enabled`, `stopGraceMinutes`, `premergeMode` (only
 * when `'auto-attest'`, so `'human-gate'` and absent hash identically), `autoStart` (only when it
 * is on, with `enabled`, `maxPerPass` and `staleAfterDays`), `watchLogs` (only when it is on), then `reaper` with
 * `enabled`, `intervalMinutes`, `graceMinutes`, `staleStopMinutes`, `repairs` (every kind, in
 * CONDUCTOR_REAPER_REPAIR_KINDS order; `park-release` only when it is on), `worktrees` (`retentionHours`, `maxRemovalsPerPass`,
 * `passBudgetSeconds`) and `disk` (`minFreePercent`, `clearFreePercent`), no whitespace. Pass a
 * resolved policy (`resolveConductorPolicy`) so an absent block hashes as the default.
 */
export function canonicalConductorJson(policy: ResolvedConductorPolicy): string {
  return JSON.stringify({
    enabled: policy.enabled,
    stopGraceMinutes: policy.stopGraceMinutes,
    ...canonicalGraceOptions(policy),
    ...canonicalToggleOptions(policy),
    ...canonicalRoundOptions(policy),
    ...canonicalLimitOptions(policy),
    ...canonicalSwitchOptions(policy),
    ...canonicalWorkOrderOptions(policy),
    ...canonicalWatchLogsOption(policy),
    ...canonicalAutoStartOption(policy),
    ...canonicalOrchestratorTickOption(policy),
    reaper: {
      enabled: policy.reaper.enabled,
      intervalMinutes: policy.reaper.intervalMinutes,
      graceMinutes: policy.reaper.graceMinutes,
      staleStopMinutes: policy.reaper.staleStopMinutes,
      repairs: canonicalRepairs(policy),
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

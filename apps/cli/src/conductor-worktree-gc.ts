/**
 * Worktree garbage collection for the conductor (H18).
 *
 * Lane worktrees carry `node_modules`, so a finished lane's worktree must not
 * outlive its run. The removal logic already lives in two use cases that do
 * their own git, activity and artifact checks: `ReapLaneWorktreesUseCase`
 * (the clean worktree of every terminal run; the branch `fleet/<runId>` is kept,
 * so no commit is lost) and `ReapZombiesUseCase` (worktrees of a registered
 * clone that no live run owns, past the policy's retention, on the opt-in
 * `merged-worktree` repair). This module only decides WHEN they run and
 * reports one summary: a time gate for the driver and one `sweep` shared by the
 * driver and `conductor worktrees gc`.
 *
 * Nothing here touches a filesystem or a host; every call goes through the
 * runtime's ports. A failure is returned in the summary, never thrown, so the
 * driver pass is never blocked by it and the next sweep retries.
 */

import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';

import type { ResolvedConductorReaperPolicy } from '@fleet/installation';
import { LANE_RUN_ID_PATTERN, LANE_RUN_TERMINAL_STATES, type OwnLaneOrphans, type ReaperPolicy } from '@fleet/work-execution';
import type { FleetCliRuntime } from './composition.js';
import {
  sweepExtraRoots,
  type ExtraRootForge,
  type ExtraRootHost,
  type ExtraRootRecords,
  type ExtraRootsSummary,
} from './conductor-extra-root-gc.js';
import { createExtraRootHost } from './conductor-extra-root-host.js';
import { FileLockTimeoutError } from './file-store.js';
import { RELEASE_HEARTBEAT_MS, RELEASE_LEASE_MS, startLeaseHeartbeat } from './conductor-lease-heartbeat.js';
import {
  WORKTREE_GC_MAX_MEMO_ENTRIES,
  WorktreeGcStateUnreadableError,
  type RefusedWorktreeHistoryEntry,
  type WorktreeGcSchedule,
  type WorktreeGcScheduleStore,
} from './conductor-worktree-gc-state.js';

/** How often the driver sweeps when nothing finished (one hour). */
export const WORKTREE_GC_INTERVAL_MS = 60 * 60 * 1000;
/** The earliest a sweep may follow another when a run just reached a terminal state. */
export const WORKTREE_GC_TERMINAL_SPACING_MS = 10 * 60 * 1000;
/** The earliest a capped or failed sweep is retried. */
export const WORKTREE_GC_RETRY_MS = 10 * 60 * 1000;
/** No lease is longer than this (the longest taken is 15 minutes), so a stored end further away is not a real one. */
export const WORKTREE_GC_MAX_LEASE_MS = 60 * 60 * 1000;
/** Most removals one driver-scheduled sweep performs; the rest wait for the next. */
export const WORKTREE_GC_MAX_REMOVALS = 20;
/** The longest a sweep may run: past it no new project or removal batch starts, and the driver stops waiting. */
export const WORKTREE_GC_DEADLINE_MS = 45_000;
/** Most gate-job directories one driver-scheduled sweep removes (they are small; the bound keeps the host call short). */
export const GATE_JOB_GC_MAX_REMOVALS = 200;
/**
 * Most gate-job directories one `worktrees gc` command removes, over all hosts (the most a sweep takes). It is shared
 * evenly between the hosts, and each host pass also ends by itself at half its call budget, whichever comes first.
 */
export const GATE_JOB_GC_COMMAND_MAX_REMOVALS = 5_000;
/**
 * The hosts whose clones the automatic orphan pass scans: the lane host only. Runs recorded on the retired midnight
 * host are never judged here (only the manual `worktrees orphans` command reaches that clone).
 */
export const ORPHAN_SWEEP_HOST_NAMES: readonly string[] = ['solstice'];

/** A refusal that has lasted longer than this raises one owner attention item (seven days). */
export const WORKTREE_GC_ALERT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A history entry not refused again for this long is dropped (48 hours). */
export const WORKTREE_GC_REFUSED_HISTORY_PRUNE_MS = 48 * 60 * 60 * 1000;
/** The refusal codes that raise an owner item: the ones the owner has to look at. */
export const WORKTREE_GC_ALERT_CODES: ReadonlySet<string> = new Set(['dirty', 'branch-mismatch', 'unknown']);
/** Most attention attempts one sweep makes. */
export const WORKTREE_GC_MAX_ATTENTION_ITEMS = 20;
/** The attention item kind raised for a long-refused worktree. */
export const WORKTREE_GC_ATTENTION_KIND = 'worktree-gc-refused';
/** The one attention item per project that counts its finished runs whose folder is still there after 24 hours. */
export const WORKTREE_GC_OVERDUE_ATTENTION_KIND = 'worktree-gc-overdue';
/** The one attention item per project for lane repositories that no record names, so no pass may remove them. */
export const WORKTREE_GC_UNRECORDED_ATTENTION_KIND = 'worktree-gc-unrecorded';
/** The earliest that item is raised again. */
export const WORKTREE_GC_UNRECORDED_EVERY_MS = 24 * 60 * 60 * 1000;
const ATTENTION_SUMMARY_MAX_CODE_POINTS = 1024;
const ATTENTION_COMMAND = 'conductor reap --worktrees --force-unsealed';

/** One run's refusal outcome of a sweep: ids and codes only, never a path. */
export interface WorktreeGcRefusalOutcome {
  readonly runId: string;
  readonly reason: string;
}

/** A finished run whose folder is still registered 24 hours after it ended: ids and a code only, never a path. */
export interface WorktreeGcOverdueRun extends WorktreeGcRefusalOutcome {
  readonly projectId: string;
}

/** What the orphan pass found of lane repositories: counts, codes and project ids only. */
export interface WorktreeGcOwnLanes {
  readonly folders: number;
  readonly basesReleased: number;
  readonly staleReceives: number;
  /** By project: how many folders and kept base commits have no record that matches, so they stay for a person. */
  readonly unrecorded: Readonly<Record<string, number>>;
  readonly problems: Readonly<Record<string, number>>;
}

/** The summary of one sweep: counts and codes only, never a path. */
export interface WorktreeGcSummary {
  readonly dryRun: boolean;
  readonly runWorktrees:
    | {
        readonly outcome: 'reaped';
        readonly removed: number;
        readonly alreadyRemoved: number;
        readonly refused: number;
        readonly skipped: number;
        readonly journalFailed: number;
        /** True when the removal bound stopped the scan: more may remain. */
        readonly capped: boolean;
        /** Null when the scan reached the end of the run list; otherwise the last run id evaluated (the next scan resumes after it). */
        readonly nextCursor?: string | null;
        /** Refusals by typed reason code: counts only. */
        readonly refusedByCode?: Readonly<Record<string, number>>;
        /**
         * Why runs were skipped, by typed reason code: counts only. Runs passed over because the refused-run memo
         * named them are NOT in here (they are never evaluated); they are `memoSkipped`.
         */
        readonly skippedByReason?: Readonly<Record<string, number>>;
        /** Runs the scan passed over because an earlier sweep's refusal is still memoised (WORKTREE_GC_REFUSED_MEMO_MS). */
        readonly memoSkipped?: number;
      }
    | { readonly outcome: 'refused' | 'unknown'; readonly reason: string };
  /** The reaper's report of idle worktrees no live run owns; null when the reaper is off. */
  readonly idleWorktrees: {
    readonly projects: number;
    readonly reported: number;
    readonly repaired: number;
    readonly unknown: number;
    /** Set when it stopped before the last project. */
    readonly stopped?: 'deadline' | 'lease-lost';
    /**
     * Why the pass could not decide, by closed reason code: counts only, never a path, a branch or a host.
     * Absent when the pass had no unknown at all; its counts add up to `unknown`.
     */
    readonly unknownByCode?: Readonly<Record<string, number>>;
  } | WorktreeGcSkippedPass | null;
  /**
   * The orphan pass: registered worktrees no run, live attempt or reservation owns (the same classification and
   * safety checks as `conductor worktrees orphans`). `skipped` says why it did not start; `null` when the reaper is
   * off or it is not configured. Counts only, never a path.
   */
  readonly orphanWorktrees?: {
    readonly outcome: 'completed';
    readonly registered: number;
    readonly liveReferenced: number;
    readonly eligible: number;
    readonly removed: number;
    readonly refused: number;
    readonly unknown: number;
    readonly capped: boolean;
    /** Lane folders that are repositories of their own; absent while no record names one. */
    readonly own?: WorktreeGcOwnLanes;
  } | { readonly outcome: 'unknown'; readonly reason: string } | WorktreeGcSkippedPass | null;
  /**
   * The extra-root pass (`policy.conductor.reaper.worktrees.extraRoots`): clean entries of merged, closed or pushed
   * work under the configured roots. `skipped` when the time or the lease ran out first; `null` when this sweep does not run it.
   * Counts and codes only; a dry run also lists the directory names that would be removed.
   */
  readonly extraRoots?: ExtraRootsSummary | WorktreeGcSkippedPass | null;
  /**
   * GCPARK1d: the parked-run release pass, run only when `policy.conductor.reaper.repairs['park-release']` is on
   * (default off). Counts by outcome; a release whose worktree was removed but whose fact could not be journalled
   * is listed (run id, pushed branch, saved patch path) so the owner can recover it. `skipped` when the time or the lease ran out first.
   */
  readonly parkedRelease?: {
    readonly outcome: 'completed';
    readonly released: number;
    readonly refused: number;
    readonly skipped: number;
    readonly journalFailed: number;
    readonly journalFailedRuns: readonly { readonly runId: string; readonly branchName: string | null; readonly patchPath: string | null }[];
    /** Why worktrees were kept, by reason code: counts only. */
    readonly refusedByCode?: Readonly<Record<string, number>>;
  } | { readonly outcome: 'refused' | 'unknown'; readonly reason: string } | WorktreeGcSkippedPass | null;
  /** What the lane archives hold over every lane host that answered; absent when the lane archive is off. */
  readonly laneArchives?: { readonly archives: number; readonly bytes: number; readonly hostsUnknown: number } | WorktreeGcSkippedPass;
  /**
   * The detached gate-job directory sweep: counts only. `skipped` when it was due and did not start; `null` when this
   * sweep does not run it; `unknown` carries a code. A dry run counts what it would remove.
   */
  readonly gateJobs:
    | {
        readonly outcome: 'swept';
        readonly removed: number;
        readonly keptLive: number;
        readonly keptYoung: number;
        readonly keptNoExit: number;
        readonly refused: number;
        readonly hostsFailed: number;
        readonly cursorUnsaved: number;
        readonly capped: boolean;
      }
    | { readonly outcome: 'unknown'; readonly reason: string }
    | WorktreeGcSkippedPass
    | null;
  /** True when this sweep wants an early retry (capped, refused or failed). */
  readonly retrySoon: boolean;
  /** The runs this sweep's terminal pass refused (kept), for the next sweep to skip. */
  readonly refusedRunIds: readonly string[];
  /** Live reaped sweeps only: the refusals whose code is one the owner has to look at (run ids and codes). */
  readonly refusedOutcomes?: readonly WorktreeGcRefusalOutcome[];
  /** Live reaped sweeps only: the refusals an owner attention item was raised for in this sweep. */
  readonly alertedRefusals?: readonly WorktreeGcRefusalOutcome[];
  /**
   * The finished runs of this sweep whose folder is still there 24 hours after they ended, each with why it was kept;
   * a run an earlier sweep refused is in here with that sweep's reason. Absent when there are none.
   */
  readonly overdue?: readonly WorktreeGcOverdueRun[];
  /** True when the sweep was given an invalid `nowIso`: its empty refusal arrays are not a clean sweep. */
  readonly invalidNowIso?: true;
}

/** The reaper policy the sweep hands `reapZombies`; a dry run turns every repair off. */
export function reaperPolicyForSweep(
  policy: ResolvedConductorReaperPolicy,
  dryRun: boolean,
): ReaperPolicy {
  return {
    graceMinutes: policy.graceMinutes,
    staleStopMinutes: policy.staleStopMinutes,
    // Only the worktree repair belongs to a worktree sweep; no other repair kind runs from here.
    repairs: dryRun || !policy.repairs['merged-worktree'] ? {} : { 'merged-worktree': true },
    minFreePercent: policy.disk.minFreePercent,
    clearFreePercent: policy.disk.clearFreePercent,
    retentionHours: policy.worktrees.retentionHours,
    maxRemovalsPerPass: policy.worktrees.maxRemovalsPerPass,
    passBudgetSeconds: policy.worktrees.passBudgetSeconds,
  };
}

/**
 * A pass that was due but did not start: the time or the removal bound was used up, the sweep's lease was gone, or
 * the terminal-run pass had not finished.
 */
export interface WorktreeGcSkippedPass {
  readonly outcome: 'skipped';
  readonly reason: 'deadline' | 'lease-lost' | 'bound' | 'reap-unfinished';
}

export interface WorktreeGcInput {
  readonly runtime: FleetCliRuntime;
  readonly reaper: ResolvedConductorReaperPolicy;
  readonly nowIso: string;
  readonly dryRun: boolean;
  /** Absent: unbounded (the operator command). Global across both passes. */
  readonly maxRemovals?: number;
  /** Runs the previous sweep refused: skipped so they cannot starve the backlog. */
  readonly skipRunIds?: readonly string[];
  /** Registers an outbound call that may outlive its timeout, so the gate waits for it. */
  readonly hold?: (underlying: Promise<unknown>) => void;
  /** Extends the sweep's lease before each removal batch; false (lease gone) stops all removals. */
  readonly renew?: () => Promise<boolean>;
  /**
   * Extends the sweep's lease to `leaseMs` from now. The parked-run release needs more than a removal batch (it
   * pushes, saves and removes), so it claims the longer lease through this before it starts; without it, or when it
   * answers false, the release does not run.
   */
  readonly renewFor?: (leaseMs: number) => Promise<boolean>;
  /** How often the release pass renews its lease; tests only (production: 5 minutes). */
  readonly releaseHeartbeatMs?: number;
  /** The gate-job removal bound of a bounded sweep; absent: the driver's `GATE_JOB_GC_MAX_REMOVALS`. */
  readonly gateJobMaxRemovals?: number;
  /**
   * Run the gate-job sweep before the worktree passes, so that slow ones cannot take its turn. The `gc` command sets
   * it; the driver's sweep keeps the gate jobs last.
   */
  readonly gateJobsFirst?: boolean;
  /** Skip the gate-job directory sweep (a later batch of a command that has already run it). */
  readonly skipGateJobs?: boolean;
  /** True for every batch after the first of a manual sweep: the release and extra-root passes run once per command. */
  readonly skipParkedRelease?: boolean;
  /** True for every batch of a manual sweep: the extra-root pass runs once, in the final batch with a fresh deadline. */
  readonly skipExtraRoots?: boolean;
  /**
   * True for the driver's own sweep while the lane archive is on: archiving parked lanes takes seconds each, so it is
   * left to the hourly job and never lengthens a pass.
   */
  readonly leaveParked?: boolean;
  /** The extra-root pass's host (git, /proc, filesystem); tests only; production uses the real one. */
  readonly extraRootHost?: ExtraRootHost;
  /** Epoch ms after which no new project or removal batch starts; absent: no limit. */
  readonly deadlineAtMs?: number;
  /** Resume the terminal-run scan after this run id (the previous sweep's `nextCursor`); absent starts from the beginning. */
  readonly cursor?: string | null;
  /** Read just before the first removal: anything but `clear` removes nothing. Absent: no halt check (operator commands). */
  readonly checkHalt?: () => Promise<'clear' | 'halted' | 'halt-unreadable'>;
  /** The persisted refusal history: a refusal older than the alert age raises one owner item. */
  readonly refusedHistory?: Readonly<Record<string, RefusedWorktreeHistoryEntry>>;
}

/** The share of a bounded sweep's remaining time held back for the idle-worktree pass. */
export const WORKTREE_GC_IDLE_RESERVE_FRACTION = 0.3;
/** A bounded sweep stops starting runs this long before its deadline, so it can report and persist. */
export const WORKTREE_GC_PRE_DEADLINE_MS = 5_000;

/** Count refusals by reason code; an unexpected code shape is counted as `other`. */
function countRefusals(entries: readonly { readonly reason: string }[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const code = /^[A-Za-z0-9 _:-]{1,48}$/.test(entry.reason) ? entry.reason : 'other';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

/** The first code that carries something, or the fallback: a closed reason code, never an empty one. */
function firstCode(fallback: string, ...codes: readonly (string | undefined)[]): string {
  for (const code of codes) {
    if (code !== undefined && code !== '') {
      return code;
    }
  }
  return fallback;
}

/** True when a pass result shows any run entering or repairing into a terminal state. */
export function passReachedTerminal(
  runs: readonly {
    readonly outcome: string;
    readonly steps?: readonly { readonly outcome: string; readonly state?: string }[];
  }[],
): boolean {
  return runs.some(
    (run) =>
      run.outcome === 'advanced' &&
      (run.steps ?? []).some(
        (step) =>
          (step.outcome === 'entered' || step.outcome === 'repaired') &&
          step.state !== undefined &&
          (LANE_RUN_TERMINAL_STATES as readonly string[]).includes(step.state),
      ),
  );
}

/** The runs a pass result shows entering `merged`: the ones whose final clean-up this pass starts. */
export function mergedRunIdsOf(
  runs: readonly {
    readonly runId: string;
    readonly outcome: string;
    readonly steps?: readonly { readonly outcome: string; readonly state?: string }[];
  }[],
): readonly string[] {
  return runs
    .filter(
      (run) =>
        LANE_RUN_ID_PATTERN.test(run.runId) &&
        run.outcome === 'advanced' &&
        (run.steps ?? []).some((step) => (step.outcome === 'entered' || step.outcome === 'repaired') && step.state === 'merged'),
    )
    .map((run) => run.runId);
}

/** No further merged run is cleaned up this long after the phase began. */
export const MERGED_CLEANUP_START_WINDOW_MS = 10_000;
/** The longest a pass waits for the phase, whatever a host does. */
export const MERGED_CLEANUP_MAX_WAIT_MS = 30_000;
/** The lease the phase holds: longer than the calls of one removal can take, so nothing else touches the folder meanwhile. */
export const MERGED_CLEANUP_LEASE_MS = 4 * 60_000;

/** One line of the phase: counts and codes. `left` runs were not reached, or not answered in time; the hourly job has them. */
export interface MergedCleanupSummary {
  readonly merged: number;
  readonly removed: number;
  readonly left: number;
  readonly refusedByCode?: Readonly<Record<string, number>>;
  /** Why the phase did not start, or stopped. */
  readonly stopped?: 'lease' | 'halted' | 'halt-unreadable' | 'window' | 'timeout';
}

/**
 * The final clean-up of the runs this pass saw merge: one at a time, under the worktree lease, through the same reap
 * as the hourly job, so every check is the same. It begins after the pass has saved its results, and the pass waits for
 * it (the process ends with the pass, and would cut it off) but never longer than `MERGED_CLEANUP_MAX_WAIT_MS`.
 * Whatever it leaves, the hourly job does. Never throws.
 */
export async function cleanUpMergedRuns(input: {
  readonly runtime: FleetCliRuntime;
  readonly gate: WorktreeGcGate;
  readonly runIds: readonly string[];
  readonly nowIso: () => string;
  readonly checkHalt: () => Promise<'clear' | 'halted' | 'halt-unreadable'>;
}): Promise<MergedCleanupSummary> {
  const { runtime, gate, runIds, nowIso, checkHalt } = input;
  const startedAtMs = Date.now();
  const refused: { readonly reason: string }[] = [];
  let removed = 0;
  let stopped: MergedCleanupSummary['stopped'];
  const work = async (): Promise<void> => {
    const status = await withTimeout(checkHalt(), WORKTREE_GC_CALL_TIMEOUT_MS).catch(() => 'halt-unreadable' as const);
    if (status !== 'clear') {
      stopped = status;
      return;
    }
    for (const runId of runIds) {
      if (Date.now() - startedAtMs >= MERGED_CLEANUP_START_WINDOW_MS) {
        stopped = 'window';
        return;
      }
      if (!(await gate.renew(Date.parse(nowIso()), MERGED_CLEANUP_LEASE_MS))) {
        stopped = 'lease';
        return;
      }
      const result = await runtime.conductor.reapLaneWorktrees.reapLaneWorktrees({
        dryRun: false, nowIso: nowIso(), archiveUncollected: true, recordCleanup: true, runIds: [runId],
      });
      if (result.outcome === 'reaped') {
        removed += result.removed.length + result.alreadyRemoved.length;
        refused.push(...result.refused, ...result.skipped);
      } else {
        refused.push(result);
      }
    }
  };
  try {
    const ran = await withTimeout(gate.runExclusive(Date.parse(nowIso()), MERGED_CLEANUP_LEASE_MS, work), MERGED_CLEANUP_MAX_WAIT_MS);
    if (!ran) {
      stopped = 'lease';
    }
  } catch (error) {
    if (sweepErrorCode(error) === 'timeout') {
      stopped = 'timeout';
    } else {
      refused.push({ reason: `threw:${sweepErrorCode(error)}` });
    }
  }
  return {
    merged: runIds.length,
    removed,
    left: runIds.length - removed,
    ...(refused.length > 0 ? { refusedByCode: countRefusals(refused) } : {}),
    ...(stopped !== undefined ? { stopped } : {}),
  };
}

/** The longest one outbound store call may take before the sweep treats it as unknown. */
export const WORKTREE_GC_CALL_TIMEOUT_MS = 15_000;
/** How long a refused run is skipped by later sweeps before it is looked at again. */
export const WORKTREE_GC_REFUSED_MEMO_MS = 6 * 60 * 60 * 1000;

/**
 * A copy of a persisted refused memo whose every expiry is capped at one memo window from `nowMs`, so
 * a corrupt or hostile state file cannot park a run for longer than a sweep would. A shorter expiry is
 * never lengthened; an unreadable entry, an unsafe key or an entry past the cap is dropped.
 */
export function clampRefusedMemo(memo: Readonly<Record<string, number>> | undefined, nowMs: number): Record<string, number> {
  const ceiling = nowMs + WORKTREE_GC_REFUSED_MEMO_MS;
  const clamped: Record<string, number> = {};
  if (memo === undefined) {
    return clamped;
  }
  let count = 0;
  for (const [runId, expiry] of Object.entries(memo)) {
    if (count >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
      break;
    }
    if (runId === '__proto__' || runId === 'constructor' || runId === 'prototype' || !Number.isFinite(expiry)) {
      continue;
    }
    clamped[runId] = Math.min(expiry, ceiling);
    count += 1;
  }
  return clamped;
}

/** The call's answer, or a rejection when it runs past `ms` (the call itself is not cancelled). */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  hold?: (underlying: Promise<unknown>) => void,
): Promise<T> {
  // The timeout stops WAITING only; the caller's gate keeps its in-flight
  // guard until the underlying call really settles.
  hold?.(promise);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('worktree gc call timed out')), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** A short code for what threw: the call timeout, or the error's name; never its message. */
export function sweepErrorCode(error: unknown): string {
  if (error instanceof Error) {
    return error.message === 'worktree gc call timed out' ? 'timeout' : error.name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'error';
  }
  return 'non-error';
}

/** One sweep: terminal runs first, then the idle-worktree report/repair. Never throws. */
export async function sweepWorktrees(input: WorktreeGcInput): Promise<WorktreeGcSummary> {
  const { runtime, reaper, nowIso, dryRun } = input;
  const nowIsoInvalid = Number.isNaN(Date.parse(nowIso));
  let runWorktrees: WorktreeGcSummary['runWorktrees'];
  let capped = false;
  let refusedRunIds: readonly string[] = [];
  let refusedOutcomes: readonly WorktreeGcRefusalOutcome[] | undefined;
  let overdue: readonly WorktreeGcOverdueRun[] = [];
  if (input.renew !== undefined && !(await input.renew())) {
    return { dryRun, runWorktrees: { outcome: 'unknown', reason: 'lease-lost' }, idleWorktrees: null, orphanWorktrees: null, gateJobs: null, retrySoon: true, refusedRunIds: [] };
  }
  if (input.checkHalt !== undefined) {
    const checkHalt = input.checkHalt;
    let status: 'clear' | 'halted' | 'halt-unreadable';
    try {
      status = await withTimeout(checkHalt(), WORKTREE_GC_CALL_TIMEOUT_MS, input.hold);
    } catch {
      status = 'halt-unreadable';
    }
    if (status !== 'clear') {
      return {
        dryRun,
        runWorktrees: { outcome: status === 'halted' ? 'refused' : 'unknown', reason: status },
        idleWorktrees: null,
        orphanWorktrees: null,
        gateJobs: null,
        retrySoon: status === 'halt-unreadable',
        refusedRunIds: [],
      };
    }
  }
  // The gate-job directories: a separate, bounded call that never shares the worktree removal bound. Only with the
  // reaper enabled (it is the opt-in for removals that reach hosts): a disabled installation, and every composition
  // that never configured one, makes no host call from this sweep.
  const gateJobsPass = async (): Promise<WorktreeGcSummary['gateJobs']> => {
    if (!reaper.enabled || input.skipGateJobs === true) {
      return null;
    }
    return (
      (await skippedPass(input)) ??
      sweepGateJobDirs(runtime, reaper, dryRun, input.maxRemovals === undefined ? 1000 : (input.gateJobMaxRemovals ?? GATE_JOB_GC_MAX_REMOVALS), input.hold, input.renew)
    );
  };
  let gateJobs: WorktreeGcSummary['gateJobs'] = null;
  if (input.gateJobsFirst === true) {
    gateJobs = await gateJobsPass();
    // The host calls take time: the worktree removals start only while the lease is still this sweep's.
    if (gateJobs !== null && input.renew !== undefined && !(await input.renew())) {
      return { dryRun, runWorktrees: { outcome: 'unknown', reason: 'lease-lost' }, idleWorktrees: null, orphanWorktrees: null, gateJobs, retrySoon: true, refusedRunIds: [] };
    }
  }
  // The idle pass gets its own share of a bounded sweep, so a long run backlog
  // can never leave it with no time at all.
  const runDeadlineAtMs =
    input.deadlineAtMs !== undefined && reaper.enabled
      ? input.deadlineAtMs - Math.floor(Math.max(0, input.deadlineAtMs - Date.now()) * WORKTREE_GC_IDLE_RESERVE_FRACTION)
      : input.deadlineAtMs;
  try {
    const result = await withTimeout(runtime.conductor.reapLaneWorktrees.reapLaneWorktrees({
      dryRun,
      nowIso,
      archiveUncollected: true,
      ...(input.maxRemovals !== undefined ? { maxRemovals: input.maxRemovals } : {}),
      ...(runDeadlineAtMs !== undefined ? { deadlineAtMs: runDeadlineAtMs } : {}),
      ...(input.skipRunIds !== undefined && input.skipRunIds.length > 0 ? { skipRunIds: input.skipRunIds } : {}),
      ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
    }),
      runDeadlineAtMs === undefined
        ? WORKTREE_GC_CALL_TIMEOUT_MS * 240
        : Math.max(1_000, runDeadlineAtMs - Date.now() + WORKTREE_GC_CALL_TIMEOUT_MS),
      input.hold,
    );
    if (result.outcome === 'reaped') {
      capped = input.maxRemovals !== undefined && result.removed.length >= input.maxRemovals;
      refusedRunIds = result.refused.map((entry) => entry.runId);
      overdue = nowIsoInvalid ? [] : (result.overdue ?? []).slice(0, WORKTREE_GC_MAX_MEMO_ENTRIES).map((entry) => ({
        ...entry,
        reason: entry.reason === 'remembered-refusal' ? rememberedReason(input.refusedHistory, entry.runId) : entry.reason,
      }));
      if (!dryRun) {
        refusedOutcomes = nowIsoInvalid ? [] : result.refused
          .filter((entry) => WORKTREE_GC_ALERT_CODES.has(entry.reason) || entry.reason.startsWith('unknown:'))
          .slice(0, WORKTREE_GC_MAX_MEMO_ENTRIES)
          .map((entry) => ({ runId: entry.runId, reason: entry.reason }));
      }
      runWorktrees = {
        outcome: 'reaped',
        removed: result.removed.length,
        alreadyRemoved: result.alreadyRemoved.length,
        refused: result.refused.length,
        skipped: result.skipped.length,
        journalFailed: result.journalFailed.length,
        capped,
        nextCursor: typeof result.nextCursor === 'string' ? result.nextCursor : null,
        refusedByCode: countRefusals(result.refused),
        skippedByReason: countRefusals(result.skipped),
        memoSkipped: typeof result.memoSkipped === 'number' ? result.memoSkipped : 0,
      };
    } else {
      runWorktrees = { outcome: result.outcome, reason: result.reason };
    }
  } catch (error) {
    // GC1: the cause is kept as a code (never the message text, which may carry a path).
    runWorktrees = { outcome: 'unknown', reason: `sweep-threw:${sweepErrorCode(error)}` };
  }

  let idleWorktrees: WorktreeGcSummary['idleWorktrees'] = null;
  const removedSoFar = runWorktrees.outcome === 'reaped' ? runWorktrees.removed : 0;
  const remaining =
    input.maxRemovals === undefined ? undefined : Math.max(0, input.maxRemovals - removedSoFar);
  // The terminal reap may still be running (it timed out): no later pass may touch the same worktrees.
  const reapUnfinished = runWorktrees.outcome === 'unknown' && runWorktrees.reason.startsWith('sweep-threw');
  if (reaper.enabled && reapUnfinished) {
    idleWorktrees = skip('reap-unfinished');
  } else if (reaper.enabled && (remaining === undefined || remaining > 0)) {
    const idle = await sweepIdleWorktrees(runtime, reaper, nowIso, dryRun, remaining, input.deadlineAtMs, input.hold, input.renew);
    idleWorktrees = idle;
    if (remaining !== undefined && (idle.repaired + (dryRun ? idle.reported : 0)) >= remaining) {
      capped = true;
    }
  } else if (reaper.enabled) {
    // The bound was spent by the terminal-run pass: the idle pass waits for the next sweep.
    idleWorktrees = skip('bound');
    capped = true;
  }
  // The orphan pass: worktrees no run owns, under the same removal bound as the passes above.
  let orphanWorktrees: NonNullable<WorktreeGcSummary['orphanWorktrees']> | null = null;
  const removedByIdle = idleRan(idleWorktrees)?.repaired ?? 0;
  const orphanRemaining = remaining === undefined ? undefined : Math.max(0, remaining - removedByIdle);
  if (reaper.enabled && reapUnfinished) {
    orphanWorktrees = skip('reap-unfinished');
  } else if (reaper.enabled && orphanRemaining !== undefined && orphanRemaining === 0) {
    orphanWorktrees = skip('bound');
    capped = true;
  } else if (reaper.enabled) {
    orphanWorktrees =
      (await skippedPass(input)) ??
      (await sweepOrphanWorktrees(runtime, nowIso, dryRun, orphanRemaining, input.deadlineAtMs, input.hold, input.renew));
    if (orphanWorktrees !== null && orphanWorktrees.outcome === 'completed' && orphanWorktrees.capped) {
      capped = true;
    }
  }
  // The opt-in extra roots: worktrees outside the conductor pool, removed only when every guard holds.
  let extraRoots: ExtraRootsSummary | WorktreeGcSkippedPass | null = null;
  const extraConfigured = reaper.worktrees.extraRoots ?? [];
  if (reaper.enabled && extraConfigured.length > 0 && input.skipExtraRoots !== true) {
    const skipped = reapUnfinished ? skip('reap-unfinished') : await skippedPass(input);
    const spent = removedSoFar + removedByIdle + (orphanWorktrees?.outcome === 'completed' ? orphanWorktrees.removed : 0);
    const bound = input.maxRemovals === undefined ? undefined : Math.max(0, input.maxRemovals - spent);
    if (skipped !== null) {
      extraRoots = skipped;
    } else if (bound === undefined || bound > 0) {
      extraRoots = await sweepExtraRootsPass(input, bound);
      if (extraRoots.outcome === 'completed' && extraRoots.capped) {
        capped = true;
      }
    } else {
      extraRoots = skip('bound');
      capped = true;
    }
  }
  // GCPARK1d: release the worktrees of long-parked runs, only when the opt-in repair is on.
  let parkedRelease: NonNullable<WorktreeGcSummary['parkedRelease']> | null = null;
  if (
    reaper.enabled &&
    reaper.repairs['park-release'] === true &&
    input.skipParkedRelease !== true &&
    input.leaveParked !== true
  ) {
    parkedRelease = (reapUnfinished ? skip('reap-unfinished') : await skippedPass(input)) ?? (await sweepParkedRelease(runtime, nowIso, dryRun, input.hold, input.renewFor, input.releaseHeartbeatMs ?? RELEASE_HEARTBEAT_MS, reaper.archive.lanes?.parkedMinutes));
  }
  // Read-only, and last of the passes that touch the archive, so the hourly result shows what this sweep added.
  const laneArchives =
    input.skipParkedRelease === true || input.leaveParked === true || runtime.conductor.laneArchiveUsage === undefined
      ? undefined
      : input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs
        ? skip('deadline')
        : await readLaneArchives(runtime, input.hold);
  if (input.gateJobsFirst !== true) {
    gateJobs = await gateJobsPass();
  }
  // Owner attention comes last, after every removal pass, and stops at the sweep's deadline.
  let alertedRefusals: readonly WorktreeGcRefusalOutcome[] | undefined;
  if (refusedOutcomes !== undefined) {
    alertedRefusals = await raiseRefusalAttention(input, refusedOutcomes);
  }
  const retrySoon =
    capped ||
    (gateJobs !== null && gateJobs.outcome === 'swept' && gateJobs.capped) ||
    (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) ||
    runWorktrees.outcome !== 'reaped' ||
    runWorktrees.journalFailed > 0 ||
    // The scan stopped early (budget or bound): more runs are waiting after the cursor.
    (runWorktrees.nextCursor !== undefined && runWorktrees.nextCursor !== null) ||
    (idleRan(idleWorktrees)?.unknown ?? 0) > 0 ||
    (orphanWorktrees !== null && orphanWorktrees.outcome === 'unknown') ||
    (extraRoots !== null && extraRoots.outcome === 'unknown') ||
    parkedReleaseNeedsRetry(parkedRelease);
  return {
    dryRun,
    runWorktrees,
    idleWorktrees,
    orphanWorktrees,
    gateJobs,
    ...(extraRoots === null ? {} : { extraRoots }),
    ...(parkedRelease === null ? {} : { parkedRelease }),
    ...(laneArchives === undefined ? {} : { laneArchives }),
    retrySoon,
    refusedRunIds,
    ...(refusedOutcomes !== undefined ? { refusedOutcomes, alertedRefusals: alertedRefusals ?? [] } : {}),
    ...(overdue.length > 0 ? { overdue } : {}),
    ...(nowIsoInvalid ? { invalidNowIso: true as const } : {}),
  };
}

const skip = (reason: WorktreeGcSkippedPass['reason']): WorktreeGcSkippedPass => ({ outcome: 'skipped', reason });

/** Null when a later pass may start now; otherwise what to report in its place. */
async function skippedPass(input: WorktreeGcInput): Promise<WorktreeGcSkippedPass | null> {
  if (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) {
    return skip('deadline');
  }
  return input.renew === undefined || (await input.renew()) ? null : skip('lease-lost');
}

/** A later batch's answer for one pass, never letting `skipped` or nothing replace what an earlier batch did. */
function laterPass<T extends { readonly outcome?: string }>(earlier: T | null | undefined, later: T | null | undefined): T | null {
  const ran = (pass: T | null | undefined): pass is T => pass !== null && pass !== undefined && pass.outcome !== 'skipped';
  return ran(later) ? later : ran(earlier) ? earlier : (later ?? earlier ?? null);
}

/** Why an earlier sweep refused a run this sweep passed over, or `remembered-refusal` when the history does not say. */
function rememberedReason(history: WorktreeGcInput['refusedHistory'], runId: string): string {
  return history !== undefined && Object.hasOwn(history, runId) ? (history[runId]?.reason ?? 'remembered-refusal') : 'remembered-refusal';
}

/** The refusals a sweep's history keeps: the alert codes, and every refusal of an overdue run, so a later sweep that passes over it can still say why. */
function outcomesToRemember(summary: WorktreeGcSummary): readonly WorktreeGcRefusalOutcome[] {
  const refused = new Set(summary.refusedRunIds);
  const overdue = (summary.overdue ?? []).filter((entry) => refused.has(entry.runId)).map(({ runId, reason }) => ({ runId, reason }));
  return mergeOutcomes(overdue, summary.refusedOutcomes);
}

/** The one-line text of a project's overdue item: the count, then the reasons, most frequent first. */
export function overdueAttentionSummary(entries: readonly WorktreeGcOverdueRun[]): string {
  const reasons = Object.entries(countRefusals(entries))
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([reason, count]) => `${reason} ${String(count)}`);
  const text = `${String(entries.length)} finished runs still have a worktree folder more than 24 hours after they ended (${reasons.join(', ')}); list them with: conductor worktrees gc --dry-run`;
  return [...text].slice(0, ATTENTION_SUMMARY_MAX_CODE_POINTS).join('');
}

/**
 * Raise (or refresh) one owner item per project that has overdue folders, never one per run. Called once at the end
 * of the hourly job, when the counts are complete. Never throws; a failure is retried by the next hourly job.
 */
async function raiseOverdueAttention(runtime: FleetCliRuntime, overdue: readonly WorktreeGcOverdueRun[]): Promise<void> {
  const attention = (runtime as { readonly coordination?: { readonly recordAttentionItem?: AttentionDeps['attention'] } }).coordination?.recordAttentionItem;
  if (attention?.recordAttentionItem === undefined) {
    return;
  }
  const byProject = new Map<string, WorktreeGcOverdueRun[]>();
  for (const entry of overdue) {
    byProject.set(entry.projectId, [...(byProject.get(entry.projectId) ?? []), entry]);
  }
  for (const [projectId, entries] of [...byProject].slice(0, WORKTREE_GC_MAX_ATTENTION_ITEMS)) {
    try {
      await withTimeout(
        attention.recordAttentionItem(
          {
            projectId,
            kind: WORKTREE_GC_OVERDUE_ATTENTION_KIND,
            subject: { kind: 'project', ref: projectId },
            workOrderId: null,
            summary: overdueAttentionSummary(entries),
          },
          'conductor',
        ),
        WORKTREE_GC_CALL_TIMEOUT_MS,
      );
    } catch {
      // the next hourly job raises it again
    }
  }
}

/**
 * One item per project for the lane repositories that stay because no record matches them, raised at most once a day
 * and not by every job. Never throws; a failure is retried by the next hourly job.
 */
async function raiseUnrecordedAttention(
  { runtime, nowIso, shouldStop }: Pick<Parameters<typeof sweepInBatches>[0], 'runtime' | 'nowIso' | 'shouldStop'>,
  orphans: WorktreeGcSummary['orphanWorktrees'],
): Promise<void> {
  if (orphans?.outcome !== 'completed' || orphans.own === undefined || shouldStop?.() === true) {
    return;
  }
  const nowMs = Date.parse(nowIso());
  const { listAttentionItems, recordAttentionItem } = runtime.coordination;
  const kind = WORKTREE_GC_UNRECORDED_ATTENTION_KIND;
  for (const [projectId, count] of Object.entries(orphans.own.unrecorded).slice(0, WORKTREE_GC_MAX_ATTENTION_ITEMS)) {
    try {
      const { items } = await withTimeout(listAttentionItems.listAttentionItems({ projectId, kind }), WORKTREE_GC_CALL_TIMEOUT_MS);
      if (items.some(({ item }) => nowMs - Date.parse(item.lastRaisedAtIso) < WORKTREE_GC_UNRECORDED_EVERY_MS)) {
        continue;
      }
      const summary = `${String(count)} lane repositories or their base commits have no record that matches, so nothing removes them; list them with: conductor worktrees orphans`;
      const subject = { kind: 'project', ref: projectId };
      await withTimeout(
        recordAttentionItem.recordAttentionItem({ projectId, kind, subject, workOrderId: null, summary }, 'conductor'),
        WORKTREE_GC_CALL_TIMEOUT_MS,
      );
    } catch {
      // the next hourly job tries again
    }
  }
}

interface AttentionDeps {
  readonly laneRuns?: { readonly get?: (runId: string) => Promise<{ readonly workOrderId: string; readonly attemptIds: readonly string[] } | null> };
  readonly workOrders?: { readonly findWorkOrderById?: (id: string) => Promise<{ readonly projectId: string } | null> };
  readonly attempts?: { readonly findAttemptById?: (id: string) => Promise<{ readonly worktreePath?: string | null } | null> };
  readonly attention?: { readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<{ readonly outcome?: string } | undefined> };
}

/** Strip control characters and collapse them to one space. */
function singleLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
}

/** The attention summary: one line within the domain limit; the path is shortened first, the command is kept. */
export function refusalAttentionSummary(runId: string, reason: string, path: string | null): string {
  const build = (shown: string): string =>
    `Worktree gc keeps refusing the worktree of run ${runId} (${reason}); path ${shown}; owner review; after cleaning: ${ATTENTION_COMMAND}`;
  const cleanPath = path === null ? '' : singleLine(path);
  let shown = cleanPath === '' ? 'unknown' : cleanPath;
  let text = build(shown);
  const points = [...shown];
  while ([...text].length > ATTENTION_SUMMARY_MAX_CODE_POINTS && points.length > 1) {
    points.splice(Math.max(1, points.length - Math.max(1, [...text].length - ATTENTION_SUMMARY_MAX_CODE_POINTS)));
    shown = points.join('');
    text = build(shown);
  }
  return text;
}

/**
 * Raise one owner attention item per run refused for longer than the alert age, under the sweep's deadline.
 * Returns the refusals an item was recorded for. Never throws; a failed or refused attempt marks nothing.
 */
async function raiseRefusalAttention(
  input: WorktreeGcInput,
  outcomes: readonly WorktreeGcRefusalOutcome[],
): Promise<readonly WorktreeGcRefusalOutcome[]> {
  const nowMs = Date.parse(input.nowIso);
  if (Number.isNaN(nowMs)) {
    return [];
  }
  const deps: AttentionDeps = {
    laneRuns: (input.runtime.conductor as { readonly laneRunRepository?: AttentionDeps['laneRuns'] }).laneRunRepository,
    workOrders: (input.runtime as { readonly execution?: { readonly workOrderRepository?: AttentionDeps['workOrders'] } }).execution?.workOrderRepository,
    attempts: (input.runtime as { readonly execution?: { readonly attemptRepository?: AttentionDeps['attempts'] } }).execution?.attemptRepository,
    attention: (input.runtime as { readonly coordination?: { readonly recordAttentionItem?: AttentionDeps['attention'] } }).coordination?.recordAttentionItem,
  };
  const call = async <T>(promise: Promise<T>): Promise<T> => await withTimeout(promise, WORKTREE_GC_CALL_TIMEOUT_MS, input.hold);
  const raised: WorktreeGcRefusalOutcome[] = [];
  let attempts = 0;
  for (const entry of outcomes) {
    if (attempts >= WORKTREE_GC_MAX_ATTENTION_ITEMS) {
      break;
    }
    if (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) {
      break;
    }
    const history = input.refusedHistory?.[entry.runId];
    if (
      !Object.hasOwn(input.refusedHistory ?? {}, entry.runId) ||
      history === undefined ||
      nowMs - history.firstRefusedAtMs <= WORKTREE_GC_ALERT_AGE_MS ||
      history.alertedReason === entry.reason
    ) {
      continue;
    }
    attempts += 1;
    try {
      const run = deps.laneRuns?.get === undefined ? null : await call(deps.laneRuns.get(entry.runId));
      if (run === null || deps.workOrders?.findWorkOrderById === undefined) {
        continue;
      }
      const workOrder = await call(deps.workOrders.findWorkOrderById(run.workOrderId));
      if (workOrder === null || deps.attention?.recordAttentionItem === undefined) {
        continue;
      }
      const lastAttemptId = run.attemptIds[run.attemptIds.length - 1];
      if (deps.attempts?.findAttemptById === undefined) {
        continue; // no attempt port: the worktree path cannot be looked up, so nothing is raised
      }
      let path: string | null = null;
      if (lastAttemptId !== undefined) {
        try {
          const attempt = await call(deps.attempts.findAttemptById(lastAttemptId));
          path = typeof attempt?.worktreePath === 'string' ? attempt.worktreePath : null;
        } catch {
          path = null;
        }
      }
      const result = await call(
        deps.attention.recordAttentionItem(
          {
            projectId: workOrder.projectId,
            kind: WORKTREE_GC_ATTENTION_KIND,
            subject: { kind: 'run', ref: entry.runId },
            workOrderId: run.workOrderId,
            summary: refusalAttentionSummary(entry.runId, singleLine(entry.reason), path),
          },
          'conductor',
        ),
      );
      if (result?.outcome === 'raised' || result?.outcome === 'refreshed' || result?.outcome === 'reopened') {
        raised.push({ runId: entry.runId, reason: entry.reason });
      }
    } catch {
      // a failed attempt marks nothing; later runs are still tried
    }
  }
  return raised;
}

/**
 * Most runs one sweep releases, parked runs it examines, and how long it keeps starting new ones. The lease is not
 * sized for a run: the pass extends it to 15 minutes before it starts and renews it every 5 minutes while the use
 * case runs (`startLeaseHeartbeat`), so a run of any length keeps the schedule; a failed renewal asks the use case to
 * stop. The driver's own lease is 60 s, which is why the pass extends it first and never runs without that.
 */
export const PARKED_RELEASE_MAX_PER_SWEEP = 1;
export const PARKED_RELEASE_MAX_EXAMINED = 16;
/**
 * The same two bounds with the lane archive on, when only the hourly job releases. A released run stays parked and is
 * examined again every time, so a small bound would soon be used up by runs that have nothing left to release.
 */
export const PARKED_ARCHIVE_MAX_PER_SWEEP = 8;
export const PARKED_ARCHIVE_MAX_EXAMINED = 256;
export const PARKED_RELEASE_START_WINDOW_MS = 5 * 60_000;
/** The longest the sweep waits for the use case (it keeps running past this and the gate holds it): two hours. */
export const PARKED_RELEASE_MAX_WAIT_MS = 2 * 60 * 60_000;

/**
 * GCPARK1d: one release pass over the parked runs past the grace. A dry run reports candidates and releases
 * nothing and needs no lease. Counts only, plus the three facts a `journal-failed` recovery needs. Never throws.
 */
async function sweepParkedRelease(
  runtime: FleetCliRuntime,
  nowIso: string,
  dryRun: boolean,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
  renewFor: ((leaseMs: number) => Promise<boolean>) | undefined,
  heartbeatMs: number,
  /** The policy's wait when the lane archive is on; undefined when it is off. */
  graceMinutes: number | undefined,
): Promise<NonNullable<WorktreeGcSummary['parkedRelease']> | null> {
  const port = (runtime.conductor as {
    readonly releaseParkedWorktrees?: { readonly releaseParkedWorktrees?: unknown; readonly requestStop?: () => void };
  }).releaseParkedWorktrees;
  if (port === undefined || typeof port.releaseParkedWorktrees !== 'function') {
    return null;
  }
  try {
    if (!dryRun && (renewFor === undefined || !(await renewFor(RELEASE_LEASE_MS)))) {
      return { outcome: 'unknown', reason: 'lease-unavailable' };
    }
    const heartbeat =
      dryRun || renewFor === undefined
        ? null
        : startLeaseHeartbeat({
            renew: renewFor,
            leaseMs: RELEASE_LEASE_MS,
            everyMs: heartbeatMs,
            onLost: () => port.requestStop?.(),
          });
    const running = runtime.conductor.releaseParkedWorktrees.releaseParkedWorktrees({
      dryRun,
      nowIso,
      ...(graceMinutes === undefined
        ? { maxReleases: PARKED_RELEASE_MAX_PER_SWEEP, maxExamined: PARKED_RELEASE_MAX_EXAMINED }
        : { maxReleases: PARKED_ARCHIVE_MAX_PER_SWEEP, maxExamined: PARKED_ARCHIVE_MAX_EXAMINED, graceMinutes }),
      deadlineAtMs: Date.now() + PARKED_RELEASE_START_WINDOW_MS,
    });
    // The heartbeat lasts as long as the use case runs, even when the sweep stops waiting for it.
    void running.then(
      () => heartbeat?.stop(),
      () => heartbeat?.stop(),
    );
    const result = await withTimeout(running, PARKED_RELEASE_MAX_WAIT_MS, hold);
    if (result.outcome !== 'completed') {
      return { outcome: result.outcome, reason: result.reason };
    }
    const failed = result.refused.filter((entry) => entry.reason === 'journal-failed');
    return {
      outcome: 'completed',
      released: result.released.length,
      refused: result.refused.length,
      skipped: result.skipped.length,
      journalFailed: failed.length,
      journalFailedRuns: failed.slice(0, 8).map((entry) => ({
        runId: entry.runId,
        branchName: entry.branchName ?? null,
        patchPath: entry.patchPath ?? null,
      })),
      ...(result.refused.length > 0 ? { refusedByCode: countRefusals(result.refused) } : {}),
    };
  } catch (error) {
    return { outcome: 'unknown', reason: `release-threw:${sweepErrorCode(error)}` };
  }
}

/** The size of the lane archives, summed over the lane hosts; undefined when the archive is off. Never throws. */
async function readLaneArchives(
  runtime: FleetCliRuntime,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
): Promise<WorktreeGcSummary['laneArchives']> {
  const read = runtime.conductor.laneArchiveUsage;
  if (read === undefined) {
    return undefined;
  }
  const hosts = await withTimeout(read(), WORKTREE_GC_CALL_TIMEOUT_MS * 2, hold).catch(() => null);
  let archives = 0;
  let bytes = 0;
  let hostsUnknown = hosts === null ? 1 : 0;
  for (const host of hosts ?? []) {
    if (host.outcome === 'measured') {
      archives += host.archives;
      bytes += host.bytes;
    } else {
      hostsUnknown += 1;
    }
  }
  return { archives, bytes, hostsUnknown };
}

/** The counts of a pass over lane repositories. */
function ownLanesOf(own: OwnLaneOrphans): WorktreeGcOwnLanes {
  const unrecorded = new Map<string, number>();
  const kept = own.basesKept.filter(({ reason }) => reason === 'no-record');
  for (const { projectId } of [...own.folders.filter(({ state }) => state === 'no-record' || state === 'no-base'), ...kept]) {
    unrecorded.set(projectId, (unrecorded.get(projectId) ?? 0) + 1);
  }
  return {
    folders: own.folders.length,
    basesReleased: own.basesReleased,
    staleReceives: own.staleReceives,
    unrecorded: Object.fromEntries(unrecorded),
    problems: countRefusals([...own.problems.map((reason) => ({ reason })), ...own.basesKept.filter(({ reason }) => reason !== 'no-record')]),
  };
}

async function sweepOrphanWorktrees(
  runtime: FleetCliRuntime,
  nowIso: string,
  dryRun: boolean,
  maxRemovals: number | undefined,
  deadlineAtMs: number | undefined,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
  renew?: () => Promise<boolean>,
): Promise<NonNullable<WorktreeGcSummary['orphanWorktrees']> | null> {
  const port = (runtime.conductor as { readonly reapOrphanWorktrees?: { readonly reapOrphanWorktrees?: unknown } }).reapOrphanWorktrees;
  if (port === undefined || typeof port.reapOrphanWorktrees !== 'function') {
    return null;
  }
  try {
    const result = await withTimeout(
      runtime.conductor.reapOrphanWorktrees.reapOrphanWorktrees({
        dryRun,
        nowIso,
        hostNames: ORPHAN_SWEEP_HOST_NAMES,
        // The use case bounds a pass to 1..1000 removals; a spent bound never reaches here.
        ...(maxRemovals !== undefined ? { maxRemovals: Math.min(1000, Math.max(1, maxRemovals)) } : {}),
        ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
        ...(renew !== undefined ? { renew } : {}),
      }),
      deadlineAtMs === undefined ? WORKTREE_GC_CALL_TIMEOUT_MS * 240 : Math.max(1_000, deadlineAtMs - Date.now() + WORKTREE_GC_CALL_TIMEOUT_MS * 6),
      hold,
    );
    if (result.outcome !== 'completed') {
      return { outcome: 'unknown', reason: result.reason };
    }
    return {
      outcome: 'completed',
      registered: result.counts.registered,
      liveReferenced: result.counts.liveReferenced,
      eligible: result.counts.eligible,
      removed: result.counts.removed,
      refused: result.counts.refused,
      unknown: result.counts.unknown,
      capped: result.capped,
      ...(result.own === undefined ? {} : { own: ownLanesOf(result.own) }),
    };
  } catch (error) {
    return { outcome: 'unknown', reason: `sweep-threw:${sweepErrorCode(error)}` };
  }
}

/** Reads what the conductor records, then runs the extra-root sweep. Never throws. */
async function sweepExtraRootsPass(input: WorktreeGcInput, maxRemovals: number | undefined): Promise<ExtraRootsSummary> {
  const { runtime } = input;
  const reaperRoots = input.reaper.worktrees.extraRoots ?? [];
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(nowMs)) {
    // An invalid timestamp would make every idle check pass: nothing is swept.
    return { outcome: 'unknown', reason: 'invalid-now' };
  }
  try {
    const records = await withTimeout(readExtraRootRecords(runtime), WORKTREE_GC_CALL_TIMEOUT_MS * 4, input.hold).catch(() => null);
    const hosts = runtime.installation !== undefined && 'hosts' in runtime.installation ? (runtime.installation.hosts ?? {}) : {};
    const poolRoots = Object.values(hosts).map((host) => host.worktreeRoot);
    const forge = (runtime.execution as { readonly forgeRead?: ExtraRootForge } | undefined)?.forgeRead;
    return await sweepExtraRoots({
      roots: reaperRoots,
      homeDir: homedir(),
      poolRoots,
      records,
      host: input.extraRootHost ?? createExtraRootHost(),
      ...(forge !== undefined && typeof forge.readPullRequest === 'function' ? { forge } : {}),
      nowMs,
      dryRun: input.dryRun,
      ...(maxRemovals !== undefined ? { maxRemovals } : {}),
      ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
      ...(input.renew !== undefined ? { renew: input.renew } : {}),
    });
  } catch (error) {
    return { outcome: 'unknown', reason: `sweep-threw:${sweepErrorCode(error)}` };
  }
}

/** Every worktree path and run id the conductor records; null when any read fails (nothing is then removed). */
async function readExtraRootRecords(runtime: FleetCliRuntime): Promise<ExtraRootRecords | null> {
  const runs = (runtime.conductor as { readonly laneRunRepository?: { readonly list?: () => Promise<readonly { readonly runId: string }[]> } }).laneRunRepository;
  const attempts = (runtime.execution as { readonly attemptRepository?: { readonly listAllAttempts?: () => Promise<readonly { readonly worktreePath?: string | null }[]> } } | undefined)?.attemptRepository;
  const journal = (runtime.execution as { readonly executionJournal?: { readonly listActiveReservations?: () => Promise<readonly { readonly worktreePath?: string | null }[]> } } | undefined)?.executionJournal;
  if (typeof runs?.list !== 'function' || typeof attempts?.listAllAttempts !== 'function' || typeof journal?.listActiveReservations !== 'function') {
    return null;
  }
  const paths = new Set<string>();
  const runIds = new Set<string>();
  for (const run of await runs.list()) {
    runIds.add(run.runId);
  }
  for (const attempt of await attempts.listAllAttempts()) {
    if (typeof attempt.worktreePath === 'string' && attempt.worktreePath !== '') {
      paths.add(attempt.worktreePath.replace(/\/+$/, ''));
    }
  }
  for (const reservation of await journal.listActiveReservations()) {
    if (typeof reservation.worktreePath === 'string' && reservation.worktreePath !== '') {
      paths.add(reservation.worktreePath.replace(/\/+$/, ''));
    }
  }
  return { paths, runIds };
}

async function sweepGateJobDirs(
  runtime: FleetCliRuntime,
  reaper: ResolvedConductorReaperPolicy,
  dryRun: boolean,
  maxRemovals: number,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
  renew?: () => Promise<boolean>,
): Promise<NonNullable<WorktreeGcSummary['gateJobs']>> {
  try {
    const result = await withTimeout(
      runtime.conductor.sweepGateJobs.sweep({
        retentionDays: reaper.worktrees.gateJobRetentionDays,
        maxRemovals,
        dryRun,
        timeoutMs: WORKTREE_GC_CALL_TIMEOUT_MS,
        ...(renew === undefined ? {} : { keepGoing: renew }),
      }),
      WORKTREE_GC_CALL_TIMEOUT_MS * 6,
      hold,
    );
    if (result.outcome !== 'swept') {
      return { outcome: 'unknown', reason: result.reason };
    }
    return {
      outcome: 'swept',
      removed: result.removed,
      keptLive: result.keptLive,
      keptYoung: result.keptYoung,
      keptNoExit: result.keptNoExit,
      refused: result.refused,
      hostsFailed: result.hostsFailed,
      cursorUnsaved: result.cursorUnsaved,
      capped: result.capped,
    };
  } catch (error) {
    return { outcome: 'unknown', reason: `sweep-threw:${sweepErrorCode(error)}` };
  }
}

/**
 * One project's reaper pass: what it reported, what it repaired, and the closed reason codes of what it could not
 * decide (one per unknown). A pass that did not complete reports nothing it did not prove.
 */
async function sweepIdleProject(
  runtime: FleetCliRuntime,
  profile: { readonly projectId: string },
  nowIso: string,
  policy: ReaperPolicy,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
): Promise<{
  readonly reported: number;
  readonly repaired: number;
  readonly reasons: readonly { readonly reason: string }[];
}> {
  try {
    const result = await withTimeout(
      runtime.conductor.reapZombies.reapZombies({
        projectId: profile.projectId,
        nowIso,
        policy,
      }),
      Math.max(1_000, (policy.passBudgetSeconds ?? 120) * 1000 + WORKTREE_GC_CALL_TIMEOUT_MS),
      hold,
    );
    if (result.outcome !== 'completed') {
      return { reported: 0, repaired: 0, reasons: [{ reason: firstCode(`reap-${result.outcome}`, result.reason) }] };
    }
    return {
      reported: result.worktrees.filter((w) => w.report === 'merged-worktree').length,
      repaired: result.repairs.filter((r) => r.kind === 'merged-worktree' && r.outcome === 'completed').length,
      reasons: result.unknown.map((entry) => ({ reason: firstCode('unknown', entry.reason) })),
    };
  } catch (error) {
    return { reported: 0, repaired: 0, reasons: [{ reason: `reap-threw:${sweepErrorCode(error)}` }] };
  }
}

async function sweepIdleWorktrees(
  runtime: FleetCliRuntime,
  reaper: ResolvedConductorReaperPolicy,
  nowIso: string,
  dryRun: boolean,
  remaining: number | undefined,
  deadlineAtMs: number | undefined,
  hold: ((underlying: Promise<unknown>) => void) | undefined,
  renew?: () => Promise<boolean>,
): Promise<NonNullable<ReturnType<typeof idleRan>>> {
  const totals: { projects: number; reported: number; repaired: number; unknown: number; stopped?: 'deadline' | 'lease-lost'; unknownByCode?: Readonly<Record<string, number>> } = { projects: 0, reported: 0, repaired: 0, unknown: 0 };
  // One closed reason code per unknown count: a code only, never a path, a branch or a host.
  const unknownReasons: { reason: string }[] = [];
  const countUnknown = (reason: string): void => {
    totals.unknown += 1;
    unknownReasons.push({ reason });
  };
  let profiles: readonly { readonly projectId: string }[] = [];
  try {
    const listed = await withTimeout(
      runtime.coordination.listProjectProfiles.listProjectProfiles({ status: 'active' }),
      WORKTREE_GC_CALL_TIMEOUT_MS,
      hold,
    );
    if (listed.outcome === 'listed') {
      profiles = listed.profiles;
    } else {
      countUnknown(firstCode('list-profiles-refused', listed.reason));
    }
  } catch (error) {
    countUnknown(`list-profiles-threw:${sweepErrorCode(error)}`);
  }
  const basePolicy = reaperPolicyForSweep(reaper, dryRun);
  for (const profile of profiles) {
    let left = remaining === undefined ? undefined : remaining - totals.repaired - (dryRun ? totals.reported : 0);
    if (left !== undefined && left <= 0) {
      break;
    }
    if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
      countUnknown('deadline');
      totals.stopped = 'deadline';
      break;
    }
    if (renew !== undefined && !(await renew())) {
      countUnknown('lease-lost');
      totals.stopped = 'lease-lost';
      break;
    }
    // The global bound and the remaining time cap this project's reaper pass.
    const policy: ReaperPolicy = {
      ...basePolicy,
      ...(left !== undefined
        ? { maxRemovalsPerPass: Math.min(reaper.worktrees.maxRemovalsPerPass, left) }
        : {}),
      ...(deadlineAtMs !== undefined
        ? {
            passBudgetSeconds: Math.max(
              1,
              Math.min(reaper.worktrees.passBudgetSeconds, Math.floor((deadlineAtMs - Date.now()) / 1000)),
            ),
          }
        : {}),
    };
    left = undefined;
    totals.projects += 1;
    const project = await sweepIdleProject(runtime, profile, nowIso, policy, hold);
    totals.reported += project.reported;
    totals.repaired += project.repaired;
    for (const reason of project.reasons) {
      countUnknown(reason.reason);
    }
  }
  if (totals.unknown > 0) {
    totals.unknownByCode = countRefusals(unknownReasons);
  }
  return totals;
}

/** True for a lease the schedule can hold and a later claim honours to its end. */
function storableLease(nowMs: number, leaseMs: number): boolean {
  return Number.isFinite(nowMs) && leaseMs <= WORKTREE_GC_MAX_LEASE_MS;
}

/**
 * The driver's time gate. `due` answers whether a sweep should start now;
 * `run` performs it at most once at a time, bounded by a deadline, and notes
 * when to ask again. A pass that sees a run reach a terminal state asks with
 * `terminal: true`, which allows a sweep as soon as the terminal spacing has
 * passed since the last one (not sooner). A refused (dirty, unsealed) worktree
 * waits for the next hourly sweep; only a cap, an unreadable store or a failed
 * journal append retries early.
 */
export class WorktreeGcGate {
  private nextDueMs = 0;
  private inFlight = false;

  constructor(
    private readonly intervalMs: number = WORKTREE_GC_INTERVAL_MS,
    private readonly terminalSpacingMs: number = WORKTREE_GC_TERMINAL_SPACING_MS,
    private readonly retryMs: number = WORKTREE_GC_RETRY_MS,
    private readonly store?: WorktreeGcScheduleStore,
  ) {
    // GC1: every driver pass is a fresh process, so the schedule is read back from the store.
    let saved: WorktreeGcSchedule | null = null;
    try {
      saved = store?.load() ?? null;
    } catch {
      this.unreadable = true; // fail closed: no sweep until the state can be read
    }
    if (saved !== null) {
      this.nextDueMs = saved.nextDueMs;
      this.lastRunMs = saved.lastRunMs;
      this.runningUntilMs = saved.runningUntilMs;
      this.cursor = saved.cursor ?? null;
      this.refusedMemo = { ...(saved.refusedMemo ?? {}) };
      this.refusedHistory = { ...(saved.refusedHistory ?? {}) };
    }
  }

  /** The last run id the previous scan evaluated; null starts from the beginning. */
  private cursor: string | null = null;
  /** Refused run ids with the epoch ms until which they are skipped (persisted, so each pass's fresh process keeps it). */
  private refusedMemo: Record<string, number> = {};
  /** Per run: when gc first refused it, the last time, why, and the reason already raised to the owner (persisted). */
  private refusedHistory: Record<string, RefusedWorktreeHistoryEntry> = {};

  private unreadable = false;
  private claimedEver = false;
  private runningUntilMs = 0;
  private readonly token = randomBytes(12).toString('hex');
  private owns = false;

  /**
   * Claim a due sweep ATOMICALLY across processes (the store's lock): the
   * answer is why not (`lock`: another sweep holds the lease or the lock
   * could not be taken; `not-due`; `state-unwritable`: the claim could not be
   * recorded, so no sweep runs), or null with the lease taken under this
   * gate's owner token. `force` skips the not-due check only, never the lease.
   * Without a store this is the in-memory check.
   */
  async claim(
    nowMs: number,
    terminal: boolean,
    leaseMs: number,
    force = false,
    /** False: take the lease only, and leave when the next sweep is due as it is. */
    reschedule = true,
  ): Promise<'lock' | 'not-due' | 'state-unwritable' | 'state-unreadable' | null> {
    if (!storableLease(nowMs, leaseMs)) {
      return 'state-unwritable';
    }
    const store = this.store;
    if (store === undefined) {
      this.refusedMemo = clampRefusedMemo(this.refusedMemo, nowMs);
      const reason = force && !this.inFlight ? null : this.notDueReason(nowMs, terminal);
      if (reason === null) {
        this.takeLease(nowMs, leaseMs, reschedule);
      }
      return reason;
    }
    if (this.unreadable && !(await this.recheck(store))) {
      return 'state-unreadable';
    }
    try {
      return await store.update((current) => {
        this.unreadable = false; // the store just read it successfully (an unreadable one threw before this)
        if (current !== null && current.runningUntilMs > nowMs + WORKTREE_GC_MAX_LEASE_MS) {
          // A lease end that is missing or too far away: it may be live, so wait, but only as long as a lease can last.
          return { next: { ...current, runningUntilMs: nowMs + WORKTREE_GC_MAX_LEASE_MS }, result: 'lock' as const };
        }
        if (current !== null) {
          this.nextDueMs = current.nextDueMs;
          this.lastRunMs = current.lastRunMs;
          this.runningUntilMs = current.runningUntilMs;
          this.cursor = current.cursor ?? null;
          this.refusedMemo = clampRefusedMemo(current.refusedMemo, nowMs);
          this.refusedHistory = { ...(current.refusedHistory ?? {}) };
        } else {
          this.runningUntilMs = 0;
        }
        if (this.inFlight || nowMs < this.runningUntilMs) {
          return { next: null, result: 'lock' as const };
        }
        if (!force && this.notDueReason(nowMs, terminal) !== null) {
          return { next: null, result: 'not-due' as const };
        }
        this.takeLease(nowMs, leaseMs, reschedule);
        return { next: this.snapshot(), result: null };
      });
    } catch (error) {
      this.owns = false;
      if (error instanceof WorktreeGcStateUnreadableError) {
        return 'state-unreadable';
      }
      return error instanceof FileLockTimeoutError ? 'lock' : 'state-unwritable';
    }
  }

  /** True once the stored schedule can be read again (the constructor's read failed). */
  private async recheck(store: WorktreeGcScheduleStore): Promise<boolean> {
    try {
      store.load();
      return true;
    } catch {
      return false;
    }
  }

  /** Run `work` under the lease without counting it as a sweep; false when the lease is not free. */
  async runExclusive(nowMs: number, leaseMs: number, work: () => Promise<void>): Promise<boolean> {
    if ((await this.claim(nowMs, false, leaseMs, true, false)) !== null) {
      return false;
    }
    this.inFlight = true;
    try {
      await work();
    } finally {
      this.inFlight = false;
      await this.release();
    }
    return true;
  }

  private takeLease(nowMs: number, leaseMs: number, reschedule: boolean): void {
    this.runningUntilMs = nowMs + leaseMs;
    if (reschedule) {
      this.lastRunMs = nowMs;
      this.nextDueMs = nowMs + this.intervalMs;
    }
    this.owns = true;
    this.claimedEver = true;
  }

  private snapshot(): WorktreeGcSchedule {
    return {
      nextDueMs: this.nextDueMs,
      lastRunMs: this.lastRunMs,
      runningUntilMs: this.runningUntilMs,
      ownerToken: this.owns ? this.token : '',
      ...(this.cursor !== null ? { cursor: this.cursor } : {}),
      ...(Object.keys(this.refusedMemo).length > 0 ? { refusedMemo: this.refusedMemo } : {}),
      ...(Object.keys(this.refusedHistory).length > 0 ? { refusedHistory: this.refusedHistory } : {}),
    };
  }

  /** A copy of the refusal history the next sweep judges the refusal age by. */
  currentRefusedHistory(): Record<string, RefusedWorktreeHistoryEntry> {
    return { ...this.refusedHistory };
  }

  /** Where the next bounded scan resumes: the last run id the previous one evaluated, or null for the start. */
  currentCursor(): string | null {
    return this.cursor;
  }

  /** Fold one sweep's progress into the gate's cursor and refused memo (in memory; the caller persists). */
  private applyProgress(
    nowMs: number,
    nextCursor: string | null,
    refusedRunIds: readonly string[],
    outcomes?: { readonly refusedOutcomes?: readonly WorktreeGcRefusalOutcome[]; readonly alertedRefusals?: readonly WorktreeGcRefusalOutcome[] },
  ): void {
    this.cursor = nextCursor;
    if (outcomes !== undefined && Number.isFinite(nowMs)) {
      this.applyRefusedHistory(nowMs, outcomes.refusedOutcomes ?? [], outcomes.alertedRefusals ?? []);
    }
    const ceiling = nowMs + WORKTREE_GC_REFUSED_MEMO_MS;
    const live = Object.entries(this.refusedMemo)
      .filter(([, expiry]) => expiry > nowMs)
      .map(([runId, expiry]): [string, number] => [runId, Math.min(expiry, ceiling)]);
    const memo: Record<string, number> = Object.fromEntries(live);
    for (const runId of refusedRunIds) {
      if (Object.keys(memo).length >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
        break;
      }
      memo[runId] ??= nowMs + WORKTREE_GC_REFUSED_MEMO_MS;
    }
    this.refusedMemo = memo;
  }

  /**
   * Fold a live sweep's refusals into the history: record this sweep's refusals FIRST, then prune what was not
   * refused for 48 hours (so downtime does not reset a still-refused run's clock), then mark what was raised.
   * Absence from one batch never prunes by itself and never moves `firstRefusedAtMs`.
   */
  private applyRefusedHistory(
    nowMs: number,
    refused: readonly WorktreeGcRefusalOutcome[],
    alerted: readonly WorktreeGcRefusalOutcome[],
  ): void {
    const history = new Map<string, RefusedWorktreeHistoryEntry>(Object.entries(this.refusedHistory));
    for (const entry of refused) {
      const previous = history.get(entry.runId);
      if (previous === undefined && history.size >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
        continue;
      }
      history.set(
        entry.runId,
        previous === undefined
          ? { firstRefusedAtMs: nowMs, lastRefusedAtMs: nowMs, reason: entry.reason, alertedReason: null }
          : { ...previous, lastRefusedAtMs: nowMs, reason: entry.reason },
      );
    }
    for (const [runId, entry] of history) {
      if (nowMs - entry.lastRefusedAtMs >= WORKTREE_GC_REFUSED_HISTORY_PRUNE_MS) {
        history.delete(runId);
      }
    }
    for (const entry of alerted) {
      const current = history.get(entry.runId);
      if (current !== undefined) {
        history.set(entry.runId, { ...current, alertedReason: entry.reason });
      }
    }
    this.refusedHistory = Object.fromEntries(history);
  }

  /**
   * Record one batch's progress under the held lease (compare-and-swap on this
   * gate's owner token): a gate that lost the lease records nothing.
   */
  async recordProgress(
    nowMs: number,
    nextCursor: string | null,
    refusedRunIds: readonly string[],
    outcomes?: { readonly refusedOutcomes?: readonly WorktreeGcRefusalOutcome[]; readonly alertedRefusals?: readonly WorktreeGcRefusalOutcome[] },
  ): Promise<void> {
    if (this.store === undefined) {
      this.applyProgress(nowMs, nextCursor, refusedRunIds, outcomes);
      return;
    }
    try {
      await this.store.update((current) => {
        if (current === null || current.ownerToken !== this.token || current.runningUntilMs <= nowMs) {
          return { next: null, result: undefined };
        }
        this.applyProgress(nowMs, nextCursor, refusedRunIds, outcomes);
        return { next: { ...this.snapshot(), runningUntilMs: current.runningUntilMs }, result: undefined };
      });
    } catch {
      // a store failure never reaches the sweep
    }
  }

  /**
   * Extend this gate's lease before more work; false when the lease is gone,
   * expired or another owner's (the sweep must then stop removing).
   */
  async renew(nowMs: number, leaseMs: number): Promise<boolean> {
    if (!storableLease(nowMs, leaseMs)) {
      return false;
    }
    if (this.store === undefined) {
      return this.owns;
    }
    try {
      return await this.store.update((current) => {
        if (current === null || current.ownerToken !== this.token || current.runningUntilMs <= nowMs) {
          return { next: null, result: false };
        }
        this.runningUntilMs = nowMs + leaseMs;
        return { next: { ...current, runningUntilMs: this.runningUntilMs }, result: true };
      });
    } catch {
      return false;
    }
  }

  /** Ends the lease a `claim` took; compare-and-swap on the owner token, so a late release never erases a newer lease. */
  async release(): Promise<void> {
    this.runningUntilMs = 0;
    this.owns = false;
    await this.persist();
  }

  /** Why a sweep is not starting now, or null when one is due. */
  notDueReason(nowMs: number, terminal: boolean): 'lock' | 'not-due' | null {
    if (this.inFlight) {
      return 'lock';
    }
    if (this.nextDueMs > nowMs + this.intervalMs) {
      return null; // no sweep is ever planned further ahead than one interval: a wrong time must not stop them
    }
    const due = terminal
      ? nowMs >= Math.min(this.nextDueMs, this.lastRunMs + this.terminalSpacingMs)
      : nowMs >= this.nextDueMs;
    return due ? null : 'not-due';
  }

  due(nowMs: number, terminal: boolean): boolean {
    return this.notDueReason(nowMs, terminal) === null;
  }

  /**
   * Read-only: true while a sweep of this process runs or the stored lease has
   * not ended yet (so a `worktrees gc` of another process counts too). A
   * schedule that cannot be read may hold a lease, so it counts as busy.
   */
  isBusy(nowMs: number): boolean {
    if (this.inFlight) {
      return true;
    }
    let runningUntilMs = this.runningUntilMs;
    if (this.store !== undefined) {
      try {
        runningUntilMs = this.store.load()?.runningUntilMs ?? 0;
      } catch {
        return true;
      }
    }
    return nowMs < runningUntilMs;
  }

  /** Write this gate's schedule, unless another owner holds the lease (compare-and-swap on the token). */
  private async persist(): Promise<void> {
    try {
      await this.store?.update((current) => {
        // Only the current owner writes; a gate that has claimed before and no longer owns the schedule writes nothing.
        if (current !== null && current.ownerToken !== this.token && (current.ownerToken !== '' || this.claimedEver)) {
          return { next: null, result: undefined };
        }
        return { next: this.snapshot(), result: undefined };
      });
    } catch {
      // a store failure never reaches the driver
    }
  }

  /**
   * 0 means "never ran": with `nextDueMs` at 0 this answers `notDueReason` exactly
   * as the former `Number.NEGATIVE_INFINITY` did for every time from the epoch on
   * (the terminal gate takes `min(nextDueMs, lastRunMs + spacing)`, and that min is
   * `nextDueMs` = 0 either way), while staying a finite number the schedule file can hold.
   */
  private lastRunMs = 0;

  /** The runs earlier sweeps refused, while their memo entries are fresh (at most 4096). */
  skipList(nowMs: number): readonly string[] {
    return Object.entries(this.refusedMemo)
      .filter(([, expiry]) => expiry > nowMs)
      .map(([runId]) => runId)
      .slice(0, WORKTREE_GC_MAX_MEMO_ENTRIES);
  }

  /**
   * Start `sweep` WITHOUT making the caller wait: the driver pass goes on at
   * once (so no run transition is delayed and no lease goes unrenewed). The
   * gate's own guard keeps one sweep in flight; `onDone` gets the outcome and
   * never throws into the caller.
   */
  start(
    nowMs: number,
    deadlineMs: number,
    sweep: (
      deadlineAtMs: number,
      skipRunIds: readonly string[],
      hold: (underlying: Promise<unknown>) => void,
      cursor: string | null,
      refusedHistory: Readonly<Record<string, RefusedWorktreeHistoryEntry>>,
    ) => Promise<WorktreeGcSummary>,
    onDone: (summary: WorktreeGcSummary | null) => void,
  ): void {
    if (this.inFlight) {
      return;
    }
    const skip = this.skipList(nowMs);
    const cursor = this.cursor;
    const history = this.currentRefusedHistory();
    void this.run(nowMs, deadlineMs, (deadlineAtMs, hold) => sweep(deadlineAtMs, skip, hold, cursor, history)).then(
      (summary) => {
        try {
          onDone(summary);
        } catch {
          // a reporting failure never reaches the driver
        }
      },
      () => undefined,
    );
  }

  /** Run `sweep` under the gate: never overlaps, never throws, gives up waiting at `deadlineMs`. */
  async run(
    nowMs: number,
    deadlineMs: number,
    sweep: (deadlineAtMs: number, hold: (underlying: Promise<unknown>) => void) => Promise<WorktreeGcSummary>,
  ): Promise<WorktreeGcSummary | null> {
    if (this.inFlight) {
      return null;
    }
    this.inFlight = true;
    this.lastRunMs = nowMs;
    this.nextDueMs = nowMs + this.intervalMs;
    if (this.store !== undefined) {
      await this.persist();
    }
    const held: Promise<unknown>[] = [];
    const work = Promise.resolve()
      // The sweep stops starting runs a little before the gate stops waiting, so it can report and persist.
      .then(() => sweep(Date.now() + (deadlineMs > WORKTREE_GC_PRE_DEADLINE_MS ? deadlineMs - WORKTREE_GC_PRE_DEADLINE_MS : deadlineMs), (p) => held.push(p)))
      .then(
      async (summary) => {
        // Settled below with the lease state: the cursor and the refused memo ride the same write.
        // A sweep that could not scan leaves the cursor where it was.
        this.applyProgress(
          nowMs,
          summary.runWorktrees.outcome === 'reaped' ? (summary.runWorktrees.nextCursor ?? null) : this.cursor,
          summary.refusedRunIds,
          summary.dryRun === false && summary.runWorktrees.outcome === 'reaped' && summary.invalidNowIso !== true
            ? { refusedOutcomes: outcomesToRemember(summary), alertedRefusals: summary.alertedRefusals ?? [] }
            : undefined,
        );
        if (summary.retrySoon) {
          this.nextDueMs = nowMs + this.retryMs;
          await this.persist();
        }
        return summary;
      },
      async () => {
        this.nextDueMs = nowMs + this.retryMs;
        await this.persist();
        return null;
      },
    );
    // The sweep keeps its own flag until it ends: a timeout only frees the pass.
    // The in-flight guard is released only when the sweep AND every call it
    // registered with `hold` has settled, so a timed-out reap cannot overlap
    // the next sweep.
    const settled = work.then(async (summary) => {
      await Promise.allSettled(held);
      this.inFlight = false;
      this.runningUntilMs = 0;
      this.owns = false;
      await this.persist();
      return summary;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        // GC1: a sweep that ran into its deadline is retried at the retry spacing, not an hour later.
        this.nextDueMs = Math.min(this.nextDueMs, nowMs + this.retryMs);
        void this.persist().then(() => resolve(null));
      }, deadlineMs);
    });
    try {
      return await Promise.race([settled, deadline]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

/** The idle pass's counts, or null when it did not run. */
export function idleRan(idle: WorktreeGcSummary['idleWorktrees']): { readonly projects: number; readonly reported: number; readonly repaired: number; readonly unknown: number; readonly stopped?: 'deadline' | 'lease-lost'; readonly unknownByCode?: Readonly<Record<string, number>> } | null {
  return idle === null || 'outcome' in idle ? null : idle;
}

/** True when a sweep removed, repaired, refused or failed something (worth one log line). */
export function worktreeSweepIsNotable(summary: WorktreeGcSummary): boolean {
  const r = summary.runWorktrees;
  if (r.outcome !== 'reaped') {
    return true;
  }
  const idle = summary.idleWorktrees;
  return (
    r.removed > 0 ||
    r.refused > 0 ||
    r.journalFailed > 0 ||
    summary.retrySoon ||
    (summary.gateJobs?.outcome === 'swept' && (summary.gateJobs.removed > 0 || summary.gateJobs.refused > 0)) ||
    (summary.gateJobs?.outcome === 'unknown') ||
    gateJobSweepUnclean(summary.gateJobs) ||
    (idleRan(idle) !== null && (idleRan(idle)!.repaired > 0 || idleRan(idle)!.unknown > 0)) ||
    (summary.orphanWorktrees?.outcome === 'completed' && (summary.orphanWorktrees.removed > 0 || summary.orphanWorktrees.refused > 0)) ||
    summary.orphanWorktrees?.outcome === 'unknown' ||
    (summary.extraRoots?.outcome === 'completed' && (summary.extraRoots.removed > 0 || summary.extraRoots.refused > 0)) ||
    summary.extraRoots?.outcome === 'unknown'
  );
}

/** A gate-job sweep that reached its hosts but not all of them, or whose host kept no resume record. */
export function gateJobSweepUnclean(gateJobs: WorktreeGcSummary['gateJobs'] | undefined): boolean {
  return gateJobs?.outcome === 'swept' && (gateJobs.hostsFailed > 0 || gateJobs.cursorUnsaved > 0);
}

/** One log record per sweep decision (GC1): a silent worktree GC is impossible. */
export type WorktreeGcDecision =
  | { readonly decision: 'skipped'; readonly reason: 'not-due' | 'lock' | 'dry-run' | 'disabled' | 'state-unwritable' | 'state-unreadable' | 'halted' | 'halt-unreadable' }
  | { readonly decision: 'deadline' }
  | { readonly decision: 'failed' }
  | {
      readonly decision: 'ran';
      readonly removed: number;
      readonly alreadyRemoved?: number;
      readonly skipped: number;
      readonly refused: number;
      readonly capped: boolean;
      readonly idle: 'disabled' | 'not-run' | { readonly skipped: WorktreeGcSkippedPass['reason'] } | { readonly repaired: number; readonly unknown: number; readonly unknownByCode?: Readonly<Record<string, number>> };
      readonly gateJobs: 'not-run' | { readonly removed: number; readonly keptLive: number; readonly keptYoung: number; readonly keptNoExit: number; readonly refused: number; readonly capped: boolean; readonly hostsFailed: number; readonly cursorUnsaved?: number } | { readonly unknown: string } | { readonly skipped: WorktreeGcSkippedPass['reason'] };
      readonly problem?: string;
      readonly refusedByCode?: Readonly<Record<string, number>>;
      readonly skippedByReason?: Readonly<Record<string, number>>;
      readonly memoSkipped?: number;
      /** Finished runs whose folder is still there 24 hours after they ended, by reason: counts only. */
      readonly overdueByReason?: Readonly<Record<string, number>>;
      readonly extraRoots?: { readonly removed: number; readonly candidates: number; readonly refused: number; readonly skipped: number; readonly uncertain: number; readonly capped: boolean; readonly refusedByCode: Readonly<Record<string, number>> } | { readonly unknown: string } | { readonly skipped: WorktreeGcSkippedPass['reason'] };
      readonly orphans?: { readonly removed: number; readonly eligible: number; readonly refused: number; readonly unknown: number; readonly capped: boolean } | { readonly unknown: string } | { readonly skipped: WorktreeGcSkippedPass['reason'] };
    };

/** The decision record of a finished sweep (counts and codes only). */
export function decisionOfSummary(summary: WorktreeGcSummary | null, reaperEnabled = true): WorktreeGcDecision {
  if (summary === null) {
    return { decision: 'deadline' };
  }
  const r = summary.runWorktrees;
  const idle =
    summary.idleWorktrees === null
      ? reaperEnabled
        ? ('not-run' as const)
        : ('disabled' as const)
      : 'outcome' in summary.idleWorktrees
        ? { skipped: summary.idleWorktrees.reason }
        : {
            repaired: summary.idleWorktrees.repaired,
            unknown: summary.idleWorktrees.unknown,
            ...(summary.idleWorktrees.unknownByCode !== undefined
              ? { unknownByCode: summary.idleWorktrees.unknownByCode }
              : {}),
          };
  const o = summary.orphanWorktrees ?? null;
  const orphans =
    o === null
      ? {}
      : { orphans: o.outcome === 'skipped' ? { skipped: o.reason } : o.outcome === 'unknown' ? { unknown: o.reason } : { removed: o.removed, eligible: o.eligible, refused: o.refused, unknown: o.unknown, capped: o.capped } };
  const x = summary.extraRoots ?? null;
  const extra =
    x === null
      ? {}
      : { extraRoots: x.outcome === 'skipped' ? { skipped: x.reason } : x.outcome === 'unknown' ? { unknown: x.reason } : { removed: x.removed, candidates: x.candidates, refused: x.refused, skipped: x.skipped, uncertain: x.uncertain, capped: x.capped, refusedByCode: x.refusedByCode } };
  const g = summary.gateJobs ?? null;
  const gateJobs: Extract<WorktreeGcDecision, { decision: 'ran' }>['gateJobs'] =
    g === null
      ? 'not-run'
      : g.outcome === 'skipped'
        ? { skipped: g.reason }
        : g.outcome === 'unknown'
        ? { unknown: g.reason }
        : { removed: g.removed, keptLive: g.keptLive, keptYoung: g.keptYoung, keptNoExit: g.keptNoExit, refused: g.refused, capped: g.capped, hostsFailed: g.hostsFailed, ...(g.cursorUnsaved > 0 ? { cursorUnsaved: g.cursorUnsaved } : {}) };
  if (
    r.outcome !== 'reaped' &&
    (r.reason === 'halted' || r.reason === 'halt-unreadable') &&
    summary.idleWorktrees === null &&
    (summary.orphanWorktrees ?? null) === null &&
    (summary.gateJobs ?? null) === null
  ) {
    return { decision: 'skipped', reason: r.reason };
  }
  if (r.outcome !== 'reaped') {
    return { decision: 'ran', removed: 0, skipped: 0, refused: 0, capped: false, idle, gateJobs, problem: r.reason, ...orphans, ...extra };
  }
  return {
    decision: 'ran',
    removed: r.removed,
    alreadyRemoved: r.alreadyRemoved,
    skipped: r.skipped,
    refused: r.refused,
    capped: r.capped,
    idle,
    refusedByCode: r.refusedByCode ?? {},
    ...(r.skippedByReason !== undefined ? { skippedByReason: r.skippedByReason } : {}),
    ...(r.memoSkipped !== undefined ? { memoSkipped: r.memoSkipped } : {}),
    ...(summary.overdue !== undefined ? { overdueByReason: countRefusals(summary.overdue) } : {}),
    ...orphans,
    ...extra,
    gateJobs,
  };
}

function addCounts(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  // A Map keeps codes such as `constructor` and `__proto__` plain keys, never inherited members.
  const sum = new Map<string, number>(Object.entries(a ?? {}));
  for (const [code, n] of Object.entries(b ?? {})) {
    sum.set(code, (sum.get(code) ?? 0) + n);
  }
  return Object.fromEntries(sum);
}

/** Merge the summaries of successive batches of one manual sweep (counts add; the last idle report and retry flag stand). */
function mergeBatches(total: WorktreeGcSummary | null, next: WorktreeGcSummary): WorktreeGcSummary {
  if (total === null) {
    return next;
  }
  const a = total.runWorktrees;
  const b = next.runWorktrees;
  const runWorktrees: WorktreeGcSummary['runWorktrees'] =
    a.outcome === 'reaped' && b.outcome === 'reaped'
      ? {
          outcome: 'reaped',
          removed: a.removed + b.removed,
          alreadyRemoved: a.alreadyRemoved + b.alreadyRemoved,
          refused: a.refused + b.refused,
          skipped: Math.max(a.skipped, b.skipped),
          journalFailed: a.journalFailed + b.journalFailed,
          capped: b.capped,
          nextCursor: b.nextCursor ?? null,
          refusedByCode: addCounts(a.refusedByCode, b.refusedByCode),
          // Each batch scans a later slice of the run list (the cursor), so these add.
          skippedByReason: addCounts(a.skippedByReason, b.skippedByReason),
          memoSkipped: (a.memoSkipped ?? 0) + (b.memoSkipped ?? 0),
        }
      : a.outcome === 'reaped'
        ? a // a later batch that could not run (lease lost) never erases what the earlier ones removed
        : b;
  return {
    dryRun: next.dryRun,
    runWorktrees,
    idleWorktrees: laterPass<NonNullable<WorktreeGcSummary['idleWorktrees']> & { readonly outcome?: string }>(total.idleWorktrees, next.idleWorktrees),
    orphanWorktrees: laterPass(total.orphanWorktrees, next.orphanWorktrees),
    ...mergedExtraRoots(total.extraRoots, next.extraRoots),
    gateJobs: laterPass(total.gateJobs, next.gateJobs),
    ...mergedParkedRelease(total.parkedRelease, next.parkedRelease),
    ...mergedLaneArchives(total.laneArchives, next.laneArchives),
    retrySoon:
      next.retrySoon ||
      parkedReleaseNeedsRetry(total.parkedRelease) ||
      (total.gateJobs?.outcome === 'swept' && total.gateJobs.capped),
    refusedRunIds: [...new Set([...total.refusedRunIds, ...next.refusedRunIds])].slice(0, 4096),
    ...(total.refusedOutcomes !== undefined || next.refusedOutcomes !== undefined
      ? {
          refusedOutcomes: mergeOutcomes(total.refusedOutcomes, next.refusedOutcomes),
          alertedRefusals: mergeOutcomes(total.alertedRefusals, next.alertedRefusals),
        }
      : {}),
    ...(total.overdue !== undefined || next.overdue !== undefined
      ? { overdue: [...new Map([...(total.overdue ?? []), ...(next.overdue ?? [])].map((entry) => [entry.runId, entry])).values()] }
      : {}),
  };
}

/** The extra-root pass runs once per manual command (the first batch); a later batch never erases it. */
function mergedExtraRoots(a: WorktreeGcSummary['extraRoots'], b: WorktreeGcSummary['extraRoots']): { readonly extraRoots?: NonNullable<WorktreeGcSummary['extraRoots']> } {
  const pick = laterPass(a, b);
  return pick === null ? {} : { extraRoots: pick };
}

function mergedLaneArchives(a: WorktreeGcSummary['laneArchives'], b: WorktreeGcSummary['laneArchives']): Pick<WorktreeGcSummary, 'laneArchives'> {
  // A measurement carries no `outcome`, so it counts as one that ran.
  const pick = laterPass<NonNullable<WorktreeGcSummary['laneArchives']> & { readonly outcome?: string }>(a, b);
  return pick === null ? {} : { laneArchives: pick };
}

/** A release pass that did not complete, or left a journal failure, asks for an early retry. */
function parkedReleaseNeedsRetry(pass: WorktreeGcSummary['parkedRelease']): boolean {
  // A skipped pass asks for nothing by itself: the sweep's deadline or lost lease already does.
  return pass !== undefined && pass !== null && pass.outcome !== 'skipped' && (pass.outcome !== 'completed' || pass.journalFailed > 0);
}

/**
 * Combine the release passes of two batches of one manual sweep: counts add, the journal-failed list (the recovery
 * facts) is kept whole, and a pass that did not complete is never replaced by a later one that did.
 */
function mergedParkedRelease(
  a: WorktreeGcSummary['parkedRelease'],
  b: WorktreeGcSummary['parkedRelease'],
): { readonly parkedRelease?: NonNullable<WorktreeGcSummary['parkedRelease']> } {
  if (a === undefined || a === null || a.outcome === 'skipped' || b === undefined || b === null || b.outcome === 'skipped') {
    const pick = laterPass(a, b);
    return pick === null ? {} : { parkedRelease: pick };
  }
  if (a.outcome !== 'completed') {
    return { parkedRelease: a };
  }
  if (b.outcome !== 'completed') {
    return { parkedRelease: b };
  }
  return {
    parkedRelease: {
      outcome: 'completed',
      released: a.released + b.released,
      refused: a.refused + b.refused,
      skipped: a.skipped + b.skipped,
      journalFailed: a.journalFailed + b.journalFailed,
      journalFailedRuns: [...a.journalFailedRuns, ...b.journalFailedRuns].slice(0, 8),
      ...(a.refusedByCode !== undefined || b.refusedByCode !== undefined ? { refusedByCode: addCounts(a.refusedByCode, b.refusedByCode) } : {}),
    },
  };
}

/** Concatenate two outcome lists, one entry per run (the later reason wins), at most 4096. */
function mergeOutcomes(
  a: readonly WorktreeGcRefusalOutcome[] | undefined,
  b: readonly WorktreeGcRefusalOutcome[] | undefined,
): WorktreeGcRefusalOutcome[] {
  const byRun = new Map<string, string>();
  for (const entry of [...(a ?? []), ...(b ?? [])]) {
    byRun.set(entry.runId, entry.reason);
  }
  return [...byRun.entries()].slice(0, WORKTREE_GC_MAX_MEMO_ENTRIES).map(([runId, reason]) => ({ runId, reason }));
}

/** The longest one manual batch runs, and the lease each batch is renewed for (batch budget plus one call timeout). */
export const WORKTREE_GC_MANUAL_BATCH_MS = 120_000;

/**
 * The input of the final extra-root batch: no removal carried over, a fresh
 * deadline (the full batch budget again), and a renew that stops when the
 * command was signalled and otherwise renews the gate's lease.
 */
function finalExtraRootsBatchInput(
  input: {
    readonly runtime: FleetCliRuntime;
    readonly reaper: ResolvedConductorReaperPolicy;
    readonly nowIso: () => string;
    readonly gate: WorktreeGcGate;
    readonly shouldStop?: () => boolean;
    readonly extraRootHost?: ExtraRootHost;
  },
  leaseMs: number,
): WorktreeGcInput {
  return {
    runtime: input.runtime,
    reaper: input.reaper,
    nowIso: input.nowIso(),
    dryRun: false,
    maxRemovals: WORKTREE_GC_MAX_REMOVALS,
    deadlineAtMs: Date.now() + WORKTREE_GC_MANUAL_BATCH_MS - WORKTREE_GC_PRE_DEADLINE_MS,
    ...(input.extraRootHost === undefined ? {} : { extraRootHost: input.extraRootHost }),
    renew: async () => {
      if (input.shouldStop?.() === true) {
        return false;
      }
      return input.gate.renew(Date.parse(input.nowIso()), leaseMs);
    },
  };
}

/**
 * A live manual sweep in bounded batches: the lease is renewed before every
 * batch (and lasts only one batch plus a call timeout), and the loop stops
 * the moment the lease is gone, so a long backlog never outlives its lease.
 */
export async function sweepInBatches(input: {
  readonly runtime: FleetCliRuntime;
  readonly reaper: ResolvedConductorReaperPolicy;
  readonly nowIso: () => string;
  readonly gate: WorktreeGcGate;
  readonly maxBatches?: number;
  /** GCW4: true once the command was signalled; no further batch or candidate starts. */
  readonly shouldStop?: () => boolean;
  /** The extra-root pass's host (git, /proc, filesystem); tests only; production uses the real one. */
  readonly extraRootHost?: ExtraRootHost;
}): Promise<WorktreeGcSummary> {
  const leaseMs = WORKTREE_GC_MANUAL_BATCH_MS + WORKTREE_GC_CALL_TIMEOUT_MS;
  let total: WorktreeGcSummary | null = null;
  let leaseLost = false;
  // The LAST batch decides whether the extra roots may run: a merged total keeps an earlier `reaped`, but the
  // last batch's removals may still be running, so its own outcome is the one that must say `reaped`.
  let lastBatchReaped = false;
  // Resume where the last sweep stopped, and keep skipping what it refused.
  let cursor: string | null = input.gate.currentCursor();
  const memoSkips = input.gate.skipList(Date.parse(input.nowIso()));
  for (let batch = 0; batch < (input.maxBatches ?? 1000); batch += 1) {
    if (input.shouldStop?.() === true) {
      break;
    }
    const summary: WorktreeGcSummary = await sweepWorktrees({
      runtime: input.runtime,
      reaper: input.reaper,
      nowIso: input.nowIso(),
      dryRun: false,
      maxRemovals: WORKTREE_GC_MAX_REMOVALS,
      skipParkedRelease: batch > 0,
      // The extra roots run once, after the main loop, so an earlier batch cannot spend their turn.
      skipExtraRoots: true,
      // One gate-job sweep per command, so what a command removes is bounded however many batches it runs.
      skipGateJobs: total !== null && total.gateJobs !== null && total.gateJobs.outcome !== 'skipped',
      gateJobsFirst: true,
      gateJobMaxRemovals: GATE_JOB_GC_COMMAND_MAX_REMOVALS,
      ...(input.extraRootHost === undefined ? {} : { extraRootHost: input.extraRootHost }),
      renewFor: async (ms) => (input.shouldStop?.() === true ? false : input.gate.renew(Date.parse(input.nowIso()), ms)),
      deadlineAtMs: Date.now() + WORKTREE_GC_MANUAL_BATCH_MS - WORKTREE_GC_PRE_DEADLINE_MS,
      skipRunIds: [...new Set([...memoSkips, ...(total?.refusedRunIds ?? [])])].slice(0, 4096),
      cursor,
      refusedHistory: input.gate.currentRefusedHistory(),
      renew: async () => {
        if (input.shouldStop?.() === true) {
          leaseLost = true;
          return false;
        }
        const ok = await input.gate.renew(Date.parse(input.nowIso()), leaseMs);
        leaseLost = !ok;
        return ok;
      },
    });
    total = mergeBatches(total, summary);
    const reaped = summary.runWorktrees;
    lastBatchReaped = reaped.outcome === 'reaped';
    if (leaseLost || reaped.outcome !== 'reaped') {
      break;
    }
    // The scan position is kept after every batch, so an interrupted sweep resumes there.
    const next = typeof reaped.nextCursor === 'string' ? reaped.nextCursor : null;
    await input.gate.recordProgress(Date.parse(input.nowIso()), next, summary.refusedRunIds,
      summary.invalidNowIso === true
        ? undefined
        : { refusedOutcomes: outcomesToRemember(summary), alertedRefusals: summary.alertedRefusals ?? [] },
    );
    // Stop at the end of the run list (null or absent) and when a batch made no progress.
    if (next === null || next === cursor) {
      break;
    }
    cursor = next;
  }
  // The extra roots: one final pass with a fresh deadline, so the earlier batches cannot spend their turn. It runs
  // only when the LAST batch of the main sweep completed under a lease the gate still renews; a merged total that
  // says `reaped` is not enough, because that total keeps an earlier batch's answer while the last batch's
  // removals may still be running.
  const totalAfterMain = total;
  const extraRootsConfigured =
    input.reaper.enabled && (input.reaper.worktrees.extraRoots ?? []).length > 0;
  if (
    extraRootsConfigured &&
    totalAfterMain !== null &&
    totalAfterMain.runWorktrees.outcome === 'reaped' &&
    !leaseLost &&
    input.shouldStop?.() !== true
  ) {
    if (!lastBatchReaped) {
      // The last batch may still be removing: a pass beside it could touch the same worktrees, so it waits.
      total = {
        ...totalAfterMain,
        extraRoots: { outcome: 'skipped', reason: 'reap-unfinished' },
        retrySoon: true,
      };
    } else {
      const extraRoots = (await input.gate.renew(Date.parse(input.nowIso()), leaseMs))
        ? await sweepExtraRootsPass(finalExtraRootsBatchInput(input, leaseMs), WORKTREE_GC_MAX_REMOVALS)
        : ({ outcome: 'skipped', reason: 'lease-lost' } as const);
      const needsRetry =
        extraRoots.outcome === 'unknown' ||
        extraRoots.outcome === 'skipped' ||
        (extraRoots.outcome === 'completed' && extraRoots.capped);
      total = {
        ...totalAfterMain,
        extraRoots,
        ...(needsRetry ? { retrySoon: true } : {}),
      };
    }
  }
  if (total?.overdue !== undefined && input.shouldStop?.() !== true) {
    await raiseOverdueAttention(input.runtime, total.overdue);
  }
  await raiseUnrecordedAttention(input, total?.orphanWorktrees);
  return (
    total ?? {
      dryRun: false,
      runWorktrees: { outcome: 'unknown', reason: 'interrupted' },
      idleWorktrees: null,
      orphanWorktrees: null,
      gateJobs: null,
      retrySoon: true,
      refusedRunIds: [],
    }
  );
}

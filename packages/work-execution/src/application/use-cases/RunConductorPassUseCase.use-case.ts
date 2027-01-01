/**
 * RunConductorPassUseCase: one driver pass of the conductor (plan §3.1), with
 * no I/O of its own. A pass takes or renews the state directory's
 * driver lease through a serialised `ConductorDriverLeaseKeeper`, reads the
 * halt marker, and for each non-terminal run takes or renews its run lease,
 * applies a recorded resume (K7-3), then calls `advanceLaneRun` until the run
 * waits, parks, ends or refuses, at most eight steps. Each run's turn runs
 * through one method (`advanceRun`) that never returns from the pass: a
 * per-step driver loss or an invalid clock ends that run's steps and reports
 * the stop, and the pass returns the same refusal as before. Before each step
 * the keeper renews the driver lease with a fresh time, so a pass never
 * outlives its lease window and a renewal never shortens the lease; the run's
 * lease renewal stays per run. While steps run, a timer renews the driver
 * lease once a minute through the same keeper, so a step longer than the lease
 * window keeps it; it stops when the pass ends. The CLI loops over passes with
 * back-off; `releaseLeases` releases every lease the holder holds on shutdown.
 * Time enters through the `now` clock and the injectable timers (real time in
 * production, a fake in tests); ids come from the caller.
 */

import { isConductorHalted, isZonedIsoDateTime, type ConductorHaltState } from '../../domain/conductor-halt.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from '../../domain/lane-run-journal.js';
import { parkAutoEscalationDue } from '../../domain/park-auto-escalation.js';
import { seatParkStateOf } from '../../domain/park-label.js';
import { parkedAtIsoOf } from '../../domain/stall-attention.js';
import {
  PHANTOM_GRACE_MINUTES_DEFAULT,
  PHANTOM_MAX_UNKNOWNS_DEFAULT,
  PHANTOM_MIN_ABSENTS_DEFAULT,
  decidePhantomRun,
  isPhantomGuardState,
} from '../../domain/phantom-run-guard.js';
import { runnerHasHostName } from '../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorktreeExistencePort, WorktreeExistenceRequest } from '../ports/out/WorktreeExistencePort.out-port.js';
import type { LeaseAcquireRequest, LeaseRenewRequest } from '../../domain/lane-run-lease.js';
import type { LaneRunLeaseRecord, LaneRunRecord } from '../../domain/lane-run-records.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { AdvanceLaneRunPort, AdvanceLaneRunResult } from '../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ResumeLaneRunPort } from '../ports/in/ResumeLaneRunPort.in-port.js';
import { SessionStartSpacing } from './advance-lane-run/session-start-gate.js';
import { journalsForRuns, type RunJournalRunReads } from './run-journal-reads.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { parseLaneRunKey } from '../../domain/lane-run-keys.js';
import {
  CONDUCTOR_LEASE_MS,
  CONDUCTOR_MAX_CONTINUED_STARTS_PER_PASS,
  CONDUCTOR_MAX_STEPS_PER_RUN,
} from '../ports/in/RunConductorPassPort.in-port.js';
import type {
  ConductorAttentionItem,
  ConductorRunReport,
  RunConductorPassPort,
  RunConductorPassRequest,
  RunConductorPassResult,
} from '../ports/in/RunConductorPassPort.in-port.js';
import type { ConductorDriverLeasePort } from '../ports/out/ConductorDriverLeasePort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ReapOrphanReservationsPort } from '../ports/in/ReapOrphanReservationsPort.in-port.js';
import type { ReconcileOrphanPullRequestsPort } from '../ports/in/ReconcileOrphanPullRequestsPort.in-port.js';
import type {
  ClearReservationStallCommand,
  ClearStallAttentionResult,
  LoadHeldReservationsResult,
  RaiseReservationStallCommand,
  RaiseStallAttentionResult,
  StallAttentionPort,
} from '../ports/out/StallAttentionPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import {
  blockedReservationStallsOf,
  narrowRunsForReservations,
  stalledRunsOf,
  type BlockedReservationStall,
} from '../../domain/stall-attention.js';
import { DEFAULT_STALL_THRESHOLDS } from '../../domain/stall-rules.js';
import { ConductorDriverLeaseKeeper, holdConductorLease } from './conductor-driver-lease-keeper.js';
import { ConductorDriverLeaseRenewal, type ConductorLeaseTimers } from './conductor-driver-lease-renewal.js';
import { isKillallHalted, isRequiredPassHalted } from './chain-pass-halt.js';
import {
  haltForWorkWithoutModel,
  holdsOnlyNewModelWork,
  isNewModelWorkHaltedNow,
  type ScopedConductorHalt,
} from './conductor-halt-scope.js';
import { NEW_MODEL_WORK_SCOPE, type ConductorHaltScope } from '../../domain/new-model-work-hold.js';
import type { IsProxy } from '@fleet/shared';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import {
  boundedNoticeCall,
  CreditBalanceWarning,
  isRefusal,
  type CreditWarningDependencies,
  type CreditWarningNoticeKind,
} from './credit-balance-warning.js';

type CreditHaltNoticeKind = 'credit-floor-halted' | 'credit-floor-config-invalid';
interface PendingCreditNoticeRecord {
  readonly kind: CreditHaltNoticeKind; readonly summary: string; readonly haltChangedAtIso: string;
}
/**
 * What the halt store holds for the halt in force: nothing, one notice, or a stored file it cannot read.
 * A file it cannot read is no notice of "nothing pending": the conductor stands still either way.
 */
type PendingCreditNotice =
  | { readonly status: 'none' }
  | { readonly status: 'pending'; readonly notice: PendingCreditNoticeRecord }
  | { readonly status: 'unreadable' };

/**
 * The notice raised when the stored halt notice cannot be read: the conductor stands still and the owner
 * has to learn that, even when the stored reason is gone. It names no file content and no error text.
 */
export const CREDIT_NOTICE_UNREADABLE_SUMMARY =
  'The conductor is halted by the credit floor and the stored halt notice could not be read, so the reason for the halt is not shown here. Read the provider credit balance and the credit floor setting, then lift the halt with: conductor halt --lift';

/**
 * PASSDECIDE-1: the kinds of awaited port call the pass times inside `decide`.
 * A closed set of fixed tokens: a kind never carries a run id, a path or any
 * other free text, so the timing record says which kind of call was slow and
 * nothing about the run it happened in.
 */
export const CONDUCTOR_DECIDE_CALL_KINDS = [
  'driver-lease',
  'halt-read',
  'killall-halt-read',
  'credit-floor',
  'run-list',
  'run-journal-read',
  'park-resume-request',
  'runner-preflight',
  'held-release',
  'waiting-start',
  'approved-expiry',
  'attempt-read',
  'worktree-probe',
  'run-lease',
  'resume-apply',
  'advance-lane-run',
  'session-stagger',
  'work-order-read',
  'stall-attention',
  'orphan-pull-request-reconcile',
  'orphan-reservation-reap',
] as const;

/** One awaited call kind of the `decide` phase. */
export type ConductorDecideCallKind = (typeof CONDUCTOR_DECIDE_CALL_KINDS)[number];

/**
 * PASSDECIDE-1: one awaited call kind's timing inside `decide`: how many calls
 * of that kind the pass awaited, their summed duration and their longest one,
 * in whole milliseconds.
 */
export interface ConductorDecideCallTiming {
  readonly kind: ConductorDecideCallKind;
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
}

/**
 * PASSDECIDE-1: the per-pass record of the calls the pass awaits inside
 * `decide`. Every awaited port call is timed with the injected clock; the
 * record carries each kind's call count, total and longest duration, so a
 * slow `decide` phase can be read per kind instead of guessed at.
 *
 * A clock that throws, or answers a non-finite value or one earlier than the
 * start, drops that sample: the call still happens, only its measured time is
 * lost, and a kind whose every sample was dropped carries no time at all. The
 * timer never throws and never changes a result.
 *
 * The durations are the wall time of the awaited call itself, so a call that
 * contains another phase (the advance, whose gate poll and collect are phases
 * of their own) is measured over those phases too: the totals of this record
 * are not a partition of the `decide` phase time. For a deadline-bounded race,
 * the duration ends when that race settles, so a timeout is recorded at the
 * deadline even while the underlying call continues in the background.
 */
class DecideCallTimer {
  private readonly byKind = new Map<ConductorDecideCallKind, { count: number; totalMs: number; maxMs: number }>();

  constructor(private readonly clock: () => number) {}

  /** Awaits the call once and records its duration under its kind. */
  async measure<T>(kind: ConductorDecideCallKind, call: () => Promise<T>): Promise<T> {
    const started = this.read();
    try {
      return await call();
    } finally {
      const ended = this.read();
      if (started !== null && ended !== null && ended >= started) {
        this.add(kind, ended - started);
      }
    }
  }

  /** The record: one entry per kind that kept a sample, in the fixed kind order. */
  entries(): readonly ConductorDecideCallTiming[] {
    const out: ConductorDecideCallTiming[] = [];
    for (const kind of CONDUCTOR_DECIDE_CALL_KINDS) {
      const acc = this.byKind.get(kind);
      if (acc !== undefined) {
        out.push({ kind, count: acc.count, totalMs: Math.round(acc.totalMs), maxMs: Math.round(acc.maxMs) });
      }
    }
    return out;
  }

  /** The clock's reading, or null when it throws or is not a finite number. */
  private read(): number | null {
    try {
      const value = this.clock();
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    } catch {
      // A throwing clock drops the sample; it never fails the pass.
      return null;
    }
  }

  /** Adds one kept sample to its kind. */
  private add(kind: ConductorDecideCallKind, ms: number): void {
    const acc = this.byKind.get(kind) ?? { count: 0, totalMs: 0, maxMs: 0 };
    acc.count += 1;
    acc.totalMs += ms;
    acc.maxMs = Math.max(acc.maxMs, ms);
    this.byKind.set(kind, acc);
  }
}

/**
 * PASSDECIDE-1: the pass result with the `decide` call timings beside the
 * pass's other facts. The measurements travel with the result as a
 * non-enumerable property, so existing result comparisons and JSON output
 * keep seeing the unchanged decision facts.
 */
export type RunConductorPassResultWithDecideCalls = RunConductorPassResult & {
  /**
   * The calls the pass awaited inside `decide`, per kind. Absent when the pass
   * was refused before it completed.
   */
  readonly decideCalls?: readonly ConductorDecideCallTiming[];
};

/**
 * Carries the measurements beside the result without making timing part of
 * the result's public data: the property is non-enumerable, so existing result
 * comparisons and JSON output keep seeing the same decision facts, while a
 * caller that wants the measurements reads the property directly.
 */
function withDecideCalls(
  result: RunConductorPassResult,
  decideCalls: readonly ConductorDecideCallTiming[],
): RunConductorPassResultWithDecideCalls {
  Object.defineProperty(result, 'decideCalls', {
    value: decideCalls,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return result as RunConductorPassResultWithDecideCalls;
}

/**
 * The shared per-pass read handed to `reconcileStallAttention` and
 * `resolveTerminalRunAttention`. One `get()` starts the run list and the
 * journals of all listed runs on first use and returns the same promise
 * afterwards; a failed read rejects both users (each swallows it), and a new
 * holder is made in every pass so nothing is reused across passes.
 */
interface SharedRunRead {
  get(): Promise<{
    records: readonly LaneRunRecord[];
    journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  }>;
}

export interface RunConductorPassDependencies {
  readonly driverLease: ConductorDriverLeasePort;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list' | 'acquireLease' | 'renewLease' | 'releaseLease'>;
  readonly runJournal: RunJournalRunReads;
  readonly halt: ScopedConductorHalt & {
    /** Whether this halt is the credit floor's own; absent reads as no, so every halt stops every action. */
    readonly isCreditHalt?: (state: ConductorHaltState) => Promise<boolean>;
  };
  /**
   * SPEND-1B: the optional real-credit floor checked once at the start of a
   * non-halted pass. A reading below the floor halts the conductor. An
   * unusable reading blocks its pass only from the third in a row. Invalid
   * configuration fails closed and never echoes the configured value. Under
   * any of the three, running attempts are still stopped at their limits and
   * collected (`creditHold`); nothing new is admitted.
   */
  readonly creditFloor?: {
    readonly minUsd: number;
    /** What the floor's halt and its blocked passes hold; absent holds everything but the drain of running lanes. */
    readonly haltScope?: ConductorHaltScope;
    readonly readCredit: (
      timeoutMs: number,
    ) => Promise<{ readonly usd: number } | { readonly unavailable: true }>;
    /** The unusable readings in a row; it outlives the process, so a restart does not begin again at 0. */
    readonly unusableReadings: {
      readonly read: () => Promise<number>;
      readonly write: (count: number) => Promise<void>;
    };
    readonly setHalt: {
      readonly haltForCredit: (nowIso: string, scope?: ConductorHaltScope) => Promise<unknown>;
      /** Keeps when a pass was last blocked, for the approved-order limit and `conductor start`. */
      readonly noteCreditBlock: (blocked: boolean, nowIso: string) => Promise<void>;
      /** Stores a pending halt notice beside the marker and answers the stamp of the credit halt in force. */
      readonly noteCreditNotice?: (notice: {
        readonly kind: CreditHaltNoticeKind;
        readonly summary: string;
      }) => Promise<string | null>;
      /** Reads the pending notice for this very credit halt, without writing or taking a lock. */
      readonly pendingCreditNotice?: (state: ConductorHaltState) => Promise<PendingCreditNotice | null>;
      /** Clears the pending notice only while it still names this stamp. */
      readonly clearCreditNotice?: (haltChangedAtIso: string) => Promise<void>;
    };
    readonly recordAttentionItem?: (
      body: {
        readonly projectId: string;
        readonly kind:
          | 'credit-floor-config-invalid'
          | 'credit-floor-halted'
          | 'credit-floor-unreadable'
          | CreditWarningNoticeKind;
        readonly subject: { readonly kind: 'project'; readonly ref: string };
        readonly workOrderId: null;
        readonly summary: string;
      },
      actor: string,
    ) => Promise<unknown>;
    /** Resolves every open credit-floor notice; called when the balance is good again. */
    readonly resolveAttentionItems?: () => Promise<void>;
    readonly attentionProjectId?: () => Promise<string | null>;
    readonly timeoutMs?: number;
    readonly configError?: true;
    /** The optional warning level above the floor; it raises a notice and halts nothing. */
    readonly warning?: CreditWarningDependencies;
  };
  /** LCY4: the killall halt marker; absent reads as not killall-halted. */
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
  /**
   * LCY4: the trusted Proxy detector (`types.isProxy`, bound in
   * infrastructure). Required: there is no default, so a composition cannot
   * silently omit the guard.
   */
  readonly isProxy: IsProxy;
  readonly resume: Pick<ResumeLaneRunPort, 'applyPendingResume'>;
  readonly advance: AdvanceLaneRunPort;
  /**
   * The pass clock, read fresh before each step; production passes real time,
   * tests a fake. When absent the system clock supplies the time.
   */
  readonly now?: () => string;
  /**
   * PASSDECIDE-1: the millisecond clock the pass times its awaited calls
   * with; production passes real time, tests a fake. When absent the system
   * millisecond clock supplies the time, keeping measurement reads separate
   * from the decision clock: an extra read of `now` would change what a
   * decision sees. A reading that throws, is not a finite number, or answers
   * an earlier value than the start drops that sample only.
   */
  readonly nowMs?: () => number;
  /**
   * The pass sleep, awaited by the session-start gate between a denied start
   * and the run's reserved turn; production passes real time, tests a fake.
   * When absent a `setTimeout` promise supplies the wait.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * The timers of the driver lease renewal while steps run. When absent system
   * timers are used that never keep the process alive.
   */
  readonly leaseTimers?: ConductorLeaseTimers;
  /** How long to space lane session starts through the start gate, in ms. */
  readonly dispatchStaggerMs?: number;
  /**
   * KF-34b: how many live runs one pass advances concurrently. The workers
   * share one start gate, one driver-lease keeper and one latched stop, and
   * take live runs from one queue in list order. Default 1: the serial pass
   * this class has always been; nothing changes until an operator opts in.
   */
  readonly passConcurrency?: number;
  /**
   * PT1a: raise one `stall:<runId>` attention item per run parked longer than
   * `stallAfterMinutes`, refresh it on later passes and clear it when the run
   * leaves `parked`. Absent: the pass raises and clears nothing.
   */
  readonly stallAttention?: StallAttentionPort;
  /**
   * H21: the orphan pull request reconciliation, run after the stall attention on
   * every completed pass. It bounds itself (interval, one at a time, deadline), is
   * awaited only up to `orphanReconcileDeadlineMs` and never fails the pass.
   */
  readonly orphanPullRequests?: ReconcileOrphanPullRequestsPort;
  /** H21: how long a pass waits for the orphan reconciliation; default 30000. */
  readonly orphanReconcileDeadlineMs?: number;
  /**
   * ORR1: the orphan capacity reservation reaper, run once on every completed pass with
   * `releaseUnstartedNoAttempt` so a start that crashed after its reserve and before its
   * attempt write stops holding a slot. Awaited only up to `orphanReservationsDeadlineMs`;
   * a refusal, a throw or a timeout never fails the pass. Absent: the pass reaps nothing.
   */
  readonly orphanReservations?: Pick<ReapOrphanReservationsPort, 'reapOrphanReservations'>;
  /** ORR1: how long a pass waits for the orphan reservation reaper; default 30000. */
  readonly orphanReservationsDeadlineMs?: number;
  /**
   * HLD1b3: the held work-order release, run once on every completed pass that is not halted.
   * Awaited only up to `releaseHeldDeadlineMs`; the answer is advisory and never read, and a
   * throw, a rejection or a timeout never fails the pass. Absent: the pass releases nothing.
   */
  readonly releaseHeldWorkOrders?: (nowIso: string) => Promise<unknown>;
  /**
   * The waiting start step, run once on every completed pass, halted or not (cleanup runs under a halt), after the held
   * release and under the same deadline and swallow rules. `mayStart` answers false under any halt and when a halt
   * marker cannot be read. Absent: the pass does nothing for waiting starts.
   */
  readonly startWaitingUnits?: (nowIso: string, mayStart: () => Promise<boolean>) => Promise<unknown>;
  /**
   * C2: the approved work-order expiry, run once on every completed pass that is not halted, under the
   * same deadline and swallow rules as the held release. Absent: the pass expires nothing.
   */
  readonly expireApprovedWorkOrders?: (nowIso: string) => Promise<unknown>;
  /**
   * C4: the per-(host, runner) preflight, run once at the start of every pass that is not halted, before any
   * admission, under the same deadline and swallow rules as the held release. Absent: nothing is probed.
   * The hook hands `track` any work it may stop waiting for: no lease is released before that work settled.
   */
  readonly preflightRunnerPairs?: (nowIso: string, track?: (work: Promise<unknown>) => void) => Promise<unknown>;
  /** HLD1b3: how long a pass waits for the held release; default 30000, invalid values fall back. */
  readonly releaseHeldDeadlineMs?: number;
  /**
   * CB51: told when the driver lease release after a failed pass is refused, throws or is
   * skipped. The release failure never replaces the pass's own error; this callback is how
   * it is reported. A throw
   * from the callback is swallowed. Absent: the failure is dropped.
   */
  readonly onDriverLeaseReleaseFailure?: (error: unknown) => void;
  /** PT1a: reads the stalled run's project id for its attention item; a run whose work order is unreadable raises nothing. */
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  /** PT1a: `policy.daemon.stallAfterMinutes`; absent reads as the default (30). */
  readonly stallAfterMinutes?: number;
  /**
   * B2: one automatic resume per run for a park of an eligible reason older
   * than `afterMinutes`. Absent: the pass resumes nothing.
   */
  /**
   * PF2: the phantom-run guard. Once per pass, one batched existence probe of the
   * worktree each active run records (never one probe per call); a run whose
   * worktree is absent on its recorded host, or which records none past the
   * grace window, is advanced with `worktreePhantom` so the decider parks it
   * `no-worktree`. A probe that did not answer never parks. Both ports are
   * required for the guard; absent, the pass guards nothing.
   */
  readonly phantomGuard?: {
    readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
    readonly worktreeExistence: WorktreeExistencePort;
    /** `policy.conductor.phantomRunGraceMinutes`; absent reads as 15. */
    readonly graceMinutes?: number;
    /** Consecutive unknown answers before an attention item is raised; absent reads as 3. */
    readonly maxUnknowns?: number;
    /**
     * PF2: how long one batched existence probe may take; a probe that outlasts it
     * counts as unknown for every requested run (never absent, never a park). Absent
     * reads as 20000; a value above 300000 is clamped to it.
     */
    readonly probeDeadlineMs?: number;
  };
  readonly autoEscalate?: {
    readonly resume: Pick<ResumeLaneRunPort, 'requestResume'>;
    readonly newUlid: () => string;
    readonly afterMinutes: number;
  };
}

type CreditFloorDependencies = NonNullable<RunConductorPassDependencies['creditFloor']>;
type CreditFloorAttentionKind = Parameters<NonNullable<CreditFloorDependencies['recordAttentionItem']>>[0]['kind'];

/** SPEND-1B: the unusable reading in a row from which a pass is blocked. */
const CREDIT_UNUSABLE_LIMIT = 3;

/** The floor's balance in dollars (negative when overdrawn), or null when it is not a finite amount. */
async function readCreditUsd(floor: CreditFloorDependencies): Promise<number | null> {
  try {
    const reading = await floor.readCredit(floor.timeoutMs ?? 5000);
    return 'usd' in reading && Number.isFinite(reading.usd) ? reading.usd : null;
  } catch {
    return null;
  }
}

/**
 * Count this pass's reading; a usable one resets the count. True when it is at least the third unusable
 * reading in a row. A count that cannot be read or saved counts as reached, so it never hides a broken reading.
 */
async function reachedUnusableLimit(floor: CreditFloorDependencies, usable: boolean): Promise<boolean> {
  const before = await floor.unusableReadings.read().catch(() => null);
  const count = usable ? 0 : Math.min((before ?? CREDIT_UNUSABLE_LIMIT) + 1, CREDIT_UNUSABLE_LIMIT);
  if (count !== before) {
    try {
      await floor.unusableReadings.write(count);
    } catch {
      return !usable;
    }
  }
  return count >= CREDIT_UNUSABLE_LIMIT;
}

/** B2: most automatic resumes one pass requests. */
const AUTO_ESCALATE_MAX_PER_PASS = 10;

/** PF2: the default bound on one batched existence probe. */
export const PHANTOM_PROBE_DEADLINE_DEFAULT_MS = 20_000;
/** PF2: the longest probe bound a caller may ask for; a larger value is clamped to it. */
export const PHANTOM_PROBE_DEADLINE_MAX_MS = 300_000;

/** The probe bound: a positive integer of at most the maximum, else the default. */
function phantomProbeDeadlineMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return PHANTOM_PROBE_DEADLINE_DEFAULT_MS;
  }
  return Math.min(value, PHANTOM_PROBE_DEADLINE_MAX_MS);
}

const DEFAULT_DISPATCH_STAGGER_MS = 20_000;

const ID_MAX_BYTES = 256;

/** The production sleep: a `setTimeout` promise. Tests inject a fake instead. */
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A non-empty id of at most 256 bytes: the driver holder rule. */
function isValidHolderId(value: string): boolean {
  return value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= ID_MAX_BYTES;
}

/** `nowIso` advanced by the driver lease window, normalised. */
/** An admission wait that reserved capacity in that very step, taken once per run turn (SAMEPASS-START). */
function continuesAfterAdmission(step: AdvanceLaneRunResult, alreadyContinued: boolean): boolean {
  return !alreadyContinued && step.outcome === 'waiting' && step.reason === 'admission' && step.admitted === true;
}

function leaseUntilIso(nowIso: string): string {
  return new Date(Date.parse(nowIso) + CONDUCTOR_LEASE_MS).toISOString();
}


/** One run's turn: its report, its attention items, and the stop that ended the pass, if any. */
type RunOutcome = {
  readonly report: ConductorRunReport;
  readonly attention: ConductorAttentionItem[];
  readonly stop: null | 'driver-lease-held' | 'driver-lease-refused' | 'invalid-request';
};

/** The per-pass context `advanceRun` shares with the run loop. */
interface AdvanceRunContext {
  readonly request: RunConductorPassRequest;
  readonly halted: boolean;
  readonly startGate: SessionStartSpacing;
  readonly driverKeeper: ConductorDriverLeaseKeeper;
  /** The pass-start now: reused for the first live run's first lease decision. */
  readonly passNowIso: string;
  /** PF2: the runs the phantom guard decided to park this pass. */
  readonly phantomRunIds: ReadonlySet<string>;
  /** SPEND-1B: the credit floor blocked this pass, so it admits no action even if the marker reads clear. */
  readonly creditHaltedForPass: boolean;
  /**
   * KF-34b: the pass's one latched stop. A worker sets it on a driver-lease
   * loss, an invalid clock or its own rejection; once set, no worker starts
   * another step. A step already in flight finishes and is reported.
   */
  readonly control: PassControl;
  /** PASSDECIDE-1: the pass's record of the calls it awaits inside `decide`. */
  readonly timings: DecideCallTimer;
}

/** The shared latched stop of one pass's worker pool (KF-34b). */
interface PassControl {
  /** Latch the stop; later calls keep the first latch. */
  readonly stop: () => void;
  /** True once any worker latched the stop. */
  readonly isStopped: () => boolean;
  /** Record a per-step halt read, so the pass reports a halt it acted under. */
  readonly noteHalt: (halted: boolean) => void;
  /** True when any per-step halt read in this pass saw the marker set. */
  readonly sawHalted: () => boolean;
  /** LCY4: record a per-step killall halt read. */
  readonly noteKillallHalt: (halted: boolean) => void;
  /** LCY4: true when this pass's pass-start or any per-step read saw the killall marker. */
  readonly sawKillallHalted: () => boolean;
  /** Claim one of the pass's same-pass starts; false once the pass limit is spent. Check and count are one synchronous step, so concurrent workers never exceed the limit. */
  readonly claimContinuedStart: () => boolean;
}

export class RunConductorPassUseCase implements RunConductorPassPort {
  constructor(private readonly deps: RunConductorPassDependencies) {}

  /** LCY4: the injected Proxy detector; a non-function or throwing detector refuses (reports a Proxy). */
  private proxyDetector(): IsProxy {
    const injected = this.deps.isProxy;
    if (typeof injected !== 'function') {
      return () => true;
    }
    return (value: unknown): boolean => {
      try {
        return injected(value) !== false;
      } catch {
        return true;
      }
    };
  }

  /**
   * SPEND-1B: apply the optional real-credit floor once at pass start.
   * Returns true when the pass must admit no action. A below-floor or invalid
   * floor also latches the conductor halt marker, which only an operator lifts;
   * the third unusable reading in a row, and each one after it, blocks only its
   * own pass and never changes the marker; the first two let the pass run.
   * Never called while a halt is in force, and setting the marker over a halt
   * recorded meanwhile leaves that record as it is.
   */
  private async applyCreditFloor(passNowIso: string): Promise<boolean> {
    const floor = this.deps.creditFloor;
    if (floor === undefined) {
      return false;
    }
    const invalidFloor =
      floor.configError === true ||
      !Number.isFinite(floor.minUsd) ||
      floor.minUsd <= 0 ||
      floor.minUsd > 10_000;
    if (invalidFloor) {
      await this.haltForCreditWithNotice(
        floor,
        passNowIso,
        'credit-floor-config-invalid',
        'Conductor credit-floor configuration is invalid; dispatch is halted. Running lanes are still stopped at their limits and collected. Correct it, restart the driver, then lift it with: conductor halt --lift',
      );
      return true;
    }

    const usd = await readCreditUsd(floor);
    const unusableLimitReached = await reachedUnusableLimit(floor, usd !== null);
    if (usd !== null || unusableLimitReached) {
      // Best effort: a note that cannot be written never changes this pass's decision.
      await floor.setHalt.noteCreditBlock(usd === null, passNowIso).catch(() => undefined);
    }
    if (usd === null) {
      if (!unusableLimitReached) {
        return false;
      }
      await this.recordCreditFloorAttention(
        floor,
        'credit-floor-unreadable',
        'Provider credit balance could not be read as a usable amount in at least three passes in a row; each such pass admits nothing new, and dispatch resumes by itself on the next usable reading.',
      );
      return true;
    }
    if (usd < floor.minUsd) {
      await this.haltForCreditWithNotice(
        floor,
        passNowIso,
        'credit-floor-halted',
        `Provider credit balance $${usd.toFixed(2)} is below the configured floor $${floor.minUsd.toFixed(2)}; conductor dispatch is halted; running lanes are still stopped at their limits and collected. After a top-up, lift it with: conductor halt --lift`,
      );
      return true;
    }
    await this.resolveCreditFloorAttention(floor);
    await this.creditWarning.observe(floor, usd);
    return false;
  }

  private readonly creditWarning = new CreditBalanceWarning();

  /** Whether an open credit-floor notice may exist: unknown after a start, so the first good reading looks once. */
  private creditNoticeMayBeOpen = true;

  /** Set the floor's halt, note the notice, raise it, then clear only after it was stored. */
  private async haltForCreditWithNotice(
    floor: CreditFloorDependencies, passNowIso: string, kind: CreditHaltNoticeKind, summary: string,
  ): Promise<void> {
    const setHalt = floor.setHalt;
    await setHalt.haltForCredit(passNowIso, floor.haltScope);
    const mayNote =
      floor.recordAttentionItem !== undefined &&
      floor.attentionProjectId !== undefined &&
      setHalt.noteCreditNotice !== undefined &&
      setHalt.clearCreditNotice !== undefined;
    // The store's own methods are called on the store: the live ones use `this`.
    const stamp = mayNote
      ? await boundedNoticeCall(async () => (await setHalt.noteCreditNotice?.({ kind, summary })) ?? null).catch(() => null)
      : null;
    const stored = await this.recordCreditFloorAttention(floor, kind, summary);
    if (stamp !== null && stored) {
      await boundedNoticeCall(async () => {
        await setHalt.clearCreditNotice?.(stamp);
      }).catch(() => undefined);
    }
  }

  /**
   * One halted pass: raise and clear a notice left beside the marker by an earlier process. A stored
   * notice that cannot be read raises one notice of its own instead: the conductor stands still, and the
   * owner has to learn that even when the stored reason is gone. The file stays: a later pass says it
   * again, and the store keeps one item for that kind and project.
   */
  private async repeatCreditNoticeIfPending(state: ConductorHaltState): Promise<void> {
    const floor = this.deps.creditFloor;
    if (floor === undefined) return;
    const setHalt = floor.setHalt;
    if (setHalt.pendingCreditNotice === undefined) return;
    try {
      const pending = await boundedNoticeCall(async () => (await setHalt.pendingCreditNotice?.(state)) ?? null);
      if (pending === null || pending.status === 'none') return;
      if (pending.status === 'unreadable') {
        await this.recordCreditFloorAttention(floor, 'credit-floor-halted', CREDIT_NOTICE_UNREADABLE_SUMMARY);
        return;
      }
      const notice = pending.notice;
      if (!(await this.recordCreditFloorAttention(floor, notice.kind, notice.summary))) return;
      await boundedNoticeCall(async () => {
        await setHalt.clearCreditNotice?.(notice.haltChangedAtIso);
      }).catch(() => undefined);
    } catch {
      // The repeat is advisory; it changes no decision of the pass.
    }
  }

  /** The balance is good: resolve the credit-floor notices. A failure is swallowed and the next good reading repeats it. */
  private async resolveCreditFloorAttention(floor: CreditFloorDependencies): Promise<void> {
    const resolve = floor.resolveAttentionItems;
    if (!this.creditNoticeMayBeOpen || resolve === undefined) {
      return;
    }
    try {
      await boundedNoticeCall(() => resolve.call(floor));
      this.creditNoticeMayBeOpen = false;
    } catch {
      // The notice is advisory; the pass goes on.
    }
  }

  /** Raise one keyed credit-floor notice; false when it was not stored (throw, timeout, refusal, no project). */
  private async recordCreditFloorAttention(
    floor: CreditFloorDependencies,
    kind: CreditFloorAttentionKind,
    summary: string,
  ): Promise<boolean> {
    const record = floor.recordAttentionItem;
    const projectIdOf = floor.attentionProjectId;
    if (record === undefined || projectIdOf === undefined) {
      return false;
    }
    this.creditNoticeMayBeOpen = true;
    try {
      const projectId = await boundedNoticeCall(() => projectIdOf());
      if (projectId === null) {
        return false;
      }
      const answer = await boundedNoticeCall(() =>
        record(
          {
            projectId,
            kind,
            subject: { kind: 'project', ref: projectId },
            workOrderId: null,
            summary,
          },
          'fleet-v2-conductor',
        ),
      );
      return !isRefusal(answer);
    } catch {
      // The notice is best-effort; the pass's halt decision still stands.
      return false;
    }
  }

  /** B2: `<runId>#<parkCount>` already requested by this process, so a refusal is tried once per park. */
  private readonly autoEscalateTried = new Set<string>();

  /** PF2: consecutive unknown probe answers per run; a definite answer or a run leaving the live set clears it. */
  private readonly phantomUnknowns = new Map<string, number>();

  /**
   * PF2: consecutive absent probe answers per run. One absent reading is not a
   * proof, so the run parks only on the second consecutive one; a definite
   * answer (or a gap) and a run leaving the live set clear the count.
   */
  private readonly phantomAbsents = new Map<string, number>();

  /**
   * PF2: the runs whose recorded worktree is missing. One batched probe per pass
   * covers every active run that records a placement; a run with none is judged
   * by the grace window alone. The probe is bounded by `probeDeadlineMs`: a
   * probe that throws, answers short or never settles is `unknown`, which never
   * parks (it counts toward an attention item after `maxUnknowns`). An absent
   * answer parks only on the second consecutive one.
   */
  private async probePhantomRuns(
    liveRuns: readonly LaneRunRecord[],
    journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
    passNowIso: string,
    attention: ConductorAttentionItem[],
    timings: DecideCallTimer,
  ): Promise<ReadonlySet<string>> {
    const config = this.deps.phantomGuard;
    const parks = new Set<string>();
    if (config === undefined) {
      return parks;
    }
    try {
      interface Candidate {
        readonly record: LaneRunRecord;
        readonly state: string;
        readonly enteredAtIso: string | null;
        readonly request: WorktreeExistenceRequest | null;
        /** False when the attempt could not be read: nothing is known about its placement. */
        readonly readable: boolean;
      }
      const candidates: Candidate[] = [];
      for (const record of liveRuns) {
        const entries = journals.get(record.runId) ?? [];
        const state = laneRunJournalState(entries, record.runId);
        if (!isPhantomGuardState(state) || laneRunJournalPendingIntent(entries, record.runId) !== null) {
          continue;
        }
        let enteredAtIso: string | null = null;
        for (const entry of entries) {
          if (entry.kind === 'conduct' && entry.runId === record.runId && entry.state === state) {
            enteredAtIso = entry.recordedAtIso;
          }
        }
        let request: WorktreeExistenceRequest | null = null;
        let readable = true;
        const latestId = record.attemptIds.length === 0 ? undefined : record.attemptIds[record.attemptIds.length - 1];
        if (latestId !== undefined) {
          try {
            const attempt = await timings.measure('attempt-read', async () =>
              await config.attemptRepo.findAttemptById(latestId),
            );
            if (attempt === null || typeof attempt !== 'object') {
              readable = false;
            } else if (
              runnerHasHostName(attempt.runner) &&
              attempt.runner !== null &&
              attempt.runner !== undefined &&
              typeof attempt.worktreePath === 'string' &&
              attempt.worktreePath.trim() !== ''
            ) {
              request = { runner: attempt.runner, worktreePath: attempt.worktreePath };
            }
          } catch {
            readable = false;
          }
        }
        candidates.push({ record, state, enteredAtIso, request, readable });
      }
      const requests = candidates.flatMap((candidate) => (candidate.request === null ? [] : [candidate.request]));
      let answers: readonly unknown[] = [];
      if (requests.length > 0) {
        // PF2: the probe is bounded. A probe that throws, answers short or never
        // settles is unknown for every requested run: never absent, never a park.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<readonly unknown[]>((resolve) => {
            timer = setTimeout(() => resolve([]), phantomProbeDeadlineMs(config.probeDeadlineMs));
          });
          const probed: unknown = await timings.measure('worktree-probe', async () =>
            await Promise.race([
              Promise.resolve(config.worktreeExistence.probeExistence(requests)),
              timeout,
            ]),
          );
          answers = Array.isArray(probed) && probed.length === requests.length ? probed : [];
        } catch {
          answers = [];
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      let next = 0;
      const live = new Set<string>();
      for (const candidate of candidates) {
        const runId = candidate.record.runId;
        live.add(runId);
        let existence: 'present' | 'absent' | 'unknown' | null = null;
        if (candidate.request !== null) {
          const answer = answers[next];
          next += 1;
          existence = answer === 'present' || answer === 'absent' ? answer : 'unknown';
        }
        // An attempt that could not be read says nothing about placement: unknown, never "no worktree".
        const verdict = decidePhantomRun({
          state: candidate.state,
          enteredAtIso: candidate.enteredAtIso,
          nowIso: passNowIso,
          hasPlacement: candidate.request !== null || !candidate.readable,
          existence: candidate.readable ? existence : 'unknown',
          graceMinutes: config.graceMinutes ?? PHANTOM_GRACE_MINUTES_DEFAULT,
          priorUnknowns: this.phantomUnknowns.get(runId) ?? 0,
          maxUnknowns: config.maxUnknowns ?? PHANTOM_MAX_UNKNOWNS_DEFAULT,
          priorAbsents: this.phantomAbsents.get(runId) ?? 0,
          minAbsents: PHANTOM_MIN_ABSENTS_DEFAULT,
        });
        if (verdict === 'park') {
          parks.add(runId);
          this.phantomUnknowns.delete(runId);
          this.phantomAbsents.delete(runId);
        } else if (verdict === 'absent-retry') {
          this.phantomAbsents.set(runId, (this.phantomAbsents.get(runId) ?? 0) + 1);
          this.phantomUnknowns.delete(runId);
        } else if (verdict === 'unknown-retry' || verdict === 'unknown-attention') {
          this.phantomUnknowns.set(runId, (this.phantomUnknowns.get(runId) ?? 0) + 1);
          // A gap breaks the absent streak: an unanswered probe is not an absent one.
          this.phantomAbsents.delete(runId);
          if (verdict === 'unknown-attention') {
            attention.push({ runId, kind: 'worktree-probe-unknown' });
          }
        } else {
          this.phantomUnknowns.delete(runId);
          this.phantomAbsents.delete(runId);
        }
      }
      for (const runId of [...this.phantomUnknowns.keys()]) {
        if (!live.has(runId)) {
          this.phantomUnknowns.delete(runId);
        }
      }
      for (const runId of [...this.phantomAbsents.keys()]) {
        if (!live.has(runId)) {
          this.phantomAbsents.delete(runId);
        }
      }
    } catch {
      // Swallowed on purpose: the guard is advisory and the next pass repeats it.
      // Only the parks of this pass are dropped; the counts of the runs it did
      // read are left as they are.
      parks.clear();
    }
    return parks;
  }

  async runPass(request: RunConductorPassRequest): Promise<RunConductorPassResultWithDecideCalls> {
    if (!isValidHolderId(request.holderId)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    // Taking the driver lease at the start of the pass goes through the keeper.
    const driverKeeper = new ConductorDriverLeaseKeeper({
      driverLease: this.deps.driverLease,
      holderId: request.holderId,
      now: () => this.nowIso(),
    });
    const renewal = new ConductorDriverLeaseRenewal({
      keeper: driverKeeper,
      timers: this.deps.leaseTimers,
      // A renewal the pass gave up on may still write: the store then extends only this driver's own lease,
      // to five minutes from that renewal's start, and refuses it once another driver took the lease. It would
      // also extend a lease released meanwhile, so no lease is released before the renewal settled.
      track: (work) => void this.trackStep(work),
    });
    try {
      const held = await this.runPassHolding(request, driverKeeper, renewal);
      await renewal.stop();
      const loss = driverKeeper.lost();
      const result: RunConductorPassResultWithDecideCalls =
        held.outcome === 'completed' && loss !== null ? { outcome: 'refused', reason: loss.reason } : held;
      if (result.outcome === 'refused') {
        // A refusal after a step was started (a worker stopped, a lease was lost) returns
        // without throwing; bounded steps that outran their deadline are awaited before the
        // pass returns, so no caller releases a lease while one still runs. The wait is
        // bounded; `releaseLeases` checks again and releases nothing while a step is live.
        await this.settleOutrunSteps();
      }
      return result;
    } catch (error) {
      await renewal.stop();
      // CB51: a pass that throws (a store lock timeout, an aborted step) frees the driver lease
      // it took, so it does not stay live until its window lapses. A pass that returns, completed
      // or refused, keeps the lease held across the pause before the next pass, so a second
      // driver cannot step in between passes. The original error is always the one rethrown.
      await this.releaseDriverLeaseAfterFailure(request, driverKeeper);
      throw error;
    }
  }

  /**
   * CB51: release the driver lease under the fence this pass's keeper held, once the pass's
   * deadline-bounded steps that outran their deadline have settled (they may write, so they
   * must not run unfenced). If they are still running after the wait, the lease is left to
   * lapse and that is reported. The port refuses a stale fence or another holder, so a lease
   * another driver took over is never freed. A refusal or a throw is reported through
   * `onDriverLeaseReleaseFailure` and never thrown over the pass's error.
   */
  private async releaseDriverLeaseAfterFailure(
    request: RunConductorPassRequest,
    driverKeeper: ConductorDriverLeaseKeeper,
  ): Promise<void> {
    const fence = driverKeeper.heldFence();
    if (fence === null) {
      return;
    }
    try {
      if (!(await this.settleOutrunSteps())) {
        this.reportDriverLeaseReleaseFailure(new Error('driver lease not released: a bounded step is still running'));
        return;
      }
      const result = await this.deps.driverLease.release({ holderId: request.holderId, fence, nowIso: this.nowIso() });
      if (result.outcome === 'refused') {
        this.reportDriverLeaseReleaseFailure(new Error(`driver lease release refused: ${result.reason}`));
      }
    } catch (error) {
      this.reportDriverLeaseReleaseFailure(error);
    }
  }

  private reportDriverLeaseReleaseFailure(error: unknown): void {
    try {
      this.deps.onDriverLeaseReleaseFailure?.(error);
    } catch {
      // Swallowed on purpose: reporting must not mask the pass's error.
    }
  }

  /**
   * The bounded steps, and the work they handed over, that are still running. Each entry removes itself before it
   * settles, so whoever awaited it finds it gone.
   */
  private readonly outrunSteps = new Set<Promise<unknown>>();

  /** Track a bounded step so the error path can wait for it; returns the same promise. */
  private trackStep<T>(step: Promise<T>): Promise<T> {
    const tracked: Promise<unknown> = step
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.outrunSteps.delete(tracked));
    this.outrunSteps.add(tracked);
    return step;
  }

  /** Wait until nothing is tracked, work added during the wait included. */
  private async drainOutrunSteps(): Promise<true> {
    while (this.outrunSteps.size > 0) {
      await Promise.allSettled([...this.outrunSteps]);
    }
    return true;
  }

  /** True when every tracked step has settled within the bound (30 s), false when one is still running. */
  private async settleOutrunSteps(): Promise<boolean> {
    if (this.outrunSteps.size === 0) {
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 30_000);
      });
      return await Promise.race([this.drainOutrunSteps(), timeout]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async runPassHolding(
    request: RunConductorPassRequest,
    driverKeeper: ConductorDriverLeaseKeeper,
    renewal: ConductorDriverLeaseRenewal,
  ): Promise<RunConductorPassResultWithDecideCalls> {
    // PASSDECIDE-1: this pass's record of the calls it awaits inside `decide`.
    // Its own clock keeps the measurement reads out of the decision clock.
    const timings = new DecideCallTimer(this.deps.nowMs ?? Date.now);
    const initial = await timings.measure('driver-lease', async () => await driverKeeper.renew());
    if (initial.outcome === 'invalid-clock') {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (initial.outcome === 'lost') {
      return { outcome: 'refused', reason: initial.reason };
    }
    const passNowIso = initial.nowIso;
    renewal.start();

    // LCY4: the killall halt marker is read at pass start; an absent port
    // reads as not halted, everything else fails closed.
    const haltState = await timings.measure('halt-read', async () => await this.deps.halt.read());
    const conductorHalted = isConductorHalted(haltState);
    const killallHalted = await timings.measure('killall-halt-read', async () =>
      await isKillallHalted(this.deps.killallHalt, this.proxyDetector()),
    );
    const markerHalted = conductorHalted || killallHalted;
    const creditHaltedForPass = await timings.measure('credit-floor', async () => {
      if (!markerHalted) {
        return await this.applyCreditFloor(passNowIso);
      }
      if (conductorHalted) {
        await this.repeatCreditNoticeIfPending(haltState);
      }
      return false;
    });
    const halted = markerHalted || creditHaltedForPass;

    const runs = await timings.measure('run-list', async () => await this.deps.runRepo.list());
    // One grouped journal read for the whole pass (EX-3a): the filtering reads
    // the entries per run from a single store read. The map is kept: the start
    // gate's seed reads the latest session-start intent from it, so the
    // journals are never read twice.
    const journalEntriesByRun = await timings.measure('run-journal-read', async () =>
      await journalsForRuns(
        this.deps.runJournal,
        runs.map((record) => record.runId),
      ),
    );
    const liveRuns = runs.filter((record) => {
      const state = laneRunJournalState(journalEntriesByRun.get(record.runId) ?? [], record.runId);
      return !(LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
    });

    const attention: ConductorAttentionItem[] = [];
    if (!halted) {
      await this.autoEscalateParks(liveRuns, journalEntriesByRun, passNowIso, attention, timings);
    }

    // One gate per pass, seeded with the latest recorded session start among the
    // dispatch, brief-check and code-review intents the filtering reads already
    // carried: a start is spaced from one the previous pass or process made.
    // An unparseable recordedAtIso is skipped, so it never seeds the gate (not
    // even with the pass time): the gate starts unseeded, as before KF-34a2.
    let lastStartMs: number | null = null;
    let lastStartIso: string | null = null;
    for (const entries of journalEntriesByRun.values()) {
      for (const entry of entries) {
        if (entry.kind !== 'intent' || entry.key === null) {
          continue;
        }
        const parsed = parseLaneRunKey(entry.key);
        if (
          parsed !== null &&
          parsed.kind === 'step' &&
          (parsed.step === 'dispatch' || parsed.step === 'brief-check' || parsed.step === 'code-review')
        ) {
          const recordedMs = Date.parse(entry.recordedAtIso);
          if (!Number.isNaN(recordedMs) && (lastStartMs === null || recordedMs > lastStartMs)) {
            lastStartMs = recordedMs;
            lastStartIso = entry.recordedAtIso;
          }
        }
      }
    }
    // Clamp the seed to this pass's now: a start recorded in the future (clock
    // stepped back, skewed process) makes the first wait at most dispatchStaggerMs.
    const seedIso =
      lastStartIso === null || lastStartMs === null || lastStartMs <= Date.parse(passNowIso)
        ? lastStartIso
        : passNowIso;
    const startGate = new SessionStartSpacing(
      this.deps.dispatchStaggerMs ?? DEFAULT_DISPATCH_STAGGER_MS,
      seedIso,
    );

    const reports: ConductorRunReport[] = [];

    let stopped = false;
    let haltedSeen = halted;
    let killallHaltedSeen = killallHalted;
    let continuedStarts = 0;
    const control: PassControl = {
      claimContinuedStart: (): boolean => {
        if (continuedStarts >= CONDUCTOR_MAX_CONTINUED_STARTS_PER_PASS) {
          return false;
        }
        continuedStarts += 1;
        return true;
      },
      stop: (): void => {
        stopped = true;
      },
      // A loss the renewal timer found stops the pass like one found before a step.
      isStopped: (): boolean => stopped || driverKeeper.lost() !== null,
      noteHalt: (stepHalted: boolean): void => {
        if (stepHalted) {
          haltedSeen = true;
        }
      },
      sawHalted: (): boolean => haltedSeen,
      noteKillallHalt: (stepKillallHalted: boolean): void => {
        if (stepKillallHalted) {
          killallHaltedSeen = true;
        }
      },
      sawKillallHalted: (): boolean => killallHaltedSeen,
    };
    if (!halted) {
      await this.runBoundedStep('runner-preflight', timings, this.deps.preflightRunnerPairs, passNowIso);
    }
    const phantomRunIds = halted
      ? new Set<string>()
      : await this.probePhantomRuns(liveRuns, journalEntriesByRun, passNowIso, attention, timings);
    const ctx: AdvanceRunContext = {
      request,
      halted,
      startGate,
      driverKeeper,
      passNowIso,
      control,
      phantomRunIds,
      creditHaltedForPass,
      timings,
    };

    // KF-34b: the pass's worker pool. `passConcurrency` workers (default 1, the
    // serial pass) take live runs from one queue in list order; each runs
    // `advanceRun` for one run at a time. They share the pass's one start
    // gate, one driver-lease keeper and one latched stop.
    // A non-finite value (NaN, Infinity) means the default 1, never zero workers.
    const requestedConcurrency = this.deps.passConcurrency ?? 1;
    const passConcurrency = Number.isFinite(requestedConcurrency) ? Math.max(1, Math.trunc(requestedConcurrency)) : 1;
    const outcomes: (RunOutcome | undefined)[] = new Array(liveRuns.length).fill(undefined);
    let rejection: { readonly error: unknown } | null = null;
    let nextIndex = 0;
    const runWorker = async (): Promise<void> => {
      for (;;) {
        if (control.isStopped()) {
          return;
        }
        const index = nextIndex;
        if (index >= liveRuns.length) {
          return;
        }
        nextIndex += 1;
        let outcome: RunOutcome;
        try {
          outcome = await this.advanceRun(liveRuns[index]!, { ...ctx, isFirstRun: index === 0, control });
        } catch (error) {
          // A worker's rejection latches the stop so its siblings start no new
          // step; the error itself is rethrown only after every worker joined.
          rejection ??= { error };
          control.stop();
          return;
        }
        outcomes[index] = outcome;
        if (outcome.stop !== null) {
          control.stop();
        }
      }
    };
    const workers = Array.from({ length: Math.min(passConcurrency, liveRuns.length) }, () => runWorker());
    // Join before returning anything, including a refusal: the CLI's
    // `finally { releaseLeases }` then never releases a run lease while a
    // step on that run is still in flight.
    await Promise.allSettled(workers);
    const thrown = rejection as { readonly error: unknown } | null;
    if (thrown !== null) {
      // The same error type as today's serial pass: the rejection surfaces
      // from `runPass` exactly as an uncaught `advance` error did before.
      throw thrown.error;
    }
    // The stop maps to today's refusal reason, chosen deterministically by run
    // order when several workers stopped.
    let stopReason: RunOutcome['stop'] = null;
    for (const outcome of outcomes) {
      if (outcome !== undefined && outcome.stop !== null) {
        stopReason = outcome.stop;
        break;
      }
    }
    if (stopReason !== null) {
      return { outcome: 'refused', reason: stopReason };
    }
    for (const outcome of outcomes) {
      if (outcome === undefined) {
        continue;
      }
      reports.push(outcome.report);
      attention.push(...outcome.attention);
    }

    const progressed = reports.some(
      (report) =>
        report.outcome === 'advanced' &&
        report.steps.some(
          (step) => step.outcome === 'entered' || step.outcome === 'repaired' || step.outcome === 'acted',
        ),
    );
    const sharedRunRead = this.makeSharedRunRead(timings);
    const beforeMaintenance = await this.renewBeforeMaintenance(driverKeeper, timings);
    if (beforeMaintenance !== null) {
      return beforeMaintenance;
    }
    const maintenance: readonly (() => Promise<void>)[] = [
      () => this.reconcileStallAttention(sharedRunRead, timings),
      () => this.reconcileReservationStalls(timings),
      () => this.resolveTerminalRunAttention(sharedRunRead, timings),
      () => this.reconcileOrphanPullRequests(timings),
      () => this.reapOrphanReservations(this.nowIso(), timings),
      async () => {
        if (!control.sawHalted()) {
          await this.runReleaseHeldWorkOrders(this.nowIso(), timings);
        }
      },
      () => this.runStartWaitingUnits(this.nowIso(), control, timings),
      async () => {
        if (!control.sawHalted()) {
          await this.runExpireApprovedWorkOrders(this.nowIso(), timings);
        }
      },
    ];
    for (const step of maintenance) {
      const loss = driverKeeper.lost();
      if (loss !== null) {
        return { outcome: 'refused', reason: loss.reason };
      }
      await step();
    }
    const result: RunConductorPassResult = {
      outcome: 'completed',
      halted: control.sawHalted(),
      progressed,
      runs: reports,
      attention,
      ...(control.sawKillallHalted() ? { reason: 'killall-halted' as const } : {}),
    };
    // PASSDECIDE-1: the timings travel beside the decision facts, not in them.
    return withDecideCalls(result, timings.entries());
  }

  /** Renew the driver lease once before the maintenance steps; a refusal ends the pass. */
  private async renewBeforeMaintenance(
    driverKeeper: ConductorDriverLeaseKeeper,
    timings: DecideCallTimer,
  ): Promise<Extract<RunConductorPassResult, { readonly outcome: 'refused' }> | null> {
    const renewal = await timings.measure('driver-lease', async () => await driverKeeper.renew());
    if (renewal.outcome === 'invalid-clock') {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (renewal.outcome === 'lost') {
      return { outcome: 'refused', reason: renewal.reason };
    }
    return null;
  }

  /**
   * B2: request one automatic resume (the `web` key, so a human's `cli` resume
   * key is never burned) for each parked run of an eligible reason that has
   * been parked past the threshold and whose journal holds no `web` resume
   * intent. The existing apply step resumes it in this same pass. Every
   * failure is swallowed: the pass never fails because of it.
   */
  private async autoEscalateParks(
    liveRuns: readonly LaneRunRecord[],
    journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
    passNowIso: string,
    attention: ConductorAttentionItem[],
    timings: DecideCallTimer,
  ): Promise<void> {
    const config = this.deps.autoEscalate;
    if (config === undefined) {
      return;
    }
    let requested = 0;
    for (const record of liveRuns) {
      if (requested >= AUTO_ESCALATE_MAX_PER_PASS) {
        return;
      }
      try {
        const entries = journals.get(record.runId) ?? [];
        // A seat-unavailable park at its cap, or one the journal cannot count (a failed label write or read), is
        // retried by an operator only, whatever label an operator put on it: the pass resumes nothing and says so.
        if (
          (record.parked?.reason === 'review-seat-unavailable' || record.parked?.reason === 'second-review-unavailable') &&
          seatParkStateOf(entries, record.runId) !== 'counted'
        ) {
          attention.push({ runId: record.runId, kind: 'seat-park-capped' });
          continue;
        }
        // The bound is per RUN, by design (owner: one automatic retry per run): any
        // `web` resume intent in the run journal, for any park ordinal, spends it.
        const spent = entries.some((entry) => {
          if (entry.kind !== 'intent' || entry.key === null) {
            return false;
          }
          const parsed = parseLaneRunKey(entry.key);
          return parsed !== null && parsed.kind === 'resume' && parsed.via === 'web';
        });
        if (
          !parkAutoEscalationDue({
            record,
            parkedAtIso: parkedAtIsoOf(entries, record.runId),
            nowIso: passNowIso,
            afterMinutes: config.afterMinutes,
            webResumeRecorded: spent,
          })
        ) {
          continue;
        }
        const tried = record.runId + '#' + String(record.parkCount);
        if (this.autoEscalateTried.has(tried)) {
          continue;
        }
        this.autoEscalateTried.add(tried);
        requested += 1;
        const result = await timings.measure('park-resume-request', async () =>
          await config.resume.requestResume({
            runId: record.runId,
            via: 'web',
            entryId: config.newUlid(),
            nowIso: passNowIso,
          }),
        );
        if (result.outcome === 'resume-recorded') {
          attention.push({ runId: record.runId, kind: 'park-auto-escalated' });
        }
      } catch {
        // Swallowed on purpose: the retry is advisory and never fails a pass.
      }
    }
  }

  /**
   * The one shared per-pass read of the runs and their journals, handed
   * to both attention reconciliations after the advances. `get()` starts the
   * read on first use and returns the same promise afterwards, so the runs are
   * listed and the journals read once per pass. A failed read rejects every
   * user; nothing is kept on the use case between passes.
   */
  private makeSharedRunRead(timings: DecideCallTimer): SharedRunRead {
    let read: Promise<{
      records: readonly LaneRunRecord[];
      journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
    }> | null = null;
    return {
      get: () => {
        if (read === null) {
          read = (async () => {
            const records = await timings.measure('run-list', async () => await this.deps.runRepo.list());
            const journals = await timings.measure('run-journal-read', async () =>
              await journalsForRuns(
                this.deps.runJournal,
                records.map((record) => record.runId),
              ),
            );
            return { records, journals };
          })();
        }
        return read;
      },
    };
  }

  /**
   * PT1a: one attention item per stalled run, refreshed every pass and cleared
   * when the run no longer stalls (resumed, ended or its park reset). Reads the
   * runs again after the advances, so a run this pass resumed clears at once.
   * A stall item whose run is absent from the run repository is left open
   * (unknown state, not proven non-stalling). Failure-tolerant like the park notice: a refused call, an unreadable store
   * or a throw never changes the pass, and the next pass converges. A run
   * whose project cannot be read raises nothing and keeps any open item.
   */
  private async reconcileStallAttention(read: SharedRunRead, timings: DecideCallTimer): Promise<void> {
    const port = this.deps.stallAttention;
    const workOrderRepo = this.deps.workOrderRepo;
    if (port === undefined || workOrderRepo === undefined) {
      return;
    }
    try {
      const { records, journals } = await read.get();
      const stalled = stalledRunsOf({
        records,
        journals,
        stallAfterMinutes: this.deps.stallAfterMinutes ?? DEFAULT_STALL_THRESHOLDS.parkedMinutes,
        nowIso: this.nowIso(),
      });
      const stalledIds = new Set<string>();
      for (const view of stalled) {
        stalledIds.add(view.runId);
        const workOrder = await timings.measure('work-order-read', async () =>
          await workOrderRepo.findWorkOrderById(view.workOrderId),
        );
        if (workOrder === null) {
          continue;
        }
        await timings.measure('stall-attention', async () =>
          await port.raiseStallAttention(
            'parkClass' in view
              ? {
                  projectId: workOrder.projectId,
                  workOrderId: view.workOrderId,
                  runId: view.runId,
                  parkClass: view.parkClass,
                  ageMinutes: view.ageMinutes,
                }
              : {
                  projectId: workOrder.projectId,
                  workOrderId: view.workOrderId,
                  runId: view.runId,
                  state: view.state,
                  ageMinutes: view.ageMinutes,
                  lastAdvancedAtIso: view.lastAdvancedAtIso,
                },
          ),
        );
      }
      const open = await timings.measure('stall-attention', async () => await port.listOpenStallAttention());
      if (open.outcome !== 'found') {
        return;
      }
      // U7 fix round: a stall item whose run is no longer in the run
      // repository has unknown state (not proven non-stalling), so it is
      // never cleared here — the same rule `resolveTerminalRunAttention`
      // applies to run-subject items.
      const knownRunIds = new Set(records.map((record) => record.runId));
      for (const item of open.items) {
        if (!stalledIds.has(item.runId) && knownRunIds.has(item.runId)) {
          await timings.measure('stall-attention', async () => await port.clearStallAttention(item));
        }
      }
    } catch {
      // Swallowed on purpose: stall attention is advisory and the next pass repeats it.
    }
  }

  /**
   * Records one `reservation-stall` attention item per long-held empty
   * reservation no run lists, and clears each open item whose reservation is
   * no longer stalled (released or below threshold). Unknown reservations are
   * left untouched. An unavailable reservation or open-list read returns
   * without raising or clearing; every unexpected failure is swallowed.
   */
  private async reconcileReservationStalls(timings: DecideCallTimer): Promise<void> {
    const port = this.deps.stallAttention;
    if (
      port === undefined ||
      port.loadHeldReservations === undefined ||
      port.listOpenReservationStalls === undefined ||
      port.raiseReservationStall === undefined ||
      port.clearReservationStall === undefined
    ) {
      return;
    }
    const loadHeldReservations = port.loadHeldReservations.bind(port);
    const listOpenReservationStalls = port.listOpenReservationStalls.bind(port);
    const raiseReservationStall = port.raiseReservationStall.bind(port);
    const clearReservationStall = port.clearReservationStall.bind(port);
    try {
      const derived = await this.blockedReservationStalls(timings, loadHeldReservations);
      if (derived === null) {
        return;
      }
      const open = await timings.measure('stall-attention', async () => await listOpenReservationStalls());
      if (open.outcome !== 'found') {
        return;
      }
      await this.raiseReservationStalls(derived.stalls, open.items, timings, raiseReservationStall);
      await this.clearReleasedReservationStalls(derived, open.items, timings, clearReservationStall);
    } catch {
      // Swallowed on purpose: reservation stall attention is advisory and the next pass repeats it.
    }
  }

  private async blockedReservationStalls(
    timings: DecideCallTimer,
    loadHeldReservations: () => Promise<LoadHeldReservationsResult>,
  ): Promise<{ readonly stalls: readonly BlockedReservationStall[]; readonly unknownIds: readonly string[] } | null> {
    const loaded = await timings.measure('stall-attention', async () => await loadHeldReservations());
    if (loaded.outcome !== 'read') {
      return null;
    }
    const records = await timings.measure('run-list', async () => await this.deps.runRepo.list());
    const narrowed = narrowRunsForReservations(loaded.reservations, records, this.proxyDetector());
    if (narrowed.outcome !== 'narrowed') {
      return null;
    }
    const derived = blockedReservationStallsOf(
      narrowed.reservations,
      narrowed.runs,
      this.deps.stallAfterMinutes ?? DEFAULT_STALL_THRESHOLDS.parkedMinutes,
      this.nowIso(),
      this.proxyDetector(),
    );
    if (derived.outcome !== 'listed') {
      return null;
    }
    return { stalls: derived.stalls, unknownIds: derived.unknownIds };
  }

  private async raiseReservationStalls(
    stalls: readonly BlockedReservationStall[],
    openItems: readonly ClearReservationStallCommand[],
    timings: DecideCallTimer,
    raiseReservationStall: (command: RaiseReservationStallCommand) => Promise<RaiseStallAttentionResult>,
  ): Promise<void> {
    const openIds = new Set(openItems.map((item) => item.reservationId));
    const workOrderRepo = this.deps.workOrderRepo;
    for (const stall of stalls) {
      if (openIds.has(stall.reservationId)) {
        continue;
      }
      await this.raiseReservationStallFor(stall, workOrderRepo, timings, raiseReservationStall);
    }
  }

  private async raiseReservationStallFor(
    stall: BlockedReservationStall,
    workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'> | undefined,
    timings: DecideCallTimer,
    raiseReservationStall: (command: RaiseReservationStallCommand) => Promise<RaiseStallAttentionResult>,
  ): Promise<void> {
    const workOrderId = stall.workOrderId;
    if (workOrderRepo === undefined || workOrderId === null) {
      return;
    }
    try {
      const workOrder = await timings.measure('work-order-read', async () =>
        await workOrderRepo.findWorkOrderById(workOrderId),
      );
      if (workOrder !== null) {
        await timings.measure('stall-attention', async () =>
          await raiseReservationStall({
            projectId: workOrder.projectId,
            workOrderId,
            reservationId: stall.reservationId,
            slotIndex: stall.slotIndex,
            attemptId: stall.attemptId,
          }),
        );
      }
    } catch {
      // Unreadable work order: skip this reservation; the next pass repeats it.
    }
  }

  private async clearReleasedReservationStalls(
    derived: { readonly stalls: readonly BlockedReservationStall[]; readonly unknownIds: readonly string[] },
    openItems: readonly ClearReservationStallCommand[],
    timings: DecideCallTimer,
    clearReservationStall: (command: ClearReservationStallCommand) => Promise<ClearStallAttentionResult>,
  ): Promise<void> {
    const stalledIds = new Set(derived.stalls.map((stall) => stall.reservationId));
    const unknownIds = new Set(derived.unknownIds);
    for (const item of openItems) {
      if (!stalledIds.has(item.reservationId) && !unknownIds.has(item.reservationId)) {
        await timings.measure('stall-attention', async () => await clearReservationStall(item));
      }
    }
  }

  /**
   * H21: flag (and label) the open conducted pull requests no live run
   * conducts. The reconciliation is interval-bound and one-at-a-time inside
   * the port; here the pass waits for it only up to the deadline, so a slow
   * forge never holds the pass. A refusal, a throw or a timeout is swallowed
   * and the next due pass repeats it.
   */
  private async reconcileOrphanPullRequests(timings: DecideCallTimer): Promise<void> {
    const port = this.deps.orphanPullRequests;
    if (port === undefined) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.deps.orphanReconcileDeadlineMs ?? 30_000);
      });
      await timings.measure('orphan-pull-request-reconcile', async () =>
        await Promise.race([this.trackStep(port.reconcileOrphanPullRequests()).then(() => undefined), deadline]),
      );
    } catch {
      // Swallowed on purpose: orphan reconciliation is advisory and the next due pass repeats it.
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * HLD1b3: run the held work-order release up to the deadline. Every throw (synchronous or
   * not), rejection and timeout is swallowed and the next pass repeats it.
   */
  private async runReleaseHeldWorkOrders(nowIso: string, timings: DecideCallTimer): Promise<void> {
    await this.runBoundedStep('held-release', timings, this.deps.releaseHeldWorkOrders, nowIso);
  }

  /** The waiting start step, bounded and swallowed like the held release; both halt markers are read on each question. */
  private async runStartWaitingUnits(nowIso: string, control: PassControl, timings: DecideCallTimer): Promise<void> {
    const start = this.deps.startWaitingUnits;
    // False once the pass has stopped waiting: a step that outlives its bound starts nothing more.
    let waiting = true;
    const mayStart = async (): Promise<boolean> => {
      if (!waiting || control.isStopped() || control.sawHalted()) return false;
      const halted =
        (await isRequiredPassHalted(this.deps.halt, this.proxyDetector())) ||
        (await isKillallHalted(this.deps.killallHalt, this.proxyDetector()));
      // Read again: the bound may have passed while the markers were read.
      return waiting && !control.isStopped() && !halted;
    };
    try {
      await this.runBoundedStep('waiting-start', timings, start && ((now) => start(now, mayStart)), nowIso);
    } finally {
      waiting = false;
    }
  }

  /** C2: the approved work-order expiry, bounded and swallowed exactly like the held release. */
  private async runExpireApprovedWorkOrders(nowIso: string, timings: DecideCallTimer): Promise<void> {
    await this.runBoundedStep('approved-expiry', timings, this.deps.expireApprovedWorkOrders, nowIso);
  }

  private async runBoundedStep(
    kind: ConductorDecideCallKind,
    timings: DecideCallTimer,
    release: ((nowIso: string, track?: (work: Promise<unknown>) => void) => Promise<unknown>) | undefined,
    nowIso: string,
  ): Promise<void> {
    if (release === undefined) {
      return;
    }
    const track = (work: Promise<unknown>): void => void this.trackStep(Promise.resolve(work));
    const configured = this.deps.releaseHeldDeadlineMs;
    const deadlineMs =
      typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? configured : 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs);
      });
      await timings.measure(kind, async () =>
        await Promise.race([this.trackStep(Promise.resolve(release(nowIso, track))).then(() => undefined), deadline]),
      );
    } catch {
      // Swallowed on purpose: the release is advisory and the next pass repeats it.
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * ORR1: release the held capacity reservations no attempt backs (and the terminal-run
   * ones). The reaper's own fence, grace window and per-pass release budget decide what is
   * released; here the pass waits for it only up to the deadline. A refusal, an unknown
   * outcome, a throw or a timeout is swallowed and the next pass repeats it.
   */
  private async reapOrphanReservations(nowIso: string, timings: DecideCallTimer): Promise<void> {
    const port = this.deps.orphanReservations;
    if (port === undefined) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.deps.orphanReservationsDeadlineMs ?? 30_000);
      });
      await timings.measure('orphan-reservation-reap', async () =>
        await Promise.race([
          this.trackStep(port.reapOrphanReservations({ dryRun: false, nowIso, releaseUnstartedNoAttempt: true })).then(() => undefined),
          deadline,
        ]),
      );
    } catch {
      // Swallowed on purpose: the reap is advisory and the next pass repeats it.
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * U7: resolve every open run-subject attention item whose subject run is
   * terminal (`merged` or `stopped`), whatever its kind, so park notices and
   * any later run-scoped kind do not stay open after their run ends. Runs on
   * every completed pass, even when no run is live, so pre-existing residue
   * converges without a one-off sweep. The state is projected from the run's
   * journal: an item whose `runId` is missing from the run repository has
   * unknown state (not proven terminal) and is left untouched. `ready` and
   * `parked` (live states) are never resolved here. Failure-tolerant like the
   * stall reconciliation: a refused call, an unreadable store or a throw never
   * changes the pass, and the next pass converges.
   */
  private async resolveTerminalRunAttention(read: SharedRunRead, timings: DecideCallTimer): Promise<void> {
    const port = this.deps.stallAttention;
    // Open items already carry their `projectId`, so the work-order repo is not needed here.
    if (port?.listOpenRunAttention === undefined || port.resolveRunAttention === undefined) {
      return;
    }
    // The two methods are read once, so the timed calls below keep the port as
    // their receiver and the narrowing of the guard above.
    const listOpenRunAttention = port.listOpenRunAttention.bind(port);
    const resolveRunAttention = port.resolveRunAttention.bind(port);
    try {
      const open = await timings.measure('stall-attention', async () => await listOpenRunAttention());
      if (open.outcome !== 'found' || open.items.length === 0) {
        return;
      }
      const { records, journals } = await read.get();
      const knownRunIds = new Set(records.map((record) => record.runId));
      const candidateRunIds: string[] = [];
      for (const item of open.items) {
        if (knownRunIds.has(item.runId) && !candidateRunIds.includes(item.runId)) {
          candidateRunIds.push(item.runId);
        }
      }
      if (candidateRunIds.length === 0) {
        return;
      }
      const terminalRunIds = new Set<string>();
      for (const runId of candidateRunIds) {
        const state = laneRunJournalState(journals.get(runId) ?? [], runId);
        if ((LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state)) {
          terminalRunIds.add(runId);
        }
      }
      if (terminalRunIds.size === 0) {
        return;
      }
      for (const item of open.items) {
        if (terminalRunIds.has(item.runId)) {
          await timings.measure('stall-attention', async () => await resolveRunAttention(item));
        }
      }
    } catch {
      // Swallowed on purpose: attention resolution is advisory and the next pass repeats it.
    }
  }

  async releaseLeases(request: RunConductorPassRequest): Promise<{ readonly released: number; readonly releaseFailed: boolean }> {
    // CB51: the one place every shutdown release passes through. No lease is released while a
    // deadline-bounded step that outran its deadline is still running: it could write unfenced.
    // The leases then lapse on their own and the failure is reported.
    if (!(await this.settleOutrunSteps())) {
      this.reportDriverLeaseReleaseFailure(new Error('leases not released: a bounded step is still running'));
      return { released: 0, releaseFailed: true };
    }
    let released = 0;
    let releaseFailed = false;
    let primary: { readonly error: unknown } | null = null;
    try {
      const runs = await this.deps.runRepo.list();
      const heldRuns = runs.filter(
        (record): record is LaneRunRecord & { lease: LaneRunLeaseRecord } =>
          record.lease !== null && record.lease.holderId === request.holderId,
      );
      const releasedCounts = await Promise.all(
        heldRuns.map(async (record) => {
          const result = await this.deps.runRepo.releaseLease(record.runId, {
            holderId: request.holderId,
            fence: record.lease.fence,
            nowIso: request.nowIso,
          });
          return result.outcome === 'saved' ? 1 : 0;
        }),
      );
      released = releasedCounts.reduce<number>((sum, count) => sum + count, 0);
    } catch (error) {
      primary = { error };
      releaseFailed = true;
    }
    // CB51: the driver lease is released even when the run listing or a run release threw. A
    // failure here never replaces that original error: it is reported and the original kept.
    try {
      const driverLease = await this.deps.driverLease.read();
      if (driverLease !== null && driverLease.holderId === request.holderId) {
        const result = await this.deps.driverLease.release({
          holderId: request.holderId,
          fence: driverLease.fence,
          nowIso: request.nowIso,
        });
        if (result.outcome === 'ok') {
          released += 1;
        } else {
          releaseFailed = true;
          this.reportDriverLeaseReleaseFailure(new Error(`driver lease release refused: ${result.reason}`));
        }
      }
    } catch (error) {
      releaseFailed = true;
      this.reportDriverLeaseReleaseFailure(error);
    }
    if (primary !== null) {
      throw primary.error;
    }
    return { released, releaseFailed };
  }

  /** Whether a halt is the credit floor's; one that cannot be told apart is an ordinary halt. */
  private async isCreditHalt(state: ConductorHaltState): Promise<boolean> {
    try {
      return (await this.deps.halt.isCreditHalt?.(state)) === true;
    } catch {
      return false;
    }
  }

  /** Whether the halt in force, the floor's block of this pass included, holds new model work only. */
  private async holdsOnlyNewModelWork(state: ConductorHaltState, ctx: AdvanceRunContext): Promise<boolean> {
    return await holdsOnlyNewModelWork(this.deps.halt, state, {
      blocked: ctx.creditHaltedForPass,
      scope: this.deps.creditFloor?.haltScope,
    });
  }

  /** The pass clock, read fresh before each step; production real time, tests a fake. */
  private nowIso(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }

  /**
   * One run's turn. Never returns from the pass: on a stop (a per-step driver
   * loss or an invalid clock) it ends this run's steps and reports the stop,
   * and the caller returns the refusal. Any throw inside the turn latches the
   * stop before rethrowing. The run-lease renewal stays per run; the
   * driver-lease renewal goes through the pass's keeper.
   */
  private advanceRun(record: LaneRunRecord, ctx: AdvanceRunContext & { readonly isFirstRun: boolean }): Promise<RunOutcome> {
    // Not async, and no await here: the try/catch that latches the stop sits
    // inside `advanceRunTurn` itself, so a throw latches it in the same
    // microtask the turn resumes in, before any sibling continuation runs.
    return this.advanceRunTurn(record, ctx);
  }

  /** One run's turn: leases, resume, then the step loop. See `advanceRun`. */
  private async advanceRunTurn(record: LaneRunRecord, ctx: AdvanceRunContext & { readonly isFirstRun: boolean }): Promise<RunOutcome> {
    // Any throw anywhere in the turn latches the stop in the same microtask
    // (no await boundary between the throwing await and `stop()`), then
    // rethrows: a sibling worker resuming in that turn starts no new step.
    try {
      // The record as the last lease write returned it: newer than the pass's run list.
      let leasedRecord = record;
      const keepLeased = (result: Awaited<ReturnType<typeof this.deps.runRepo.renewLease>>) => {
        if (result.outcome !== 'saved') {
          return null;
        }
        leasedRecord = result.record;
        return result.record.lease;
      };
      const renewRun = (renew: LeaseRenewRequest) =>
        this.deps.runRepo.renewLease(record.runId, renew).then(keepLeased);
      const acquireRun = (acquire: LeaseAcquireRequest) =>
        this.deps.runRepo.acquireLease(record.runId, acquire).then(keepLeased);

      // Fresh time for this run's first lease decision: earlier runs' steps and
      // the dispatch stagger can make the pass-start time stale. The first live
      // run reuses the pass-start now; later runs read fresh.
      const runNowIso = ctx.isFirstRun ? ctx.passNowIso : this.nowIso();
      if (!isZonedIsoDateTime(runNowIso)) {
        // An invalid clock is a stop like any other: latch it so a sibling
        // worker starts no further step, then report the stop.
        ctx.control.stop();
        return {
          report: { runId: record.runId, outcome: 'advanced', steps: [] },
          attention: [],
          stop: 'invalid-request',
        };
      }
      const runUntil = leaseUntilIso(runNowIso);
      const runHeld = await ctx.timings.measure('run-lease', async () =>
        await holdConductorLease(record.lease, ctx.request.holderId, runNowIso, runUntil, renewRun, acquireRun),
      );
      if (ctx.control.isStopped()) {
        return { report: { runId: record.runId, outcome: 'advanced', steps: [] }, attention: [], stop: null };
      }
      if (runHeld.outcome === 'held-by-other') {
        return {
          report: { runId: record.runId, outcome: 'skipped', reason: 'lease-held' },
          attention: [],
          stop: null,
        };
      }
      if (runHeld.outcome === 'refused') {
        return {
          report: { runId: record.runId, outcome: 'skipped', reason: 'lease-refused' },
          attention: [],
          stop: null,
        };
      }

      let lease: LaneRunLeaseRecord = {
        holderId: ctx.request.holderId,
        fence: runHeld.lease.fence,
        leaseUntilIso: runHeld.lease.leaseUntilIso,
      };
      // While the credit floor holds, a requested resume stays pending: the first pass after the hold applies it.
      // A hold of new model work only applies it: the resumed run waits by itself where it needs a model.
      let resumeHeld = ctx.creditHaltedForPass && this.deps.creditFloor?.haltScope !== NEW_MODEL_WORK_SCOPE;
      if (!resumeHeld) {
        const haltState = await ctx.timings.measure('halt-read', async () => await this.deps.halt.read());
        resumeHeld = await ctx.timings.measure('halt-read', async () =>
          (await this.isCreditHalt(haltState)) && !(await this.holdsOnlyNewModelWork(haltState, ctx)));
      }
      // A set or unreadable stop-everything marker holds it too: resuming a parked run can rebuild a worktree and fetch.
      resumeHeld ||=
        leasedRecord.parked !== null &&
        (await ctx.timings.measure('killall-halt-read', async () =>
          await isKillallHalted(this.deps.killallHalt, this.proxyDetector()),
        ));
      const resumed = resumeHeld
        ? null
        : await ctx.timings.measure('resume-apply', async () =>
            await this.deps.resume.applyPendingResume({
              runId: record.runId,
              lease: { holderId: lease.holderId, fence: lease.fence },
              nowIso: runNowIso,
            }),
          );
      if (ctx.control.isStopped()) {
        return { report: { runId: record.runId, outcome: 'advanced', steps: [] }, attention: [], stop: null };
      }
      if (resumed?.outcome === 'refused' && resumed.reason === 'save-refused') {
        return {
          report: { runId: record.runId, outcome: 'resume-refused', reason: resumed.reason },
          attention: [],
          stop: null,
        };
      }

      const steps: AdvanceLaneRunResult[] = [];
      const attention: ConductorAttentionItem[] = [];
      let finished = false;
      // Set once the turn continued past an admission step that reserved capacity (at most one per turn).
      let admitContinued = false;
      // Set when this run's lease could not be renewed: stop acting on the run at once.
      let lost: 'lease-held' | 'lease-refused' | null = null;
      // Set when the driver lease is lost or the clock is invalid: end this run's
      // steps and report the stop (never return from the pass).
      let stop: RunOutcome['stop'] = null;
      while (steps.length < CONDUCTOR_MAX_STEPS_PER_RUN && !finished && stop === null && !ctx.control.isStopped()) {
        // Renew the driver lease through the keeper; the keeper reads a fresh time
        // inside its critical section, so the lease never shortens and a refused
        // or other-held renewal ends the pass (reported as this run's stop).
        const driverRenewed = await ctx.timings.measure('driver-lease', async () => await ctx.driverKeeper.renew());
        if (ctx.control.isStopped()) {
          break;
        }
        if (driverRenewed.outcome === 'invalid-clock') {
          stop = 'invalid-request';
          ctx.control.stop();
          break;
        }
        if (driverRenewed.outcome === 'lost') {
          stop = driverRenewed.reason;
          ctx.control.stop();
          break;
        }
        const stepNowIso = driverRenewed.nowIso;
        const stepUntil = leaseUntilIso(stepNowIso);

        // Renew this run's lease; refused or held by another stops acting on it.
        const runRenewed = await ctx.timings.measure('run-lease', async () =>
          await holdConductorLease(lease, ctx.request.holderId, stepNowIso, stepUntil, renewRun, acquireRun),
        );
        if (ctx.control.isStopped()) {
          break;
        }
        if (runRenewed.outcome === 'held-by-other') {
          lost = 'lease-held';
          break;
        }
        if (runRenewed.outcome === 'refused') {
          lost = 'lease-refused';
          break;
        }
        lease = runRenewed.lease;

        // KF-34b: the halt marker is re-read at action admission, so a halt
        // recorded mid-pass stops new actions. LCY4: the killall halt marker
        // is read alongside it at every admission and fails closed. Already
        // started operations are not cancelled; they finish and their results
        // are reported.
        const stepKillallHalted = await ctx.timings.measure('killall-halt-read', async () =>
          await isKillallHalted(this.deps.killallHalt, this.proxyDetector()),
        );
        const haltState = await ctx.timings.measure('halt-read', async () => await this.deps.halt.read());
        const markerHalted = isConductorHalted(haltState);
        const haltedNow = markerHalted || stepKillallHalted || ctx.creditHaltedForPass;
        const newModelWorkHeld =
          haltedNow &&
          !stepKillallHalted &&
          (await ctx.timings.measure('halt-read', async () => await this.holdsOnlyNewModelWork(haltState, ctx)));
        // Any halt but the credit floor's own stops everything, also when both are in force.
        const creditHold =
          haltedNow &&
          !newModelWorkHeld &&
          !stepKillallHalted &&
          (!markerHalted ||
            (await ctx.timings.measure('halt-read', async () => await this.isCreditHalt(haltState))));
        ctx.control.noteHalt(haltedNow);
        ctx.control.noteKillallHalt(stepKillallHalted);
        if (ctx.control.isStopped()) {
          break;
        }
        const step = await ctx.timings.measure('advance-lane-run', async () =>
          await this.deps.advance.advanceLaneRun({
            runId: record.runId,
            lease: { holderId: lease.holderId, fence: lease.fence },
            halted: haltedNow && !newModelWorkHeld,
            ...(creditHold ? { creditHold: true } : {}),
            ...(newModelWorkHeld ? { newModelWorkHeld: true } : {}),
            ...(this.deps.halt.haltScope === undefined
              ? {}
              : { newModelWorkHeldNow: async () => await isNewModelWorkHaltedNow(this.deps.halt) }),
            haltedNow: async () =>
              isConductorHalted(await haltForWorkWithoutModel(this.deps.halt).read()) ||
              (await isKillallHalted(this.deps.killallHalt, this.proxyDetector())),
            nowIso: stepNowIso,
            currentNowIso: () => this.nowIso(),
            startGate: ctx.startGate,
            ...(ctx.phantomRunIds.has(record.runId) ? { worktreePhantom: true } : {}),
          }),
        );
        steps.push(step);
        if (step.outcome === 'waiting' && step.reason === 'stop-grace-exceeded') {
          attention.push({ runId: record.runId, kind: 'stop-grace-exceeded' });
        }
        // KF-33b2: a review that passed only through out-of-scope dispositions
        // is reported for the owner; the journalled detail is a fixed token.
        if (step.outcome === 'acted' && step.detail === 'out-of-scope-findings') {
          attention.push({ runId: record.runId, kind: 'out-of-scope-findings' });
        }
        // Owner decision 2026-12-15: a re-review that passed with follow-ups
        // reports them for the owner; severity is kept on the receipt.
        if (step.outcome === 'acted' && step.detail === 'follow-up-findings') {
          attention.push({ runId: record.runId, kind: 'follow-up-findings' });
        }
        if (step.outcome === 'waiting' && step.reason === 'session-stagger') {
          // The start gate denied this run's session start: sleep until the run's
          // reserved turn plus one millisecond, so a timer that fires a millisecond
          // early still lands on or after the slot and does not spend an extra
          // stagger step. The run is not finished; the loop ceiling still bounds
          // the wait. The step is reported as it was journalled: none.
          const sleep = this.deps.sleep ?? defaultSleep;
          // Never sleep once the stop is latched: a sibling may have ended the
          // pass while this step ran.
          if (ctx.control.isStopped()) {
            break;
          }
          await ctx.timings.measure('session-stagger', async () =>
            await sleep(ctx.startGate.pendingMs(record.runId, this.nowIso()) + 1),
          );
          if (ctx.control.isStopped()) {
            break;
          }
          continue;
        }
        if (continuesAfterAdmission(step, admitContinued) && ctx.control.claimContinuedStart()) {
          // The reservation was written by this step: the next step (the dispatch) re-reads every gate
          // above (leases, halt, stop latch) and the run's facts, exactly as any step does.
          admitContinued = true;
          continue;
        }
        finished = !(step.outcome === 'entered' || step.outcome === 'repaired' || step.outcome === 'acted');
      }
      // One report per run: skipped when the lease was lost before any step, else the steps that ran.
      const report: ConductorRunReport =
        lost !== null && steps.length === 0
          ? { runId: record.runId, outcome: 'skipped', reason: lost }
          : { runId: record.runId, outcome: 'advanced', steps };
      return { report, attention, stop };
    } catch (error) {
      ctx.control.stop();
      throw error;
    }
  }
}

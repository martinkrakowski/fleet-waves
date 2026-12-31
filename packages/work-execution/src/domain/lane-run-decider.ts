/**
 * The pure lane-run decider (plan §3.2, §3.5–§3.9.1; amendment K-GC).
 * Given the run record and the facts the driver gathered (K1b, K2–K7),
 * it returns exactly one decision: one keyed external action, a reconcile
 * of an intent without a result, a record-only transition, a record-only
 * cancel of a never-dispatched attempt, a park with its reason, a wait
 * with its reason, or done. It never throws and never performs anything;
 * time enters only through `nowIso`. Each rule id names one test in
 * `__tests__/lane-run-decider.test.ts`.
 */

import {
  buildLaneRunStepKey,
  laneRunMergeEnqueueKey,
  laneRunPremergeKey,
  LANE_RUN_MAX_RECEIVE_RETRY,
  LANE_RUN_MAX_RETRY,
  parseLaneRunKey,
} from './lane-run-keys.js';
import { CHECKS_DID_NOT_FINISH } from './park-label.js';
import type { ParkDetailCode } from './park-label.js';
import { ciUnreadableExhausted, ciWaitLimitReached, LANE_RUN_KEY_HEAD_RULE, LANE_RUN_MAX_ROUND, laneRunFixRoundLimitOf } from './lane-run-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import type { IsProxy } from '@fleet/shared';
import type {
  LaneRunKeyStep,
  LaneRunParkReason,
  LaneRunRecord,
} from './lane-run-records.js';
import { LANE_RUN_REVIEW_INPUT_UNREADABLE_MAX } from './lane-run-review-facts.js';
import {
  afterLaneRunAcceptance,
  afterLaneRunFailure,
  afterLaneRunPreMergePass,
  laneRunDrainContinues,
  laneRunHaltLiftExit,
  laneRunParkedStopExit,
  laneRunBranchBehindExit,
  laneRunHeadChanged,
  laneRunMergeHold,
  laneRunRoundsLeft,
  LANE_RUN_DRAIN_STEPS,
  LANE_RUN_HEAD_CHANGE_STATES,
  LANE_RUN_STEP_OF_STATE,
} from './lane-run-transitions.js';
import type { LaneRunFailureCause, RunStopMode } from './lane-run-transitions.js';
import type { LaneRunMergeEnqueueFact, LaneRunReceiveFact } from './lane-run-step-facts.js';
import { isUncertainStep } from './lane-run-uncertain.js';
import { premergeCarryMatches } from './receipt-carry.js';
import { isPhantomGuardState } from './phantom-run-guard.js';
import type { PremergeCarry } from './receipt-carry.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';
import { SEAT_TRIGGER_CLASSES } from './value-objects/StopReason.vo.js';
import type { StopReasonValue } from './value-objects/StopReason.vo.js';
import type { AttemptStateValue } from './value-objects/AttemptState.vo.js';

/**
 * The fixed unknown-reason codes a review journal detail may carry (RV2/RV3):
 * only declared lowercase tokens pass `sanitizeJournalDetail`; reviewer prose,
 * paths and secrets never reach the journal.
 */
const REVIEW_DETAIL_CODES: ReadonlySet<string> = new Set([
  'empty', 'unparseable-verdict', 'no-findings-on-fail',
  // CB7: the closed per-label set, mirrored from UNREADABLE_REVIEW_ANSWER_LABELS.
  'unparseable-verdict-empty',
  'unparseable-verdict-no-json',
  'unparseable-verdict-no-fence',
  'unparseable-verdict-multiple-fences',
  'unparseable-verdict-duplicate-keys',
  'unparseable-verdict-extra-keys',
  'unparseable-verdict-bad-verdict-word',
  'unparseable-verdict-bad-findings',
  'unparseable-verdict-truncated',
  'unparseable-verdict-other',
]);

const REVIEW_DETAIL_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The fixed cause code of an unknown review answer (RV3): the value only when
 * it is a declared lowercase reason-code token with no secret shape; `null`
 * when the value is explicitly null; `'unparseable-verdict'` when it is absent
 * or not a declared token. Never throws, never copies free text.
 */
export function sanitizeJournalDetail(unknownReason: unknown): string | null {
  if (unknownReason === null) {
    return null;
  }
  if (typeof unknownReason !== 'string') {
    return 'unparseable-verdict';
  }
  return REVIEW_DETAIL_CODES.has(unknownReason) && REVIEW_DETAIL_CODE_PATTERN.test(unknownReason)
    ? unknownReason
    : 'unparseable-verdict';
}

/** One `minor`/`nit` finding a passed review carries forward (RV3). */
export interface ConductorReviewCarriedMinor {
  readonly findingId: string;
  readonly severity: 'minor' | 'nit';
  readonly filePath: string | null;
  readonly line: number | null;
}

/**
 * The severity-derived outcome of one review receipt (RV3). `passed` carries
 * the receipt's non-blocking findings; `failed` and `unknown` never carry any.
 */
export type ConductorReviewOutcomeDecision =
  | { readonly outcome: 'passed'; readonly reasonCode: 'review-passed'; readonly detail: 'minor-only-findings' | null; readonly carriedMinors: readonly ConductorReviewCarriedMinor[] }
  | { readonly outcome: 'failed'; readonly reasonCode: 'review-failed'; readonly detail: null; readonly carriedMinors: readonly [] }
  | { readonly outcome: 'unknown'; readonly reasonCode: 'review-unknown'; readonly detail: string | null; readonly carriedMinors: readonly [] };

/** A value is a plain object (prototype `Object.prototype` or `null`). */
function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * What `ownProp` returns for an own accessor property. Distinct from
 * `undefined` so a getter-shaped field is never mistaken for an absent one:
 * validated records never carry accessors, so every consumer that sees this
 * value fails closed.
 */
const OWN_PROP_ACCESSOR = Symbol('own-prop-accessor');

/** The receiver's own data property `key`, read without running any accessor. */
function ownProp(source: unknown, key: string): unknown {
  try {
    if (typeof source !== 'object' || source === null) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined) {
      return undefined;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return OWN_PROP_ACCESSOR;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

const SEVERITY_VALUES: readonly string[] = ['blocker', 'major', 'minor', 'nit'];
const CARRIED_MINORS_MAX = 50;

const UNKNOWN_PASSED: ConductorReviewOutcomeDecision = Object.freeze({
  outcome: 'unknown',
  reasonCode: 'review-unknown',
  detail: 'unparseable-verdict',
  carriedMinors: Object.freeze([]),
}) as ConductorReviewOutcomeDecision;
const FAILED_DECISION: ConductorReviewOutcomeDecision = Object.freeze({
  outcome: 'failed',
  reasonCode: 'review-failed',
  detail: null,
  carriedMinors: Object.freeze([]),
}) as ConductorReviewOutcomeDecision;

/**
 * The pure conductor review-outcome decider (RV3). Total over any runtime
 * input: it never throws and fails closed to `unknown` (`unparseable-verdict`)
 * on malformed receipts — a non-plain object, a non-dense `findings` array, a
 * non-plain finding, an unknown `verdict` or severity, or an unverified
 * receipt.
 *
 * 1. Malformed input or unknown enums → `unknown` / `unparseable-verdict`.
 * 2. `readOnlyVerified === false` or `verdict === 'unknown'` → `unknown` with
 *    `sanitizeJournalDetail(unknownReason)` — unknown stays unknown even when
 *    the findings are minor-only (req (e)).
 * 3. Any `blocker`/`major` finding → `failed` (req (a)), whatever the verdict
 *    word.
 * 4. `verdict === 'failed'` with zero findings → `unknown`
 *    (`sanitizeJournalDetail(unknownReason) ?? 'unparseable-verdict'`, req (c)).
 * 5. Otherwise → `passed`, carrying every `minor`/`nit` finding, with the
 *    detail `minor-only-findings` when any is carried (req (b)).
 */
export function decideConductorReviewOutcome(input: unknown): ConductorReviewOutcomeDecision {
  try {
    if (!isPlainRecordObject(input)) {
      return UNKNOWN_PASSED;
    }
    const verdict = ownProp(input, 'verdict');
    if (verdict !== 'passed' && verdict !== 'failed' && verdict !== 'unknown') {
      return UNKNOWN_PASSED;
    }
    const findings = ownProp(input, 'findings');
    if (!Array.isArray(findings)) {
      return UNKNOWN_PASSED;
    }
    for (let index = 0; index < findings.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(findings, index)) {
        return UNKNOWN_PASSED;
      }
      const finding = findings[index];
      if (!isPlainRecordObject(finding)) {
        return UNKNOWN_PASSED;
      }
      const severity = ownProp(finding, 'severity');
      if (typeof severity !== 'string' || !SEVERITY_VALUES.includes(severity)) {
        return UNKNOWN_PASSED;
      }
    }
    const verified = ownProp(input, 'readOnlyVerified');
    if (verified === false) {
      const reason = ownProp(input, 'unknownReason');
      return {
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail: reason === undefined ? null : sanitizeJournalDetail(reason),
        carriedMinors: Object.freeze([]),
      };
    }
    if (verdict === 'unknown') {
      const reason = ownProp(input, 'unknownReason');
      return {
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail: reason === undefined ? null : sanitizeJournalDetail(reason),
        carriedMinors: Object.freeze([]),
      };
    }
    const blocking = findings.some((finding) => {
      const severity = ownProp(finding, 'severity');
      return severity === 'blocker' || severity === 'major';
    });
    if (blocking) {
      return FAILED_DECISION;
    }
    if (verdict === 'failed' && findings.length === 0) {
      const detail = sanitizeJournalDetail(ownProp(input, 'unknownReason')) ?? 'unparseable-verdict';
      return { outcome: 'unknown', reasonCode: 'review-unknown', detail, carriedMinors: Object.freeze([]) };
    }
    const carriedMinors: ConductorReviewCarriedMinor[] = [];
    for (const finding of findings) {
      const severity = ownProp(finding, 'severity');
      if (severity !== 'minor' && severity !== 'nit') {
        continue;
      }
      if (carriedMinors.length >= CARRIED_MINORS_MAX) {
        break;
      }
      const findingId = ownProp(finding, 'findingId');
      const filePath = ownProp(finding, 'filePath');
      const line = ownProp(finding, 'line');
      carriedMinors.push({
        findingId: typeof findingId === 'string' ? findingId : '',
        severity,
        filePath: typeof filePath === 'string' ? filePath : null,
        line: typeof line === 'number' && Number.isSafeInteger(line) && line >= 0 ? line : null,
      });
    }
    return {
      outcome: 'passed',
      reasonCode: 'review-passed',
      detail: carriedMinors.length > 0 ? 'minor-only-findings' : null,
      carriedMinors: Object.freeze(carriedMinors),
    };
  } catch {
    return UNKNOWN_PASSED;
  }
}

/** The strict cap on the gate command-results array the infrastructure classifier reads. */
export const GATE_COMMAND_RESULTS_MAX = 64;

/** The result of `classifyGateCommandInfrastructureFailure`: a typed answer, never a throw. */
export type GateInfrastructureCheckResult =
  | { readonly ok: true; readonly infrastructureFailure: boolean }
  | { readonly ok: false; readonly error: 'invalid-input' };

/**
 * AB-CB17B: whether an accepted-command gate failure is an infrastructure
 * failure — the gate toolchain itself is missing (exit 127 "command not
 * found"). It is an infrastructure failure when the first acceptance command
 * (the install step) exited `127`, or when every command exited `127`. A
 * `127` from a later command after an earlier command passed is an ordinary
 * gate failure.
 *
 * The only input is the numeric exit codes the gate collector already
 * recorded from its own subprocess, but the classifier still treats the
 * input as hostile: it is read only through `readBoundedDenseArray` and
 * `snapshotPlainDataRecord` (descriptor-only reads, no `[[Get]]`, no
 * accessor invoked), bounded by `GATE_COMMAND_RESULTS_MAX`, and it never
 * throws — any malformed shape returns `{ ok: false, error: 'invalid-input' }`
 * so the collector keeps the ordinary `gate-failed` path.
 *
 * `isProxy` is the mandatory trusted Proxy detector (production:
 * `types.isProxy` from `node:util`, injected by the application caller —
 * the domain layer refuses node builtins). A transparent Proxy reports a
 * plain object's prototype, keys and descriptors, so reflection alone
 * cannot distinguish it; the results array and every element are therefore
 * refused through the detector before any reflection runs. A non-function
 * detector, a throwing detector, a Proxy `results`, or a Proxy element
 * fails closed to `{ ok: false, error: 'invalid-input' }` — never to an
 * infrastructure match.
 */
export function classifyGateCommandInfrastructureFailure(results: unknown, isProxy: IsProxy): GateInfrastructureCheckResult {
  try {
    if (typeof isProxy !== 'function' || isProxy(results) === true) {
      return { ok: false, error: 'invalid-input' };
    }
    const bounded = readBoundedDenseArray(results, GATE_COMMAND_RESULTS_MAX);
    if (bounded === null) {
      return { ok: false, error: 'invalid-input' };
    }
    let commandCount = 0;
    let firstExitCode: unknown = undefined;
    let allExited127 = true;
    for (const element of bounded.array) {
      if (isProxy(element) === true) {
        return { ok: false, error: 'invalid-input' };
      }
      const snap = snapshotPlainDataRecord(element);
      if (snap === null) {
        return { ok: false, error: 'invalid-input' };
      }
      if (snap.kind !== 'command') {
        continue;
      }
      commandCount += 1;
      if (commandCount === 1) {
        firstExitCode = snap.exitCode;
      }
      if (snap.exitCode !== 127) {
        allExited127 = false;
      }
    }
    if (commandCount === 0) {
      return { ok: true, infrastructureFailure: false };
    }
    return { ok: true, infrastructureFailure: firstExitCode === 127 || allExited127 };
  } catch {
    return { ok: false, error: 'invalid-input' };
  }
}

/** Minimum wait after a congested gate result before the gate is re-run (KF-30c2). */
export const GATE_CONGESTION_BACKOFF_MS = 60_000;

/** Maximum gate retry runs beyond run 0 (KF-30c2); below LANE_RUN_MAX_RETRY. */
export const GATE_CONGESTION_MAX_RETRIES = 6;

/** Maximum automatic gate retries for an unknown (neither pass nor fail) read (GU1); below LANE_RUN_MAX_RETRY. */
export const GATE_UNKNOWN_MAX_RETRIES = 1;

/** Receives without a usable answer before the run parks; a resume starts the count again. */
export const RECEIVE_MAX_UNKNOWNS = 3;

export { CI_UNKNOWN_MAX_READS, CI_UNKNOWN_MIN_WINDOW_MS } from './lane-run-records.js';

/** PT1d: passes with no free review seat before parking `review-seat-unavailable`. */
export const REVIEW_SEAT_UNAVAILABLE_MAX_PASSES = 6;

/** AB-TP4B: the base backoff before a `seat-busy`/`transport` review retry. */
export const REVIEW_TRANSPORT_BUSY_BASE_BACKOFF_MS = 15_000;

/** AB-TP4B: the cap of the review-transport busy backoff. */
export const REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS = 300_000;

/** CB43: the default window of continuous unavailability before a review park (120 minutes). */
export const REVIEW_SEAT_UNAVAILABLE_WINDOW_MINUTES_DEFAULT = 120;

/**
 * AB-TP4B: the deterministic capped exponential backoff before the next
 * `seat-busy`/`transport` review attempt: 15s, 30s, 60s … capped at
 * `REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS`. `attemptCount` is the count of
 * busy attempts already made (1 = the first). Any invalid or non-positive
 * input fails closed to the cap; never throws.
 */
export function reviewTransportBusyBackoffMs(attemptCount: number): number {
  if (typeof attemptCount !== 'number' || !Number.isSafeInteger(attemptCount) || attemptCount < 1) {
    return REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS;
  }
  return Math.min(
    REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS,
    REVIEW_TRANSPORT_BUSY_BASE_BACKOFF_MS * 2 ** (attemptCount - 1),
  );
}

/**
 * CB43: whether a busy streak that began at `firstBusyAtIso` has lasted the window.
 * An absent or unreadable start is never a window park (the next busy result records one).
 */
export function reviewBusyWindowElapsed(
  firstBusyAtIso: string | undefined,
  nowMs: number,
  windowMinutes: number,
): boolean {
  if (typeof firstBusyAtIso !== 'string') {
    return false;
  }
  const first = Date.parse(firstBusyAtIso);
  return Number.isFinite(first) && nowMs - first >= windowMinutes * 60_000;
}

function reviewRetryCountIsValid(count: unknown): boolean {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
}

function reviewRetryTimeIsValid(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * The hold for a busy second-review seat. Only a code-review retry for the
 * current head applies; malformed retry state fails closed. An absent first
 * busy time skips the window park, so only the next-retry wait applies.
 */
function secondReviewSeatBackoffDecision(
  retryState: unknown,
  head12: string | null,
  now: number,
  windowMinutes: number,
): LaneRunDecision | null {
  if (retryState === undefined || retryState === null) {
    return null;
  }
  if (!isPlainRecordObject(retryState)) {
    return WAIT_FACTS_INCONSISTENT;
  }
  const retryStep = ownProp(retryState, 'step');
  const retryHead12 = ownProp(retryState, 'head12');
  if (retryStep !== 'code-review' || retryHead12 !== head12) {
    return null;
  }
  const count = ownProp(retryState, 'count');
  const nextRetryAtIso = ownProp(retryState, 'nextRetryAtIso');
  if (!reviewRetryCountIsValid(count) || !reviewRetryTimeIsValid(nextRetryAtIso)) {
    return WAIT_FACTS_INCONSISTENT;
  }
  const firstBusyAtIso = ownProp(retryState, 'firstBusyAtIso');
  if (firstBusyAtIso !== undefined) {
    if (typeof firstBusyAtIso !== 'string' || Number.isNaN(Date.parse(firstBusyAtIso))) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (reviewBusyWindowElapsed(firstBusyAtIso, now, windowMinutes)) {
      return { kind: 'park', reason: 'review-seat-unavailable', qualifier: null, parkedFrom: 'accepting' };
    }
  }
  if (now < Date.parse(nextRetryAtIso)) {
    return { kind: 'wait', reason: 'review-seat-unavailable' };
  }
  return null;
}

/** A seat the caller chose with selectSeat / selectReviewSeat (S1a), or none eligible. */
/**
 * `escalation: true` marks a run an older build escalated to a seat that no longer exists: the park
 * that follows comes back after every resume, so the run can only be stopped.
 */
export type LaneRunSeatFact =
  | { readonly ok: true; readonly seatIndex: number; readonly retry?: number }
  | { readonly ok: false; readonly transient?: true; readonly escalation?: true };

/** The run's latest attempt as the decider reads it; `laneRunAttemptPhaseOf` maps AttemptState. */
export type LaneRunAttemptPhase =
  | 'prepared' | 'dispatching' | 'running' | 'blocked' | 'ended' | 'collected' | 'cancelled';

export interface LaneRunAttemptFact {
  readonly attemptId: string;
  /** The run round its prepare key named. */
  readonly round: number;
  /** Its implementer seat index. */
  readonly seatIndex: number;
  readonly phase: LaneRunAttemptPhase;
  /** `stopReasonOf(record)` (S1a). */
  readonly stopReason: StopReasonValue;
  /** When a running attempt is past ExecutionLimits; null = no deadline known. */
  readonly deadlineIso: string | null;
  /**
   * CB42: true only for a running fix attempt that has run past the no-progress cap with no new
   * commit on its worktree. Absent otherwise (an unreadable worktree reads absent, never true).
   */
  readonly fixNoProgress?: true;
  /**
   * Only for a cancelled attempt whose own `stop-timeout` recorded the new commit it left on a clean
   * worktree (`laneRunStoppedHead`), the only one its collection may take. Absent otherwise, and for an
   * ordinal without a record.
   */
  readonly stoppedHead?: string;
  /** Stop intents already journalled for this attempt (the next stop's retry ordinal). */
  readonly stopsIssued: number;
  /**
   * The dispatch key of this attempt's (round, seat) (§3.9.1): `none` before any dispatch intent;
   * `not-started` when the dispatch was refused, or its reconcile found the record still `intent-recorded`
   * and the worktree idle (DispatchAttempt saves `dispatching` before calling the runner); `started` otherwise.
   */
  readonly dispatchResult: 'none' | 'not-started' | 'started';
  /** After collection: commits since base and the C1 manifest verdict; null before collection. */
  readonly collection: {
    readonly commits: number;
    readonly manifest: 'sealed' | 'missing' | 'mismatch';
    readonly headUnchanged: boolean;
  } | null;
  /** Only while the project's clone still has to receive this attempt's collected head. */
  readonly receive?: LaneRunReceiveFact;
}

/** A review of one kind at the current head (§3.4). */
export interface LaneRunReviewFact {
  /** none: never requested at this head; no-receipt: a request ended without a receipt (empty, one-line, tried to act, transport down). */
  readonly verdict: 'none' | 'pending' | 'no-receipt' | 'passed' | 'failed' | 'unknown';
  /** Seat index of the latest request of this kind at this head; null when none. */
  readonly seatIndex: number | null;
  /** Retries already issued for that seat at this head (0 or 1). */
  readonly retries: number;
  /**
   * RM2: counted intents on `seatIndex` at this head (absent: read as
   * `retries + 1`). Two unparseable verdicts from one seat make it exhausted.
   */
  readonly latestSeatIntents?: number;
  /** RM2: seats that gave two unparseable verdicts at this head; absent: none. */
  readonly exhaustedSeatIndexes?: readonly number[];
  /**
   * RSF1: true when the latest request's final result is `review-no-receipt`
   * with detail `seat-none` (the seat no longer exists); absent otherwise. A
   * retry on that seat can only fail the same way, so the decider moves to
   * the next seat instead of retrying it.
   */
  readonly seatNone?: true;
  /**
   * True when the latest answer was unusable (empty, cut off, not parseable or not read-only): the repeat goes
   * to `reviewSeat` when that is another seat. Absent otherwise.
   */
  readonly unusableAnswer?: true;
  /** Consecutive latest requests whose diff or brief could not be read, so no seat was asked; absent when none. */
  readonly inputUnreadable?: number;
}

/**
 * The plain reason of a state entry that skips the CI-fix rounds: the failing non-required
 * quality check has no findings on the pull request's changed lines. A fixed token, like every
 * other reason the journal carries.
 */
export const QUALITY_CHECK_NO_FINDINGS_ON_CHANGED_LINES = 'quality-check-no-findings-on-changed-lines';

export interface LaneRunFacts {
  /** Projected state; `parked` exactly when `record.parked` is set (K1b). */
  readonly state: LaneRunStateValue;
  /** Halt marker present (§3.7) (K7). */
  readonly halted: boolean;
  /** The strongest stop recorded for the run (K1b / K7). */
  readonly stopMode: RunStopMode | null;
  /** When the first stop entry of the run was recorded; null when none (K1b). */
  readonly stopRequestedAtIso: string | null;
  /** `policy.conductor.stopGraceMinutes` (D12, default 45) (K2 / K7). */
  readonly stopGraceMinutes: number;
  /** The run's last keyed intent without a result (§3.5) (K1b; reconcile in K4/K6). */
  readonly pendingIntent: { readonly key: string; readonly step: LaneRunKeyStep; readonly reconciliation: 'unread' | 'ambiguous'; readonly uncertain?: true } | null;
  /** Capacity, one active run per package, global cap (§3.6) (K3/K4). */
  readonly admission: 'admitted' | 'no-capacity' | 'package-busy' | 'global-cap';
  /** Run usage ≥ `policy.perLaneCostCeiling`; unreadable usage = false (K4). */
  readonly costCeilingReached: boolean;
  /** `selectSeat` for `implementerRoleFor(record.round, state)` (K4). */
  readonly implementerSeat: LaneRunSeatFact;
  /**
   * `selectReviewSeat` for the review kind due (K5). When that review kind already has a
   * recorded failure in this run, the supplier must select the same seat again (D10), or
   * supply `{ ok: false }` when that seat is unavailable; it never moves to another seat.
   */
  readonly reviewSeat: LaneRunSeatFact;
  /**
   * PT1d: passes already taken, for the review kind whose rules are running,
   * with no free review seat. Absent parks `review-seat-unavailable`; when
   * present and below `REVIEW_SEAT_UNAVAILABLE_MAX_PASSES`, the step waits.
   * The driver records it. This decider only reads it.
   */
  readonly reviewSeatUnavailablePasses?: number;
  /** CB43: `policy.conductor.reviewSeatUnavailableWindowMinutes`; absent reads as 120. */
  readonly reviewBusyWindowMinutes?: number;
  /** Implementer seat indexes already dispatched in `record.round` (K4). */
  readonly roundSeatIndexes: readonly number[];
  /** The run's latest attempt; null before the first prepare (K4). */
  readonly attempt: LaneRunAttemptFact | null;
  /** Current head of the run's branch (collected head, or the PR head once pushed) (K4/K6). */
  readonly head12: string | null;
  /** The lane's full head sha when the attempt artifacts carry it; absent or null reads as unknown (the PR head is then not verified and reads as moved). */
  readonly headSha?: string | null;
  /** Head of the run's last `accepted` acceptance (K1b). */
  readonly acceptedHead12: string | null;
  /** Gate result at `head12`; `unknown` is not a pass (K4, S2b). */
  readonly gate: 'none' | 'pending' | 'passed' | 'failed' | 'unknown' | 'congested';
  /**
   * The congested gate run at `head12` (KF-30c2): its retry (0 = run 0) and
   * the `gate-congested` result's time, or null when the latest gate result
   * is not a congestion. Non-null only when `gate === 'congested'`.
   */
  readonly gateCongestion: { readonly retry: number; readonly atIso: string } | null;
  /**
   * The unknown gate run at `head12` (GU1): the highest-retry gate intent whose
   * final result is neither a pass, fail nor congestion, with its retry and
   * whether an operator abandoned it. Non-null only when `gate === 'unknown'`.
   */
  readonly gateUnknown?: { readonly retry: number; readonly operatorAbandoned: boolean; readonly refused?: true; readonly gitFolderChanged?: true } | null;
  /**
   * GD1: the round of the gate intent at `head12` with the highest round, then
   * highest retry (0 = run 0); null when there is no gate intent at the head.
   * Absent reads as unknown (the re-gate bound is not applied).
   */
  readonly gateLatestRound?: number | null;
  /**
   * GD1: the failed gate run at `head12` — its retry (0 = run 0) and how many
   * distinct gate intents in the same `(round, head12)` ended `gate-failed`.
   * Non-null only when `gate === 'failed'`; absent reads as no retry.
   */
  readonly gateFailed?: { readonly retry: number; readonly failedCount: number } | null;
  /** GD1: whether the latest `fixing` conduct was driven by a `gating` failure; absent reads as false. */
  readonly fixRoundGateDriven?: boolean;
  /**
   * R7b: the run's journal holds the seat-escalation conduct into `fixing`. The
   * one escalation fix attempt is placed in the last round (`LANE_RUN_MAX_ROUND`)
   * instead of parking `blocker-after-round-2`; absent reads as false.
   */
  readonly seatEscalated?: boolean;
  /**
   * GD1: whether the fix attempt's worktree has no uncommitted and no
   * untracked paths (a read-only `inspectWorktree`); absent reads as
   * not-clean, so a re-gate never fires on a guess.
   */
  readonly worktreeCleanForReGate?: boolean;
  /**
   * PF2: the conductor pass probed this run's recorded worktree and decided it is
   * a phantom (absent on its host, or never recorded past the grace window).
   * Absent or false reads as no finding: only a decided park ever sets it.
   */
  readonly worktreePhantom?: boolean;
  /**
   * CB30: in `collecting` only: the review kind whose failure at `head12` drove
   * the fix round, how many counted intents of that kind ended `review-failed`
   * at the head, and whether a review of that kind was requested after the
   * latest failure. Absent: no failed review at the head.
   */
  readonly freshReview?: {
    readonly kind: 'brief-check' | 'code-review';
    readonly failedCount: number;
    readonly issued: boolean;
    /** The head's one fresh review was requested and the run has since entered `fixing`: spent for good. */
    readonly used: boolean;
  };
  /** Receipts per (reviewer, kind) at `head12` (RW1) (PC/K5). */
  readonly briefCheck: LaneRunReviewFact;
  readonly codeReview: LaneRunReviewFact;
  /**
   * PMR1: the journal fact of the `pre-merge` review request at `head12`. Absent
   * reads as `none`. The receipt fact `preMerge` below stays the authority on
   * the verdict; this one only says whether a request was issued, is in flight,
   * or was dropped without a receipt.
   */
  readonly preMergeReview?: LaneRunReviewFact;
  /**
   * PMR1: whether the conductor can request a review at all (seat comparison,
   * review port, assessment port and work-order lookup are all wired). Absent
   * reads as wired. When `false`, `merging` keeps the pre-PMR1 hold (post
   * `pending`, no request, no park), so an installation that cannot review
   * does not start parking.
   */
  readonly preMergeReviewWired?: boolean;
  /** Tier 2 pre-merge receipt for `head12` (D3) (K6). */
  readonly preMerge: 'none' | 'passed' | 'failed' | 'unknown';
  /** KS7a-2: the latest final `premerge` journal result at `head12` (the merging hold's post). */
  readonly premergePost: 'none' | 'success' | 'failure' | 'refused' | 'overtaken';
  /**
   * U6: the verified base-merge carry from the lane head (`headSha`) to the PR
   * head, from the journal or a fresh `qualifyBaseMergeCarry`; absent or null
   * when no head move qualifies. When it matches, `premergePost` is read at the
   * PR head's key, not the lane head's.
   */
  readonly premergeCarry?: PremergeCarry | null;
  /** U6: the head move was definitively refused by the carry evidence (not merely unanswered); absent reads as false. */
  readonly premergeCarryRefused?: boolean;
  /** KS7b: what the merge queue made of the run's enqueued head at (round, `head12`), from the journal. */
  readonly mergeEnqueue: LaneRunMergeEnqueueFact;
  /** `AssessHeadAcceptance` at `head12` (K6). */
  readonly acceptance: 'none' | 'accepted' | 'rejected' | 'unknown';
  /**
   * The accept retry ordinal at `head12` (KF-23). The decider no longer retries
   * accept: a rejected assessment is terminal at its head, so the retry ordinal
   * never drives an accept act. It is kept because `LANE_RUN_MAX_RETRY` and the
   * journal shape still record it.
   */
  readonly acceptanceRetry: number | null;
  /**
   * Why the head's acceptance was rejected; set only when `acceptance === 'rejected'`
   * (AR1). `review-findings` means every blocker is kind `other` with a failed
   * brief-check or code-review receipt carrying findings at the head; absent reads
   * as `other`.
   */
  readonly acceptanceRejection?: 'review-findings' | 'second-review-required' | 'review-owed' | 'slow-gate' | 'slow-gate-infra' | 'git-folder-changed' | 'ci-owed' | 'other';
  /**
   * With `acceptanceRejection` `ci-owed`: the accept retry ordinal that takes the suites from CI, or null/absent while the
   * head is not on its pull request yet. Read in `accepting` only.
   */
  readonly ciOwedAccept?: number | null;
  /** CB21: the accept retry ordinal for re-assessing a head that needs a second review (see AcceptanceFacts); absent reads as none. */
  readonly secondReviewReassess?: number | null;
  /**
   * SLOWGATE: the accept retry ordinal that re-runs the slow gate phase at this head, or null/absent when none is due
   * (see `AcceptanceFacts.slowGateRetry`). Read in `accepting` only.
   */
  readonly slowGateRetry?: number | null;
  /**
   * An accept that ended `acceptance-unknown` at this head: the accept retry ordinal of a new acceptance (once
   * automatically before the first park, once more per operator resume), or null/absent when none is due.
   */
  readonly acceptUnknownRetry?: number | null;
  /** CB21: in `accepting`, the next eligible reviewer seat for a second code review at this head (an unused seat of another model family); absent or not ok reads as none. */
  readonly secondReviewSeat?: LaneRunSeatFact;
  /** `CiStatePort` at `head12` (PC/K6). */
  readonly ci: 'pending' | 'passed' | 'failed' | 'unknown';
  /** GB4: a final `ci` result with reason `ci-failed` is already recorded at this head in this round; absent reads as false. */
  readonly ciFailureRecorded?: boolean;
  /**
   * CB41: the head's CI failed only on non-test quality checks and the run still has a CI-fix round
   * (`policy.conductor.ciFixRounds` minus the CI-fix rounds already used). Set only in `watching-ci`;
   * absent reads as false, so a test failure or an unreadable failure keeps the park.
   */
  readonly ciFixAvailable?: boolean;
  /**
   * A non-required quality check failed with no findings on the pull request's changed lines: the
   * run enters `merging` instead of a CI-fix round. Set only in `watching-ci`; absent reads as false.
   */
  readonly ciQualityUnchangedPass?: boolean;
  /** CB41: as `ciFixAvailable`, but other checks of the head still run, so the choice waits for them; absent reads as false. */
  readonly ciFixPending?: boolean;
  /** When the run last entered `watching-ci` (the journal's time): the start of the `ciFixPending` wait; absent or null reads as unknown. */
  readonly ciWatchedSinceIso?: string | null;
  /**
   * CB49: the retry ordinal of the next `push` at `head12` when the previous push intent was abandoned by an
   * operator resume while the PR still shows another head; absent or null keeps the plain, once-only push key.
   */
  readonly pushRetry?: number | null;
  /** CB41: the `fixing` state was entered by a CI-fix round, which is placed in the last round like the escalation round; absent reads as false. */
  readonly ciFixRound?: boolean;
  /** The run's PR as the forge reports it (K6, AM4b); `containsLaneHead` is true when the PR head is, or contains as an ancestor, the collected lane head (CT-2a). */
  readonly pr: {
    readonly state: 'open' | 'merged' | 'closed';
    readonly head12: string;
    /** The snapshot's full head sha when the forge read carries it; absent reads as unknown (never a match). */
    readonly headSha?: string;
    /** U6: the forge's base branch of the open PR; absent reads as unknown (a carry never qualifies on it). */
    readonly baseRef?: string;
    readonly containsLaneHead: boolean;
    /**
     * REM-MERGEDRUN: the forge confirmed by a read of this PR, at the run's own branch and base, that it merged.
     * Only the pass's confirmed-merge read sets it; absent reads as unconfirmed.
     */
    readonly mergedConfirmed?: boolean;
    /** With `mergedConfirmed`: whether the merged PR carries the newest collected head (the nearest attempt with artifacts). */
    readonly carry?: 'carried' | 'answered-false' | 'unavailable';
    /**
     * The forge confirmed by this pass's reads that the PR was closed without a merge:
     * a close at least five minutes before the pass, at the run's own branch and base,
     * not a fork's, and still closed on a fresh read before the decision. The read's
     * age replaces any stored "seen twice" state; absent reads as unconfirmed.
     */
    readonly closedConfirmed?: boolean;
  } | null;
  /** The step whose latest result in this round at this head was a refusal (K1b). */
  readonly refusedStep: LaneRunKeyStep | null;
  /** The latest final step result is a `collect` refusal at `round` whose reason says the worktree was normalized; absent reads as false. */
  readonly collectRefusalNormalized?: boolean;
  /**
   * A live read of the attempt's worktree: no uncommitted and no untracked paths. The refusal reason alone
   * never proves it (the cleanup after the journal write is best effort); absent reads as not clean.
   */
  readonly worktreeCleanForCollectRetry?: boolean;
  /** The latest final `prepare` result at `round` is a refusal, which `refusedStep` cannot show while the prior attempt is `ended`; absent reads as false. */
  readonly prepareRefusedAtFixRound?: boolean;
  /** An unreadable door reads true; `policyGrant` per AM4a (K6). KS7b: the branch and the train belong to the merge queue. */
  readonly merge: { readonly oneWayDoor: boolean; readonly policyGrant: boolean };
}

const PHASE_OF_ATTEMPT_STATE: Record<AttemptStateValue, LaneRunAttemptPhase> = {
  'intent-recorded': 'prepared',
  dispatching: 'dispatching',
  running: 'running',
  reconciling: 'running',
  blocked: 'blocked',
  ended: 'ended',
  collected: 'collected',
  cancelled: 'cancelled',
};

/**
 * AttemptState → phase: intent-recorded→prepared, dispatching→dispatching, running and reconciling→running,
 * blocked→blocked, ended→ended, collected→collected, cancelled→cancelled; anything else → blocked (fail closed).
 */
export function laneRunAttemptPhaseOf(state: unknown): LaneRunAttemptPhase {
  if (typeof state !== 'string' || !Object.prototype.hasOwnProperty.call(PHASE_OF_ATTEMPT_STATE, state)) {
    return 'blocked';
  }
  return PHASE_OF_ATTEMPT_STATE[state as AttemptStateValue];
}

export type LaneRunWaitReason =
  | 'admission' | 'dispatch-pending' | 'lane-running' | 'prior-not-ended' | 'gate-pending'
  | 'review-pending' | 'premerge-pending' | 'ci-pending' | 'ci-unknown' | 'merge-train' | 'parked'
  | 'session-stagger'
  | 'stop-unconfirmed' | 'facts-inconsistent' | 'stop-draining' | 'stop-grace-exceeded'
  | 'gate-congested'
  | 'review-seat-unavailable' | 'manifest-unreadable'
  // CB20: a conductor halt is in force and no stop is pending: the run waits, and continues when the halt lifts.
  | 'halted';

export type LaneRunDecision =
  | { readonly kind: 'act'; readonly step: LaneRunKeyStep; readonly key: string; readonly round: number;
      readonly seatIndex: number; readonly head12: string | null; readonly retry: number | null }
  | { readonly kind: 'reconcile'; readonly step: LaneRunKeyStep; readonly key: string }
  | { readonly kind: 'cancel'; readonly key: string; readonly attemptId: string; readonly round: number;
      readonly seatIndex: number; readonly retry: number | null }
  | { readonly kind: 'enter'; readonly to: LaneRunStateValue;
      /** The plain reason of the state entry, journalled beside it; absent when the entry needs no reason. */
      readonly detail?: string }
  | { readonly kind: 'park'; readonly reason: LaneRunParkReason; readonly qualifier: string | null;
      readonly parkedFrom: LaneRunStateValue; readonly reasonCode?: 'uncertain';
      /** A fixed code that says more than the reason; journalled beside the park, never on the run record. */
      readonly detail?: ParkDetailCode }
  | { readonly kind: 'abandon-gate'; readonly key: string; readonly cause?: 'review-failed' }
  | { readonly kind: 'wait'; readonly reason: LaneRunWaitReason }
  | { readonly kind: 'done' };

const WAIT_FACTS_INCONSISTENT: LaneRunDecision = { kind: 'wait', reason: 'facts-inconsistent' };

/**
 * The one decision the run's next driver step takes. Crash-safe order: reconcile before acting, a
 * requested stop before the halt and every state rule, the halt before any external action; unknown is
 * never a pass; a seat switch only where no review receipt was recorded. Always returns a decision,
 * never throws.
 */
/**
 * A merged PR counts for the lane when its head is the collected lane head or
 * contains it as an ancestor (CT-2a); every merged-PR rule (M3, G3d, G5) reads it here.
 */
function mergedPrCarriesLaneHead(pr: NonNullable<LaneRunFacts['pr']>, laneHead12: string | null): boolean {
  return pr.head12 === laneHead12 || pr.containsLaneHead;
}

/**
 * G3b0 (R4a): a settled open-pr park leaves to `watching-ci` by itself.
 * A run parked `ambiguous open-pr` whose resume adopted exactly one open PR
 * (the resume saved `record.prNumber` and settled the spent key, so no
 * intent is pending) is only waiting on CI for an already-open PR: G3b
 * below would wait on it forever, and the `opening-pr` parkedFrom exit
 * would decide `open-pr` again on the spent key. The PR fact the parked
 * read gathered must still name an open PR at the lane head; anything
 * else — no PR fact, another head, a closed or merged PR — keeps the park.
 * A recorded stop keeps it too, so the stop rules below decide.
 * Total; never throws.
 */
function laneRunSettledOpenPrDecision(record: LaneRunRecord, facts: LaneRunFacts): LaneRunDecision | null {
  if (facts.state !== 'parked' || record.parked === null || facts.pendingIntent !== null || facts.stopMode !== null) {
    return null;
  }
  if (record.parked.reason !== 'ambiguous' || record.parked.qualifier !== 'open-pr' || record.prNumber === null) {
    return null;
  }
  const pr = facts.pr;
  if (pr === null || pr.state !== 'open' || pr.head12 !== facts.head12) {
    return null;
  }
  return { kind: 'enter', to: 'watching-ci' };
}

const MERGED_CONFIRMED_STATES: readonly LaneRunStateValue[] = [
  'dispatching', 'running', 'seat-failed', 'collecting', 'gating', 'brief-check', 'code-review', 'fixing', 'accepting',
  'opening-pr', 'pushing', 'awaiting-premerge', 'watching-ci', 'merging', 'parked',
];

/**
 * REM-MERGEDRUN: whether a confirmed merged PR may decide this run. Not under a halt or a recorded stop, not for `ready` or a terminal
 * state, not while an unread intent of another step is pending (it reconciles first, as under G3f; an unread gate
 * intent therefore delays the rule until that gate answers), and not while a started dispatch is unreconciled (G4j). Total; never throws.
 */
function mergedConfirmedMayDecide(facts: LaneRunFacts): boolean {
  // An operator stop always wins: the stop rules decide while a stop is recorded.
  if (facts.halted || facts.stopMode !== null || facts.pr === null || facts.pr.state !== 'merged' || facts.pr.mergedConfirmed !== true) {
    return false;
  }
  if (!MERGED_CONFIRMED_STATES.includes(facts.state)) {
    return false;
  }
  const pending = facts.pendingIntent;
  if (pending !== null && pending.reconciliation === 'unread' && pending.step !== 'premerge' && pending.step !== 'merge-enqueue') {
    return false;
  }
  if (facts.attempt !== null && facts.attempt.phase === 'prepared' && facts.attempt.dispatchResult === 'started') {
    return false;
  }
  return true;
}

/**
 * G3f (R4c): a merged PR that carries the lane head ends the run from an
 * eligible waiting state — a park (for every reason, without a live attempt),
 * `awaiting-premerge`, `watching-ci` or `merging` — by itself. An unread intent shadows the rule unless its step is
 * `premerge` or `merge-enqueue` (a pending queue hand-off must not hide the merge the queue made); any other unread intent reconciles first. An
 * ambiguous intent cannot shadow it. Under a halt nothing changes (the halt
 * rules decide, as today), and a merged PR that does not carry the lane head
 * is left to the existing rules. Total; never throws.
 */
function laneRunMergedPrDecision(facts: LaneRunFacts): LaneRunDecision | null {
  if (facts.halted) {
    return null;
  }
  // 1. An unread intent shadows the rule unless its step is premerge.
  // An unread merge intent reconciles first, as before.
  if (
    facts.pendingIntent !== null &&
    facts.pendingIntent.reconciliation === 'unread' &&
    facts.pendingIntent.step !== 'premerge' &&
    facts.pendingIntent.step !== 'merge-enqueue'
  ) {
    return null;
  }
  if (facts.pr === null || facts.pr.state !== 'merged') {
    return null;
  }
  if (!mergedPrCarriesLaneHead(facts.pr, facts.head12)) {
    return null;
  }
  // 2. A parked run whose latest attempt is still live returns null.
  if (facts.state === 'parked' && facts.attempt !== null) {
    const live =
      facts.attempt.phase === 'dispatching' ||
      facts.attempt.phase === 'running' ||
      facts.attempt.phase === 'blocked';
    if (live) {
      return null;
    }
  }
  if (
    facts.state === 'parked' ||
    facts.state === 'awaiting-premerge' ||
    facts.state === 'watching-ci' ||
    facts.state === 'merging'
  ) {
    return { kind: 'enter', to: 'merged' };
  }
  return null;
}

/**
 * RM3 fix round 2: whether the PR's head has moved off the lane's head.
 * `O(1)`: two string compares, no getter, no iteration. At full sha precision
 * when both shas are known — a move that shares the 12-character prefix is
 * still a move. When either full sha is unavailable the head is not verified
 * and reads as moved (fail closed; a 12-character prefix match proves nothing).
 */
function laneRunPrHeadMovedOf(facts: LaneRunFacts): boolean {
  const pr = facts.pr;
  if (pr === null) {
    return false;
  }
  if (typeof pr.headSha === 'string' && typeof facts.headSha === 'string') {
    return pr.headSha !== facts.headSha;
  }
  // Fail closed: without both full shas the head is not verified, so it reads as moved.
  return true;
}

/**
 * U6: a Tier 2 head move the carry evidence definitively refused (a hand-resolved
 * merge, a lane-authored change, red CI, a non-merge move) parks `branch-behind`
 * through the strict-path exit of `laneRunBranchBehindExit`, rather than waiting
 * on a receipt that can never match. An unanswered question (no evidence port,
 * CI pending, an unreadable mirror) is not a refusal and returns null. Total.
 */
function laneRunHeadMoveRefusedPark(facts: LaneRunFacts): LaneRunDecision | null {
  if (facts.premergeCarryRefused !== true) {
    return null;
  }
  const exit = laneRunBranchBehindExit({ mergePath: 'strict', branchBehind: true, overlapOnMain: true });
  return exit.kind === 'park'
    ? { kind: 'park', reason: exit.reason, qualifier: null, parkedFrom: facts.state }
    : null;
}

/**
 * KS7a-2: the merging hold's decision (speed plan §3.6.2, D20; §3.3.1): post
 * the `premerge` commit status, the merge hold, before the policy-grant /
 * train / merge tail. Returns `null` to fall through to that tail. Total;
 * never throws. A `wait` hold posts `pending`, a `released` hold posts
 * `success`, a `fail` hold posts `failure` (or sends the run to a fix round
 * when the failure is already posted); a park hold, a posted result whose
 * side mismatches the hold, and a refused post post nothing and park. An
 * `overtaken` post at the reviewed head never hides where the PR head is now:
 * the head-move rule decides first, and only an unmoved head parks on it (its
 * key is spent, so nothing is posted again).
 */
function laneRunPremergeDecision(record: LaneRunRecord, facts: LaneRunFacts): LaneRunDecision | null {
  if (facts.premergePost === 'refused') {
    return { kind: 'park', reason: 'step-refused', qualifier: 'premerge', parkedFrom: facts.state };
  }
  const limit = laneRunFixRoundLimitOf(record);
  const hold = laneRunMergeHold(record.tier, facts.preMerge, record.round, limit);
  if (hold.kind === 'fail' && facts.premergePost === 'failure') {
    const outcome = afterLaneRunFailure(record.round, 'pre-merge', limit);
    return outcome.kind === 'enter'
      ? { kind: 'enter', to: outcome.to }
      : { kind: 'park', reason: outcome.reason, qualifier: null, parkedFrom: facts.state };
  }
  // RM3: a Tier 2 `released` hold never posts success while the PR's head has
  // moved off the lane's head: the pending post waits until a receipt for the
  // PR's head exists. A lane head move is G7's re-gating, not this guard.
  // Fix round 2: the move is detected at full sha precision when both shas
  // are known — two distinct heads sharing the 12-character prefix are still
  // a move; without both shas the head is unverified and reads as moved.
  // Helper round 2: once the merge queue has recorded an outcome for the run
  // (its `update-branch` may itself have moved the PR head), the queue outcome
  // (`dropped-fixable`, `held`, `stuck`, `merged`) is handled by the merge
  // tail, never masked by this guard.
  // U6: a head move that is only the base branch merged into the reviewed head
  // (verified by `qualifyBaseMergeCarry`, facts.premergeCarry) carries the
  // release to the PR head, so the post is made, and read, at the PR head. Any
  // other move the evidence definitively refuses parks `branch-behind` (the
  // strict-path exit of `laneRunBranchBehindExit`); an unanswered question
  // (evidence unavailable, CI not yet green) keeps waiting.
  let postHead12 = facts.head12;
  if (
    record.tier === 2 && hold.kind === 'released' && facts.mergeEnqueue === 'none' &&
    facts.pr !== null && laneRunPrHeadMovedOf(facts)
  ) {
    if (!premergeCarryMatches(facts.premergeCarry, facts.headSha, facts.pr.headSha)) {
      return laneRunHeadMoveRefusedPark(facts) ?? { kind: 'wait', reason: 'premerge-pending' };
    }
    postHead12 = facts.pr.head12;
  }
  if (facts.premergePost === 'overtaken') {
    return { kind: 'park', reason: 'step-refused', qualifier: 'premerge', parkedFrom: facts.state };
  }
  if (hold.kind === 'released' && facts.premergePost === 'success') {
    return null;
  }
  const post = facts.premergePost === 'none' && (hold.kind === 'wait' || hold.kind === 'released' || hold.kind === 'fail');
  if (!post) {
    return { kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: facts.state };
  }
  if (postHead12 === null) {
    return WAIT_FACTS_INCONSISTENT;
  }
  const attempt = facts.attempt;
  if (attempt === null || attempt.round !== record.round) {
    return WAIT_FACTS_INCONSISTENT;
  }
  const built = laneRunPremergeKey(record.runId, record.round, postHead12);
  if (!built.ok) {
    return WAIT_FACTS_INCONSISTENT;
  }
  return {
    kind: 'act',
    step: 'premerge',
    key: built.key,
    round: record.round,
    seatIndex: attempt.seatIndex,
    head12: postHead12,
    retry: null,
  };
}

/**
 * The decision rules the global guards and the state switch share. They read
 * the run's record, its facts and the parsed clock, and nothing else; every
 * rule is pure and total.
 */
function laneRunDeciderRules(record: LaneRunRecord, facts: LaneRunFacts, now: number) {
  const wait = (reason: LaneRunWaitReason): LaneRunDecision => ({ kind: 'wait', reason });
  const park = (reason: LaneRunParkReason, qualifier: string | null): LaneRunDecision =>
    ({ kind: 'park', reason, qualifier, parkedFrom: facts.state });
  const enter = (to: LaneRunStateValue): LaneRunDecision => ({ kind: 'enter', to });

  const act = (input: {
    step: LaneRunKeyStep;
    round: number;
    seatIndex: number;
    head12: string | null;
    retry: number | null;
    attemptOrdinal: number | null;
  }): LaneRunDecision => {
    if (LANE_RUN_KEY_HEAD_RULE[input.step] === 'required' && input.head12 === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    const built = buildLaneRunStepKey({
      runId: record.runId,
      round: input.round,
      step: input.step,
      seatIndex: input.seatIndex,
      attemptOrdinal: input.attemptOrdinal,
      head12: input.head12,
      retry: input.retry,
    });
    if (!built.ok) {
      return WAIT_FACTS_INCONSISTENT;
    }
    return {
      kind: 'act',
      step: input.step,
      key: built.key,
      round: input.round,
      seatIndex: input.seatIndex,
      head12: input.head12,
      retry: input.retry,
    };
  };

  const prepareAct = (round: number, seatIndex: number): LaneRunDecision =>
    act({
      step: 'prepare',
      round,
      seatIndex,
      head12: null,
      retry: null,
      attemptOrdinal: record.attemptIds.length + 1,
    });

  const dispatchAct = (attempt: LaneRunAttemptFact): LaneRunDecision =>
    act({
      step: 'dispatch',
      round: attempt.round,
      seatIndex: attempt.seatIndex,
      head12: null,
      retry: null,
      attemptOrdinal: record.attemptIds.indexOf(attempt.attemptId) + 1,
    });

  /**
   * KF-1: a crash between the journalled dispatch result (`completed`
   * `dispatch-started`, or a reconcile's `reconciled`) and the `dispatching`
   * conduct leaves the run `ready`, `seat-failed` or `fixing` with a started,
   * still-live attempt. The lost conduct is repaired (`enter dispatching`),
   * never a second attempt prepared and never the dispatch re-sent. An
   * `ended` or `collected` attempt is not live, and `cancelled` is the
   * dispatching rules' own transition, so none of them repairs.
   */
  const lostDispatchConduct = (attempt: LaneRunAttemptFact, round: number): boolean =>
    attempt.dispatchResult === 'started' &&
    attempt.round === round &&
    (attempt.phase === 'dispatching' || attempt.phase === 'running' || attempt.phase === 'blocked');

  const dispatchOrPrepare = (
    round: number,
    attempt: LaneRunAttemptFact | null,
    seat: LaneRunSeatFact,
  ): LaneRunDecision => {
    if (attempt !== null && lostDispatchConduct(attempt, round)) {
      return enter('dispatching');
    }
    if (attempt !== null && attempt.phase === 'prepared' && attempt.round === round) {
      // A prepared attempt whose dispatch was refused (or whose intent was
      // reconciled as never started) goes straight to the dispatch act: that
      // act only cancels the attempt, and waiting on admission would never
      // let a refusal of `no-reservation` recover.
      if (attempt.dispatchResult === 'not-started') {
        return dispatchAct(attempt);
      }
      if (facts.admission !== 'admitted') {
        return wait('admission');
      }
      return dispatchAct(attempt);
    }
    if (!seat.ok) {
      return park(seatsExhaustedReason(round, seat), null);
    }
    return prepareAct(round, seat.seatIndex);
  };

  // CB42: no seat left in a fix round parks `fix-seats-exhausted` unless the block is transient
  // (policy bar or missing family comparator); the first pass keeps its own reason.
  // A run escalated to a seat that no longer exists parks `escalation-seat-unavailable`.
  const seatsExhaustedReason = (
    round: number,
    seat: LaneRunSeatFact,
  ): 'seat-plan-exhausted' | 'fix-seats-exhausted' | 'escalation-seat-unavailable' =>
    !seat.ok && seat.escalation === true && facts.state === 'fixing'
      ? 'escalation-seat-unavailable'
      : (round >= 1 || facts.state === 'fixing') && (seat.ok || seat.transient !== true)
        ? 'fix-seats-exhausted'
        : 'seat-plan-exhausted';

  const stopAct = (attempt: LaneRunAttemptFact, onExhausted: LaneRunDecision): LaneRunDecision => {
    if (attempt.stopsIssued > LANE_RUN_MAX_RETRY) {
      return onExhausted;
    }
    const retry = attempt.stopsIssued === 0 ? null : attempt.stopsIssued;
    return act({
      step: 'stop',
      round: attempt.round,
      seatIndex: attempt.seatIndex,
      head12: null,
      retry,
      attemptOrdinal: null,
    });
  };

  const fixRoundLimit = laneRunFixRoundLimitOf(record);

  const afterFailure = (round: number, cause: LaneRunFailureCause): LaneRunDecision => {
    const outcome = afterLaneRunFailure(round, cause, fixRoundLimit);
    if (outcome.kind === 'enter') {
      return enter(outcome.to);
    }
    return park(outcome.reason, null);
  };

  const reviewSeatUnavailableDecision = (): LaneRunDecision => {
    const passes = facts.reviewSeatUnavailablePasses;
    if (passes === undefined) {
      return park('review-seat-unavailable', null);
    }
    if (typeof passes !== 'number' || !Number.isSafeInteger(passes) || passes < 0) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (passes >= REVIEW_SEAT_UNAVAILABLE_MAX_PASSES) {
      return park('review-seat-unavailable', null);
    }
    return wait('review-seat-unavailable');
  };

  const reviewAct = (kind: 'brief-check' | 'code-review' | 'pre-merge', seatIndex: number, retry: number | null): LaneRunDecision =>
    act({ step: kind, round: record.round, seatIndex, head12: facts.head12, retry, attemptOrdinal: null });

  /**
   * The repeat of a review that gave no usable answer, or null for any other review. An unreadable input is asked
   * again once on the same seat, which was not at fault, then the run parks: no other seat could read it either.
   * After an unusable answer the seat choice decides: it names the same seat only when no other one is usable, and
   * no seat once each has given its two answers. A pre-merge review keeps its own limit of one repeat in all.
   */
  const repeatAfterNoAnswer = (kind: 'brief-check' | 'code-review' | 'pre-merge', review: LaneRunReviewFact): LaneRunDecision | null => {
    if (review.seatIndex === null) {
      return null;
    }
    if (review.inputUnreadable !== undefined) {
      return review.inputUnreadable < LANE_RUN_REVIEW_INPUT_UNREADABLE_MAX ? reviewAct(kind, review.seatIndex, 1) : park('ambiguous', kind);
    }
    // A fresh review of a head that already has a FAIL never moves on: the rules below park it.
    if (review.unusableAnswer !== true || facts.freshReview !== undefined) {
      return null;
    }
    if (kind === 'pre-merge' && review.retries > 0) {
      return park('ambiguous', kind);
    }
    if (facts.reviewSeat.ok && facts.reviewSeat.seatIndex !== review.seatIndex) {
      return reviewAct(kind, facts.reviewSeat.seatIndex, null);
    }
    if ((review.latestSeatIntents ?? review.retries + 1) === 1) {
      return reviewAct(kind, review.seatIndex, 1);
    }
    return review.verdict === 'no-receipt' ? reviewSeatUnavailableDecision() : park('ambiguous', kind);
  };

  /**
   * The request side of a review kind: none, pending, no-receipt and unknown
   * verdicts. `passed` and `failed` are the caller's, because what follows a
   * verdict differs per kind. `pendingReason` is the wait a review in flight reads.
   */
  const requestRules = (
    kind: 'brief-check' | 'code-review' | 'pre-merge',
    review: LaneRunReviewFact,
    pendingReason: 'review-pending' | 'premerge-pending',
  ): LaneRunDecision | null => {
    // AB-TP4B: an outstanding review-transport retry for this step at this
    // head holds the re-request behind its backoff and its window. Malformed
    // retry state is facts-inconsistent (fail closed); the window parks
    // `review-seat-unavailable` only once the busy window has elapsed (CB43), and
    // before `nextRetryAtIso` the re-request waits. A decided verdict
    // (`passed`/`failed`) falls through to the caller's own rules.
    const retryState = ownProp(record, 'reviewTransportRetry');
    if (retryState !== undefined && retryState !== null) {
      if (!isPlainRecordObject(retryState)) {
        return WAIT_FACTS_INCONSISTENT;
      }
      const retryStep = ownProp(retryState, 'step');
      const retryHead12 = ownProp(retryState, 'head12');
      const retryCount = ownProp(retryState, 'count');
      const nextRetryAtIso = ownProp(retryState, 'nextRetryAtIso');
      if (retryStep === kind && retryHead12 === facts.head12) {
        if (
          typeof retryCount !== 'number' ||
          !Number.isSafeInteger(retryCount) ||
          retryCount < 0 ||
          typeof nextRetryAtIso !== 'string' ||
          Number.isNaN(Date.parse(nextRetryAtIso))
        ) {
          return WAIT_FACTS_INCONSISTENT;
        }
        if (review.verdict !== 'passed' && review.verdict !== 'failed') {
          // CB43: the park is the window, never a count.
          const firstBusy = ownProp(retryState, 'firstBusyAtIso');
          if (firstBusy !== undefined && (typeof firstBusy !== 'string' || Number.isNaN(Date.parse(firstBusy)))) {
            return WAIT_FACTS_INCONSISTENT;
          }
          if (reviewBusyWindowElapsed(firstBusy, now, facts.reviewBusyWindowMinutes ?? REVIEW_SEAT_UNAVAILABLE_WINDOW_MINUTES_DEFAULT)) {
            return park('review-seat-unavailable', null);
          }
          if ((review.verdict === 'none' || review.verdict === 'no-receipt' || review.verdict === 'unknown') && now < Date.parse(nextRetryAtIso)) {
            return wait('review-seat-unavailable');
          }
        }
      }
    }
    if (review.verdict === 'none') {
      if (!facts.reviewSeat.ok) {
        return reviewSeatUnavailableDecision();
      }
      return act({
        step: kind,
        round: record.round,
        seatIndex: facts.reviewSeat.seatIndex,
        head12: facts.head12,
        retry: null,
        attemptOrdinal: null,
      });
    }
    if (review.verdict === 'pending') {
      return wait(pendingReason);
    }
    const repeat = repeatAfterNoAnswer(kind, review);
    if (repeat !== null) {
      return repeat;
    }
    if (review.verdict === 'no-receipt') {
      if (review.retries === 0 && review.seatIndex !== null && review.seatNone !== true) {
        return act({
          step: kind,
          round: record.round,
          seatIndex: review.seatIndex,
          head12: facts.head12,
          retry: 1,
          attemptOrdinal: null,
        });
      }
      if (facts.reviewSeat.ok && facts.reviewSeat.seatIndex !== review.seatIndex) {
        return act({
          step: kind,
          round: record.round,
          seatIndex: facts.reviewSeat.seatIndex,
          head12: facts.head12,
          retry: null,
          attemptOrdinal: null,
        });
      }
      return reviewSeatUnavailableDecision();
    }
    if (review.verdict === 'unknown') {
      // A review whose verdict the conductor could not read is not a verdict on
      // the code: it gets one fresh review on the same seat at the same head,
      // then parks. A refused or unavailable review never reaches this branch:
      // its journalled `refused` result makes G8 park the run `step-refused`
      // first, which is right for a deterministic refusal. A retry never counts
      // as a pass. RM2: the seat that gave a SECOND unparseable verdict at this
      // head (and is recorded as exhausted) hands the next review to the next
      // seat in the plan; a seat's own first unparseable verdict is retried on
      // that seat, and when no other seat remains the run parks.
      if (review.seatIndex !== null && (review.latestSeatIntents ?? review.retries + 1) === 1) {
        return act({
          step: kind,
          round: record.round,
          seatIndex: review.seatIndex,
          head12: facts.head12,
          retry: 1,
          attemptOrdinal: null,
        });
      }
      const exhausted = review.exhaustedSeatIndexes;
      if (
        review.seatIndex !== null &&
        exhausted?.includes(review.seatIndex) === true &&
        facts.reviewSeat.ok &&
        facts.reviewSeat.seatIndex !== review.seatIndex &&
        !exhausted.includes(facts.reviewSeat.seatIndex)
      ) {
        return act({
          step: kind,
          round: record.round,
          seatIndex: facts.reviewSeat.seatIndex,
          head12: facts.head12,
          retry: null,
          attemptOrdinal: null,
        });
      }
      return park('ambiguous', kind);
    }
    return null;
  };

  const reviewRules = (kind: 'brief-check' | 'code-review'): LaneRunDecision => {
    const review = kind === 'brief-check' ? facts.briefCheck : facts.codeReview;
    const requested = requestRules(kind, review, 'review-pending');
    if (requested !== null) {
      return requested;
    }
    if (review.verdict === 'passed') {
      return kind === 'brief-check' ? enter('code-review') : enter('accepting');
    }
    return afterFailure(record.round, kind);
  };

  const dispatchingRules = (): LaneRunDecision => {
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (attempt.phase === 'running') {
      return enter('running');
    }
    if (attempt.phase === 'cancelled') {
      return enter('seat-failed');
    }
    if (attempt.phase === 'ended' || attempt.phase === 'collected') {
      return SEAT_TRIGGER_CLASSES.includes(attempt.stopReason)
        ? enter('seat-failed')
        : enter('running');
    }
    if (attempt.phase === 'blocked') {
      return park('ambiguous', 'dispatch');
    }
    return wait('dispatch-pending');
  };

  const runningRules = (): LaneRunDecision => {
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (attempt.phase === 'ended' || attempt.phase === 'collected') {
      return SEAT_TRIGGER_CLASSES.includes(attempt.stopReason)
        ? enter('seat-failed')
        : enter('collecting');
    }
    if (attempt.phase === 'cancelled') {
      // A seat stopped at its limit after it committed its work is collected and gated, not run again.
      return attempt.stoppedHead !== undefined ? enter('collecting') : enter('seat-failed');
    }
    if (attempt.phase === 'blocked') {
      return park('ambiguous', 'dispatch');
    }
    // CB42: a fix seat that recorded no commit by the cap is ended now, and the round falls
    // through to the next fix seat exactly as a timed-out seat does.
    if (attempt.phase === 'running' && attempt.fixNoProgress === true) {
      return stopAct(attempt, park('ambiguous', 'stop'));
    }
    if (attempt.phase === 'running' && attempt.deadlineIso !== null) {
      const deadline = Date.parse(attempt.deadlineIso);
      if (!Number.isNaN(deadline) && now >= deadline) {
        return stopAct(attempt, park('ambiguous', 'stop'));
      }
    }
    return wait('lane-running');
  };

  const seatFailedRules = (): LaneRunDecision => {
    if (facts.costCeilingReached) {
      return park('cost-ceiling', null);
    }
    const attempt = facts.attempt;
    if (
      attempt !== null &&
      attempt.round === record.round &&
      (attempt.phase === 'prepared' || lostDispatchConduct(attempt, record.round))
    ) {
      return dispatchOrPrepare(record.round, attempt, facts.implementerSeat);
    }
    if (!facts.implementerSeat.ok) {
      return park(seatsExhaustedReason(record.round, facts.implementerSeat), null);
    }
    return prepareAct(record.round, facts.implementerSeat.seatIndex);
  };

  /** Nothing reads a collected head from the project's clone before the clone has received it. */
  const receiveRules = (attempt: LaneRunAttemptFact, receive: LaneRunReceiveFact): LaneRunDecision => {
    if (receive.refusal !== null) {
      return park('receive-refused', receive.refusal);
    }
    if (receive.unknowns >= RECEIVE_MAX_UNKNOWNS || receive.issued > LANE_RUN_MAX_RECEIVE_RETRY) {
      return park('ambiguous', 'receive');
    }
    return act({
      step: 'receive',
      round: attempt.round,
      seatIndex: attempt.seatIndex,
      head12: facts.head12,
      retry: receive.issued === 0 ? null : receive.issued,
      attemptOrdinal: record.attemptIds.indexOf(attempt.attemptId) + 1,
    });
  };

  const collectingRules = (): LaneRunDecision => {
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (attempt.stopReason === 'no-commit') {
      return enter('seat-failed');
    }
    if (attempt.collection === null) {
      return act({
        step: 'collect',
        round: attempt.round,
        seatIndex: attempt.seatIndex,
        head12: null,
        retry: null,
        attemptOrdinal: record.attemptIds.indexOf(attempt.attemptId) + 1,
      });
    }
    if (attempt.collection.commits === 0) {
      return enter('seat-failed');
    }
    if (attempt.receive !== undefined && attempt.collection.manifest === 'sealed') {
      return receiveRules(attempt, attempt.receive);
    }
    if (attempt.collection.headUnchanged) {
      // GD1: an unsealed collection still parks first even on an unchanged
      // head — the manifest verdict is about the artifacts, not the head.
      if (attempt.collection.manifest === 'missing' || attempt.collection.manifest === 'mismatch') {
        return park('artifacts-unsealed', null);
      }
      // GD1: a clean fix round that the gate itself drove (the fixing conduct
      // immediately followed a gating failure) and that has not already been
      // re-gated in this round gets exactly one more gate at the same head:
      // the fix made no commits, so the only progress to verify is the gate
      // itself. Anything else stays today's fix-no-progress park.
      const reGateAllowed =
        attempt.round >= 1 &&
        facts.fixRoundGateDriven === true &&
        facts.worktreeCleanForReGate === true &&
        (facts.gateLatestRound === undefined || facts.gateLatestRound === null || facts.gateLatestRound < attempt.round);
      if (reGateAllowed) {
        return enter('gating');
      }
      // CB30: a fix round that changed nothing at a head whose gate is green is
      // not no progress when the review that drove it may have been stale or
      // false (the finding was already fixed at this head). The head gets one
      // fresh review of the failing kind; a second no-op at the same head, or a
      // fresh review that fails again, still takes the fix-no-progress park.
      const fresh = facts.freshReview;
      if (facts.gate === 'passed' && fresh !== undefined && !fresh.used && attempt.round >= 1) {
        const review = fresh.kind === 'brief-check' ? facts.briefCheck : facts.codeReview;
        if (!fresh.issued) {
          if (fresh.failedCount === 1 && facts.reviewSeat.ok) {
            return act({
              step: fresh.kind,
              round: attempt.round,
              seatIndex: facts.reviewSeat.seatIndex,
              head12: facts.head12,
              retry: null,
              attemptOrdinal: null,
            });
          }
        } else {
          const requested = requestRules(fresh.kind, review, 'review-pending');
          if (requested !== null) {
            return requested;
          }
          if (review.verdict === 'passed') {
            return enter('gating');
          }
          if (review.verdict === 'failed') {
            return afterFailure(record.round, fresh.kind);
          }
        }
      }
      return park('fix-no-progress', null);
    }
    if (attempt.collection.manifest === 'missing' || attempt.collection.manifest === 'mismatch') {
      return park('artifacts-unsealed', null);
    }
    return enter('gating');
  };

  /**
   * GAR1: a review at the current head has a conclusive `failed` verdict, so the
   * head's gate can no longer change the run's outcome and is not worth waiting
   * for. This holds at every round; afterFailure chooses the fix round or park.
   */
  const reviewFailedAtHead = (): boolean =>
    facts.briefCheck.verdict === 'failed' || facts.codeReview.verdict === 'failed';

  const gatingRules = (): LaneRunDecision => {
    // A check whose `.git` folder changed parks first, also when a review failed: a fix round would work in that folder.
    if (facts.gate === 'unknown' && facts.gateUnknown?.gitFolderChanged === true) {
      return park('gate-infrastructure', null);
    }
    // GAR1: the gate of a head whose review already failed is abandoned or never
    // retried: a gate that is pending, unknown (including one abandoned for this reason)
    // or congested goes straight to the fix round. A decided gate keeps its own rules.
    if (
      reviewFailedAtHead() &&
      (facts.gate === 'pending' || facts.gate === 'unknown' || facts.gate === 'congested')
    ) {
      return afterFailure(record.round, 'brief-check');
    }
    // GD1: a fresh gate acts when there is no gate intent at the head at all,
    // or when the latest gate intent at the head belongs to an earlier round
    // (a re-gate of a clean gate-driven fix round runs this round's own run 0;
    // gateLatestRound bounds the re-gate to at most once per round).
    if (facts.gate === 'none' || (facts.gateLatestRound !== undefined && facts.gateLatestRound !== null && facts.gateLatestRound < (facts.attempt?.round ?? -1))) {
      const attempt = facts.attempt;
      if (attempt === null) {
        return WAIT_FACTS_INCONSISTENT;
      }
      return act({
        step: 'gate',
        round: attempt.round,
        seatIndex: attempt.seatIndex,
        head12: facts.head12,
        retry: null,
        attemptOrdinal: null,
      });
    }
    if (facts.gate === 'pending') {
      return wait('gate-pending');
    }
    // T6 (KF-30c2): a congested gate waits out the backoff, then re-runs
    // the gate under a retry key (same round, seat and head as the attempt),
    // bounded by GATE_CONGESTION_MAX_RETRIES; past the bound it parks
    // `ambiguous` at the gate.
    if (facts.gate === 'congested') {
      const congestion = facts.gateCongestion;
      // Malformed congestion facts fail closed to the inconsistent-facts
      // wait: an unparseable time or a retry that is not a non-negative
      // safe integer can neither bound the backoff nor the retries.
      if (
        congestion === null ||
        Number.isNaN(Date.parse(congestion.atIso)) ||
        !Number.isSafeInteger(congestion.retry) ||
        congestion.retry < 0
      ) {
        return WAIT_FACTS_INCONSISTENT;
      }
      if (now < Date.parse(congestion.atIso) + GATE_CONGESTION_BACKOFF_MS) {
        return wait('gate-congested');
      }
      if (congestion.retry + 1 <= GATE_CONGESTION_MAX_RETRIES) {
        const attempt = facts.attempt;
        if (attempt === null) {
          return WAIT_FACTS_INCONSISTENT;
        }
        return act({
          step: 'gate',
          round: attempt.round,
          seatIndex: attempt.seatIndex,
          head12: facts.head12,
          retry: congestion.retry + 1,
          attemptOrdinal: null,
        });
      }
      return park('ambiguous', 'gate');
    }
    if (facts.gate === 'unknown') {
      // GU1: an unknown gate (a read that returned neither pass nor fail) gets
      // one fresh automatic read of the same head under a retry key. An
      // operator-abandoned run is capped at LANE_RUN_MAX_RETRY instead, so a
      // resume can grant one more key the same way. Past the bound it parks
      // `ambiguous` at the gate.
      const gateUnknown = facts.gateUnknown ?? null;
      // Malformed unknown facts fail closed to the inconsistent-facts wait: a
      // retry that is not a non-negative safe integer can neither bound the
      // retries nor decide the cap.
      if (gateUnknown === null || !Number.isSafeInteger(gateUnknown.retry) || gateUnknown.retry < 0) {
        return WAIT_FACTS_INCONSISTENT;
      }
      // GC2: a refused gate run is neither an unknown read nor a retry budget
      // spend; it parks (resumable, visible) rather than waiting forever.
      if (gateUnknown.refused === true) {
        return park('ambiguous', 'gate');
      }
      const next = gateUnknown.retry + 1;
      const cap = gateUnknown.operatorAbandoned ? LANE_RUN_MAX_RETRY : GATE_UNKNOWN_MAX_RETRIES;
      if (next <= cap) {
        const attempt = facts.attempt;
        if (attempt === null) {
          return WAIT_FACTS_INCONSISTENT;
        }
        return act({
          step: 'gate',
          round: attempt.round,
          seatIndex: attempt.seatIndex,
          head12: facts.head12,
          retry: next,
          attemptOrdinal: null,
        });
      }
      return park('ambiguous', 'gate');
    }
    if (facts.gate === 'passed') {
      return enter('brief-check');
    }
    // GD1: a failed gate gets exactly one retry while it is the round's only
    // failure — a failure that arrived after congestion retries still
    // receives its own first retry, but a second `gate-failed` at the same
    // `(round, head12)` (or a retry past LANE_RUN_MAX_RETRY) is terminal and
    // takes the failure path. Malformed facts fall through, never guess.
    const gateFailed = facts.gateFailed ?? null;
    if (
      gateFailed !== null &&
      Number.isSafeInteger(gateFailed.retry) &&
      gateFailed.retry >= 0 &&
      gateFailed.failedCount === 1 &&
      facts.attempt !== null &&
      gateFailed.retry + 1 <= LANE_RUN_MAX_RETRY
    ) {
      return act({
        step: 'gate',
        round: facts.attempt.round,
        seatIndex: facts.attempt.seatIndex,
        head12: facts.head12,
        retry: gateFailed.retry + 1,
        attemptOrdinal: null,
      });
    }
    return afterFailure(record.round, 'gate');
  };

  const fixingRules = (): LaneRunDecision => {
    const attempt = facts.attempt;
    // The round is raised before dispatch (performDispatch), so an attempt placed at record.round that never ran
    // (prepared, cancelled, or started with its conduct lost) is still this round's attempt. A cancelled attempt
    // counts only with a journalled dispatch intent (`not-started`): a burned attempt ordinal with no record at
    // all also reads `cancelled` at record.round, and that run must still park (KF-17).
    const raisedUnrun =
      attempt !== null &&
      record.round >= 1 &&
      attempt.round === record.round &&
      (attempt.phase === 'prepared' ||
        (attempt.phase === 'cancelled' && attempt.dispatchResult !== 'none') ||
        lostDispatchConduct(attempt, record.round));
    // An escalation or CI-fix round has its own budget and is placed in the last round, whatever the run's limit.
    const extraRound = facts.seatEscalated === true || facts.ciFixRound === true;
    const nextRound = extraRound ? LANE_RUN_MAX_ROUND : record.round + 1;
    const fixRound = raisedUnrun ? record.round : nextRound;
    if (!raisedUnrun && !extraRound && !laneRunRoundsLeft(record.round, fixRoundLimit)) {
      return park('blocker-after-round-2', null);
    }
    if (facts.costCeilingReached) {
      return park('cost-ceiling', null);
    }
    if (
      attempt !== null &&
      attempt.round === fixRound &&
      (attempt.phase === 'prepared' || lostDispatchConduct(attempt, fixRound))
    ) {
      return dispatchOrPrepare(fixRound, attempt, facts.implementerSeat);
    }
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    // A normalized collect refusal leaves its attempt `ended`, with the worktree already cleaned and read clean.
    const normalizedRefusalEnded =
      attempt.round === record.round &&
      attempt.phase === 'ended' &&
      facts.collectRefusalNormalized === true;
    if (attempt.phase !== 'collected' && attempt.phase !== 'cancelled' && !normalizedRefusalEnded) {
      // An escalation fix attempt that ended without a collected result has no seat left to try.
      if (facts.seatEscalated === true && attempt.phase === 'ended') {
        return park('fix-seats-exhausted', null);
      }
      return wait('prior-not-ended');
    }
    return dispatchOrPrepare(fixRound, attempt, facts.implementerSeat);
  };

  const acceptingRules = (): LaneRunDecision => {
    if (facts.acceptance === 'none') {
      const attempt = facts.attempt;
      if (attempt === null) {
        return WAIT_FACTS_INCONSISTENT;
      }
      return act({
        step: 'accept',
        round: attempt.round,
        seatIndex: attempt.seatIndex,
        head12: facts.head12,
        retry: null,
        attemptOrdinal: null,
      });
    }
    // SLOWGATE: the slow gate phase may owe one more run of its failed commands (or a retry after an
    // infrastructure answer) before the head is rejected or parked; the fact is set only when it does.
    const retryAccept = (ordinal: unknown): LaneRunDecision | null => {
      const attempt = facts.attempt;
      if (attempt === null || typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > LANE_RUN_MAX_RETRY) {
        return null;
      }
      return act({
        step: 'accept',
        round: attempt.round,
        seatIndex: attempt.seatIndex,
        head12: facts.head12,
        retry: ordinal,
        attemptOrdinal: null,
      });
    };
    const unknownRetry = (): LaneRunDecision | null => retryAccept(facts.acceptUnknownRetry);
    const slowRetry = (): LaneRunDecision | null => {
      const ordinal = facts.slowGateRetry;
      const attempt = facts.attempt;
      if (attempt === null || typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > LANE_RUN_MAX_RETRY) {
        return null;
      }
      return act({
        step: 'accept',
        round: attempt.round,
        seatIndex: attempt.seatIndex,
        head12: facts.head12,
        retry: ordinal,
        attemptOrdinal: null,
      });
    };
    if (facts.acceptance === 'unknown') {
      return unknownRetry() ?? park('ambiguous', 'accept');
    }
    if (facts.acceptance === 'rejected') {
      // AR1: a review-blocked acceptance rejection is terminal at this head;
      // the run goes to a fix round instead of retrying the accept act.
      if (facts.acceptanceRejection === 'review-findings') {
        const outcome = afterLaneRunFailure(record.round, 'code-review', fixRoundLimit);
        if (outcome.kind === 'enter') {
          return enter(outcome.to);
        }
      }
      // Only the suites CI runs are owed: the head goes to its pull request first, and the acceptance waits there.
      if (facts.acceptanceRejection === 'ci-owed') {
        return retryAccept(facts.ciOwedAccept) ?? enter(afterLaneRunAcceptance(record.tier, record.prNumber, 'merging'));
      }
      // GATEPHASE: the slow half of a two-phase gate failed after the reviews passed. It is a gate failure
      // at this head, so it takes the gate's own failure path: a fix round, or the park the gate would take.
      if (facts.acceptanceRejection === 'slow-gate') {
        return slowRetry() ?? afterFailure(record.round, 'gate');
      }
      // SLOWGATE: the slow phase gave no verdict (infrastructure): another run while the bound allows, then the
      // run parks as before; it is never a fix round, since nothing failed.
      if (facts.acceptanceRejection === 'slow-gate-infra') {
        return slowRetry() ?? park('ambiguous', 'accept');
      }
      // The `.git` folder changed during a check of the slow phase: only an operator's resume starts it again.
      if (facts.acceptanceRejection === 'git-folder-changed') {
        return slowRetry() ?? park('gate-infrastructure', null);
      }
      // CB21: a clean large diff needs a second review on another reviewer
      // seat. A review landed (or the run was resumed) since the rejection:
      // assess the head again under a retry key. Otherwise request the review
      // from the next eligible reviewer seat, and park only when none exists.
      // `review-owed` takes the same path: an unchanged head whose attempt has no review of its own is reviewed.
      if (facts.acceptanceRejection === 'second-review-required' || facts.acceptanceRejection === 'review-owed') {
        const reassess = facts.secondReviewReassess;
        if (typeof reassess === 'number' && Number.isInteger(reassess) && reassess >= 1 && reassess <= LANE_RUN_MAX_RETRY) {
          const attempt = facts.attempt;
          if (attempt === null) {
            return WAIT_FACTS_INCONSISTENT;
          }
          return act({
            step: 'accept',
            round: attempt.round,
            seatIndex: attempt.seatIndex,
            head12: facts.head12,
            retry: reassess,
            attemptOrdinal: null,
          });
        }
        // The second review's own input could not be read, repeatedly: no seat is at fault and none can help.
        if ((facts.codeReview.inputUnreadable ?? 0) >= LANE_RUN_REVIEW_INPUT_UNREADABLE_MAX) {
          return park('ambiguous', 'code-review');
        }
        const second = facts.secondReviewSeat;
        if (second !== undefined && second.ok) {
          const held = secondReviewSeatBackoffDecision(
            ownProp(record, 'reviewTransportRetry'),
            facts.head12,
            now,
            facts.reviewBusyWindowMinutes ?? REVIEW_SEAT_UNAVAILABLE_WINDOW_MINUTES_DEFAULT,
          );
          if (held !== null) {
            return held;
          }
          return act({
            step: 'code-review',
            round: record.round,
            seatIndex: second.seatIndex,
            head12: facts.head12,
            retry: second.retry ?? null,
            attemptOrdinal: null,
          });
        }
        return park(facts.acceptanceRejection === 'review-owed' ? 'review-seat-unavailable' : 'second-review-unavailable', null);
      }
      return park('acceptance-rejected', null);
    }
    return enter(afterLaneRunAcceptance(record.tier, record.prNumber, 'merging'));
  };

  const awaitingPremergeRules = (): LaneRunDecision => {
    if (facts.preMerge === 'none') {
      // PMR1: no receipt yet. The request is issued here, the way the
      // code-review is: a request in flight waits; a dropped one (no receipt
      // after a reconcile) is re-requested under the review retry rules,
      // never waited on forever. A journal verdict without a readable receipt
      // is not a pass and not a fail: it waits for the receipt read.
      const review: LaneRunReviewFact = facts.preMergeReview ?? {
        verdict: 'none', seatIndex: null, retries: 0,
      };
      const requested = requestRules('pre-merge', review, 'premerge-pending');
      return requested ?? wait('premerge-pending');
    }
    if (facts.preMerge === 'unknown') {
      // RVU1: an unreadable receipt with a review fact present is re-requested
      // once in a fresh session under the review retry rules before it parks.
      if (facts.preMergeReview !== undefined) {
        const retried = requestRules('pre-merge', facts.preMergeReview, 'premerge-pending');
        if (retried !== null) {
          return retried;
        }
      }
      return park('ambiguous', 'pre-merge');
    }
    if (facts.preMerge === 'passed') {
      return enter(afterLaneRunPreMergePass(record.prNumber));
    }
    return afterFailure(record.round, 'pre-merge');
  };

  const openingPrRules = (): LaneRunDecision => {
    if (record.prNumber !== null) {
      return enter('watching-ci');
    }
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    return act({
      step: 'open-pr',
      round: attempt.round,
      seatIndex: attempt.seatIndex,
      head12: facts.head12,
      retry: null,
      attemptOrdinal: null,
    });
  };

  const pushingRules = (): LaneRunDecision => {
    if (facts.pr === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (facts.pr.head12 === facts.head12) {
      return enter('watching-ci');
    }
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    return act({
      step: 'push',
      round: attempt.round,
      seatIndex: attempt.seatIndex,
      head12: facts.head12,
      retry: facts.pushRetry ?? null,
      attemptOrdinal: null,
    });
  };

  const watchingCiRules = (): LaneRunDecision => {
    // The head is on its pull request but not accepted: nothing below may move it towards a merge.
    if (facts.acceptance === 'rejected' && facts.acceptanceRejection === 'ci-owed') {
      return enter('accepting');
    }
    // GB4: the CI failure is already journalled under the `ci` key (a
    // crash between the result and the transition): resume only the
    // transition, never the key.
    if (facts.ciFailureRecorded === true) {
      return enter('fixing');
    }
    if (facts.ci === 'pending') {
      return wait('ci-pending');
    }
    if (facts.ci === 'unknown') {
      // CB16: this read is the next one; park only after enough reads AND enough elapsed time.
      if (ciUnreadableExhausted(record, facts.head12, now)) {
        return park('ci-unreadable', null);
      }
      return wait('ci-unknown');
    }
    if (facts.ci === 'passed') {
      return enter('merging');
    }
    if (facts.ciQualityUnchangedPass === true && facts.mergeEnqueue !== 'dropped-fixable') {
      // The quality check is not required and has no findings on the changed lines: the run merges.
      // A head that the merge queue already dropped is not sent there again: it is judged as a failure below.
      return { kind: 'enter', to: 'merging', detail: QUALITY_CHECK_NO_FINDINGS_ON_CHANGED_LINES };
    }
    const outcome = afterLaneRunFailure(record.round, 'ci', fixRoundLimit);
    // CB41: a quality failure beside still-running checks waits for them in every round, up to the same limit.
    if (facts.ciFixPending === true) {
      if (!ciWaitLimitReached(facts.ciWatchedSinceIso, now)) {
        return wait('ci-pending');
      }
      if (outcome.kind === 'park') {
        // The other checks may never finish: the wait ends at the limit with the same park, and says why.
        return { kind: 'park', reason: outcome.reason, qualifier: null, parkedFrom: facts.state, detail: CHECKS_DID_NOT_FINISH };
      }
    }
    // CB41: a quality-only CI failure after the review rounds are spent gets its own bounded CI-fix round
    // before the park; the `ci` result below is recorded at the last round and sends the run to `fixing`.
    if (outcome.kind === 'park' && facts.ciFixAvailable !== true) {
      return park(outcome.reason, null);
    }
    const attempt = facts.attempt;
    if (attempt === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    return act({ step: 'ci', round: record.round, seatIndex: attempt.seatIndex, head12: facts.head12, retry: null, attemptOrdinal: null });
  };

  /**
   * PMR1: the pre-merge request from `merging`. Only Tier 2 with no receipt at
   * the head, and only where the conductor can review at all. A request in
   * flight waits, a dropped one retries under the review rules, and an
   * exhausted request path PARKS (no free seat, a terminal no-receipt, an
   * unread verdict): a seat is structural and never frees on its own. Null
   * (post the hold as before) for a journal pass/fail whose receipt is not
   * readable yet: never a pass.
   */
  const mergingPreMergeRequest = (): LaneRunDecision | null => {
    if (
      record.tier !== 2 ||
      (facts.preMerge !== 'none' &&
        !(facts.preMerge === 'unknown' && facts.preMergeReview !== undefined)) ||
      facts.premergePost === 'refused' ||
      facts.premergePost === 'overtaken' ||
      facts.preMergeReviewWired === false
    ) {
      return null;
    }
    const review: LaneRunReviewFact = facts.preMergeReview ?? { verdict: 'none', seatIndex: null, retries: 0 };
    return requestRules('pre-merge', review, 'premerge-pending');
  };

  const mergingRules = (): LaneRunDecision => {
    if (facts.pr === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    if (facts.pr.state === 'merged' && mergedPrCarriesLaneHead(facts.pr, facts.head12)) {
      return enter('merged');
    }
    if (facts.pr.state === 'merged' || facts.pr.state === 'closed') {
      return park('ambiguous', 'merge');
    }
    if (facts.merge.oneWayDoor) {
      return park('one-way-door', null);
    }
    // PMR1: a Tier 2 run reaches `merging` (D20) with no pre-merge receipt. The
    // independent review is requested here, BEFORE the pending `premerge` post
    // (whose unread intent would otherwise hold every later advance in the
    // reconcile). A Tier 2 run that can review but has no free seat parks.
    const preMergeRequest = mergingPreMergeRequest();
    if (preMergeRequest !== null) {
      return preMergeRequest;
    }
    // KS7a-2 (D20): the `premerge` post is the merge hold, read before the
    // policy-grant park and the merge tail; null falls through to them.
    const premerge = laneRunPremergeDecision(record, facts);
    if (premerge !== null) {
      return premerge;
    }
    if (!facts.merge.policyGrant) {
      return park('owner-merge', null);
    }
    // KS7b: the merge is the daemon queue's. A drop maps back to the run
    // here; an unknown queue state is read as a wait by the reconcile and
    // never as a merge (only a merged PR enters `merged`).
    switch (facts.mergeEnqueue) {
      case 'merged':
        // The queue merged the head but the forge read does not say so yet.
        return WAIT_FACTS_INCONSISTENT;
      case 'dropped-fixable':
        // CB25: a drop for failed checks with the head's CI read failed is the CI failure: no rounds
        // left parks `ci-failed-no-rounds`, the clear reason.
        // With the review rounds spent the CI failure is judged in `watching-ci`, where a quality-only
        // failure may still take its bounded CI-fix round (CB41) and anything else parks as before.
        if (facts.ci === 'failed' && !laneRunRoundsLeft(record.round, fixRoundLimit)) {
          return enter('watching-ci');
        }
        return afterFailure(record.round, facts.ci === 'failed' ? 'ci' : 'merge-queue');
      case 'held':
        return park('owner-merge', null);
      case 'stuck':
        return park('step-refused', 'merge-enqueue');
      default:
        break;
    }
    const attempt = facts.attempt;
    if (attempt === null || facts.head12 === null) {
      return WAIT_FACTS_INCONSISTENT;
    }
    const enqueueKey = laneRunMergeEnqueueKey(record.runId, record.round, facts.head12);
    if (!enqueueKey.ok) {
      return WAIT_FACTS_INCONSISTENT;
    }
    return {
      kind: 'act',
      step: 'merge-enqueue',
      key: enqueueKey.key,
      round: record.round,
      seatIndex: attempt.seatIndex,
      head12: facts.head12,
      retry: null,
    };
  };

  return {
    wait,
    park,
    enter,
    act,
    stopAct,
    afterFailure,
    reviewFailedAtHead,
    mergingPreMergeRequest,
    dispatchOrPrepare,
    dispatchingRules,
    runningRules,
    seatFailedRules,
    collectingRules,
    gatingRules,
    reviewRules,
    fixingRules,
    acceptingRules,
    awaitingPremergeRules,
    openingPrRules,
    pushingRules,
    watchingCiRules,
    mergingRules,
  };
}

/**
 * The global guards of a lane run (G1 to PF2): the rules that hold in every
 * state, before the state rules run. They answer one decision, or null when no
 * guard holds and the state rules decide. Every branch is the one
 * `nextLaneRunAction` runs today, unchanged, and every refusal is the plain
 * `facts-inconsistent` wait. Never throws.
 */
export function evaluateGlobalLaneRunGuards(
  record: LaneRunRecord,
  facts: LaneRunFacts,
  nowIso: string,
): LaneRunDecision | null {
  try {
    const now = Date.parse(nowIso);
    if (typeof nowIso !== 'string' || Number.isNaN(now)) {
      return WAIT_FACTS_INCONSISTENT;
    }
    const {
      wait,
      park,
      enter,
      act,
      stopAct,
      afterFailure,
      reviewFailedAtHead,
      mergingPreMergeRequest,
      dispatchingRules,
      runningRules,
      collectingRules,
      gatingRules,
    } = laneRunDeciderRules(record, facts, now);
    // G1: terminal states.
    if (facts.state === 'merged' || facts.state === 'stopped') {
      return { kind: 'done' };
    }

    // G2: the projected state and the record's park must agree.
    if ((facts.state === 'parked') !== (record.parked !== null)) {
      return WAIT_FACTS_INCONSISTENT;
    }

    // G3f (R4c): a merged PR carrying the lane head ends the run from an
    // eligible waiting state. An unread intent shadows it unless its step is
    // premerge; a parked run with a live attempt returns null. Under a halt it
    // decides nothing.
    const mergedPr = laneRunMergedPrDecision(facts);
    if (mergedPr !== null) {
      return mergedPr;
    }

    // REM-MERGEDRUN: a PR the forge confirmed merged ends the run in any acting state. A live attempt is stopped
    // first (the next pass decides again); then a merge carrying the newest collected head ends `merged`, any other
    // merge parks for a person and an unreadable ancestry waits. A parked run is never parked again.
    // A parked run is touched only by a merge that carries its head: any other merge neither stops its attempt nor parks it again.
    if (mergedConfirmedMayDecide(facts) && facts.pr !== null && (facts.state !== 'parked' || facts.pr.carry === 'carried')) {
      const live = facts.attempt !== null && (facts.attempt.phase === 'dispatching' || facts.attempt.phase === 'running' || facts.attempt.phase === 'blocked');
      if (live && facts.attempt !== null) {
        // Out of stop attempts: park visibly, as the force path does; a parked run cannot park again, so it waits.
        return stopAct(facts.attempt, facts.state === 'parked' ? wait('stop-unconfirmed') : park('stop-unconfirmed', null));
      }
      if (facts.pr.carry === 'carried') {
        return enter('merged');
      }
      if (facts.state !== 'parked') {
        // No carry (answered false) and no answer (a head the forge cannot compare, read again at most three
        // times) both park for a person, as CT-2b does: never a wait that lasts until the park ages out.
        return park('ambiguous', 'merge');
      }
    }

    // STOP1: a force stop abandons an unread gate intent in any state, halted or not: the
    // detached gate job is not waited for. Only a gate step key of this run is abandoned.
    if (
      facts.stopMode === 'force' &&
      facts.pendingIntent !== null &&
      facts.pendingIntent.step === 'gate' &&
      facts.pendingIntent.reconciliation === 'unread'
    ) {
      const parsedGate = parseLaneRunKey(facts.pendingIntent.key);
      if (parsedGate === null || parsedGate.kind !== 'step' || parsedGate.step !== 'gate' || parsedGate.runId !== record.runId) {
        return WAIT_FACTS_INCONSISTENT;
      }
      return { kind: 'abandon-gate', key: facts.pendingIntent.key };
    }

    // GAR1: a conclusive failed review at the current head that leads to a fix round
    // abandons the head's still-unread or ambiguous gate intent (never retried) instead of waiting for it (the detached
    // job is not killed; a later gate result for the key is refused by the journal). A
    // pending, unknown or absent review keeps the gate wait, and a passed review still needs
    // its green gate: this only ever sends the run to a fix round, never towards a merge.
    if (
      facts.state === 'gating' &&
      facts.stopMode === null &&
      !facts.halted &&
      facts.pendingIntent !== null &&
      facts.pendingIntent.step === 'gate' &&
      (facts.pendingIntent.reconciliation === 'unread' || facts.pendingIntent.reconciliation === 'ambiguous') &&
      reviewFailedAtHead()
    ) {
      const parsedGate = parseLaneRunKey(facts.pendingIntent.key);
      if (
        parsedGate === null ||
        parsedGate.kind !== 'step' ||
        parsedGate.step !== 'gate' ||
        parsedGate.runId !== record.runId ||
        parsedGate.head12 !== facts.head12
      ) {
        return WAIT_FACTS_INCONSISTENT;
      }
      return { kind: 'abandon-gate', key: facts.pendingIntent.key, cause: 'review-failed' };
    }

    // G3a: an unread intent without a result is reconciled first, in any state —
    // except under a halt, where a collect, receive or gate reconcile would re-run its act
    // body (an edit-only commit, a collect, a receive, a gate on the lane host, an accept, which runs or reads
    // the slow suites and can accept the head; §3.7): the
    // halt rules' decision (G4b/G6) applies instead. Prepare, dispatch, stop and
    // cancel reconciles stay as they are under halt (read-only or record-only).
    if (facts.pendingIntent !== null && facts.pendingIntent.reconciliation === 'unread') {
      if (facts.halted && (facts.pendingIntent.step === 'collect' || facts.pendingIntent.step === 'receive' || facts.pendingIntent.step === 'gate' || facts.pendingIntent.step === 'accept' || facts.pendingIntent.step === 'premerge' || facts.pendingIntent.step === 'merge-enqueue')) {
        if (facts.state === 'parked') {
          return wait('parked');
        }
        // CB20: without a pending stop the run waits for the lift instead of parking.
        return facts.stopMode === null ? wait('halted') : park('halted', null);
      }
      // A merging run whose pull request was closed unmerged can never settle its
      // unread `premerge` or `merge-enqueue` intent: the reconcile would wait for
      // ever, with or without a queued stop. A close this pass's own reads confirm —
      // old enough, at the run's own branch and base, not a fork's, and still closed
      // on a fresh read before this decision — ends the run `stopped` instead of
      // reconciling, before the review a run without the read still needs. A live
      // queue entry is left as a force stop over a closed pull request leaves it today.
      if (
        facts.state === 'merging' &&
        !facts.halted &&
        facts.pr !== null &&
        facts.pr.state === 'closed' &&
        facts.pr.closedConfirmed === true &&
        (facts.pendingIntent.step === 'premerge' || facts.pendingIntent.step === 'merge-enqueue') &&
        facts.mergeEnqueue !== 'merged'
      ) {
        return enter('stopped');
      }
      // PMR1: a run already holding an unread pending `premerge` post (posted before
      // the request existed) still needs its review. It does NOT act or park from
      // here: it falls through to the guards below (stop, halt, head change, PR
      // merged/closed, one-way door) and `mergingRules` issues the request or the
      // park. A stopped run, or one whose request is merely in flight, reconciles.
      const premergeNeedsReview =
        facts.pendingIntent.step === 'premerge' &&
        facts.state === 'merging' &&
        facts.stopMode === null &&
        (() => {
          const requested = mergingPreMergeRequest();
          return requested !== null && requested.kind !== 'wait';
        })();
      // FS: a force stop wins over an unread `premerge` intent (a `wait` hold
      // the operator never read): it falls through to G3d/G4a instead of
      // reconciling, so the run ends without waiting on the review. A graceful
      // stop keeps reconciling the premerge hold.
      // The same holds for an unread `merge-enqueue` intent: its reconcile waits for ever
      // when the queue's tip for the run is never final (a superseded entry whose
      // successor belongs to no run), which left a merging run un-stoppable.
      // Only while the PR cannot still merge (read as closed; an unreadable PR is null and keeps reconciling): with an open PR the queue
      // entry survives the stop and the merge pass would merge it under a stopped run, so an
      // open PR keeps reconciling: that reconcile drops the live queue entry before the run can stop.
      const forceStopOverPremerge =
        facts.stopMode === 'force' &&
        (facts.pendingIntent.step === 'premerge' ||
          (facts.pendingIntent.step === 'merge-enqueue' && facts.pr !== null && facts.pr.state === 'closed'));
      // A parked run is never advanced by the pass that would settle its unread `premerge` hold, so a
      // graceful stop over it would wait for ever: it is closed like a force stop's (a running
      // run's graceful stop still reconciles and waits).
      const parkedGracefulStopOverPremerge =
        facts.stopMode === 'graceful' && facts.state === 'parked' && facts.pendingIntent.step === 'premerge';
      // U6: a pending `premerge` post whose PR head moved by something the carry
      // evidence refused parks `branch-behind` instead of reconciling forever.
      const refusedMove =
        facts.pendingIntent.step === 'premerge' &&
        facts.state === 'merging' &&
        facts.stopMode === null &&
        record.tier === 2 &&
        facts.mergeEnqueue === 'none' &&
        facts.pr !== null &&
        laneRunPrHeadMovedOf(facts) &&
        laneRunMergeHold(record.tier, facts.preMerge, record.round).kind === 'released'
          ? laneRunHeadMoveRefusedPark(facts)
          : null;
      if (refusedMove !== null) {
        return refusedMove;
      }
      if (!premergeNeedsReview && !forceStopOverPremerge && !parkedGracefulStopOverPremerge) {
        return { kind: 'reconcile', step: facts.pendingIntent.step, key: facts.pendingIntent.key };
      }
    }

    // G3b0 (R4a): a settled open-pr park leaves by itself; G3b below would
    // wait on it forever.
    const settledOpenPr = laneRunSettledOpenPrDecision(record, facts);
    if (settledOpenPr !== null) {
      return settledOpenPr;
    }

    // G3b / G3c: an ambiguous intent parks (or waits, when already parked); an
    // ambiguous gate intent gets one fresh automatic read under a retry key
    // instead (GU1), unless a stop or halt holds the run.
    if (facts.pendingIntent !== null && facts.pendingIntent.reconciliation === 'ambiguous') {
      if (facts.state === 'parked') {
        return wait('parked');
      }
      if (facts.pendingIntent.step === 'gate') {
        if (facts.halted && facts.stopMode === null) {
          return wait('halted'); // CB20: same rule as G6
        }
        if (facts.halted || facts.stopMode !== null) {
          return park('ambiguous', 'gate');
        }
        const parsed = parseLaneRunKey(facts.pendingIntent.key);
        if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'gate' || parsed.head12 !== facts.head12) {
          return WAIT_FACTS_INCONSISTENT;
        }
        const retry = parsed.retry ?? 0;
        if (!Number.isSafeInteger(retry) || retry < 0) {
          return WAIT_FACTS_INCONSISTENT;
        }
        const attempt = facts.attempt;
        if (attempt === null || attempt.round !== parsed.round || attempt.seatIndex !== parsed.seatIndex) {
          return WAIT_FACTS_INCONSISTENT;
        }
        if (retry + 1 <= GATE_UNKNOWN_MAX_RETRIES) {
          return act({
            step: 'gate',
            round: attempt.round,
            seatIndex: attempt.seatIndex,
            head12: facts.head12,
            retry: retry + 1,
            attemptOrdinal: null,
          });
        }
        return park('ambiguous', 'gate');
      }
      // An accept that ended `acceptance-unknown` gets a new acceptance under the next accept key (once before the
      // first park, once more per operator resume); the old result stays in the journal.
      if (
        facts.pendingIntent.step === 'accept' &&
        facts.state === 'accepting' &&
        !facts.halted &&
        facts.stopMode === null &&
        facts.attempt !== null &&
        facts.pendingIntent.uncertain !== true
      ) {
        const parsedAccept = parseLaneRunKey(facts.pendingIntent.key);
        const ordinal = facts.acceptUnknownRetry;
        if (
          parsedAccept !== null &&
          parsedAccept.kind === 'step' &&
          parsedAccept.step === 'accept' &&
          parsedAccept.head12 === facts.head12 &&
          typeof ordinal === 'number' &&
          Number.isSafeInteger(ordinal) &&
          ordinal >= 1 &&
          ordinal <= LANE_RUN_MAX_RETRY
        ) {
          return act({
            step: 'accept',
            round: facts.attempt.round,
            seatIndex: facts.attempt.seatIndex,
            head12: facts.head12,
            retry: ordinal,
            attemptOrdinal: null,
          });
        }
      }
      // UN1: an uncertain intent (latest result `uncertain` on dispatch, push,
      // merge-enqueue or premerge) extends ambiguous and never retries: the
      // park carries `reasonCode: 'uncertain'` so the owner sees why. A plain
      // ambiguous result on the same step keeps the legacy park without it.
      if (facts.pendingIntent.uncertain === true && isUncertainStep(facts.pendingIntent.step)) {
        return { kind: 'park', reason: 'ambiguous', qualifier: facts.pendingIntent.step, parkedFrom: facts.state, reasonCode: 'uncertain' };
      }
      return park('ambiguous', facts.pendingIntent.step);
    }

    // G3d: a merge that landed ends `merged`, never `stopped` (§3.9.1).
    if (facts.stopMode !== null && facts.state === 'merging' && facts.pr !== null && facts.pr.state === 'merged') {
      if (mergedPrCarriesLaneHead(facts.pr, facts.head12)) {
        return enter('merged');
      }
      return park('ambiguous', 'merge');
    }

    // G4a: a force stop with nothing to stop ends the run.
    if (facts.stopMode === 'force') {
      const phase = facts.attempt === null ? null : facts.attempt.phase;
      if (phase === null || phase === 'ended' || phase === 'collected' || phase === 'cancelled') {
        // The queue merged the head but the forge read does not say so yet: the run is not stopped.
        // A park taken from merging waits only while that read can still change: a pull request that
        // is closed, or merged without the lane head, never ends the wait, so the stop ends the run.
        const parkedAwaitingForge =
          facts.state === 'parked' &&
          record.parked !== null &&
          record.parked.parkedFrom === 'merging' &&
          (facts.pr === null || facts.pr.state === 'open');
        if (facts.mergeEnqueue === 'merged' && (facts.state === 'merging' || parkedAwaitingForge)) {
          return WAIT_FACTS_INCONSISTENT;
        }
        return enter('stopped');
      }
    }

    // G4h: the halt-marker exit (not a resume): any `halted` park enters `parkedFrom`
    // once `facts.halted` is false, whether or not `stopMode` is set.
    const haltLift = laneRunHaltLiftExit({ record, state: facts.state, halted: facts.halted, stopMode: facts.stopMode });
    if (haltLift !== null) {
      return enter(haltLift);
    }

    // G4e: record-only cancel of a never-dispatched attempt, under its stop step key.
    if (
      facts.stopMode !== null &&
      facts.attempt !== null &&
      facts.attempt.phase === 'prepared' &&
      (facts.attempt.dispatchResult === 'none' || facts.attempt.dispatchResult === 'not-started')
    ) {
      if (facts.attempt.stopsIssued > LANE_RUN_MAX_RETRY) {
        return wait('stop-unconfirmed');
      }
      const retry = facts.attempt.stopsIssued === 0 ? null : facts.attempt.stopsIssued;
      const built = buildLaneRunStepKey({
        runId: record.runId,
        round: facts.attempt.round,
        step: 'stop',
        seatIndex: facts.attempt.seatIndex,
        attemptOrdinal: null,
        head12: null,
        retry,
      });
      if (!built.ok) {
        return WAIT_FACTS_INCONSISTENT;
      }
      return {
        kind: 'cancel',
        key: built.key,
        attemptId: facts.attempt.attemptId,
        round: facts.attempt.round,
        seatIndex: facts.attempt.seatIndex,
        retry,
      };
    }

    // G4k: a parked run whose stop intent is still pending, with no live or
    // prepared attempt, ends `stopped`: the pending stop completes without an
    // attempt to cancel. The input is a literal of plain values built here, so
    // the Proxy detector is `() => false` (without one the exit always reads
    // null). An unhalted graceful `halted` park keeps its G4h lift exit; under
    // a halt in force the stop still completes (no pull request is read under
    // a halt), as a force stop already does through G4a.
    if (
      laneRunParkedStopExit(
        {
          state: facts.state,
          halted: facts.halted,
          stopMode: facts.stopMode,
          attemptPhase: facts.attempt?.phase ?? null,
          parkedReason: record.parked?.reason,
        },
        () => false,
      ) === 'stopped'
    ) {
      // As under G4a: the queue merged the head but the pull request read does not say so
      // yet, so the run is not stopped. Once the read says merged, G3f ends it `merged`.
      return facts.mergeEnqueue === 'merged' ? WAIT_FACTS_INCONSISTENT : enter('stopped');
    }

    // G4f / G4g: outside a park, a graceful stop parks a started prepared attempt as an
    // ambiguous dispatch. A parked run reconciles it under G4j.
    const parkedGraceful = facts.state === 'parked' && facts.stopMode === 'graceful';
    if (
      facts.state !== 'parked' &&
      facts.stopMode === 'graceful' &&
      facts.attempt !== null &&
      facts.attempt.phase === 'prepared' &&
      facts.attempt.dispatchResult === 'started'
    ) {
      return park('ambiguous', 'dispatch');
    }

    // G4b / G4c: the halt wins over the stop call, and a halted park waits.
    if (facts.stopMode !== null && facts.halted) {
      if (facts.state === 'parked') {
        return wait('parked');
      }
      return park('halted', null);
    }

    // G4j: a force stop, or a graceful stop on a parked run, reconciles a started prepared
    // attempt first.
    if (
      (facts.stopMode === 'force' || parkedGraceful) &&
      facts.attempt !== null &&
      facts.attempt.phase === 'prepared' &&
      facts.attempt.dispatchResult === 'started'
    ) {
      if (facts.attempt.stopsIssued > LANE_RUN_MAX_RETRY) {
        return wait('stop-unconfirmed');
      }
      const retry = facts.attempt.stopsIssued === 0 ? null : facts.attempt.stopsIssued;
      let key = record.runId + '/r' + facts.attempt.round + '/reconcile/' + facts.attempt.seatIndex;
      if (retry !== null) {
        key += '/retry' + retry;
      }
      return { kind: 'reconcile', step: 'dispatch', key };
    }

    // G4d: a force stop stops a dispatching, running or blocked attempt.
    if (
      facts.stopMode === 'force' &&
      facts.attempt !== null &&
      (facts.attempt.phase === 'dispatching' || facts.attempt.phase === 'running' || facts.attempt.phase === 'blocked')
    ) {
      return stopAct(facts.attempt, wait('stop-unconfirmed'));
    }

    // G4i / GD1–GD7 (§3.9.1): a graceful stop drains the run's live attempt.
    if (facts.stopMode === 'graceful') {
      const phase = facts.attempt === null ? null : facts.attempt.phase;
      const live = phase === 'dispatching' || phase === 'running' || phase === 'blocked';
      // A congested gate is a decided gate: the drain treats it like any other
      // decided gate (nothing more to drain), not like a running gate.
      const drainGate: Exclude<LaneRunFacts['gate'], 'congested'> =
        facts.gate === 'congested' ? 'unknown' : facts.gate;
      const drainContinues = laneRunDrainContinues(facts.state, drainGate);
      // The stop's grace has passed when the stop's time is missing or unparseable:
      // an unknown stop time cannot be inside a grace window (GD7).
      const gracePassed = (): boolean => {
        if (facts.stopRequestedAtIso === null || Number.isNaN(Date.parse(facts.stopRequestedAtIso))) {
          return true;
        }
        return now >= Date.parse(facts.stopRequestedAtIso) + facts.stopGraceMinutes * 60_000;
      };
      const drainWait = (): LaneRunDecision =>
        gracePassed() ? wait('stop-grace-exceeded') : wait('stop-draining');
      // GD1: nothing live left to drain ends the run.
      if ((phase === null || !live) && !drainContinues) {
        return enter('stopped');
      }
      // GD2: a park whose attempt may still run stands (§3.8).
      if (live && facts.state === 'parked') {
        return wait('parked');
      }
      // GD3: a live attempt outside the drain states waits on the drain.
      if (live && !drainContinues) {
        return drainWait();
      }
      // GD7 (§3.9.1, F90): a drain state with no live attempt whose stop grace has
      // passed ends the run, instead of running the state's own rules again and
      // again. Inside the grace the drain still gets its chance to finish collect
      // or gate. A live attempt keeps today's behaviour (GD3).
      if (!live && drainContinues && gracePassed()) {
        return enter('stopped');
      }
      // GD4: inside the drain states the state rules apply, with GD5 and GD6.
      let decision: LaneRunDecision;
      switch (facts.state) {
        case 'dispatching':
          decision = dispatchingRules();
          break;
        case 'running':
          decision = runningRules();
          break;
        case 'collecting':
          decision = collectingRules();
          break;
        case 'gating':
          decision = gatingRules();
          break;
        default:
          decision = WAIT_FACTS_INCONSISTENT;
      }
      if (decision.kind === 'wait' && (decision.reason === 'dispatch-pending' || decision.reason === 'lane-running')) {
        return drainWait();
      }
      if (
        decision.kind === 'act' &&
        !(LANE_RUN_DRAIN_STEPS as readonly string[]).includes(decision.step) &&
        decision.step !== 'stop'
      ) {
        return drainWait();
      }
      return decision;
    }

    // G5: parked waits for a resume or the owner's answer (the owner-merge
    // park's own exit is G3e above; a `halted` park leaves by G4h once no halt
    // is in force and does not wait for a resume).
    if (facts.state === 'parked') {
      return wait('parked');
    }

    // G6: the halt allows no external action.
    // CB20: a routine release records a halt for a few minutes; a park here stranded active runs. No stop
    // is pending at this point (G4b parks that case), so the run waits and continues when the halt lifts.
    if (facts.halted) {
      return wait('halted');
    }

    // G7 / G7b: a head change after acceptance re-enters gating; a missing head is inconsistent.
    if (laneRunHeadChanged(facts.state, facts.head12, facts.acceptedHead12)) {
      return enter('gating');
    }
    if (
      (LANE_RUN_HEAD_CHANGE_STATES as readonly LaneRunStateValue[]).includes(facts.state) &&
      (facts.head12 === null || facts.acceptedHead12 === null)
    ) {
      return WAIT_FACTS_INCONSISTENT;
    }

    // G8 / G8b: a refused step parks; a refused prepare is never re-sent under its spent key.
    const stepOfState = (LANE_RUN_STEP_OF_STATE as Partial<Record<LaneRunStateValue, LaneRunKeyStep>>)[facts.state];
    if (facts.state === 'collecting' && facts.refusedStep === 'collect') {
      // The journalled refusal alone proves nothing about the worktree (its cleanup is best effort), so a
      // normalized fix-round refusal goes to the failure path only on a live clean-worktree read.
      if (facts.collectRefusalNormalized === true && facts.worktreeCleanForCollectRetry === true) {
        return afterFailure(record.round, 'gate');
      }
      // A stopped seat whose commit could not be collected is a stopped seat: the next one is prepared.
      if (facts.attempt?.phase === 'cancelled' && facts.attempt.stoppedHead !== undefined) {
        return enter('seat-failed');
      }
      return park('step-refused', 'collect');
    }
    if (facts.refusedStep !== null && stepOfState !== undefined && facts.refusedStep === stepOfState) {
      return park('step-refused', facts.refusedStep);
    }
    if (
      (facts.refusedStep === 'prepare' &&
        (facts.state === 'ready' || facts.state === 'seat-failed' || facts.state === 'fixing')) ||
      (facts.state === 'fixing' && facts.prepareRefusedAtFixRound === true)
    ) {
      return park('step-refused', 'prepare');
    }

    // PF2: a phantom run (no worktree on its recorded host) parks instead of sitting in its state.
    if (facts.worktreePhantom === true && isPhantomGuardState(facts.state)) {
      return park('no-worktree', null);
    }

    return null;
  } catch {
    return WAIT_FACTS_INCONSISTENT;
  }
}

// Inputs are not raw stored objects: `record` is the repository parser's plain copy and `facts` are built by
// `gatherFacts` through descriptor-only reads (RVU1 boundary test pins the parser side).
export function nextLaneRunAction(record: LaneRunRecord, facts: LaneRunFacts, nowIso: string): LaneRunDecision {
  try {
    const guarded = evaluateGlobalLaneRunGuards(record, facts, nowIso);
    if (guarded !== null) {
      return guarded;
    }
    const now = Date.parse(nowIso);
    if (typeof nowIso !== 'string' || Number.isNaN(now)) {
      return WAIT_FACTS_INCONSISTENT;
    }
    const {
      park,
      dispatchOrPrepare,
      dispatchingRules,
      runningRules,
      seatFailedRules,
      collectingRules,
      gatingRules,
      reviewRules,
      fixingRules,
      acceptingRules,
      awaitingPremergeRules,
      openingPrRules,
      pushingRules,
      watchingCiRules,
      mergingRules,
    } = laneRunDeciderRules(record, facts, now);
    switch (facts.state) {
      case 'ready':
        if (facts.costCeilingReached) {
          return park('cost-ceiling', null);
        }
        return dispatchOrPrepare(0, facts.attempt, facts.implementerSeat);
      case 'dispatching':
        return dispatchingRules();
      case 'running':
        return runningRules();
      case 'seat-failed':
        return seatFailedRules();
      case 'collecting':
        return collectingRules();
      case 'gating':
        return gatingRules();
      case 'brief-check':
        return reviewRules('brief-check');
      case 'code-review':
        return reviewRules('code-review');
      case 'fixing':
        return fixingRules();
      case 'accepting':
        return acceptingRules();
      case 'awaiting-premerge':
        return awaitingPremergeRules();
      case 'opening-pr':
        return openingPrRules();
      case 'pushing':
        return pushingRules();
      case 'watching-ci':
        return watchingCiRules();
      case 'merging':
        return mergingRules();
      default:
        return WAIT_FACTS_INCONSISTENT;
    }
  } catch {
    return WAIT_FACTS_INCONSISTENT;
  }
}

/** The run states whose attempt may still be working or waits to be collected. */
const CREDIT_HOLD_DRAIN_STATES: readonly LaneRunStateValue[] = ['dispatching', 'running', 'collecting'];
/**
 * The states a drain may enter: each only follows what the attempt already did. `dispatching` is entered only
 * for an attempt that already started and whose state change a crash lost; without it no limit would apply.
 */
const CREDIT_HOLD_ENTER_STATES: readonly LaneRunStateValue[] = ['dispatching', 'running', 'collecting', 'seat-failed', 'stopped'];

/** Whether a decision only watches, stops or collects work that is already paid for. */
function drainsUnderCreditHold(decision: LaneRunDecision, state: LaneRunStateValue): boolean {
  switch (decision.kind) {
    case 'act':
      return decision.step === 'stop' || decision.step === 'collect' || decision.step === 'receive';
    case 'reconcile':
      return decision.step === 'collect' || decision.step === 'receive';
    case 'cancel':
      return true;
    case 'enter':
      // A parked run leaves its park only to end: entering its old state would park it `halted` again, pass after pass.
      return state === 'parked' ? decision.to === 'stopped' : CREDIT_HOLD_ENTER_STATES.includes(decision.to);
    case 'park':
    case 'wait':
      return CREDIT_HOLD_DRAIN_STATES.includes(state);
    default:
      return false;
  }
}

/**
 * The decision under a credit hold: a halt the credit floor set, or a pass it blocked. What the run would do
 * without a halt is allowed only when it ends or collects an attempt that already runs (the time and no-progress
 * limits, a requested stop, the collection); everything else gets the decision of an ordinary halt. An
 * operator's halt never reaches this function.
 */
export function nextLaneRunActionUnderCreditHold(
  record: LaneRunRecord,
  facts: LaneRunFacts,
  nowIso: string,
): LaneRunDecision {
  const unhalted = nextLaneRunAction(record, { ...facts, halted: false }, nowIso);
  return drainsUnderCreditHold(unhalted, facts.state)
    ? unhalted
    : nextLaneRunAction(record, { ...facts, halted: true }, nowIso);
}

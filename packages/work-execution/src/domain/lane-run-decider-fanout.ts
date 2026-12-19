import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  evaluateGlobalLaneRunGuards,
  nextLaneRunAction,
  type LaneRunAttemptPhase,
  type LaneRunDecision,
  type LaneRunFacts,
} from './lane-run-decider.js';
import { LANE_RUN_MAX_ROUND, type LaneRunRecord } from './lane-run-records.js';
import { isCalendarDateTime, snapshotPlainDataRecord } from './plain-record-reads.js';

/** A best-of-n fan-out can contain at most this many candidates. */
export const FANOUT_DECIDER_MAX_CANDIDATES = 3;

/**
 * Bounds for the one input snapshot. The candidates array is the only array,
 * so its length is refused before any element is inspected. The total number
 * of visited nodes is bounded by `maxNodes`; all candidate and field strings
 * are bounded by `maxStringLength` (and the candidate id has a tighter bound).
 */
export const FANOUT_CANDIDATE_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: FANOUT_DECIDER_MAX_CANDIDATES,
  maxNodes: 512,
  maxStringLength: 1024,
});

export type FanOutMode = 'off' | 'best-of-n';

export type FanOutCandidateGateVerdict =
  | 'none'
  | 'pending'
  | 'passed'
  | 'failed'
  | 'unknown'
  | 'congested';

export type FanOutCleanupStatus = 'pending' | 'complete';

/** The narrow facts the decider reads for one fan-out candidate. */
export interface FanOutCandidateFact {
  readonly attemptId: string;
  readonly round: number;
  readonly seatIndex: number;
  readonly phase: LaneRunAttemptPhase;
  readonly dispatchResult: 'none' | 'not-started' | 'started';
  readonly head12: string | null;
  readonly gate: FanOutCandidateGateVerdict;
  readonly gatePassedAtIso: string | null;
  /** True only for a terminal failure or a collection that produced nothing. */
  readonly gateTerminalFailed: boolean;
  /**
   * The caller confirms every cleanup step. `complete` is never inferred from
   * the candidate phase.
   */
  readonly cancellationCleanup: FanOutCleanupStatus;
}

/** The caller applies all four lists; this decision does not perform an action. */
export interface FanOutProgressDecision {
  readonly kind: 'fan-out-progress';
  readonly dispatchAttemptIds: readonly string[];
  readonly collectAttemptIds: readonly string[];
  readonly gateAttemptIds: readonly string[];
  readonly cancelAttemptIds: readonly string[];
  readonly winnerAttemptId: string | null;
  /**
   * Present only when every listed cancellation is already cancelled and only
   * its cleanup is awaited, so the caller can bound that wait on its own.
   */
  readonly waitReason?: 'cancel-cleanup-pending';
}

/**
 * Waits that have no end of their own, each with a closed reason so the caller
 * can bound each one separately. The waits that end by themselves
 * (`gate-pending`, `lane-running`, `dispatch-pending`) stay plain run waits.
 */
export type FanOutWaitReason =
  | 'candidate-blocked'
  | 'gate-unknown'
  | 'gate-congested'
  | 'dispatch-started-unconfirmed'
  | 'winner-awaiting-gating'
  | 'passed-head-missing';

export interface FanOutWaitDecision {
  readonly kind: 'fan-out-wait';
  readonly reason: FanOutWaitReason;
}

export type LaneRunFanOutDecision = LaneRunDecision | FanOutProgressDecision | FanOutWaitDecision;

export type FanOutProgressResult =
  | { readonly ok: true; readonly decision: LaneRunFanOutDecision }
  | { readonly ok: false; readonly reason: 'invalid-input' | 'hostile-input' | 'unknown-key' };

/** The fan-out fields of a lane-run record, as a narrow structural view. */
export interface LaneRunFanOutRecordView {
  readonly fanOut?: FanOutMode;
  readonly fanOutN?: number;
  readonly fanOutBudgetUsd?: number;
  readonly fanOutWinnerAttemptId?: string | null;
}

/** The fan-out facts of a lane run, as a narrow structural view. */
export interface LaneRunFanOutFactsView {
  readonly fanOutCandidates?: readonly FanOutCandidateFact[];
}

export type FanOutRunState = 'ready' | 'dispatching' | 'running' | 'collecting' | 'gating';

export interface LaneRunFanOutInput extends LaneRunFanOutRecordView, LaneRunFanOutFactsView {
  readonly state: FanOutRunState;
  readonly tier: number;
  readonly round: number;
  readonly costCeilingReached: boolean;
}

type SnapshotRecord = Readonly<Record<string, unknown>>;

interface ParsedCandidate {
  readonly attemptId: string;
  readonly round: number;
  readonly seatIndex: number;
  readonly phase: LaneRunAttemptPhase;
  readonly dispatchResult: 'none' | 'not-started' | 'started';
  readonly head12: string | null;
  readonly gate: FanOutCandidateGateVerdict;
  readonly gatePassedAtIso: string | null;
  readonly gateTerminalFailed: boolean;
  readonly cancellationCleanup: FanOutCleanupStatus;
  readonly gatePassedAtMs: number | null;
}

const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const ROOT_KEYS: readonly string[] = [
  'state',
  'tier',
  'round',
  'costCeilingReached',
  'fanOut',
  'fanOutN',
  'fanOutBudgetUsd',
  'fanOutWinnerAttemptId',
  'fanOutCandidates',
];
const UTC_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ATTEMPT_ID_MAX_LENGTH = 256;
const PHASES: readonly LaneRunAttemptPhase[] = [
  'prepared',
  'dispatching',
  'running',
  'blocked',
  'ended',
  'collected',
  'cancelled',
];
const DISPATCH_RESULTS: readonly FanOutCandidateFact['dispatchResult'][] = ['none', 'not-started', 'started'];
const GATE_VERDICTS: readonly FanOutCandidateGateVerdict[] = [
  'none',
  'pending',
  'passed',
  'failed',
  'unknown',
  'congested',
];
const CLEANUP_STATUSES: readonly FanOutCleanupStatus[] = ['pending', 'complete'];
const HOSTILE_SNAPSHOT_REASONS: readonly string[] = [
  'proxy',
  'accessor',
  'hostile',
  'detector-threw',
  'sparse-array',
  'symbol-key',
  'not-enumerable',
  'too-many-keys',
  'too-many-items',
  'too-many-nodes',
  'too-deep',
  'too-long',
  'cycle',
];

function invalidInput(): FanOutProgressResult {
  return { ok: false, reason: 'invalid-input' };
}

function hostileInput(): FanOutProgressResult {
  return { ok: false, reason: 'hostile-input' };
}

function unknownKey(): FanOutProgressResult {
  return { ok: false, reason: 'unknown-key' };
}

function wait(reason: Extract<LaneRunDecision, { kind: 'wait' }>['reason']): FanOutProgressResult {
  return { ok: true, decision: { kind: 'wait', reason } };
}

function fanOutWait(reason: FanOutWaitReason): FanOutProgressResult {
  return { ok: true, decision: { kind: 'fan-out-wait', reason } };
}

function isSnapshotRecord(value: unknown): value is SnapshotRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPollutingKey(record: SnapshotRecord): boolean {
  return Object.keys(record).some((key) => PROTOTYPE_POLLUTING_KEYS.includes(key));
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isKnownAttemptId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ATTEMPT_ID_MAX_LENGTH &&
    !hasControlCharacter(value)
  );
}

/**
 * Only the exact form `Date.prototype.toISOString` writes (`YYYY-MM-DDTHH:MM:SS.mmmZ`): a zone-less or
 * offset time is host-dependent, and a longer fraction would be compared as milliseconds but read as more.
 */
function isValidGatePassedAt(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_ISO_PATTERN.test(value) || !isCalendarDateTime(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function parseCandidate(value: unknown): ParsedCandidate | 'invalid' | 'hostile' {
  if (!isSnapshotRecord(value)) {
    return 'invalid';
  }
  if (hasPollutingKey(value)) {
    return 'hostile';
  }

  const attemptId = value.attemptId;
  const round = value.round;
  const seatIndex = value.seatIndex;
  const phase = value.phase;
  const dispatchResult = value.dispatchResult;
  const head12 = value.head12;
  const gate = value.gate;
  const gatePassedAtIso = value.gatePassedAtIso;
  const gateTerminalFailed = value.gateTerminalFailed;
  const cancellationCleanup = value.cancellationCleanup;

  if (
    !isKnownAttemptId(attemptId) ||
    !Number.isSafeInteger(round) ||
    (round as number) < 0 ||
    (round as number) > LANE_RUN_MAX_ROUND ||
    !Number.isSafeInteger(seatIndex) ||
    (seatIndex as number) < 0 ||
    (seatIndex as number) > 999 ||
    !isOneOf(phase, PHASES) ||
    !isOneOf(dispatchResult, DISPATCH_RESULTS) ||
    !(head12 === null || typeof head12 === 'string') ||
    !isOneOf(gate, GATE_VERDICTS) ||
    !(gatePassedAtIso === null || typeof gatePassedAtIso === 'string') ||
    typeof gateTerminalFailed !== 'boolean' ||
    !isOneOf(cancellationCleanup, CLEANUP_STATUSES)
  ) {
    return 'invalid';
  }
  if (gate === 'passed' && !isValidGatePassedAt(gatePassedAtIso)) {
    return 'invalid';
  }
  if (gateTerminalFailed && (phase === 'prepared' || phase === 'dispatching' || phase === 'running')) {
    return 'invalid';
  }

  return {
    attemptId,
    round: round as number,
    seatIndex: seatIndex as number,
    phase,
    dispatchResult,
    head12,
    gate,
    gatePassedAtIso,
    gateTerminalFailed,
    cancellationCleanup,
    gatePassedAtMs: gatePassedAtIso === null ? null : Date.parse(gatePassedAtIso),
  };
}

function bytewiseSmaller(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const commonLength = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < commonLength; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) {
      return leftBytes[index] < rightBytes[index];
    }
  }
  return leftBytes.length < rightBytes.length;
}

/** A winner has passed its gate, is collected, is not terminally failed and has a head. */
function isWinnerEligible(candidate: ParsedCandidate): boolean {
  return (
    candidate.gate === 'passed' &&
    candidate.gatePassedAtMs !== null &&
    candidate.phase === 'collected' &&
    !candidate.gateTerminalFailed &&
    candidate.head12 !== null &&
    candidate.head12.length > 0
  );
}

function selectWinner(candidates: readonly ParsedCandidate[]): ParsedCandidate | null {
  let winner: ParsedCandidate | null = null;
  for (const candidate of candidates) {
    const passedAtMs = candidate.gatePassedAtMs;
    if (passedAtMs === null || !isWinnerEligible(candidate)) {
      continue;
    }
    if (winner === null) {
      winner = candidate;
      continue;
    }
    const winnerPassedAtMs = winner.gatePassedAtMs;
    if (
      winnerPassedAtMs === null ||
      passedAtMs < winnerPassedAtMs ||
      (passedAtMs === winnerPassedAtMs && bytewiseSmaller(candidate.attemptId, winner.attemptId))
    ) {
      winner = candidate;
    }
  }
  return winner;
}

function progress(
  dispatchAttemptIds: readonly string[],
  collectAttemptIds: readonly string[],
  gateAttemptIds: readonly string[],
  cancelAttemptIds: readonly string[],
  winnerAttemptId: string | null,
): FanOutProgressResult {
  return {
    ok: true,
    decision: {
      kind: 'fan-out-progress',
      dispatchAttemptIds,
      collectAttemptIds,
      gateAttemptIds,
      cancelAttemptIds,
      winnerAttemptId,
    },
  };
}

/**
 * Decide the next pure fan-out action for an opt-in best-of-n run.
 *
 * `isProxy` is the trusted, accurate, side-effect-free Proxy detector
 * (production: `types.isProxy`, injected by the application caller). It is
 * required: without it no value can be proven not to be a Proxy, so the call
 * is refused as `hostile-input` before the input is read and no Proxy trap is
 * ever consulted. A detector that is not a function, or that throws, is
 * refused the same way.
 *
 * Cost: one bounded snapshot (at most `maxNodes` 512 visited nodes, `maxKeys`
 * 32 own keys per object, `maxArrayLength` 3 candidates, `maxStringLength`
 * 1024 characters per string) plus O(candidates) checks. Every refusal is a
 * typed result and nothing ever throws.
 */
export function decideFanOutProgress(input: unknown, isProxy: IsProxy): FanOutProgressResult {
  try {
    if (typeof isProxy !== 'function') {
      return hostileInput();
    }
    const detector = isProxy;
    // A detector that throws is a detector failure and is refused as hostile
    // input. The shared snapshot asks the detector about its own limits
    // argument first and reports a detector that throws there as
    // `invalid-limits`, which reads as malformed input instead, so the same
    // frozen constant is asked about first: one call, no untrusted value
    // touched, and the snapshot's own `detector-threw` refusal stays the
    // answer for a detector that throws on some other value.
    try {
      detector(FANOUT_CANDIDATE_SNAPSHOT_LIMITS);
    } catch {
      return hostileInput();
    }
    const snapshot = snapshotPlainData(input, detector, FANOUT_CANDIDATE_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return HOSTILE_SNAPSHOT_REASONS.includes(snapshot.reason) ? hostileInput() : invalidInput();
    }
    if (!isSnapshotRecord(snapshot.value)) {
      return invalidInput();
    }
    const root = snapshot.value;
    if (hasPollutingKey(root)) {
      return hostileInput();
    }

    const state = root.state;
    const tier = root.tier;
    const round = root.round;
    const costCeilingReached = root.costCeilingReached;
    const fanOut = root.fanOut;
    const fanOutN = root.fanOutN;
    if (Object.keys(root).some((key) => !ROOT_KEYS.includes(key))) {
      return unknownKey();
    }
    // The winner key is required: an absent key must not read as "no winner".
    if (!Object.hasOwn(root, 'fanOutWinnerAttemptId')) {
      return invalidInput();
    }
    const fanOutWinnerAttemptId = root.fanOutWinnerAttemptId;
    const fanOutCandidates = root.fanOutCandidates;

    if (
      !isOneOf(state, ['ready', 'dispatching', 'running', 'collecting', 'gating'] as const) ||
      tier !== 1 ||
      round !== 0 ||
      typeof costCeilingReached !== 'boolean' ||
      fanOut !== 'best-of-n' ||
      !Number.isSafeInteger(fanOutN) ||
      (fanOutN as number) < 2 ||
      (fanOutN as number) > FANOUT_DECIDER_MAX_CANDIDATES ||
      !(fanOutWinnerAttemptId === null || typeof fanOutWinnerAttemptId === 'string') ||
      !Array.isArray(fanOutCandidates) ||
      fanOutCandidates.length !== fanOutN ||
      fanOutCandidates.length < 1 ||
      fanOutCandidates.length > FANOUT_DECIDER_MAX_CANDIDATES
    ) {
      return invalidInput();
    }
    if (Object.hasOwn(root, 'fanOutBudgetUsd') && typeof root.fanOutBudgetUsd !== 'number') {
      return invalidInput();
    }

    const candidates: ParsedCandidate[] = [];
    const attemptIds = new Set<string>();
    const seatIndexes = new Set<number>();
    for (const value of fanOutCandidates) {
      const parsed = parseCandidate(value);
      if (parsed === 'hostile') {
        return hostileInput();
      }
      if (parsed === 'invalid') {
        return invalidInput();
      }
      if (attemptIds.has(parsed.attemptId) || seatIndexes.has(parsed.seatIndex)) {
        return invalidInput();
      }
      attemptIds.add(parsed.attemptId);
      seatIndexes.add(parsed.seatIndex);
      candidates.push(parsed);
    }

    if (candidates.some((candidate) => candidate.round !== round)) {
      return wait('facts-inconsistent');
    }

    const passedWinner = selectWinner(candidates);
    if (fanOutWinnerAttemptId !== null) {
      const storedWinner = candidates.find((candidate) => candidate.attemptId === fanOutWinnerAttemptId);
      if (storedWinner === undefined || !isWinnerEligible(storedWinner)) {
        return invalidInput();
      }
    } else if (passedWinner !== null) {
      return progress([], [], [], [], passedWinner.attemptId);
    }

    if (fanOutWinnerAttemptId !== null) {
      const cancelAttemptIds = candidates
        .filter(
          (candidate) =>
            candidate.attemptId !== fanOutWinnerAttemptId &&
            !(candidate.phase === 'cancelled' && candidate.cancellationCleanup === 'complete'),
        )
        .map((candidate) => candidate.attemptId);
      if (cancelAttemptIds.length > 0) {
        const cleanupOnly = candidates
          .filter((candidate) => cancelAttemptIds.includes(candidate.attemptId))
          .every((candidate) => candidate.phase === 'cancelled');
        const result = progress([], [], [], cancelAttemptIds, fanOutWinnerAttemptId);
        return cleanupOnly && result.ok && result.decision.kind === 'fan-out-progress'
          ? { ok: true, decision: { ...result.decision, waitReason: 'cancel-cleanup-pending' } }
          : result;
      }
      if (costCeilingReached) {
        return {
          ok: true,
          decision: { kind: 'park', reason: 'cost-ceiling', qualifier: null, parkedFrom: state },
        };
      }
      if (state === 'gating') {
        return { ok: true, decision: { kind: 'enter', to: 'brief-check' } };
      }
      return fanOutWait('winner-awaiting-gating');
    }

    if (costCeilingReached) {
      return {
        ok: true,
        decision: { kind: 'park', reason: 'cost-ceiling', qualifier: null, parkedFrom: state },
      };
    }

    const allTerminal = candidates.every(
      (candidate) =>
        candidate.gateTerminalFailed ||
        candidate.phase === 'cancelled' ||
        (candidate.phase === 'collected' && candidate.gate === 'failed'),
    );
    if (allTerminal) {
      return {
        ok: true,
        decision: { kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: state },
      };
    }

    const dispatchAttemptIds = candidates
      .filter(
        (candidate) =>
          candidate.phase === 'prepared' &&
          (candidate.dispatchResult === 'none' || candidate.dispatchResult === 'not-started'),
      )
      .map((candidate) => candidate.attemptId);
    const collectAttemptIds = candidates
      .filter((candidate) => candidate.phase === 'ended')
      .map((candidate) => candidate.attemptId);
    const gateAttemptIds = candidates
      .filter(
        (candidate) => candidate.phase === 'collected' && candidate.gate === 'none' && !candidate.gateTerminalFailed,
      )
      .map((candidate) => candidate.attemptId);
    if (dispatchAttemptIds.length > 0 || collectAttemptIds.length > 0 || gateAttemptIds.length > 0) {
      return progress(dispatchAttemptIds, collectAttemptIds, gateAttemptIds, [], null);
    }

    if (candidates.some((candidate) => candidate.gate === 'pending')) {
      return wait('gate-pending');
    }
    if (candidates.some((candidate) => candidate.phase === 'running')) {
      return wait('lane-running');
    }
    if (candidates.some((candidate) => candidate.phase === 'dispatching')) {
      return wait('dispatch-pending');
    }
    return waitWithoutEnd(candidates);
  } catch {
    return hostileInput();
  }
}

/**
 * The remaining waits end only when something outside this decision changes: each gets its own reason.
 * Every accepted candidate state is covered above (the test enumerates all pairs), so the last answer
 * is reached only by facts that cannot be produced from accepted input.
 */
function waitWithoutEnd(candidates: readonly ParsedCandidate[]): FanOutProgressResult {
  if (candidates.some((candidate) => candidate.phase === 'blocked')) {
    return fanOutWait('candidate-blocked');
  }
  if (candidates.some((candidate) => candidate.phase === 'prepared' && candidate.dispatchResult === 'started')) {
    return fanOutWait('dispatch-started-unconfirmed');
  }
  if (candidates.some((candidate) => candidate.phase === 'collected' && candidate.gate === 'unknown')) {
    return fanOutWait('gate-unknown');
  }
  if (candidates.some((candidate) => candidate.phase === 'collected' && candidate.gate === 'congested')) {
    return fanOutWait('gate-congested');
  }
  // Passed and collected but with no head: nobody can win until a head is recorded.
  if (candidates.some((candidate) => candidate.phase === 'collected' && candidate.gate === 'passed' && !candidate.gateTerminalFailed)) {
    return fanOutWait('passed-head-missing');
  }
  return wait('facts-inconsistent');
}

/**
 * The facts a best-of-n run carries on top of the lane-run facts. The fan-out
 * candidates and the collected pairs are the facts layer's (FANOUT-11) to
 * build; this unit only reads them.
 */
export interface LaneRunFanOutFacts extends LaneRunFacts {
  /**
   * One entry per candidate seat, with exactly the keys of
   * `FanOutCandidateFact`. Absent reads as no candidate at all.
   */
  readonly fanOutCandidates?: readonly FanOutCandidateFact[];
  /**
   * The `<attemptId>@<head12>` pairs already collected, from the journal's
   * collect results. Absent reads as empty.
   */
  readonly fanOutCollected?: readonly string[];
}

/**
 * The reason a fan-out refusal carries. The decision itself carries no
 * detail: this names the refusal for the facts layer and the trace.
 */
export type FanOutInconsistencyDetail = 'invalid-input' | 'hostile-input' | 'unknown-key';

/** The states the fan-out progress owns; every other state follows the decider. */
const FANOUT_RUN_STATES: readonly FanOutRunState[] = ['ready', 'dispatching', 'running', 'collecting', 'gating'];

/**
 * The fan-out fields this unit reads. The record carries the mode, the
 * candidate count, the budget and the winner; the facts carry the candidates
 * and the collected pairs.
 */
const FANOUT_KNOWN_FIELDS: readonly string[] = [
  'fanOut',
  'fanOutN',
  'fanOutBudgetUsd',
  'fanOutWinnerAttemptId',
  'fanOutCandidates',
  'fanOutCollected',
];

interface FanOutActionOutcome {
  readonly decision: LaneRunFanOutDecision;
  readonly detail: FanOutInconsistencyDetail | null;
}

/** The one refusal every fan-out refusal answers: the plain inconsistent-facts wait. */
function fanOutRefusal(detail: FanOutInconsistencyDetail): FanOutActionOutcome {
  return { decision: { kind: 'wait', reason: 'facts-inconsistent' }, detail };
}

/** A decision the fan-out path answers without a refusal. */
function fanOutAnswer(decision: LaneRunFanOutDecision): FanOutActionOutcome {
  return { decision, detail: null };
}

/**
 * A fan-out field this unit does not know is a stray root key of the module's
 * input, which the module answers `unknown-key`: the run waits
 * `facts-inconsistent` with that detail instead of running with a field whose
 * meaning nobody declared.
 */
function hasStrayFanOutField(snapshot: SnapshotRecord): boolean {
  return Object.keys(snapshot).some((key) => key.startsWith('fanOut') && !FANOUT_KNOWN_FIELDS.includes(key));
}

/** The plain-data value of a snapshot field: an absent value reads as null. */
function snapshotValue(snapshot: SnapshotRecord, key: string): unknown {
  const value = snapshot[key];
  return value === undefined ? null : value;
}

/** The keys of `FanOutCandidateFact`: what one candidate of the module's input holds. */
const FANOUT_CANDIDATE_KEYS: readonly (keyof FanOutCandidateFact)[] = [
  'attemptId',
  'round',
  'seatIndex',
  'phase',
  'dispatchResult',
  'head12',
  'gate',
  'gatePassedAtIso',
  'gateTerminalFailed',
  'cancellationCleanup',
];

/**
 * One candidate reduced to the declared keys it holds. A value the module refuses as a whole (not a record, or with
 * a polluting key) is passed as it is, and an absent key stays absent, so the module's refusals are unchanged.
 */
function declaredCandidate(candidate: unknown): unknown {
  if (!isSnapshotRecord(candidate) || hasPollutingKey(candidate)) {
    return candidate;
  }
  return Object.fromEntries(
    FANOUT_CANDIDATE_KEYS.filter((key) => Object.hasOwn(candidate, key)).map((key) => [key, candidate[key]]),
  );
}

function declaredCandidates(value: unknown): unknown {
  return Array.isArray(value) ? value.map(declaredCandidate) : value;
}

/**
 * The module's input for the run, built from exactly the names the module
 * declares: no other root key is passed, so a stray one can never reach the
 * module as a silent extra.
 */
function fanOutModuleInput(
  record: SnapshotRecord,
  facts: SnapshotRecord,
  state: FanOutRunState,
): Record<string, unknown> {
  const input: Record<string, unknown> = {
    state,
    tier: snapshotValue(record, 'tier'),
    round: snapshotValue(record, 'round'),
    costCeilingReached: snapshotValue(facts, 'costCeilingReached'),
    fanOut: 'best-of-n',
    fanOutN: snapshotValue(record, 'fanOutN'),
    fanOutWinnerAttemptId: snapshotValue(record, 'fanOutWinnerAttemptId'),
    fanOutCandidates: declaredCandidates(snapshotValue(facts, 'fanOutCandidates')),
  };
  if (Object.hasOwn(record, 'fanOutBudgetUsd')) {
    input['fanOutBudgetUsd'] = snapshotValue(record, 'fanOutBudgetUsd');
  }
  return input;
}

/**
 * The plain wait the module would give for this state when no progress is
 * left: a pending gate first, then a live lane, then a started dispatch.
 */
function fanOutPlainWait(candidates: readonly FanOutCandidateFact[]): LaneRunDecision {
  if (candidates.some((candidate) => candidate.gate === 'pending')) {
    return { kind: 'wait', reason: 'gate-pending' };
  }
  if (candidates.some((candidate) => candidate.phase === 'running')) {
    return { kind: 'wait', reason: 'lane-running' };
  }
  if (candidates.some((candidate) => candidate.phase === 'dispatching')) {
    return { kind: 'wait', reason: 'dispatch-pending' };
  }
  return { kind: 'wait', reason: 'facts-inconsistent' };
}

/**
 * The decision of a best-of-n run, and the detail of its refusal.
 *
 * The record and the facts are read once each through
 * `snapshotPlainDataRecord`, so a getter never runs and a Proxy is refused
 * before it is touched: every field the mapping uses comes from the
 * snapshots, never from the originals. The decider and the global guards are
 * called with the originals.
 *
 * Cost: two bounded snapshots of the record and the facts, one module call
 * (at most `maxNodes` 512 visited nodes) and O(candidates) list work.
 */
function fanOutActionOutcome(
  record: LaneRunRecord,
  facts: LaneRunFanOutFacts,
  nowIso: string,
  isProxy: IsProxy,
): FanOutActionOutcome {
  try {
    if (typeof isProxy !== 'function') {
      return fanOutRefusal('hostile-input');
    }
    const detector = isProxy;
    // The detector answers first: without it no value can be proven not to be
    // a Proxy, and a detector that throws is a detector failure.
    let recordIsPlain: boolean;
    let factsIsPlain: boolean;
    try {
      recordIsPlain = detector(record) === false;
      factsIsPlain = detector(facts) === false;
    } catch {
      return fanOutRefusal('hostile-input');
    }
    if (!recordIsPlain || !factsIsPlain) {
      return fanOutRefusal('hostile-input');
    }
    const recordSnapshot = snapshotPlainDataRecord(record);
    const factsSnapshot = snapshotPlainDataRecord(facts);
    if (recordSnapshot === null || factsSnapshot === null) {
      return fanOutRefusal('hostile-input');
    }
    if (hasPollutingKey(recordSnapshot) || hasPollutingKey(factsSnapshot)) {
      return fanOutRefusal('hostile-input');
    }
    if (hasStrayFanOutField(recordSnapshot) || hasStrayFanOutField(factsSnapshot)) {
      return fanOutRefusal('unknown-key');
    }

    const mode = recordSnapshot['fanOut'];
    if (mode === undefined || mode === 'off') {
      // No fan-out was requested: the run is the decider's run, unchanged.
      return fanOutAnswer(nextLaneRunAction(record, facts, nowIso));
    }
    if (mode !== 'best-of-n') {
      return fanOutRefusal('invalid-input');
    }
    if (recordSnapshot['tier'] !== 1 || recordSnapshot['round'] !== 0) {
      return fanOutRefusal('invalid-input');
    }

    // The global guards hold in every state: a halt, a stop, an unread intent
    // or a park decides before any progress.
    const guarded = evaluateGlobalLaneRunGuards(record, facts, nowIso);
    if (guarded !== null) {
      return fanOutAnswer(guarded);
    }

    const state = factsSnapshot['state'];
    if (!isOneOf(state, FANOUT_RUN_STATES)) {
      // Review, acceptance, pull request, CI and merge follow today's decider.
      return fanOutAnswer(nextLaneRunAction(record, facts, nowIso));
    }

    const collected = readCollectedPairs(factsSnapshot);
    if (collected === null) {
      return fanOutRefusal('invalid-input');
    }

    const result = decideFanOutProgress(fanOutModuleInput(recordSnapshot, factsSnapshot, state), detector);
    if (!result.ok) {
      return fanOutRefusal(result.reason);
    }
    const decision = result.decision;
    if (decision.kind !== 'fan-out-progress') {
      return fanOutAnswer(decision);
    }

    const candidates = readCandidates(factsSnapshot);
    // Each attempt is collected once per attempt and head: a collected pair
    // the journal already holds leaves the list.
    const collectAttemptIds = decision.collectAttemptIds.filter((attemptId) => {
      const candidate = candidates.find((entry) => entry.attemptId === attemptId);
      if (candidate === undefined || candidate.head12 === null) {
        return true;
      }
      return !collected.has(`${candidate.attemptId}@${candidate.head12}`);
    });
    const filtered: FanOutProgressDecision = { ...decision, collectAttemptIds };
    if (
      filtered.dispatchAttemptIds.length === 0 &&
      filtered.collectAttemptIds.length === 0 &&
      filtered.gateAttemptIds.length === 0 &&
      filtered.cancelAttemptIds.length === 0 &&
      filtered.winnerAttemptId === null &&
      filtered.waitReason === undefined
    ) {
      return fanOutAnswer(fanOutPlainWait(candidates));
    }
    return fanOutAnswer(filtered);
  } catch {
    return fanOutRefusal('hostile-input');
  }
}

/** The collected pairs of the facts: a list of strings, or null when malformed. */
function readCollectedPairs(facts: SnapshotRecord): Set<string> | null {
  const value = facts['fanOutCollected'];
  if (value === undefined) {
    return new Set<string>();
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const pairs = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return null;
    }
    pairs.add(entry);
  }
  return pairs;
}

/** The candidates of the facts, read after the module accepted them. */
function readCandidates(facts: SnapshotRecord): readonly FanOutCandidateFact[] {
  const value = facts['fanOutCandidates'];
  return Array.isArray(value) ? (value as readonly FanOutCandidateFact[]) : [];
}

/**
 * The next action of a best-of-n run.
 *
 * A run without a fan-out (`fanOut` absent or `off`) is the decider's run and
 * gets the decider's exact answer. A best-of-n run is decided by the global
 * guards first and by `decideFanOutProgress` after them; every other state
 * follows today's decider. Every refusal is the plain `facts-inconsistent`
 * wait: never a throw, never a single-lane fallback.
 */
export function nextLaneRunFanOutAction(
  record: LaneRunRecord,
  facts: LaneRunFanOutFacts,
  nowIso: string,
  isProxy: IsProxy,
): LaneRunFanOutDecision {
  return fanOutActionOutcome(record, facts, nowIso, isProxy).decision;
}

/**
 * The detail of the refusal a best-of-n run would answer, or null when the
 * run is not refused. It names the refusal for the facts layer and the trace;
 * the decision itself carries no detail.
 */
export function fanOutInconsistencyDetailOf(
  record: LaneRunRecord,
  facts: LaneRunFanOutFacts,
  nowIso: string,
  isProxy: IsProxy,
): FanOutInconsistencyDetail | null {
  return fanOutActionOutcome(record, facts, nowIso, isProxy).detail;
}

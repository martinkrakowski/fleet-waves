/**
 * Pure helpers over the keyed run journal for the conductor (plan §3.5, §3.6,
 * §3.9): builders for conduct, intent and result entries, the closed list of the
 * conductor's result reason codes, and the per-attempt facts the decider reads.
 * Pure: no store, no clock, no id minting; ids and times come in as arguments.
 * Nothing throws; another run's entries never count.
 */

import { isNonFinalLaneRunOutcome, laneRunJournalDispatchResult } from './lane-run-journal.js';
import type { LaneRunGateFailure, LaneRunJournalEntryRecord, LaneRunJournalOutcome } from './lane-run-journal.js';
import { LANE_RUN_JOURNAL_ENTRY_VERSION } from './lane-run-journal.js';
import { isGitFolderChangeDetail } from './git-folder-change.js';
import { LANE_RUN_MAX_RETRY, buildLaneRunStepKey, parseLaneRunKey } from './lane-run-keys.js';
import type { ParsedLaneRunKey } from './lane-run-keys.js';
import { LANE_RECEIVE_REFUSALS, LANE_RUN_ID_PATTERN, LANE_RUN_MAX_ROUND } from './lane-run-records.js';
import type { LaneReceiveRefusal, LaneRunKeyStep } from './lane-run-records.js';
import { PR_MERGE_CONFLICT } from './park-label.js';
import { SEAT_ESCALATION_MODE } from './park-escalation.js';
import type { ParkEscalationMode } from './park-escalation.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import { snapshotPlainData } from '@fleet/shared';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';
import type { PremergeCarry } from './receipt-carry.js';
import type { SeatFailureOutcome } from './seat-selection.js';

/** Why the branch of a lane repository of its own is not rebuilt on another head. */
export const OWN_LANE_NOT_REBUILT = 'own-lane-not-rebuilt' as const;

/** The fixed reason code of the result that closes an ambiguous pending intent an operator stop or resume abandoned (F171). */
export const LANE_RUN_INTENT_ABANDONED_REASON_CODE = 'intent-abandoned-by-operator' as const;

/** The conductor's result reason codes (K4); each matches LANE_RUN_JOURNAL_REASON_CODE_PATTERN. Stored data: version with the journal. */
export const LANE_RUN_RESULT_REASON_CODES = [
  'prepared', 'prepare-refused', 'prepare-fix-round-not-built', 'no-frozen-brief', 'seat-missing',
  'seat-tool-differs', 'attempt-exists', 'attempt-absent',
  'dispatch-started', 'dispatch-blocked', 'dispatch-unknown', 'dispatch-refused', 'runner-refused',
  'dispatch-inputs-unreadable', 'worktree-idle', 'worktree-running', 'worktree-unknown',
  'capacity-released', 'capacity-none-held', 'capacity-held', 'cancel-refused', 'cancel-changed',
  'stop-timeout', 'stop-force', 'stop-force-slot-held', 'stop-unconfirmed', 'stop-confirmed',
  'stopped-by-intent', // a parked run with a pending stop intent and no live attempt ended stopped
  'collected', 'collect-refused', 'edit-only-refused', 'edit-only-unknown', 'no-completion-receipt', 'no-commit',
  'edits-outside-owned-paths', // SN1: the commit refused `outside-allowed-paths`; the worktree was normalized
  'edit-only-diff-findings', // CB8: the commit refused `diff-findings` (secret/pattern findings); the worktree was normalized
  'staged-content-findings', // CB8: the commit refused `staged-content-findings`; the worktree was normalized
  'gate-passed', 'gate-failed', 'gate-unknown', 'reconciled',
  'review-passed', 'review-failed', 'review-no-receipt', 'review-refused', 'review-unknown',
  'assessment-unavailable', 'review-seat-unavailable',
  'seat-busy', 'review-superseded',
  'resumed', 'run-stopped', 'stale-revision', 'not-parked', 'stop-pending', 'one-way-door', 'fix-no-progress', 'fix-seats-exhausted',
  'accepted', 'acceptance-rejected', 'acceptance-unknown', 'pr-opened',
  'pushed', 'forge-refused', 'forge-ambiguous', 'grant-refused', 'merged', 'merge-not-merged', 'merge-waiting',
  'merge-off', 'notice-recorded', 'notice-refused', 'no-in-scope-findings',
  'gate-congested', // KF-30c2: a gate run that exhausted the gate-slot wait limit; the conductor may retry it
  'gate-run-refused', // GC2: an explicit gate run was refused before anything ran; not an unknown read, never a retry
  'gate-abandoned-on-stop', // STOP1: a force stop closed an unread gate intent without waiting for the detached job
  'gate-abandoned-on-review-fail', // GAR1: a failed review at the head closed its unread gate intent without waiting for the detached job
  'gate-unknown-retried', // GU1: the final `overtaken` result written on an ambiguous gate key when a retry key starts
  'premerge-success', 'premerge-failure', 'premerge-overtaken', // KS7a-2: the merge hold's `premerge` commit status
  // KS7b: the `merge-enqueue` step's final results. The detail of `merge-dropped` / `merge-held` names the
  // queue's reason token; a pending (queued) entry has no result at all.
  'merge-dropped', 'merge-held', 'merge-enqueue-refused', 'merge-overtaken',
  'ci-failed', // GB4: the keyed `ci` step's refusal of the exact head's CI read
  'ci-overtaken', // GB4 fix rounds 1-2: a pending `ci` intent whose head/round moved, or whose CI has since passed
  'park-escalated', // CE1: the result recording a park escalation (its detail names the mode, e.g. `commit-pending`)
  LANE_RUN_INTENT_ABANDONED_REASON_CODE, // F171: an operator stop or resume closed an ambiguous pending intent
  'gate-retry-cap-reached', // GU2: a resume of a run parked from `gating` past the bounded gate-retry cap
  'observed-done', // UN1: the observation of an interrupted side effect proved it happened
  'observed-not-done', // UN1: the observation proved it did not happen; resolution stays with the owner
  'unobservable', // UN1: the side effect could not be observed either way
  'base-refresh-needed', // BASE1b: the gate key closed without `gate-failed`; the run parks to refresh from main
  'base-refresh-conflict', // BASE1b: the refresh from main conflicted on resume
  'base-refreshed-from-main', // BASE1b: the refresh landed and the run returned to `ready`
  'park-labelled', // CRI C8: the code recorded a park label (the label is the detail)
  'park-labelled-by-operator', // CRI C8: an operator recorded it; it beats a code label for the same park
  'escalation-refused', // a park's seat escalation was refused before it started (the refusal reason is the detail)
  'provider-refused', // a runner start was refused by the provider on a park-label key (the detail is the closed provider code)
  'diff-too-large', // the collected head's review prompt exceeds what every seat of a required reviewer role can take (the detail names the sizes)
  'lane-received', // the project's clone has the collected head of a lane repository of its own
  'receive-refused', // it was not received (the detail is the LaneReceiveRefusal)
  'receive-unknown', // no usable answer; final for its key, another try gets the next retry key (the detail names the read)
  OWN_LANE_NOT_REBUILT, // a resume would rebuild the branch of a lane repository of its own, which no step does yet
  'seat-plan-refreshed', // an operator refreshed a parked run's remaining seats (the detail names the old and new plan digests)
] as const;
export type LaneRunResultReasonCode = (typeof LANE_RUN_RESULT_REASON_CODES)[number];

export function laneRunConductEntry(
  entryId: string,
  runId: string,
  state: LaneRunStateValue,
  nowIso: string,
  mode: ParkEscalationMode | typeof SEAT_ESCALATION_MODE | null = null,
): LaneRunJournalEntryRecord {
  return Object.freeze({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: nowIso,
    mode,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state,
  });
}

export function laneRunIntentEntry(
  entryId: string, runId: string, key: string, mintedId: string | null, nowIso: string,
  carry?: PremergeCarry,
): LaneRunJournalEntryRecord {
  return Object.freeze({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId,
    kind: 'intent',
    key,
    runId,
    recordedAtIso: nowIso,
    mode: null,
    expectedRevision: null,
    mintedId,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...(carry === undefined ? {} : { carry }),
  });
}

export function laneRunResultEntry(
  entryId: string, runId: string, key: string, outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode | null, nowIso: string,
  detail: string | null = null,
  gateFailure: LaneRunGateFailure | null = null,
): LaneRunJournalEntryRecord {
  return Object.freeze({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId,
    kind: 'result',
    key,
    runId,
    recordedAtIso: nowIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome,
    reasonCode,
    detail,
    grantId: null,
    state: null,
    ...(gateFailure === null ? {} : { gateFailure }),
  });
}

interface StepIntent {
  readonly entry: LaneRunJournalEntryRecord;
  readonly parsed: Extract<ParsedLaneRunKey, { readonly kind: 'step' }>;
}

/** The run's step intents, in journal order; empty for a malformed run id. */
function stepIntentsOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): StepIntent[] {
  const out: StepIntent[] = [];
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return out;
  }
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    out.push({ entry, parsed });
  }
  return out;
}

/** The key's final result (any non-ambiguous, non-uncertain outcome), or null when it has none. */
function finalResultOf(entries: readonly LaneRunJournalEntryRecord[], key: string): LaneRunJournalEntryRecord | null {
  for (const entry of entries) {
    if (entry.kind === 'result' && entry.key === key && !isNonFinalLaneRunOutcome(entry.outcome)) {
      return entry;
    }
  }
  return null;
}

/** The results of an `open-pr` or `push` key that prove its head is on the remote branch. */
const PUBLISHED_REASON_CODES: ReadonlySet<string | null> = new Set(['pr-opened', 'pushed', 'observed-done']);

/**
 * The head the run last published (`open-pr` or `push`), or null when no publication is proven. `settled` is false
 * when a later publication was started without that proof: the remote branch may then hold another head.
 */
export function laneRunPublishedHead(
  entries: readonly LaneRunJournalEntryRecord[], runId: string,
): { readonly head12: string; readonly settled: boolean } | null {
  let published: { readonly head12: string; readonly settled: boolean } | null = null;
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if ((parsed.step !== 'open-pr' && parsed.step !== 'push') || parsed.head12 === null || entry.key === null) {
      continue;
    }
    const result = finalResultOf(entries, entry.key);
    if (
      result !== null && (result.outcome === 'completed' || result.outcome === 'reconciled') &&
      PUBLISHED_REASON_CODES.has(result.reasonCode)
    ) {
      published = { head12: parsed.head12, settled: true };
    } else if (published !== null) {
      published = { head12: published.head12, settled: false };
    }
  }
  return published;
}

/** Round and seat of an attempt: its prepare or dispatch intent (mintedId === attemptId), else null. */
export function laneRunAttemptPlacement(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptId: string,
): { readonly round: number; readonly seatIndex: number } | null {
  let placement: { readonly round: number; readonly seatIndex: number } | null = null;
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    // Only the attempt's own prepare or dispatch intent places it; a stop,
    // collect or gate intent naming the same id never does. The latest one
    // wins: a prepare is keyed again when the attempt records another seat.
    if (entry.mintedId === attemptId && (parsed.step === 'prepare' || parsed.step === 'dispatch')) {
      placement = { round: parsed.round, seatIndex: parsed.seatIndex };
    }
  }
  return placement;
}

/**
 * CB53: true when the attempt's placing intent precedes the run's latest resume intent. A resume
 * clears the spent set a transient (runner-unavailable / runner-refused) failure left in its round.
 */
export function laneRunAttemptPlacedBeforeLastResume(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptId: string,
): boolean {
  let placedAt = -1;
  let resumedAt = -1;
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return false;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null) {
      continue;
    }
    if (parsed.kind === 'resume') {
      resumedAt = index;
    } else if (
      placedAt < 0 && parsed.kind === 'step' && entry.mintedId === attemptId &&
      (parsed.step === 'prepare' || parsed.step === 'dispatch')
    ) {
      placedAt = index;
    }
  }
  return placedAt >= 0 && placedAt < resumedAt;
}

/** The dispatch result of an attempt: its dispatch intent's key read by laneRunJournalDispatchResult; 'none' without one. */
export function laneRunAttemptDispatchResult(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptId: string,
): 'none' | 'not-started' | 'started' {
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (entry.mintedId === attemptId && parsed.step === 'dispatch' && entry.key !== null) {
      return laneRunJournalDispatchResult(entries, entry.key);
    }
  }
  return 'none';
}

/** Stop step intents journalled for (round, seat): the next stop's retry ordinal. */
export function laneRunStopsIssued(entries: readonly LaneRunJournalEntryRecord[], runId: string, round: number, seatIndex: number): number {
  let count = 0;
  for (const { parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step === 'stop' && parsed.round === round && parsed.seatIndex === seatIndex) {
      count += 1;
    }
  }
  return count;
}

/** What the journal says about receiving one collected head. A park starts the count of the answers again. */
export interface LaneRunReceiveFact {
  /** Receive intents for this attempt and head: the next one's retry ordinal. */
  readonly issued: number;
  /** The refusal the next pass parks on. */
  readonly refusal: LaneReceiveRefusal | null;
  readonly unknowns: number;
}

export function laneRunReceiveFact(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptOrdinal: number, head12: string,
): LaneRunReceiveFact {
  let issued = 0;
  let refusal: LaneReceiveRefusal | null = null;
  let unknowns = 0;
  for (const entry of entries) {
    if (entry.runId !== runId) {
      continue;
    }
    if (entry.kind === 'conduct' && entry.state === 'parked') {
      refusal = null;
      unknowns = 0;
      continue;
    }
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (parsed?.kind !== 'step' || parsed.step !== 'receive' || parsed.attemptOrdinal !== attemptOrdinal || parsed.head12 !== head12) {
      continue;
    }
    if (entry.kind === 'intent') {
      issued += 1;
    } else if (entry.reasonCode === 'receive-refused') {
      refusal = LANE_RECEIVE_REFUSALS.find((known) => known === entry.detail) ?? 'other';
    } else if (entry.reasonCode === 'receive-unknown') {
      unknowns += 1;
    }
  }
  return { issued, refusal, unknowns };
}

/** CB42: the detail of a `stop-timeout` result for a fix seat ended at the no-progress cap. */
export const SEAT_NO_PROGRESS_DETAIL = 'seat-no-progress' as const;

/**
 * CB42: the seat indexes of `round` whose fix attempt made no progress: a `stop-timeout` stop
 * result with the `seat-no-progress` detail. A seat in this set is skipped for the rest of the
 * round, so the round falls through to a seat that has not no-op'd on this finding. Ascending,
 * without duplicates.
 */
export function laneRunNoProgressSeatIndexes(entries: readonly LaneRunJournalEntryRecord[], runId: string, round: number): number[] {
  const found = new Set<number>();
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step === 'stop' && parsed.round === round && entry.key !== null) {
      const result = finalResultOf(entries, entry.key);
      if (result !== null && result.reasonCode === 'stop-timeout' && result.detail === SEAT_NO_PROGRESS_DETAIL) {
        found.add(parsed.seatIndex);
      }
    }
  }
  return [...found].sort((left, right) => left - right);
}

/** The digits of a commit id a stop records: a whole SHA-1 id, or the start of a SHA-256 one, which does not fit the token. */
const STOPPED_HEAD_DIGITS = 40;
const SEAT_HEAD_ADVANCED_PATTERN = /^head-advanced-([0-9a-f]{40})$/;

/** The detail of a `stop-timeout` result whose stopped seat left the new commit `head` (a full id) on a clean worktree. */
export function seatHeadAdvancedDetail(head: string): string {
  return `head-advanced-${head.slice(0, STOPPED_HEAD_DIGITS)}`;
}

/** True when the full commit id `head` is the one a stop recorded as `stoppedHead`. */
export function isStoppedHead(head: string, stoppedHead: string): boolean {
  return head.slice(0, STOPPED_HEAD_DIGITS) === stoppedHead;
}

/**
 * The commit the attempt's own `stop-timeout` recorded (`head-advanced-<commit id>`), as the first 40 digits
 * of its id, else null. Compare it with `isStoppedHead`. The stop key names only a round and a seat, which a later attempt of the run can share, so a stop
 * counts for the attempt the last prepare or dispatch intent before it placed there.
 */
export function laneRunStoppedHead(entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptId: string): string | null {
  let placed: { readonly round: number; readonly seatIndex: number } | null = null;
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step === 'prepare' || parsed.step === 'dispatch') {
      placed = entry.mintedId === attemptId ? parsed : null;
    } else if (parsed.step === 'stop' && placed?.round === parsed.round && placed.seatIndex === parsed.seatIndex && entry.key !== null) {
      const result = finalResultOf(entries, entry.key);
      const head = result?.reasonCode === 'stop-timeout' ? SEAT_HEAD_ADVANCED_PATTERN.exec(result.detail ?? '')?.[1] : undefined;
      if (head !== undefined) {
        return head;
      }
    }
  }
  return null;
}

/** True when a stop of (round, seat) has a final result with reason code 'stop-timeout'. */
export function laneRunTimedOut(entries: readonly LaneRunJournalEntryRecord[], runId: string, round: number, seatIndex: number): boolean {
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step === 'stop' && parsed.round === round && parsed.seatIndex === seatIndex && entry.key !== null) {
      const result = finalResultOf(entries, entry.key);
      if (result !== null && result.reasonCode === 'stop-timeout') {
        return true;
      }
    }
  }
  return false;
}

/** The gate intent at head12 with the highest round, then the highest retry (no retry = run 0), or null. */
function highestRetryGateIntent(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, head12: string,
): { readonly key: string; readonly round: number; readonly retry: number } | null {
  let latest: { readonly key: string; readonly round: number; readonly retry: number } | null = null;
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step !== 'gate' || parsed.head12 !== head12 || entry.key === null) {
      continue;
    }
    const retry = parsed.retry ?? 0;
    if (latest === null || parsed.round > latest.round || (parsed.round === latest.round && retry > latest.retry)) {
      latest = { key: entry.key, round: parsed.round, retry };
    }
  }
  return latest;
}

/**
 * Gate at head12: the gate intent with the HIGHEST retry (no retry = run 0)
 * decides — its final 'gate-passed' → passed, 'gate-failed' → failed,
 * 'gate-congested' → congested, any other final → unknown; that intent without
 * a final → pending; none → none. A later run's outcome overrides an earlier
 * one, so a congested run never hides a later run's pass or fail (KF-30c2).
 */
export function laneRunGateFact(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, head12: string | null,
): 'none' | 'pending' | 'passed' | 'failed' | 'unknown' | 'congested' {
  if (head12 === null) {
    return 'none';
  }
  const decided = highestRetryGateIntent(entries, runId, head12);
  if (decided === null) {
    return 'none';
  }
  const result = finalResultOf(entries, decided.key);
  if (result === null) {
    return 'pending';
  }
  if (result.reasonCode === 'gate-passed') {
    return 'passed';
  }
  if (result.reasonCode === 'gate-failed') {
    return 'failed';
  }
  if (result.reasonCode === 'gate-congested') {
    return 'congested';
  }
  return 'unknown';
}

/**
 * The congested gate run at head12 (KF-30c2): the highest-retry gate intent
 * whose final result is `gate-congested`, with that run's retry and the
 * result's `recordedAtIso`; null when the latest gate result is not a
 * congestion (or there is no gate intent at the head).
 */
export function laneRunGateCongestion(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, head12: string | null,
): { readonly retry: number; readonly atIso: string } | null {
  if (head12 === null) {
    return null;
  }
  const latest = highestRetryGateIntent(entries, runId, head12);
  if (latest === null) {
    return null;
  }
  const result = finalResultOf(entries, latest.key);
  if (result === null || result.reasonCode !== 'gate-congested') {
    return null;
  }
  return { retry: latest.retry, atIso: result.recordedAtIso };
}

/**
 * The unknown gate run at head12 (GU1): the highest-retry gate intent whose
 * final result is neither a pass, fail nor congestion, with that run's retry
 * and whether an operator abandoned it (`intent-abandoned-by-operator`). Null
 * when there is no such run; an ambiguous-only `gate-unknown` stays null here.
 */
export function laneRunGateUnknown(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, head12: string | null,
): { readonly retry: number; readonly operatorAbandoned: boolean; readonly refused?: true; readonly gitFolderChanged?: true } | null {
  if (head12 === null) {
    return null;
  }
  const latest = highestRetryGateIntent(entries, runId, head12);
  if (latest === null) {
    return null;
  }
  const result = finalResultOf(entries, latest.key);
  if (result === null) {
    return null;
  }
  if (
    result.reasonCode === 'gate-passed' || result.reasonCode === 'gate-failed' ||
    result.reasonCode === 'gate-congested'
  ) {
    return null;
  }
  // GC2: a refused run (`gate-run-refused`) is flagged so the decider parks it
  // instead of minting a retry (it never counts as an unknown read).
  if (result.reasonCode === 'gate-run-refused') {
    // An operator resume recorded after the refusal grants one more gate run
    // (as an abandoned unknown does); until then the refusal parks the run.
    const resumed = entries.slice(entries.indexOf(result) + 1).some(
      (entry) => entry.kind === 'result' && entry.reasonCode === 'resumed',
    );
    return resumed
      ? { retry: latest.retry, operatorAbandoned: true }
      : { retry: latest.retry, operatorAbandoned: false, refused: true, ...(isGitFolderChangeDetail(result.detail) ? { gitFolderChanged: true } : {}) };
  }
  return { retry: latest.retry, operatorAbandoned: result.reasonCode === LANE_RUN_INTENT_ABANDONED_REASON_CODE };
}

/**
 * CB49: the retry ordinal a `push` may take at `head12` in `round`. Non-null only when the push intent with the
 * highest retry there was closed by an operator (`intent-abandoned-by-operator`, the resume of an ambiguous or
 * uncertain push park); any other final result keeps the key spent. The caller's PR read (the PR still shows another
 * head) is the proof the push did not land. Null once `/retry1` exists: exactly one retry.
 */
export function laneRunPushRetry(
  entries: readonly LaneRunJournalEntryRecord[], runId: string, round: number, head12: string | null,
): number | null {
  if (head12 === null) {
    return null;
  }
  let latest: { readonly key: string; readonly retry: number } | null = null;
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step !== 'push' || parsed.round !== round || parsed.head12 !== head12 || entry.key === null) {
      continue;
    }
    const retry = parsed.retry ?? 0;
    if (latest === null || retry > latest.retry) {
      latest = { key: entry.key, retry };
    }
  }
  // Exactly one retry: after `/retry1` the key family is spent for good.
  if (latest === null || latest.retry !== 0) {
    return null;
  }
  const result = finalResultOf(entries, latest.key);
  return result !== null && result.reasonCode === LANE_RUN_INTENT_ABANDONED_REASON_CODE ? 1 : null;
}

/** GU2: the bounded operator-driven gate retry a resume of a run parked from `gating` may mint. */
export type GateFailedRetryPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'mint'; readonly key: string; readonly retry: number; readonly head12: string; readonly seatIndex: number }
  | { readonly kind: 'cap-reached'; readonly failedRetries: number; readonly next: number };

/** The fixed count of prior `gate-failed` retries past which no further retry is minted. */
const GATE_RETRY_FAILED_CAP = 3;
/** The enormous-length guard: more entries than this is refused without iterating. */
const GATE_RETRY_MAX_ENTRIES = 100_000;

const GATE_RETRY_NONE: GateFailedRetryPlan = { kind: 'none' };

/** The entry fields the planner reads, snapshotted through own descriptors so no getter ever runs. */
interface GateRetryEntrySnapshot {
  readonly kind: unknown;
  readonly key: unknown;
  readonly runId: unknown;
  readonly outcome: unknown;
  readonly reasonCode: unknown;
  readonly state: unknown;
}

/**
 * A plain-data snapshot of one journal entry's planner fields, or a refusal.
 * `refused` marks an entry that is not a plain object (skipped). `polluted`
 * marks an entry with a prototype-polluting own key or an accessor (get or set)
 * among the read fields — no getter is ever run — which refuses the whole
 * planner input. Cost: O(1) per entry, six descriptor reads. A proxy that
 * lies consistently in every trap is an accepted residual.
 */
function snapshotGateRetryEntry(source: unknown): { readonly status: 'ok'; readonly snapshot: GateRetryEntrySnapshot } | { readonly status: 'refused' } | { readonly status: 'polluted' } {
  if (typeof source !== 'object' || source === null) {
    return REFUSED_GATE_RETRY_ENTRY;
  }
  const proto = Object.getPrototypeOf(source);
  if (proto !== Object.prototype && proto !== null) {
    return REFUSED_GATE_RETRY_ENTRY;
  }
  // A prototype-polluting own key marks the entry hostile: the planner must refuse it.
  if (Object.getOwnPropertyDescriptor(source, '__proto__') !== undefined) {
    return { status: 'polluted' };
  }
  const values: unknown[] = [];
  for (const field of GATE_RETRY_ENTRY_FIELDS) {
    // Each descriptor is read once; an accessor (get or set) is hostile.
    const descriptor = Object.getOwnPropertyDescriptor(source, field);
    if (descriptor === undefined) {
      values.push(undefined);
    } else if (!('value' in descriptor)) {
      return { status: 'polluted' };
    } else {
      values.push(descriptor.value);
    }
  }
  const [kind, key, runId, outcome, reasonCode, state] = values;
  return {
    status: 'ok',
    snapshot: {
      kind, key, runId, outcome, reasonCode, state,
    },
  };
}

const GATE_RETRY_ENTRY_FIELDS = ['kind', 'key', 'runId', 'outcome', 'reasonCode', 'state'] as const;

const REFUSED_GATE_RETRY_ENTRY = { status: 'refused' } as const;

/** The snapshot's final result for the key in the given run (non-ambiguous outcome), or null. O(N) per call over the snapshots. */
function finalSnapshotResultOf(
  snapshots: readonly (GateRetryEntrySnapshot | null)[], runId: string, key: string,
): GateRetryEntrySnapshot | null {
  for (const snapshot of snapshots) {
    if (
      snapshot !== null && snapshot.kind === 'result' && snapshot.runId === runId &&
      snapshot.key === key && !isNonFinalLaneRunOutcome(snapshot.outcome)
    ) {
      return snapshot;
    }
  }
  return null;
}

interface GateRetryIntentInfo {
  readonly key: string;
  readonly head12: string | null;
  readonly seatIndex: number;
  readonly retry: number;
}

/**
 * GU2: plan the bounded operator-driven gate retry for a run parked from
 * `gating`. Pure and hostile-input safe: never throws, never runs a getter,
 * never mutates its input.
 *
 * `entries` must be a dense `Array` of at most {@link GATE_RETRY_MAX_ENTRIES}
 * plain entries (an array hole, a non-array, an enormous length or a
 * non-iterable is refused); non-plain entries are skipped, but an accessor slot or an entry with an accessor field refuses the whole input. `runId` must match
 * LANE_RUN_ID_PATTERN and `round` an integer 0..2. Cost: a single O(N) pass
 * over `entries` (plus O(R) map lookups, R <= LANE_RUN_MAX_RETRY).
 *
 * It finds the head12 and seat of the LAST gate intent of the round, takes the
 * highest-retry gate intent at that (head12, seat), and mints
 * `<runId>/r<round>/gate/<seat>@<head12>/retry<next>` only when that intent's
 * final result is `gate-failed`. `failedRetries` counts the round's retry keys
 * at that (head12, seat) whose predecessor key's final result is `gate-failed`;
 * past {@link GATE_RETRY_FAILED_CAP} of them, or when `next` exceeds
 * {@link LANE_RUN_MAX_RETRY}, the plan is `cap-reached` and the run stays
 * parked. Anything else (a pass, a congestion, an unknown, an abandonment, a
 * pending intent, no gate intent, a null head) plans `none`.
 */
export function planGateFailedRetry(entries: unknown, runId: unknown, round: unknown): GateFailedRetryPlan {
  try {
    // Enormous-length guard before any iteration; a non-array or array-like is refused.
    if (!Array.isArray(entries) || entries.length > GATE_RETRY_MAX_ENTRIES) {
      return GATE_RETRY_NONE;
    }
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return GATE_RETRY_NONE;
    }
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > 2) {
      return GATE_RETRY_NONE;
    }
    // Dense-array check: O(N), one hasOwn per index, no hole ever read.
    for (let index = 0; index < entries.length; index += 1) {
      if (!Object.hasOwn(entries, index)) {
        return GATE_RETRY_NONE;
      }
    }
    const snapshots: (GateRetryEntrySnapshot | null)[] = new Array(entries.length);
    for (let index = 0; index < entries.length; index += 1) {
      // Read each slot through its own property descriptor (once) so a getter
      // is never invoked; an accessor or missing slot refuses the whole input,
      // never a partial list. So does a hostile entry (pollution, accessor field).
      const slot = Object.getOwnPropertyDescriptor(entries, index);
      if (slot === undefined || !('value' in slot)) {
        return GATE_RETRY_NONE;
      }
      const snapshotted = snapshotGateRetryEntry(slot.value);
      if (snapshotted.status === 'polluted') {
        return GATE_RETRY_NONE;
      }
      snapshots[index] = snapshotted.status === 'ok' ? snapshotted.snapshot : null;
    }

    // The round's gate intents, in journal order, with their parsed key parts.
    const gateIntents: GateRetryIntentInfo[] = [];
    for (const snapshot of snapshots) {
      if (snapshot === null || snapshot.kind !== 'intent' || snapshot.runId !== runId || typeof snapshot.key !== 'string') {
        continue;
      }
      const parsed = parseLaneRunKey(snapshot.key);
      if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'gate' || parsed.runId !== runId || parsed.round !== round) {
        continue;
      }
      gateIntents.push({ key: snapshot.key, head12: parsed.head12, seatIndex: parsed.seatIndex, retry: parsed.retry ?? 0 });
    }

    // The LAST gate intent of the round fixes the head and seat.
    const last = gateIntents.length === 0 ? null : gateIntents[gateIntents.length - 1] as GateRetryIntentInfo;
    if (last === null || last.head12 === null) {
      return GATE_RETRY_NONE;
    }

    // The highest-retry gate intent at that (head12, seat) decides.
    let highest: GateRetryIntentInfo | null = null;
    for (const info of gateIntents) {
      if (info.head12 === last.head12 && info.seatIndex === last.seatIndex && (highest === null || info.retry > highest.retry)) {
        highest = info;
      }
    }
    if (highest === null) {
      return GATE_RETRY_NONE;
    }

    // Only a settled `gate-failed` may be retried; a pending intent, a pass, a
    // congestion, an unknown or an abandonment never mints a retry.
    const final = finalSnapshotResultOf(snapshots, runId, highest.key);
    if (final === null || isNonFinalLaneRunOutcome(final.outcome) || final.reasonCode !== 'gate-failed') {
      return GATE_RETRY_NONE;
    }

    // Count the retries whose predecessor's final result is `gate-failed`.
    const keysByRetry = new Map<number, string>();
    for (const info of gateIntents) {
      if (info.head12 === last.head12 && info.seatIndex === last.seatIndex && !keysByRetry.has(info.retry)) {
        keysByRetry.set(info.retry, info.key);
      }
    }
    let failedRetries = 0;
    for (const retry of keysByRetry.keys()) {
      if (retry < 1) {
        continue;
      }
      const predecessorKey = keysByRetry.get(retry === 1 ? 0 : retry - 1);
      if (predecessorKey === undefined) {
        continue;
      }
      const predecessorFinal = finalSnapshotResultOf(snapshots, runId, predecessorKey);
      if (predecessorFinal !== null && !isNonFinalLaneRunOutcome(predecessorFinal.outcome) && predecessorFinal.reasonCode === 'gate-failed') {
        failedRetries += 1;
      }
    }

    const next = highest.retry + 1;
    if (failedRetries >= GATE_RETRY_FAILED_CAP || next > LANE_RUN_MAX_RETRY) {
      return { kind: 'cap-reached', failedRetries, next };
    }
    const built = buildLaneRunStepKey({
      runId,
      round,
      step: 'gate',
      seatIndex: last.seatIndex,
      attemptOrdinal: null,
      head12: last.head12,
      retry: next,
    });
    if (!built.ok) {
      return GATE_RETRY_NONE;
    }
    return { kind: 'mint', key: built.key, retry: next, head12: last.head12, seatIndex: last.seatIndex };
  } catch {
    // A lying proxy trap must never escape the planner.
    return GATE_RETRY_NONE;
  }
}

/**
 * Hostile-input-safe snapshotting shared by the GD1 gate readers: `entries`
 * must be a dense `Array` of at most {@link GATE_RETRY_MAX_ENTRIES} entries (a
 * non-array, an array-like, an enormous length, an array hole, a non-iterable
 * or an accessor slot refuses the whole input); each slot is snapshotted
 * through its own property descriptor so a getter is never invoked, a
 * prototype-polluting key or an accessor field refuses the whole input, and a
 * non-plain entry is skipped (read as `null`). Cost: O(N) one pass, one
 * descriptor read per slot per field. A proxy that lies consistently in every
 * trap is an accepted residual.
 */
function snapshotGateReaderEntries(entries: unknown): readonly (GateRetryEntrySnapshot | null)[] | null {
  try {
    if (!Array.isArray(entries) || entries.length > GATE_RETRY_MAX_ENTRIES) {
      return null;
    }
    // Dense-array check: O(N), one hasOwn per index, no hole ever read.
    for (let index = 0; index < entries.length; index += 1) {
      if (!Object.hasOwn(entries, index)) {
        return null;
      }
    }
    const snapshots: (GateRetryEntrySnapshot | null)[] = new Array(entries.length);
    for (let index = 0; index < entries.length; index += 1) {
      const slot = Object.getOwnPropertyDescriptor(entries, index);
      if (slot === undefined || !('value' in slot)) {
        return null;
      }
      const snapshotted = snapshotGateRetryEntry(slot.value);
      if (snapshotted.status === 'polluted') {
        return null;
      }
      snapshots[index] = snapshotted.status === 'ok' ? snapshotted.snapshot : null;
    }
    return snapshots;
  } catch {
    return null;
  }
}

/** The snapshot's parsed gate-intent parts at `head12`, or null when it is not one. */
function gateIntentPartsOf(
  snapshot: GateRetryEntrySnapshot, runId: string, head12: string,
): { readonly key: string; readonly round: number; readonly retry: number } | null {
  if (snapshot.kind !== 'intent' || snapshot.runId !== runId || typeof snapshot.key !== 'string') {
    return null;
  }
  const parsed = parseLaneRunKey(snapshot.key);
  if (
    parsed === null || parsed.kind !== 'step' || parsed.step !== 'gate' ||
    parsed.runId !== runId || parsed.head12 !== head12
  ) {
    return null;
  }
  return { key: snapshot.key, round: parsed.round, retry: parsed.retry ?? 0 };
}

/**
 * GD1: the round of the gate intent at `head12` with the highest round, then
 * highest retry (no retry = run 0); `null` when there is no such intent or the
 * input is hostile. Pure: never throws, never runs a getter, never mutates its
 * input. Cost: a single O(N) pass over `entries` plus O(N) key parses in the
 * worst case (a 12-hex head check bounds each parse).
 */
export function laneRunGateLatestRound(entries: unknown, runId: unknown, head12: unknown): number | null {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return null;
    }
    if (typeof head12 !== 'string' || head12 === '') {
      return null;
    }
    const snapshots = snapshotGateReaderEntries(entries);
    if (snapshots === null) {
      return null;
    }
    let latest: { readonly round: number; readonly retry: number } | null = null;
    for (const snapshot of snapshots) {
      if (snapshot === null) {
        continue;
      }
      const parts = gateIntentPartsOf(snapshot, runId, head12);
      if (parts === null) {
        continue;
      }
      if (latest === null || parts.round > latest.round || (parts.round === latest.round && parts.retry > latest.retry)) {
        latest = { round: parts.round, retry: parts.retry };
      }
    }
    return latest === null ? null : latest.round;
  } catch {
    return null;
  }
}

/**
 * GD1: the failed gate run at `head12` the decider may retry once. When the
 * gate intent at `head12` with the highest (round, retry) has a final
 * `gate-failed` result, returns that intent's `retry` (0 = run 0) and
 * `failedCount` — the count of distinct gate intents in the same
 * `(round, head12)` whose final result is `gate-failed`; otherwise `null`
 * (including a pending, passed, congested or unknown latest run, and any
 * hostile input). Cost: a single O(N) pass over `entries` that collects the
 * gate intents and indexes each key's final result, then one pass over the
 * collected intents of the highest round — O(N) overall, never a per-intent
 * rescan of the snapshots.
 */
export function laneRunGateFailed(
  entries: unknown, runId: unknown, head12: unknown,
): { readonly retry: number; readonly failedCount: number } | null {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return null;
    }
    if (typeof head12 !== 'string' || head12 === '') {
      return null;
    }
    const snapshots = snapshotGateReaderEntries(entries);
    if (snapshots === null) {
      return null;
    }
    // One pass: collect the gate intents at (runId, head12) and index each
    // key's final (non-ambiguous) result — the first such result wins, as the
    // per-key final-result reader it replaces returned.
    const intents: { readonly key: string; readonly round: number; readonly retry: number }[] = [];
    const finals = new Map<string, GateRetryEntrySnapshot>();
    for (const snapshot of snapshots) {
      if (snapshot === null) {
        continue;
      }
      const parts = gateIntentPartsOf(snapshot, runId, head12);
      if (parts !== null) {
        intents.push(parts);
      }
      if (
        snapshot.kind === 'result' && snapshot.runId === runId &&
        typeof snapshot.key === 'string' && !isNonFinalLaneRunOutcome(snapshot.outcome) &&
        !finals.has(snapshot.key)
      ) {
        finals.set(snapshot.key, snapshot);
      }
    }
    // The highest (round, retry) gate intent at head12 decides.
    let highest: { readonly key: string; readonly round: number; readonly retry: number } | null = null;
    for (const parts of intents) {
      if (
        highest === null || parts.round > highest.round ||
        (parts.round === highest.round && parts.retry > highest.retry)
      ) {
        highest = parts;
      }
    }
    if (highest === null) {
      return null;
    }
    const final = finals.get(highest.key);
    if (final === undefined || final.reasonCode !== 'gate-failed') {
      return null;
    }
    // The distinct gate intents of the same (round, head12) that failed.
    let failedCount = 0;
    const counted = new Set<string>();
    for (const parts of intents) {
      if (parts.round !== highest.round || counted.has(parts.key)) {
        continue;
      }
      counted.add(parts.key);
      const intentFinal = finals.get(parts.key);
      if (intentFinal !== undefined && intentFinal.reasonCode === 'gate-failed') {
        failedCount += 1;
      }
    }
    return { retry: highest.retry, failedCount };
  } catch {
    return null;
  }
}

/**
 * GD1: whether the run's latest `fixing` conduct entry was driven into the fix
 * round by a gate failure — `true` exactly when that entry is immediately
 * preceded (in journal order, over the run's conduct entries) by a `gating`
 * conduct entry. `false` on any invalid or hostile input, when there is no
 * `fixing` conduct entry, or when the preceding conduct state is anything
 * else. Cost: a single O(N) pass over `entries`.
 */
export function laneRunFixRoundGateDriven(entries: unknown, runId: unknown): boolean {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return false;
    }
    const snapshots = snapshotGateReaderEntries(entries);
    if (snapshots === null) {
      return false;
    }
    const states: string[] = [];
    // GAR1: the run's latest result before each conduct; a gate abandoned because a review
    // failed is a review-driven transition, never a gate-driven one.
    let lastResultReason: unknown = null;
    const reasonBefore: unknown[] = [];
    for (const snapshot of snapshots) {
      if (snapshot !== null && snapshot.kind === 'result' && snapshot.runId === runId) {
        lastResultReason = snapshot.reasonCode;
        continue;
      }
      if (
        snapshot === null || snapshot.kind !== 'conduct' || snapshot.runId !== runId ||
        typeof snapshot.state !== 'string'
      ) {
        continue;
      }
      // A parked conduct sits outside the driving sequence: the fix round was
      // resumed into, so the park's own conduct never breaks the adjacency.
      if (snapshot.state === 'parked') {
        continue;
      }
      states.push(snapshot.state);
      reasonBefore.push(lastResultReason);
    }
    const latestFixing = states.lastIndexOf('fixing');
    if (latestFixing < 1) {
      // No fixing conduct, or none that a preceding conduct could have driven.
      return false;
    }
    return states[latestFixing - 1] === 'gating' && reasonBefore[latestFixing] !== 'gate-abandoned-on-review-fail';
  } catch {
    return false;
  }
}

/**
 * R7b: whether this run's journal holds the seat-escalation marker, a conduct
 * into `fixing` whose `mode` is `escalation-seat`. The marker is written on
 * that conduct before the unpark save, so it is the one record of an
 * escalation a crash cannot lose. Another run's entries never count; a
 * non-array, a sparse or accessor-backed list (`readBoundedDenseArray`), an
 * entry that is not a plain data record (`snapshotPlainDataRecord`, which
 * never runs a getter) or a throw reads `false`, never an escalation.
 * O(N) in the entry count (at most `GATE_RETRY_MAX_ENTRIES`).
 */
export function laneRunSeatEscalated(entries: unknown, runId: unknown): boolean {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return false;
    }
    const list = readBoundedDenseArray(entries, GATE_RETRY_MAX_ENTRIES);
    if (list === null) {
      return false;
    }
    return list.array.some((slot) => {
      const entry = snapshotPlainDataRecord(slot);
      return (
        entry !== null && entry.kind === 'conduct' && entry.runId === runId && entry.state === 'fixing' &&
        entry.mode === SEAT_ESCALATION_MODE
      );
    });
  } catch {
    return false;
  }
}

const PREMERGE_HEAD12_PATTERN = /^[0-9a-f]{12}$/;

/**
 * KS7a-2: the latest final result of the run's `premerge` key at `head12`
 * (`<runId>/r<round>/premerge@<head12>`), as the merging hold reads it. A
 * final result (outcome not `ambiguous`) whose parsed key is kind `premerge`,
 * same `runId` and same `head12` maps `premerge-success` → `success`,
 * `premerge-failure` → `failure`, and `forge-refused` / `grant-refused` (or
 * any other reason code) → `refused`; the last such result wins.
 * `premerge-overtaken` → `overtaken`: the post was settled because the head
 * moved on, which is not a refusal. It sits on the old head's key, so a new
 * head reads `'none'`; the reviewed head reads `overtaken` again when a later
 * move has no carry. A null or non-12-hex head12 is `'none'`.
 */
export function laneRunPremergePost(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head12: string | null,
): 'none' | 'success' | 'failure' | 'refused' | 'overtaken' {
  if (typeof head12 !== 'string' || !PREMERGE_HEAD12_PATTERN.test(head12)) {
    return 'none';
  }
  let post: 'none' | 'success' | 'failure' | 'refused' | 'overtaken' = 'none';
  for (const entry of entries) {
    if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'premerge' || parsed.head12 !== head12) {
      continue;
    }
    if (entry.reasonCode === LANE_RUN_INTENT_ABANDONED_REASON_CODE) {
      continue;
    }
    if (entry.reasonCode === 'premerge-success') {
      post = 'success';
    } else if (entry.reasonCode === 'premerge-failure') {
      post = 'failure';
    } else if (entry.outcome === 'overtaken' && entry.reasonCode === 'premerge-overtaken') {
      post = 'overtaken';
    } else {
      post = 'refused';
    }
  }
  return post;
}

/**
 * U6: the carry journalled on this run's `premerge` intent at `toHead12` (the
 * carried head's key), or null. The first matching intent wins, and a key has
 * at most one intent, so a re-read after a crash returns the same fact and the
 * carry is recorded once per (run, carried head). Pure; never throws.
 */
export function laneRunRecordedPremergeCarry(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  toHead12: string | null,
): PremergeCarry | null {
  if (typeof toHead12 !== 'string' || !PREMERGE_HEAD12_PATTERN.test(toHead12)) {
    return null;
  }
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const carry = entry.carry;
    if (carry === null || carry === undefined) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'premerge' && parsed.head12 === toHead12 && carry.toHeadSha.slice(0, 12) === toHead12) {
      return carry;
    }
  }
  return null;
}

/** What the merge queue made of the run's enqueued head, read from the journal (KS7b). */
export type LaneRunMergeEnqueueFact = 'none' | 'merged' | 'dropped-conflict' | 'dropped-fixable' | 'held' | 'stuck';

/** The queue drop reasons that a fix round can answer: the head fails its checks or the macOS verify. */
export const LANE_RUN_MERGE_DROP_FIXABLE = ['checks', 'macos'] as const;

/** The fact of one final `merge-enqueue` result. Pure; never throws. */
function mergeEnqueueFactOfResult(entry: LaneRunJournalEntryRecord): LaneRunMergeEnqueueFact {
  if (entry.reasonCode === 'merged') {
    return 'merged';
  }
  if (entry.reasonCode === 'merge-held') {
    return 'held';
  }
  if (entry.reasonCode === 'merge-dropped' && entry.detail === 'conflict') {
    return 'dropped-conflict';
  }
  if (
    entry.reasonCode === 'merge-dropped' &&
    (LANE_RUN_MERGE_DROP_FIXABLE as readonly (string | null)[]).includes(entry.detail)
  ) {
    return 'dropped-fixable';
  }
  return 'stuck';
}

/** The last final result of one hand-off of a head to the merge queue, or null while it has none. */
type MergeEnqueueHandOffResult = LaneRunJournalEntryRecord | null;

/** The newest hand-off of one round and head: its number (0 for the first) and its final result, or null while it has none. */
interface NewestMergeEnqueueHandOff {
  readonly ordinal: number;
  readonly result: MergeEnqueueHandOffResult;
}

/**
 * KS7b: the newest hand-off of the run's `merge-enqueue` keys at (`round`, `head12`)
 * (`<runId>/r<round>/merge-enqueue@<head12>[/retry<n>]`), with its number and its final result.
 *
 * Both forms belong to the same round and head. The first hand-off has no retry number and every
 * repeated one adds `/retry<n>`, so the newest hand-off is the one with the greatest retry number,
 * and only its own final result answers for it: a result of an earlier hand-off that arrives late
 * never speaks for the newer one. A hand-off without a final result of its own has a null result,
 * so a hand-off that has just been started reads as unanswered until it has its own final result.
 *
 * Null for a moved head, another round or no hand-off at all. Pure; never throws.
 */
function newestMergeEnqueueHandOffOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
  head12: string | null,
): NewestMergeEnqueueHandOff | null {
  if (typeof head12 !== 'string' || !PREMERGE_HEAD12_PATTERN.test(head12)) {
    return null;
  }
  const handOffs = new Map<number, MergeEnqueueHandOffResult>();
  for (const entry of entries) {
    if (entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'merge-enqueue' || parsed.head12 !== head12 || parsed.round !== round) {
      continue;
    }
    const ordinal = parsed.retry ?? 0;
    if (entry.kind === 'intent') {
      // An intent that follows a result of its own key starts another hand-off under it: unanswered.
      handOffs.set(ordinal, null);
    } else if (
      entry.kind === 'result' &&
      !isNonFinalLaneRunOutcome(entry.outcome) &&
      entry.outcome !== 'overtaken'
    ) {
      handOffs.set(ordinal, entry);
    } else if (!handOffs.has(ordinal)) {
      // An ambiguous, uncertain or overtaken result answers nothing: the hand-off stays open.
      handOffs.set(ordinal, null);
    }
  }
  let newest: MergeEnqueueHandOffResult = null;
  let newestOrdinal = -1;
  for (const [ordinal, result] of handOffs) {
    if (ordinal > newestOrdinal) {
      newestOrdinal = ordinal;
      newest = result;
    }
  }
  if (newestOrdinal < 0) {
    return null;
  }
  return { ordinal: newestOrdinal, result: newest };
}

/**
 * KS7b: the newest hand-off's final result of the run's `merge-enqueue` keys at (`round`, `head12`),
 * as the merging rules read it.
 *
 * `merged` → `merged`; `merge-dropped` with detail conflict → `dropped-conflict`; `merge-dropped`
 * with detail checks or macos → `dropped-fixable`; `merge-held` → `held`; any other final result
 * (a refusal, another drop reason, an unknown detail) → `stuck`; no final result, a moved head or
 * another round → `none`. Pure; never throws.
 */
export function laneRunMergeEnqueueFact(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
  head12: string | null,
): LaneRunMergeEnqueueFact {
  const newest = newestMergeEnqueueHandOffOf(entries, runId, round, head12);
  if (newest === null || newest.result === null) {
    return 'none';
  }
  return mergeEnqueueFactOfResult(newest.result);
}

/** The number of the next hand-off of the same head, `'used-up'` when the limit is reached, or null when there is none. */
export type LaneRunMergeEnqueueRetry = number | 'used-up' | null;

/**
 * The number of the next hand-off of the run's `merge-enqueue` keys at (`round`, `head12`).
 *
 * The rule: the newest hand-off must have dropped the head for a conflict, and the run must have
 * recorded the cause of its park for that conflict after the drop. Only then is there a next
 * hand-off, and its number is the newest hand-off's number plus one; at the limit
 * (`LANE_RUN_MAX_RETRY`) the numbers are used up.
 *
 * The park is recognised by the record of its cause, not by the state `parked`: a park for another
 * reason, such as a halt of the conductor, must not start another hand-off. Every other case
 * answers `null` and never throws.
 */
export function laneRunMergeEnqueueRetryOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
  head12: string | null,
): LaneRunMergeEnqueueRetry {
  const newest = newestMergeEnqueueHandOffOf(entries, runId, round, head12);
  if (newest === null || newest.result === null || mergeEnqueueFactOfResult(newest.result) !== 'dropped-conflict') {
    return null;
  }
  const parkedSince = entries.slice(entries.indexOf(newest.result) + 1).some(
    (entry) =>
      entry.kind === 'result' &&
      entry.runId === runId &&
      entry.reasonCode === 'park-labelled' &&
      entry.detail === PR_MERGE_CONFLICT,
  );
  if (!parkedSince) {
    return null;
  }
  return newest.ordinal >= LANE_RUN_MAX_RETRY ? 'used-up' : newest.ordinal + 1;
}

/**
 * A recorded seat advance (G11a): the `next-seat-<outcome>-<index>` or
 * `next-seat-<outcome>-none` detail token of a failed turn's final result,
 * or `none` when the journal holds no such token for the round. The outcome
 * is the failure outcome the result recorded (`rate-limited`, `timeout` or
 * `provider-error`).
 */
export type LaneRunRecordedSeatAdvance =
  | { readonly kind: 'none' }
  | { readonly kind: 'seat'; readonly seatIndex: number; readonly outcome: SeatFailureOutcome }
  | { readonly kind: 'exhausted'; readonly outcome: SeatFailureOutcome | null };

/** The failure outcomes a recorded advance may name. */
const SEAT_ADVANCE_OUTCOMES: readonly SeatFailureOutcome[] = ['rate-limited', 'timeout', 'provider-error'];

/** Parse a recorded advance's detail token; anything else reads `none`. */
function parseSeatAdvanceDetail(detail: string | null): LaneRunRecordedSeatAdvance {
  if (detail === null || !detail.startsWith('next-seat-')) {
    return { kind: 'none' };
  }
  const rest = detail.slice('next-seat-'.length);
  if (rest === 'none') {
    return { kind: 'exhausted', outcome: null };
  }
  for (const outcome of SEAT_ADVANCE_OUTCOMES) {
    if (!rest.startsWith(outcome + '-')) {
      continue;
    }
    const tail = rest.slice(outcome.length + 1);
    if (tail === 'none') {
      return { kind: 'exhausted', outcome };
    }
    if (/^[0-9]+$/.test(tail)) {
      return { kind: 'seat', seatIndex: Number(tail), outcome };
    }
  }
  return { kind: 'none' };
}

/**
 * The latest unconsumed recorded seat advance for `round` (G11a): the LAST
 * final `refused` result of a step key at that round whose detail is a
 * `next-seat-` token, cleared once a later `dispatch` or `stop` completes at
 * that round (the chosen seat started or ended, so the advance was spent).
 * A run id that is not a run id, or no unconsumed token, reads `none`.
 */
export function laneRunRecordedSeatAdvance(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
): LaneRunRecordedSeatAdvance {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return { kind: 'none' };
  }
  let latest: LaneRunRecordedSeatAdvance = { kind: 'none' };
  for (const entry of entries) {
    // CB53: a resume of a fix round clears an exhausted advance, so the resumed round selects again.
    if (round >= 1 && latest.kind === 'exhausted' && entry.kind === 'intent' && entry.runId === runId && entry.key !== null) {
      if (parseLaneRunKey(entry.key)?.kind === 'resume') {
        latest = { kind: 'none' };
        continue;
      }
    }
    if (entry.kind !== 'result' || entry.runId !== runId) {
      continue;
    }
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId || parsed.round !== round) {
      continue;
    }
    if (entry.outcome === 'completed' && (parsed.step === 'dispatch' || parsed.step === 'stop')) {
      latest = { kind: 'none' };
      continue;
    }
    if (entry.outcome !== 'refused') {
      continue;
    }
    const advance = parseSeatAdvanceDetail(entry.detail);
    if (advance.kind !== 'none') {
      latest = advance;
    }
  }
  return latest;
}

/** The step of the run's latest final step-key result when its outcome is 'refused' and its round is `round`; else null. */export function laneRunRefusedStep(entries: readonly LaneRunJournalEntryRecord[], runId: string, round: number): LaneRunKeyStep | null {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  let latest: LaneRunJournalEntryRecord | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    latest = entry;
  }
  if (latest === null || latest.key === null || latest.outcome !== 'refused') {
    return null;
  }
  const parsed = parseLaneRunKey(latest.key);
  if (parsed === null || parsed.kind !== 'step' || parsed.round !== round) {
    return null;
  }
  return parsed.step;
}

const NORMALIZED_COLLECT_REFUSAL_REASON_CODES: readonly string[] = [
  'edit-only-diff-findings',
  'edits-outside-owned-paths',
  'staged-content-findings',
];

/**
 * True when the run's latest final step-key result is a `collect` refusal at `round` whose reason code
 * says the commit refusal normalized the worktree (SN1, CB8). The reason alone proves nothing about the
 * worktree; the decider also needs a live clean-worktree fact. Pure; never throws.
 */
export function laneRunCollectRefusalNormalized(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
): boolean {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || !Number.isSafeInteger(round) || round < 0) {
      return false;
    }
    let latest: LaneRunJournalEntryRecord | null = null;
    for (const entry of entries) {
      if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
        continue;
      }
      const parsed = parseLaneRunKey(entry.key);
      if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
        continue;
      }
      latest = entry;
    }
    if (latest === null || latest.key === null || latest.outcome !== 'refused') {
      return false;
    }
    const parsed = parseLaneRunKey(latest.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.round !== round || parsed.step !== 'collect') {
      return false;
    }
    return typeof latest.reasonCode === 'string' && NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(latest.reasonCode);
  } catch {
    return false;
  }
}

/**
 * True when the latest final `collect` result of one attempt (its round, seat and, when both carry one,
 * attempt ordinal) is a refusal whose reason code says the commit refusal normalized the worktree. Unlike
 * `laneRunCollectRefusalNormalized` it stays true after later steps (such as the next round's prepare)
 * were journalled. Pure; never throws.
 */
export function laneRunAttemptCollectRefusalNormalized(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  attemptId: string,
): boolean {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return false;
    }
    if (typeof attemptId !== 'string' || attemptId.length === 0 || !Array.isArray(entries)) {
      return false;
    }
    let placement: { readonly round: number; readonly seatIndex: number; readonly attemptOrdinal: number | null } | null = null;
    for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
      if (entry.mintedId === attemptId && (parsed.step === 'prepare' || parsed.step === 'dispatch')) {
        placement = { round: parsed.round, seatIndex: parsed.seatIndex, attemptOrdinal: parsed.attemptOrdinal };
      }
    }
    if (placement === null) {
      return false;
    }
    let latest: LaneRunJournalEntryRecord | null = null;
    for (const entry of entries) {
      if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
        continue;
      }
      const parsed = parseLaneRunKey(entry.key);
      if (
        parsed === null || parsed.kind !== 'step' || parsed.runId !== runId || parsed.step !== 'collect' ||
        parsed.round !== placement.round || parsed.seatIndex !== placement.seatIndex
      ) {
        continue;
      }
      if (placement.attemptOrdinal !== null && parsed.attemptOrdinal !== null && parsed.attemptOrdinal !== placement.attemptOrdinal) {
        continue;
      }
      latest = entry;
    }
    return latest !== null && latest.outcome === 'refused' && typeof latest.reasonCode === 'string' &&
      NORMALIZED_COLLECT_REFUSAL_REASON_CODES.includes(latest.reasonCode);
  } catch {
    return false;
  }
}

/**
 * True when the run's latest final `prepare` step-key result at `round` is a refusal. A refused fix-round
 * prepare leaves no attempt at that round, so the round-keyed `laneRunRefusedStep` read cannot see it
 * while the prior attempt is still `ended`. Pure; never throws.
 */
export function laneRunPrepareRefusedAtRound(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
): boolean {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || !Number.isSafeInteger(round) || round < 0) {
      return false;
    }
    let latest: LaneRunJournalEntryRecord | null = null;
    for (const entry of entries) {
      if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
        continue;
      }
      const parsed = parseLaneRunKey(entry.key);
      if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId || parsed.round !== round || parsed.step !== 'prepare') {
        continue;
      }
      latest = entry;
    }
    return latest !== null && latest.outcome === 'refused';
  } catch {
    return false;
  }
}

/**
 * GB4: true when this run has a final `ci` result with reason `ci-failed`
 * at `head12` in `round` — the CI failure is already journalled and only the
 * transition to `fixing` is left. Pure; never throws.
 */
export function laneRunCiFailureRecorded(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
  head12: string | null,
): boolean {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || head12 === null) {
    return false;
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.runId !== runId) {
      continue;
    }
    if (parsed.step === 'ci' && entry.reasonCode === 'ci-failed' && parsed.round === round && parsed.head12 === head12) {
      return true;
    }
  }
  return false;
}

/**
 * CB41: how many CI-fix rounds the run has used: the distinct `ci` keys at the run's last review round
 * (`limit`) or above whose final result is `ci-failed`. A CI failure with a review round left is keyed below it
 * and never counts. Bounded by the journal read; a malformed run id reads 0.
 */
export function laneRunCiFixRoundsUsed(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  limit: number = LANE_RUN_MAX_ROUND,
): number {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return 0;
  }
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'result' || isNonFinalLaneRunOutcome(entry.outcome) || entry.key === null || entry.runId !== runId) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (
      parsed !== null && parsed.kind === 'step' && parsed.runId === runId && parsed.step === 'ci' &&
      entry.reasonCode === 'ci-failed' && parsed.round >= limit
    ) {
      keys.add(entry.key);
    }
  }
  return keys.size;
}

/** When the run entered `watching-ci`, if that is the state its latest conduct entry names; else null. */
export function laneRunCiWatchedSinceIso(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let since: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.runId === runId) {
      since = entry.state === 'watching-ci' ? entry.recordedAtIso : null;
    }
  }
  return since;
}

/** The dispatch intent time of an attempt (its recordedAtIso), or null. */
export function laneRunDispatchedAtIso(entries: readonly LaneRunJournalEntryRecord[], runId: string, attemptId: string): string | null {
  for (const { entry, parsed } of stepIntentsOf(entries, runId)) {
    if (parsed.step === 'dispatch' && entry.mintedId === attemptId) {
      return entry.recordedAtIso;
    }
  }
  return null;
}

/** `parked` conduct entries of the run (the park repair compares it with record.parkCount). */
export function laneRunParkedConductCount(entries: readonly LaneRunJournalEntryRecord[], runId: string): number {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state === 'parked') {
      count += 1;
    }
  }
  return count;
}

/** The operator-driven collect retry a resume of a run parked on a transient collect refusal may mint. */
export type CollectManifestRetryPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'mint'; readonly key: string; readonly retry: number };

const COLLECT_RETRY_NONE: CollectManifestRetryPlan = { kind: 'none' };

/** The detail token of a collect refusal whose frozen manifest could not be read. */
const COLLECT_MANIFEST_UNREADABLE_DETAIL = 'manifest-unreadable';

/** The detail token of a collect refusal whose head does not contain the head the run has published. */
export const PUBLISHED_HEAD_REPLACED_DETAIL = 'published-head-replaced';

/** The collect refusals another collection can cure: the manifest is readable again, or the branch was put right. */
const COLLECT_RETRY_DETAILS: ReadonlySet<unknown> = new Set([
  COLLECT_MANIFEST_UNREADABLE_DETAIL, PUBLISHED_HEAD_REPLACED_DETAIL, OWN_LANE_NOT_REBUILT,
]);

const COLLECT_RETRY_SNAPSHOT_LIMITS = {
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 4096,
  maxNodes: 65536,
  maxStringLength: 4096,
} as const;

function snapshotField(entry: unknown, field: string): unknown {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  return (entry as Record<string, unknown>)[field];
}

/**
 * Plan the retry a resume mints when the run's latest collect of `round`
 * refused only because the frozen manifest could not be read (a throwing or
 * null read, journaled with detail `manifest-unreadable`), or because its head
 * did not contain the published one (`published-head-replaced`). It mints the same
 * round, seat and attempt ordinal under the next `/retry<n>` so the next
 * advance reconciles it and reads the manifest again. A digest mismatch, a
 * null detail, a legacy key without an attempt ordinal, retry 9, an existing
 * unread retry intent, another run's entries and any hostile input plan
 * `none`. Never throws; `entries` is read once through `snapshotPlainData`
 * (a journal over 4096 entries is refused and replays as today).
 */
export function planCollectManifestRetry(
  entries: unknown, runId: unknown, round: unknown, isProxy: unknown,
): CollectManifestRetryPlan {
  try {
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
      return COLLECT_RETRY_NONE;
    }
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > 2) {
      return COLLECT_RETRY_NONE;
    }
    const snapshot = snapshotPlainData(entries, isProxy as Parameters<typeof snapshotPlainData>[1], COLLECT_RETRY_SNAPSHOT_LIMITS);
    if (!snapshot.ok || !Array.isArray(snapshot.value)) {
      return COLLECT_RETRY_NONE;
    }
    const list = snapshot.value as readonly unknown[];
    const intents = collectIntentsOf(list, runId, round);
    const last = intents[intents.length - 1];
    if (last === undefined || last.kind !== 'step' || last.attemptOrdinal === null) {
      return COLLECT_RETRY_NONE;
    }
    const lastKey = buildLaneRunStepKey({
      runId, round, step: 'collect', seatIndex: last.seatIndex, attemptOrdinal: last.attemptOrdinal, head12: null, retry: last.retry,
    });
    if (!lastKey.ok || !collectResultAllowsRetry(list, runId, lastKey.key)) {
      return COLLECT_RETRY_NONE;
    }
    const next = (last.retry ?? 0) + 1;
    if (next < 1 || next > LANE_RUN_MAX_RETRY) {
      return COLLECT_RETRY_NONE;
    }
    if (intents.some((parsed) =>
      parsed.kind === 'step' && parsed.seatIndex === last.seatIndex && parsed.attemptOrdinal === last.attemptOrdinal && (parsed.retry ?? 0) === next)) {
      return COLLECT_RETRY_NONE;
    }
    const built = buildLaneRunStepKey({
      runId, round, step: 'collect', seatIndex: last.seatIndex, attemptOrdinal: last.attemptOrdinal, head12: null, retry: next,
    });
    return built.ok ? { kind: 'mint', key: built.key, retry: next } : COLLECT_RETRY_NONE;
  } catch {
    return COLLECT_RETRY_NONE;
  }
}

/** The run's collect intents of `round`, in journal order, parsed. */
function collectIntentsOf(list: readonly unknown[], runId: string, round: number): ParsedLaneRunKey[] {
  const intents: ParsedLaneRunKey[] = [];
  for (const entry of list) {
    if (snapshotField(entry, 'kind') !== 'intent' || snapshotField(entry, 'runId') !== runId) {
      continue;
    }
    const key = snapshotField(entry, 'key');
    const parsed = typeof key === 'string' ? parseLaneRunKey(key) : null;
    if (parsed !== null && parsed.kind === 'step' && parsed.runId === runId && parsed.round === round && parsed.step === 'collect') {
      intents.push(parsed);
    }
  }
  return intents;
}

/**
 * Whether the last final result of the collect key `key` lets a resume retry it:
 * a refusal of `COLLECT_RETRY_DETAILS`, or (CB26) an intent the operator's
 * resume abandoned (an ambiguous collect, safe to repeat).
 */
function collectResultAllowsRetry(list: readonly unknown[], runId: string, key: string): boolean {
  let result: unknown = null;
  for (const entry of list) {
    if (
      snapshotField(entry, 'kind') === 'result' && snapshotField(entry, 'runId') === runId &&
      snapshotField(entry, 'key') === key && !isNonFinalLaneRunOutcome(snapshotField(entry, 'outcome') as LaneRunJournalOutcome)
    ) {
      result = entry;
    }
  }
  if (result === null) {
    return false;
  }
  if (snapshotField(result, 'outcome') === 'overtaken') {
    return snapshotField(result, 'reasonCode') === LANE_RUN_INTENT_ABANDONED_REASON_CODE;
  }
  return snapshotField(result, 'outcome') === 'refused' &&
    snapshotField(result, 'reasonCode') === 'collect-refused' &&
    COLLECT_RETRY_DETAILS.has(snapshotField(result, 'detail'));
}

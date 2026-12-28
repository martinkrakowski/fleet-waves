// Implemented for migration step 2 — reconcile before retry, collection or release.
/**
 * ReconcileAttemptUseCase: compare durable action intent with the matching
 * runner session before any retry, collection or reservation release. Only a
 * reachable runner, an ended worker command and a matching completion receipt
 * establish the end; unknown stays unknown, never becomes ended and never
 * frees capacity.
 */

import { isSafeSshHost, isValidHostName } from '@fleet/shared';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  RunnerKind,
} from '../../domain/execution-records.js';
import { readAgyGuardChecks, type AgyGuardCheckRecord } from '../../domain/agy-guard-check.js';
import { AGY_LANE_JOB_REASON_MAX, agyLaneJobId } from '../../domain/agy-lane-job.js';
import { readAgyRunUsage } from '../../domain/execution-record-readers.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { classifyRunnerRefusal } from '../../domain/seat-selection.js';
import { STOP_REASONS, type StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';
import type {
  ReconcileAttemptPort,
  ReconcileAttemptRequest,
  ReconcileAttemptResult,
} from '../ports/in/ReconcileAttemptPort.in-port.js';
import {
  AttemptRevisionConflictError,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type {
  ExecutionRunnerPort,
  RunnerSessionStatus,
  RunnerSessionStatusWithSettledStart,
  StartRunnerSessionResult,
  WorktreeRunState,
} from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
import { withStartUsage } from './DispatchAttemptUseCase.use-case.js';
import {
  recordAttemptUsageBestEffort,
  type AttemptUsageRecordingDeps,
} from './record-attempt-usage.js';

export interface ReconcileAttemptDependencies
  extends Omit<AttemptUsageRecordingDeps, 'usageLog'> {
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: ExecutionJournalPort;
  readonly runner: ExecutionRunnerPort;
  /**
   * Optional (H9b1). When given, an attempt whose recorded host changed or
   * was removed refuses, naming the recorded host, before any state change.
   * Without it the behaviour is unchanged.
   */
  readonly runnerForAttempt?: RunnerForAttemptPort;
  /**
   * Optional. Reads the result of exactly this attempt's own dispatch when
   * that dispatch's own answer never arrived: the reader is asked only for an
   * attempt without a session that is `dispatching`, or `reconciling` with an
   * uncertain dispatch. It answers `null` when it has no result for the
   * attempt, and a reader that throws counts as no result. Without it every
   * answer, record and journal entry stays as it is.
   */
  readonly readLateStart?: (attempt: AttemptRecord) => Promise<StartRunnerSessionResult | null>;
}

type JournalEntryDraft = Omit<ActionJournalEntryRecord, 'id'>;

/**
 * UN2: whether the attempt's history holds a `dispatch` entry with
 * `status: 'uncertain'` and no session id — a start whose runner call was made
 * and timed out or crashed before any session id came back. Cost bound: one
 * `listJournalEntriesForAttempt` read, an O(1) dense-array gate on the
 * history, and one linear walk whose entries are each snapshotted in O(K) over
 * their own keys. The history is untrusted: a non-array, an oversized list, a
 * hole, a Proxy, a getter-backed entry or a throwing reflection refuses the
 * whole read (it cannot establish what the history holds), which answers
 * false and keeps the pre-UN2 behaviour (an idle session-less `reconciling`
 * attempt is cancelled) instead of inventing an uncertain start that may not
 * exist.
 */
const JOURNAL_HISTORY_MAX = 256;

/**
 * The attempt's journal history as plain snapshots, or `null` when the history
 * cannot be read safely: a failed listing, a non-array, an oversized list, a
 * hole, a Proxy, a getter-backed entry or a throwing reflection leaves the
 * caller unable to establish what the history holds, and the caller refuses
 * rather than guessing. Cost bound: one `listJournalEntriesForAttempt` read,
 * an O(1) dense-array gate, and one linear walk whose entries are each
 * snapshotted in O(K) over their own keys.
 */
async function snapshotAttemptHistory(
  journal: ExecutionJournalPort,
  attemptId: string,
): Promise<Record<string, unknown>[] | null> {
  let rawHistory: unknown;
  try {
    rawHistory = await journal.listJournalEntriesForAttempt(attemptId);
  } catch {
    return null;
  }
  const history = readBoundedDenseArray(rawHistory, JOURNAL_HISTORY_MAX);
  if (history === null) {
    return null;
  }
  const snapshots: Record<string, unknown>[] = [];
  for (const rawEntry of history.array) {
    let entry: Record<string, unknown> | null;
    try {
      entry = snapshotPlainDataRecord(rawEntry);
    } catch {
      return null;
    }
    if (entry === null) {
      return null;
    }
    snapshots.push(entry);
  }
  return snapshots;
}

async function journalHasUncertainSessionlessDispatch(
  journal: ExecutionJournalPort,
  attemptId: string,
): Promise<boolean> {
  const snapshots = await snapshotAttemptHistory(journal, attemptId);
  if (snapshots === null) {
    return false;
  }
  return snapshots.some(
    (entry) =>
      entry['action'] === 'dispatch' && entry['status'] === 'uncertain' && entry['sessionId'] === null,
  );
}

/** A control code unit: no runner record carries one in its text fields. */
const CONTROL_CODE_UNIT = /\p{Cc}/u;

/** True when the value names one of the two declared runner kinds. */
function isRunnerKind(value: unknown): value is RunnerKind {
  return value === 'opencode' || value === 'agy';
}

/** True when the value is text of 1..`max` code units with no control code unit. */
function isRunnerText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL_CODE_UNIT.test(value);
}

/** True when the value is such text or explicitly null. */
function isNullableRunnerText(value: unknown, max: number): value is string | null {
  return value === null || isRunnerText(value, max);
}

/** True when the value is a null port or an integer port in 1..65535. */
function isRunnerRemotePort(value: unknown): value is number | null {
  if (value === null) {
    return true;
  }
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535 &&
    !Object.is(value, -0)
  );
}

/** True when the value is an ssh destination a runner may be dialled at. */
function isRunnerSshHost(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && isSafeSshHost(value);
}

/** True when the value is an installation host name. */
function isRunnerHostName(value: unknown): value is string {
  return typeof value === 'string' && isValidHostName(value);
}

/**
 * The runner record of a late answer, or `null` when the block is not one: an
 * array, a missing or wrong-typed field, an unknown kind, a port outside
 * 1..65535 or a host that is no ssh destination. A malformed block is never
 * stored on an attempt; the whole answer then counts as no result. A further
 * field is ignored.
 */
function lateStartRunner(value: unknown): AttemptRunnerRecord | null {
  const snap = snapshotPlainDataRecord(value);
  if (snap === null) {
    return null;
  }
  const kind = snap['kind'];
  if (!isRunnerKind(kind)) {
    return null;
  }
  const remotePort = snap['remotePort'];
  if (!isRunnerRemotePort(remotePort)) {
    return null;
  }
  const host = snap['host'];
  if (host !== null && !isRunnerSshHost(host)) {
    return null;
  }
  const agent = snap['agent'];
  const model = snap['model'];
  const variant = snap['variant'];
  if (
    !isNullableRunnerText(agent, 200) ||
    !isNullableRunnerText(model, 200) ||
    !isNullableRunnerText(variant, 200)
  ) {
    return null;
  }
  const hostName = snap['hostName'];
  if (hostName !== undefined && hostName !== null && !isRunnerHostName(hostName)) {
    return null;
  }
  const useFreeSeats = snap['useFreeSeats'];
  if (useFreeSeats !== undefined && typeof useFreeSeats !== 'boolean') {
    return null;
  }
  return {
    kind,
    remotePort,
    host,
    ...(hostName === undefined ? {} : { hostName }),
    agent,
    model,
    variant,
    ...(useFreeSeats === undefined ? {} : { useFreeSeats }),
  };
}

/**
 * The reader's answer as a typed start result, or `null` when the answer is
 * not one: a missing or wrong-typed field, a start without a session id, a
 * runner block that is not a runner record, or a stop reason that is not one.
 * Malformed usage alone never costs the start: it is read as a stored attempt's
 * is, so a bad number is `null` and a block that is no record is absent. The
 * reader decodes and bounds the answer at its own boundary, so it is plain data
 * here. Further fields are ignored, and a refusal is always a typed `null`,
 * never a named error.
 */
function lateStartAnswer(value: unknown): StartRunnerSessionResult | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const answer = value as {
    readonly outcome?: unknown;
    readonly sessionId?: unknown;
    readonly reason?: unknown;
    readonly reasonClass?: unknown;
    readonly runner?: unknown;
    readonly usage?: unknown;
  };
  if (answer.outcome === 'started') {
    const sessionId = answer.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return null;
    }
    const usage = readAgyRunUsage(answer.usage);
    const started = { outcome: 'started' as const, sessionId, ...(usage === undefined ? {} : { usage }) };
    if (answer.runner === undefined) {
      return started;
    }
    const runner = lateStartRunner(answer.runner);
    if (runner === null) {
      return null;
    }
    return { ...started, runner };
  }
  if (answer.outcome === 'refused') {
    if (typeof answer.reason !== 'string') {
      return null;
    }
    const reasonClass = answer.reasonClass;
    if (reasonClass === undefined) {
      return { outcome: 'refused', reason: answer.reason };
    }
    const declared = STOP_REASONS.find((stopReason) => stopReason === reasonClass);
    return declared === undefined ? null : { outcome: 'refused', reason: answer.reason, reasonClass: declared };
  }
  const outcome = answer.outcome;
  if (outcome === 'unknown' || outcome === 'runner-unavailable' || outcome === 'blocked') {
    return typeof answer.reason === 'string' ? { outcome, reason: answer.reason } : null;
  }
  return null;
}

/** A settled start result: every start result except an unresolved `unknown`. */
type SettledStartResult = Exclude<StartRunnerSessionResult, { readonly outcome: 'unknown' }>;

/** The decoded settled-start field of a session status, or why it is unusable. */
type SettledStartRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'present';
      readonly result: SettledStartResult;
      readonly guardChecks?: readonly AgyGuardCheckRecord[];
    };

/** A plain, non-array object (possibly carrying reserved or unknown keys, which are never read). */
function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The own named field of a record; an inherited or reserved key is never read. */
function ownField(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The settled start's runner block, with only its declared keys copied and validated. */
function settledStartRunner(value: unknown): AttemptRunnerRecord | null {
  if (!isRecordLike(value)) {
    return null;
  }
  return lateStartRunner({
    kind: ownField(value, 'kind'),
    remotePort: ownField(value, 'remotePort'),
    host: ownField(value, 'host'),
    agent: ownField(value, 'agent'),
    model: ownField(value, 'model'),
    variant: ownField(value, 'variant'),
    ...(Object.hasOwn(value, 'hostName') ? { hostName: ownField(value, 'hostName') } : {}),
    ...(Object.hasOwn(value, 'useFreeSeats') ? { useFreeSeats: ownField(value, 'useFreeSeats') } : {}),
  });
}

function settledStartedResult(
  value: Record<string, unknown>,
): Extract<SettledStartResult, { readonly outcome: 'started' }> | null {
  const sessionId = ownField(value, 'sessionId');
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return null;
  }
  const usage = readAgyRunUsage(ownField(value, 'usage'));
  const rawRunner = ownField(value, 'runner');
  let runner: AttemptRunnerRecord | undefined;
  if (rawRunner !== undefined) {
    const parsed = settledStartRunner(rawRunner);
    if (parsed === null) {
      return null;
    }
    runner = parsed;
  }
  return {
    outcome: 'started',
    sessionId,
    ...(usage === undefined ? {} : { usage }),
    ...(runner === undefined ? {} : { runner }),
  };
}

/**
 * The reason of a settled start: text of at most `AGY_LANE_JOB_REASON_MAX`
 * characters, the bound the agy lane job result decoder puts on a start
 * reason. A longer one is refused whole, so it is never copied into a
 * record, a journal entry or an answer.
 */
function settledReason(value: unknown): string | null {
  return typeof value === 'string' && value.length <= AGY_LANE_JOB_REASON_MAX ? value : null;
}

function settledRefusedResult(
  value: Record<string, unknown>,
): Extract<SettledStartResult, { readonly outcome: 'refused' }> | null {
  const reason = settledReason(ownField(value, 'reason'));
  if (reason === null) {
    return null;
  }
  const reasonClass = ownField(value, 'reasonClass');
  if (reasonClass === undefined) {
    return { outcome: 'refused', reason };
  }
  const declared = STOP_REASONS.find((stopReason) => stopReason === reasonClass);
  return declared === undefined ? null : { outcome: 'refused', reason, reasonClass: declared };
}

function settledOtherResult(
  value: Record<string, unknown>,
  outcome: 'runner-unavailable' | 'blocked',
): Extract<SettledStartResult, { readonly outcome: 'runner-unavailable' | 'blocked' }> | null {
  const reason = settledReason(ownField(value, 'reason'));
  if (reason === null) {
    return null;
  }
  if (outcome === 'runner-unavailable') {
    return { outcome, reason };
  }
  const rawRunner = ownField(value, 'runner');
  if (rawRunner === undefined) {
    return { outcome: 'blocked', reason };
  }
  const runner = settledStartRunner(rawRunner);
  return runner === null ? null : { outcome: 'blocked', reason, runner };
}

/** The start result of a settled start; only its four outcomes are accepted. */
function settledStartResult(value: unknown): SettledStartResult | null {
  if (!isRecordLike(value)) {
    return null;
  }
  const outcome = ownField(value, 'outcome');
  if (outcome === 'started') {
    return settledStartedResult(value);
  }
  if (outcome === 'refused') {
    return settledRefusedResult(value);
  }
  if (outcome === 'runner-unavailable' || outcome === 'blocked') {
    return settledOtherResult(value, outcome);
  }
  return null;
}

/** The parsed `settledStart` field, or null when it cannot be read. */
function parseSettledStart(
  value: unknown,
): { readonly result: SettledStartResult; readonly guardChecks?: readonly AgyGuardCheckRecord[] } | null {
  if (!isRecordLike(value)) {
    return null;
  }
  const result = settledStartResult(ownField(value, 'result'));
  if (result === null) {
    return null;
  }
  const guardChecks = readAgyGuardChecks(ownField(value, 'guardChecks'));
  return {
    result,
    ...(guardChecks === undefined ? {} : { guardChecks }),
  };
}

/** `{ agyGuardChecks }` with the host name of the attempt, or `{}` when there are none. */
function withGuardChecksHost(
  checks: readonly AgyGuardCheckRecord[] | undefined,
  hostName: string | null,
): Pick<AttemptRecord, 'agyGuardChecks'> {
  if (checks === undefined) {
    return {};
  }
  const stamped = readAgyGuardChecks(checks.map((check) => ({ ...check, hostName })));
  return stamped === undefined ? {} : { agyGuardChecks: stamped };
}

/**
 * What a late start settles: a final answer, or an attempt that now carries
 * the session of its own dispatch and goes on as a normal running one.
 */
type LateStartSettlement =
  | { readonly kind: 'answered'; readonly result: ReconcileAttemptResult }
  | { readonly kind: 'with-session'; readonly attempt: AttemptRecord };

/**
 * The definite answers of a late start: a start that happened, or one that
 * certainly did not. An unknown or blocked answer is not a definite one.
 */
type SettledLateStart =
  | Extract<StartRunnerSessionResult, { outcome: 'started' }>
  | Extract<StartRunnerSessionResult, { outcome: 'refused' | 'runner-unavailable' }>;

/**
 * True when a late start names another host than the attempt recorded at its
 * dispatch. The recorded host is the truth after dispatch, so such a start is
 * not this attempt's own. The seat may differ: the runner states what it ran.
 */
function namesAnotherHost(
  late: StartRunnerSessionResult | null,
  recorded: AttemptRunnerRecord | null | undefined,
): boolean {
  if (late?.outcome !== 'started' || !late.runner || !recorded) {
    return false;
  }
  return (
    late.runner.kind !== recorded.kind ||
    late.runner.remotePort !== recorded.remotePort ||
    late.runner.host !== recorded.host ||
    (late.runner.hostName ?? null) !== (recorded.hostName ?? null)
  );
}

/**
 * True when a runner record names another host than the recorded one: an
 * installation host name or an ssh alias that the recorded runner names
 * differently. The recorded host is the truth after dispatch, so a record of
 * another host never replaces it. A field one of the two does not carry is no
 * conflict, and an attempt without a recorded runner has no host to name
 * another one.
 */
function namesAnotherRunnerHost(
  candidate: AttemptRunnerRecord,
  recorded: AttemptRunnerRecord | null | undefined,
): boolean {
  if (!recorded) {
    return false;
  }
  const candidateName = candidate.hostName ?? null;
  const recordedName = recorded.hostName ?? null;
  if (candidateName !== null && recordedName !== null && candidateName !== recordedName) {
    return true;
  }
  const candidateHost = candidate.host ?? null;
  const recordedHost = recorded.host ?? null;
  return candidateHost !== null && recordedHost !== null && candidateHost !== recordedHost;
}

/**
 * The runner record of an attempt settled as started: the one of the answer,
 * else the recorded one. The free-seat policy is the dispatch's own, as it is
 * for a start that answers in time.
 */
function settledRunner(
  late: AttemptRunnerRecord | undefined,
  recorded: AttemptRunnerRecord | null | undefined,
): AttemptRunnerRecord | null {
  if (late === undefined) {
    return recorded ?? null;
  }
  return recorded?.useFreeSeats === undefined ? late : { ...late, useFreeSeats: recorded.useFreeSeats };
}

/** Whether the reader's answer settles the start. */
function isSettledLateStart(result: StartRunnerSessionResult | null): result is SettledLateStart {
  return (
    result !== null &&
    (result.outcome === 'started' || result.outcome === 'refused' || result.outcome === 'runner-unavailable')
  );
}

/**
 * True when `detail` names `sessionId` as a whole token: the id is bounded by
 * the start or end of the text or by a character that cannot be part of a
 * session id, so `ses_a` never matches inside `ses_ab`.
 */
export function detailNamesSession(detail: string, sessionId: string): boolean {
  if (sessionId.length === 0) return false;
  const isIdChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_-]/.test(ch);
  let from = 0;
  for (;;) {
    const at = detail.indexOf(sessionId, from);
    if (at < 0) return false;
    if (!isIdChar(detail[at - 1]) && !isIdChar(detail[at + sessionId.length])) return true;
    from = at + 1;
  }
}

/** Append one journal entry with an identity derived from the attempt's history. */
async function appendJournalEntry(
  journal: ExecutionJournalPort,
  draft: JournalEntryDraft,
): Promise<ActionJournalEntryRecord> {
  // The prior listing is untrusted: a throwing, non-array or hostile listing
  // cannot establish the next index, so the entry id falls back to a
  // timestamp-suffixed form instead of letting the hostile read abort the
  // refusal entry itself. The bound matches `JOURNAL_HISTORY_MAX`.
  let nextIndex = 1;
  let listingFailed = false;
  try {
    const priorEntries = await journal.listJournalEntriesForAttempt(draft.attemptId);
    const bounded = readBoundedDenseArray(priorEntries, JOURNAL_HISTORY_MAX);
    if (bounded === null) {
      listingFailed = true;
    } else {
      nextIndex = bounded.array.length + 1;
    }
  } catch {
    listingFailed = true;
  }
  const entry: ActionJournalEntryRecord = {
    ...draft,
    id: listingFailed
      ? `${draft.attemptId}:${draft.action}:${draft.recordedAtIso}:${nextIndex}`
      : `${draft.attemptId}:${draft.action}:${nextIndex}`,
  };
  await journal.appendJournalEntry(entry);
  return entry;
}

/**
 * The answer when the session ended but its capacity could not be released:
 * the attempt is named as it stands, so a later reconcile tries again — a
 * path that released before it saved leaves the attempt running, and one that
 * saved first leaves a terminal attempt whose reservation a later reconcile
 * of a terminal attempt releases. A journal that fails too does not turn the
 * answer into a throw.
 */
async function releaseFailed(
  journal: ExecutionJournalPort,
  attempt: AttemptRecord,
  nowIso: string,
): Promise<ReconcileAttemptResult> {
  const reason = 'Session ended, but its capacity reservation could not be released';
  try {
    await appendJournalEntry(journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: attempt.sessionId,
      detail: reason,
    });
  } catch {
    // The answer itself names the failure.
  }
  return { outcome: 'unknown', attempt, reason };
}

/** The journal text of an ended attempt; it names a recording gap, or usage that could not be read. */
function endedDetail(recorded: AttemptRecord, gap: string | undefined): string {
  const usage = recorded.usage ?? null;
  const unavailable =
    usage?.source === 'unavailable' ? `usage unavailable: ${usage.reason}` : undefined;
  const missing = gap ?? unavailable;
  return (
    'Authoritative completion receipt matched' +
    (missing !== undefined ? `; ${missing}` : '')
  );
}

export class ReconcileAttemptUseCase implements ReconcileAttemptPort {
  constructor(private readonly deps?: ReconcileAttemptDependencies) {}

  async reconcileAttempt(request: ReconcileAttemptRequest): Promise<ReconcileAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }

    const attempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);
    if (!attempt) {
      return { outcome: 'not-found', attemptId: request.attemptId };
    }

    return this.reconcileAttemptOnce(request, attempt, false);
  }

  /**
   * Run the reconcile decision on one recorded attempt, at most twice. A
   * stale write throws `AttemptRevisionConflictError`, handled here: the
   * attempt is re-read once and the decision runs again on the fresh record.
   * On the retry a fresh terminal state (cancelled, collected or ended)
   * writes nothing and refuses; a second conflict propagates.
   */
  private async reconcileAttemptOnce(
    request: ReconcileAttemptRequest,
    attempt: AttemptRecord,
    retried: boolean,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    try {
      const nowIso = request.nowIso ?? new Date().toISOString();

    // A terminal attempt is already resolved (minor 7): reconciling it could
    // write it back into a claiming state. Refuse before any runner contact
    // or attempt change. A crash between saving a terminal record and
    // releasing its capacity reservation (the blocked-idle path below, or the
    // `ended` path) would otherwise leave the reservation held forever, so it
    // is released here for `cancelled`, `collected`, and `ended` with an
    // authoritative completion receipt; the release is a no-op when nothing is
    // held. An `ended` attempt without an authoritative completion receipt
    // refuses before any runner contact, saves nothing, appends no journal
    // entry, and keeps its reservation held. The retry path's own check below
    // stays.
    if (
      attempt.state === 'cancelled' ||
      attempt.state === 'collected' ||
      (attempt.state === 'ended' && attempt.completionReceipt?.authoritative === true)
    ) {
      const released = await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
      if (released) {
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'reconcile',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: attempt.sessionId ?? null,
          detail: `Released a capacity reservation still held by terminal attempt (${attempt.state})`,
        });
      }
      return {
        outcome: 'refused',
        reason: `Attempt ${attempt.id} is in terminal state '${attempt.state}' and cannot be reconciled${
          released ? '; a reservation it still held was released' : ''
        }`,
      };
    }
    if (attempt.state === 'ended') {
      return {
        outcome: 'refused',
        reason: `Attempt ${attempt.id} ended without an authoritative completion receipt and cannot be reconciled; its reservation stays held`,
      };
    }

    // Resolve the runner through the attempt's recorded host (H9b1). A
    // recorded host that changed or was removed refuses, naming the recorded
    // host, before any state change or runner contact.
    let runner: ExecutionRunnerPort = deps.runner;
    if (deps.runnerForAttempt) {
      const selection = deps.runnerForAttempt.runnerForAttempt({
        runner: attempt.runner ?? null,
      });
      if (!selection.ok) {
        return { outcome: 'refused', reason: selection.reason };
      }
      runner = selection.runner;
    }

    // A session-less attempt in a claiming state (dispatching, reconciling,
    // blocked) keeps its reservation; the worktree may still be running a
    // lane. Resolve it by directory, not by session id. A session-less
    // `intent-recorded` attempt keeps the fallback below. An idle `dispatching`
    // worktree is not proof the start failed (`DispatchAttemptUseCase` saves
    // `dispatching` before awaiting the runner start), so reconcile leaves it
    // and its reservation untouched (`attempt stop` is the explicit operator
    // exit for a crashed dispatch; `StopAttemptUseCase` is unchanged).
    const claimingAttempt =
      !attempt.sessionId &&
      (attempt.state === 'dispatching' || attempt.state === 'reconciling' || attempt.state === 'blocked');
    // UN2: an uncertain dispatch start (timeout/crash before any session id
    // was returned) is never resolved into a cancel by an idle worktree —
    // the session may exist unseen, so the attempt stays `reconciling` and
    // the reservation held. Cost bound: one `listJournalEntriesForAttempt`
    // read, only for a session-less `reconciling` attempt.
    const uncertainDispatchPending =
      claimingAttempt &&
      attempt.state === 'reconciling' &&
      (await journalHasUncertainSessionlessDispatch(deps.journal, attempt.id));

    // The result of this attempt's own dispatch, when it arrives late. Without
    // a reader every answer, record and journal entry stays as it is.
    if (claimingAttempt) {
      const late = await this.readLateStart(attempt, uncertainDispatchPending);
      if (isSettledLateStart(late)) {
        const settled = await this.settleLateStart(attempt, late, nowIso, runner);
        if (settled.kind === 'answered') {
          return settled.result;
        }
        // The attempt now carries the session of its own dispatch, so the
        // path below is the one of an attempt with a session.
        attempt = settled.attempt;
      }
    }

    if (
      !attempt.sessionId &&
      (attempt.state === 'dispatching' || attempt.state === 'reconciling' || attempt.state === 'blocked')
    ) {
      if (!runner.inspectWorktreeRun) {
        return {
          outcome: 'unknown',
          attempt,
          reason: 'Runner cannot inspect a worktree without a session',
        };
      }
      const worktreeState = await runner.inspectWorktreeRun({
        attemptId: attempt.id,
        worktreePath: attempt.worktreePath,
        runner: attempt.runner,
      });
      if (worktreeState.state === 'idle') {
        if (uncertainDispatchPending) {
          const reason =
            "The reconciling attempt's dispatch ended uncertain and nothing runs in its worktree, but the started session may still exist unseen. Run 'attempt reconcile' again later, or 'attempt stop' to cancel it";
          return { outcome: 'unknown', attempt, reason };
        }
        if (attempt.state === 'dispatching') {
          const reason =
            "Nothing runs in the dispatching attempt's worktree yet; a start may still be in progress. Run 'attempt reconcile' again later, or 'attempt stop' to cancel it";
          await appendJournalEntry(deps.journal, {
            attemptId: attempt.id,
            workOrderId: attempt.workOrderId,
            action: 'reconcile',
            baseCommit: attempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId: null,
            detail: reason,
          });
          return {
            outcome: 'unknown',
            attempt,
            reason,
          };
        }

        const cancelled: AttemptRecord = {
          ...attempt,
          revision: nextAttemptRevision(attempt),
          state: 'cancelled',
          outcome: 'stopped',
          updatedAtIso: nowIso,
        };
        await deps.attemptRepo.saveAttempt(cancelled);
        await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'reconcile',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: null,
          detail: `Nothing runs in the ${attempt.state} attempt's worktree; cancelled and capacity released`,
        });
        return {
          outcome: 'cancelled',
          attempt: cancelled,
          reason: `Nothing runs in the ${attempt.state} attempt's worktree; cancelled and capacity released`,
        };
      }

      if (worktreeState.state === 'running') {
        return this.adoptRunningSession(attempt, worktreeState.sessionId, nowIso);
      }

      // unknown: nothing is established, so nothing is written and the
      // reservation stays held.
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: worktreeState.reason,
      });
      return { outcome: 'unknown', attempt, reason: worktreeState.reason };
    }

    if (!attempt.sessionId) {
      const reconciling: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'reconciling',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(reconciling);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: 'No sessionId recorded for attempt',
      });
      return { outcome: 'unknown', attempt: reconciling, reason: 'No sessionId recorded for attempt' };
    }

    const status = await runner.inspectSession({
      attemptId: attempt.id,
      sessionId: attempt.sessionId,
      worktreePath: attempt.worktreePath,
      runner: attempt.runner,
    });

    if (status.runnerReachable !== 'reachable') {
      const reconciling: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'reconciling',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(reconciling);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: attempt.sessionId,
        detail: `Runner reachability is ${status.runnerReachable}`,
      });
      return {
        outcome: 'unknown',
        attempt: reconciling,
        reason: `Runner reachability is ${status.runnerReachable}`,
      };
    }

    const settledStart = this.readSettledStart(status, attempt.sessionId);
    // A blocked start keeps the reservation and stays unknown: it says the
    // start created nothing and a lane may still be alive in the worktree.
    if (settledStart.kind === 'present' && settledStart.result.outcome === 'blocked') {
      return this.settleBlockedStart(attempt, settledStart.result, settledStart.guardChecks, nowIso);
    }
    const startedSettlement =
      settledStart.kind === 'present' && settledStart.result.outcome === 'started'
        ? settledStart
        : null;
    const receipt = status.completionReceipt;
    const receiptMatches =
      status.workerCommand === 'ended' &&
      settledStart.kind !== 'invalid' &&
      receipt !== null &&
      receipt.authoritative === true &&
      receipt.attemptId === attempt.id &&
      receipt.sessionId === attempt.sessionId;

    if (receiptMatches && receipt) {
      const endedRecord: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'ended',
        completionReceipt: receipt,
        updatedAtIso: nowIso,
      };
      const ended =
        startedSettlement === null
          ? endedRecord
          : this.withSettledStartedEnd(endedRecord, startedSettlement, attempt);
      if (startedSettlement !== null) {
        // The settled start's own end writes in the required order: save,
        // release, journal. A revision conflict on the save then leaves the
        // capacity held; it is never released for an attempt that was not
        // saved. A failed release leaves the saved attempt to be released by
        // the next reconcile of a terminal attempt.
        await deps.attemptRepo.saveAttempt(ended);
        try {
          await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
        } catch {
          return releaseFailed(deps.journal, ended, nowIso);
        }
      } else {
        // Release before saving the terminal record. A failed release must leave
        // the attempt retryable: the conductor reconciles running attempts, but
        // skips an attempt already recorded as ended.
        try {
          await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
        } catch {
          return releaseFailed(deps.journal, attempt, nowIso);
        }
        await deps.attemptRepo.saveAttempt(ended);
      }
      const { attempt: recorded, gap } = await recordAttemptUsageBestEffort({
        attempt: ended,
        nowIso,
        attemptRepo: deps.attemptRepo,
        deps: {
          usage: deps.usage,
          spendLedger: deps.spendLedger,
          isProxy: deps.isProxy,
        },
      });
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: attempt.sessionId,
        detail: endedDetail(recorded, gap),
      });
      return { outcome: 'ended', attempt: recorded, receipt };
    }

    // A settled refusal or an unavailable runner settles the attempt only
    // when no matching authoritative receipt contradicts it: the receipt is
    // the authority for the end, so a stale refusal never cancels completed
    // work, clears its session or releases its capacity.
    if (
      settledStart.kind === 'present' &&
      (settledStart.result.outcome === 'refused' || settledStart.result.outcome === 'runner-unavailable')
    ) {
      return this.settleRefusedStart(attempt, settledStart.result, settledStart.guardChecks, nowIso);
    }

    if (status.workerCommand === 'active') {
      const running: AttemptRecord = {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'running',
        updatedAtIso: nowIso,
      };
      await deps.attemptRepo.saveAttempt(running);
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'completed',
        sessionId: attempt.sessionId,
        detail: 'Worker command still active',
      });
      return { outcome: 'active', attempt: running, status };
    }

    const reconciling: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'reconciling',
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(reconciling);
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: attempt.sessionId,
      detail: 'Ambiguous worker command state or mismatched receipt',
    });
    return {
      outcome: 'unknown',
      attempt: reconciling,
      reason: 'Ambiguous worker command state or mismatched receipt',
    };
    } catch (error) {
      if (error instanceof AttemptRevisionConflictError) {
        if (retried) {
          throw error;
        }
        const fresh = await deps.attemptRepo.findAttemptById(request.attemptId);
        if (!fresh) {
          return { outcome: 'not-found', attemptId: request.attemptId };
        }
        if (
          fresh.state === 'cancelled' ||
          fresh.state === 'collected' ||
          fresh.state === 'ended'
        ) {
          return {
            outcome: 'refused',
            reason: `Attempt ${fresh.id} changed to ${fresh.state} while reconciling`,
          };
        }
        return this.reconcileAttemptOnce(request, fresh, true);
      }
      throw error;
    }
  }

  /**
   * The settled start of an ended worker command, read before its receipt. A
   * started outcome that names another session than the attempt's is invalid:
   * its usage and runner belong to that other session, never to this record.
   */
  private readSettledStart(status: RunnerSessionStatus, attemptSessionId: string | null): SettledStartRead {
    if (status.workerCommand !== 'ended' || !Object.hasOwn(status, 'settledStart')) {
      return { kind: 'absent' };
    }
    const raw: unknown = (status as RunnerSessionStatusWithSettledStart).settledStart;
    if (raw === undefined) {
      return { kind: 'absent' };
    }
    const parsed = parseSettledStart(raw);
    if (parsed === null) {
      return { kind: 'invalid' };
    }
    if (parsed.result.outcome === 'started' && parsed.result.sessionId !== attemptSessionId) {
      return { kind: 'invalid' };
    }
    return { kind: 'present', ...parsed };
  }

  /** The ended record with the usage, guard checks and runner of a settled started result. */
  private withSettledStartedEnd(
    record: AttemptRecord,
    settled: Extract<SettledStartRead, { readonly kind: 'present' }>,
    stored: AttemptRecord,
  ): AttemptRecord {
    const result = settled.result;
    if (result.outcome !== 'started') {
      return record;
    }
    const hostName = stored.runner?.hostName ?? null;
    const guardChecks = withGuardChecksHost(settled.guardChecks, hostName);
    if (result.runner === undefined) {
      return withStartUsage({ ...record, ...guardChecks }, result.usage);
    }
    // The recorded host is the truth after dispatch: a runner record of
    // another host never replaces it, so a later collection is never routed
    // to that host.
    if (namesAnotherRunnerHost(result.runner, stored.runner)) {
      return withStartUsage({ ...record, ...guardChecks }, result.usage);
    }
    const runner: AttemptRunnerRecord = { ...(stored.runner ?? {}), ...result.runner };
    return withStartUsage({ ...record, ...guardChecks, runner }, result.usage);
  }

  /** A settled refusal or unavailable start cancels the attempt and frees its reservation. */
  private async settleRefusedStart(
    attempt: AttemptRecord,
    result: Extract<SettledStartResult, { readonly outcome: 'refused' | 'runner-unavailable' }>,
    guardChecks: readonly AgyGuardCheckRecord[] | undefined,
    nowIso: string,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    const stopReason: StopReasonValue =
      result.outcome === 'runner-unavailable'
        ? 'runner-unavailable'
        : (result.reasonClass ?? classifyRunnerRefusal(result.reason));
    const checks = withGuardChecksHost(guardChecks, attempt.runner?.hostName ?? null);
    const cancelled: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'cancelled',
      sessionId: null,
      stopReason,
      ...checks,
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(cancelled);
    await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'dispatch',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'refused',
      sessionId: attempt.sessionId,
      detail: result.reason,
      stopReason,
      ...checks,
    });
    return {
      outcome: 'cancelled',
      attempt: cancelled,
      reason: `The start settled as ${result.outcome}: ${result.reason}`,
    };
  }

  /** A settled blocked start keeps the reservation and stays unknown. */
  private async settleBlockedStart(
    attempt: AttemptRecord,
    result: Extract<SettledStartResult, { readonly outcome: 'blocked' }>,
    guardChecks: readonly AgyGuardCheckRecord[] | undefined,
    nowIso: string,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    const checks = withGuardChecksHost(guardChecks, attempt.runner?.hostName ?? null);
    const blocked: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'blocked',
      sessionId: null,
      runner: result.runner ?? attempt.runner ?? null,
      ...checks,
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(blocked);
    const detail = `Blocked: ${result.reason}; reservation kept until 'attempt reconcile' or 'attempt stop' resolves the worktree`;
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'dispatch',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'ambiguous',
      sessionId: null,
      detail,
      ...checks,
    });
    return { outcome: 'unknown', attempt: blocked, reason: detail };
  }

  /**
   * The late result of this attempt's own dispatch, or `null` when there is
   * none. The reader is asked only for an attempt without a session that is
   * `dispatching`, or `reconciling` with an uncertain dispatch; never for a
   * `blocked` attempt, whose worktree may still hold a live lane and whose
   * start was never certain. A reader that throws, and a start on another host
   * than the recorded one, count as no result.
   */
  private async readLateStart(
    attempt: AttemptRecord,
    uncertainDispatchPending: boolean,
  ): Promise<StartRunnerSessionResult | null> {
    const read = this.deps?.readLateStart;
    if (read === undefined || attempt.sessionId !== null || attempt.state === 'blocked') {
      return null;
    }
    if (attempt.state !== 'dispatching' && !uncertainDispatchPending) {
      return null;
    }
    let answer: unknown;
    try {
      answer = await read(attempt);
    } catch {
      return null;
    }
    const late = lateStartAnswer(answer);
    return namesAnotherHost(late, attempt.runner) ? null : late;
  }

  /**
   * Settle an attempt from the late result of its own dispatch. The worktree
   * is read first: a start that happened is recorded with its session and the
   * attempt goes on as a normal running one; a start that certainly did not
   * happen cancels the attempt on an idle worktree and frees its slot. A
   * worktree that runs another session, or that cannot be read, establishes
   * nothing: nothing is written and the answer stays `unknown`.
   */
  private async settleLateStart(
    attempt: AttemptRecord,
    late: SettledLateStart,
    nowIso: string,
    runner: ExecutionRunnerPort,
  ): Promise<LateStartSettlement> {
    if (!runner.inspectWorktreeRun) {
      const reason = 'Runner cannot inspect a worktree without a session';
      return { kind: 'answered', result: { outcome: 'unknown', attempt, reason } };
    }
    const worktreeState = await runner.inspectWorktreeRun({
      attemptId: attempt.id,
      worktreePath: attempt.worktreePath,
      runner: late.outcome === 'started' ? late.runner ?? attempt.runner : attempt.runner,
    });
    if (late.outcome === 'started') {
      return this.settleLateStartedSession(attempt, late, worktreeState, nowIso);
    }
    if (worktreeState.state === 'idle') {
      return { kind: 'answered', result: await this.cancelAfterLateRefusal(attempt, late, nowIso) };
    }
    if (worktreeState.state === 'running') {
      return {
        kind: 'answered',
        result: await this.adoptRunningSession(attempt, worktreeState.sessionId, nowIso),
      };
    }
    // The worktree cannot be read: nothing is established, so nothing is written.
    return { kind: 'answered', result: { outcome: 'unknown', attempt, reason: worktreeState.reason } };
  }

  /**
   * A late start that happened: the attempt is recorded with the session of
   * its own dispatch and goes on as a normal running one. The worktree must
   * be idle or run exactly that session; a worktree that runs another
   * session, or that cannot be read, establishes nothing and is never written.
   */
  private async settleLateStartedSession(
    attempt: AttemptRecord,
    late: Extract<StartRunnerSessionResult, { outcome: 'started' }>,
    worktreeState: WorktreeRunState,
    nowIso: string,
  ): Promise<LateStartSettlement> {
    const runsThatSession =
      worktreeState.state === 'running' && worktreeState.sessionId === late.sessionId;
    if (worktreeState.state !== 'idle' && !runsThatSession) {
      const reason =
        worktreeState.state === 'running'
          ? `The worktree runs session ${worktreeState.sessionId}, not the session ${late.sessionId} the attempt's dispatch answered with`
          : worktreeState.reason;
      return { kind: 'answered', result: { outcome: 'unknown', attempt, reason } };
    }
    const deps = this.deps!;
    const running = withStartUsage(
      {
        ...attempt,
        revision: nextAttemptRevision(attempt),
        state: 'running',
        sessionId: late.sessionId,
        runner: settledRunner(late.runner, attempt.runner),
        updatedAtIso: nowIso,
      },
      late.usage,
    );
    await deps.attemptRepo.saveAttempt(running);
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: late.sessionId,
      detail: `The attempt's own dispatch answered with session ${late.sessionId}; recorded and reconciled as running`,
    });
    return { kind: 'with-session', attempt: running };
  }

  /**
   * A late start that certainly did not happen, on an idle worktree: the
   * attempt is cancelled with the stop reason of a refused dispatch and its
   * capacity reservation is freed.
   */
  private async cancelAfterLateRefusal(
    attempt: AttemptRecord,
    late: Extract<StartRunnerSessionResult, { outcome: 'refused' | 'runner-unavailable' }>,
    nowIso: string,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    const stopReason: StopReasonValue =
      late.outcome === 'runner-unavailable'
        ? 'runner-unavailable'
        : (late.reasonClass ?? classifyRunnerRefusal(late.reason));
    const cancelled: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'cancelled',
      outcome: 'stopped',
      stopReason,
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(cancelled);
    await deps.journal.releaseCapacityReservation(attempt.id, nowIso);
    const reason =
      "The attempt's own dispatch answered that it never started; nothing runs in its worktree; cancelled and capacity released";
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: null,
      detail: `${reason}: ${late.reason}`,
      stopReason,
    });
    return { outcome: 'cancelled', attempt: cancelled, reason };
  }

  /**
   * The attempt adopts the session running in its own worktree when its own
   * history named it: a journal entry for this attempt with that session id,
   * an ambiguous or uncertain dispatch entry whose detail names the id as a
   * whole token, or an uncertain dispatch start that named no id at all. An
   * observed id equal to the attempt's own agy job id is adopted for an agy
   * attempt, while any other agy job id is refused — and so is the derived
   * id of an attempt that did not run on agy. A reconcile or stop entry never
   * names a session, and the agy runner's synthetic id is never adoptable. A
   * session the attempt never started is not adopted: the attempt stays as it
   * is, the reservation stays held, and the operator is pointed at 'attempt
   * stop'.
   */
  private async adoptRunningSession(
    attempt: AttemptRecord,
    observedId: string,
    nowIso: string,
  ): Promise<ReconcileAttemptResult> {
    const deps = this.deps!;
    // Journal details and result reasons name the actual state, not always
    // 'blocked' (brief-fix2 item 1a).
    const stateLabel = `${attempt.state[0]!.toUpperCase()}${attempt.state.slice(1)}`;
    const syntheticAgyId = `agy-${attempt.id}`;
    const ownAgyJobId = agyLaneJobId(attempt.id, attempt.dispatchRevision);
    // The derived job id belongs to an agy attempt alone: an opencode
    // attempt never starts one, so its derived id proves nothing and the
    // journal history has to name the observed id before it is adopted.
    const isOwnAgyJob =
      attempt.runner?.kind === 'agy' && ownAgyJobId !== null && observedId === ownAgyJobId;
    let refusalReason: string | undefined;
    if (observedId.length === 0) {
      refusalReason = `Worktree runs a lane that reports no session id, which attempt ${attempt.id} cannot adopt; run 'attempt stop' to abort it`;
    } else if (!isOwnAgyJob && observedId === syntheticAgyId) {
      refusalReason = `Worktree runs session ${observedId}, which attempt ${attempt.id} never started; run 'attempt stop' to abort it`;
    } else if (!isOwnAgyJob && observedId.startsWith('agy-job-')) {
      refusalReason = `Worktree runs session ${observedId}, which attempt ${attempt.id} never started; run 'attempt stop' to abort it`;
    } else if (!isOwnAgyJob) {
      // The history is untrusted: every entry is read through a plain
      // snapshot (never a getter or Proxy), and a history that cannot be
      // read safely refuses the adoption — it can neither prove nor
      // disprove ownership, so the id is never adopted on a hostile read.
      const history = await snapshotAttemptHistory(deps.journal, attempt.id);
      if (history === null) {
        refusalReason = `The attempt's journal history could not be read safely, so attempt ${attempt.id} cannot establish whether it started session ${observedId}; run 'attempt stop' to abort it`;
      } else {
        const namedByHistory =
          history.some((entry) => entry['sessionId'] === observedId) ||
          history.some(
            (entry) =>
              entry['action'] === 'dispatch' &&
              // UN2: `uncertain` marks an unfinished dispatch start exactly
              // like `ambiguous`, so a detail that names the id adopts too.
              (entry['status'] === 'ambiguous' || entry['status'] === 'uncertain') &&
              typeof entry['detail'] === 'string' &&
              detailNamesSession(entry['detail'], observedId),
          ) ||
          // UN2: an uncertain start (timeout/crash before any session id
          // was returned) names no id, yet the attempt did start a
          // session: the one observed running in its own worktree is that
          // session, and it is adoptable.
          history.some(
            (entry) =>
              entry['action'] === 'dispatch' && entry['status'] === 'uncertain' && entry['sessionId'] === null,
          );
        if (!namedByHistory) {
          refusalReason = `Worktree runs session ${observedId}, which attempt ${attempt.id} never started; run 'attempt stop' to abort it`;
        }
      }
    }
    if (refusalReason !== undefined) {
      // Not adoptable: no save, the reservation stays held, and the
      // operator is pointed at 'attempt stop'.
      await appendJournalEntry(deps.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'reconcile',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: refusalReason,
      });
      return { outcome: 'unknown', attempt, reason: refusalReason };
    }
    const running: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'running',
      sessionId: observedId,
      updatedAtIso: nowIso,
    };
    await deps.attemptRepo.saveAttempt(running);
    await appendJournalEntry(deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'reconcile',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: observedId,
      detail: `${stateLabel} attempt adopted the session running in its worktree: ${observedId}`,
    });
    return {
      outcome: 'active',
      attempt: running,
      status: {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      },
    };
  }

  async execute(input?: unknown): Promise<ReconcileAttemptResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a not-found.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: ReconcileAttemptUseCase');
    }
    return this.reconcileAttempt(input as ReconcileAttemptRequest);
  }
}

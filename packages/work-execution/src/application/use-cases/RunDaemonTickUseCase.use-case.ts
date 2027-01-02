// @generated use-case scaffold — refined for lane DT10a.
/**
 * RunDaemonTickUseCase implements RunDaemonTickPort: one bounded daemon tick
 * (daemon-tick plan §3.1, lane DT10a). It validates the request, reads the
 * pause and halt markers, expands the configured repositories into one
 * merge-pass job instance each, orders the jobs deterministically, takes each
 * job's lease by CAS, runs it under the tick's deadline, releases the lease,
 * writes `status.json` atomically and appends the tick's projection lines
 * (the journal entries the merge passes appended, then each job's outcome) to
 * `events.jsonl`. The tick never merges, never writes to the forge and never
 * resolves a thread: it leases, calls one job, records, and projects. Never
 * throws (every malformed input or port failure becomes a typed refusal),
 * never logs, no I/O of its own.
 */

import { containsSecretShape, sameRepositoryRef, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { isZonedIsoDateTime, readConductorHaltRecord } from '../../domain/conductor-halt.js';
import type { ConductorHaltState } from '../../domain/conductor-halt.js';
import {
  DAEMON_CALL_MIN_REMAINING_MS,
  DAEMON_DEFAULT_BUDGET_SECONDS,
  DAEMON_MAX_BUDGET_SECONDS,
  DAEMON_REPO_DIGEST_PATTERN,
  DAEMON_TICK_ID_PATTERN,
  chainRefreshJobId,
  chainSweepJobId,
  computeCallBudget,
  computeTickDeadlineIso,
  decideDaemonJobLease,
  mergePassJobId,
  nextConsecutiveBudgetExhausted,
  parseDaemonJobId,
  planDaemonTick,
  readDaemonStatusRecord,
  resolveRepoLastServedAtIso,
  tickExitCodeForJobs,
  type BuildDaemonStatusInput,
  type DaemonJobOutcome,
  type DaemonJobStatusRecord,
  type DaemonLeaseRecord,
  type DaemonPauseState,
  type DaemonPlannedJobEntry,
  type DaemonRepositoryStatusRecord,
  type DaemonStatusRead,
  type DaemonStatusRecord,
  type DaemonTickPlan,
  type ParsedDaemonJobId,
} from '../../domain/daemon-tick.js';
import {
  projectJobOutcomeToDaemonEvent,
  projectJournalEntryToDaemonEvent,
  type DaemonEventRecord,
} from '../../domain/daemon-events.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from '../../domain/lane-run-journal.js';
import { LANE_RUN_LEASE_MAX_MS } from '../../domain/lane-run-lease.js';
import type { LaneRunLeaseRecord } from '../../domain/lane-run-records.js';
import {
  entriesUnderAnotherName,
  hasRepositoryUnderTwoNames,
} from '../../domain/merge-repository-names.js';
import {
  MERGE_VETO_MODES,
  findMergeQueueHead,
  orderMergeQueue,
  type MergeQueueEntryRecord,
} from '../../domain/merge-queue-records.js';
import type { ChainAttentionPort, RaiseChainAttentionResult } from '../ports/out/ChainAttentionPort.out-port.js';
import type { DaemonJobPort, DaemonJobPassRequest } from '../ports/out/DaemonJobPort.out-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../ports/out/KillallTrainPausePort.out-port.js';
import type { DaemonEventProjectionPort } from '../ports/out/DaemonEventProjectionPort.out-port.js';
import type { DaemonLeasePort } from '../ports/out/DaemonLeasePort.out-port.js';
import type { DaemonPausePort } from '../ports/out/DaemonPausePort.out-port.js';
import type { DaemonStatusFileRead, DaemonStatusPort } from '../ports/out/DaemonStatusPort.out-port.js';
import type { ForgeMergeReadPort } from '../ports/out/ForgeMergeReadPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type {
  DaemonRepositoryRef,
  RunDaemonTickPort,
  RunDaemonTickRequest,
  RunDaemonTickResult,
} from '../ports/in/RunDaemonTickPort.in-port.js';
import type { RunMergePassPort, RunMergePassResult } from '../ports/in/RunMergePassPort.in-port.js';
import type { RefreshChainsPort, RefreshChainsResult } from '../ports/in/RefreshChainsPort.in-port.js';
import type { SweepChainsPort, SweepChainsResult } from '../ports/in/SweepChainsPort.in-port.js';
import { isKillallHalted, isKillallTrainPaused, isTrainStepBlocked } from './chain-pass-halt.js';
import type { SettleMergeQueueUseCase } from './SettleMergeQueueUseCase.use-case.js';

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
/** Upper bound on one settlement call after a completed merge pass. */
const SETTLEMENT_WINDOW_MS = 10_000;
/** A merge pass entry carrying one of these reasons means the pass was halted: write nothing. */
const HALT_ENTRY_REASON_CODES: ReadonlySet<string> = new Set(['halted', 'killall-train-paused']);

/** Input bounds: a larger or sparse input is refused before any port is called. */
const MAX_REPOSITORIES = 64;
const MAX_JOB_FILTER_ITEMS = 64;
const MAX_JOB_ID_LENGTH = 64;
/** The largest delay a timer holds; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** The shortest time the outer deadline leaves a tick. */
const TICK_MIN_RUN_MS = 1_000;
/** How long a job may run past the tick deadline so its own budget outcome is reported first. */
const JOB_DEADLINE_GRACE_MS = 2_000;
/** The shortest time one lease release may take before it counts as not released.
 * `DaemonLeaseAdapter.release` performs a locked atomic write + `fsync` +
 * directory `fsync`, which can exceed 2 s under concurrent I/O load; with
 * budget left a release gets all of it. */
const LEASE_RELEASE_MIN_TIMEOUT_MS = 5_000;
/** The closing margin past the job grace and a timed-out lease renewal. */
const TICK_CLOSING_MARGIN_MS = 1_000;
/** The allowance past the tick deadline: the job grace and one timed-out lease renewal, plus closing margin. */
const TICK_DEADLINE_GRACE_MS = JOB_DEADLINE_GRACE_MS + LEASE_RELEASE_MIN_TIMEOUT_MS + TICK_CLOSING_MARGIN_MS;
/** How long a timed-out job's lease is held past the timeout instant, outlasting the next tick. */
const TIMED_OUT_LEASE_HOLD_MS = 90_000;
const MAX_INTERVAL_SECONDS = 3_600;
const MAX_SETTLE_SECONDS = 600;

/** The production sleep: a `setTimeout` promise. Tests inject a fake instead. */
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RunDaemonTickDependencies {
  readonly pause: Pick<DaemonPausePort, 'read'>;
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  /** KA3-1: the killall halt marker; absent reads as not halted. */
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
  /** KA3-1: the killall train pause; absent reads as not paused. */
  readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'> | null;
  /** The trusted Proxy detector (`types.isProxy`, bound in
   * infrastructure); a Proxy port is refused before its traps run. */
  readonly isProxy: IsProxy;
  readonly status: Pick<DaemonStatusPort, 'read' | 'write'>;
  readonly lease: Pick<DaemonLeasePort, 'acquire' | 'release' | 'read'> &
    Partial<Pick<DaemonLeasePort, 'renew'>>;
  readonly events: Pick<DaemonEventProjectionPort, 'append'>;
  readonly queue: Pick<MergeQueueRepositoryPort, 'listMergeEntries'>;
  readonly forge: Pick<ForgeMergeReadPort, 'isConfigured'>;
  /** Reads back the journal entries the merge passes appended, for the projection (plan §3.1). */
  readonly journal: Pick<LaneRunJournalPort, 'listForKey'>;
  readonly mergePass: RunMergePassPort;
  /** Optional queue settlement after a completed merge pass; absent leaves the tick unchanged. */
  readonly settleMergeQueue?: Pick<SettleMergeQueueUseCase, 'settleMergeQueue'>;
  /** The chain-refresh use case; absent registers no chain-refresh job (lane CO8). */
  readonly chainRefresh?: RefreshChainsPort;
  /**
   * The effective chain-refresh mode (CO8a): `shadow` runs the chain-refresh
   * job as before; `invalid` registers a job that is skipped with the typed
   * outcome `chain-refresh-mode-invalid` after raising one policy-level
   * attention item — a failed raise refuses the job instead. Absent means
   * `shadow` (and no chain-refresh job without `chainRefresh`).
   */
  readonly chainRefreshMode?: 'shadow' | 'invalid';
  /** Raises the channel-level attention item when `chainRefreshMode` is `invalid`. */
  readonly chainAttention?: Pick<ChainAttentionPort, 'raiseChainAttention'>;
  /** The chain-sweep use case; absent registers no chain-sweep job (lane CO11). */
  readonly chainSweep?: SweepChainsPort;
  /** The replan-digest job; absent registers no replan-digest job (lane DT13). */
  readonly replanDigest?: DaemonJobPort;
  /** The tick clock; production real time, tests a fake. Absent means the system clock. */
  readonly now?: () => string;
  /** The tick sleep, awaited for the wake settle delay. Absent means a `setTimeout` promise. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Mints the projection event ids (a ULID). */
  readonly newUlid: () => string;
}

export interface DaemonJobRegistryDependencies {
  readonly mergePass: RunMergePassPort;
  /** Optional queue settlement after a completed merge pass; absent leaves the tick unchanged. */
  readonly settleMergeQueue?: Pick<SettleMergeQueueUseCase, 'settleMergeQueue'>;
  /** The chain-refresh use case; absent registers no chain-refresh job (lane CO8). */
  readonly chainRefresh?: RefreshChainsPort;
  /**
   * The effective chain-refresh mode (CO8a); see `RunDaemonTickDependencies`.
   * `invalid` registers the skipped-with-attention job (refused when the
   * attention raise fails), never a live one.
   */
  readonly chainRefreshMode?: 'shadow' | 'invalid';
  /** Raises the policy-level attention item when `chainRefreshMode` is `invalid`. */
  readonly chainAttention?: Pick<ChainAttentionPort, 'raiseChainAttention'>;
  /** The chain-sweep use case; absent registers no chain-sweep job (lane CO11). */
  readonly chainSweep?: SweepChainsPort;
  /** The replan-digest job; absent registers no replan-digest job (lane DT13). */
  readonly replanDigest?: DaemonJobPort;
  /** Confirms an operator halt before a halted chain-refresh refusal is recorded as skipped; absent = never skipped. */
  readonly halt?: Pick<ConductorHaltPort, 'read'>;
  /** The registry clock, used to bound a settlement deadline; absent disables settlement. */
  readonly clock?: () => string;
  /** The halt state a merge pass reads per entry, read afresh for a settlement; absent disables settlement. */
  readonly isSettlementHalted?: () => Promise<boolean>;
}

/** One journal key a merge pass reported as journalled, with the queue entry it acts on. */
interface JournalledKey {
  readonly key: string;
  readonly entryId: string;
}

/** True when the value is a plain non-null object (not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRepositorySegment(value: unknown): value is string {
  return typeof value === 'string' && REPOSITORY_SEGMENT_PATTERN.test(value) && value !== '.' && value !== '..';
}

/** A repository the registry may serve: valid owner, repo, digest, project id and the policy's required fields. */
function isUsableRepository(value: unknown): value is DaemonRepositoryRef {
  if (!isRecord(value)) {
    return false;
  }
  const policy = value.policy;
  return (
    isRepositorySegment(value.owner) &&
    isRepositorySegment(value.repo) &&
    typeof value.repoDigest === 'string' &&
    DAEMON_REPO_DIGEST_PATTERN.test(value.repoDigest) &&
    typeof value.projectId === 'string' &&
    value.projectId.length > 0 &&
    isRecord(policy) &&
    typeof policy.policyRevision === 'string' &&
    policy.policyRevision.length > 0 &&
    typeof policy.updateBranch === 'boolean' &&
    isRecord(policy.veto) &&
    (MERGE_VETO_MODES as readonly unknown[]).includes(policy.veto.mode)
  );
}

/** A job reason code the status record accepts: journal-shaped and free of secret shapes. */
function isSafeReasonCode(value: unknown): value is string {
  return typeof value === 'string' && LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(value) && !containsSecretShape(value);
}

/**
 * Any job's outcome → an outcome the status record and the projection accept.
 * A malformed outcome is `refused: job-failed`; a bad reason code is replaced.
 */
function normalizeJobOutcome(outcome: unknown): DaemonJobOutcome {
  if (!isRecord(outcome)) {
    return { outcome: 'refused', reasonCode: 'job-failed' };
  }
  const reasonCode = outcome.reasonCode;
  switch (outcome.outcome) {
    case 'completed':
      return isSafeReasonCode(reasonCode)
        ? { outcome: 'completed', progressed: outcome.progressed === true, reasonCode }
        : { outcome: 'completed', progressed: outcome.progressed === true };
    case 'budget-exhausted':
      return { outcome: 'budget-exhausted', progressed: outcome.progressed === true };
    case 'skipped':
      return { outcome: 'skipped', reasonCode: isSafeReasonCode(reasonCode) ? reasonCode : 'job-skipped' };
    case 'refused':
      return { outcome: 'refused', reasonCode: isSafeReasonCode(reasonCode) ? reasonCode : 'job-failed' };
    default:
      return { outcome: 'refused', reasonCode: 'job-failed' };
  }
}

/** The port lease record → the domain lease record: only the three domain fields. */
function toLaneRunLease(lease: DaemonLeaseRecord | null): LaneRunLeaseRecord | null {
  return lease === null
    ? null
    : { holderId: lease.holderId, fence: lease.fence, leaseUntilIso: lease.leaseUntilIso };
}

/** DT9a's pass result → the DaemonJobOutcome the tick records; a malformed result is refused. */
function toDaemonJobOutcome(result: RunMergePassResult): DaemonJobOutcome {
  if (!isRecord(result)) {
    return { outcome: 'refused', reasonCode: 'merge-pass-malformed' };
  }
  const entries = Array.isArray(result.entries) ? result.entries : [];
  if (result.outcome === 'completed') {
    return { outcome: 'completed', progressed: entries.length > 0 };
  }
  if (result.outcome === 'budget-exhausted') {
    return { outcome: 'budget-exhausted', progressed: false };
  }
  if (result.outcome === 'refused') {
    return {
      outcome: 'refused',
      reasonCode: isSafeReasonCode(result.reasonCode) ? result.reasonCode : 'merge-pass-refused',
    };
  }
  return { outcome: 'refused', reasonCode: 'merge-pass-malformed' };
}

/** The journal keys a pass result reports as journalled; malformed reports are ignored. */
function journalledKeys(result: RunMergePassResult): readonly JournalledKey[] {
  if (!isRecord(result) || !Array.isArray(result.entries)) {
    return [];
  }
  const keys: JournalledKey[] = [];
  for (const report of result.entries as readonly unknown[]) {
    if (
      isRecord(report) &&
      report.decision === 'journalled' &&
      typeof report.journalKey === 'string' &&
      typeof report.entryId === 'string'
    ) {
      keys.push({ key: report.journalKey, entryId: report.entryId });
    }
  }
  return keys;
}

/** The earliest notBeforeIso among a repository's live entries; null when there is none. */
function earliestNotBeforeIso(entries: readonly MergeQueueEntryRecord[], digest: string): string | null {
  let best: string | null = null;
  for (const entry of orderMergeQueue(entries, digest)) {
    const notBefore = entry.notBeforeIso;
    if (notBefore === null) continue;
    if (best === null || Date.parse(notBefore) < Date.parse(best)) best = notBefore;
  }
  return best;
}

/** The head12 of the most recently merged entry of a repository; null when there is none. */
function lastMergedHead12(entries: readonly MergeQueueEntryRecord[], digest: string): string | null {
  let best: MergeQueueEntryRecord | null = null;
  for (const entry of entries) {
    if (entry.repoDigest !== digest || entry.state !== 'merged' || entry.mergedAtIso === null) continue;
    if (best === null || Date.parse(entry.mergedAtIso) > Date.parse(best.mergedAtIso ?? '')) best = entry;
  }
  return best === null ? null : best.headOid.slice(0, 12);
}

/** A read pause marker, or `unreadable` (which pauses: fail closed) for a malformed answer. */
function normalizePause(value: unknown): DaemonPauseState {
  if (isRecord(value) && (value.state === 'clear' || value.state === 'paused')) {
    return value as unknown as DaemonPauseState;
  }
  return { state: 'unreadable' };
}

/** A read halt marker, or `unreadable` (which halts: fail closed) for a malformed answer. */
function normalizeHalt(value: unknown): ConductorHaltState {
  if (isRecord(value) && (value.state === 'clear' || value.state === 'halted')) {
    return value as unknown as ConductorHaltState;
  }
  return { state: 'unreadable' };
}

/**
 * True when a journal entry is an intent or a result recorded strictly after
 * `sinceIso`, the job's start read before its lease was taken. Strictly after,
 * so an entry stamped in the same millisecond as the start (necessarily
 * written before this pass began) is never attributed to this tick; the
 * worst case is one line of this pass left out, which the projection's
 * regeneration from the journal restores (plan §3.1).
 */
function appendedAfter(entry: unknown, sinceIso: string): boolean {
  return (
    isRecord(entry) &&
    (entry.kind === 'intent' || entry.kind === 'result') &&
    typeof entry.recordedAtIso === 'string' &&
    Date.parse(entry.recordedAtIso) > Date.parse(sinceIso)
  );
}

/** True when the port's acquired lease is exactly the one the domain decided, field by field. */
function isExpectedLease(actual: unknown, expected: DaemonLeaseRecord): boolean {
  return (
    isRecord(actual) &&
    actual.version === expected.version &&
    actual.scope === expected.scope &&
    actual.holderId === expected.holderId &&
    actual.fence === expected.fence &&
    actual.leaseUntilIso === expected.leaseUntilIso
  );
}

/** What an acquire answer means for the decided lease. */
type AcquireAnswer =
  | { readonly kind: 'held' }
  | { readonly kind: 'not-written'; readonly outcome: DaemonJobOutcome }
  | { readonly kind: 'may-have-written' };

/**
 * Classify the port's acquire answer: exactly the decided lease is held; a
 * well-formed CAS refusal wrote nothing; anything else may have written.
 * May throw on a hostile answer; the caller treats a throw as "may have written".
 */
function classifyAcquire(acquired: unknown, decided: DaemonLeaseRecord): AcquireAnswer {
  if (!isRecord(acquired)) {
    return { kind: 'may-have-written' };
  }
  if (acquired.outcome === 'ok') {
    return isExpectedLease(acquired.lease, decided) ? { kind: 'held' } : { kind: 'may-have-written' };
  }
  if (acquired.outcome !== 'refused') {
    return { kind: 'may-have-written' };
  }
  const reason = acquired.reason;
  if (reason === 'lease-held' || reason === 'lease-moved') {
    return { kind: 'not-written', outcome: { outcome: 'skipped', reasonCode: reason } };
  }
  return { kind: 'not-written', outcome: { outcome: 'refused', reasonCode: 'invalid-lease-request' } };
}

/** A status record the domain reader accepts, or null for anything malformed. */
function validStatusRecord(value: unknown): DaemonStatusRecord | null {
  const read = readDaemonStatusRecord(value);
  return read.ok ? read.record : null;
}

/** The reason code of a settlement that a halt, a pause or an unreadable halt state stopped. */
const SETTLEMENT_HALTED = 'queue-settle-halted';

/** The marker the settlement race answers with when the call did not come back in time. */
const SETTLEMENT_TIMEOUT = Symbol('settlement-timeout');

/** True when any entry of a merge pass reports a halt or the killall train pause. */
function mergePassHalted(result: RunMergePassResult): boolean {
  if (!isRecord(result) || !Array.isArray(result.entries)) {
    return false;
  }
  for (const entry of result.entries as readonly unknown[]) {
    if (isRecord(entry) && typeof entry.reasonCode === 'string' && HALT_ENTRY_REASON_CODES.has(entry.reasonCode)) {
      return true;
    }
  }
  return false;
}

/** A non-negative safe integer count, or 0 for anything else. */
function settleCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** The reason code a settlement answer calls for; null means no reason code. */
function settlementReasonCode(answer: unknown): string | null {
  if (!isRecord(answer) || answer['outcome'] === 'refused') {
    return isRecord(answer) && answer['reasonCode'] === 'halted' ? SETTLEMENT_HALTED : 'queue-settle-refused';
  }
  const settled = settleCount(answer['settledMerged']) + settleCount(answer['settledClosed']);
  return settled > 0 ? `queue-settled-${settled}` : null;
}

/** The settlement window: min(job deadline, clock + 10 s), or null when time cannot be read or is gone. */
function settlementWindow(
  jobDeadlineIso: string,
  clock: () => string,
): { readonly deadlineIso: string; readonly waitMs: number } | null {
  try {
    const nowMs = Date.parse(clock());
    const jobDeadlineMs = Date.parse(jobDeadlineIso);
    if (!Number.isFinite(nowMs) || !Number.isFinite(jobDeadlineMs) || jobDeadlineMs <= nowMs) {
      return null;
    }
    const deadlineMs = Math.min(jobDeadlineMs, nowMs + SETTLEMENT_WINDOW_MS);
    const deadlineIso = deadlineMs === jobDeadlineMs ? jobDeadlineIso : new Date(deadlineMs).toISOString();
    return { deadlineIso, waitMs: deadlineMs - nowMs };
  } catch {
    return null;
  }
}

/** The settlement's answer: the reason code it calls for and whether the call is still running. */
interface SettlementOutcome {
  readonly reasonCode: string | null;
  /**
   * True when the call did not answer before its window: it is still running
   * and may yet write a queue transition, so the job's lease must stay held.
   */
  readonly inFlight: boolean;
}

/**
 * One bounded settlement call after a completed merge pass, under the job's
 * existing lease. Never throws; a refusal, a malformed or late answer yields
 * `queue-settle-refused`, a halt or an unreadable halt state yields
 * `queue-settle-halted`, and an unreadable deadline yields no reason code.
 * A call that does not answer before its window is left running (it cannot be
 * cancelled), so the answer says that it is still in flight and the caller
 * keeps the lease, as it does for a merge pass that timed out.
 * The hold only avoids overlapping work; a late write is safe without it. The
 * queue store starts no transition after the request deadline, waits a bounded
 * time for its file lock, and compares the row's revision inside that lock: a
 * row that anyone else moved in the meantime stays as they left it.
 */
async function settleQueueForPass(
  settle: Pick<SettleMergeQueueUseCase, 'settleMergeQueue'>,
  repository: DaemonRepositoryRef,
  jobDeadlineIso: string,
  clock: () => string,
  isHalted: () => Promise<boolean>,
): Promise<SettlementOutcome> {
  const window = settlementWindow(jobDeadlineIso, clock);
  if (window === null) {
    return { reasonCode: null, inFlight: false };
  }
  try {
    const answer: unknown = await withTimeout<unknown>(
      settle.settleMergeQueue({
        repository: { owner: repository.owner, repo: repository.repo },
        deadlineIso: window.deadlineIso,
        isHalted,
      }),
      window.waitMs,
      () => SETTLEMENT_TIMEOUT,
    );
    if (answer === SETTLEMENT_TIMEOUT) {
      return { reasonCode: 'queue-settle-refused', inFlight: true };
    }
    return { reasonCode: settlementReasonCode(answer), inFlight: false };
  } catch {
    return { reasonCode: 'queue-settle-refused', inFlight: false };
  }
}

/** One merge-pass job instance: wraps the merge pass for one repository. */
class MergePassJob implements DaemonJobPort {
  private reported: readonly JournalledKey[] = [];
  private settlementRunning = false;

  constructor(
    private readonly repository: DaemonRepositoryRef,
    private readonly mergePass: RunMergePassPort,
    readonly jobId: string,
    readonly leaseScope: string,
    private readonly settleMergeQueue?: Pick<SettleMergeQueueUseCase, 'settleMergeQueue'>,
    private readonly clock?: () => string,
    private readonly isSettlementHalted?: () => Promise<boolean>,
  ) {}

  /** The journal keys the last pass reported as journalled; [] before a pass. */
  get journalled(): readonly JournalledKey[] {
    return this.reported;
  }

  /**
   * True when the last pass left a settlement call running: it may still write
   * a queue transition, so the lease of this job must not be released.
   */
  get settlementInFlight(): boolean {
    return this.settlementRunning;
  }

  async pass(request: DaemonJobPassRequest): Promise<DaemonJobOutcome> {
    this.reported = [];
    this.settlementRunning = false;
    const result = await this.mergePass.runMergePass({
      repository: { owner: this.repository.owner, repo: this.repository.repo },
      repoDigest: this.repository.repoDigest,
      projectId: this.repository.projectId,
      policy: this.repository.policy,
      deadlineIso: request.deadlineIso,
    });
    this.reported = journalledKeys(result);
    const outcome = toDaemonJobOutcome(result);
    if (
      outcome.outcome !== 'completed' ||
      this.settleMergeQueue === undefined ||
      this.clock === undefined ||
      this.isSettlementHalted === undefined
    ) {
      return outcome;
    }
    // The entries alone cannot prove that there is no halt: a halted pass may
    // report none. The settlement therefore reads the halt state itself.
    if (mergePassHalted(result)) {
      return { ...outcome, reasonCode: SETTLEMENT_HALTED };
    }
    const settlement = await settleQueueForPass(
      this.settleMergeQueue,
      this.repository,
      request.deadlineIso,
      this.clock,
      this.isSettlementHalted,
    );
    this.settlementRunning = settlement.inFlight;
    return settlement.reasonCode === null ? outcome : { ...outcome, reasonCode: settlement.reasonCode };
  }
}

/** CO8's pass result → the DaemonJobOutcome the tick records; a malformed result is refused. */
function toChainRefreshJobOutcome(result: RefreshChainsResult): DaemonJobOutcome {
  if (!isRecord(result)) {
    return { outcome: 'refused', reasonCode: 'chain-refresh-malformed' };
  }
  switch (result.outcome) {
    case 'completed':
      return { outcome: 'completed', progressed: Array.isArray(result.chains) && result.chains.length > 0 };
    case 'budget-exhausted':
      return { outcome: 'budget-exhausted', progressed: false };
    case 'skipped':
      return {
        outcome: 'skipped',
        reasonCode: isSafeReasonCode(result.reasonCode) ? result.reasonCode : 'job-skipped',
      };
    case 'refused':
      return {
        outcome: 'refused',
        reasonCode: isSafeReasonCode(result.reasonCode) ? result.reasonCode : 'job-failed',
      };
    default:
      return { outcome: 'refused', reasonCode: 'chain-refresh-malformed' };
  }
}

/** Chain outcomes that count as settled work before a mid-pass halt. */
const SETTLED_CHAIN_OUTCOMES = new Set(['merged', 'up-to-date', 'conflict', 'branch-gone']);

/**
 * True only for a halt marker that positively reads as an operator halt:
 * `state === 'halted'` with a record that parses and has `halted === true`.
 * An unreadable, clear, off-contract, missing or throwing read is false.
 */
async function isOperatorHaltConfirmed(halt: Pick<ConductorHaltPort, 'read'> | null | undefined): Promise<boolean> {
  try {
    if (halt === undefined || halt === null) return false;
    const state: unknown = await halt.read();
    if (!isRecord(state) || state.state !== 'halted') return false;
    const read = readConductorHaltRecord(state.record);
    return read.ok && read.record.halted === true;
  } catch {
    return false;
  }
}

/** A confirmed-halted chain-refresh result → the skipped outcome, counting chains settled before the halt. */
function haltedSkipOutcome(result: RefreshChainsResult): DaemonJobOutcome {
  const chains: unknown = isRecord(result) ? result.chains : undefined;
  if (!Array.isArray(chains)) {
    return { outcome: 'refused', reasonCode: 'chain-refresh-malformed' };
  }
  const settled = (chains as readonly unknown[]).filter(
    (entry) => isRecord(entry) && typeof entry.outcome === 'string' && SETTLED_CHAIN_OUTCOMES.has(entry.outcome),
  ).length;
  return { outcome: 'skipped', reasonCode: settled > 0 ? `halted-after-${settled}` : 'halted' };
}

/**
 * One chain-refresh job instance: wraps the refresh use case for one repository (lane CO8).
 * A `'refused'` / `'halted'` result becomes `'skipped'` (`'halted'` or `'halted-after-<n>'`)
 * only when the halt dependency positively confirms an operator halt; any other refusal,
 * or an unconfirmed halt, stays refused.
 */
class ChainRefreshJob implements DaemonJobPort {
  constructor(
    private readonly repository: DaemonRepositoryRef,
    private readonly refresh: RefreshChainsPort,
    readonly jobId: string,
    readonly leaseScope: string,
    private readonly halt: Pick<ConductorHaltPort, 'read'> | undefined,
  ) {}

  async pass(request: DaemonJobPassRequest): Promise<DaemonJobOutcome> {
    const result = await this.refresh.runRefreshChains({
      repository: { owner: this.repository.owner, repo: this.repository.repo },
      projectId: this.repository.projectId,
      nowIso: request.nowIso,
      deadlineIso: request.deadlineIso,
    });
    const outcome = toChainRefreshJobOutcome(result);
    if (outcome.outcome !== 'refused' || outcome.reasonCode !== 'halted') {
      return outcome;
    }
    return (await isOperatorHaltConfirmed(this.halt)) ? haltedSkipOutcome(result) : outcome;
  }
}

/** CO11's pass result → the DaemonJobOutcome the tick records; a malformed result is refused. */
function toChainSweepJobOutcome(result: SweepChainsResult): DaemonJobOutcome {
  if (!isRecord(result)) {
    return { outcome: 'refused', reasonCode: 'chain-sweep-malformed' };
  }
  switch (result.outcome) {
    case 'completed':
      return { outcome: 'completed', progressed: false };
    case 'budget-exhausted':
      return { outcome: 'budget-exhausted', progressed: false };
    case 'dry-run':
      // A composed sweep job always runs in apply mode; a dry-run answer is a
      // malformed job, never a skip.
      return { outcome: 'refused', reasonCode: 'chain-sweep-malformed' };
    case 'incomplete':
      return {
        outcome: 'refused',
        reasonCode: isSafeReasonCode(result.reasonCode) ? result.reasonCode : 'chain-sweep-incomplete',
      };
    case 'refused':
      return {
        outcome: 'refused',
        reasonCode: isSafeReasonCode(result.reasonCode) ? result.reasonCode : 'job-failed',
      };
    default:
      return { outcome: 'refused', reasonCode: 'chain-sweep-malformed' };
  }
}

/**
 * One chain-sweep job instance: wraps the sweep use case for one repository in
 * apply mode (lane CO11). The use case still refuses every delete when the
 * record, the membership or a branch fails its contract.
 */
class ChainSweepJob implements DaemonJobPort {
  constructor(
    private readonly repository: DaemonRepositoryRef,
    private readonly sweep: SweepChainsPort,
    readonly jobId: string,
    readonly leaseScope: string,
  ) {}

  async pass(request: DaemonJobPassRequest): Promise<DaemonJobOutcome> {
    const result = await this.sweep.runSweepChains({
      repository: { owner: this.repository.owner, repo: this.repository.repo },
      projectId: this.repository.projectId,
      nowIso: request.nowIso,
      deadlineIso: request.deadlineIso,
      mode: 'apply',
    });
    return toChainSweepJobOutcome(result);
  }
}
/**
 * CO8a: one chain-refresh job instance when `policy.daemon.chainRefresh` is
 * `invalid`. The job never touches the forge: it raises one policy-level
 * attention item naming the key (refreshed on a repeat, never duplicated) and
 * is skipped with the typed outcome `chain-refresh-mode-invalid`. The merge
 * pass and every other job run normally regardless. A failed raise (refused
 * or throwing) refuses the job, so the tick exits non-zero and the operator is
 * alerted that the invalid mode was not surfaced.
 */
class ChainRefreshInvalidJob implements DaemonJobPort {
  constructor(
    private readonly repository: DaemonRepositoryRef,
    private readonly attention: Pick<ChainAttentionPort, 'raiseChainAttention'> | undefined,
    readonly jobId: string,
    readonly leaseScope: string,
  ) {}

  async pass(_request: DaemonJobPassRequest): Promise<DaemonJobOutcome> {
    const attention = this.attention;
    if (attention === undefined) {
      // Without the attention store no notification is possible: refuse rather
      // than report a harmless skip.
      return { outcome: 'refused', reasonCode: 'chain-refresh-attention-unavailable' };
    }
    let raised: RaiseChainAttentionResult;
    try {
      raised = await attention.raiseChainAttention({
        projectId: this.repository.projectId,
        repository: { owner: this.repository.owner, repo: this.repository.repo },
        kind: 'chain-refresh-mode-invalid',
      });
    } catch {
      // A throwing raise means the operator was not notified: refuse the job so
      // the tick reports it and exits non-zero.
      return { outcome: 'refused', reasonCode: 'chain-refresh-attention-failed' };
    }
    if (raised.outcome !== 'raised' && raised.outcome !== 'refreshed' && raised.outcome !== 'reopened') {
      // The store refused the raise: refuse the job so the operator learns the
      // invalid mode was not surfaced.
      return { outcome: 'refused', reasonCode: 'chain-refresh-attention-refused' };
    }
    return { outcome: 'skipped', reasonCode: 'chain-refresh-mode-invalid' };
  }
}

/** The registry that expands the configured repositories into one merge-pass job instance each. */
export class DaemonJobRegistry {
  constructor(private readonly deps: DaemonJobRegistryDependencies) {}

  /**
   * One merge-pass job instance per valid repository, in request order; a repeated
   * digest keeps the first. When the chain-refresh mode is `invalid`, one skipped
   * chain-refresh job instance (CO8a) per valid repository follows the merge-pass
   * jobs; otherwise, when the chain-refresh use case is present, one real
   * chain-refresh job instance per valid repository follows them. A chain-sweep
   * job follows when configured, and the replan-digest singleton is always last.
   */
  instances(repositories: readonly DaemonRepositoryRef[]): readonly DaemonJobPort[] {
    const instances: DaemonJobPort[] = [];
    const seen = new Set<string>();
    for (const repository of repositories) {
      if (!isUsableRepository(repository) || seen.has(repository.repoDigest)) {
        continue;
      }
      const parsed = parseDaemonJobId(mergePassJobId(repository.repoDigest));
      if (parsed === null || parsed.kind !== 'merge-pass') {
        continue;
      }
      seen.add(repository.repoDigest);
      instances.push(
        new MergePassJob(
          repository,
          this.deps.mergePass,
          parsed.jobId,
          parsed.leaseScope,
          this.deps.settleMergeQueue,
          this.deps.clock,
          this.deps.isSettlementHalted,
        ),
      );
    }
    if (this.deps.chainRefreshMode === 'invalid') {
      const refreshSeen = new Set<string>();
      for (const repository of repositories) {
        if (!isUsableRepository(repository) || refreshSeen.has(repository.repoDigest)) {
          continue;
        }
        const parsed = parseDaemonJobId(chainRefreshJobId(repository.repoDigest));
        if (parsed === null || parsed.kind !== 'chain-refresh') {
          continue;
        }
        refreshSeen.add(repository.repoDigest);
        instances.push(
          new ChainRefreshInvalidJob(repository, this.deps.chainAttention, parsed.jobId, parsed.leaseScope),
        );
      }
    } else if (this.deps.chainRefresh !== undefined) {
      const refreshSeen = new Set<string>();
      for (const repository of repositories) {
        if (!isUsableRepository(repository) || refreshSeen.has(repository.repoDigest)) {
          continue;
        }
        const parsed = parseDaemonJobId(chainRefreshJobId(repository.repoDigest));
        if (parsed === null || parsed.kind !== 'chain-refresh') {
          continue;
        }
        refreshSeen.add(repository.repoDigest);
        instances.push(
          new ChainRefreshJob(repository, this.deps.chainRefresh, parsed.jobId, parsed.leaseScope, this.deps.halt),
        );
      }
    }
    if (this.deps.chainSweep !== undefined) {
      const sweepSeen = new Set<string>();
      for (const repository of repositories) {
        if (!isUsableRepository(repository) || sweepSeen.has(repository.repoDigest)) {
          continue;
        }
        const parsed = parseDaemonJobId(chainSweepJobId(repository.repoDigest));
        if (parsed === null || parsed.kind !== 'chain-sweep') {
          continue;
        }
        sweepSeen.add(repository.repoDigest);
        instances.push(new ChainSweepJob(repository, this.deps.chainSweep, parsed.jobId, parsed.leaseScope));
      }
    }
    if (this.deps.replanDigest !== undefined) {
      instances.push(this.deps.replanDigest);
    }
    return instances;
  }
}

/** The request after validation: every field the tick reads, in its checked form. */
interface ValidTickRequest {
  readonly tickId: string;
  readonly repositories: readonly DaemonRepositoryRef[];
  readonly budgetSeconds: number;
  readonly deadlineIso: string | undefined;
  readonly intervalSeconds: number | undefined;
  readonly settleSeconds: number | undefined;
  readonly jobFilter: readonly string[] | undefined;
  readonly forgeReachable: boolean;
}

type TickRequestCheck =
  | { readonly ok: true; readonly request: ValidTickRequest }
  | { readonly ok: false; readonly tickId: string; readonly reasonCode: string };

/** True when a repository with a live policy is configured a second time under its other name. */
function hasLiveRepositoryUnderTwoNames(repositories: readonly DaemonRepositoryRef[]): boolean {
  return repositories.some(
    (live) =>
      live.policy.shadow !== true &&
      repositories.some((other) => other !== live && hasRepositoryUnderTwoNames([live, other])),
  );
}

function checkRepositories(value: unknown): string | null {
  if (!Array.isArray(value) || value.length > MAX_REPOSITORIES) {
    return 'invalid-repositories';
  }
  const digests = new Set<string>();
  const names = new Set<string>();
  const repositories: DaemonRepositoryRef[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      return 'invalid-repository';
    }
    const repository: unknown = value[index];
    if (!isUsableRepository(repository)) {
      return 'invalid-repository';
    }
    const name = `${repository.owner}/${repository.repo}`.toLowerCase();
    if (digests.has(repository.repoDigest) || names.has(name)) {
      return 'duplicate-repository';
    }
    digests.add(repository.repoDigest);
    names.add(name);
    repositories.push(repository);
  }
  return hasLiveRepositoryUnderTwoNames(repositories) ? 'duplicate-repository' : null;
}

function isValidBudgetSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= DAEMON_MAX_BUDGET_SECONDS
  );
}

function isValidInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_INTERVAL_SECONDS;
}

function isValidSettle(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SETTLE_SECONDS;
}

function isValidJobFilter(value: unknown): value is readonly string[] | undefined {
  if (value === undefined) {
    return true;
  }
  if (!Array.isArray(value) || value.length > MAX_JOB_FILTER_ITEMS) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_JOB_ID_LENGTH) {
      return false;
    }
  }
  return true;
}

/**
 * `work`, or `onTimeout()` when it has not settled within `ms`. The timer is
 * always cleared; `work` is not cancelled, and a later rejection is absorbed.
 */
async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A rejection after the race has already settled through the timer is
    // absorbed here: the losing branch of the race must never be unhandled.
    void work.catch(() => undefined);
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), Math.min(ms, MAX_TIMER_MS));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Own keys that name the prototype chain; a request carrying one is refused. */
const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

/** Validates the whole runtime request; the first failing field names the refusal. */
function checkTickRequest(raw: unknown): TickRequestCheck {
  if (!isRecord(raw)) {
    return { ok: false, tickId: '', reasonCode: 'invalid-request' };
  }
  const tickId = typeof raw.tickId === 'string' ? raw.tickId : '';
  const refuse = (reasonCode: string): TickRequestCheck => ({ ok: false, tickId, reasonCode });
  if (PROTOTYPE_KEYS.some((key) => Object.hasOwn(raw, key))) {
    return refuse('invalid-request');
  }
  if (!DAEMON_TICK_ID_PATTERN.test(tickId)) {
    return refuse('invalid-tick-id');
  }
  const budgetSeconds = raw.budgetSeconds ?? DAEMON_DEFAULT_BUDGET_SECONDS;
  if (!isValidBudgetSeconds(budgetSeconds)) {
    return refuse('invalid-budget');
  }
  const repositoryProblem = checkRepositories(raw.repositories);
  if (repositoryProblem !== null) {
    return refuse(repositoryProblem);
  }
  if (raw.deadlineIso !== undefined && (typeof raw.deadlineIso !== 'string' || !isZonedIsoDateTime(raw.deadlineIso))) {
    return refuse('invalid-deadline');
  }
  if (raw.intervalSeconds !== undefined && !isValidInterval(raw.intervalSeconds)) {
    return refuse('invalid-interval');
  }
  if (raw.settleSeconds !== undefined && !isValidSettle(raw.settleSeconds)) {
    return refuse('invalid-settle');
  }
  if (!isValidJobFilter(raw.jobFilter)) {
    return refuse('invalid-job-filter');
  }
  if (typeof raw.forgeReachable !== 'boolean') {
    return refuse('forge-probe-missing');
  }
  return {
    ok: true,
    request: {
      tickId,
      repositories: raw.repositories as readonly DaemonRepositoryRef[],
      budgetSeconds,
      deadlineIso: raw.deadlineIso as string | undefined,
      intervalSeconds: raw.intervalSeconds as number | undefined,
      settleSeconds: raw.settleSeconds as number | undefined,
      jobFilter: raw.jobFilter,
      forgeReachable: raw.forgeReachable,
    },
  };
}

/** One planned job run: the outcome plus the timing, lease and journal facts the records need. */
interface JobRun {
  readonly jobId: string;
  readonly digest: string | null;
  readonly outcome: DaemonJobOutcome;
  readonly leaseFence: number | null;
  readonly startedAtIso: string;
  readonly finishedAtIso: string;
  readonly journalled: readonly JournalledKey[];
}

/** The merge queue as read once after the jobs; `readable` false carries the previous numbers. */
interface QueueView {
  readonly readable: boolean;
  readonly entries: readonly MergeQueueEntryRecord[];
}

/** The per-tick state every step shares. */
interface TickContext {
  readonly request: ValidTickRequest;
  readonly nowIso: string;
  readonly deadlineIso: string;
  readonly previousStatus: DaemonStatusRecord | null;
  /** The tick clock after the start: a throwing or malformed reading falls back to the last good one. */
  readonly clock: () => string;
  /** Set when a deadline-sensitive fresh read failed: the budget is then treated as exhausted. */
  readonly state: { budgetSpent: boolean };
}

export class RunDaemonTickUseCase implements RunDaemonTickPort {
  constructor(private readonly deps: RunDaemonTickDependencies) {}

  /**
   * The never-throws contract: the request is copied once as plain data, so no
   * accessor or Proxy trap of the caller's object ever runs; malformed input and
   * failing ports become typed refusals inside the steps; this guard is the last
   * resort for anything else. The tick itself runs under an outer deadline, so a
   * port call that never settles cannot stall the caller. A run abandoned that
   * way is not cancelled.
   */
  async runTick(request: RunDaemonTickRequest): Promise<RunDaemonTickResult> {
    let tickId = '';
    try {
      const snapshot = snapshotPlainData(request, this.deps.isProxy);
      if (!snapshot.ok) {
        return refused(tickId, 'invalid-request');
      }
      const checked = checkTickRequest(snapshot.value);
      if (!checked.ok) {
        return refused(checked.tickId, checked.reasonCode);
      }
      const valid = checked.request;
      tickId = valid.tickId;
      const nowIso = this.readClock();
      const deadlineIso =
        nowIso === null ? null : (valid.deadlineIso ?? computeTickDeadlineIso(nowIso, valid.budgetSeconds));
      if (nowIso === null || deadlineIso === null) {
        return refused(tickId, 'invalid-clock');
      }
      const outerMs =
        Math.max(TICK_MIN_RUN_MS, Date.parse(deadlineIso) - Date.parse(nowIso)) + TICK_DEADLINE_GRACE_MS;
      return await withTimeout(this.runTickInner(valid, nowIso, deadlineIso), outerMs, () =>
        refused(valid.tickId, 'tick-timed-out'),
      );
    } catch {
      return refused(tickId, 'tick-failed');
    }
  }

  private async runTickInner(
    request: ValidTickRequest,
    nowIso: string,
    deadlineIso: string,
  ): Promise<RunDaemonTickResult> {
    const previous = await this.readPreviousStatus();
    if (previous === 'unreadable') {
      return refused(request.tickId, 'status-unreadable');
    }
    const ctx: TickContext = {
      request,
      nowIso,
      deadlineIso,
      previousStatus: previous,
      clock: this.tickClock(nowIso),
      state: { budgetSpent: false },
    };

    const jobs = new DaemonJobRegistry({
      mergePass: this.deps.mergePass,
      ...(this.deps.chainRefresh !== undefined ? { chainRefresh: this.deps.chainRefresh } : {}),
      ...(this.deps.chainRefreshMode !== undefined ? { chainRefreshMode: this.deps.chainRefreshMode } : {}),
      ...(this.deps.chainAttention !== undefined ? { chainAttention: this.deps.chainAttention } : {}),
      ...(this.deps.chainSweep !== undefined ? { chainSweep: this.deps.chainSweep } : {}),
      ...(this.deps.replanDigest !== undefined ? { replanDigest: this.deps.replanDigest } : {}),
      ...(this.deps.settleMergeQueue !== undefined ? { settleMergeQueue: this.deps.settleMergeQueue } : {}),
      halt: this.deps.halt,
      clock: () => this.readSettlementClock(),
      isSettlementHalted: () => isTrainStepBlocked(this.deps, true, this.deps.isProxy),
    }).instances(request.repositories);
    const plan = await this.plan(ctx, jobs);
    await this.settle(ctx, plan.settleDelayMs);
    if (plan.paused) {
      return this.finishPaused(ctx, plan);
    }

    const runs = await this.runPlannedJobs(ctx, plan.entries, jobs);
    const queue = await this.readQueue(ctx);
    const jobRecords = this.jobRecords(runs, queue, ctx.previousStatus, request.repositories);
    const finishedAtIso = ctx.clock();
    const written = await this.writeStatus({
      tickId: request.tickId,
      startedAtIso: nowIso,
      finishedAtIso,
      paused: false,
      halted: plan.halted,
      forgeReachable: plan.forgeReachable,
      jobs: jobRecords,
      repositories: this.repositoryRecords(jobs, runs, queue, ctx.previousStatus),
      notifierCursor: ctx.previousStatus?.notifierCursor ?? null,
    });
    if (written === null) {
      return refused(request.tickId, 'status-write-failed');
    }

    await this.project(ctx, runs, finishedAtIso);
    return {
      outcome: 'completed',
      exitCode: tickExitCodeForJobs(jobRecords),
      tickId: request.tickId,
      status: written,
      jobs: jobRecords,
    };
  }

  /** The markers and the forge verdict → the domain plan. Forge-touching jobs run only on a passing probe and a configured transport. */
  private async plan(ctx: TickContext, jobs: readonly DaemonJobPort[]): Promise<DaemonTickPlan> {
    const pause = await this.readPause();
    const halt = await this.readHalt();
    const forgeReachable = ctx.request.forgeReachable && this.forgeConfigured();
    return planDaemonTick({
      candidates: jobs.map((job) => job.jobId),
      previousStatus: ctx.previousStatus,
      pause,
      halt,
      forgeReachable,
      nowIso: ctx.nowIso,
      intervalSeconds: ctx.request.intervalSeconds,
      settleSeconds: ctx.request.settleSeconds,
      jobFilter: ctx.request.jobFilter,
    });
  }

  /**
   * The settle never outlasts the tick: cap it to the time left before the deadline, measured at the moment of
   * the sleep (the status, pause and halt reads before it already spent part of the budget), skip it when none is left.
   * Fail closed: when the fresh clock read throws or is malformed the time left is unknown, so the settle is skipped
   * and the budget counts as exhausted (every job then ends `budget-exhausted`), never measured from the start time.
   */
  private async settle(ctx: TickContext, settleDelayMs: number): Promise<void> {
    if (settleDelayMs <= 0) {
      return;
    }
    const freshNow = this.readClock();
    if (freshNow === null) {
      ctx.state.budgetSpent = true;
      return;
    }
    const settleMs = Math.min(settleDelayMs, Math.max(0, Date.parse(ctx.deadlineIso) - Date.parse(freshNow)));
    if (settleMs > 0) {
      await (this.deps.sleep ?? defaultSleep)(settleMs);
    }
  }

  /** A paused tick writes a paused status carrying the previous repositories and runs nothing. */
  private async finishPaused(ctx: TickContext, plan: DaemonTickPlan): Promise<RunDaemonTickResult> {
    const written = await this.writeStatus({
      tickId: ctx.request.tickId,
      startedAtIso: ctx.nowIso,
      finishedAtIso: ctx.clock(),
      paused: true,
      halted: plan.halted,
      forgeReachable: null,
      jobs: [],
      repositories: ctx.previousStatus?.repositories ?? [],
      notifierCursor: ctx.previousStatus?.notifierCursor ?? null,
    });
    if (written === null) {
      return refused(ctx.request.tickId, 'status-write-failed');
    }
    return { outcome: 'completed', exitCode: 0, tickId: ctx.request.tickId, status: written, jobs: [] };
  }

  /** A fresh clock reading for settlement: unlike the stamping clock, an unreadable clock throws. */
  private readSettlementClock(): string {
    const value = this.readClock();
    if (value === null) {
      throw new Error('clock-unreadable');
    }
    return value;
  }

  /** The tick clock's first reading; null for a throwing or malformed clock. */
  private readClock(): string | null {
    try {
      const value = this.deps.now?.() ?? new Date().toISOString();
      return isZonedIsoDateTime(value) ? value : null;
    } catch {
      return null;
    }
  }

  /** Later readings: a throwing or malformed clock keeps the last good reading, so every stamp stays valid. */
  private tickClock(startIso: string): () => string {
    let last = startIso;
    return () => {
      const value = this.readClock();
      if (value !== null) {
        last = value;
      }
      return last;
    };
  }

  /** The previous status, null when known absent, `unreadable` for an unreadable, malformed or failing store. */
  private async readPreviousStatus(): Promise<DaemonStatusRecord | null | 'unreadable'> {
    let read: DaemonStatusFileRead;
    try {
      read = await this.deps.status.read();
    } catch {
      return 'unreadable';
    }
    if (isRecord(read) && read.status === 'missing') {
      return null;
    }
    if (isRecord(read) && read.status === 'ok') {
      return validStatusRecord(read.record) ?? 'unreadable';
    }
    return 'unreadable';
  }

  private async readPause(): Promise<DaemonPauseState> {
    try {
      const state = normalizePause(await this.deps.pause.read());
      // KA3-1, fail closed: a clear daemon pause still counts as paused when
      // the killall train pause reads paused or unreadable.
      if (state.state !== 'unreadable' && (await isKillallTrainPaused(this.deps.killallTrainPause, this.deps.isProxy))) {
        return { state: 'unreadable' };
      }
      return state;
    } catch {
      return { state: 'unreadable' };
    }
  }

  private async readHalt(): Promise<ConductorHaltState> {
    try {
      const state = normalizeHalt(await this.deps.halt.read());
      // KA3-1, fail closed: a clear conductor halt still counts as halted when
      // the killall halt marker reads halted or unreadable.
      if (state.state !== 'halted' && state.state !== 'unreadable' && (await isKillallHalted(this.deps.killallHalt, this.deps.isProxy))) {
        return { state: 'unreadable' };
      }
      return state;
    } catch {
      return { state: 'unreadable' };
    }
  }

  private forgeConfigured(): boolean {
    try {
      return this.deps.forge.isConfigured() === true;
    } catch {
      return false;
    }
  }

  /**
   * The status write; null when the store refuses, answers malformed or fails.
   * A failure after the store persisted is indistinguishable from one before,
   * so null means "no confirmed write", not "nothing on disk".
   */
  private async writeStatus(input: BuildDaemonStatusInput): Promise<DaemonStatusRecord | null> {
    let written: DaemonStatusRead;
    try {
      written = await this.deps.status.write(input);
    } catch {
      return null;
    }
    return isRecord(written) && written.ok === true ? validStatusRecord(written.record) : null;
  }

  /** Every planned entry in order: a forge skip is recorded without a lease; a run goes through runOneJob. */
  private async runPlannedJobs(
    ctx: TickContext,
    entries: readonly DaemonPlannedJobEntry[],
    jobs: readonly DaemonJobPort[],
  ): Promise<JobRun[]> {
    const jobById = new Map<string, DaemonJobPort>(jobs.map((job) => [job.jobId, job]));
    const runs: JobRun[] = [];
    for (const entry of entries) {
      const job = jobById.get(entry.job.jobId);
      if (entry.action === 'skip' || job === undefined) {
        const at = ctx.clock();
        const outcome: DaemonJobOutcome =
          entry.action === 'skip' ? entry.outcome : { outcome: 'refused', reasonCode: 'job-failed' };
        runs.push(this.run(entry.job, outcome, null, at, at));
        continue;
      }
      runs.push(await this.runOneJob(ctx, job, entry.job));
    }
    return runs;
  }

  private run(
    parsed: ParsedDaemonJobId,
    outcome: DaemonJobOutcome,
    leaseFence: number | null,
    startedAtIso: string,
    finishedAtIso: string,
    journalled: readonly JournalledKey[] = [],
  ): JobRun {
    return {
      jobId: parsed.jobId,
      digest: parsed.kind === 'merge-pass' ? parsed.repoDigest : null,
      outcome,
      leaseFence,
      startedAtIso,
      finishedAtIso,
      journalled,
    };
  }

  /** One job run: budget guard, lease CAS, the pass under the deadline, release. */
  private async runOneJob(ctx: TickContext, job: DaemonJobPort, parsed: ParsedDaemonJobId): Promise<JobRun> {
    const startedAtIso = ctx.clock();
    if (!this.hasBudget(ctx, startedAtIso)) {
      return this.run(parsed, { outcome: 'budget-exhausted', progressed: false }, null, startedAtIso, ctx.clock());
    }
    const taken = await this.takeLease(ctx, job.leaseScope, startedAtIso);
    if (!taken.ok) {
      return this.run(parsed, taken.outcome, null, startedAtIso, ctx.clock());
    }

    let outcome: DaemonJobOutcome;
    let timedOut = false;
    try {
      const remainingMs = this.jobTimeoutMs(ctx, taken.leaseUntilIso);
      outcome = await withTimeout<DaemonJobOutcome>(
        job.pass({ nowIso: startedAtIso, deadlineIso: ctx.deadlineIso }).then(normalizeJobOutcome),
        remainingMs,
        () => {
          timedOut = true;
          ctx.state.budgetSpent = true;
          return { outcome: 'refused', reasonCode: 'job-timed-out' };
        },
      );
    } catch {
      outcome = { outcome: 'refused', reasonCode: 'job-failed' };
    }
    if (timedOut) {
      const timedOutAtIso = ctx.clock();
      await this.extendTimedOutLease(ctx, job.leaseScope, taken.fence, timedOutAtIso);
    } else if (job instanceof MergePassJob && job.settlementInFlight) {
      // A settlement that did not answer in time may still write one queue
      // transition: hold the lease for the usual time after a timeout. A write
      // later than that is still decided by the store's revision check.
      await this.extendTimedOutLease(ctx, job.leaseScope, taken.fence, ctx.clock());
    } else {
      const released = await this.releaseLease(ctx, job.leaseScope, taken.fence);
      if (!released && outcome.outcome !== 'refused') {
        // The pass ran but its lease may still be held (or had lapsed): surface it.
        outcome = { outcome: 'refused', reasonCode: 'lease-release-failed' };
      }
    }
    // On a timeout the lease is renewed past the next tick: releasing it would
    // let a next tick take the same scope while the timed-out pass may still
    // be running.
    const journalled = job instanceof MergePassJob ? job.journalled : [];
    return this.run(parsed, outcome, taken.fence, startedAtIso, ctx.clock(), journalled);
  }

  /**
   * The pass timeout: the deadline plus its grace, but never past the job
   * lease's own expiry less the time one lease call may take. A pass that
   * timed out only after its lease lapsed could not renew that lease, and the
   * next tick would take the scope while the pass still runs. At the longest
   * budget (600 s) the lease window is the longest lease (600 s) and lapses
   * before the deadline's grace (602 s) ends, so the lease expiry wins: the
   * pass times out at 595 s, while its lease is still held.
   */
  private jobTimeoutMs(ctx: TickContext, leaseUntilIso: string): number {
    const nowIso = ctx.clock();
    const deadlineMs = Math.max(1, Date.parse(ctx.deadlineIso) - Date.parse(nowIso)) + JOB_DEADLINE_GRACE_MS;
    const leaseMs = Date.parse(leaseUntilIso) - Date.parse(nowIso) - LEASE_RELEASE_MIN_TIMEOUT_MS;
    return Math.max(1, Math.min(deadlineMs, leaseMs));
  }

  /** D-DT9: a call whose remaining time is under 2 s is not started. */
  private hasBudget(ctx: TickContext, nowIso: string): boolean {
    if (ctx.state.budgetSpent) {
      return false;
    }
    return computeCallBudget({
      nowIso,
      deadlineIso: ctx.deadlineIso,
      normalTimeoutMs: DAEMON_CALL_MIN_REMAINING_MS,
    }).allowed;
  }

  /**
   * The window a job lease covers: the tick budget plus its grace, never
   * longer than the longest lease a holder may take. The take and the
   * timed-out renewal share it, so neither asks for a window the lease rules
   * refuse and the renewal can never outlive the longest lease.
   */
  private jobLeaseWindowMs(ctx: TickContext): number {
    return Math.min(LANE_RUN_LEASE_MAX_MS, (ctx.request.budgetSeconds + 10) * 1000);
  }

  /** The lease CAS: the domain decides, the port writes; a failing port refuses the job. */
  private async takeLease(
    ctx: TickContext,
    scope: string,
    startedAtIso: string,
  ): Promise<
    | { readonly ok: true; readonly fence: number; readonly leaseUntilIso: string }
    | { readonly ok: false; readonly outcome: DaemonJobOutcome }
  > {
    const leaseUntilIso = new Date(Date.parse(startedAtIso) + this.jobLeaseWindowMs(ctx)).toISOString();
    const unreadable = { ok: false, outcome: { outcome: 'refused', reasonCode: 'lease-unreadable' } } as const;
    let current: DaemonLeaseRecord | null;
    try {
      current = await this.deps.lease.read(scope);
    } catch {
      return unreadable;
    }
    if (current !== null && !isRecord(current)) {
      return unreadable;
    }
    const acquireRequest = {
      holderId: ctx.request.tickId,
      observedFence: current?.fence ?? 0,
      leaseUntilIso,
      nowIso: startedAtIso,
    };
    const decision = decideDaemonJobLease(toLaneRunLease(current), acquireRequest, scope);
    if (decision.action !== 'acquired') {
      return { ok: false, outcome: decision.outcome };
    }
    let answer: AcquireAnswer;
    try {
      // The call and every read of its answer sit in one guard: a throwing port
      // or a throwing getter on its answer is "may have written".
      answer = classifyAcquire(await this.deps.lease.acquire({ scope, ...acquireRequest }), decision.lease);
    } catch {
      answer = { kind: 'may-have-written' };
    }
    if (answer.kind === 'held') {
      return { ok: true, fence: decision.lease.fence, leaseUntilIso };
    }
    if (answer.kind === 'not-written') {
      return { ok: false, outcome: answer.outcome };
    }
    // Not exactly the decided lease, yet the write may have landed: release the fence the domain expected.
    await this.releaseLease(ctx, scope, decision.lease.fence);
    return unreadable;
  }

  /**
   * The release runs for every job that settled under its deadline (completing,
   * refusing or throwing): it is the tick's own bookkeeping and a lease left
   * behind would block the next tick. A timed-out pass skips it, so its lease
   * stays held until it naturally expires. False when the port refuses, fails
   * or does not answer in time.
   */
  private async releaseLease(ctx: TickContext, scope: string, fence: number): Promise<boolean> {
    try {
      const nowIso = ctx.clock();
      const remainingMs = ctx.state.budgetSpent ? 0 : Date.parse(ctx.deadlineIso) - Date.parse(nowIso);
      const timeoutMs = Number.isFinite(remainingMs)
        ? Math.max(LEASE_RELEASE_MIN_TIMEOUT_MS, remainingMs)
        : LEASE_RELEASE_MIN_TIMEOUT_MS;
      const released: unknown = await withTimeout<unknown>(
        this.deps.lease.release({
          scope,
          holderId: ctx.request.tickId,
          fence,
          nowIso,
        }),
        timeoutMs,
        () => {
          ctx.state.budgetSpent = true;
          return null;
        },
      );
      const lease = isRecord(released) && released.outcome === 'ok' ? released.lease : null;
      return (
        isRecord(lease) && lease.scope === scope && lease.holderId === ctx.request.tickId && lease.fence === fence
      );
    } catch {
      return false;
    }
  }

  /**
   * On a timeout — of the pass itself or of a settlement that is still running
   * — renew the held lease from the timeout instant so it outlasts the next
   * tick: the renewed lease is held for at least the next tick's spacing and
   * never longer than the longest lease. A missing, refusing, throwing or slow
   * renew is swallowed: the original lease stays held and is never released.
   */
  private async extendTimedOutLease(
    ctx: TickContext,
    scope: string,
    fence: number,
    timedOutAtIso: string,
  ): Promise<void> {
    if (typeof this.deps.lease.renew !== 'function') {
      return;
    }
    const holdMs = Math.max(TIMED_OUT_LEASE_HOLD_MS, this.jobLeaseWindowMs(ctx));
    const leaseUntilIso = new Date(Date.parse(timedOutAtIso) + holdMs).toISOString();
    try {
      await withTimeout<unknown>(
        this.deps.lease.renew({ scope, holderId: ctx.request.tickId, fence, leaseUntilIso, nowIso: timedOutAtIso }),
        LEASE_RELEASE_MIN_TIMEOUT_MS,
        () => null,
      );
    } catch {
      // The original lease remains held; never release it on a timeout.
    }
  }

  /** The merge queue, read once under the budget; a failed or unbudgeted read carries the previous numbers. */
  private async readQueue(ctx: TickContext): Promise<QueueView> {
    if (!this.hasBudget(ctx, ctx.clock())) {
      return { readable: false, entries: [] };
    }
    try {
      const entries = await this.deps.queue.listMergeEntries({ deadlineIso: ctx.deadlineIso });
      return Array.isArray(entries) ? { readable: true, entries } : { readable: false, entries: [] };
    } catch {
      return { readable: false, entries: [] };
    }
  }

  /**
   * The projection: per run, the journal entries its pass appended during the
   * tick, then its job outcome. Never fails the tick; the projection is
   * regenerable from the journal (plan §3.1).
   */
  private async project(ctx: TickContext, runs: readonly JobRun[], finishedAtIso: string): Promise<void> {
    try {
      const records: DaemonEventRecord[] = [];
      for (const run of runs) {
        records.push(...(await this.journalEvents(ctx, run)));
        const event = projectJobOutcomeToDaemonEvent({
          eventId: this.deps.newUlid(),
          tickId: ctx.request.tickId,
          jobId: run.jobId,
          jobOutcome: run.outcome,
          recordedAtIso: finishedAtIso,
        });
        if (event.ok) {
          records.push(event.record);
        }
      }
      if (records.length > 0) {
        await this.deps.events.append(records);
      }
    } catch {
      // a projection failure never fails the tick
    }
  }

  /** One run's journal intent/result lines, each key read once under the budget. */
  private async journalEvents(ctx: TickContext, run: JobRun): Promise<DaemonEventRecord[]> {
    const records: DaemonEventRecord[] = [];
    const seen = new Set<string>();
    for (const journalled of run.journalled) {
      if (seen.has(journalled.key)) {
        continue;
      }
      seen.add(journalled.key);
      if (!this.hasBudget(ctx, ctx.clock())) {
        break;
      }
      const complete = await this.projectKey(ctx, run, journalled, records);
      if (!complete) {
        break;
      }
    }
    return records;
  }

  /** One key's lines appended during the tick, each under the budget; false when the budget ran out. */
  private async projectKey(
    ctx: TickContext,
    run: JobRun,
    journalled: JournalledKey,
    records: DaemonEventRecord[],
  ): Promise<boolean> {
    let entries: readonly unknown[];
    try {
      entries = await this.deps.journal.listForKey(journalled.key);
    } catch {
      return true;
    }
    const fresh = (Array.isArray(entries) ? entries : []).filter((entry) => appendedAfter(entry, run.startedAtIso));
    for (const entry of fresh) {
      if (!this.hasBudget(ctx, ctx.clock())) {
        return false;
      }
      const event = projectJournalEntryToDaemonEvent({
        eventId: this.deps.newUlid(),
        tickId: ctx.request.tickId,
        jobId: run.jobId,
        journalEntry: entry as Parameters<typeof projectJournalEntryToDaemonEvent>[0]['journalEntry'],
        queueEntryId: journalled.entryId,
      });
      if (event.ok) {
        records.push(event.record);
      }
    }
    return true;
  }

  /**
   * The reason code of one run: a code already given by the pass or the
   * settlement stays; a completed live pass adds the count of live rows under
   * the other name of its repository. An unread queue adds nothing: the next
   * tick reads it again.
   */
  private passReasonCode(
    run: JobRun,
    queue: QueueView,
    repositories: readonly DaemonRepositoryRef[],
  ): string | null {
    const existing = 'reasonCode' in run.outcome ? run.outcome.reasonCode ?? null : null;
    if (existing !== null || run.outcome.outcome !== 'completed' || !queue.readable) {
      return existing;
    }
    const repository = repositories.find((candidate) => candidate.repoDigest === run.digest);
    if (repository === undefined || repository.policy.shadow === true) {
      return null;
    }
    const count = entriesUnderAnotherName(queue.entries, repositories).filter((entry) =>
      sameRepositoryRef(entry.repository, repository),
    ).length;
    return count > 0 ? `rows-under-other-name-${count}` : null;
  }

  /** One DaemonJobStatusRecord per run, in the order the jobs ran. */
  private jobRecords(
    runs: readonly JobRun[],
    queue: QueueView,
    previousStatus: DaemonStatusRecord | null,
    repositories: readonly DaemonRepositoryRef[],
  ): DaemonJobStatusRecord[] {
    return runs.map((run) => {
      const previousJob = previousStatus?.jobs.find((record) => record.jobId === run.jobId);
      let nextNotBeforeIso: string | null;
      if (!queue.readable) {
        nextNotBeforeIso = previousJob?.nextNotBeforeIso ?? null;
      } else {
        nextNotBeforeIso = run.digest === null ? null : earliestNotBeforeIso(queue.entries, run.digest);
      }
      const durationMs = Date.parse(run.finishedAtIso) - Date.parse(run.startedAtIso);
      return {
        jobId: run.jobId,
        outcome: run.outcome.outcome,
        reasonCode: this.passReasonCode(run, queue, repositories),
        leaseFence: run.leaseFence,
        durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0,
        nextNotBeforeIso,
        consecutiveBudgetExhausted: nextConsecutiveBudgetExhausted(
          previousJob?.consecutiveBudgetExhausted ?? 0,
          run.outcome.outcome,
        ),
      };
    });
  }

  /**
   * One DaemonRepositoryStatusRecord per registry instance, in the registry's
   * order, whether or not the job filter ran it: a job that did not run keeps
   * its previous `lastServedAtIso`.
   */
  private repositoryRecords(
    jobs: readonly DaemonJobPort[],
    runs: readonly JobRun[],
    queue: QueueView,
    previousStatus: DaemonStatusRecord | null,
  ): DaemonRepositoryStatusRecord[] {
    const records: DaemonRepositoryStatusRecord[] = [];
    for (const instance of jobs) {
      const parsed = parseDaemonJobId(instance.jobId);
      if (parsed === null || parsed.kind !== 'merge-pass') {
        continue;
      }
      const run = runs.find((candidate) => candidate.jobId === instance.jobId);
      const passRanAtIso = run === undefined || run.outcome.outcome === 'skipped' ? null : run.startedAtIso;
      const digest = parsed.repoDigest;
      const previousRepository = previousStatus?.repositories.find((record) => record.repoDigest === digest);
      records.push({
        repoDigest: digest,
        lastServedAtIso: resolveRepoLastServedAtIso(previousRepository?.lastServedAtIso ?? null, passRanAtIso),
        ...queueNumbers(queue, digest, previousRepository),
      });
    }
    return records;
  }
}

/** The queue numbers of one repository, or the previous record's when the queue was not read. */
function queueNumbers(
  queue: QueueView,
  digest: string,
  previous: DaemonRepositoryStatusRecord | undefined,
): Omit<DaemonRepositoryStatusRecord, 'repoDigest' | 'lastServedAtIso'> {
  if (!queue.readable) {
    return {
      queued: previous?.queued ?? 0,
      ready: previous?.ready ?? 0,
      parked: previous?.parked ?? 0,
      headEntryId: previous?.headEntryId ?? null,
      lastMergedHead12: previous?.lastMergedHead12 ?? null,
    };
  }
  const live = orderMergeQueue(queue.entries, digest);
  return {
    queued: live.length,
    ready: live.filter((entry) => entry.state === 'ready').length,
    parked: live.filter((entry) => entry.state === 'parked').length,
    headEntryId: findMergeQueueHead(queue.entries, digest)?.entryId ?? null,
    lastMergedHead12: lastMergedHead12(queue.entries, digest),
  };
}

function refused(tickId: string, reasonCode: string): RunDaemonTickResult {
  return { outcome: 'refused', exitCode: 1, tickId, status: null, jobs: [], reasonCode };
}

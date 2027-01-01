/**
 * InspectLaneRunsUseCase: a read-only status view of one lane run or every
 * run (plan §3.8), plus the state directory's halt marker and the driver
 * lease (plan §3.7). Every fact is projected from stored records and the
 * keyed journal; no port method that writes is in its dependencies, so the
 * inspection cannot change anything.
 */

import type { ParkCauses, ParkCausesReader, ParkCausesView } from '../../domain/park-causes.js';
import { parkCausesStateOf, parkReasonHasCauses, UNREADABLE_CAUSES } from '../../domain/park-causes.js';
import { gitFolderChangeOf } from '../../domain/git-folder-change.js';
import { ESCALATION_REFUSAL_PARK_REASONS, escalationRefusalOf, latestParkedConductId, PARK_DETAIL_REASONS, parkDetailCodeOf, parkLabelOf } from '../../domain/park-label.js';
import type {
  CrashedStartView,
  InspectLaneRunsPort,
  InspectLaneRunsRequest,
  InspectLaneRunsResult,
  LaneRunFollowUpsView,
  LaneRunSeatEscalationView,
  LaneRunStatusView,
  StaleApprovedWorkOrderView,
} from '../ports/in/InspectLaneRunsPort.in-port.js';
import {
  DEFAULT_RUNLESS_APPROVED_GRACE_MINUTES,
  staleRunlessApprovedWorkOrders,
  workOrderIdsNamedByRuns,
} from '../../domain/work-order-expiry.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { CRASHED_START_GRACE_MINUTES } from '../ports/in/InspectLaneRunsPort.in-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { ConductorDriverLeasePort } from '../ports/out/ConductorDriverLeasePort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ReviewRequestPort } from '../ports/out/ReviewRequestPort.out-port.js';
import type { LaneRunLeaseRecord, LaneRunRecord } from '../../domain/lane-run-records.js';
import type { AttemptRecord, CapacityReservationRecord } from '../../domain/execution-records.js';
import type { LaneRunParkFindingView } from '../../domain/park-findings-view.js';
import { boundedFindingsView, causingParkFindingsView } from '../../domain/park-findings-view.js';
import { runFollowUpsOf } from './advance-lane-run/run-follow-ups.js';
import { gatingViewOf } from './gate-progress.js';
import { ambiguousGateParkDetail } from './run-journal-reads.js';
import { decideStoredReviewOutcome } from '../../domain/stored-review-outcome.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { isTerminalLaneRunState } from '../../domain/value-objects/LaneRunState.vo.js';
import { laneRunJournalPendingIntent, laneRunJournalState, laneRunJournalStopFacts } from '../../domain/lane-run-journal.js';
import { laneRunSeatEscalated } from '../../domain/lane-run-step-facts.js';
import { parseLaneRunKey } from '../../domain/lane-run-keys.js';
import { resolveLaneRunBaseBranch } from '../../domain/base-branch.js';
import { isLeaseLapsed } from '../../domain/lane-run-lease.js';
import { SEAT_ESCALATION_MODE } from '../../domain/park-escalation.js';
import { aggregateStageTimings, runStageTimings } from '../../domain/stage-timings.js';
import type { RunStageTimings } from '../../domain/stage-timings.js';

/** Code-unit string order (a deterministic sort for ids). */
const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The journal-read and status-projection batch size for a whole-run listing. */
export const DEFAULT_JOURNAL_READ_CONCURRENCY = 16;

/**
 * Bounded-concurrency map: at most `concurrency` calls of `fn` in flight at
 * once, results in `items` order. A non-finite, zero or negative limit is
 * clamped to 1, so the map never deadlocks and never exceeds its bound;
 * empty input returns `[]` without calling `fn`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const concurrency = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

export interface InspectLaneRunsDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get' | 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun'> &
    Partial<Pick<LaneRunJournalPort, 'listForRuns'>>;
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  readonly driverLease: Pick<ConductorDriverLeasePort, 'read'>;
  /** Read the parked head's latest code-review receipt (GB2); optional so unwired callers keep today's shape. */
  readonly attemptRepo?: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  /** With `findReviewReceipt` too, the status of one run lists its follow-ups. */
  readonly reviewReceipts?: Pick<ReviewRequestPort, 'findLatestReceiptOfKind'> &
    Partial<Pick<ReviewRequestPort, 'findReviewReceipt'>>;
  /** Read the held capacity reservations (AD-2); optional so unwired callers keep today's shape. */
  readonly executionJournal?: Pick<ExecutionJournalPort, 'listActiveReservations'> &
    Partial<Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt'>>;
  /** CB52: lists approved work orders to report the stale run-less ones; optional so unwired callers keep today's shape. */
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  /** CB52: minutes before a run-less approved order is reported stale, for information only (default 360). */
  readonly staleApprovedGraceMinutes?: number;
  /** Reads a parked run's causes from its journal; optional so unwired callers keep today's shape (no causes). */
  readonly parkCauses?: ParkCausesReader;
}

/** CB52: the stale run-less approved work orders; empty when unwired or unreadable (status stays read-only). */
async function staleApprovedOf(
  deps: InspectLaneRunsDependencies,
  allRuns: readonly LaneRunRecord[],
  nowIso: string,
): Promise<readonly StaleApprovedWorkOrderView[]> {
  if (deps.workOrderRepo === undefined) {
    return [];
  }
  try {
    const orders = await deps.workOrderRepo.listWorkOrdersByProject();
    const nowMs = Date.parse(nowIso);
    return staleRunlessApprovedWorkOrders(
      orders,
      workOrderIdsNamedByRuns(allRuns),
      nowIso,
      deps.staleApprovedGraceMinutes ?? DEFAULT_RUNLESS_APPROVED_GRACE_MINUTES,
    ).map((order) => ({
      workOrderId: order.id,
      ageMinutes: Math.floor((nowMs - Date.parse(order.updatedAtIso)) / 60_000),
    }));
  } catch {
    return [];
  }
}

/** A run lease record with its lapsed flag; null stays null. */
function leaseView(lease: LaneRunLeaseRecord | null, nowIso: string): LaneRunStatusView['lease'] {
  if (lease === null) {
    return null;
  }
  return {
    holderId: lease.holderId,
    fence: lease.fence,
    leaseUntilIso: lease.leaseUntilIso,
    lapsed: isLeaseLapsed(lease, nowIso),
  };
}

/** Fallback receipt read when the parked record does not carry a saved snapshot. */
async function fallbackReviewFindings(
  deps: InspectLaneRunsDependencies,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<readonly LaneRunParkFindingView[]> {
  const attemptRepo = deps.attemptRepo;
  const reviewReceipts = deps.reviewReceipts;
  if (attemptRepo === undefined || reviewReceipts === undefined) {
    return [];
  }
  const attemptId = record.attemptIds.length === 0 ? null : record.attemptIds[record.attemptIds.length - 1];
  if (attemptId === null) {
    return [];
  }
  try {
    const attempt = await attemptRepo.findAttemptById(attemptId);
    const head = attempt?.artifacts?.headCommit;
    if (attempt === null || head === undefined) {
      return [];
    }
    // RV3: the kinds are ordered by the park's `parkedFrom`, and a receipt
    // counts only when it still blocks (`decideStoredReviewOutcome`); its causing findings are bounded through
    // `causingParkFindingsView`, so colon-scoped ids project as stored.
    const parkedFrom = record.parked?.parkedFrom;
    const kinds: readonly ('code-review' | 'brief-check' | 'pre-merge')[] =
      parkedFrom === 'brief-check'
        ? ['brief-check', 'code-review', 'pre-merge']
        : parkedFrom === 'awaiting-premerge' || parkedFrom === 'merging'
          ? ['pre-merge', 'code-review', 'brief-check']
          : ['code-review', 'brief-check', 'pre-merge'];
    for (const kind of kinds) {
      const found = await reviewReceipts.findLatestReceiptOfKind({ attemptId, candidateHeadSha: head, kind });
      if (found.outcome === 'unavailable') {
        return [];
      }
      if (found.outcome === 'found' && decideStoredReviewOutcome(found.receipt, { runId: record.runId, round: record.round, entries }) === 'failed') {
        return causingParkFindingsView(found.receipt.findings);
      }
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * The bounded findings of the parked head's failed review (RV3): `null` when
 * not a blocker park. A stored snapshot that is null, absent or EMPTY is an
 * unpopulated snapshot and falls back to the receipts — a finding-caused park
 * record never legitimately carries `[]` (req (d)).
 */
async function blockedReviewFindings(
  deps: InspectLaneRunsDependencies,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<readonly LaneRunParkFindingView[] | null> {
  const parked = record.parked;
  if (parked === null || parked.reason !== 'blocker-after-round-2') {
    return null;
  }
  if (parked.findings === undefined || parked.findings === null || parked.findings.length === 0) {
    return fallbackReviewFindings(deps, record, entries);
  }
  return boundedFindingsView(parked.findings);
}

/**
 * The run's result entries on the park's qualifier step, in journal order:
 * same run id, a parsable step key naming the qualifier, and never an
 * `ambiguous` outcome. The park's qualifier is never matched against a result
 * of another step.
 */
function qualifierResultEntries(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  qualifier: string,
): { entry: LaneRunJournalEntryRecord; head12: string | null }[] {
  const matched: { entry: LaneRunJournalEntryRecord; head12: string | null }[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.outcome === 'ambiguous') {
      continue;
    }
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== qualifier) {
      continue;
    }
    matched.push({ entry, head12: parsed.head12 });
  }
  return matched;
}

/**
 * The usable refusal detail among the latest head's qualifier results, or
 * null. Older heads are never consulted: a head whose gate result carries no
 * detail reports its own `gate-` reason code instead of an earlier head's
 * detail.
 */
function latestHeadRefusalDetail(
  matched: readonly { entry: LaneRunJournalEntryRecord; head12: string | null }[],
): string | null {
  if (matched.length === 0) {
    return null;
  }
  const latestHead = matched[matched.length - 1]!.head12;
  const ofHead = matched.filter((candidate) => candidate.head12 === latestHead);
  for (let index = ofHead.length - 1; index >= 0; index -= 1) {
    const detail = ofHead[index]!.entry.detail;
    // GB3c: a result whose detail is null or a `next-seat-` seat-advance token
    // does not express the refusal that parked the run.
    if (detail !== null && !detail.startsWith('next-seat-')) {
      return detail;
    }
  }
  for (let index = ofHead.length - 1; index >= 0; index -= 1) {
    const reasonCode = ofHead[index]!.entry.reasonCode;
    if (reasonCode !== null && reasonCode.startsWith('gate-')) {
      return reasonCode;
    }
  }
  return null;
}

/**
 * The fixed refusal detail of a `step-refused` park (GB3a): the cause comes
 * from the latest head's results on the park's qualifier step — the newest
 * usable detail there, else that head's newest `gate-` reason code — or null
 * when the latest head expresses no cause. An older head's detail is never
 * reported.
 */
function parkRefusalDetailOf(record: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[]): string | null {
  const parked = record.parked;
  if (parked !== null && parked.reason === 'ambiguous' && parked.qualifier === 'gate') {
    return ambiguousGateParkDetail(record.runId, entries);
  }
  if (parked?.reason === 'gate-infrastructure') {
    return gitFolderChangeOf(entries, record.runId);
  }
  if (parked !== null && ESCALATION_REFUSAL_PARK_REASONS.includes(parked.reason)) {
    return escalationRefusalOf(entries, record.runId);
  }
  if (parked !== null && PARK_DETAIL_REASONS.includes(parked.reason)) {
    return parkDetailCodeOf(entries, record.runId);
  }
  if (parked === null || parked.reason !== 'step-refused' || parked.qualifier === null) {
    return null;
  }
  return latestHeadRefusalDetail(qualifierResultEntries(entries, record.runId, parked.qualifier));
}

/** The park's causes view for a parked run of a reason that carries them, else null; a throwing reader reads unreadable. */
function parkCausesViewOf(
  deps: InspectLaneRunsDependencies,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): ParkCausesView | null {
  const parked = record.parked;
  if (parked === null || !parkReasonHasCauses(parked.reason)) {
    return null;
  }
  let read: ParkCauses | null = null;
  if (deps.parkCauses !== undefined) {
    try {
      read = deps.parkCauses(entries, record.runId, record.round);
    } catch {
      read = UNREADABLE_CAUSES;
    }
  }
  return { ...(read ?? { readable: true, causes: [], escalation: null }), state: parkCausesStateOf(read) };
}

/**
 * The run's seat escalation (R7b3). Null when the journal holds no
 * escalation-seat marker for this run, or when the recorded seat is not a
 * non-empty string. A marker with no recorded escalation is spent; an
 * unspent one names the trimmed seat. The attempt store is never read.
 */
function seatEscalationViewOf(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): LaneRunSeatEscalationView | null {
  if (!laneRunSeatEscalated(entries, record.runId)) {
    return null;
  }
  if (record.seatEscalation === null || record.seatEscalation === undefined) {
    return { mode: SEAT_ESCALATION_MODE, seat: null, spent: true };
  }
  const seat = record.seatEscalation.seat;
  if (typeof seat !== 'string' || seat.trim().length === 0) {
    return null;
  }
  return { mode: SEAT_ESCALATION_MODE, seat: seat.trim(), spent: false };
}

/** At most this many follow-ups are listed; the total counts all. */
const FOLLOW_UPS_SHOWN_MAX = 50;

/** Whether the journal says that a review of the run passed with follow-ups. */
function hasFollowUps(record: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[]): boolean {
  return entries.some(
    (entry) =>
      entry.kind === 'result' && entry.runId === record.runId &&
      entry.reasonCode === 'review-passed' && entry.detail === 'follow-up-findings',
  );
}

/** Whether the follow-up reads are wired: both the attempt reader and the receipt reader must be present. */
function isFollowUpReaderWired(deps: InspectLaneRunsDependencies): boolean {
  return deps.attemptRepo !== undefined && deps.reviewReceipts?.findReviewReceipt !== undefined;
}

/**
 * The follow-ups of one run, or null when it has none or the reads are not wired. A failing read never fails the
 * status; it makes the list incomplete. A slice that loses any entry during view projection also reads incomplete,
 * and an empty incomplete read stays visible instead of reporting a complete empty list.
 */
async function followUpsViewOf(
  deps: InspectLaneRunsDependencies,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): Promise<LaneRunFollowUpsView | null> {
  const { attemptRepo, reviewReceipts } = deps;
  if (!isFollowUpReaderWired(deps)) {
    return null;
  }
  let attemptsRead = true;
  const attempts: (AttemptRecord | null)[] = [];
  for (const attemptId of record.attemptIds) {
    try {
      attempts.push(await attemptRepo!.findAttemptById(attemptId));
    } catch {
      attemptsRead = false;
      attempts.push(null);
    }
  }
  const { findings, complete } = await runFollowUpsOf({
    reviewRequest: { findReviewReceipt: (request) => reviewReceipts!.findReviewReceipt!(request) },
    entries,
    attempts,
    runId: record.runId,
  });
  const slice = findings.slice(0, FOLLOW_UPS_SHOWN_MAX);
  // One bounded batch: every entry of the slice is redacted on its own, never dropped because another bounds.
  const shown = causingParkFindingsView(slice, { maxCount: FOLLOW_UPS_SHOWN_MAX, redactEach: true });
  const isComplete = complete && attemptsRead && shown.length === slice.length;
  if (findings.length === 0 && isComplete) {
    return null;
  }
  return {
    total: findings.length,
    complete: isComplete,
    findings: shown,
  };
}

/** Most runs the 24-hour aggregate reads: the newest by run id (ULIDs sort by time), so the cost stays bounded. */
export const STAGE_AGGREGATE_MAX_RUNS = 256;

/** The ids of the newest `STAGE_AGGREGATE_MAX_RUNS` runs (ULIDs sort by time). */
function newestRunIds(records: readonly LaneRunRecord[]): Set<string> {
  return new Set(
    records.map((record) => record.runId).sort((a, b) => byCodeUnit(b, a)).slice(0, STAGE_AGGREGATE_MAX_RUNS),
  );
}

/** The status view of one run from its record and journal; `withFollowUps` reads its review receipts too. */
async function statusViewOf(
  deps: InspectLaneRunsDependencies,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  nowIso: string,
  timings: RunStageTimings,
  withFollowUps: boolean,
): Promise<LaneRunStatusView> {
  const stopFacts = laneRunJournalStopFacts(entries, record.runId);
  const pendingIntent = laneRunJournalPendingIntent(entries, record.runId);
  const reviewFindings = await blockedReviewFindings(deps, record, entries);
  const parkDetail = parkRefusalDetailOf(record, entries);
  const parkCauses = parkCausesViewOf(deps, record, entries);
  const state = laneRunJournalState(entries, record.runId);
  const latestAttemptId = record.attemptIds.length === 0 ? null : record.attemptIds[record.attemptIds.length - 1]!;
  const gating = await gatingViewOf(deps, state, latestAttemptId);
  const followUpFindings = withFollowUps ? await followUpsViewOf(deps, record, entries) : null;
  return {
    runId: record.runId,
    workOrderId: record.workOrderId,
    /** The run's base branch, copied at start (lane CB1). */
    baseBranch: resolveLaneRunBaseBranch(record),
    tier: record.tier,
    state,
    round: record.round,
    revision: record.revision,
    parked: record.parked,
    reviewFindings,
    ...(parkDetail !== null ? { parkDetail } : {}),
    ...(parkCauses !== null ? { parkCauses } : {}),
    parkCount: record.parkCount,
    // CRI C8: the label rides with a parked run only, derived from the journal.
    ...(record.parked !== null ? { parkLabel: parkLabelOf(entries, record.runId) } : {}),
    ...(record.parked !== null && latestParkedConductId(entries, record.runId) !== null ? { parkId: latestParkedConductId(entries, record.runId)! } : {}),
    stopMode: stopFacts.stopMode,
    stopRequestedAtIso: stopFacts.stopRequestedAtIso,
    pendingIntent,
    latestAttemptId,
    attemptCount: record.attemptIds.length,
    prNumber: record.prNumber,
    lease: leaseView(record.lease, nowIso),
    escalation: seatEscalationViewOf(record, entries),
    stageSeconds: timings.stageSeconds,
    ...(gating !== null ? { gating } : {}),
    ...(isFollowUpReaderWired(deps) && hasFollowUps(record, entries) ? { hasFollowUps: true as const } : {}),
    ...(followUpFindings !== null ? { followUpFindings } : {}),
  };
}

/**
 * The crashed starts among the held reservations (AD-2): a held reservation
 * whose attempt id no run lists, held for at least
 * `CRASHED_START_GRACE_MINUTES`, whose attempt is absent or still
 * `intent-recorded`. Read-only and best-effort: a missing dependency or an
 * unparseable time reports nothing; a throwing reservations read or a
 * throwing attempt read reports an empty array with `incomplete: true`, so
 * the caller knows the array may be missing crashed starts rather than
 * reading an empty array as "none". The result is sorted by attempt id so
 * the output is deterministic.
 */
async function crashedStartsOf(
  deps: InspectLaneRunsDependencies,
  allRuns: readonly LaneRunRecord[],
  nowIso: string,
): Promise<{ views: readonly CrashedStartView[]; incomplete: boolean }> {
  if (deps.executionJournal === undefined || deps.attemptRepo === undefined) {
    return { views: [], incomplete: false };
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    return { views: [], incomplete: false };
  }
  let reservations: readonly CapacityReservationRecord[];
  try {
    reservations = await deps.executionJournal.listActiveReservations();
  } catch {
    return { views: [], incomplete: true };
  }
  const attemptIdsListedByRuns = new Set(allRuns.flatMap((run) => run.attemptIds));
  const views: CrashedStartView[] = [];
  let incomplete = false;
  for (const reservation of reservations) {
    if (attemptIdsListedByRuns.has(reservation.attemptId)) {
      continue;
    }
    const reservedMs = Date.parse(reservation.reservedAtIso);
    if (!Number.isFinite(reservedMs)) {
      continue;
    }
    if (nowMs - reservedMs < CRASHED_START_GRACE_MINUTES * 60_000) {
      continue;
    }
    let attempt: AttemptRecord | null;
    try {
      attempt = await deps.attemptRepo.findAttemptById(reservation.attemptId);
    } catch {
      incomplete = true;
      continue;
    }
    if (attempt !== null && attempt.state !== 'intent-recorded') {
      continue;
    }
    views.push({
      attemptId: reservation.attemptId,
      workOrderId: attempt?.workOrderId ?? reservation.workOrderId ?? null,
      hostName: reservation.hostName ?? null,
      slotIndex: reservation.slotIndex,
      reservedAtIso: reservation.reservedAtIso,
      heldMinutes: Math.floor((nowMs - reservedMs) / 60_000),
    });
  }
  return { views: views.sort((left, right) => byCodeUnit(left.attemptId, right.attemptId)), incomplete };
}

export class InspectLaneRunsUseCase implements InspectLaneRunsPort {
  constructor(private readonly deps: InspectLaneRunsDependencies) {}

  async inspectLaneRuns(request: InspectLaneRunsRequest): Promise<InspectLaneRunsResult> {
    const [halt, driver] = await Promise.all([
      this.deps.halt.read(),
      this.deps.driverLease.read(),
    ]);

    const records = request.runId === undefined
      ? await this.deps.runRepo.list()
      : [await this.deps.runRepo.get(request.runId)];

    if (request.runId !== undefined && records[0] === null) {
      return { outcome: 'not-found', runId: request.runId };
    }

    const known = records.filter((record): record is LaneRunRecord => record !== null);
    // Live-only mode (`--live` with no run id): every run is projected from
    // its journal and terminal runs are omitted. `runId` keeps today's shape.
    const liveOnly = request.live === true && request.runId === undefined;

    const driverLease = driver === null ? null : {
      holderId: driver.holderId,
      fence: driver.fence,
      leaseUntilIso: driver.leaseUntilIso,
      lapsed: isLeaseLapsed(driver, request.nowIso),
    };

    // One grouped read of the store serves every run: the adapter validates the
    // whole journal file on each `listForRuns` call, so a call per batch made the
    // cost grow with the square of the run count. All runs are therefore read from
    // one journal snapshot. Projection still proceeds in bounded batches, and each
    // batch's entries are released as soon as the batch is consumed (the port
    // returns a read-only map, so a local copy of it is trimmed).
    const allGrouped = known.length > 0 && typeof this.deps.runJournal.listForRuns === 'function'
      ? new Map(await this.deps.runJournal.listForRuns(known.map((record) => record.runId)))
      : null;
    const runs: LaneRunStatusView[] = [];
    // Per-run stage timings, kept for the 24-hour aggregate (a whole listing only; terminal runs included even under --live).
    // Computed only for runs that are listed or aggregated; a single-run request has no aggregate.
    const aggregateIds = request.runId === undefined ? newestRunIds(known) : new Set<string>();
    const timingsByRun = new Map<string, RunStageTimings>();
    for (let start = 0; start < known.length; start += DEFAULT_JOURNAL_READ_CONCURRENCY) {
      const batch = known.slice(start, start + DEFAULT_JOURNAL_READ_CONCURRENCY);
      const grouped = allGrouped;
      // A grouped read returns every requested id; the fallback is one read
      // per run, bounded by the same concurrency.
      const fallback = grouped === null
        ? await mapWithConcurrency(
            batch,
            DEFAULT_JOURNAL_READ_CONCURRENCY,
            (record) => this.deps.runJournal.listForRun(record.runId),
          )
        : null;
      const entriesOf = (record: LaneRunRecord, index: number): readonly LaneRunJournalEntryRecord[] =>
        grouped !== null ? (grouped.get(record.runId) ?? []) : fallback![index]!;

      for (const [index, record] of batch.entries()) {
        const entries = entriesOf(record, index);
        const listed = !liveOnly || !isTerminalLaneRunState(laneRunJournalState(entries, record.runId));
        if (listed || aggregateIds.has(record.runId)) {
          timingsByRun.set(record.runId, runStageTimings(entries, record.runId, request.nowIso));
        }
      }
      if (liveOnly) {
        // Project first, drop the terminal runs' journals, and build status
        // views only for the projected-live runs.
        const live = batch
          .map((record, index) => ({ record, entries: entriesOf(record, index) }))
          .filter(({ record, entries }) => !isTerminalLaneRunState(laneRunJournalState(entries, record.runId)));
        const views = await mapWithConcurrency(
          live,
          DEFAULT_JOURNAL_READ_CONCURRENCY,
          ({ record, entries }) => statusViewOf(this.deps, record, entries, request.nowIso, timingsByRun.get(record.runId)!, false),
        );
        runs.push(...views);
      } else {
        const views = await mapWithConcurrency(
          batch,
          DEFAULT_JOURNAL_READ_CONCURRENCY,
          (record, index) =>
            statusViewOf(
              this.deps, record, entriesOf(record, index), request.nowIso, timingsByRun.get(record.runId)!, request.runId !== undefined,
            ),
        );
        runs.push(...views);
      }
      if (allGrouped !== null) {
        for (const record of batch) {
          allGrouped.delete(record.runId);
        }
      }
    }

    // AD-2: the crashed starts are computed over *all* runs, even when one
    // run id was asked for (a run lists its attempt ids regardless of the
    // requested view). The whole-run listing already read every run once;
    // it is reused here instead of a second `list()`.
    const crashed = await crashedStartsOf(
      this.deps,
      request.runId === undefined ? known : await this.deps.runRepo.list(),
      request.nowIso,
    );

    // CB52: informational only; a failing read here degrades the stale list, never the status.
    let stale: readonly StaleApprovedWorkOrderView[] = [];
    try {
      stale = await staleApprovedOf(
        this.deps,
        request.runId === undefined ? known : await this.deps.runRepo.list(),
        request.nowIso,
      );
    } catch {
      stale = [];
    }

    return {
      outcome: 'listed',
      halt: halt.state,
      driver: driverLease,
      runs,
      crashedStarts: crashed.views,
      ...(request.runId === undefined ? { stageTimings: aggregateStageTimings([...timingsByRun.entries()].filter(([id]) => aggregateIds.has(id)).map(([, timings]) => timings), request.nowIso) } : {}),
      ...(crashed.incomplete ? { crashedStartsIncomplete: true } : {}),
      ...(stale.length > 0 ? { staleApprovedWorkOrders: stale } : {}),
    };
  }
}

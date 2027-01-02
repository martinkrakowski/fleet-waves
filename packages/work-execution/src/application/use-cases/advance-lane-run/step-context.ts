/** The shared step context and the shared act helpers of AdvanceLaneRunUseCase (AL-1). */
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRefusal, AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import { readAgyGuardChecks } from '../../../domain/agy-guard-check.js';
import type { ActionJournalEntryRecord, AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunFacts } from '../../../domain/lane-run-decider.js';
import type { PremergeCarry } from '../../../domain/receipt-carry.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { fenceTokenOf } from '../../../domain/fence-token.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunGateFailure, LaneRunJournalEntryRecord, LaneRunJournalOutcome, LaneRunJournalRefusal } from '../../../domain/lane-run-journal.js';
import { LANE_RUN_STOP_INTENT_SCAN_MAX, pendingStopIntentKeys } from '../../../domain/lane-run-journal.js';
import type { LaneRunParkReason, LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import type { FindLatestReceiptOfKindResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import type { LaneRunParkFindingView } from '../../../domain/park-findings-view.js';
import { causingParkFindingsView } from '../../../domain/park-findings-view.js';
import type { ParkCause, ParkCausesState } from '../../../domain/park-causes.js';
import { PARK_CAUSE_PROVIDER_CODES, parkReasonHasCauses } from '../../../domain/park-causes.js';
import { screenedLine } from '../../../domain/gate-failure-report.js';
import { preserveParkedWorktree } from './park-preserve.js';
import { classifyPark } from '../../../domain/park-class.js';
import { decideStoredReviewOutcome, type StoredReviewRun } from '../../../domain/stored-review-outcome.js';
import { buildLaneRunStepKey, laneRunParkLabelKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import { gitFolderChangeOf } from '../../../domain/git-folder-change.js';
import type { ParkDetailCode } from '../../../domain/park-label.js';
import { autoParkLabel, citationClearedAtLatestReviewHead, escalationRefusalOf, PARK_DETAIL_REASONS, parkDetailCodeOf, parkLabelOf, seatParkCountOf } from '../../../domain/park-label.js';
import { CI_UNREADABLE_COUNT_CAP, ciUnreadableCountOf, laneRunFixRoundLimitOf, resolveLaneRunProvenance } from '../../../domain/lane-run-records.js';
import { readBoundedDenseArray } from '../../../domain/plain-record-reads.js';
import { canEnterLaneRunState, checkParkEscalation, workOrderReleaseFor } from '../../../domain/lane-run-transitions.js';
import type { ParkEscalationMode, SEAT_ESCALATION_MODE } from '../../../domain/park-escalation.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { workOrderHoldFacts } from '../work-order-hold-facts.js';
import { parseStoredPredicateResult } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { parseForgeRepositoryCoordinates } from '../../../domain/held-work-order.js';

/** What every advance step reads: the use case's dependencies. Per call, never per run. */
export interface AdvanceStepContext {
  readonly deps: AdvanceLaneRunDependencies;
}

export type WriteOutcome =
  | { readonly ok: true; readonly record?: LaneRunRecord }
  | { readonly ok: false; readonly reason: AdvanceLaneRunRefusal;
      readonly journalRefusal?: LaneRunJournalRefusal; readonly detail?: string | null };

/**
 * A refusal an advance step returns: the coarse port reason plus, when the
 * refusal came from the journal, the journal's typed refusal and its detail.
 */
export interface AdvanceStepRefusal {
  readonly reason: AdvanceLaneRunRefusal;
  readonly journalRefusal?: LaneRunJournalRefusal;
  readonly detail?: string | null;
}

/** Build the port's `refused` result from a step refusal, carrying the journal's reason and detail only when known. */
export function refusedResult(refusal: AdvanceStepRefusal): AdvanceLaneRunResult {
  return {
    outcome: 'refused',
    reason: refusal.reason,
    ...(refusal.journalRefusal !== undefined ? { journalRefusal: refusal.journalRefusal } : {}),
    ...(refusal.detail !== undefined ? { detail: refusal.detail } : {}),
  };
}

/** The detail token of a `ci-failed` result whose wanted rerun was not done: the forge was read and had nothing to rerun, or gave no usable answer. */
export type CiRerunRefusal = 'ci-rerun-not-eligible' | 'ci-rerun-unknown';

/**
 * One advance's facts plus what its decision hooks need. Kept per call, never on
 * the instance: one use case serves overlapping advances of different runs.
 */
export interface GatheredLaneRunFacts {
  readonly facts: LaneRunFacts;
  /** A running attempt's deadline could not be read (K4-4b): park `ambiguous stop`. */
  readonly deadlineUnknown: boolean;
  /** The latest attempt as gathered, for the admission hook. */
  readonly latestAttempt: AttemptRecord | null;
  /** The run's attempt records in `attemptIds` order (null where a record is missing), for the prepare act. */
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  /** CB17: the free seat ids this run's project may not use, read once with the facts. */
  readonly freeSeatBar?: readonly string[];
  /** The seat ids over their daily request budget, read once with the facts; absent or unreadable means none. */
  readonly restingSeatIds?: readonly string[];
  /** The fix seat ids the run's frozen tool and agent rule out, read once with the facts. */
  readonly inexpressibleSeatIds?: readonly string[];
  /** The review seats the installation has turned off (or that rest), read once with the facts. */
  readonly turnedOffReviewSeats?: readonly string[];
  /** Why the wanted rerun of the failed CI jobs was not done in this pass; absent otherwise. */
  readonly ciRerunRefusal?: CiRerunRefusal;
}

/**
 * The plain-data bounds of the stop-intent scan: the same bounds the domain's
 * `pendingStopIntentKeys` snapshots its input with (the domain exports only
 * the scan bound itself). They must not be wider — a snapshot this gate
 * accepts has to be one the domain reads too, or the domain's empty key list
 * would read as "no stop intent" again — and they must not be narrower
 * either, or a readable journal would be refused.
 */
const STOP_INTENT_SNAPSHOT_LIMITS = {
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: LANE_RUN_STOP_INTENT_SCAN_MAX,
  maxNodes: LANE_RUN_STOP_INTENT_SCAN_MAX * 20,
  maxStringLength: 4096,
} as const;

/**
 * G4k: the pending stop intents of a parked run entering `stopped` are closed
 * before anything terminal happens: each unclosed stop intent key of the run
 * gets one final `completed` `stopped-by-intent` result. A repeat after a
 * refusal finds the keys already closed and returns null, so no key is ever
 * given a second result. A journal that cannot be read, a snapshot whose stop
 * keys cannot be enumerated, or a refused or throwing result append, is a
 * typed refusal the caller reports before it releases the work order or
 * appends the terminal conduct entry. Capacity reservations are never touched
 * here.
 */
async function completeParkedStopIntents(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceStepRefusal | null> {
  const isProxy: IsProxy = ctx.deps.isProxy ?? (() => false);
  let entries: readonly LaneRunJournalEntryRecord[];
  try {
    entries = await ctx.deps.runJournal.listForRun(record.runId);
  } catch {
    return { reason: 'journal-refused' };
  }
  // The snapshot is read ONCE through the plain-data kernel, with the bounds
  // the domain's own scan uses. A snapshot the kernel refuses (a sparse
  // array, a hostile entry, an over-bound list) is one the domain cannot
  // enumerate either, and its empty key list is indistinguishable from "no
  // stop intent": the run would end `stopped` with its stop key still open.
  // So the completion refuses here, before it releases the work order or
  // appends the terminal conduct entry.
  const snapshot = snapshotPlainData(entries, isProxy, STOP_INTENT_SNAPSHOT_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return { reason: 'journal-refused' };
  }
  const keys = pendingStopIntentKeys(snapshot.value, record.runId, isProxy);
  for (const key of keys) {
    try {
      const refusal = await appendRunResult(ctx, request, key, 'completed', 'stopped-by-intent');
      if (refusal !== null) {
        return refusal;
      }
    } catch {
      return { reason: 'journal-refused' };
    }
  }
  return null;
}

/** A terminal write of a parked stop: a throwing store is the typed refusal `reason`; any other enter keeps its throw. */
async function writeOrRefuse(
  parkedStop: boolean,
  reason: 'journal-refused' | 'save-refused',
  write: () => Promise<WriteOutcome>,
): Promise<WriteOutcome> {
  try {
    return await write();
  } catch (error) {
    if (!parkedStop) {
      throw error;
    }
    return { ok: false, reason };
  }
}

export async function performEnter(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  from: LaneRunStateValue,
  to: LaneRunStateValue,
  request: AdvanceLaneRunRequest,
  /** The plain reason of the state entry, journalled beside it; absent for every other enter. */
  detail?: string,
): Promise<AdvanceLaneRunResult> {
  const settledOpenPr =
    record.parked !== null &&
    record.parked.reason === 'ambiguous' &&
    record.parked.qualifier === 'open-pr' &&
    record.prNumber !== null;
  if (!canEnterLaneRunState(from, to, record.parked?.parkedFrom ?? null, settledOpenPr, resolveLaneRunProvenance(record))) {
    return { outcome: 'refused', reason: 'illegal-transition' };
  }
  // G4k: a parked run entering `stopped` closes its pending stop intents
  // first, so a crash before the terminal entries leaves a repeat that still
  // finds them unclosed (the writes are idempotent per key).
  const parkedStop = to === 'stopped' && record.parked !== null;
  if (parkedStop) {
    const stopRefusal = await completeParkedStopIntents(ctx, record, request);
    if (stopRefusal !== null) {
      return refusedResult(stopRefusal);
    }
  }
  if (to === 'merged' || to === 'stopped') {
    // Before the terminal conduct entry: a crash between the two leaves a
    // non-terminal run the next pass re-ends (the release is idempotent).
    await releaseWorkOrderAtEnd(ctx, record, to, request);
  }
  const appended = await writeOrRefuse(parkedStop, 'journal-refused', () => appendConduct(ctx, request, to));
  if (!appended.ok) {
    return refusedResult(appended);
  }
  // AB-TP4B: a retry recorded for the very step being entered (an in-flight
  // brief-check started beside the gate) is kept: it still counts toward the
  // cap and the backoff window. Any other outstanding retry is cleared.
  const staleRetry =
    record.reviewTransportRetry !== undefined &&
    record.reviewTransportRetry !== null &&
    record.reviewTransportRetry.step !== to;
  if (record.parked !== null || staleRetry) {
    const saved = await writeOrRefuse(parkedStop, 'save-refused', () => saveOrRefuse(ctx,
      // AB-TP4A/AB-TP4B: leaving a park clears it; so does a state exit with
      // an outstanding review-transport retry for a different step.
      { ...record, parked: null, reviewTransportRetry: staleRetry ? null : (record.reviewTransportRetry ?? null), revision: record.revision + 1 },
      request,
    ));
    if (!saved.ok) {
      return { outcome: 'refused', reason: saved.reason };
    }
  }
  if (detail !== undefined) {
    // The plain reason of the state entry, journalled beside it.
    await recordStateEntryReason(ctx, request, detail);
  }
  return { outcome: 'entered', state: to };
}

/** The park reasons that also ask one keyed owner question (K6 header). */
const OWNER_QUESTION_REASONS: readonly LaneRunParkReason[] = [
  'one-way-door', 'owner-merge', 'blocker-after-round-2', 'seat-plan-exhausted', 'fix-seats-exhausted', 'escalation-seat-unavailable', 'fix-no-progress',
];

/** An unreadable review outcome also asks the owner, whichever review step it came from. */
function parkNeedsOwnerQuestion(reason: LaneRunParkReason, qualifier: string | null): boolean {
  return (
    OWNER_QUESTION_REASONS.includes(reason) ||
    (reason === 'ambiguous' &&
      (qualifier === 'brief-check' || qualifier === 'code-review' || qualifier === 'pre-merge'))
  );
}

/**
 * Raise the park's attention item and, for the owner reasons, the keyed
 * owner question (K6-7). Everything is failure-tolerant: missing wiring, a
 * missing work order, a refusal or a throw never blocks or changes the park,
 * and the park outcome is returned unchanged. No journal entry is written for
 * the notice (the park key is not a journal key shape); a failed notice leaves
 * `questionId` null for the next park (or the reaper) to re-raise under the
 * same key. A `one-way-door` park never saves the id: a saved id keeps a merged
 * PR from ending the run, so the keyed ask answers `exists` on later advances.
 */
/** The park notice key for one park ordinal: `<runId>/park@<n>`. */
export function parkNoticeKey(runId: string, parkOrdinal: number): string {
  return runId + '/park@' + String(parkOrdinal);
}

/**
 * The causes a park notice names, derived from the run's journal (never stored): closed codes only, with how
 * they read. A reason that carries none returns null; an unwired reader reads `unwired`, and a journal that
 * cannot be read (or a throwing read) reads `unreadable`: never an invented cause, never "none".
 */
async function parkCausesFor(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  reason: LaneRunParkReason,
): Promise<{ readonly causes: readonly ParkCause[]; readonly escalation: string | null; readonly state: ParkCausesState } | null> {
  if (!parkReasonHasCauses(reason)) {
    return null;
  }
  const reader = ctx.deps.parkCauses;
  if (reader === undefined) {
    return { causes: [], escalation: null, state: 'unwired' };
  }
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    const read = reader(entries, record.runId, record.round);
    if (!read.readable) {
      return { causes: [], escalation: null, state: 'unreadable' };
    }
    // The first notice has no escalation refusal (it is journalled later); a re-raise for an already parked record
    // does, and then it is named: "none" is said only when the causes and the escalation are both empty.
    const listed = read.causes.length > 0 || read.escalation !== null;
    return { causes: await withOutsideScopeFile(ctx, record, read.causes), escalation: read.escalation, state: listed ? 'listed' : 'none' };
  } catch {
    return { causes: [], escalation: null, state: 'unreadable' };
  }
}

const OUTSIDE_SCOPE_DETAILS: readonly string[] = ['diff-check-outside-owned-paths', 'diff-check-outside-allowed-paths'];
/** The diff-check rules that refuse a file for its place; every other rule refuses what a file holds or what kind it is. */
export const OUTSIDE_SCOPE_RULES: readonly string[] = ['outside-owned-paths', 'outside-allowed-paths'];
const FINDINGS_DETAIL = /^\d+ finding\(s\): (.+)$/;
const DIFF_FINDINGS_PREFIX = 'edit-only commit refused: diff-findings (';
const SAFE_SCOPE_PATH = /^[A-Za-z0-9][A-Za-z0-9._/()[\]-]{0,199}$/;

function isJournalScopeCause(cause: ParkCause): boolean {
  return (
    cause.reasonCode === 'edit-only-diff-findings' ||
    (cause.detail !== null && OUTSIDE_SCOPE_DETAILS.includes(cause.detail))
  );
}

/**
 * The findings text of a failed `diff-check` gate predicate row, else null. The gate journals its
 * predicate results as `accept` rows whose detail is the stored result, so the findings of a failed
 * diff check live in that row's detail and not in the row's own text.
 */
function gateFindingsOf(entry: ActionJournalEntryRecord): string | null {
  const parsed = parseStoredPredicateResult(entry);
  if (parsed === null || parsed.kind !== 'diff-check' || parsed.verdict !== 'fail') {
    return null;
  }
  return parsed.detail;
}

/** The findings body and its separator of a refused collect or gate journal entry, else null. */
function findingsBodyOf(entry: unknown): { readonly body: string; readonly separator: '; ' | ', ' } | null {
  if (typeof entry !== 'object' || entry === null) {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const collectRefusal = record['action'] === 'collect' && record['status'] === 'refused';
  const gatePredicateRow = record['action'] === 'accept';
  if (!collectRefusal && !gatePredicateRow) {
    return null;
  }
  const detail = collectRefusal ? record['detail'] : gateFindingsOf(entry as ActionJournalEntryRecord);
  if (typeof detail !== 'string') {
    return null;
  }
  const match = FINDINGS_DETAIL.exec(detail);
  if (match !== null) {
    return { body: match[1]!, separator: '; ' };
  }
  if (!detail.startsWith(DIFF_FINDINGS_PREFIX)) {
    return null;
  }
  if (detail.endsWith('...)')) {
    return { body: detail.slice(DIFF_FINDINGS_PREFIX.length, -4), separator: ', ' };
  }
  if (detail.endsWith(')')) {
    return { body: detail.slice(DIFF_FINDINGS_PREFIX.length, -1), separator: ', ' };
  }
  return null;
}

/** A repo-relative path after the line suffix is removed, only when it passes the safe screen. */
function screenedScopePath(raw: string): string | null {
  const path = raw.replace(/:\d+$/, '');
  return SAFE_SCOPE_PATH.test(path) && screenedLine(path, 200) === path ? path : null;
}

/** The re-screened outside-scope path of one `<path>[:<line>] <rule>` finding, else null. */
function scopePathOf(finding: string): string | null {
  const split = finding.lastIndexOf(' ');
  if (split < 1 || !OUTSIDE_SCOPE_RULES.includes(finding.slice(split + 1))) {
    return null;
  }
  return screenedScopePath(finding.slice(0, split));
}

/** The re-screened outside-scope path of one `<rule>@<path>` finding, else null. */
function ruleAtPathScopePathOf(finding: string): string | null {
  for (const rule of OUTSIDE_SCOPE_RULES) {
    if (finding.startsWith(rule + '@')) {
      return screenedScopePath(finding.slice(rule.length + 1));
    }
  }
  return null;
}

/** Outside-scope paths from the newest matching entry of an attempt's journal, unique in encounter order. */
function outsideScopePathsOf(entries: unknown): readonly string[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const findings = findingsBodyOf(entries[index]);
    if (findings === null) {
      continue;
    }
    for (const finding of findings.body.split(findings.separator)) {
      const path = findings.separator === ', ' ? ruleAtPathScopePathOf(finding) : scopePathOf(finding);
      if (path !== null && !seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    }
    if (paths.length > 0) {
      break;
    }
  }
  return paths;
}

/** Best-effort scope file on a park cause: an unread attempt journal leaves the causes unchanged. */
async function withOutsideScopeFile(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  causes: readonly ParkCause[],
): Promise<readonly ParkCause[]> {
  if (ctx.deps.executionJournal === undefined || record.attemptIds.length === 0) {
    return causes;
  }
  const index = causes.findIndex((cause) => cause.file === undefined && isJournalScopeCause(cause));
  if (index < 0) {
    return causes;
  }
  try {
    const entries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(record.attemptIds.at(-1)!);
    const paths = outsideScopePathsOf(entries);
    if (paths.length === 0) {
      return causes;
    }
    const enriched = causes.slice();
    enriched[index] = {
      ...causes[index]!,
      file: paths[0],
      ...(paths.length > 1 ? { more: paths.length - 1 } : {}),
    };
    return enriched;
  } catch {
    return causes;
  }
}

/** The park reasons a refused start can end in. */
const REFUSED_START_PARK_REASONS: readonly LaneRunParkReason[] = [
  'seat-plan-exhausted', 'fix-seats-exhausted', 'escalation-seat-unavailable', 'step-refused',
];

/** True when the run's latest step result is the refusal of the dispatch that minted the attempt. */
async function endedOnRefusedStart(ctx: AdvanceStepContext, runId: string, attemptId: string): Promise<boolean> {
  const entries = await ctx.deps.runJournal.listForRun(runId);
  const last = [...entries].reverse().find((entry) => entry.kind === 'result' && parseLaneRunKey(entry.key)?.kind === 'step');
  const parsed = last === undefined ? null : parseLaneRunKey(last.key);
  return (
    last?.outcome === 'refused' &&
    parsed?.kind === 'step' &&
    parsed.step === 'dispatch' &&
    entries.some((entry) => entry.kind === 'intent' && entry.key === last.key && entry.mintedId === attemptId)
  );
}

/**
 * The last guard check of the run's newest attempt when it was not clean and the park follows from that
 * start's refusal, so the notice says why the lane host refused it. A later park for another cause gets
 * none. An attempt or journal that cannot be read adds nothing and never blocks the notice.
 */
async function failedGuardCheckOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  reason: LaneRunParkReason,
): Promise<Pick<LaneRunParkRequest, 'agyGuardCheck'>> {
  const attemptId = record.attemptIds.at(-1);
  if (attemptId === undefined || !REFUSED_START_PARK_REASONS.includes(reason)) {
    return {};
  }
  try {
    const attempt = await ctx.deps.attemptRepo.findAttemptById(attemptId);
    const last = readAgyGuardChecks(attempt?.agyGuardChecks)?.at(-1);
    if (last === undefined || last.outcome === 'clean') {
      return {};
    }
    return (await endedOnRefusedStart(ctx, record.runId, attemptId)) ? { agyGuardCheck: last } : {};
  } catch {
    return {};
  }
}

/** The merge owner item of a run parked for the owner to merge; nothing without a pull request or a readable repository. */
function mergeItemOf(
  record: LaneRunRecord,
  reason: LaneRunParkReason,
  workOrder: WorkOrderRecord,
): Pick<LaneRunParkRequest, 'mergeItem'> {
  const coordinates = reason === 'owner-merge' ? parseForgeRepositoryCoordinates(workOrder.repository) : null;
  if (coordinates === null || record.prNumber === null) {
    return {};
  }
  return {
    mergeItem: {
      repository: `${coordinates.owner}/${coordinates.repo}`,
      number: record.prNumber,
      laneId: workOrder.planRef?.laneId ?? workOrder.laneId,
      planId: workOrder.planRef?.planId ?? null,
    },
  };
}

/**
 * Re-raise (or raise) the notice of an ALREADY parked record under its saved
 * park ordinal. Failure-tolerant and idempotent like the save path: the ports
 * dedupe by key, so a repeat answers `exists` and costs one call per advance.
 * While the merge item could not be recorded the question id is not saved, so
 * the next advance raises the notice, and with it the item, again.
 */
export async function raiseParkNotice(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  reason: LaneRunParkReason,
  qualifier: string | null,
  request: AdvanceLaneRunRequest,
): Promise<void> {
  const parkNotice = ctx.deps.parkNotice;
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (parkNotice === undefined || workOrderRepo === undefined) {
    return;
  }
  const key = parkNoticeKey(record.runId, record.parkCount);
  try {
    const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
    if (workOrder === null) {
      return;
    }
    const parkedFindings = record.parked?.findings;
    const causes = await parkCausesFor(ctx, record, reason);
    const noticeQualifier = await noticeQualifierOf(ctx, record.runId, reason, qualifier);
    const parkRequest: LaneRunParkRequest = {
      key,
      projectId: workOrder.projectId,
      workOrderId: record.workOrderId,
      runId: record.runId,
      reason,
      parkCount: record.parkCount,
      ...(noticeQualifier === null ? {} : { qualifier: noticeQualifier }),
      ...(reason === 'blocker-after-round-2' && parkedFindings !== undefined && parkedFindings !== null && parkedFindings.length > 0
        ? { findings: parkedFindings }
        : {}),
      ...(causes === null ? {} : { causes: causes.causes, causesState: causes.state, ...(causes.escalation === null ? {} : { escalation: causes.escalation }) }),
      ...(await failedGuardCheckOf(ctx, record, reason)),
      ...mergeItemOf(record, reason, workOrder),
    };
    const notice = await parkNotice.recordParkAttention(parkRequest);
    if (parkNeedsOwnerQuestion(reason, qualifier)) {
      const asked = await parkNotice.askParkQuestion(parkRequest);
      const questionId = asked.outcome === 'recorded' || asked.outcome === 'exists' ? asked.questionId : undefined;
      if (questionId !== undefined && reason !== 'one-way-door' && notice?.mergeItem !== 'failed') {
        const current = await ctx.deps.runRepo.get(record.runId);
        if (current !== null && current.parked !== null && current.parked.questionId === null) {
          await saveOrRefuse(ctx,
            {
              ...current,
              parked: { ...current.parked, questionId },
              revision: current.revision + 1,
            },
            request,
          );
        }
      }
    }
  } catch {
    // A notice failure or throw never blocks the park; the park stands as saved.
  }
}

/**
 * KF-36a: release the run's work order at a terminal transition (`merged` or
 * `stopped`), BEFORE the terminal conduct entry is appended. The rule
 * (`workOrderReleaseFor`) reads the reservations itself. Failure-tolerant like
 * `raiseParkNotice`: any throw (a read, the lists, the second save) is caught
 * and swallowed — the run still ends; the work order simply stays claimed (the
 * safe direction), for KF-36b's reconciliation.
 */
export async function releaseWorkOrderAtEnd(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  runEnds: 'merged' | 'stopped',
  request: AdvanceLaneRunRequest,
): Promise<void> {
  const workOrderRelease = ctx.deps.workOrderRelease;
  if (workOrderRelease === undefined) {
    return;
  }
  try {
    const workOrder = await workOrderRelease.findWorkOrderById(record.workOrderId);
    if (workOrder === null) {
      return;
    }
    const holdFacts = await workOrderHoldFacts(ctx.deps,
      record.workOrderId,
      record.attemptIds,
      record.runId,
    );
    const slotHeld = holdFacts.heldAttemptIds.length > 0;
    const otherRunActive = holdFacts.nonTerminalRunIds.length > 0;
    const answer = workOrderReleaseFor({
      runEnds,
      workOrderState: workOrder.state,
      slotHeld,
      otherRunActive,
    });
    if (answer === null) {
      return;
    }
    try {
      await workOrderRelease.saveWorkOrder({
        ...workOrder,
        state: answer,
        revision: workOrder.revision + 1,
        updatedAtIso: request.nowIso,
      });
    } catch {
      // A stale revision: another writer (such as `markMerged`) saved first.
      // Re-read once, re-apply the rule to the fresh record, and save once
      // more if it still answers non-null (the release is idempotent).
      const fresh = await workOrderRelease.findWorkOrderById(record.workOrderId);
      if (fresh === null) {
        return;
      }
      const retry = workOrderReleaseFor({
        runEnds,
        workOrderState: fresh.state,
        slotHeld,
        otherRunActive,
      });
      if (retry === null) {
        return;
      }
      await workOrderRelease.saveWorkOrder({
        ...fresh,
        state: retry,
        revision: fresh.revision + 1,
        updatedAtIso: request.nowIso,
      });
    }
  } catch {
    // Swallowed on purpose (see above): a failed release never blocks the
    // terminal transition; the work order stays claimed and KF-36b's
    // reconciliation closes it later.
  }
}

/**
 * The bounded findings snapshot of a finding-caused park (`blocker-after-
 * round-2` or `acceptance-rejected`), read once at park time and frozen on
 * the parked record (GB2 correction 2, RV3 req (d)). The review kinds are
 * ordered by `parkedFrom` and the attempts are walked newest-first to the
 * latest collected head; the first review receipt that still blocks
 * (`decideStoredReviewOutcome`) supplies the causing blocking findings through
 * `causingParkFindingsView` (guaranteed non-empty when a blocking receipt is
 * found).
 *
 * `null` means the findings could not be read at park time (unwired deps, a
 * missing attempt or head, an `unavailable` receipt lookup, or a read throw):
 * unread stays `null`, never `[]`. `undefined` means every lookup succeeded
 * and no failing review receipt exists at the head (e.g. a gate-caused park):
 * `findings` is omitted, never `[]`. Never throws.
 */
async function blockerFindingsFor(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  parkedFrom: LaneRunStateValue,
): Promise<readonly LaneRunParkFindingView[] | null | undefined> {
  const reviewRequest = ctx.deps.reviewRequest;
  const attemptRepo = ctx.deps.attemptRepo;
  if (reviewRequest === undefined || attemptRepo === undefined) {
    return null;
  }
  // The latest attempt with a collected head, newest first.
  let head: string | undefined;
  let attemptId: string | undefined;
  for (let index = record.attemptIds.length - 1; index >= 0; index -= 1) {
    const id = record.attemptIds[index];
    if (id === undefined) {
      continue;
    }
    try {
      const attempt = await attemptRepo.findAttemptById(id);
      const candidateHead = attempt?.artifacts?.headCommit;
      if (attempt !== null && candidateHead !== undefined) {
        head = candidateHead;
        attemptId = id;
        break;
      }
    } catch {
      return null;
    }
  }
  if (attemptId === undefined || head === undefined) {
    return null;
  }
  const kinds: readonly ('brief-check' | 'code-review' | 'pre-merge')[] =
    parkedFrom === 'brief-check'
      ? ['brief-check', 'code-review', 'pre-merge']
      : parkedFrom === 'awaiting-premerge' || parkedFrom === 'merging'
        ? ['pre-merge', 'code-review', 'brief-check']
        : ['code-review', 'brief-check', 'pre-merge'];
  let sawUnavailableOrThrow = false;
  // An unreadable journal lifts nothing: a failed receipt then stays a cause, as recorded.
  let run: StoredReviewRun = { runId: record.runId, round: record.round, entries: [] };
  try {
    run = { ...run, entries: await ctx.deps.runJournal.listForRun(record.runId) };
  } catch {
    // Kept without entries on purpose (see above).
  }
  for (const kind of kinds) {
    let found: FindLatestReceiptOfKindResult;
    try {
      found = await reviewRequest.findLatestReceiptOfKind({ attemptId, candidateHeadSha: head, kind });
    } catch {
      sawUnavailableOrThrow = true;
      continue;
    }
    if (found.outcome === 'unavailable') {
      sawUnavailableOrThrow = true;
      continue;
    }
    if (found.outcome === 'found' && decideStoredReviewOutcome(found.receipt, run) === 'failed') {
      const caused = causingParkFindingsView(found.receipt.findings);
      return caused.length > 0 ? caused : null;
    }
    // RV3: a `not-found` receipt of a review kind falls back to the latest
    // journal intent's minted request id before the kind is given up.
    if (found.outcome === 'not-found' && (kind === 'code-review' || kind === 'brief-check')) {
      try {
        const entries = await ctx.deps.runJournal.listForRun(record.runId);
        let mintedId: string | null = null;
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index]!;
          if (entry.kind !== 'intent' || entry.runId !== record.runId || entry.key === null) {
            continue;
          }
          const parsed = parseLaneRunKey(entry.key);
          if (parsed === null || parsed.kind !== 'step' || parsed.step !== kind) {
            continue;
          }
          mintedId = entry.mintedId;
          break;
        }
        if (mintedId !== null) {
          const byRequest = await reviewRequest.findReviewReceipt({
            attemptId,
            requestId: mintedId,
            candidateHeadSha: head,
          });
          if (
            byRequest.outcome === 'found' &&
            decideStoredReviewOutcome(byRequest.receipt, run) === 'failed'
          ) {
            const caused = causingParkFindingsView(byRequest.receipt.findings);
            return caused.length > 0 ? caused : null;
          }
          if (byRequest.outcome === 'unavailable') {
            sawUnavailableOrThrow = true;
          }
        }
      } catch {
        sawUnavailableOrThrow = true;
      }
    }
  }
  return sawUnavailableOrThrow ? null : undefined;
}

/**
 * PT1a: the gate-park evidence `classifyPark` reads: the screened file the
 * failing gate check named at the latest collected head, and the work order's
 * owned paths. Each part is `null` when it cannot be read (unwired port, no
 * collected head, a throw): unknown stays unknown. Never throws.
 */
async function gateParkEvidence(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
): Promise<{ readonly gateFailingFile: string | null; readonly ownedPaths: readonly string[] | null }> {
  const none = { gateFailingFile: null, ownedPaths: null };
  const reader = ctx.deps.gateFailingFile;
  const workOrderRepo = ctx.deps.workOrderRepo;
  if (reader === undefined || workOrderRepo === undefined) {
    return none;
  }
  try {
    for (let index = record.attemptIds.length - 1; index >= 0; index -= 1) {
      const id = record.attemptIds[index];
      if (id === undefined) {
        continue;
      }
      const attempt = await ctx.deps.attemptRepo.findAttemptById(id);
      const head = attempt?.artifacts?.headCommit;
      if (attempt === null || head === undefined) {
        continue;
      }
      const read = await reader.readGateFailingFile({ attemptId: id, headSha: head });
      const workOrder = await workOrderRepo.findWorkOrderById(record.workOrderId);
      return {
        gateFailingFile: read.outcome === 'found' ? read.failingFile : null,
        ownedPaths: workOrder === null ? null : [...workOrder.ownedPaths],
      };
    }
    return none;
  } catch {
    return none;
  }
}

/**
 * CRI C8: the label the code knows for a park (stale-base, a no-op fix round, a citation-invalid review the
 * re-review cleared), journalled right after the `parked` conduct entry. Every other park stays
 * `unlabelled` until an operator sets one. Best effort: a refused or throwing write never fails the park.
 */
export async function recordAutoParkLabel(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  reason: LaneRunParkReason,
): Promise<void> {
  try {
    const entries = await ctx.deps.runJournal.listForRun(request.runId);
    // An operator label already on this park wins: the code never writes beside one.
    if (parkLabelOf(entries, request.runId) !== 'unlabelled') {
      return;
    }
    const label = autoParkLabel({
      reason,
      citationCleared: citationClearedAtLatestReviewHead(entries, request.runId),
      priorSeatParks: seatParkCountOf(entries, request.runId, reason),
      ...(ctx.deps.maxSeatParks === undefined ? {} : { maxSeatParks: ctx.deps.maxSeatParks }),
      gitFolderChanged: gitFolderChangeOf(entries, request.runId) !== null,
    });
    if (label === null) {
      return;
    }
    const built = laneRunParkLabelKey(request.runId, ctx.deps.newUlid());
    if (!built.ok) {
      return;
    }
    if ((await appendRunIntent(ctx, request, built.key, null)) === null) {
      await appendRunResult(ctx, request, built.key, 'completed', 'park-labelled', label);
    }
  } catch {
    // The label is advisory: the park stands without it.
  }
}

/**
 * Journal why a seat escalation was refused (once per park and reason) so `conductor status` can show it
 * instead of a silent park. The park itself is unchanged. Best effort: a refused or throwing write never
 * fails the pass.
 */
export async function recordEscalationRefusal(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  reason: string,
): Promise<void> {
  try {
    const entries = await ctx.deps.runJournal.listForRun(request.runId);
    if (escalationRefusalOf(entries, request.runId) === reason) {
      return;
    }
    const built = laneRunParkLabelKey(request.runId, ctx.deps.newUlid());
    if (!built.ok) {
      return;
    }
    if ((await appendRunIntent(ctx, request, built.key, null)) === null) {
      await appendRunResult(ctx, request, built.key, 'completed', 'escalation-refused', reason);
    }
  } catch {
    // The record is advisory: the park stands without it.
  }
}

/**
 * Journal the closed provider code (billing, auth, rate limit) of a refused runner start on its own park-label
 * key, so a later park names it. Only a member of the closed list is written, never the refusal text. Best
 * effort: a refused or throwing write never fails the pass.
 */
export async function recordProviderRefusal(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  reason: string,
): Promise<void> {
  if (!PARK_CAUSE_PROVIDER_CODES.includes(reason)) {
    return;
  }
  try {
    const built = laneRunParkLabelKey(request.runId, ctx.deps.newUlid());
    if (!built.ok) {
      return;
    }
    if ((await appendRunIntent(ctx, request, built.key, null)) === null) {
      await appendRunResult(ctx, request, built.key, 'completed', 'provider-refused', reason);
    }
  } catch {
    // The record is advisory: the park stands without it.
  }
}

/**
 * Journal the detail code of a park on a park-label key of its own, so the notice and the status view can name it.
 * Best effort: a refused or throwing write never fails the park.
 */
async function recordParkDetail(ctx: AdvanceStepContext, request: AdvanceLaneRunRequest, detail: ParkDetailCode): Promise<void> {
  try {
    const built = laneRunParkLabelKey(request.runId, ctx.deps.newUlid());
    if (built.ok && (await appendRunIntent(ctx, request, built.key, null)) === null) {
      await appendRunResult(ctx, request, built.key, 'completed', 'park-labelled', detail);
    }
  } catch {
    // The record is advisory: the park stands without it.
  }
}

/** The code the notice carries: the park's qualifier, else the detail journalled for the park. */
async function noticeQualifierOf(ctx: AdvanceStepContext, runId: string, reason: LaneRunParkReason, qualifier: string | null): Promise<string | null> {
  return qualifier === null && PARK_DETAIL_REASONS.includes(reason)
    ? parkDetailCodeOf(await ctx.deps.runJournal.listForRun(runId), runId)
    : qualifier;
}

export async function performPark(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  reason: LaneRunParkReason,
  qualifier: string | null,
  parkedFrom: LaneRunStateValue,
  request: AdvanceLaneRunRequest,
  detail?: ParkDetailCode,
): Promise<AdvanceLaneRunResult> {
  // RV3 (req d): a park caused by review findings carries the non-empty
  // bounded findings that caused it; `findings: []` is refused at the domain
  // boundary, so only `null` (unread) or a non-empty snapshot is attached,
  // and a park with no failing review receipt omits `findings`.
  const findings =
    reason === 'blocker-after-round-2' || reason === 'acceptance-rejected'
      ? await blockerFindingsFor(ctx, record, parkedFrom)
      : undefined;
  // PT1a: the park's class, from data held at this point; ids and codes only.
  const gateEvidence =
    reason === 'blocker-after-round-2' && parkedFrom === 'gating'
      ? await gateParkEvidence(ctx, record)
      : { gateFailingFile: null, ownedPaths: null };
  const parkClass = classifyPark({
    reason,
    qualifier,
    parkedFrom,
    findingSeverities: Array.isArray(findings) ? findings.map((finding) => finding.severity) : null,
    gateFailingFile: gateEvidence.gateFailingFile,
    ownedPaths: gateEvidence.ownedPaths,
  });
  const parkedRecord: LaneRunRecord = {
    ...record,
    parked: {
      reason,
      qualifier,
      parkedFrom,
      questionId: null,
      class: parkClass,
      ...(findings === null || (findings !== undefined && findings.length > 0) ? { findings } : {}),
    },
    parkCount: record.parkCount + 1,
    revision: record.revision + 1,
    // AB-TP4A: a park clears any outstanding review-transport retry.
    ...(record.reviewTransportRetry != null ? { reviewTransportRetry: null } : {}),
    // CB16: a park clears the unreadable-CI counter, so a resumed run counts afresh.
    ...(record.ciUnreadable != null ? { ciUnreadable: null } : {}),
    // R7b2a: a re-park never carries an escalation forward; the once-per-run marker in the journal keeps it final.
    // The `escalation-seat-unavailable` park is the exception: it keeps the recorded escalation. A resume
    // returns to fixing and parks the same way again.
    ...(record.seatEscalation != null && reason !== 'escalation-seat-unavailable' ? { seatEscalation: null } : {}),
  };
  const saved = await saveOrRefuse(ctx, parkedRecord, request);
  if (!saved.ok) {
    return { outcome: 'refused', reason: saved.reason };
  }
  const appended = await appendConduct(ctx, request, 'parked');
  if (!appended.ok) {
    return refusedResult(appended);
  }
  await recordAutoParkLabel(ctx, request, reason);
  if (detail !== undefined) {
    await recordParkDetail(ctx, request, detail);
  }
  if (reason === 'escalation-seat-unavailable') {
    await recordEscalationRefusal(ctx, request, 'escalation-seat-unconfigured');
  }
  // F198: preserve and NAME the worktree this run leaves behind, so work no
  // commit carries is discoverable instead of orphaned. Never resets, never
  // throws, and never fails the park.
  await preserveParkedWorktree(ctx.deps, saved.record ?? parkedRecord, reason, request.nowIso);
  await raiseParkNotice(ctx, saved.record ?? parkedRecord, reason, qualifier, request);
  return { outcome: 'parked', reason, qualifier };
}

/** The acts' own cost-ceiling re-check (§3.6): park before anything is written. */
export async function ceilingPark(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  if (!gathered.facts.costCeilingReached) {
    return null;
  }
  return performPark(ctx, record, 'cost-ceiling', null, gathered.facts.state, request);
}

export async function appendRunIntent(ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  key: string,
  mintedId: string | null,
  carry?: PremergeCarry,
): Promise<AdvanceStepRefusal | null> {
  // FT2: every journal append the advance use case makes presents the lease's
  // fence token, so a stale or expired holder cannot write after a takeover.
  // The request's lease is validated upstream; an absent one (only partial
  // callers) keeps the legacy unfenced append.
  const lease = request.lease;
  const fence = lease === null || typeof lease !== 'object'
    ? null
    : fenceTokenOf(lease);
  const appended = await ctx.deps.runJournal.append(
    laneRunIntentEntry(ctx.deps.newUlid(), request.runId, key, mintedId, request.nowIso, carry),
    fence ?? undefined,
  );
  return appended.outcome === 'appended' ? null
    : { reason: 'journal-refused', journalRefusal: appended.reason, detail: appended.detail };
}

export async function appendRunResult(ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  key: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode | null,
  detail: string | null = null,
  gateFailure: LaneRunGateFailure | null = null,
): Promise<AdvanceStepRefusal | null> {
  const lease = request.lease;
  const fence = lease === null || typeof lease !== 'object'
    ? null
    : fenceTokenOf(lease);
  const appended = await ctx.deps.runJournal.append(
    laneRunResultEntry(ctx.deps.newUlid(), request.runId, key, outcome, reasonCode, request.nowIso, detail, gateFailure),
    fence ?? undefined,
  );
  return appended.outcome === 'appended' ? null
    : { reason: 'journal-refused', journalRefusal: appended.reason, detail: appended.detail };
}

/** The minted id of a key's intent, or null when the key has no intent. */
export async function intentMintedIdOf(ctx: AdvanceStepContext, key: string): Promise<string | null> {
  const entries = await ctx.deps.runJournal.listForKey(key);
  for (const entry of entries) {
    if (entry.kind === 'intent') {
      return entry.mintedId;
    }
  }
  return null;
}

export async function appendConduct(ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  state: LaneRunStateValue,
  mode: ParkEscalationMode | typeof SEAT_ESCALATION_MODE | null = null,
): Promise<WriteOutcome> {
  // FT2: the conduct entry is fenced like the intent and the result.
  const lease = request.lease;
  const fence = lease === null || typeof lease !== 'object'
    ? null
    : fenceTokenOf(lease);
  const appended = await ctx.deps.runJournal.append(
    laneRunConductEntry(ctx.deps.newUlid(), request.runId, state, request.nowIso, mode),
    fence ?? undefined,
  );
  return appended.outcome === 'appended' ? { ok: true }
    : { ok: false, reason: 'journal-refused', journalRefusal: appended.reason, detail: appended.detail };
}

/**
 * The plain reason of a state entry, journalled beside it.
 *
 * The run journal carries a plain detail only on a result: the conduct entry that names the
 * state entered has no detail slot, and the journal's own rules live outside this unit. So the
 * reason rides a keyed result of its own — the way the platform already records a plain fact
 * about a run (the park label, the provider refusal, the escalation refusal), on a fresh note
 * key of the run. Best effort: a refused or throwing write never fails the state entry.
 */
async function recordStateEntryReason(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  detail: string,
): Promise<void> {
  try {
    const built = laneRunParkLabelKey(request.runId, ctx.deps.newUlid());
    if (!built.ok) {
      return;
    }
    if ((await appendRunIntent(ctx, request, built.key, null)) !== null) {
      return;
    }
    await appendRunResult(ctx, request, built.key, 'completed', null, detail);
  } catch {
    // The reason is advisory: the state entry stands without it.
  }
}

export async function saveOrRefuse(ctx: AdvanceStepContext, next: LaneRunRecord, request: AdvanceLaneRunRequest): Promise<WriteOutcome> {
  const saved = await ctx.deps.runRepo.save(next, {
    holderId: request.lease.holderId,
    fence: request.lease.fence,
    nowIso: request.nowIso,
  });
  return saved.outcome === 'saved' ? { ok: true, record: saved.record } : { ok: false, reason: 'save-refused' };
}

/**
 * CB16 (revision note): each counted wait bumps the run revision because the store's CAS requires
 * stored revision + 1 on every record write, and the counter has to live on the record to reach the
 * pure decider. An owner stop or resume that carries an older expectedRevision gets `stale-revision`
 * and re-reads, exactly as for any other pass write; it is never lost, and the driver holds the lease
 * so no two writers race. Moving the counter to a side store was judged a larger change than this one.
 *
 * CB16: keep the run record's consecutive-unknown-CI counter in step with this pass's read.
 * An `unknown` read at the head counts one more; any other read in `watching-ci` clears a
 * counter that exists (no write when there is none). Returns the record to carry on with, or a
 * refusal when the save was refused.
 */
export async function trackCiUnreadable(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  facts: { readonly state: LaneRunStateValue; readonly ci: string; readonly head12: string | null },
  waitingOnUnknownCi: boolean,
  request: AdvanceLaneRunRequest,
): Promise<{ readonly ok: true; readonly record: LaneRunRecord } | { readonly ok: false; readonly result: AdvanceLaneRunResult }> {
  if (facts.state !== 'watching-ci') {
    return { ok: true, record };
  }
  let next: LaneRunRecord | null = null;
  if (waitingOnUnknownCi && facts.head12 !== null) {
    // The streak's first read time is kept for the same head; the pass clock is the only time source.
    const prior = ciUnreadableCountOf(record, facts.head12);
    // A counter from the earlier shape has no start: this read sets it, so the window starts now.
    const first = (prior > 0 ? record.ciUnreadable?.firstUnknownAtIso : undefined) ?? request.nowIso;
    next = {
      ...record,
      ciUnreadable: { head12: facts.head12, count: Math.min(prior + 1, CI_UNREADABLE_COUNT_CAP), firstUnknownAtIso: first },
      revision: record.revision + 1,
    };
  } else if (facts.ci !== 'unknown' && record.ciUnreadable != null) {
    next = { ...record, ciUnreadable: null, revision: record.revision + 1 };
  }
  if (next === null) {
    return { ok: true, record };
  }
  const saved = await saveOrRefuse(ctx, next, request);
  if (!saved.ok) {
    return { ok: false, result: { outcome: 'refused', reason: saved.reason } };
  }
  return { ok: true, record: saved.record ?? next };
}

/**
 * Cost bound of one inspection's uncommitted path list. Longer lists are
 * refused in O(1) by `readBoundedDenseArray` before any key is enumerated.
 * Far above a real worktree's tracked dirty set.
 */
const PARK_ESCALATION_UNCOMMITTED_MAX = 4096;

/** A full lowercase 40-hex git SHA (CE2), local to this module's head-fact read. */
const LANE_HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

const STAY_PARKED: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'parked' };

/**
 * The dirty-worktree fact for a park escalation (CE1w), modelled on
 * `worktreeCleanForReGateOf`. An unwired port, a missing recorded host
 * (Q2a-2: never the local executor), a throw (a timeout included) or a
 * malformed `uncommittedPaths` is `undefined` (`missing-dirty-worktree-fact`),
 * never a guess and never a throw. The path list is read through its own
 * descriptor and `readBoundedDenseArray`: O(1) refusal of a non-array, a
 * wrong prototype, an accessor or a list longer than the cap, then one
 * descriptor per index. A getter on the list never runs.
 *
 * CE2: `headAdvanced` is the strict inequality of the inspection's
 * `checkedOutCommit` and the attempt's collected `headCommit`, both of which
 * must be valid lowercase 40-hex SHAs. It proves the head differs, not that
 * it advanced (SPLIT_NEXT: the recollect must verify ancestry). FY03F: when
 * either head is missing, malformed, uppercase or getter-backed the whole
 * fact is `undefined`, as `ResumeLaneRunUseCase.dirtyWorktreeFactOf` is `null`.
 */
export async function dirtyWorktreeFactOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord | null,
): Promise<{ readonly trackedFilesChanged: number; readonly headAdvanced?: boolean } | undefined> {
  const port = ctx.deps.worktreeInspect;
  if (port?.inspectWorktree === undefined || latest === null) {
    return undefined;
  }
  const recordedHost = conductedRunnerOf(latest);
  if (recordedHost === null) {
    return undefined;
  }
  let inspection: unknown;
  try {
    inspection = await port.inspectWorktree({
      worktreePath: latest.worktreePath,
      baseCommit: latest.baseCommit,
      expectedArtifactPaths: [],
      recordedHost,
    });
  } catch {
    return undefined;
  }
  if (typeof inspection !== 'object' || inspection === null) {
    return undefined;
  }
  let paths: unknown;
  let checkedOutCommit: unknown;
  try {
    // Own data descriptor only: an accessor's `value` is absent, so the
    // getter never runs.
    paths = Object.getOwnPropertyDescriptor(inspection, 'uncommittedPaths')?.value;
    checkedOutCommit = Object.getOwnPropertyDescriptor(inspection, 'checkedOutCommit')?.value;
  } catch {
    return undefined;
  }
  const bounded = readBoundedDenseArray(paths, PARK_ESCALATION_UNCOMMITTED_MAX);
  if (bounded === null) {
    return undefined;
  }
  // CE2: the attempt's collected head commit, read through its own
  // descriptor too. A missing or malformed one leaves the head fact absent.
  let headCommit: unknown;
  try {
    headCommit = Object.getOwnPropertyDescriptor(latest, 'artifacts')?.value;
    headCommit = Object.getOwnPropertyDescriptor(headCommit, 'headCommit')?.value;
  } catch {
    headCommit = undefined;
  }
  const headAdvanced =
    typeof checkedOutCommit === 'string' &&
    typeof headCommit === 'string' &&
    LANE_HEAD_SHA_PATTERN.test(checkedOutCommit) &&
    LANE_HEAD_SHA_PATTERN.test(headCommit)
      ? checkedOutCommit !== headCommit
      : undefined;
  // FY03F: an unknown head (either side missing, malformed, uppercase,
  // getter-backed or a Proxy) fails closed exactly as the resume path does:
  // no fact at all, so the park stays parked (`missing-dirty-worktree-fact`)
  // instead of escalating a dirty worktree on a head nobody could verify.
  // O(1) beyond the reads above.
  return headAdvanced === undefined ? undefined : { trackedFilesChanged: bounded.length, headAdvanced };
}

/**
 * Escalate a parked `fix-no-progress` run into `fixing` (`commit-pending`)
 * once, when the worktree has tracked uncommitted edits (CE1w). Every refusal
 * stays parked or is a typed `refused`; nothing here throws, and a run at
 * its fix-round limit is not escalated (`fixingRules` would re-park
 * `blocker-after-round-2` on the next tick). The round check and the halt /
 * pending-intent guards are O(1) and run before any port read.
 */
export async function tryEscalatePark(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  if (request.halted === true || request.newModelWorkHeld === true || gathered.facts.pendingIntent !== null) {
    return STAY_PARKED;
  }
  const limit = laneRunFixRoundLimitOf(record);
  // O(1). Entering `fixing` from the last fix round mints one past the
  // limit, which `fixingRules` parks immediately.
  if (!Number.isSafeInteger(record.round) || record.round >= limit) {
    return STAY_PARKED;
  }
  // PF8: only a `fix-no-progress` park is ever escalated (`decideParkEscalation`
  // stays parked for every other reason), so the worktree inspection (several
  // remote calls) runs for that reason alone. The stay is the same one the
  // check below would return.
  if (record.parked?.reason !== 'fix-no-progress') {
    return STAY_PARKED;
  }
  const dirtyWorktree = await dirtyWorktreeFactOf(ctx, gathered.latestAttempt);
  // The escalation history is a fresh journal read. The value is untrusted:
  // a non-array, a throwing Proxy or an over-long list stays parked inside
  // `checkParkEscalation` / `decideParkEscalation`, and a throw from the
  // read itself stays parked too.
  let history: unknown;
  try {
    history = await ctx.deps.runJournal.listForRun(request.runId);
  } catch {
    return STAY_PARKED;
  }
  let check: ReturnType<typeof checkParkEscalation>;
  try {
    check = checkParkEscalation({
      record,
      state: gathered.facts.state,
      stopMode: gathered.facts.stopMode,
      expectedRevision: record.revision,
      history: history as readonly unknown[],
      dirtyWorktree,
    });
  } catch {
    return STAY_PARKED;
  }
  if (!check.ok) {
    return STAY_PARKED;
  }
  const built = buildLaneRunStepKey({
    runId: record.runId,
    round: record.round,
    step: 'park',
    seatIndex: record.parkCount,
    attemptOrdinal: null,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    return STAY_PARKED;
  }
  if (!canEnterLaneRunState('parked', check.to, null, false, undefined, true)) {
    return { outcome: 'refused', reason: 'illegal-transition' };
  }
  const escalated: LaneRunRecord = {
    ...record,
    parked: null,
    revision: record.revision + 1,
    // AB-TP4A: a park-exit escalation clears any outstanding review-transport retry.
    ...(record.reviewTransportRetry != null ? { reviewTransportRetry: null } : {}),
  };
  const intentRefusal = await appendRunIntent(ctx, request, built.key, null);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  const conducted = await appendConduct(ctx, request, check.to);
  if (!conducted.ok) {
    return refusedResult(conducted);
  }
  const saved = await saveOrRefuse(ctx, escalated, request);
  if (!saved.ok) {
    return { outcome: 'refused', reason: saved.reason };
  }
  const resultRefusal = await appendRunResult(
    ctx,
    request,
    built.key,
    'completed',
    check.journalReasonCode,
    check.journalDetail,
  );
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'entered', state: check.to };
}

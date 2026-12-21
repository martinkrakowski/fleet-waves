// Implemented for migration step 2 — fresh fix rounds, never resumed sessions.
/**
 * PrepareFixAttemptUseCase: create a fresh attempt with numbered fixes after
 * the prior attempt is collected (artifact manifest sealed) or cancelled. A
 * fix round never resumes the prior session; its conversation is not the new
 * attempt's. The new identity is created only when no other attempt on the
 * work order can still touch the shared worktree and the fix identity is
 * unused. When the prior attempt carries a seat plan, the fix attempt is
 * bound to the next eligible fix seat (S1 round-robin); an exhausted plan
 * refuses.
 */

import type { AttemptRecord } from '../../domain/execution-records.js';
import { runnerHasHostName } from '../../domain/execution-records.js';
import { FREE_SEATS_NOT_ALLOWED_REASON, historyEntryOf, seatSelectionRecord, selectSeat } from '../../domain/seat-selection.js';
import type { FreeSeatBarResolver } from './free-seat-eligibility.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import {
  FIX_READY_PRIOR_STATES,
  FIX_NON_BLOCKING_SIBLING_STATES,
  attemptStateLabel,
} from '../../domain/value-objects/AttemptState.vo.js';
import type {
  PrepareFixAttemptPort,
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../ports/in/PrepareFixAttemptPort.in-port.js';
import { laneRunAttemptCollectRefusalNormalized, laneRunAttemptStopResultCode } from '../../domain/lane-run-step-facts.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { laneRunJournalState, type LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { readBoundedDenseArray } from '../../domain/plain-record-reads.js';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { evaluateUnitFixCap, type UnitFixCapAttempt, type UnitFixCapWorkOrder } from '../../domain/unit-fix-cap.js';
import { call as callWithDeadline, recreateReleasedWorktree } from './resume-recreate-worktree.js';
import type { ResumeRecreateDependencies } from './resume-recreate-worktree.js';

interface PrepareFixAttemptSharedDependencies {
  /**
   * CB17: the free seat ids the work order's project may not use; the fix seat selection skips them
   * as it skips an unhealthy seat. Absent: nothing is barred here (the dispatch check still guards).
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
  readonly attemptRepo: AttemptRepositoryPort;
  /** Maximum fix attempts across all work orders in one project-and-lane unit. */
  readonly maxFixAttemptsPerUnit?: number;
  /** Maximum attempts on one escalation seat across all work orders in one project-and-lane unit. */
  readonly maxEscalationAttemptsPerUnit?: number;
  /** Read-only lane run store; with `runJournal`, lets a normalized collect refusal excuse an `ended` sibling. */
  readonly runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal?: Pick<LaneRunJournalPort, 'listForRun'>;
  /** GCPARK1b: recreates the run's released worktree before a fix attempt is saved. */
  readonly worktreeRecreate?: ResumeRecreateDependencies;
}

export interface PrepareFixAttemptWithoutUnitCapDependencies extends PrepareFixAttemptSharedDependencies {
  /** The unit-cap store is absent, so the legacy path needs no Proxy detector. */
  readonly workOrderRepo?: undefined;
  readonly isProxy?: undefined;
}

export interface PrepareFixAttemptUnitCapDependencies extends PrepareFixAttemptSharedDependencies {
  /** Read-only work-order store used to enforce unit-wide fix caps. */
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'>;
  /** The trusted Proxy detector (`types.isProxy`, bound in infrastructure); required, never defaulted. */
  readonly isProxy: IsProxy;
  /** Zoned ISO time the cap was switched on; fix attempts created before it do not count. */
  readonly unitFixCapActivatedAtIso: string;
  /** Required with the cap: the run journal tells an operator's stop from a time limit. */
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun'>;
}

export type PrepareFixAttemptDependencies =
  | PrepareFixAttemptWithoutUnitCapDependencies
  | PrepareFixAttemptUnitCapDependencies;

export interface FixPriorLaneRunReads {
  readonly runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal?: Pick<LaneRunJournalPort, 'listForRun'>;
}

/**
 * True only when the run holding `attemptId` journalled a normalized collect refusal as that attempt's
 * latest final collect result. Any missing port, missing run, malformed read or thrown error is false,
 * so the ended sibling stays a blocker.
 */
async function isEndedSiblingNormalized(
  attemptId: string,
  workOrderId: string,
  laneRun: FixPriorLaneRunReads | undefined,
): Promise<boolean> {
  const runRepo = laneRun?.runRepo;
  const runJournal = laneRun?.runJournal;
  if (runRepo === undefined || runJournal === undefined) {
    return false;
  }
  try {
    const runs = await runRepo.list();
    if (!Array.isArray(runs)) {
      return false;
    }
    const run = runs.find(
      (candidate) =>
        candidate.workOrderId === workOrderId &&
        Array.isArray(candidate.attemptIds) &&
        candidate.attemptIds.includes(attemptId),
    );
    if (run === undefined) {
      return false;
    }
    const entries = await runJournal.listForRun(run.runId);
    if (!Array.isArray(entries)) {
      return false;
    }
    return laneRunAttemptCollectRefusalNormalized(entries, run.runId, attemptId);
  } catch {
    return false;
  }
}

export interface FixPriorCheckResult {
  readonly prior: AttemptRecord | null;
  readonly refusal: string | null;
}

/**
 * C1b: fix attempts share the lane's worktree, so a fix attempt starts only after its prior attempt is
 * collected (artifact manifest sealed) or cancelled, and while no other attempt on the work order can
 * still touch the worktree. Used by prepare and by dispatch; a refusal names only ids and states.
 */
export async function checkFixPriorSettled(
  attemptRepo: AttemptRepositoryPort,
  fix: { readonly fixAttemptId: string; readonly workOrderId: string; readonly priorAttemptId: string | null },
  laneRun?: FixPriorLaneRunReads,
): Promise<FixPriorCheckResult> {
  if (!fix.priorAttemptId || fix.priorAttemptId.trim().length === 0) {
    return { prior: null, refusal: 'Prior attempt not found for work order' };
  }
  const prior = await attemptRepo.findAttemptById(fix.priorAttemptId);
  if (!prior || prior.workOrderId !== fix.workOrderId) {
    return { prior: null, refusal: 'Prior attempt not found for work order' };
  }
  const settledNormalized =
    prior.state === 'ended' && (await isEndedSiblingNormalized(prior.id, fix.workOrderId, laneRun));
  if (!FIX_READY_PRIOR_STATES.includes(prior.state) && !settledNormalized) {
    const label = attemptStateLabel(prior.state);
    return {
      prior,
      refusal: `Prior attempt ${prior.id} is ${label}; a fix attempt starts only after it is collected or cancelled`,
    };
  }
  const siblings = await attemptRepo.listAttemptsByWorkOrder(fix.workOrderId);
  if (!Array.isArray(siblings)) {
    return { prior, refusal: 'Failed to list attempts for work order' };
  }
  let blocker: AttemptRecord | undefined;
  for (const a of siblings) {
    if (a.id === fix.fixAttemptId || a.id === prior.id || FIX_NON_BLOCKING_SIBLING_STATES.includes(a.state)) {
      continue;
    }
    if (a.state === 'ended' && (await isEndedSiblingNormalized(a.id, fix.workOrderId, laneRun))) {
      continue;
    }
    blocker = a;
    break;
  }
  if (blocker) {
    const blockerLabel = attemptStateLabel(blocker.state);
    return {
      prior,
      refusal: `Attempt ${blocker.id} on the same work order is ${blockerLabel}; a fix attempt starts only after it is collected or cancelled`,
    };
  }
  return { prior, refusal: null };
}

const MALFORMED_FIX_NUMBER_REASON = 'Malformed fixNumber on existing attempt';

function readValidFixNumber(attempt: AttemptRecord): { ok: true; value: number } | { ok: false } {
  try {
    const value: unknown = attempt.fixNumber;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return { ok: true, value };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Strictly increasing per run: 1 + the highest valid fixNumber among the attempts of the run that holds the
 * prior attempt, with the prior's own fixNumber as the floor. Without a run store (or a run holding the prior)
 * it is `prior.fixNumber + 1`.
 */
async function nextRunFixNumber(
  attemptRepo: AttemptRepositoryPort,
  runRepo: Pick<LaneRunRepositoryPort, 'list'> | undefined,
  workOrderId: string,
  prior: AttemptRecord,
): Promise<{ ok: true; fixNumber: number } | { ok: false; reason: string }> {
  const priorFixNumber = readValidFixNumber(prior);
  if (!priorFixNumber.ok) {
    return { ok: false, reason: MALFORMED_FIX_NUMBER_REASON };
  }
  let highest = priorFixNumber.value;
  if (runRepo !== undefined) {
    let runs: Awaited<ReturnType<typeof runRepo.list>>;
    try {
      runs = await runRepo.list();
    } catch {
      return { ok: false, reason: 'Failed to list lane runs' };
    }
    if (!Array.isArray(runs)) {
      return { ok: false, reason: 'Failed to list lane runs' };
    }
    const run = runs.find((candidate) => Array.isArray(candidate.attemptIds) && candidate.attemptIds.includes(prior.id));
    if (run !== undefined) {
      const siblings = await attemptRepo.listAttemptsByWorkOrder(workOrderId);
      if (!Array.isArray(siblings)) {
        return { ok: false, reason: 'Failed to list attempts for work order' };
      }
      for (const sibling of siblings) {
        if (!run.attemptIds.includes(sibling.id)) {
          continue;
        }
        const read = readValidFixNumber(sibling);
        if (!read.ok) {
          return { ok: false, reason: MALFORMED_FIX_NUMBER_REASON };
        }
        highest = Math.max(highest, read.value);
      }
    }
  }
  const nextFixNumber = highest + 1;
  if (!Number.isSafeInteger(nextFixNumber)) {
    return { ok: false, reason: MALFORMED_FIX_NUMBER_REASON };
  }
  return { ok: true, fixNumber: nextFixNumber };
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Work orders one unit may hold; more than this refuses before any attempt list is read. */
const UNIT_WORK_ORDER_LIMIT = 512;

/** Bounds for whole store lists: a project holds thousands of work orders, so the unit bound does not apply here. */
const STORE_LIST_LIMITS = Object.freeze({ maxArrayLength: 100_000, maxNodes: 5_000_000, maxStringLength: 1_000_000 });

/** A store answer that is not what its port promises; the caller answers `unit-fix-cap-unreadable`. */
class UnreadableUnitError extends Error {}

function readStoreRecord(raw: unknown): Readonly<Record<string, unknown>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new UnreadableUnitError();
  }
  return raw as Record<string, unknown>;
}

function readStoreList(raw: unknown, isProxy: IsProxy): readonly Readonly<Record<string, unknown>>[] {
  const snapshot = snapshotPlainData(raw, isProxy, STORE_LIST_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    throw new UnreadableUnitError();
  }
  return snapshot.value.map(readStoreRecord);
}

/** The three identity fields the cap reads; the store owns the rest of the record's validation. */
function readUnitIdentity(record: Readonly<Record<string, unknown>>): {
  readonly id: string;
  readonly projectId: string;
  readonly laneId: string;
} {
  const { id, projectId, laneId } = record;
  if (!isNonEmpty(id) || !isNonEmpty(projectId) || !isNonEmpty(laneId)) {
    throw new UnreadableUnitError();
  }
  return { id, projectId, laneId };
}

/** The seat a stored attempt names; null only without a seat plan, which is also never an escalation. */
function readUnitSeat(record: Readonly<Record<string, unknown>>): UnitFixCapAttempt['seatSelection'] {
  const { seatPlan, seatSelection } = record;
  if (isAbsent(seatPlan) && isAbsent(seatSelection)) {
    return null;
  }
  const { seatId } = readStoreRecord(seatSelection);
  if (!isNonEmpty(seatId)) {
    throw new UnreadableUnitError();
  }
  return { seatId };
}

function isAbsent(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function hasRecordedCommit(record: Readonly<Record<string, unknown>>): boolean {
  if (record.outcome === 'done') {
    return true;
  }
  const commits = isAbsent(record.artifacts) ? [] : readStoreRecord(record.artifacts).commitsSinceBase;
  return Array.isArray(commits) && commits.length > 0;
}

type StopResultReader = (attemptId: unknown) => Promise<string | null>;

/** Reads the last stop a lane run journalled for an attempt; the run list is read at most once. */
function stopResultReader(deps: PrepareFixAttemptUnitCapDependencies): StopResultReader {
  let runs: Promise<readonly Readonly<Record<string, unknown>>[]> | undefined;
  return async (attemptId) => {
    if (!isNonEmpty(attemptId)) {
      throw new UnreadableUnitError();
    }
    runs ??= deps.runRepo.list().then((listed) => readStoreList(listed, deps.isProxy));
    const run = (await runs).find(({ attemptIds }) => Array.isArray(attemptIds) && attemptIds.includes(attemptId));
    if (run === undefined) {
      return null;
    }
    if (!isNonEmpty(run.runId)) {
      throw new UnreadableUnitError();
    }
    const entries = readStoreList(await deps.runJournal.listForRun(run.runId), deps.isProxy);
    return laneRunAttemptStopResultCode(entries as unknown as readonly LaneRunJournalEntryRecord[], run.runId, attemptId);
  };
}

/** Projects one stored attempt for the evaluator, which owns every counting rule and checks the values. */
async function readUnitAttempt(
  record: Readonly<Record<string, unknown>>,
  readStopResult: StopResultReader,
): Promise<UnitFixCapAttempt> {
  const { kind } = record;
  if (kind !== 'initial' && kind !== 'fix') {
    throw new UnreadableUnitError();
  }
  const cancelled = record.state === 'cancelled';
  const stopReason = (record.stopReason ?? null) as string | null;
  return {
    kind,
    createdAtIso: record.createdAtIso as string,
    cancelled,
    committed: hasRecordedCommit(record),
    seatSelection: kind === 'fix' ? readUnitSeat(record) : null,
    stopReason,
    stopResultCode: kind === 'fix' && cancelled && stopReason === null ? await readStopResult(record.id) : null,
  };
}

/** Every work order sharing the current one's project and lane, with its attempts; null when the current one is absent. */
async function readUnit(
  deps: PrepareFixAttemptUnitCapDependencies,
  workOrderId: string,
): Promise<readonly UnitFixCapWorkOrder[] | null> {
  const found: unknown = await deps.workOrderRepo.findWorkOrderById(workOrderId);
  if (found === null) {
    return null;
  }
  const current = readStoreList([found], deps.isProxy).map(readUnitIdentity)[0]!;
  if (current.id !== workOrderId) {
    throw new UnreadableUnitError();
  }
  const listed = readStoreList(await deps.workOrderRepo.listWorkOrdersByProject(current.projectId), deps.isProxy);
  const ids = new Set([current.id]);
  for (const order of listed.map(readUnitIdentity)) {
    if (order.projectId === current.projectId && order.laneId === current.laneId) {
      ids.add(order.id);
    }
  }
  if (ids.size > UNIT_WORK_ORDER_LIMIT) {
    throw new UnreadableUnitError();
  }
  const readStopResult = stopResultReader(deps);
  const unit: UnitFixCapWorkOrder[] = [];
  for (const id of ids) {
    const attempts = readStoreList(await deps.attemptRepo.listAttemptsByWorkOrder(id), deps.isProxy);
    const projected: UnitFixCapAttempt[] = [];
    for (const attempt of attempts) {
      projected.push(await readUnitAttempt(attempt, readStopResult));
    }
    unit.push({ workOrderId: id, attempts: projected });
  }
  return unit;
}

/**
 * The unit-cap refusal, or null when the unit may take another fix attempt. Any read failure or malformed
 * record refuses. The count and the later save are not one transaction: like the sibling check below, this
 * relies on the single conductor writer, and admission holds back a second run whose owned paths overlap.
 */
async function unitFixCapRefusal(
  deps: PrepareFixAttemptUnitCapDependencies,
  request: PrepareFixAttemptRequest,
): Promise<string | null> {
  let workOrders: readonly UnitFixCapWorkOrder[] | null;
  try {
    workOrders = await readUnit(deps, request.workOrderId);
  } catch {
    return 'unit-fix-cap-unreadable';
  }
  if (workOrders === null) {
    return 'unit-fix-cap-no-work-order';
  }
  const { maxFixAttemptsPerUnit, maxEscalationAttemptsPerUnit } = deps;
  const decision = evaluateUnitFixCap(
    {
      workOrders,
      activatedAtIso: deps.unitFixCapActivatedAtIso,
      ...(maxFixAttemptsPerUnit === undefined ? {} : { maxFixAttemptsPerUnit }),
      ...(maxEscalationAttemptsPerUnit === undefined ? {} : { maxEscalationAttemptsPerUnit }),
      // A blank or non-string seat is refused by the seat selection itself.
      ...(isNonEmpty(request.escalationSeatId) ? { escalationSeatId: request.escalationSeatId.trim() } : {}),
    },
    deps.isProxy,
  );
  return decision.allowed ? null : decision.reason;
}

/** Oldest first; ties keep repository order. */
function byCreatedAt(left: AttemptRecord, right: AttemptRecord): number {
  return left.createdAtIso.localeCompare(right.createdAtIso);
}

export class PrepareFixAttemptUseCase implements PrepareFixAttemptPort {
  constructor(private readonly deps?: PrepareFixAttemptDependencies) {}

  async prepareFixAttempt(request: PrepareFixAttemptRequest): Promise<PrepareFixAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: PrepareFixAttemptUseCase');
    }

    const requiredFields: readonly (keyof PrepareFixAttemptRequest)[] = [
      'fixAttemptId',
      'workOrderId',
      'priorAttemptId',
    ];
    const missingFields = requiredFields.filter((field) => !isNonEmpty(request[field]));
    if (missingFields.length > 0) {
      return { outcome: 'refused', reason: `Missing required fix attempt fields: ${missingFields.join(', ')}` };
    }
    if (request.fixAttemptId === request.priorAttemptId) {
      return { outcome: 'refused', reason: 'fixAttemptId must differ from priorAttemptId' };
    }
    if (!Array.isArray(request.numberedFixes) || request.numberedFixes.length === 0) {
      return { outcome: 'refused', reason: 'numberedFixes must record at least one fix' };
    }
    const hasBriefDigest = request.briefDigest !== undefined;
    const hasBriefPackagePath = request.briefPackagePath !== undefined;
    if (hasBriefDigest !== hasBriefPackagePath) {
      return { outcome: 'refused', reason: 'briefDigest and briefPackagePath must be given together' };
    }
    if (hasBriefDigest && (!isNonEmpty(request.briefDigest) || !isNonEmpty(request.briefPackagePath))) {
      return { outcome: 'refused', reason: 'briefDigest and briefPackagePath must be non-empty strings' };
    }

    const check = await checkFixPriorSettled(
      this.deps.attemptRepo,
      {
        fixAttemptId: request.fixAttemptId,
        workOrderId: request.workOrderId,
        priorAttemptId: request.priorAttemptId,
      },
      { runRepo: this.deps.runRepo, runJournal: this.deps.runJournal },
    );
    if (check.refusal !== null || check.prior === null) {
      return { outcome: 'refused', reason: check.refusal ?? 'Prior attempt not found for work order' };
    }
    const prior = check.prior;

    if (request.worktreePath !== undefined && request.worktreePath !== prior.worktreePath) {
      return {
        outcome: 'refused',
        reason: `worktreePath does not match prior attempt: expected ${prior.worktreePath}, got ${request.worktreePath}`,
      };
    }
    if (request.baseCommit !== undefined && request.baseCommit !== prior.baseCommit) {
      return {
        outcome: 'refused',
        reason: `baseCommit does not match prior attempt: expected ${prior.baseCommit}, got ${request.baseCommit}`,
      };
    }

    const existingFix = await this.deps.attemptRepo.findAttemptById(request.fixAttemptId);
    if (existingFix) {
      return { outcome: 'refused', reason: `Fix attempt id already exists: ${request.fixAttemptId}` };
    }

    // After the existing-id check: a repeated request for a saved attempt is answered as existing, not as capped.
    if (this.deps.workOrderRepo !== undefined) {
      const capRefusal = await unitFixCapRefusal(this.deps, request);
      if (capRefusal !== null) {
        return { outcome: 'refused', reason: capRefusal };
      }
    }

    // S1: a prior attempt with a seat plan hands the next fix seat to this
    // attempt by the per-lane round-robin. No plan keeps today's behaviour.
    let seatFields: Pick<AttemptRecord, 'seatPlan' | 'seatSelection'> = {};
    if (request.escalationSeatId !== undefined) {
      // R7b: the escalation round names its seat; there is no rotation to fall back to.
      if (!isNonEmpty(request.escalationSeatId)) {
        return { outcome: 'refused', reason: 'escalationSeatId must be a non-empty string' };
      }
      const wanted = request.escalationSeatId.trim();
      const created = SeatPlan.create(prior.seatPlan);
      if (!created.success || created.value === undefined) {
        return { outcome: 'refused', reason: 'Escalation seat needs a valid seat plan on the prior attempt' };
      }
      const seatIndex = created.value.getSeats('fix').findIndex((seat) => seat.id === wanted);
      if (seatIndex < 0) {
        return { outcome: 'refused', reason: 'No fix seat available: the escalation seat is not a fix seat of the plan' };
      }
      const unhealthy = request.unhealthySeatIds ?? [];
      if (!Array.isArray(unhealthy) || !unhealthy.every((id) => typeof id === 'string')) {
        return { outcome: 'refused', reason: 'unhealthySeatIds must be an array of strings' };
      }
      if (unhealthy.includes(wanted)) {
        return { outcome: 'refused', reason: 'No fix seat available: the escalation seat is unhealthy' };
      }
      if (this.deps?.freeSeatBar !== undefined && (await this.deps.freeSeatBar(request.workOrderId, 'fix')).includes(wanted)) {
        return { outcome: 'refused', reason: 'No fix seat available: ' + FREE_SEATS_NOT_ALLOWED_REASON };
      }
      seatFields = {
        seatPlan: created.value.toJSON(),
        seatSelection: seatSelectionRecord('fix', seatIndex, created.value.getSeats('fix')[seatIndex]),
      };
    } else if (prior.seatPlan) {
      const created = SeatPlan.create(prior.seatPlan);
      if (!created.success || created.value === undefined) {
        return {
          outcome: 'refused',
          reason: 'Prior attempt carries an invalid seat plan: ' + (created.error?.message ?? 'unknown error'),
        };
      }
      const unhealthy = request.unhealthySeatIds ?? [];
      if (!Array.isArray(unhealthy) || !unhealthy.every((id) => typeof id === 'string')) {
        return { outcome: 'refused', reason: 'unhealthySeatIds must be an array of strings' };
      }
      let noOpSeatIndexes: readonly number[] | undefined;
      if (request.noOpSeatIndexes !== undefined) {
        const boundedNoOp = readBoundedDenseArray(request.noOpSeatIndexes, 64);
        if (
          boundedNoOp === null ||
          !boundedNoOp.array.every((index) => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0)
        ) {
          return { outcome: 'refused', reason: 'noOpSeatIndexes must be an array of non-negative integers' };
        }
        noOpSeatIndexes = boundedNoOp.array as number[];
      }
      const lane = [...(await this.deps.attemptRepo.listAttemptsByWorkOrder(request.workOrderId))].sort(byCreatedAt);
      const selection = selectSeat({
        plan: created.value,
        role: 'fix',
        history: lane.map(historyEntryOf),
        unhealthySeatIds: unhealthy,
        ...(noOpSeatIndexes !== undefined && noOpSeatIndexes.length > 0 ? { noOpSeatIndexes } : {}),
        ...(this.deps?.freeSeatBar !== undefined
          ? { ineligibleSeatIds: await this.deps.freeSeatBar(request.workOrderId, 'fix') }
          : {}),
      });
      if (!selection.ok) {
        return { outcome: 'refused', reason: 'No fix seat available: ' + selection.reason };
      }
      seatFields = {
        seatPlan: created.value.toJSON(),
        seatSelection: seatSelectionRecord('fix', selection.seatIndex, selection.seat),
      };
    }

    const nowIso = request.nowIso ?? new Date().toISOString();
    // A fix attempt is a fresh identity: it never inherits or resumes the
    // prior session's sessionId or conversation. It does inherit the prior
    // attempt's host block (its runner kind, host name, alias and port) so a
    // conducted fix attempt keeps running on the prior attempt's host; the
    // session fields stay null — dispatch overwrites the block with
    // describeRunner(). A prior without a runner or host name writes no
    // runner (the legacy hand-run behaviour).
    const priorRunner =
      prior.runner !== null && prior.runner !== undefined && runnerHasHostName(prior.runner)
        ? {
            kind: prior.runner.kind,
            remotePort: prior.runner.remotePort,
            host: prior.runner.host,
            hostName: prior.runner.hostName,
            agent: null,
            model: null,
            variant: null,
          }
        : undefined;
    const next = await nextRunFixNumber(this.deps.attemptRepo, this.deps.runRepo, request.workOrderId, prior);
    if (!next.ok) {
      return { outcome: 'refused', reason: next.reason };
    }
    const record: AttemptRecord = {
      id: request.fixAttemptId,
      workOrderId: request.workOrderId,
      kind: 'fix',
      fixNumber: next.fixNumber,
      priorAttemptId: prior.id,
      worktreePath: prior.worktreePath,
      baseCommit: prior.baseCommit,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: request.briefDigest ?? null,
      briefPackagePath: request.briefPackagePath ?? null,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      ...(priorRunner !== undefined ? { runner: priorRunner } : {}),
      ...seatFields,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    const recreate = this.deps.worktreeRecreate;
    if (recreate !== undefined) {
      const holder = await this.runHolding(prior.id);
      if (holder === 'unreadable') {
        return { outcome: 'refused', reason: 'worktree-recreate-refused: store-unreadable' };
      }
      const stop = holder === null ? 'running' : await this.runStopState(holder.runId);
      if (stop === 'unreadable') {
        return { outcome: 'refused', reason: 'worktree-recreate-refused: store-unreadable' };
      }
      if (holder !== null && stop === 'running') {
        const result = await recreateReleasedWorktree(
          recreate,
          { runId: holder.runId, workOrderId: holder.workOrderId, attemptIds: holder.attemptIds },
          nowIso,
        );
        if (result.kind === 'refused') {
          return { outcome: 'refused', reason: 'worktree-recreate-refused: ' + result.reason };
        }
      }
    }
    await this.deps.attemptRepo.saveAttempt(record);
    return { outcome: 'prepared', attempt: record };
  }

  /**
   * Whether the run's journal says it is stopped: 'stopped', 'running', or 'unreadable' when the
   * journal read fails, times out or answers something that is not a plain array (fail closed).
   * No journal wired reads as 'running'.
   */
  private async runStopState(runId: string): Promise<'stopped' | 'running' | 'unreadable'> {
    const runJournal = this.deps?.runJournal;
    const recreate = this.deps?.worktreeRecreate;
    if (runJournal === undefined || recreate === undefined) {
      return 'running';
    }
    const listed = await callWithDeadline(recreate.storeCallTimeoutMs ?? 15_000, () => runJournal.listForRun(runId));
    if (!listed.ok) {
      return 'unreadable';
    }
    const snap = snapshotPlainData(listed.value, recreate.isProxy, { maxArrayLength: 100_000, maxNodes: 5_000_000 });
    if (!snap.ok || !Array.isArray(snap.value)) {
      return 'unreadable';
    }
    return laneRunJournalState(snap.value as never, runId) === 'stopped' ? 'stopped' : 'running';
  }

  /**
   * The lane run holding `attemptId`: null when no run store is wired or no run holds it (the
   * recreate is then skipped and DispatchAttempt's worktree check remains), 'unreadable' when the
   * run store fails or answers a non-array.
   */
  private async runHolding(attemptId: string): Promise<LaneRunRecord | null | 'unreadable'> {
    const runRepo = this.deps?.runRepo;
    if (runRepo === undefined) {
      return null;
    }
    let listed: unknown;
    try {
      listed = await runRepo.list();
    } catch {
      return 'unreadable';
    }
    const snap = snapshotPlainData(listed, this.deps?.worktreeRecreate?.isProxy ?? (() => false), {
      maxArrayLength: 100_000,
      maxNodes: 5_000_000,
    });
    if (!snap.ok || !Array.isArray(snap.value)) {
      return 'unreadable';
    }
    const list = snap.value as unknown[];
    if (list.some((candidate) => typeof candidate !== 'object' || candidate === null)) {
      return 'unreadable';
    }
    const run = (list as LaneRunRecord[]).find(
      (candidate) => Array.isArray(candidate.attemptIds) && candidate.attemptIds.includes(attemptId),
    );
    return run ?? null;
  }

  async execute(input?: unknown): Promise<PrepareFixAttemptResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: PrepareFixAttemptUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a refusal.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: PrepareFixAttemptUseCase');
    }
    return this.prepareFixAttempt(input as PrepareFixAttemptRequest);
  }
}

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

import type { AttemptRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import { WorkOrder } from '../../domain/entities/WorkOrder.js';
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
import { laneRunAttemptCollectRefusalNormalized } from '../../domain/lane-run-step-facts.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { readBoundedDenseArray, readPlainRecordWithOptionalKeys } from '../../domain/plain-record-reads.js';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import {
  evaluateUnitFixCap,
  type UnitFixCapDecision,
  type UnitFixCapInput,
  type UnitFixCapWorkOrder,
} from '../../domain/unit-fix-cap.js';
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

interface UnitWorkOrderFact {
  readonly id: string;
  readonly projectId: string;
  readonly laneId: string;
}

interface UnitAttemptFact {
  readonly kind: 'initial' | 'fix';
  readonly seatId: string | null;
}

interface UnitCapDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'>;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly maxFixAttemptsPerUnit?: number;
  readonly maxEscalationAttemptsPerUnit?: number;
  readonly isProxy: IsProxy;
}

type UnitCapEvaluation =
  | { readonly ok: true; readonly decision: UnitFixCapDecision }
  | { readonly ok: false };

const UNIT_WORK_ORDER_LIMIT = 512;
const UNIT_ATTEMPT_LIMIT = 256;

const WORK_ORDER_REQUIRED_KEYS: readonly string[] = [
  'id',
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'ownedPaths',
  'policyRevision',
  'prerequisiteWorkOrderIds',
  'state',
  'revision',
  'createdAtIso',
  'updatedAtIso',
];

const WORK_ORDER_OPTIONAL_KEYS: readonly string[] = [
  'taskId',
  'repository',
  'baseCommit',
  'ownedPaths',
  'policyRevision',
  'risk',
  'prerequisiteWorkOrderIds',
  'state',
  'revision',
  'createdAtIso',
  'updatedAtIso',
  'planRef',
  'supersedesWorkOrderId',
  'baseBranch',
  'pullRequestTitle',
  'expiredAtIso',
  'mergeEvidence',
];

const SEAT_SELECTION_OPTIONAL_KEYS: readonly string[] = [
  'role',
  'seatIndex',
  'model',
  'tool',
  'variant',
  'agent',
  'ticket',
  'availableCount',
];

const WORK_ORDER_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 10_000,
  maxNodes: 100_000,
});

const ATTEMPT_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 12,
  maxKeys: 64,
  maxArrayLength: 10_000,
  maxNodes: 500_000,
});

const REPOSITORY_LIST_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 12,
  maxKeys: 64,
  maxArrayLength: UNIT_WORK_ORDER_LIMIT,
  maxNodes: 600_000,
});

function readBoundedSnapshotArray(
  raw: unknown,
  isProxy: IsProxy,
  cap: number,
): readonly unknown[] | null {
  const snapshot = snapshotPlainData(raw, isProxy, REPOSITORY_LIST_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const bounded = readBoundedDenseArray(snapshot.value, cap);
  return bounded === null ? null : bounded.array;
}

function isValidUnitWorkOrder(record: Readonly<Record<string, unknown>>): boolean {
  const stringFields = [
    record.id,
    record.projectId,
    record.taskId,
    record.laneId,
    record.repository,
    record.baseCommit,
    record.policyRevision,
    record.createdAtIso,
    record.updatedAtIso,
  ];
  if (!stringFields.every(isNonEmpty)) {
    return false;
  }
  if (
    !Array.isArray(record.ownedPaths) ||
    record.ownedPaths.length === 0 ||
    !record.ownedPaths.every(isNonEmpty)
  ) {
    return false;
  }
  if (!Array.isArray(record.prerequisiteWorkOrderIds) || !record.prerequisiteWorkOrderIds.every(isNonEmpty)) {
    return false;
  }
  if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 0) {
    return false;
  }
  try {
    WorkOrder.fromRecord(record as unknown as WorkOrderRecord);
    return true;
  } catch {
    return false;
  }
}

function readUnitWorkOrder(raw: unknown, isProxy: IsProxy): UnitWorkOrderFact | null {
  try {
    const snapshot = snapshotPlainData(raw, isProxy, WORK_ORDER_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return null;
    }
    const record = readPlainRecordWithOptionalKeys(
      snapshot.value,
      WORK_ORDER_REQUIRED_KEYS,
      WORK_ORDER_OPTIONAL_KEYS,
    );
    if (record === null || !isValidUnitWorkOrder(record)) {
      return null;
    }
    return {
      id: record.id as string,
      projectId: record.projectId as string,
      laneId: record.laneId as string,
    };
  } catch {
    return null;
  }
}

function readUnitAttempt(raw: unknown, isProxy: IsProxy): UnitAttemptFact | null {
  try {
    const snapshot = snapshotPlainData(raw, isProxy, ATTEMPT_SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return null;
    }
    const record = snapshot.value as Record<string, unknown>;
    const kind = record.kind;
    if (kind !== 'initial' && kind !== 'fix') {
      return null;
    }
    if (kind === 'initial') {
      return { kind, seatId: null };
    }
    const rawSelection = record.seatSelection;
    // A historical fix attempt must carry a readable seat selection: accepting a
    // missing or null one would count it as seatless and let a later request for
    // the same escalation seat slip past the unit escalation cap.
    if (rawSelection === undefined || rawSelection === null) {
      return null;
    }
    const selection = readPlainRecordWithOptionalKeys(
      rawSelection,
      ['seatId'],
      SEAT_SELECTION_OPTIONAL_KEYS,
    );
    if (selection === null || !isNonEmpty(selection.seatId)) {
      return null;
    }
    return { kind, seatId: selection.seatId };
  } catch {
    return null;
  }
}

async function readUnitAttemptList(
  attemptRepo: AttemptRepositoryPort,
  workOrderId: string,
  isProxy: IsProxy,
): Promise<readonly UnitAttemptFact[] | null> {
  let listed: unknown;
  try {
    listed = await attemptRepo.listAttemptsByWorkOrder(workOrderId);
  } catch {
    return null;
  }
  const values = readBoundedSnapshotArray(listed, isProxy, UNIT_ATTEMPT_LIMIT);
  if (values === null) {
    return null;
  }
  const attempts: UnitAttemptFact[] = [];
  for (const value of values) {
    const attempt = readUnitAttempt(value, isProxy);
    if (attempt === null) {
      return null;
    }
    attempts.push(attempt);
  }
  return attempts;
}

async function readUnitWorkOrders(
  deps: UnitCapDependencies,
  current: UnitWorkOrderFact,
): Promise<readonly UnitWorkOrderFact[] | null> {
  let listed: unknown;
  try {
    listed = await deps.workOrderRepo.listWorkOrdersByProject(current.projectId);
  } catch {
    return null;
  }
  const values = readBoundedSnapshotArray(listed, deps.isProxy, UNIT_WORK_ORDER_LIMIT);
  if (values === null) {
    return null;
  }
  const byId = new Map<string, UnitWorkOrderFact>([[current.id, current]]);
  for (const value of values) {
    const workOrder = readUnitWorkOrder(value, deps.isProxy);
    if (workOrder === null) {
      return null;
    }
    const existing = byId.get(workOrder.id);
    if (existing !== undefined) {
      if (existing.projectId !== workOrder.projectId || existing.laneId !== workOrder.laneId) {
        return null;
      }
      continue;
    }
    byId.set(workOrder.id, workOrder);
  }
  const unit = [...byId.values()].filter(
    (workOrder) => workOrder.projectId === current.projectId && workOrder.laneId === current.laneId,
  );
  return unit.length <= UNIT_WORK_ORDER_LIMIT ? unit : null;
}

async function readUnitWorkOrderAttempts(
  deps: UnitCapDependencies,
  workOrders: readonly UnitWorkOrderFact[],
): Promise<readonly UnitFixCapWorkOrder[] | null> {
  const attemptsByWorkOrder: UnitFixCapWorkOrder[] = [];
  for (const workOrder of workOrders) {
    const attempts = await readUnitAttemptList(
      deps.attemptRepo,
      workOrder.id,
      deps.isProxy,
    );
    if (attempts === null) {
      return null;
    }
    attemptsByWorkOrder.push({
      workOrderId: workOrder.id,
      attempts: attempts.map((attempt) =>
        attempt.seatId === null
          ? { kind: attempt.kind }
          : { kind: attempt.kind, seatSelection: { seatId: attempt.seatId } },
      ),
    });
  }
  return attemptsByWorkOrder;
}

async function evaluateUnitCap(
  deps: UnitCapDependencies,
  current: UnitWorkOrderFact,
  escalationSeatId: string | undefined,
): Promise<UnitCapEvaluation> {
  const workOrders = await readUnitWorkOrders(deps, current);
  if (workOrders === null) {
    return { ok: false };
  }
  const workOrderAttempts = await readUnitWorkOrderAttempts(deps, workOrders);
  if (workOrderAttempts === null) {
    return { ok: false };
  }
  const input: UnitFixCapInput = {
    workOrders: workOrderAttempts,
    ...(deps.maxFixAttemptsPerUnit !== undefined
      ? { maxFixAttemptsPerUnit: deps.maxFixAttemptsPerUnit }
      : {}),
    ...(deps.maxEscalationAttemptsPerUnit !== undefined
      ? { maxEscalationAttemptsPerUnit: deps.maxEscalationAttemptsPerUnit }
      : {}),
    ...(escalationSeatId !== undefined ? { escalationSeatId } : {}),
  };
  return { ok: true, decision: evaluateUnitFixCap(input, deps.isProxy) };
}

/** Oldest first; ties keep repository order. */
function byCreatedAt(left: AttemptRecord, right: AttemptRecord): number {
  return left.createdAtIso.localeCompare(right.createdAtIso);
}

// Cross-process atomicity is guaranteed by the conductor's single-writer lock (conductor.lock / driver lease) because the application layer has no lock port, so any future multi-writer deployment must enforce the cap inside the repository adapter transaction.
const PREPARATION_CHAINS = new WeakMap<object, Promise<unknown>>();

/** WeakMap keys must be objects or functions; other values get no shared chain. */
function preparationKey(attemptRepo: unknown): object | null {
  if (attemptRepo === null) {
    return null;
  }
  const kind = typeof attemptRepo;
  return kind === 'object' || kind === 'function' ? (attemptRepo as object) : null;
}

export class PrepareFixAttemptUseCase implements PrepareFixAttemptPort {
  constructor(private readonly deps?: PrepareFixAttemptDependencies) {}

  /** The unit-cap refusal, or null when the cap is not wired or the unit may continue. */
  private async unitFixCapRefusal(request: PrepareFixAttemptRequest): Promise<PrepareFixAttemptResult | null> {
    const deps = this.deps;
    const workOrderRepo = deps?.workOrderRepo;
    if (deps === undefined || workOrderRepo === undefined) {
      return null;
    }
    const isProxy = deps.isProxy;
    if (typeof isProxy !== 'function') {
      return { outcome: 'refused', reason: 'unit-fix-cap-unreadable' };
    }
    let found: unknown;
    try {
      found = await workOrderRepo.findWorkOrderById(request.workOrderId);
    } catch {
      return { outcome: 'refused', reason: 'unit-fix-cap-unreadable' };
    }
    if (found === null) {
      return { outcome: 'refused', reason: 'unit-fix-cap-no-work-order' };
    }
    const current = readUnitWorkOrder(found, isProxy);
    if (current === null || current.id !== request.workOrderId) {
      return { outcome: 'refused', reason: 'unit-fix-cap-unreadable' };
    }
    const escalationSeatId = isNonEmpty(request.escalationSeatId)
      ? request.escalationSeatId.trim()
      : undefined;
    const evaluation = await evaluateUnitCap(
      {
        workOrderRepo,
        attemptRepo: deps.attemptRepo,
        ...(deps.maxFixAttemptsPerUnit !== undefined
          ? { maxFixAttemptsPerUnit: deps.maxFixAttemptsPerUnit }
          : {}),
        ...(deps.maxEscalationAttemptsPerUnit !== undefined
          ? { maxEscalationAttemptsPerUnit: deps.maxEscalationAttemptsPerUnit }
          : {}),
        isProxy,
      },
      current,
      escalationSeatId,
    );
    if (!evaluation.ok) {
      return { outcome: 'refused', reason: 'unit-fix-cap-unreadable' };
    }
    if (!evaluation.decision.allowed) {
      return { outcome: 'refused', reason: evaluation.decision.reason };
    }
    return null;
  }

  async prepareFixAttempt(request: PrepareFixAttemptRequest): Promise<PrepareFixAttemptResult> {
    // CAP-1A: with the unit-cap store wired, concurrent preparations sharing an attempt
    // repository run one at a time — the second reads the first's saved attempt and is
    // refused instead of both passing the cap. The chain is keyed by the repository so
    // separate use-case instances serialize too; the legacy path is unchanged.
    if (this.deps?.workOrderRepo === undefined) {
      return this.prepareRequest(request);
    }
    const key = preparationKey(this.deps.attemptRepo);
    if (key === null) {
      return this.prepareRequest(request);
    }
    const previous = PREPARATION_CHAINS.get(key) ?? Promise.resolve();
    const prepared = previous.then(() => this.prepareRequest(request));
    // The chain itself never rejects: a failed preparation is reported to its
    // own caller only.
    PREPARATION_CHAINS.set(key, prepared.then(
      () => undefined,
      () => undefined,
    ));
    return prepared;
  }

  private async prepareRequest(request: PrepareFixAttemptRequest): Promise<PrepareFixAttemptResult> {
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

    const unitCapRefusal = await this.unitFixCapRefusal(request);
    if (unitCapRefusal !== null) {
      return unitCapRefusal;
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

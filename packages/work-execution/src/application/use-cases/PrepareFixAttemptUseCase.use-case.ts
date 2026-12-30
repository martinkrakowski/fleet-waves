// Implemented for migration step 2 — fresh fix rounds, never resumed sessions.
/**
 * PrepareFixAttemptUseCase: create a fresh attempt with numbered fixes after
 * the prior attempt is collected (artifact manifest sealed) or cancelled. A
 * fix round never resumes the prior session; its conversation is not the new
 * attempt's. The new identity is created only when no other attempt on the
 * work order can still touch the shared worktree and the fix identity is
 * unused. When the prior attempt carries a seat plan, the fix attempt is
 * bound to the next eligible fix seat (S1 round-robin); an exhausted plan
 * refuses. When the seat commit is wired, the first fix attempt of a work
 * order takes its seat from the rotation instead.
 */

import type { AttemptRecord, RunnerKind } from '../../domain/execution-records.js';
import { resumedFixHeadOf } from '../../domain/stopped-attempt.js';
import { inheritedLaneFolder, parseSeatTool, runnerHasHostName } from '../../domain/execution-records.js';
import { historyEntryOf, seatSelectionRecord, selectSeat } from '../../domain/seat-selection.js';
import type { FreeSeatBarResolver } from './free-seat-eligibility.js';
import type { BudgetRestingResolver } from './budget-preference.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import {
  FIX_READY_PRIOR_STATES,
  FIX_NON_BLOCKING_SIBLING_STATES,
  attemptStateLabel,
} from '../../domain/value-objects/AttemptState.vo.js';
import type { CommitSeatSelectionPort, CommitSeatSelectionResult, SelectedSeat } from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type {
  FreezeFixBrief,
  PrepareFixAttemptPort,
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../ports/in/PrepareFixAttemptPort.in-port.js';
import { laneRunAttemptCollectRefusalNormalized } from '../../domain/lane-run-step-facts.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import { readBoundedDenseArray } from '../../domain/plain-record-reads.js';
import { snapshotPlainData } from '@fleet/shared';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { call as callWithDeadline, recreateReleasedWorktree } from './resume-recreate-worktree.js';
import type { ResumeRecreateDependencies } from './resume-recreate-worktree.js';

export interface PrepareFixAttemptDependencies {
  /**
   * CB17: the free seat ids the work order's project may not use; the fix seat selection skips them
   * as it skips an unhealthy seat. Absent: nothing is barred here (the dispatch check still guards).
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
  /**
   * The seats over their daily request budget. Soft: passed over while another allowed fix seat
   * exists, and used when none does. Absent or failing: no seat rests for budget.
   */
  readonly budgetResting?: BudgetRestingResolver;
  readonly attemptRepo: AttemptRepositoryPort;
  /** Read-only lane run store; with `runJournal`, lets a normalized collect refusal excuse an `ended` sibling. */
  readonly runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal?: Pick<LaneRunJournalPort, 'listForRun'>;
  /**
   * Takes a rotation ticket for the first fix attempt of a work order; wired only when the fix role
   * rotates, and only usable with `workOrderRepo`. Absent: the per-lane round-robin picks every fix seat.
   */
  readonly commitSeatSelection?: Pick<CommitSeatSelectionPort, 'commitSeatSelection'>;
  /** Names the project the ticket is taken for. */
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  /** GCPARK1b: recreates the run's released worktree before a fix attempt is saved. */
  readonly worktreeRecreate?: ResumeRecreateDependencies;
}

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

/** An ended sibling is excused when its collect refusal was normalized or it belongs to another worktree. */
async function isEndedSiblingExcused(
  sibling: AttemptRecord,
  workOrderId: string,
  targetWorktreePath: string,
  laneRun: FixPriorLaneRunReads | undefined,
): Promise<boolean> {
  if (await isEndedSiblingNormalized(sibling.id, workOrderId, laneRun)) {
    return true;
  }
  return (
    typeof targetWorktreePath === 'string' &&
    targetWorktreePath !== '' &&
    sibling.worktreePath !== targetWorktreePath
  );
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
  fix: {
    readonly fixAttemptId: string;
    readonly workOrderId: string;
    readonly priorAttemptId: string | null;
    readonly worktreePath?: string;
  },
  laneRun?: FixPriorLaneRunReads,
): Promise<FixPriorCheckResult> {
  if (!fix.priorAttemptId || fix.priorAttemptId.trim().length === 0) {
    return { prior: null, refusal: 'Prior attempt not found for work order' };
  }
  const prior = await attemptRepo.findAttemptById(fix.priorAttemptId);
  if (!prior || prior.workOrderId !== fix.workOrderId) {
    return { prior: null, refusal: 'Prior attempt not found for work order' };
  }
  const targetWorktreePath = fix.worktreePath ?? prior.worktreePath;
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
    if (
      a.state === 'ended' &&
      (await isEndedSiblingExcused(a, fix.workOrderId, targetWorktreePath, laneRun))
    ) {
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

/** The seats over their daily budget; an absent, failing or malformed answer rests no seat. */
async function restingSeatIdsOf(resolver: BudgetRestingResolver | undefined): Promise<readonly string[]> {
  if (resolver === undefined) {
    return [];
  }
  try {
    const resting = await resolver();
    return Array.isArray(resting) && resting.every((id) => typeof id === 'string') ? resting : [];
  } catch {
    return [];
  }
}

type PerLaneSelection = (ineligibleSeatIds: readonly string[]) => ReturnType<typeof selectSeat>;

/** The per-lane seat that is under budget, or null when the selection yields none. */
function underBudgetSeat(
  perLane: PerLaneSelection,
  barred: readonly string[],
  resting: readonly string[],
): Extract<ReturnType<typeof selectSeat>, { readonly ok: true }> | null {
  const selection = perLane([...barred, ...resting]);
  return selection.ok ? selection : null;
}

/** The per-lane seat, under budget when the selection yields one; otherwise the hard bars alone decide. */
function preferUnderBudget(
  perLane: PerLaneSelection,
  barred: readonly string[],
  resting: readonly string[],
): ReturnType<typeof selectSeat> {
  return underBudgetSeat(perLane, barred, resting) ?? perLane(barred);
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

/** The id is later a part of file names beside the worktree. */
function isPlainAttemptId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value) && value !== '.' && value !== '..';
}

/** Oldest first; ties keep repository order. */
function byCreatedAt(left: AttemptRecord, right: AttemptRecord): number {
  return left.createdAtIso.localeCompare(right.createdAtIso);
}

/** No fix attempt yet, on this work order or behind the prior attempt, and no seat ran without a result. */
function isFirstFix(
  prior: AttemptRecord,
  lane: readonly AttemptRecord[],
  noOpSeatIndexes: readonly number[] | undefined,
): boolean {
  return prior.fixNumber === 0 && !lane.some((a) => a.kind === 'fix') && (noOpSeatIndexes?.length ?? 0) === 0;
}

/** What the ticket commit needs once every other check has passed. */
interface FixTicket {
  readonly commit: Pick<CommitSeatSelectionPort, 'commitSeatSelection'>;
  readonly projectId: string;
  readonly plan: SeatPlan;
  readonly unhealthySeatIds: readonly string[];
  /** The seats over their daily request budget when the ticket was prepared. */
  readonly budgetResting: readonly string[];
  /** The per-lane selection, run again when the committed seat may not be used. */
  readonly perLane: PerLaneSelection;
}

type FixTicketSeat =
  | { readonly ok: true; readonly seatSelection: NonNullable<AttemptRecord['seatSelection']> }
  | { readonly ok: false; readonly reason: string };

interface FrozenFixBrief {
  readonly briefDigest: string;
  readonly briefPackagePath: string;
}

/** Freezes the brief for a seat, once per tool; a refusal reason, or null. */
type FreezeForSeat = (selection: AttemptRecord['seatSelection']) => Promise<string | null>;

function frozenBriefOf(frozen: { readonly brief: FrozenFixBrief } | null): Partial<FrozenFixBrief> {
  return frozen?.brief ?? {};
}

function settledRefusalOf(settled: { readonly seat: FixTicketSeat } | null): string | null {
  return settled === null || settled.seat.ok ? null : settled.seat.reason;
}

async function readProjectId(
  workOrderRepo: PrepareFixAttemptDependencies['workOrderRepo'],
  workOrderId: string,
): Promise<string | null> {
  try {
    const workOrder = await workOrderRepo?.findWorkOrderById(workOrderId);
    return isNonEmpty(workOrder?.projectId) ? workOrder.projectId : null;
  } catch {
    return null;
  }
}

export class PrepareFixAttemptUseCase implements PrepareFixAttemptPort {
  constructor(private readonly deps?: PrepareFixAttemptDependencies) {}

  async prepareFixAttempt(
    request: PrepareFixAttemptRequest,
    freezeBrief?: FreezeFixBrief,
  ): Promise<PrepareFixAttemptResult> {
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
    const { fixAttemptId, nowIso: requestedNowIso } = request;
    if (!isPlainAttemptId(fixAttemptId)) {
      return { outcome: 'refused', reason: 'fixAttemptId must be a plain id' };
    }
    if (requestedNowIso !== undefined && !isZonedIsoDateTime(requestedNowIso)) {
      return { outcome: 'refused', reason: 'nowIso must be a zoned ISO time' };
    }
    if (fixAttemptId === request.priorAttemptId) {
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
    if (hasBriefDigest && freezeBrief !== undefined) {
      return { outcome: 'refused', reason: 'a brief that is frozen here must not be named in the request' };
    }
    if (hasBriefDigest && (!isNonEmpty(request.briefDigest) || !isNonEmpty(request.briefPackagePath))) {
      return { outcome: 'refused', reason: 'briefDigest and briefPackagePath must be non-empty strings' };
    }

    const check = await checkFixPriorSettled(
      this.deps.attemptRepo,
      {
        fixAttemptId,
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
        reason: 'worktreePath does not match prior attempt',
      };
    }
    if (request.baseCommit !== undefined && request.baseCommit !== prior.baseCommit) {
      return {
        outcome: 'refused',
        reason: `baseCommit does not match prior attempt: expected ${prior.baseCommit}, got ${request.baseCommit}`,
      };
    }

    const existingFix = await this.deps.attemptRepo.findAttemptById(fixAttemptId);
    if (existingFix) {
      return { outcome: 'refused', reason: `Fix attempt id already exists: ${fixAttemptId}` };
    }

    // S1: a prior attempt with a seat plan hands the next fix seat to this
    // attempt by the per-lane round-robin. No plan keeps today's behaviour.
    let seatFields: Pick<AttemptRecord, 'seatPlan' | 'seatSelection'> = {};
    let fixTicket: FixTicket | null = null;
    if (prior.seatPlan) {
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
      const plan = created.value;
      const perLane: PerLaneSelection = (ineligibleSeatIds) =>
        selectSeat({
          plan,
          role: 'fix',
          history: lane.map(historyEntryOf),
          unhealthySeatIds: unhealthy,
          ...(noOpSeatIndexes !== undefined && noOpSeatIndexes.length > 0 ? { noOpSeatIndexes } : {}),
          ineligibleSeatIds,
        });
      const barred =
        this.deps.freeSeatBar !== undefined ? await this.deps.freeSeatBar(request.workOrderId, 'fix') : [];
      const resting = await restingSeatIdsOf(this.deps.budgetResting);
      const selection = preferUnderBudget(perLane, barred, resting);
      if (!selection.ok) {
        return { outcome: 'refused', reason: 'No fix seat available: ' + selection.reason };
      }
      seatFields = {
        seatPlan: created.value.toJSON(),
        seatSelection: seatSelectionRecord('fix', selection.seatIndex, selection.seat),
      };
      const commit = this.deps.commitSeatSelection;
      if (commit !== undefined && isFirstFix(prior, lane, noOpSeatIndexes)) {
        const projectId = await readProjectId(this.deps.workOrderRepo, request.workOrderId);
        if (projectId === null) {
          return { outcome: 'refused', reason: 'No fix seat available: the work order project cannot be read' };
        }
        fixTicket = { commit, projectId, plan, unhealthySeatIds: unhealthy, budgetResting: resting, perLane };
      }
    }

    const nowIso = requestedNowIso ?? new Date().toISOString();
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
    // A replacement of a resumed attempt that sealed no head starts where that attempt started.
    const inheritedHead = prior.artifacts === null ? resumedFixHeadOf(prior) : null;
    const record: AttemptRecord = {
      id: fixAttemptId,
      workOrderId: request.workOrderId,
      kind: 'fix',
      fixNumber: next.fixNumber,
      priorAttemptId: prior.id,
      worktreePath: prior.worktreePath,
      baseCommit: prior.baseCommit,
      ...inheritedLaneFolder(prior),
      state: 'intent-recorded',
      outcome: null,
      briefDigest: request.briefDigest ?? null,
      briefPackagePath: request.briefPackagePath ?? null,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      ...(priorRunner !== undefined ? { runner: priorRunner } : {}),
      ...(inheritedHead !== null ? { resumedFromHead: inheritedHead } : {}),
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
    let prepared = record;
    // The brief is frozen for the tool of the seat, and again only when another tool is chosen after all.
    let frozen: { readonly tool: RunnerKind | null; readonly brief: FrozenFixBrief } | null = null;
    // A thrown freeze is kept and thrown again below: the seat commit must see an answer, the caller the error.
    const thrown: unknown[] = [];
    let freezeRefusal: string | null = null;
    const freezeFor: FreezeForSeat = async (selection) => {
      if (freezeBrief === undefined) {
        return null;
      }
      const tool = selection == null ? null : (parseSeatTool(selection.tool) ?? 'opencode');
      if (frozen !== null && frozen.tool === tool) {
        return null;
      }
      frozen = null;
      try {
        const answer = await freezeBrief(tool);
        if (answer.outcome !== 'frozen') {
          freezeRefusal = answer.reason;
          return answer.reason;
        }
        frozen = { tool, brief: { briefDigest: answer.briefDigest, briefPackagePath: answer.briefPackagePath } };
        return null;
      } catch (error) {
        thrown.push(error);
        return 'the fix brief could not be frozen';
      }
    };
    if (fixTicket !== null) {
      // Last before the save. The brief is frozen before the ticket is taken, so no refusal consumes one.
      const seat = await this.takeFixTicket(fixTicket, request, freezeFor);
      if (thrown.length > 0) {
        throw thrown[0];
      }
      if (!seat.ok) {
        return { outcome: 'refused', reason: freezeRefusal ?? 'No fix seat available: ' + seat.reason };
      }
      prepared = { ...record, seatSelection: seat.seatSelection };
    }
    const refusal = await freezeFor(prepared.seatSelection ?? null);
    if (thrown.length > 0) {
      throw thrown[0];
    }
    if (refusal !== null) {
      return { outcome: 'refused', reason: refusal };
    }
    prepared = { ...prepared, ...frozenBriefOf(frozen) };
    await this.deps.attemptRepo.saveAttempt(prepared);
    return { outcome: 'prepared', attempt: prepared };
  }

  /**
   * Commits the rotation ticket and answers the seat to record. The seat is settled and its brief frozen before the
   * ticket is taken, so a refusal leaves the rotation where it was; a pass that loses the ticket to another one
   * settles the next seat.
   */
  private async takeFixTicket(
    ticket: FixTicket,
    request: PrepareFixAttemptRequest,
    freezeFor: FreezeForSeat,
  ): Promise<FixTicketSeat> {
    let settled: { readonly ticket: number; readonly seat: FixTicketSeat } | null = null;
    const settle = async (selected: SelectedSeat): Promise<FixTicketSeat> => {
      if (settled?.ticket === selected.ticket) {
        return settled.seat;
      }
      let seat = await this.settleFixSeat(ticket, request.workOrderId, selected);
      if (seat.ok) {
        const reason = await freezeFor(seat.seatSelection);
        seat = reason === null ? seat : { ok: false, reason };
      }
      settled = { ticket: selected.ticket, seat };
      return seat;
    };
    let committed: CommitSeatSelectionResult;
    try {
      committed = await ticket.commit.commitSeatSelection(
        {
          projectId: ticket.projectId,
          role: 'fix',
          workOrderId: request.workOrderId,
          attemptId: request.fixAttemptId,
          seatPlan: ticket.plan.toJSON(),
        },
        async (selected) => (await settle(selected)).ok,
      );
    } catch {
      return { ok: false, reason: 'the seat commit failed' };
    }
    if (committed.outcome === 'selected') {
      return settle(committed);
    }
    const declined = settledRefusalOf(settled);
    return declined !== null && committed.outcome === 'refused' && committed.code === 'seat-declined'
      ? { ok: false, reason: declined }
      : { ok: false, reason: committed.reason };
  }

  /**
   * The seat to record for a chosen one. The commit does not know the seats turned off or resting, so the bar is read
   * again here: a chosen seat that is barred or unhealthy gives way to the per-lane seat, with no ticket recorded. One
   * that is only over budget gives way when the per-lane selection yields a seat under budget, and is kept otherwise.
   */
  private async settleFixSeat(ticket: FixTicket, workOrderId: string, selected: SelectedSeat): Promise<FixTicketSeat> {
    const planned = ticket.plan.getSeats('fix')[selected.seatIndex];
    if (planned === undefined || planned.id !== selected.seat.id) {
      return { ok: false, reason: 'the committed seat is not a fix seat of the plan' };
    }
    let barred: readonly string[] = [];
    try {
      barred = (await this.deps?.freeSeatBar?.(workOrderId, 'fix')) ?? [];
    } catch {
      return { ok: false, reason: 'the seat bar cannot be read' };
    }
    const hardBarred = barred.includes(planned.id) || ticket.unhealthySeatIds.includes(planned.id);
    if (hardBarred) {
      const fallback = preferUnderBudget(ticket.perLane, barred, ticket.budgetResting);
      return fallback.ok
        ? { ok: true, seatSelection: seatSelectionRecord('fix', fallback.seatIndex, fallback.seat) }
        : { ok: false, reason: fallback.reason };
    }
    const underBudget = ticket.budgetResting.includes(planned.id)
      ? underBudgetSeat(ticket.perLane, barred, ticket.budgetResting)
      : null;
    if (underBudget !== null) {
      return { ok: true, seatSelection: seatSelectionRecord('fix', underBudget.seatIndex, underBudget.seat) };
    }
    return {
      ok: true,
      seatSelection: {
        ...seatSelectionRecord('fix', selected.seatIndex, planned),
        ticket: selected.ticket,
        availableCount: selected.availableCount,
      },
    };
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

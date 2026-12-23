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
import type { CommitSeatSelectionPort, CommitSeatSelectionResult } from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type {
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
import { call as callWithDeadline, recreateReleasedWorktree } from './resume-recreate-worktree.js';
import type { ResumeRecreateDependencies } from './resume-recreate-worktree.js';

export interface PrepareFixAttemptDependencies {
  /**
   * CB17: the free seat ids the work order's project may not use; the fix seat selection skips them
   * as it skips an unhealthy seat. Absent: nothing is barred here (the dispatch check still guards).
   */
  readonly freeSeatBar?: FreeSeatBarResolver;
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
  /** The per-lane selection, run again when the committed seat may not be used. */
  readonly perLane: (ineligibleSeatIds: readonly string[]) => ReturnType<typeof selectSeat>;
}

type FixTicketSeat =
  | { readonly ok: true; readonly seatSelection: NonNullable<AttemptRecord['seatSelection']> }
  | { readonly ok: false; readonly reason: string };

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

    // S1: a prior attempt with a seat plan hands the next fix seat to this
    // attempt by the per-lane round-robin. No plan keeps today's behaviour.
    let seatFields: Pick<AttemptRecord, 'seatPlan' | 'seatSelection'> = {};
    let fixTicket: FixTicket | null = null;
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
      const plan = created.value;
      const perLane: FixTicket['perLane'] = (ineligibleSeatIds) =>
        selectSeat({
          plan,
          role: 'fix',
          history: lane.map(historyEntryOf),
          unhealthySeatIds: unhealthy,
          ...(noOpSeatIndexes !== undefined && noOpSeatIndexes.length > 0 ? { noOpSeatIndexes } : {}),
          ineligibleSeatIds,
        });
      const selection = perLane(
        this.deps.freeSeatBar !== undefined ? await this.deps.freeSeatBar(request.workOrderId, 'fix') : [],
      );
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
        fixTicket = { commit, projectId, plan, unhealthySeatIds: unhealthy, perLane };
      }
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
    let prepared = record;
    if (fixTicket !== null) {
      // Last before the save, so no ordinary refusal consumes a ticket.
      const seat = await this.takeFixTicket(fixTicket, request);
      if (!seat.ok) {
        return { outcome: 'refused', reason: 'No fix seat available: ' + seat.reason };
      }
      prepared = { ...record, seatSelection: seat.seatSelection };
    }
    await this.deps.attemptRepo.saveAttempt(prepared);
    return { outcome: 'prepared', attempt: prepared };
  }

  /**
   * Commits the rotation ticket and answers the seat to record. The commit does not know the seats
   * turned off or resting, so the bar is read again after it: a committed seat that is barred or
   * unhealthy gives way to the per-lane seat, with no ticket recorded and the taken one consumed.
   */
  private async takeFixTicket(ticket: FixTicket, request: PrepareFixAttemptRequest): Promise<FixTicketSeat> {
    let committed: CommitSeatSelectionResult;
    try {
      committed = await ticket.commit.commitSeatSelection({
        projectId: ticket.projectId,
        role: 'fix',
        workOrderId: request.workOrderId,
        attemptId: request.fixAttemptId,
        seatPlan: ticket.plan.toJSON(),
      });
    } catch {
      return { ok: false, reason: 'the seat commit failed' };
    }
    if (committed.outcome !== 'selected') {
      return { ok: false, reason: committed.reason };
    }
    const planned = ticket.plan.getSeats('fix')[committed.seatIndex];
    if (planned === undefined || planned.id !== committed.seat.id) {
      return { ok: false, reason: 'the committed seat is not a fix seat of the plan' };
    }
    let barred: readonly string[] = [];
    try {
      barred = (await this.deps?.freeSeatBar?.(request.workOrderId, 'fix')) ?? [];
    } catch {
      return { ok: false, reason: 'the seat bar cannot be read' };
    }
    if (!barred.includes(planned.id) && !ticket.unhealthySeatIds.includes(planned.id)) {
      return {
        ok: true,
        seatSelection: {
          ...seatSelectionRecord('fix', committed.seatIndex, planned),
          ticket: committed.ticket,
          availableCount: committed.availableCount,
        },
      };
    }
    const fallback = ticket.perLane(barred);
    return fallback.ok
      ? { ok: true, seatSelection: seatSelectionRecord('fix', fallback.seatIndex, fallback.seat) }
      : { ok: false, reason: fallback.reason };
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

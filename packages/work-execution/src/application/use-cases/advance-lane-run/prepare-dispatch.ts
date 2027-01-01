/** The `act prepare` and `act dispatch` steps of AdvanceLaneRunUseCase (AL-1). */
import { isNewModelWorkHeld } from '../conductor-halt-scope.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { DispatchAttemptResult } from '../../ports/in/DispatchAttemptPort.in-port.js';
import { AttemptRevisionConflictError } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { PreserveWorktreeEditsResult } from '../../ports/out/WorkspacePort.out-port.js';
import { inheritedLaneFolder, parseSeatTool, type AttemptRecord, type AttemptRunnerRecord, type AttemptSeatOverrideRecord, type AttemptSeatSelectionRecord } from '../../../domain/execution-records.js';
import {
  DEFAULT_DISPATCH_STAGGER_MS,
  dispatchEndpointFactsOf,
  dispatchEndpointKey,
} from '../../../domain/dispatch-stagger.js';
import type { LaneRunDecision, LaneRunFacts } from '../../../domain/lane-run-decider.js';
import { laneRunSeatEscalated, type LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunCursorsRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { implementerRoleFor } from '../../../domain/lane-run-transitions.js';
import { seatMatchesAssignment, seatSelectionRecord, pickNextSeat, seatOutcomeOfStopReason } from '../../../domain/seat-selection.js';
import type { SeatFailureOutcome, NextSeatResult } from '../../../domain/seat-selection.js';
import type { SeatPlanRole } from '../../../domain/value-objects/SeatPlan.vo.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { parseStopReason, MODEL_REFUSAL_CLASSES } from '../../../domain/value-objects/StopReason.vo.js';
import { conductedRunnerOf } from './conducted-host.js';
import type { AdvanceStepContext, AdvanceStepRefusal, GatheredLaneRunFacts } from './step-context.js';
import { SeatBarUnreadableError } from '../free-seat-eligibility.js';
import { appendConduct, appendRunIntent, appendRunResult, ceilingPark, performPark, recordProviderRefusal, refusedResult, saveOrRefuse } from './step-context.js';
import { manifestExpectedArtifacts, manifestPositiveInteger, manifestTimeLimitSeconds, classifyCollectManifestRead, frozenManifestUnreadableRetryOf, FROZEN_MANIFEST_UNREADABLE_DETAIL, readVerifiedFrozenManifest } from './frozen-manifest.js';
import { performFixPrepare } from './review-fix.js';
import { takeEditsOut } from './take-edits-out.js';
import { parkSpentOneWayKey } from './merge.js';
import { isDirtyWorktreeDetail, lastDispatchLeftDirtyWorktree, lastStopLeftTimedOutSeat } from './dirty-handover.js';
import { fixSeatExpressible } from '../../../domain/fix-seat-expressibility.js';
import { fixRoundSpentOf, runSeatPlanOf } from '../gather-seat-selection-facts.js';
import { inexpressibleFixSeatIdsOf, runAssignmentOfManifest } from './run-assignment.js';

function latestAttemptRecordOf(gathered: GatheredLaneRunFacts): AttemptRecord | null {
  for (let index = gathered.attemptRecords.length - 1; index >= 0; index -= 1) {
    const candidate = gathered.attemptRecords[index];
    if (candidate !== null) {
      return candidate;
    }
  }
  return null;
}

async function reconcilePendingRecoveryOrPark(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  source: AttemptRecord,
  request: AdvanceLaneRunRequest,
  state: LaneRunStateValue,
): Promise<AdvanceLaneRunResult | null> {
  if (await hasIncompleteWorktreeRecovery(ctx, source.id)) {
    const reconciled = await reconcileCancelledWorktreeRecovery(ctx, record, source, request);
    if (!reconciled) {
      return performPark(ctx, record, 'step-refused', 'prepare', state, request);
    }
  }
  return null;
}

/**
 * The `act prepare` decision (K4-5): a fresh round-0 attempt on the selected
 * first-pass seat, copying the frozen-brief fields from the run's latest
 * attempt (the seat pivot). Order: intent, attempt record, run record,
 * result — so a result never exists for an attempt the run record does not
 * list. A fix-round prepare stays with K5 and routes to `performFixPrepare`
 * under its key.
 */
export async function performPrepare(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const ceiling = await ceilingPark(ctx, record, gathered, request);
  if (ceiling !== null) {
    return ceiling;
  }
  const nowIso = request.nowIso;
  const refuse = async (reasonCode: LaneRunResultReasonCode, detail?: string | null): Promise<AdvanceLaneRunResult> => {
    const intentRefusal = await appendRunIntent(ctx, request, decision.key, null);
    if (intentRefusal !== null) {
      return refusedResult(intentRefusal);
    }
    const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail ?? null);
    if (resultRefusal !== null) {
      return refusedResult(resultRefusal);
    }
    return {
      outcome: 'acted',
      step: decision.step,
      key: decision.key,
      result: 'refused',
      reasonCode,
      ...(detail ? { detail } : {}),
    };
  };

  const source = latestAttemptRecordOf(gathered);
  if (source === null) {
    return refuse('no-frozen-brief');
  }
  // GB3: the source attempt may carry an incomplete worktree recovery — a
  // crash after the recovery's cancel but before its completing journal entry
  // leaves the attempt `cancelled` with the intent still open. Reconcile the
  // recovery before another seat is prepared; an unreconcilable recovery
  // parks instead of advancing over unfinished side effects.
  const recoveryPark = await reconcilePendingRecoveryOrPark(ctx, record, source, request, gathered.facts.state);
  if (recoveryPark !== null) {
    return recoveryPark;
  }
  if (decision.round !== 0) {
    return performFixPrepare(ctx, record, gathered, decision, request, refuse);
  }
  const planResult = SeatPlan.create(source.seatPlan);
  // A resumed run's round-0 source is a fix attempt: its replacement comes from
  // the fix chain, one fix number on, still carrying the resumed head.
  const resumedFix = source.kind === 'fix';
  const seat =
    planResult.success && planResult.value !== undefined
      ? planResult.value.getSeats(resumedFix ? 'fix' : 'first-pass')[decision.seatIndex]
      : undefined;
  if (seat === undefined) {
    return refuse('seat-missing');
  }
  const sourceTool = parseSeatTool(source.seatSelection?.tool) ?? 'opencode';
  if ((parseSeatTool(seat.tool) ?? 'opencode') !== sourceTool) {
    return refuse('seat-tool-differs');
  }
  const attemptId = 'attempt-' + ctx.deps.newUlid();
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, attemptId);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  // The next attempt keeps the run's host identity (seam register: a conducted
  // attempt always carries its runner host); the session fields stay null and
  // dispatch overwrites the block with describeRunner().
  const sourceRunner = conductedRunnerOf(source);
  const attempt: AttemptRecord = {
    ...(sourceRunner !== null
      ? {
          runner: {
            kind: sourceRunner.kind,
            remotePort: sourceRunner.remotePort,
            host: sourceRunner.host,
            hostName: sourceRunner.hostName,
            agent: null,
            model: null,
            variant: null,
          },
        }
      : {}),
    id: attemptId,
    workOrderId: source.workOrderId,
    kind: resumedFix ? 'fix' : 'initial',
    fixNumber: resumedFix ? source.fixNumber + 1 : 0,
    priorAttemptId: source.id,
    ...(resumedFix && source.resumedFromHead !== undefined ? { resumedFromHead: source.resumedFromHead } : {}),
    worktreePath: source.worktreePath,
    baseCommit: source.baseCommit,
    ...inheritedLaneFolder(source),
    state: 'intent-recorded',
    outcome: null,
    revision: 0,
    briefDigest: source.briefDigest,
    briefPackagePath: source.briefPackagePath,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: source.seatPlan ?? null,
    seatSelection: seatSelectionRecord(resumedFix ? 'fix' : 'first-pass', decision.seatIndex, seat),
    reviewerSeat: source.reviewerSeat ?? null,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
  try {
    await ctx.deps.attemptRepo.saveAttempt(attempt);
  } catch (error) {
    if (error instanceof AttemptRevisionConflictError) {
      const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', 'attempt-exists');
      if (resultRefusal !== null) {
        return refusedResult(resultRefusal);
      }
      return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode: 'attempt-exists' };
    }
    throw error;
  }
  try {
    const saved = await saveOrRefuse(ctx,
      { ...record, attemptIds: [...record.attemptIds, attemptId], revision: record.revision + 1 },
      request,
    );
    if (!saved.ok) {
      // The intent stays pending; K4-7's prepare reconcile finds the attempt
      // and appends the id to the run record.
      return { outcome: 'refused', reason: saved.reason };
    }
  } catch {
    return { outcome: 'refused', reason: 'save-refused' };
  }
  const resultRefusal = await appendRunResult(ctx, request, decision.key, 'completed', 'prepared');
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: 'completed', reasonCode: 'prepared' };
}

/**
 * KF-16: the fixed detail code a refused dispatch journals with its result
 * entry, derived from the refusal's stable prefix or phrase. Reason details
 * are fixed codes, never free text; unknown refusals map to `other` and the
 * function never returns the input text.
 */
export function dispatchRefusalDetail(reason: string): string {
  // Worktree refusals name the path and then a fixed phrase. The path may hold
  // spaces, so the first fixed phrase after it decides; a listed file name
  // after the phrase can never change the code.
  const worktree = /^Worktree .+? (does not match the base commit|does not match the prior attempt's head|has uncommitted changes|has untracked files|contains residue from earlier attempts)/.exec(reason);
  if (worktree !== null) {
    return WORKTREE_REFUSAL_DETAILS[worktree[1]!] ?? 'other';
  }
  if (reason.startsWith('No active capacity reservation')) {
    return 'no-reservation';
  }
  if (reason.includes('is not the configured runner host')) {
    return 'reservation-host-mismatch';
  }
  if (reason.includes('does not match the path allocated by the capacity reservation')) {
    return 'reservation-worktree-mismatch';
  }
  if (reason.startsWith('Runner capabilities do not satisfy')) {
    return 'capabilities-missing';
  }
  if (reason.endsWith('a fix attempt starts only after it is collected or cancelled')) {
    return 'prior-not-settled';
  }
  if (reason.startsWith('Prior attempt not found')) {
    return 'prior-not-found';
  }
  if (reason.startsWith('Prior attempt ') && reason.endsWith('is collected but has no sealed head commit')) {
    return 'prior-head-missing';
  }
  if (reason.startsWith('Work order not found')) {
    return 'work-order-missing';
  }
  if (reason === 'runner-not-available' || reason.startsWith('No runner port can be described')) {
    return 'runner-unavailable';
  }
  // KF-18: the seat-binding refusal of a fix attempt whose fix seat differs
  // from the frozen brief's model assignment, and the reviewer-seat family
  // refusal of a seat override.
  if (reason.includes('does not match seat')) {
    return 'seat-mismatch';
  }
  if (reason.includes('shares underlying model family with recorded reviewer seat')) {
    return 'seat-family-conflict';
  }
  return 'other';
}

const WORKTREE_REFUSAL_DETAILS: Readonly<Record<string, string>> = {
  'does not match the base commit': 'worktree-head-mismatch',
  "does not match the prior attempt's head": 'worktree-head-mismatch',
  'has uncommitted changes': 'worktree-uncommitted',
  'has untracked files': 'worktree-untracked',
  'contains residue from earlier attempts': 'worktree-residue',
};

/** KF-18: a fix attempt's own seat, checked against its frozen plan and what an override can express. */
type FixSeatForDispatch =
  | { readonly kind: 'none' }
  | { readonly kind: 'seat'; readonly seat: AttemptSeatSelectionRecord; readonly overrideVariant?: 'default' }
  | { readonly kind: 'refused'; readonly detail: 'seat-not-in-plan' | 'seat-not-expressible' };

function isUnsetVariant(value: string | null | undefined): boolean {
  const trimmed = (value ?? '').trim();
  return trimmed === '' || trimmed === 'default';
}

/**
 * RSTPARK1c: the manifest-independent half of the fix-seat check. A fix attempt's selection must
 * be a fix seat that is the frozen plan's fix seat at its index; nothing here reads the manifest.
 */
function fixSeatPlanCheck(
  latest: AttemptRecord,
): { readonly kind: 'none' } | { readonly kind: 'seat'; readonly seat: AttemptSeatSelectionRecord } | { readonly kind: 'refused'; readonly detail: 'seat-not-in-plan' } {
  const selection = latest.seatSelection ?? null;
  if (latest.kind !== 'fix' || selection === null) {
    return { kind: 'none' };
  }
  // A fix attempt's selection must be a fix seat: any other role would let it
  // dispatch on that seat's assignment without the fix-seat checks below.
  if (selection.role !== 'fix') {
    return { kind: 'refused', detail: 'seat-not-in-plan' };
  }
  const planResult = SeatPlan.create(latest.seatPlan);
  const planSeat =
    planResult.success && planResult.value !== undefined
      ? planResult.value.getSeats('fix')[selection.seatIndex]
      : undefined;
  if (
    planSeat === undefined ||
    planSeat.id !== selection.seatId ||
    !seatMatchesAssignment(planSeat, {
      model: selection.model,
      tool: selection.tool,
      variant: selection.variant,
      agent: selection.agent,
    })
  ) {
    return { kind: 'refused', detail: 'seat-not-in-plan' };
  }
  return { kind: 'seat', seat: selection };
}

/** A selection's tool as written, a blank one read as opencode. */
function selectionToolOf(selection: { readonly tool?: string | null }): string {
  return (selection.tool ?? '').trim() || 'opencode';
}

/** The dispatch-time comparison, kept as the backstop when the shared rule cannot decide. */
function legacySeatNotExpressible(
  selection: { readonly tool?: string | null; readonly agent?: string | null; readonly variant?: string | null },
  assignmentTool: string,
  assignmentAgent: string,
): boolean {
  const seatTool = parseSeatTool(selectionToolOf(selection));
  if (seatTool === undefined || parseSeatTool(assignmentTool) === undefined) {
    return true;
  }
  const agent = (selection.agent ?? '').trim();
  if (seatTool === 'agy') {
    return agent !== '' || !isUnsetVariant(selection.variant);
  }
  return assignmentTool === 'opencode' && agent === '' && assignmentAgent !== '';
}

export function fixSeatForDispatch(
  latest: AttemptRecord,
  manifest: Record<string, unknown> | null,
  isProxy: AdvanceStepContext['deps']['isProxy'] = undefined,
): FixSeatForDispatch {
  const planned = fixSeatPlanCheck(latest);
  if (planned.kind !== 'seat') {
    return planned;
  }
  const selection = planned.seat;
  // The override carries the seat's model and tool and, for an opencode seat,
  // its agent and variant. Between two opencode seats an unset field inherits
  // the assignment's value, so a seat whose variant is unset while the
  // assignment sets one carries `variant: 'default'` explicitly (KF-26).
  const raw = manifest?.['modelAssignment'];
  const assignment = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const { tool: assignmentTool, agent: assignmentAgent } = runAssignmentOfManifest(manifest);
  const assignmentVariant = typeof assignment['variant'] === 'string' ? assignment['variant'] : null;
  const expressibility = fixSeatExpressible(
    { tool: assignmentTool, agent: assignmentAgent },
    { tool: selection.tool ?? null, agent: selection.agent ?? null, variant: selection.variant ?? null },
    isProxy ?? (() => false),
  );
  // Only a decided refusal parks here. `unknown` and `invalid-input` leave the decision to the
  // check this function has always made at dispatch (the same comparison, unchanged), so a fact the
  // rule cannot read (an over-long agent name) never refuses ahead of that check.
  const decided = expressibility.kind === 'expressible' || expressibility.kind === 'refused';
  const refused = decided
    ? expressibility.kind === 'refused'
    : legacySeatNotExpressible(selection, assignmentTool, assignmentAgent);
  if (refused) {
    return { kind: 'refused', detail: 'seat-not-expressible' };
  }
  // KF-26: a fix seat whose variant is unset while the assignment sets one is
  // still expressible — the override carries `variant: 'default'` explicitly,
  // so the seat runs with no variant instead of inheriting the assignment's.
  const bothOpencode = selectionToolOf(selection) === 'opencode' && assignmentTool === 'opencode';
  const overrideVariant: 'default' | undefined =
    bothOpencode && isUnsetVariant(selection.variant) && !isUnsetVariant(assignmentVariant) ? 'default' : undefined;
  return { kind: 'seat', seat: selection, ...(overrideVariant !== undefined ? { overrideVariant } : {}) };
}

/**
 * A run journalled as escalated to a named seat (written by older builds) has no seat to run on:
 * its fix attempt is refused with `seat-not-in-plan` and never dispatched. Any other round, or a
 * seat already refused, passes through unchanged. O(1).
 */
function escalationGuardedSeat(facts: LaneRunFacts, fixSeat: FixSeatForDispatch): FixSeatForDispatch {
  if (facts.seatEscalated !== true || fixSeat.kind === 'refused') {
    return fixSeat;
  }
  return { kind: 'refused', detail: 'seat-not-in-plan' };
}

function isWorktreePathValid(worktreePath: unknown): worktreePath is string {
  if (typeof worktreePath !== 'string' || !worktreePath.startsWith('/') || worktreePath === '/' || worktreePath.includes('\0')) {
    return false;
  }
  if (worktreePath.includes('//') || worktreePath.endsWith('/')) {
    return false;
  }
  const segments = worktreePath.split('/');
  return !segments.includes('.') && !segments.includes('..') && segments.slice(1).every((s) => s !== '');
}

function isAttemptIdValid(attemptId: unknown): attemptId is string {
  if (typeof attemptId !== 'string' || attemptId.includes('/') || attemptId.includes('\\') || attemptId.includes('\0') || attemptId.includes('..')) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(attemptId);
}

/**
 * GB3: the recorded worktree path and attempt id are untrusted data
 * (`AttemptRecord` stores both as plain strings), so both are validated before
 * the deterministic patch path is constructed from them: an absolute, already
 * normalized worktree path (no `.` or `..` segments, no empty segments beyond
 * the leading slash, no NUL) and an attempt id that is safe as a file-name
 * fragment. A refused pair means no patch path is ever built.
 */
export function worktreeRecoveryPatchInputsValid(worktreePath: unknown, attemptId: unknown): boolean {
  return isWorktreePathValid(worktreePath) && isAttemptIdValid(attemptId);
}

/**
 * GB3: true when the execution journal holds a durable recovery intent for the
 * attempt that its completing entry does not close. An incomplete recovery must
 * never cancel-and-advance: the side effects (preserve, take-out, cancel) may be
 * unfinished, so the run parks instead.
 */
async function hasIncompleteWorktreeRecovery(ctx: AdvanceStepContext, attemptId: string): Promise<boolean> {
  if (ctx.deps.executionJournal.appendJournalEntry === undefined) {
    return false;
  }
  const entries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(attemptId);
  let sawIntent = false;
  let sawCompleted = false;
  for (const entry of entries) {
    if (entry.action !== 'dispatch' || entry.detail === null || !entry.detail.startsWith('preserved uncommitted edits:')) {
      continue;
    }
    if (entry.status === 'completed') {
      sawCompleted = true;
    } else {
      sawIntent = true;
    }
  }
  return sawIntent && !sawCompleted;
}

/** The first recovery found nothing to save: no patch exists for this attempt. */
const NOTHING_TO_TAKE_OUT_DETAIL = 'preserved uncommitted edits: nothing to take out';

/**
 * True only for a recovery recorded as having nothing to save, when the
 * preserve answers so again (no patch file, no change against HEAD) and the
 * index holds no staged difference. Reads only.
 */
async function hadNothingToTakeOut(
  ctx: AdvanceStepContext,
  attemptId: string,
  preserved: PreserveWorktreeEditsResult,
  worktree: { readonly worktreePath: string; readonly recordedHost: AttemptRunnerRecord },
): Promise<boolean> {
  if (preserved.outcome !== 'refused' || preserved.reason !== 'nothing-to-preserve') {
    return false;
  }
  const entries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(attemptId);
  if (!entries.some((entry) => entry.action === 'dispatch' && entry.detail === NOTHING_TO_TAKE_OUT_DETAIL)) {
    return false;
  }
  const difference = await ctx.deps.savedEdits?.readStagedDifference?.(worktree);
  return difference?.outcome === 'none';
}

/** Every step taking the edits out needs; with one missing, recovery is not started. */
function canTakeEditsOut(deps: AdvanceStepContext['deps']): boolean {
  const { worktreeRecovery, savedEdits } = deps;
  return (
    worktreeRecovery?.preserveWorktreeEdits !== undefined &&
    worktreeRecovery.verifySavedPatchExact !== undefined &&
    savedEdits?.readStagedDifference !== undefined &&
    savedEdits.revertSavedPatch !== undefined
  );
}

function canAttemptWorktreeRecovery(
  deps: AdvanceStepContext['deps'],
  cancel: unknown,
  append: unknown,
  latest: AttemptRecord,
): boolean {
  if (!canTakeEditsOut(deps) || cancel === undefined || append === undefined) {
    return false;
  }
  if (latest.state !== 'intent-recorded' || latest.worktreePath === null) {
    return false;
  }
  return worktreeRecoveryPatchInputsValid(latest.worktreePath, latest.id);
}

/**
 * GB3: save the refused attempt's uncommitted edits as a patch outside the
 * worktree, take exactly those edits out by applying it in reverse, cancel the never-dispatched
 * attempt, and journal the patch path. The durable recovery intent — including
 * the deterministic patch path — is journaled BEFORE any side effect, so the
 * patch path stays discoverable even when the process crashes mid-recovery; an
 * earlier intent without its completing entry means a crash left recovery
 * unfinished, and that run parks instead of re-running those steps. True
 * only when every step succeeded; any failure keeps today's park.
 */
async function recoverUncommittedWorktree(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
): Promise<boolean> {
  const cancel = ctx.deps.cancelPreparedAttempt;
  const append = ctx.deps.executionJournal.appendJournalEntry?.bind(ctx.deps.executionJournal);
  if (!canAttemptWorktreeRecovery(ctx.deps, cancel, append, latest)) {
    return false;
  }
  const recordedHost = conductedRunnerOf(latest);
  if (
    recordedHost === null ||
    latest.worktreePath === null ||
    cancel === undefined ||
    append === undefined
  ) {
    return false;
  }
  try {
    const priorEntries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(latest.id);
    const priorIntent = priorEntries.find(
      (entry) =>
        entry.action === 'dispatch' &&
        entry.detail !== null &&
        entry.detail.startsWith('preserved uncommitted edits:'),
    );
    if (priorIntent !== undefined) {
      return priorIntent.status === 'completed';
    }
    const patchPath = latest.worktreePath + '.' + latest.id + '.patch';
    await append({
      id: latest.id + ':dispatch:' + String(priorEntries.length + 1),
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'dispatch',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'intent-recorded',
      sessionId: null,
      detail: 'preserved uncommitted edits: ' + patchPath,
    });
    const taken = await takeEditsOut(ctx.deps, { worktreePath: latest.worktreePath, patchPath, recordedHost });
    if (taken.kind !== 'out' && taken.kind !== 'nothing') {
      return false;
    }
    let written = priorEntries.length + 1;
    if (taken.kind === 'nothing') {
      // Recorded before the cancel, so a crash after it still shows that no patch was expected.
      written += 1;
      await append({
        id: latest.id + ':dispatch:' + String(written),
        attemptId: latest.id,
        workOrderId: record.workOrderId,
        action: 'dispatch',
        baseCommit: latest.baseCommit,
        recordedAtIso: request.nowIso,
        status: 'intent-recorded',
        sessionId: null,
        detail: NOTHING_TO_TAKE_OUT_DETAIL,
      });
    }
    const cancelled = await cancel.cancelPreparedAttempt({ attemptId: latest.id, nowIso: request.nowIso });
    if (cancelled.outcome !== 'cancelled') {
      return false;
    }
    await append({
      id: latest.id + ':dispatch:' + String(written + 1),
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'dispatch',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'completed',
      sessionId: null,
      detail: 'preserved uncommitted edits: ' + patchPath,
    });
    return true;
  } catch {
    return false;
  }
}

function recoveryInputsValid(
  deps: AdvanceStepContext['deps'],
  latest: AttemptRecord,
  append: unknown,
): boolean {
  if (!canTakeEditsOut(deps) || append === undefined) {
    return false;
  }
  if (latest.state !== 'cancelled' || latest.worktreePath === null) {
    return false;
  }
  return worktreeRecoveryPatchInputsValid(latest.worktreePath, latest.id);
}

/**
 * GB3: reconcile a crashed recovery whose attempt is already `cancelled` —
 * the crash landed after the cancel but before the recovery's completing
 * journal entry, so the intent is open while the next advance would otherwise
 * prepare the next seat over an unreconciled recovery. The preserve and
 * take-out steps may already have run, so the reconcile does not re-run them
 * blindly: a `destination-exists` preserve proves the patch survived the
 * crash and the edits were already taken out, so the reconcile only closes the
 * intent. It also only closes it when the first recovery recorded that there
 * was nothing to take out and the worktree still holds no change.
 */
async function reconcileCancelledWorktreeRecovery(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
): Promise<boolean> {
  const recovery = ctx.deps.worktreeRecovery;
  const preserveWorktreeEdits = recovery?.preserveWorktreeEdits?.bind(recovery);
  const append = ctx.deps.executionJournal.appendJournalEntry?.bind(ctx.deps.executionJournal);
  if (!recoveryInputsValid(ctx.deps, latest, append)) {
    return false;
  }
  const recordedHost = conductedRunnerOf(latest);
  if (
    recordedHost === null ||
    latest.worktreePath === null ||
    preserveWorktreeEdits === undefined ||
    append === undefined
  ) {
    return false;
  }
  const patchPath = latest.worktreePath + '.' + latest.id + '.patch';
  try {
    const preserved = await preserveWorktreeEdits(
      { worktreePath: latest.worktreePath, patchPath, recordedHost },
    );
    // A saved patch proves the first recovery finished taking its edits out,
    // because the cancel only follows that. Never take edits out again: anything
    // in the worktree now is newer than that patch and is in no saved file.
    const savedEarlier = preserved.outcome === 'refused' && preserved.reason === 'destination-exists';
    const worktree = { worktreePath: latest.worktreePath, recordedHost };
    if (!savedEarlier && !(await hadNothingToTakeOut(ctx, latest.id, preserved, worktree))) {
      if (preserved.outcome !== 'preserved') {
        return false;
      }
      const taken = await takeEditsOut(ctx.deps, {
        worktreePath: latest.worktreePath,
        patchPath,
        recordedHost,
        alreadyPreserved: true,
      });
      if (taken.kind !== 'out') {
        return false;
      }
    }
    const priorEntries = await ctx.deps.executionJournal.listJournalEntriesForAttempt(latest.id);
    await append({
      id: latest.id + ':dispatch:' + String(priorEntries.length + 1),
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'dispatch',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'completed',
      sessionId: null,
      detail: 'preserved uncommitted edits: ' + patchPath,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * G11a: the seat-advance detail token of a failed dispatch, or null when no
 * advance may be recorded (fail closed). The failed turn's own plan, role and
 * seat index and its stored stop reason decide; the reviewer-family block
 * uses the installation-configured `sameModelFamily` comparator. A plan the
 * attempt does not carry, a non-implementer
 * role, an out-of-plan seat index or a stop reason that maps to no failure
 * outcome each record nothing — the run keeps its pre-G11a behaviour. An
 * unbound comparator fails closed: the failure records its outcome with no
 * next seat, so the facts never re-derive one from the history.
 * The token is a fixed `next-seat-<outcome>-<index>` code naming the failure
 * outcome, or `next-seat-<outcome>-none` when no seat is allowed — both the
 * failure outcome and the selected next seat in one fixed code (validated by
 * the journal's token pattern), never free text, so replay of the spent key
 * can never record a second move.
 */
function seatAdvanceDetail(
  ctx: AdvanceStepContext,
  failed: AttemptRecord,
  storedStopReason: unknown,
  freeSeatBar: readonly string[],
  restingSeatIds: readonly string[],
  triedSeatIndexes: readonly number[] = [],
): string | null {
  const selection = failed.seatSelection ?? null;
  const role: SeatPlanRole | null = selection?.role ?? null;
  if (role !== 'first-pass' && role !== 'fix') {
    return null;
  }
  const planResult = SeatPlan.create(failed.seatPlan);
  const plan = planResult.success && planResult.value !== undefined ? planResult.value : null;
  if (plan === null || selection === null || typeof selection.seatIndex !== 'number') {
    return null;
  }
  const outcome: SeatFailureOutcome | null = seatOutcomeOfStopReason(parseStopReason(storedStopReason));
  const sameFamily = ctx.deps.sameModelFamily;
  if (outcome === null) {
    return 'next-seat-none';
  }
  if (sameFamily === undefined) {
    // Fail closed: without the configured family comparator no seat may be
    // picked, and leaving the advance unrecorded would let the facts re-derive
    // one from the history. The failure records its outcome with no next
    // seat, so the run parks for the owner instead of moving.
    return 'next-seat-' + outcome + '-none';
  }
  // A model-refusal stop keeps the failed model out of the rest of the lane
  // (the same rule selectSeat applies over history), so the failed seat and
  // any seat on its model are blocked. Reviewer independence (rule 9) is
  // composed on top: a seat sharing a model family with any review seat of
  // the frozen plan is blocked, exactly what `seatPlanFamilyConflicts`
  // refuses a plan for.
  const refusedModel = MODEL_REFUSAL_CLASSES.includes(parseStopReason(storedStopReason))
    ? (selection.model ?? '').trim()
    : null;
  const reviewerModels = plan.getSeats('review').map((seat) => seat.model);
  const barredWithoutBudget = (seat: { readonly id: string; readonly model: string }): boolean =>
    freeSeatBar.includes(seat.id) ||
    (refusedModel !== null && seat.model.trim() === refusedModel) ||
    reviewerModels.some((model) => sameFamily(seat.model, model));
  const preferred = pickNextSeat(
    plan,
    role,
    selection.seatIndex,
    outcome,
    (seat) => restingSeatIds.includes(seat.id) || barredWithoutBudget(seat),
    triedSeatIndexes,
  );
  const chosen = preferred.ok
    ? preferred
    : pickNextSeat(plan, role, selection.seatIndex, outcome, barredWithoutBudget, triedSeatIndexes);
  return seatAdvanceTokenOf(chosen, outcome);
}

/** The fixed detail token of a pick: `next-seat-<outcome>-<index>`, or `next-seat-<outcome>-none` when no seat is allowed. */
function seatAdvanceTokenOf(chosen: NextSeatResult, outcome: SeatFailureOutcome): string {
  return chosen.ok
    ? 'next-seat-' + outcome + '-' + String(chosen.seatIndex)
    : 'next-seat-' + outcome + '-none';
}

/**
 * GB3a: cancel a refused fix attempt so the dirty worktree is handed over to
 * the next fix seat unchanged. Cancelling is the ONLY side effect; the
 * worktree is never preserved, reset or deleted. True only when the cancel
 * landed; any other outcome (unwired, refused or throwing) is false.
 */
async function handOverDirtyWorktree(ctx: AdvanceStepContext,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
): Promise<boolean> {
  const cancel = ctx.deps.cancelPreparedAttempt;
  if (cancel === undefined) {
    return false;
  }
  try {
    const cancelled = await cancel.cancelPreparedAttempt({ attemptId: latest.id, nowIso: request.nowIso });
    return cancelled.outcome === 'cancelled';
  } catch {
    return false;
  }
}

/**
 * True when a refused dispatch's attempt hands a dirty worktree over to the
 * next seat unchanged: a fix attempt, or a round-0 pivot seat (an initial
 * attempt with a prior — a seat pivot prepared after an earlier seat failed).
 * The very first attempt (`priorAttemptId === null`) keeps GB3 recovery.
 */
function handsOverDirtyWorktree(latest: AttemptRecord): boolean {
  return latest.kind === 'fix' || (latest.kind === 'initial' && latest.priorAttemptId !== null);
}

/**
 * The `act dispatch` decision (K4-5): start the prepared attempt through
 * `DispatchAttemptPort` with the frozen brief's limits, raising the round and
 * the seat cursor on the record before the call (§3.2, D8). The dispatch key
 * is one-way: when a reconcile already recorded the dispatch as never
 * started but its cancel did not land, the attempt is cancelled instead of
 * re-sending the key. A pivot dispatches with a conductor seat override.
 */
export async function performDispatch(ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  if (await isNewModelWorkHeld(request)) {
    return { outcome: 'waiting', reason: 'halted' };
  }
  const facts = gathered.facts;
  const ceiling = await ceilingPark(ctx, record, gathered, request);
  if (ceiling !== null) {
    return ceiling;
  }
  const dispatch = ctx.deps.dispatchAttempt;
  if (dispatch === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const nowIso = request.nowIso;
  const latest = gathered.latestAttempt;
  if (latest === null || latest.state !== 'intent-recorded') {
    return { outcome: 'waiting', reason: 'facts-inconsistent' };
  }
  const notStarted = await cancelNotStartedAttempt(ctx, record, latest, facts, decision, request, nowIso);
  if (notStarted !== null) {
    return notStarted;
  }
  // The dispatch key is one-way (KF-10): an intent already recorded for this
  // key is never re-sent. A spent key parks step-refused dispatch without
  // writing (the parkSpentOneWayKey shape from merge.ts) instead of hitting
  // the journal's duplicate-key refusal on every resume. The `not-started`
  // cancel above owns the refused-dispatch pivot, so it runs first.
  const spent = await parkSpentOneWayKey(ctx, record, gathered, decision, request);
  if (spent !== null) {
    return spent;
  }
  const classified = await classifyCollectManifestRead(latest, ctx.deps.artifactPort, ctx.deps.computeDigest);
  const manifest = classified.kind === 'verified' ? classified.manifest : null;
  const { stepLimit, timeLimitSeconds, expectedArtifacts, briefPackagePath, briefDigest } =
    dispatchInputsOf(latest, manifest);
  const inputsReadable =
    stepLimit !== null &&
    timeLimitSeconds !== null &&
    expectedArtifacts !== null &&
    briefPackagePath !== null &&
    briefDigest !== null;
  // KF-18: a fix attempt dispatches on its own fix seat through a seat
  // override; the seat-plan pivot keeps its override; a first attempt and a
  // fix attempt with no selection carry none. A fix seat the override cannot
  // name exactly (not the frozen plan's fix seat at its index, another tool
  // than the frozen assignment's, or an agent left unset where the assignment
  // sets one) never dispatches: it refuses and parks with a fixed detail,
  // never a guessed or inherited seat field.
  // RSTPARK1c: while the manifest is unreadable its seat tool is unknown, so the whole pass uses
  // the plan-only seat (the manifest-dependent expressibility check cannot be answered). Nothing
  // dispatches then (inputs are unreadable); the wait below applies to a fix attempt on any seat
  // tool, and the park after the budget is `dispatch-inputs-unreadable`, never `seat-not-expressible`.
  const fixSeat = escalationGuardedSeat(
    facts,
    classified.kind === 'manifest-unreadable' ? fixSeatPlanCheck(latest) : fixSeatForDispatch(latest, manifest, ctx.deps.isProxy),
  );
  // RSTPARK1a: a read that threw or returned null (an ssh exit 255 does) is
  // transient. Wait up to FROZEN_MANIFEST_UNREADABLE_MAX_RETRIES passes,
  // counted in the execution journal, before the park below. The wait returns
  // BEFORE the endpoint stagger is asked and appends no run-journal intent, so
  // pending-intent crash-replay is unchanged. A refused fix seat, a digest
  // mismatch or any other failure never waits.
  // An unresolvable recorded host (renamed or unknown) is permanent: it parks at once.
  if (classified.kind === 'manifest-unreadable' && classified.unresolvableHost !== true && fixSeat.kind !== 'refused') {
    const waited = await waitForUnreadableManifest(ctx, record, latest, request);
    if (waited !== null) {
      return waited;
    }
  }
  // CO13: the endpoint stagger is asked only when this dispatch can start a
  // session (mirroring the global gate), so a refused fix seat or unreadable
  // inputs report their own refusal at once instead of waiting first.
  const endpointCheck = await endpointStaggerWaitOf(
    ctx, record, latest, request, fixSeat.kind !== 'refused' && inputsReadable,
  );
  if (endpointCheck.kind === 'wait') {
    return endpointCheck.result;
  }
  // CO13: the endpoint grant holds a start at once; every path that contacts
  // no runner (the global gate waits, the intent or the raise is refused, the
  // runner refuses, or anything throws before the runner call) releases it,
  // so a start that never happened never delays a later one.
  const contact = { runnerContacted: false };
  try {
    return await dispatchPastEndpointGate(ctx, record, gathered, decision, request, {
      dispatch, latest, manifest, fixSeat, contact,
    });
  } finally {
    if (endpointCheck.kind === 'grant' && !contact.runnerContacted) {
      request.startGate?.releaseStartForEndpoint?.(request.runId);
    }
  }
}

/**
 * Journals one counted wait for an unreadable frozen manifest and returns the
 * waiting result, or null when the dispatch must fall through to the existing
 * park (budget spent, journal unreadable or unwritable). Never throws.
 */
async function waitForUnreadableManifest(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const journal = ctx.deps.executionJournal;
  if (journal.appendJournalEntry === undefined) {
    return null;
  }
  try {
    const entries: unknown = await journal.listJournalEntriesForAttempt(latest.id);
    const prefix = `${latest.id}:dispatch:${FROZEN_MANIFEST_UNREADABLE_DETAIL}:`;
    const retry = frozenManifestUnreadableRetryOf(entries, 'dispatch', ctx.deps.isProxy ?? (() => false), prefix);
    if (retry.kind !== 'wait') {
      return null;
    }
    await journal.appendJournalEntry({
      id: `${prefix}${retry.count + 1}`,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'dispatch',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'refused',
      sessionId: null,
      detail: FROZEN_MANIFEST_UNREADABLE_DETAIL,
    });
    return { outcome: 'waiting', reason: 'manifest-unreadable' };
  } catch {
    return null;
  }
}

/** The dispatch after the endpoint gate granted (or had nothing to enforce). */
async function dispatchPastEndpointGate(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
  past: {
    readonly dispatch: NonNullable<AdvanceStepContext['deps']['dispatchAttempt']>;
    readonly latest: AttemptRecord;
    readonly manifest: Record<string, unknown> | null;
    readonly fixSeat: FixSeatForDispatch;
    readonly contact: { runnerContacted: boolean };
  },
): Promise<AdvanceLaneRunResult> {
  const facts = gathered.facts;
  const nowIso = request.nowIso;
  const { dispatch, latest, manifest, fixSeat, contact } = past;
  const { stepLimit, timeLimitSeconds, expectedArtifacts, briefPackagePath, briefDigest } =
    dispatchInputsOf(latest, manifest);
  const inputsReadable =
    stepLimit !== null &&
    timeLimitSeconds !== null &&
    expectedArtifacts !== null &&
    briefPackagePath !== null &&
    briefDigest !== null;
  const staggered = startGateWaitOf(request, fixSeat, inputsReadable);
  if (staggered !== null) {
    return staggered;
  }
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, latest.id);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  if (fixSeat.kind === 'refused') {
    return refusedSeatResult(ctx, record, facts, decision, request, fixSeat);
  }
  if (!inputsReadable) {
    return unreadableInputsPark(ctx, record, facts, decision, request);
  }
  const raise = await raiseRoundAndCursor(ctx, record, facts, decision, request, latest.kind === 'fix');
  if (raise.refusal !== null) {
    return raise.refusal;
  }
  record = raise.record;
  const seatOverride = seatOverrideFor(latest, fixSeat, nowIso, timeLimitSeconds);
  // GB3a/GB3c: a fix dispatch or a round-0 pivot dispatch following a
  // dirty-worktree refusal carries the handed-over worktree as-is, so the
  // next seat's uncommitted work is accepted instead of refused again.
  const handover = await dirtyHandoverRequested(ctx, latest, record);
  // CO13: from here a runner may be contacted, so the held endpoint start
  // stands — even when the call throws (the safe direction).
  contact.runnerContacted = true;
  const dispatched = await dispatch.dispatchAttempt({
    attemptId: latest.id,
    workOrderId: record.workOrderId,
    worktreePath: latest.worktreePath,
    briefPackagePath,
    briefDigest,
    baseCommit: latest.baseCommit,
    stepLimit,
    timeLimitSeconds,
    expectedArtifacts,
    nowIso,
    ...optionalDispatchFields(seatOverride, handover, ctx.deps.installationSchemaVersion),
  });
  if (dispatched.outcome === 'started' || dispatched.outcome === 'blocked' || dispatched.outcome === 'unknown') {
    return dispatchedOutcomeResult(ctx, facts, decision, request, dispatched);
  }
  // CO13: a runner refusal started no session, so the held endpoint start is
  // released and delays no later start.
  contact.runnerContacted = false;
  // Refused: a runner refusal saved with its stop reason (S1) pivots through
  // seat-failed; anything else parks for the owner (the key is spent). A
  // refused FIX dispatch recovers in the same round after resume: the round
  // is already raised here, so the decider re-reads the parked attempt as
  // still this round's and the next advance cancels it and prepares again
  // at that round (KF-17).
  const stored = await ctx.deps.attemptRepo.findAttemptById(latest.id);
  const reasonCode = refusedDispatchReasonCode(stored);
  // KF-16: the refused result journals a fixed detail code derived from the
  // refusal text, for the dispatch-refused park and the runner-refused pivot
  // alike. G11a: a runner refusal is the provider-outcome boundary — the
  // failure's one move (the next seat, or that no seat is allowed) is
  // recorded on THIS key's final result, so replay of the spent key cannot
  // select or record a second move.
  // A seat whose tool cannot run here never reaches the runner, so it is refused without a stop reason:
  // hand the run to the next seat, the same way a runner refusal does, rather than parking.
  const rolled = reasonCode === 'dispatch-refused'
    ? await rollOverRefusedSeat(ctx, record, latest, request, dispatched.reason)
    : null;
  if (rolled !== null) {
    const rolledRefusal = await appendRunResult(ctx, request, decision.key, 'refused', 'runner-refused', rolled);
    if (rolledRefusal !== null) {
      return refusedResult(rolledRefusal);
    }
    return handoverOrRecovery(
      ctx, record, latest, request, { detail: rolled, reasonCode: 'runner-refused' }, decision, facts.state,
    );
  }
  const advanceDetail = await refusedAdvanceDetailOf(ctx, latest, stored, reasonCode, record, decision.round);
  const resultRefusal = await appendRunResult(
    ctx, request, decision.key, 'refused', reasonCode,
    advanceDetail ?? dispatchRefusalDetail(dispatched.reason),
  );
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  // A provider's closed refusal code (billing, auth, rate limit) rides on its own advisory key, so the park names it.
  await recordProviderRefusal(ctx, request, dispatched.reason);
  // GB3a/GB3c: a refused dispatch whose attempt is a fix seat or a round-0
  // pivot seat and whose detail is a dirty-worktree detail cancels the attempt
  // and hands the worktree UNCHANGED to the next seat — nothing is preserved,
  // reset or deleted. If the cancel does not land (unwired, refused or
  // throwing) the run parks at the bottom; such an attempt never reaches
  // `recoverUncommittedWorktree`. First-pass attempts keep today's GB3
  // recovery: save the edits as a patch outside the worktree, take them out by
  // applying it in reverse, cancel the attempt, and journal the patch path.
  // The spent refusal key is already recorded above. Success returns acted
  // without parking so the next advance prepares the next seat.
  const detail = dispatchRefusalDetail(dispatched.reason);
  return handoverOrRecovery(ctx, record, latest, request, { detail, reasonCode }, decision, facts.state);
}

function dispatchInputsOf(
  latest: AttemptRecord,
  manifest: Record<string, unknown> | null,
): {
  stepLimit: number | null;
  timeLimitSeconds: number | null;
  expectedArtifacts: readonly string[] | null;
  briefPackagePath: string | null;
  briefDigest: string | null;
} {
  return {
    stepLimit: manifestPositiveInteger(manifest, 'stepLimit'),
    timeLimitSeconds: manifestTimeLimitSeconds(manifest),
    expectedArtifacts: manifestExpectedArtifacts(manifest),
    briefPackagePath: latest.briefPackagePath,
    briefDigest: latest.briefDigest,
  };
}

function seatOverrideFor(
  latest: AttemptRecord,
  fixSeat: FixSeatForDispatch,
  nowIso: string,
  timeLimitSeconds: number,
): AttemptSeatOverrideRecord | null {
  let seatForOverride: AttemptSeatSelectionRecord | null;
  if (latest.kind === 'initial' && latest.priorAttemptId !== null) {
    seatForOverride = latest.seatSelection ?? null;
  } else if (fixSeat.kind === 'seat') {
    seatForOverride = fixSeat.seat;
  } else {
    seatForOverride = null;
  }
  if (seatForOverride === null) {
    return null;
  }
  const seatTool = parseSeatTool(selectionToolOf(seatForOverride));
  // agy takes no agent and no variant, so its override names neither.
  const named = seatTool === 'agy'
    ? {}
    : {
        ...(seatForOverride.agent !== null ? { agent: seatForOverride.agent } : {}),
        ...(seatForOverride.variant !== null ? { variant: seatForOverride.variant } : {}),
        ...(fixSeat.kind === 'seat' && fixSeat.overrideVariant !== undefined ? { variant: fixSeat.overrideVariant } : {}),
      };
  return {
    model: seatForOverride.model,
    ...(seatTool !== undefined ? { seatTool } : {}),
    ...named,
    reason:
      latest.kind === 'fix'
        ? 'fix seat ' + seatForOverride.seatId
        : 'seat-plan pivot to ' + seatForOverride.seatId,
    setBy: 'conductor',
    expiresAtIso: new Date(Date.parse(nowIso) + timeLimitSeconds * 1000).toISOString(),
  };
}

function dispatchOutcomeReasonCode(
  outcome: 'started' | 'blocked' | 'unknown',
): 'dispatch-started' | 'dispatch-blocked' | 'dispatch-unknown' {
  if (outcome === 'started') {
    return 'dispatch-started';
  }
  if (outcome === 'blocked') {
    return 'dispatch-blocked';
  }
  return 'dispatch-unknown';
}

function refusedDispatchReasonCode(
  stored: AttemptRecord | null,
): 'runner-refused' | 'dispatch-refused' {
  if (stored !== null && stored.state === 'cancelled') {
    return 'runner-refused';
  }
  return 'dispatch-refused';
}

/** The optional fields of a dispatch request, each present only when it has a value. */
function optionalDispatchFields<TSeatOverride, TVersion>(
  seatOverride: TSeatOverride | null,
  handover: boolean,
  installationSchemaVersion: TVersion | undefined,
): { seatOverride?: TSeatOverride; allowUncommittedHandover?: true; installationSchemaVersion?: TVersion } {
  const fields: { seatOverride?: TSeatOverride; allowUncommittedHandover?: true; installationSchemaVersion?: TVersion } = {};
  if (seatOverride !== null) {
    fields.seatOverride = seatOverride;
  }
  if (handover) {
    fields.allowUncommittedHandover = true;
  }
  if (installationSchemaVersion !== undefined) {
    fields.installationSchemaVersion = installationSchemaVersion;
  }
  return fields;
}

/** A refused dispatch's journalled detail and reason code. */
interface DispatchRefusal {
  readonly detail: string;
  readonly reasonCode: 'runner-refused' | 'dispatch-refused';
}

async function handoverOrRecovery(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
  refusal: DispatchRefusal,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  state: LaneRunStateValue,
): Promise<AdvanceLaneRunResult> {
  const { detail, reasonCode } = refusal;
  if (reasonCode === 'dispatch-refused') {
    if (handsOverDirtyWorktree(latest)) {
      if (isDirtyWorktreeDetail(detail) && (await handOverDirtyWorktree(ctx, latest, request))) {
        return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode };
      }
    } else if (detail === 'worktree-uncommitted') {
      const recovered = await recoverUncommittedWorktree(ctx, record, latest, request);
      if (recovered) {
        return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode };
      }
    }
  }
  if (reasonCode === 'runner-refused') {
    const conductRefusal = await conductDispatching(ctx, state, request);
    if (conductRefusal !== null) {
      return refusedResult(conductRefusal);
    }
    return { outcome: 'acted', step: decision.step, key: decision.key, result: 'refused', reasonCode };
  }
  return performPark(ctx, record, 'step-refused', 'dispatch', state, request);
}

/** The `dispatching` conduct entry after a dispatch, unless the run is already in it. */
export async function conductDispatching(ctx: AdvanceStepContext,
  state: LaneRunStateValue,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceStepRefusal | null> {
  if (state === 'dispatching') {
    return null;
  }
  const appended = await appendConduct(ctx, request, 'dispatching');
  return appended.ok ? null : appended;
}

/** The start-gate wait before the one-way intent: a crash during it spends no key. */
function startGateWaitOf(
  request: AdvanceLaneRunRequest,
  fixSeat: FixSeatForDispatch,
  inputsReadable: boolean,
): AdvanceLaneRunResult | null {
  if (fixSeat.kind !== 'refused' && inputsReadable && request.startGate !== undefined) {
    // The wait sits before the one-way intent, so a crash during the wait spends no key.
    if (!request.startGate.tryStart(request.runId, request.nowIso).ok) {
      return { outcome: 'waiting', reason: 'session-stagger' };
    }
  }
  return null;
}

/**
 * CO13: the per-runner-endpoint dispatch stagger check, before the one-way
 * dispatch intent. A denied start is a wait — never a refusal and never a
 * spent key. No gate, no endpoint-scoped method, no endpoint identity, or a
 * dispatch that cannot start a session (`canStart` false: a refused fix seat
 * or unreadable inputs) means nothing to enforce. A granted start is held by
 * the gate; the caller releases it when no runner is contacted.
 */
type EndpointStaggerCheck =
  | { readonly kind: 'wait'; readonly result: AdvanceLaneRunResult }
  | { readonly kind: 'grant' }
  | { readonly kind: 'none' };

async function endpointStaggerWaitOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
  canStart: boolean,
): Promise<EndpointStaggerCheck> {
  const gate = request.startGate;
  if (!canStart || gate === undefined || gate.tryStartForEndpoint === undefined) {
    return { kind: 'none' };
  }
  const endpoint = dispatchEndpointFactsOf(latest.runner);
  if (endpoint === null) {
    return { kind: 'none' };
  }
  const endpointKey = dispatchEndpointKey(endpoint);
  const seed = await endpointStartSeedOf(ctx, latest, request.nowIso, endpointKey);
  const decision = gate.tryStartForEndpoint(request.runId, request.nowIso, endpointKey, seed.lastStartIso);
  if (decision.ok) {
    return { kind: 'grant' };
  }
  await journalDispatchStaggerWait(ctx, record, latest, request, {
    endpointKey,
    retryAfterMs: decision.retryAfterMs,
    undated: seed.undated,
  });
  return { kind: 'wait', result: { outcome: 'waiting', reason: 'session-stagger' } };
}

/** The attempt states that mean a session was started (or may have been). */
const STARTED_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  'dispatching',
  'running',
  'reconciling',
  'blocked',
  'ended',
  'collected',
]);

/**
 * True when the attempt started (or may have started) a session. An
 * `intent-recorded` attempt never started. A `cancelled` attempt can still
 * have started one (it keeps the runner and session it was given), so it
 * counts when a session is recorded; without a session it never started.
 */
function attemptStartedSession(attempt: AttemptRecord): boolean {
  if (attempt.state === 'cancelled') {
    return attempt.sessionId !== null;
  }
  return STARTED_ATTEMPT_STATES.has(attempt.state);
}

/** The wait-entry detail prefix, and the suffix that marks a wait on an undated start. */
const STAGGER_WAIT_PREFIX = 'dispatch stagger wait:';
const UNDATED_WAIT_SUFFIX = ', last start undated';

/**
 * CO13: the durable seed for one endpoint, as a valid ISO string or null —
 * never a malformed timestamp. A started attempt's `updatedAtIso` is never
 * earlier than its start, so the measured gap is never shorter than the true
 * one — the safe direction. A started attempt whose `updatedAtIso` cannot be
 * dated has an unknown start: it is treated as starting when THIS attempt
 * first waited on an undated start (its journaled undated wait entry), or now
 * when there is none yet. That waits one full interval from the moment the
 * undated start was first seen — and then grants, so one corrupt record never
 * blocks the endpoint for ever. Without a journal to remember that moment the
 * undated record seeds nothing (the global session-start spacing still
 * applies).
 */
async function endpointStartSeedOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  nowIso: string,
  endpointKey: string,
): Promise<{ readonly lastStartIso: string | null; readonly undated: boolean }> {
  const attempts = await ctx.deps.attemptRepo.listAllAttempts();
  let latestMs: number | null = null;
  let undated = false;
  for (const attempt of attempts) {
    if (attempt.runner === null || attempt.runner === undefined || !attemptStartedSession(attempt)) {
      continue;
    }
    if (dispatchEndpointKey(dispatchEndpointFactsOf(attempt.runner)) !== endpointKey) {
      continue;
    }
    const ms = Date.parse(attempt.updatedAtIso);
    if (!Number.isFinite(ms)) {
      undated = true;
    } else if (latestMs === null || ms > latestMs) {
      latestMs = ms;
    }
  }
  const undatedMs = undated ? await undatedStartSeenMs(ctx, latest, nowIso) : null;
  if (undatedMs !== null && (latestMs === null || undatedMs > latestMs)) {
    latestMs = undatedMs;
  }
  return {
    lastStartIso: latestMs === null ? null : new Date(latestMs).toISOString(),
    undated: undatedMs !== null,
  };
}

/**
 * When this attempt first saw an undated start on its endpoint: the recorded
 * time of its undated wait entry, else now (the first sighting, journaled by
 * the wait that follows). The sighting is capped at one default interval
 * after this attempt's own `updatedAtIso` (stable while it waits: a wait
 * writes no attempt record), so even a journal whose reads or appends keep
 * failing cannot push the sighting forward for ever — the wait ends by then
 * plus one interval. Null when no journal can remember the sighting, or when
 * the cap cannot be dated and no sighting is recorded: the undated record
 * then seeds nothing (the global session-start spacing still applies).
 */
async function undatedStartSeenMs(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  nowIso: string,
): Promise<number | null> {
  const journal = ctx.deps.executionJournal;
  if (journal.appendJournalEntry === undefined) {
    return null;
  }
  let seenMs = NaN;
  try {
    const prior = await journal.listJournalEntriesForAttempt(latest.id);
    const seen = prior.find((entry) => isStaggerWaitEntry(entry, true));
    seenMs = seen === undefined ? NaN : Date.parse(seen.recordedAtIso);
  } catch {
    // A failing journal read never fails the wait: the sighting is now, capped below.
  }
  if (Number.isFinite(seenMs)) {
    return seenMs;
  }
  const nowMs = Date.parse(nowIso);
  const capMs = Date.parse(latest.updatedAtIso) + DEFAULT_DISPATCH_STAGGER_MS;
  if (!Number.isFinite(nowMs) || !Number.isFinite(capMs)) {
    return null;
  }
  return Math.min(nowMs, capMs);
}

/** True for this lane's dispatch stagger wait entry of the given kind (undated or not). */
function isStaggerWaitEntry(
  entry: { readonly action: string; readonly detail: string | null },
  undated: boolean,
): boolean {
  if (entry.action !== 'dispatch' || entry.detail === null || !entry.detail.startsWith(STAGGER_WAIT_PREFIX)) {
    return false;
  }
  return entry.detail.endsWith(UNDATED_WAIT_SUFFIX) === undated;
}

/**
 * CO13: journal one wait reason per attempt and kind (a dated wait, a wait on
 * an undated start), naming the endpoint and the retry delay in ids and codes
 * only. The undated kind's recorded time is what bounds that wait (see
 * `endpointStartSeedOf`). The `refused` status is deliberate: a non-`refused`
 * `dispatch` entry makes `dispatchEverJournalled` true, and that would make the
 * reconcile path believe a runner was contacted. A failing read or append must
 * never fail the wait: catch it, ignore it and let the wait stand.
 */
async function journalDispatchStaggerWait(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
  wait: { readonly endpointKey: string; readonly retryAfterMs: number; readonly undated: boolean },
): Promise<void> {
  const journal = ctx.deps.executionJournal;
  if (journal.appendJournalEntry === undefined) {
    return;
  }
  try {
    const prior = await journal.listJournalEntriesForAttempt(latest.id);
    if (prior.some((entry) => isStaggerWaitEntry(entry, wait.undated))) {
      return;
    }
    await journal.appendJournalEntry({
      id: `${latest.id}:dispatch:${prior.length + 1}`,
      attemptId: latest.id,
      workOrderId: record.workOrderId,
      action: 'dispatch',
      baseCommit: latest.baseCommit,
      recordedAtIso: request.nowIso,
      status: 'refused',
      sessionId: null,
      detail: `${STAGGER_WAIT_PREFIX} endpoint ${wait.endpointKey}, retry after ${wait.retryAfterMs} ms${
        wait.undated ? UNDATED_WAIT_SUFFIX : ''
      }`,
    });
  } catch {
    // The wait stands even when the journal read or append fails; the reason
    // is then only in the conductor pass trace.
  }
}

/** A fix attempt's refused fix seat: journal the fixed refusal, then park. */
async function refusedSeatResult(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  facts: LaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
  fixSeat: Extract<FixSeatForDispatch, { kind: 'refused' }>,
): Promise<AdvanceLaneRunResult> {
  const resultRefusal = await appendRunResult(
    ctx, request, decision.key, 'refused', 'dispatch-refused', fixSeat.detail,
  );
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return performPark(ctx, record, 'step-refused', 'dispatch', facts.state, request);
}

/** Dispatch inputs the attempt cannot name: journal the refusal, then park. */
async function unreadableInputsPark(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  facts: LaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const resultRefusal = await appendRunResult(ctx, request, decision.key, 'refused', 'dispatch-inputs-unreadable');
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return performPark(ctx, record, 'step-refused', 'dispatch', facts.state, request);
}

/**
 * An attempt whose dispatch never started and whose reconcile cancel has not
 * landed is cancelled here instead of re-sending the one-way key (GB3, KF-10).
 */
async function cancelNotStartedAttempt(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  facts: LaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
  nowIso: string,
): Promise<AdvanceLaneRunResult | null> {
  if (facts.attempt !== null && facts.attempt.dispatchResult === 'not-started') {
    const cancel = ctx.deps.cancelPreparedAttempt;
    if (cancel === undefined) {
      return { outcome: 'not-wired', step: decision.step };
    }
    // GB3: an attempt with an incomplete worktree recovery (a durable recovery
    // intent without its completing journal entry) must not cancel-and-advance
    // here: the preserve/take-out/cancel side effects may be unfinished. Park, and
    // the run stays parked until recovery is durably complete or an owner acts.
    if (await hasIncompleteWorktreeRecovery(ctx, latest.id)) {
      return performPark(ctx, record, 'step-refused', 'dispatch', facts.state, request);
    }
    await cancel.cancelPreparedAttempt({ attemptId: latest.id, nowIso });
    return { outcome: 'waiting', reason: 'dispatch-pending' };
  }
  return null;
}

/**
 * Raise the record's round and the seat's cursor before dispatch, unless the
 * decision already matches what the record holds.
 */
async function raiseRoundAndCursor(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  facts: LaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
  latestAttemptIsFix: boolean,
): Promise<{ record: LaneRunRecord; refusal: AdvanceLaneRunResult | null }> {
  // A resumed run's round 0 runs on the fix chain, so its cursor is `fix`; the
  // first-pass cursor it never set stays null.
  const role = decision.round === 0 && record.cursors['first-pass'] === null && latestAttemptIsFix
    ? 'fix' as const
    : implementerRoleFor(decision.round, facts.state);
  const roundRaised = decision.round > record.round;
  // R7b2a: the escalation payload is spent once its attempt dispatches, so it is cleared here (even
  // when the round and cursor already match) and a later re-park can never carry it forward.
  const escalationSpent = record.seatEscalation != null;
  if (roundRaised || record.cursors[role] !== decision.seatIndex || escalationSpent) {
    const cursors: LaneRunCursorsRecord =
      role === 'first-pass'
        ? { ...record.cursors, 'first-pass': decision.seatIndex }
        : { ...record.cursors, fix: decision.seatIndex };
    const saved = await saveOrRefuse(ctx,
      {
        ...record,
        round: roundRaised ? decision.round : record.round,
        cursors,
        revision: record.revision + 1,
        ...(escalationSpent ? { seatEscalation: null } : {}),
      },
      request,
    );
    if (!saved.ok) {
      // The pending intent is reconciled by K4-7 as never started; the
      // dispatch is never called on a refused save.
      return { record, refusal: { outcome: 'refused', reason: saved.reason } };
    }
    // Later writes in this advance (a park) must chain on the saved revision.
    return { record: saved.record ?? record, refusal: null };
  }
  return { record, refusal: null };
}

/** A started, blocked or unknown dispatch journals its completed result, then conducts. */
async function dispatchedOutcomeResult(
  ctx: AdvanceStepContext,
  facts: LaneRunFacts,
  decision: Extract<LaneRunDecision, { kind: 'act' }>,
  request: AdvanceLaneRunRequest,
  dispatched: Extract<DispatchAttemptResult, { outcome: 'started' | 'blocked' | 'unknown' }>,
): Promise<AdvanceLaneRunResult> {
  const reasonCode = dispatchOutcomeReasonCode(dispatched.outcome);
  const resultRefusal = await appendRunResult(ctx, request, decision.key, 'completed', reasonCode);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  const conductRefusal = await conductDispatching(ctx, facts.state, request);
  if (conductRefusal !== null) {
    return refusedResult(conductRefusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: 'completed', reasonCode };
}

/**
 * GB3a/GB3c, SN1, CB3: a fix dispatch or a round-0 pivot dispatch carries the
 * handed-over worktree as-is, so the next seat's uncommitted work is accepted
 * instead of refused again. A fix attempt hands over when a prior dirty-worktree
 * refusal OR a `stop-timeout` left the worktree dirty: the killed seat's state
 * is accepted as-is. A round-0 pivot seat (an initial attempt prepared after an
 * earlier seat failed) hands its worktree over on its first dispatch, because
 * the worktree may already hold the pivot's handed-over work before any
 * dispatch of its own has been refused.
 */
export async function dirtyHandoverRequested(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  record: LaneRunRecord,
): Promise<boolean> {
  if (latest.kind === 'initial' && latest.priorAttemptId !== null) {
    return true;
  }
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  return (handsOverDirtyWorktree(latest) && lastDispatchLeftDirtyWorktree(entries, record.runId)) ||
    (latest.kind === 'fix' && lastStopLeftTimedOutSeat(entries, record.runId));
}

/** The fix seats the run cannot express, for a run that has not escalated. */
async function inexpressibleBarOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  record: LaneRunRecord,
): Promise<readonly string[]> {
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  if (laneRunSeatEscalated(entries, record.runId)) {
    return [];
  }
  const attempts = await runAttemptsOf(ctx, record, latest);
  const plan = runSeatPlanOf(attempts);
  if (plan === null) {
    return [];
  }
  return inexpressibleFixSeatIdsOf(
    plan,
    attempts,
    (attempt) => readVerifiedFrozenManifest(attempt, ctx.deps.artifactPort, ctx.deps.computeDigest),
    ctx.deps.isProxy,
  );
}

/** The run's attempts in record order, with `latest` in its own place. */
function runAttemptsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
): Promise<readonly (AttemptRecord | null)[]> {
  return Promise.all(
    record.attemptIds.map((id) => (id === latest.id ? Promise.resolve(latest) : ctx.deps.attemptRepo.findAttemptById(id))),
  );
}

/** The seats the next-seat walk of this failed turn may not pick. */
async function nextSeatBar(ctx: AdvanceStepContext, latest: AttemptRecord, record: LaneRunRecord): Promise<readonly string[]> {
  const role = latest.seatSelection?.role === 'fix' ? 'fix' : 'implementer';
  try {
    const bar = ctx.deps.freeSeatBar === undefined ? [] : await ctx.deps.freeSeatBar(record.workOrderId, role);
    return role === 'fix' ? [...bar, ...(await inexpressibleBarOf(ctx, latest, record))] : bar;
  } catch (error) {
    if (!(error instanceof SeatBarUnreadableError)) {
      throw error;
    }
    // The refusal still has to be recorded: with the bar unknown, no next seat is given.
    const plan = SeatPlan.create(latest.seatPlan).value;
    return plan?.getSeats(role === 'fix' ? 'fix' : 'first-pass').map((seat) => seat.id) ?? [];
  }
}

/** The refusals that say the seat itself cannot run; the others concern the worktree, the work order or the run. */
const SEAT_CANNOT_RUN_DETAILS: ReadonlySet<string> = new Set(['runner-unavailable', 'capabilities-missing']);

/**
 * The seat-advance token of a start refused because the seat cannot run, after the prepared attempt is
 * cancelled; null (the run parks as before) when the refusal is of another kind, no other seat is allowed,
 * or the cancel does not land.
 */
async function rollOverRefusedSeat(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  request: AdvanceLaneRunRequest,
  reason: string,
): Promise<string | null> {
  if (!SEAT_CANNOT_RUN_DETAILS.has(dispatchRefusalDetail(reason))) {
    return null;
  }
  const tried = latest.seatSelection?.role === 'fix' ? await triedFixSeatsOf(ctx, record, latest) : [];
  const detail = seatAdvanceDetail(
    ctx,
    latest,
    'runner-unavailable',
    await nextSeatBar(ctx, latest, record),
    await restingSeatIdsOf(ctx),
    tried,
  );
  if (detail === null || detail.endsWith('-none') || !(await handOverDirtyWorktree(ctx, latest, request))) {
    return null;
  }
  return detail;
}

/** The fix seats the run's current round has already tried. */
async function triedFixSeatsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
): Promise<readonly number[]> {
  const entries = await ctx.deps.runJournal.listForRun(record.runId);
  const attempts = await Promise.all(
    record.attemptIds.map((id) => (id === latest.id ? Promise.resolve(latest) : ctx.deps.attemptRepo.findAttemptById(id))),
  );
  return fixRoundSpentOf(attempts, entries, record.runId, record.round).triedSeatIndexes;
}

/**
 * KF-16, G11a: a runner refusal is the provider-outcome boundary — the
 * failure's one move (the next seat, or that no seat is allowed) is recorded
 * on THIS key's final result, so replay of the spent key cannot select or
 * record a second move. Any other refusal carries no advance detail.
 */
async function refusedAdvanceDetailOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  stored: AttemptRecord | null,
  reasonCode: 'runner-refused' | 'dispatch-refused',
  record: LaneRunRecord,
  round: number,
): Promise<string | null> {
  if (reasonCode === 'runner-refused') {
    const freeSeatBar = await nextSeatBar(ctx, latest, record);
    // CB53: a fix round tries each seat at most once; the walk skips every seat the round already tried.
    let tried: readonly number[] = [];
    if (latest.seatSelection?.role === 'fix') {
      const entries = await ctx.deps.runJournal.listForRun(record.runId);
      const attempts = await Promise.all(
        record.attemptIds.map((id) => (id === latest.id ? Promise.resolve(stored ?? latest) : ctx.deps.attemptRepo.findAttemptById(id))),
      );
      tried = fixRoundSpentOf(attempts, entries, record.runId, round).triedSeatIndexes;
    }
    return seatAdvanceDetail(ctx, latest, stored?.stopReason, freeSeatBar, await restingSeatIdsOf(ctx), tried);
  }
  return null;
}

/** The seats over their daily request budget; absent or failing reads rest none. */
async function restingSeatIdsOf(ctx: AdvanceStepContext): Promise<readonly string[]> {
  const resolver = ctx.deps.budgetResting;
  if (resolver === undefined) {
    return [];
  }
  try {
    const resting = await resolver();
    return Array.isArray(resting) ? resting : [];
  } catch {
    return [];
  }
}

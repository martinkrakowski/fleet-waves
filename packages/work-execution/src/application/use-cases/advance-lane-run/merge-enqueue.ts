/**
 * KS7b: the conducted run's merge hand-off. `act merge-enqueue` replaces the one-way
 * `act merge`: it enqueues the run's PR head on the daemon's merge queue (`EnqueueMergePort`)
 * and waits there. One run-journal key per round and head
 * `<runId>/r<round>/merge-enqueue@<head12>`; the intent's minted id is the queue entry id, so a
 * crash between the intent and the enqueue is recovered by the reconcile, which enqueues the
 * same entry id again (the queue answers a duplicate with the first entry). The step is
 * two-way: a queued entry appends no result and the run waits; the reconcile reads the entry
 * through `MergeQueueRepositoryPort.listMergeEntries` on every advance and journals only a final answer (merged,
 * dropped, held). An unreadable, absent-after-retry or unrecognised queue state is a wait,
 * never a merge. Only reason tokens from closed sets are journalled; the queue's free text,
 * paths and ids are never echoed.
 */

import { sameRepositoryRef } from '@fleet/shared';

import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { MergeQueueEnqueueCommand } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import { head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import { matchLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { ciWaitLimitReached } from '../../../domain/lane-run-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import { MERGE_DROP_REASONS } from '../../../domain/merge-queue-records.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunIntent, appendRunResult, intentMintedIdOf, performPark, refusedResult } from './step-context.js';

type ActDecision = Extract<LaneRunDecision, { kind: 'act' }>;
type ReconcileDecision = Extract<LaneRunDecision, { kind: 'reconcile' }>;

const HEX_40_PATTERN = /^[0-9a-f]{40}$/;
/** How long one queue call may take, from the advance's own clock. */
const QUEUE_CALL_BUDGET_MS = 60_000;
/** The only refusal tokens the journal takes from the enqueue port. */
const ENQUEUE_REFUSAL_TOKENS: readonly string[] = [
  'invalid-head', 'invalid-repository', 'invalid-entry-id', 'invalid-tier', 'invalid-enqueued-at', 'invalid-deadline',
];

const WAIT: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'merge-train' };
const WAIT_INCONSISTENT: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'facts-inconsistent' };

/** What the step needs of one queue entry; everything else is ignored. */
export interface QueueEntryView {
  readonly entryId: string;
  readonly state: string;
  readonly reason: string | null;
  readonly supersedes: string | null;
  readonly headOid: string;
  readonly runId: string | null;
  /** True when the entry names the repository exactly as the run does (digest-exact), not under an alias name. */
  readonly underRunName: boolean;
}

const TERMINAL_STATES: readonly string[] = ['merged', 'dropped', 'superseded'];

/** The entry fields this step reads, or null for an entry of the wrong shape. Never throws. */
function viewOfEntry(raw: unknown, repository: { readonly owner: string; readonly repo: string }, pullRequest: number): QueueEntryView | null {
  try {
    if (typeof raw !== 'object' || raw === null) {
      return null;
    }
    const entry = raw as Record<string, unknown>;
    const repo = entry.repository as Record<string, unknown> | null | undefined;
    if (
      typeof repo !== 'object' || repo === null ||
      !sameRepositoryRef(repo, repository) ||
      entry.pullRequest !== pullRequest ||
      typeof entry.entryId !== 'string' || typeof entry.state !== 'string' ||
      typeof entry.headOid !== 'string' ||
      (entry.reason !== null && typeof entry.reason !== 'string') ||
      (entry.supersedes !== null && typeof entry.supersedes !== 'string') ||
      (entry.runId !== null && typeof entry.runId !== 'string')
    ) {
      return null;
    }
    return {
      entryId: entry.entryId,
      state: entry.state,
      reason: entry.reason as string | null,
      supersedes: entry.supersedes as string | null,
      headOid: entry.headOid,
      runId: entry.runId as string | null,
      underRunName: repo.owner === repository.owner && repo.repo === repository.repo,
    };
  } catch {
    return null;
  }
}

/**
 * True when a raw entry is readably for another repository or pull request. An entry that cannot
 * be read far enough to tell is not. Never throws.
 */
function isForeignEntry(raw: unknown, repository: { readonly owner: string; readonly repo: string }, pullRequest: number): boolean {
  try {
    if (typeof raw !== 'object' || raw === null) {
      return false;
    }
    const entry = raw as Record<string, unknown>;
    const repo = entry.repository as Record<string, unknown> | null | undefined;
    if (typeof repo !== 'object' || repo === null) {
      return false;
    }
    const owner = repo.owner;
    const name = repo.repo;
    const number = entry.pullRequest;
    if (typeof owner !== 'string' || typeof name !== 'string' || typeof number !== 'number') {
      return false;
    }
    return owner !== repository.owner || name !== repository.repo || number !== pullRequest;
  } catch {
    return false;
  }
}

/**
 * The run's own-name entry: the one the intent minted (at this head, enqueued by this run), else
 * the live own-name entry at the run's head (a duplicate someone else enqueued), then followed
 * along its `supersedes` successors to the tip, own-name rows only. Null when the queue holds
 * neither. Total; the walk is bounded and cycle-safe.
 */
function tipOfRunEntry(views: readonly QueueEntryView[], mintedId: string | null, headSha: string, runId: string): QueueEntryView | null {
  // The minted entry counts only when it is this run's own at this head: a row that carries the id but
  // another head or run, or the run's repository under another name, is stale or other and is never followed.
  let current: QueueEntryView | undefined =
    views.find((view) => view.underRunName && view.entryId === mintedId && view.headOid === headSha && view.runId === runId) ??
    views.find((view) => view.underRunName && view.headOid === headSha && !TERMINAL_STATES.includes(view.state));
  if (current === undefined) {
    return null;
  }
  const seen = new Set<string>([current.entryId]);
  for (let step = 0; step < views.length; step += 1) {
    const from: QueueEntryView = current;
    const next = views.find((view) => view.underRunName && view.supersedes === from.entryId && !seen.has(view.entryId));
    if (next === undefined) {
      break;
    }
    seen.add(next.entryId);
    current = next;
  }
  return current;
}

/** Which queue entry the run's hand-off counts: its own, an other-name entry's final answer, an other-name live entry, or none. */
export type MergeEntryChoice =
  | { readonly kind: 'own'; readonly tip: QueueEntryView }
  | { readonly kind: 'other-merged' }
  | { readonly kind: 'other-live' }
  | { readonly kind: 'none' };

/**
 * Pure: which entry of the run's pull request and head decides the hand-off. An own-name entry
 * (minted or live, followed to its tip along own-name chains only) always wins and other-name
 * entries are ignored beside it. Under `ownNameOnly` (a force stop) only own-name entries count
 * and everything else reads as none. Otherwise, among the other-name entries at the head: a
 * merged one is the queue's final answer, a live one parks the run visibly, and only terminal
 * dropped or superseded ones leave the hand-off to the run's own enqueue. Other-name entries are
 * never followed along `supersedes`, and an other-name entry is other even when it carries the
 * minted id or the run's id. Never throws.
 */
export function chooseRunEntry(
  views: readonly QueueEntryView[],
  mintedId: string | null,
  headSha: string,
  runId: string,
  ownNameOnly: boolean,
): MergeEntryChoice {
  const tip = tipOfRunEntry(views, mintedId, headSha, runId);
  if (tip !== null) {
    return { kind: 'own', tip };
  }
  if (ownNameOnly) {
    return { kind: 'none' };
  }
  const others = views.filter((view) => !view.underRunName && view.headOid === headSha);
  if (others.some((view) => view.state === 'merged')) {
    return { kind: 'other-merged' };
  }
  return others.some((view) => !TERMINAL_STATES.includes(view.state))
    ? { kind: 'other-live' }
    : { kind: 'none' };
}

/** The queue's final answer as a journal result, or null while the entry is still the queue's to work. */
function finalAnswerOf(tip: QueueEntryView): {
  readonly reasonCode: LaneRunResultReasonCode;
  readonly detail: string | null;
} | null {
  if (tip.state === 'merged') {
    return { reasonCode: 'merged', detail: null };
  }
  if (tip.state === 'dropped') {
    const reason = tip.reason;
    const known = reason !== null && (MERGE_DROP_REASONS as readonly string[]).includes(reason);
    return { reasonCode: 'merge-dropped', detail: known ? reason : 'unknown' };
  }
  if (tip.state === 'parked' && tip.reason === 'veto-hold') {
    return { reasonCode: 'merge-held', detail: 'veto-hold' };
  }
  return null;
}

/**
 * CB25: the head's required checks failed conclusively (`CiStatePort`, head-verified against the
 * PR's current head) while the run sits in `merging`. A queue park for checks alone is a backoff
 * retry and never reaches here. A live entry is dropped FIRST and the drop must be confirmed (an
 * unwired port, a throw or any other answer keeps the run waiting, so a red head's entry is never
 * left live behind a journalled drop); then the checks drop is journalled. A crash or journal
 * refusal between the two leaves an `operator-dropped` entry, which the next reconcile reads under
 * red CI as this same checks drop, so recovery still gets the fix round. A merging entry is the
 * queue's: it waits.
 */
async function settleRedChecks(
  ctx: AdvanceStepContext,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
  tip: QueueEntryView | null,
  deadlineIso: string,
): Promise<AdvanceLaneRunResult> {
  if (tip !== null && tip.state === 'merging') {
    return WAIT;
  }
  if (tip !== null && !TERMINAL_STATES.includes(tip.state)) {
    const mergeQueue = ctx.deps.mergeQueue;
    if (typeof mergeQueue?.dropMergeEntry !== 'function') {
      return WAIT;
    }
    try {
      const answer = await mergeQueue.dropMergeEntry({ entryId: tip.entryId, deadlineIso });
      if (answer.outcome !== 'dropped') {
        return WAIT;
      }
    } catch {
      return WAIT;
    }
  }
  return appendFinal(ctx, request, decision, 'completed', 'merge-dropped', 'checks');
}

async function appendFinal(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  decision: ActDecision | ReconcileDecision,
  outcome: 'completed' | 'refused' | 'overtaken' | 'ambiguous',
  reasonCode: LaneRunResultReasonCode,
  detail: string | null,
): Promise<AdvanceLaneRunResult> {
  const refusal = await appendRunResult(ctx, request, decision.key, outcome, reasonCode, detail);
  if (refusal !== null) {
    return refusedResult(refusal);
  }
  return { outcome: 'acted', step: decision.step, key: decision.key, result: outcome, reasonCode, detail };
}

/** The deadline of a queue call, from the advance clock; null when that clock does not parse. */
function deadlineOf(nowIso: string): string | null {
  const now = Date.parse(nowIso);
  return Number.isFinite(now) ? new Date(now + QUEUE_CALL_BUDGET_MS).toISOString() : null;
}

interface EnqueueInputs {
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly pullRequest: number;
  readonly headSha: string;
  readonly deadlineIso: string;
}

/** What the step reads of the run before it touches the queue; a wait result when a fact is missing. */
function inputsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
  head12: string | null,
): EnqueueInputs | AdvanceLaneRunResult {
  const latest = gathered.latestAttempt;
  const repository = ctx.deps.forgeRepository;
  if (latest === null || latest.artifacts === null || repository === undefined || record.prNumber === null) {
    return WAIT_INCONSISTENT;
  }
  const headSha = latest.artifacts.headCommit;
  if (!HEX_40_PATTERN.test(headSha) || head12Of(headSha) !== head12) {
    return WAIT_INCONSISTENT;
  }
  const deadlineIso = deadlineOf(request.nowIso);
  if (deadlineIso === null) {
    return WAIT_INCONSISTENT;
  }
  return { repository, pullRequest: record.prNumber, headSha, deadlineIso };
}

function isInputs(value: EnqueueInputs | AdvanceLaneRunResult): value is EnqueueInputs {
  return 'headSha' in value;
}

/**
 * Decode the raw queue list into views. Rows of other repositories or pull requests are skipped;
 * a row that cannot be read far enough to tell is skipped too, except under `strict` (a force
 * stop or a held stop), where it answers the wait instead. Null answers the wait. Never throws.
 */
function viewsOfList(
  rawEntries: readonly unknown[],
  repository: { readonly owner: string; readonly repo: string },
  pullRequest: number,
  strict: boolean,
): readonly QueueEntryView[] | null {
  const views: QueueEntryView[] = [];
  for (const raw of rawEntries) {
    const view = viewOfEntry(raw, repository, pullRequest);
    if (view !== null) {
      views.push(view);
    } else if (strict && !isForeignEntry(raw, repository, pullRequest)) {
      return null;
    }
  }
  return views;
}

/**
 * Enqueue the run's head under the minted entry id and report the result: a refusal is a final
 * refused result; a created, duplicate or superseding answer, a throw or an answer of any other
 * shape leaves the intent open (the queue holds the entry, or the reconcile asks again).
 * Only a pull request read on the run's base branch is enqueued: another base is refused, a
 * base the read does not name is ambiguous, and without a read the run waits. A `merging` run
 * whose intent is older than the wait limit parks instead; the intent stays open, so a resumed
 * run enqueues once the pull request can be read.
 */
async function enqueueEntry(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  decision: ActDecision | ReconcileDecision,
  request: AdvanceLaneRunRequest,
  inputs: EnqueueInputs,
  entryId: string,
  { pr, state }: GatheredLaneRunFacts['facts'],
): Promise<AdvanceLaneRunResult> {
  const enqueueMerge = ctx.deps.enqueueMerge;
  if (enqueueMerge === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  if (pr === null) {
    const intent = (await ctx.deps.runJournal.listForKey(decision.key)).find((entry) => entry.kind === 'intent');
    return state === 'merging' && ciWaitLimitReached(intent?.recordedAtIso, Date.parse(request.nowIso))
      ? performPark(ctx, record, 'ambiguous', decision.step, state, request)
      : WAIT;
  }
  const base = matchLaneRunBaseBranch(record, pr.baseRef);
  if (base === 'unreadable') {
    return appendFinal(ctx, request, decision, 'ambiguous', 'forge-ambiguous', null);
  }
  if (base === 'other-base') {
    return appendFinal(ctx, request, decision, 'refused', 'merge-enqueue-refused', 'other-base');
  }
  const command: MergeQueueEnqueueCommand = {
    repository: inputs.repository,
    pullRequest: inputs.pullRequest,
    headOid: inputs.headSha,
    tier: record.tier,
    enqueuedBy: 'conductor',
    runId: record.runId,
    entryId,
    successorEntryId: ctx.deps.newUlid(),
    enqueuedAtIso: request.nowIso,
    deadlineIso: inputs.deadlineIso,
  };
  let answer: Awaited<ReturnType<typeof enqueueMerge.enqueue>>;
  try {
    answer = await enqueueMerge.enqueue(command);
  } catch {
    return WAIT;
  }
  let refusalToken: string | null = null;
  try {
    if (typeof answer === 'object' && answer !== null && answer.outcome === 'refused') {
      // Transient waits (never a final result): a lifted halt and a full queue
      // both leave the intent open, so they are mapped before the terminal
      // refusal tokens and never journalled through `appendFinal`.
      if (answer.reason === 'halted' || answer.reason === 'queue-full') {
        return WAIT;
      }
      refusalToken = typeof answer.reason === 'string' && ENQUEUE_REFUSAL_TOKENS.includes(answer.reason) ? answer.reason : 'unknown';
    }
  } catch {
    return WAIT;
  }
  if (refusalToken !== null) {
    return appendFinal(ctx, request, decision, 'refused', 'merge-enqueue-refused', refusalToken);
  }
  return WAIT;
}

/**
 * The `act merge-enqueue` step: one keyed intent whose minted id is the queue entry id, then
 * the enqueue. An open intent is the reconcile's, so an intent found here is settled: its spent
 * key is never written again and the run parks. Before its own enqueue the step reads the queue
 * once: an other-name entry of its pull request and head is never written beside (merged ends
 * the run merged, live parks it visibly, terminal frees the own enqueue).
 */
export async function performMergeEnqueue(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ActDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  if (ctx.deps.enqueueMerge === undefined || ctx.deps.mergeQueue === undefined || ctx.deps.forgeRepository === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const inputs = inputsOf(ctx, record, gathered, request, decision.head12);
  if (!isInputs(inputs)) {
    return inputs;
  }
  const entries = await ctx.deps.runJournal.listForKey(decision.key);
  if (entries.some((entry) => entry.kind === 'intent')) {
    return performPark(ctx, record, 'step-refused', decision.step, gathered.facts.state, request);
  }
  const entryId = ctx.deps.newUlid();
  const intentRefusal = await appendRunIntent(ctx, request, decision.key, entryId);
  if (intentRefusal !== null) {
    return refusedResult(intentRefusal);
  }
  // CB25: head-verified red CI at the PR's current head: never enqueue the red head; journal the
  // checks drop under the same intent, which the decider answers with a fix round or a park.
  const prHead = gathered.facts.pr?.headSha;
  if (gathered.facts.state === 'merging' && gathered.facts.ci === 'failed' && prHead !== undefined && prHead === inputs.headSha) {
    return appendFinal(ctx, request, decision, 'completed', 'merge-dropped', 'checks');
  }
  // Before its own enqueue the run reads the queue once: an entry of its pull request and head
  // under another name of the repository decides first, and the run never writes beside it.
  let rawEntries: unknown;
  try {
    rawEntries = await ctx.deps.mergeQueue.listMergeEntries({ repository: inputs.repository, deadlineIso: inputs.deadlineIso });
  } catch {
    return WAIT;
  }
  if (!Array.isArray(rawEntries)) {
    return WAIT;
  }
  const views = viewsOfList(rawEntries, inputs.repository, inputs.pullRequest, false);
  if (views === null) {
    return WAIT;
  }
  const choice = chooseRunEntry(views, entryId, inputs.headSha, record.runId, false);
  if (choice.kind === 'other-merged') {
    return appendFinal(ctx, request, decision, 'completed', 'merged', null);
  }
  if (choice.kind === 'other-live') {
    return gathered.facts.state === 'merging'
      ? performPark(ctx, record, 'ambiguous', decision.step, gathered.facts.state, request)
      : WAIT;
  }
  return enqueueEntry(ctx, record, decision, request, inputs, entryId, gathered.facts);
}

/**
 * Settle the intent of a force-stopped run. A merged or dropped answer is still journalled; a live
 * entry is dropped before the intent closes as overtaken; an absent or superseded one is never
 * enqueued again. A merging entry, an unwired drop, a refusal and a throw wait.
 */
async function settleForceStop(
  ctx: AdvanceStepContext,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
  tip: QueueEntryView | null,
  deadlineIso: string,
): Promise<AdvanceLaneRunResult> {
  if (tip !== null && (tip.state === 'merged' || tip.state === 'dropped')) {
    const final = finalAnswerOf(tip);
    return final === null ? WAIT : appendFinal(ctx, request, decision, 'completed', final.reasonCode, final.detail);
  }
  if (tip !== null && tip.state !== 'superseded') {
    const mergeQueue = ctx.deps.mergeQueue;
    if (tip.state === 'merging' || mergeQueue?.dropMergeEntry === undefined) {
      return WAIT;
    }
    try {
      const answer = await mergeQueue.dropMergeEntry({ entryId: tip.entryId, deadlineIso });
      if (answer.outcome !== 'dropped') {
        return WAIT;
      }
    } catch {
      return WAIT;
    }
  }
  return appendFinal(ctx, request, decision, 'overtaken', 'merge-overtaken', null);
}

/** The minted id of the last `merge-enqueue` intent of one round and head; null when there is none. */
async function lastMergeEnqueueMintedIdOf(
  ctx: AdvanceStepContext,
  runId: string,
  round: number,
  head12: string | null,
): Promise<string | null> {
  const entries = await ctx.deps.runJournal.listForRun(runId);
  let key: string | null = null;
  let mintedId: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed?.kind === 'merge-enqueue' && parsed.round === round && parsed.head12 === head12) {
      key = entry.key;
      mintedId = entry.mintedId;
    }
  }
  if (key === null) {
    return null;
  }
  // The hand-off's own key is read as well, so an unreadable journal waits here instead of
  // stopping the run.
  await ctx.deps.runJournal.listForKey(key);
  return mintedId;
}

/**
 * A force stop after the intent closed as held: the run's parked entry is dropped before the run
 * stops, so the queue never keeps an entry of a stopped run. Null lets the stop proceed (nothing
 * live to drop, or the drop answered); a result is returned instead of the stop. Waits on a
 * merging or merged entry, an unreadable queue, an unreadable journal, a refused drop, and when
 * the drop is not wired.
 * Only the run's own entry of its last hand-off is dropped, never a live duplicate another actor enqueued.
 */
export async function dropHeldMergeEntryForForceStop(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const mergeQueue = ctx.deps.mergeQueue;
  if (mergeQueue === undefined || ctx.deps.forgeRepository === undefined || typeof mergeQueue.dropMergeEntry !== 'function') {
    return WAIT;
  }
  if (gathered.facts.halted !== false) {
    return WAIT; // a queue write waits while the conductor is halted
  }
  const inputs = inputsOf(ctx, record, gathered, request, gathered.facts.head12);
  if (!isInputs(inputs)) {
    return inputs;
  }
  let mintedId: string | null;
  try {
    mintedId = await lastMergeEnqueueMintedIdOf(ctx, record.runId, record.round, gathered.facts.head12);
  } catch {
    return WAIT; // an unreadable journal waits, as an unreadable queue does
  }
  if (mintedId === null) {
    return WAIT_INCONSISTENT;
  }
  let rawEntries: unknown;
  try {
    rawEntries = await mergeQueue.listMergeEntries({ repository: inputs.repository, deadlineIso: inputs.deadlineIso });
  } catch {
    return WAIT;
  }
  if (!Array.isArray(rawEntries)) {
    return WAIT;
  }
  // A force stop settles own-name entries only: an entry under another name of the repository
  // is never dropped or waited for here.
  const views = viewsOfList(rawEntries, inputs.repository, inputs.pullRequest, true);
  if (views === null) {
    return WAIT;
  }
  const choice = chooseRunEntry(views, mintedId, inputs.headSha, record.runId, true);
  const tip = choice.kind === 'own' ? choice.tip : null;
  if (tip === null || tip.state === 'dropped' || tip.state === 'superseded' || tip.runId !== record.runId) {
    return null;
  }
  if (tip.state === 'merged' || tip.state === 'merging') {
    return WAIT;
  }
  try {
    const answer = await mergeQueue.dropMergeEntry({ entryId: tip.entryId, deadlineIso: inputs.deadlineIso });
    return answer.outcome === 'dropped' ? null : WAIT;
  } catch {
    return WAIT;
  }
}

/**
 * The merge-enqueue reconcile: an open intent is settled by reading the queue, never by
 * starting over. A moved head or round is `overtaken`. The entry is found by the minted id (or
 * by the live entry at the head) and followed to its tip: merged, dropped and veto-hold are
 * journalled as the final answer; every other state, an unreadable queue and an unrecognised
 * answer wait. An entry the queue does not hold is enqueued again under the same id. An entry
 * of the run's pull request and head under another name of the repository is never followed,
 * dropped or changed: a merged one ends the run merged, a live one parks the run visibly
 * (red checks journal the run's own checks drop), and only a terminal one frees the run to
 * enqueue under its own name. Under a force stop without a halt, own-name entries alone are
 * settled by `settleForceStop`, and an entry that cannot be read waits.
 */
export async function reconcileMergeEnqueue(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  const parsed = parseLaneRunKey(decision.key);
  if (
    parsed === null || parsed.kind !== 'merge-enqueue' ||
    parsed.head12 !== gathered.facts.head12 || parsed.round !== record.round
  ) {
    return appendFinal(ctx, request, decision, 'overtaken', 'merge-overtaken', null);
  }
  if (ctx.deps.enqueueMerge === undefined || ctx.deps.mergeQueue === undefined || ctx.deps.forgeRepository === undefined) {
    return { outcome: 'not-wired', step: decision.step };
  }
  const inputs = inputsOf(ctx, record, gathered, request, parsed.head12);
  if (!isInputs(inputs)) {
    return inputs;
  }
  const mintedId = await intentMintedIdOf(ctx, decision.key);
  if (mintedId === null) {
    return appendFinal(ctx, request, decision, 'refused', 'merge-enqueue-refused', 'invalid-entry-id');
  }
  let rawEntries: unknown;
  try {
    rawEntries = await ctx.deps.mergeQueue.listMergeEntries({ repository: inputs.repository, deadlineIso: inputs.deadlineIso });
  } catch {
    return WAIT;
  }
  if (!Array.isArray(rawEntries)) {
    return WAIT;
  }
  const forceStop = gathered.facts.stopMode === 'force' && gathered.facts.halted === false;
  const views = viewsOfList(rawEntries, inputs.repository, inputs.pullRequest, forceStop);
  if (views === null) {
    return WAIT;
  }
  // A force stop settles own-name entries only; every other-name entry is ignored and left alone.
  const choice = chooseRunEntry(views, mintedId, inputs.headSha, record.runId, forceStop);
  if (forceStop) {
    return settleForceStop(ctx, decision, request, choice.kind === 'own' ? choice.tip : null, inputs.deadlineIso);
  }
  // The CI fact is read at the lane head; it counts as red only while the PR's current head is that head.
  const prHead = gathered.facts.pr?.headSha;
  const redChecks =
    gathered.facts.state === 'merging' && gathered.facts.ci === 'failed' &&
    prHead !== undefined && prHead === inputs.headSha;
  if (choice.kind === 'other-merged') {
    return appendFinal(ctx, request, decision, 'completed', 'merged', null);
  }
  if (choice.kind === 'other-live') {
    // The other-name entry is never dropped or changed: red checks journal the run's own checks
    // drop, and a live merging run parks visibly beside the entry instead of enqueueing again.
    if (redChecks) {
      return appendFinal(ctx, request, decision, 'completed', 'merge-dropped', 'checks');
    }
    return gathered.facts.state === 'merging'
      ? performPark(ctx, record, 'ambiguous', decision.step, gathered.facts.state, request)
      : WAIT;
  }
  const tip = choice.kind === 'own' ? choice.tip : null;
  if (tip === null) {
    if (redChecks) {
      return settleRedChecks(ctx, decision, request, null, inputs.deadlineIso);
    }
    return enqueueEntry(ctx, record, decision, request, inputs, mintedId, gathered.facts);
  }
  const final = finalAnswerOf(tip);
  if (redChecks && (final === null || (final.reasonCode === 'merge-dropped' && final.detail === 'operator-dropped'))) {
    return settleRedChecks(ctx, decision, request, tip, inputs.deadlineIso);
  }
  if (final === null) {
    return WAIT;
  }
  // CB25: an operator drop may be this run's own red-checks drop whose journal write did not land; while
  // CI or the PR cannot be read right now, wait rather than journal it as a stuck operator drop.
  if (
    final.reasonCode === 'merge-dropped' && final.detail === 'operator-dropped' &&
    gathered.facts.state === 'merging' && (gathered.facts.ci === 'unknown' || gathered.facts.pr === null)
  ) {
    return WAIT;
  }
  return appendFinal(ctx, request, decision, 'completed', final.reasonCode, final.detail);
}

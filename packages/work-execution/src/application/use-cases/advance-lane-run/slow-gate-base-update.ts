/**
 * The accept's base update. When the slow checks failed only in test files that fail on the base as well, the one
 * granted repeat moves the unit's commits onto the current `main` instead of running at the same head again. The
 * replayed head gets an attempt of its own and is collected, checked and reviewed like any other; nothing recorded
 * for the old head counts for it. Without the two dependencies the accept is unchanged.
 */

import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { RefreshFromMainResult, WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { BASE_REFRESH_REASON_CODE, decideBaseRefresh } from '../../../domain/base-refresh.js';
import { inheritedLaneFolder, laneFolderFormOf, parseSeatTool } from '../../../domain/execution-records.js';
import type { ActionJournalEntryRecord, AttemptRecord, AttemptRunnerRecord, CommandCompletionReceipt, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey, head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { askTheBase, waitIsOver } from './base-judgement.js';
import type { BaseJudgement } from './base-judgement.js';
import { conductedRunnerOf } from './conducted-host.js';
import { journalPreparedKey } from './fix-seat-key.js';
import { readFrozenBriefVerified } from './frozen-manifest.js';
import { briefRequestFromManifest } from './review-fix.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunResult, performEnter, performPark, refusedResult, saveOrRefuse } from './step-context.js';

/** One pass of the accept body under its open key. */
export interface AcceptPass {
  readonly ctx: AdvanceStepContext;
  readonly record: LaneRunRecord;
  readonly gathered: GatheredLaneRunFacts;
  readonly decision: Extract<LaneRunDecision, { kind: 'act' | 'reconcile' }>;
  readonly request: AdvanceLaneRunRequest;
  readonly key: string;
}

/** The files the latest real slow failure at the latest attempt's head names, or null when one may be missing. */
export type FailingFilesReader = (entries: readonly LaneRunJournalEntryRecord[]) => Promise<readonly string[] | null>;

/** The round, seat and head of the accept key a pass holds. */
export interface AcceptKeyPlace {
  readonly round: number;
  readonly seatIndex: number;
  readonly head12: string;
}

/** The place of a step key with a head, or null when the key is no step key or has no head. */
export function acceptPlaceOf(key: string): AcceptKeyPlace | null {
  const parsed = parseLaneRunKey(key);
  return parsed !== null && parsed.kind === 'step' && parsed.head12 !== null
    ? { round: parsed.round, seatIndex: parsed.seatIndex, head12: parsed.head12 }
    : null;
}

const WIRED = ['acceptanceBaseUpdate', 'failingTestsOnBase', 'profileRead', 'prepareBrief', 'workOrderRepo', 'executionJournal', 'isProxy', 'worktreeInspect'] as const;

/** The rows of one gate run of a head: the run's number and the index of the row in it. */
const GATE_RUN_ROW = /^(?:\/g(\d+))?:(\d+)$/;

type WiredDeps = AdvanceLaneRunDependencies & Required<Pick<AdvanceLaneRunDependencies, (typeof WIRED)[number]>>;

/** The dependencies the replay itself needs: the brief preparation, plus the shared stores and readers. */
export type MoveDeps = AdvanceLaneRunDependencies & Required<Pick<AdvanceLaneRunDependencies, 'prepareBrief'>>;

function isWired(deps: AdvanceLaneRunDependencies): deps is WiredDeps {
  return WIRED.every((name) => deps[name] !== undefined) &&
    deps.acceptanceBaseUpdate?.refreshFromMain !== undefined && deps.acceptanceBaseUpdate.resolveBaseTip !== undefined;
}

/**
 * The base the unit's own change is read from: the first attempt's, or the latest attempt's once an accept key of the
 * run ended with a base update, because the first one would then also show what `main` changed. Null when unreadable.
 */
export function laneDiffBaseOf(entries: readonly LaneRunJournalEntryRecord[], latest: AttemptRecord, firstBase: string): string | null {
  const updated = entries.some((entry) => {
    if (entry.kind !== 'result' || entry.outcome !== 'completed' || entry.reasonCode !== BASE_REFRESH_REASON_CODE) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed?.kind === 'step' && parsed.step === 'accept';
  });
  const base = updated ? latest.baseCommit : firstBase;
  return head12Of(base) === null ? null : base;
}

/**
 * Decide and carry out the base update for a repeated accept key, or answer null: the accept then goes on as without
 * it. An update that an earlier pass began is finished first, also when a dependency is gone since, for every accept
 * key: once the attempt is saved and listed, the key without a repeat finishes it too.
 */
export async function acceptBaseUpdateOf(pass: AcceptPass, readFailingFiles: FailingFilesReader): Promise<AdvanceLaneRunResult | null> {
  const { ctx, record, gathered } = pass;
  const place = acceptPlaceOf(pass.key);
  if (place === null) {
    return null;
  }
  const prior = gathered.attemptRecords.filter((attempt) => head12Of(attempt?.artifacts?.headCommit ?? null) === place.head12).at(-1) ?? null;
  if (prior === null) {
    return null;
  }
  const listed = updateOf(gathered.attemptRecords, prior);
  if (listed !== null) {
    return finishUpdate(pass, place, listed);
  }
  // An update the run already lists is finished for every accept key; only a repeated key moves the branch on its own.
  const parsed = parseLaneRunKey(pass.key);
  if (parsed?.kind !== 'step' || parsed.retry === null || parsed.retry < 1) {
    return null;
  }
  const { deps } = ctx;
  if (!isWired(deps)) {
    return null;
  }
  // Not caught: without this answer the branch may already have moved, and the next pass asks again.
  const unlisted = updateOf(await deps.attemptRepo.listAttemptsByWorkOrder(record.workOrderId), prior);
  if (unlisted !== null) {
    return finishUpdate(pass, place, unlisted);
  }
  const receipt = prior.completionReceipt;
  if (receipt?.authoritative !== true || !isMovable(pass, prior)) {
    return null;
  }
  const waitOver = waitIsOver(await keyOpenedAt(pass), pass.request.nowIso);
  const branch = await branchOf(deps, prior);
  if (branch === 'moved') {
    return parkMoved(pass);
  }
  if (branch === 'unknown') {
    return unreadableHead(pass, deps, prior, waitOver);
  }
  const judgement = await judgePrior(pass, deps, prior, readFailingFiles, waitOver);
  if (judgement === 'pending') {
    return { outcome: 'waiting', reason: 'gate-pending' };
  }
  return judgement === 'unrelated' ? moveOntoMain(pass, deps, place, prior, receipt, deps.acceptanceBaseUpdate) : null;
}

/**
 * What an unreadable head of the worktree means: nothing is asked and nothing moves. The key waits while the wait for
 * the base lasts. Once that wait is over the slow checks may not start at a head that cannot be read: the key closes
 * `acceptance-unknown`, whose bounded repeat follows. A slow repeat that is already running is read instead: it runs
 * at the recorded head, and the gate reads that run instead of starting another one.
 */
async function unreadableHead(
  pass: AcceptPass, deps: WiredDeps, prior: AttemptRecord, waitOver: boolean,
): Promise<AdvanceLaneRunResult | null> {
  if (!waitOver) {
    return { outcome: 'waiting', reason: 'gate-pending' };
  }
  return (await slowRepeatRuns(deps, prior)) ? null : closeUnknown(pass);
}

/**
 * Whether a slow repeat of the checks is running at the head of `prior`: the gate reads such a run instead of starting
 * another one. The journal of the attempt holds the run's intent and no result of it yet.
 */
async function slowRepeatRuns(deps: WiredDeps, prior: AttemptRecord): Promise<boolean> {
  try {
    const entries = await deps.executionJournal.listJournalEntriesForAttempt(prior.id);
    return gateRunInFlight(entries, prior.id, prior.artifacts!.headCommit);
  } catch {
    return false;
  }
}

/**
 * Whether the gate run of the attempt at this head is still running: the highest run that stored a row stored its
 * intent and no result yet. The ids of a run are `<attempt>:accept:<head>:<n>` (its first run) and
 * `<attempt>:accept:<head>/g<n>:<n>` (a later one); the row `0` is the run's intent, the rows from `1` on are its
 * results. A row that is none of these belongs to no run.
 */
function gateRunInFlight(entries: readonly ActionJournalEntryRecord[], attemptId: string, head: string): boolean {
  const prefix = `${attemptId}:accept:${head}`;
  const runs = new Map<number, { intent: boolean; result: boolean }>();
  for (const entry of entries) {
    if (entry.attemptId !== attemptId || entry.action !== 'accept' || !entry.id.startsWith(prefix)) {
      continue;
    }
    const match = GATE_RUN_ROW.exec(entry.id.slice(prefix.length));
    if (match === null) {
      continue;
    }
    const run = Number(match[1] ?? '0');
    const state = runs.get(run) ?? { intent: false, result: false };
    if (match[2] === '0') {
      state.intent = true;
    } else {
      state.result = true;
    }
    runs.set(run, state);
  }
  const state = runs.get(Math.max(...runs.keys()));
  return state !== undefined && state.intent && !state.result;
}

/** When the accept key was opened: the wait for an answer is counted from there, over every pass and restart. */
async function keyOpenedAt({ ctx, record, key }: AcceptPass): Promise<string | null> {
  try {
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    return entries.find((entry) => entry.kind === 'intent' && entry.key === key)?.recordedAtIso ?? null;
  } catch {
    return null;
  }
}

/** Whether the worktree still holds the head of `prior`. Another head is an update that stopped before its attempt was saved. */
export async function branchOf(deps: Required<Pick<AdvanceLaneRunDependencies, 'worktreeInspect'>>, prior: AttemptRecord): Promise<'at-head' | 'moved' | 'unknown'> {
  const recordedHost = conductedRunnerOf(prior);
  if (recordedHost === null) {
    return 'unknown';
  }
  try {
    const { checkedOutCommit } = await deps.worktreeInspect.inspectWorktree({
      worktreePath: prior.worktreePath, baseCommit: prior.baseCommit, expectedArtifactPaths: [], recordedHost,
    });
    if (head12Of(checkedOutCommit) === null) {
      return 'unknown';
    }
    return checkedOutCommit === prior.artifacts!.headCommit ? 'at-head' : 'moved';
  } catch {
    return 'unknown';
  }
}

/** The attempt an update saved after `prior`: no session ran for it and its base is another one. Every fix round keeps the base. */
export function updateOf(attempts: readonly (AttemptRecord | null)[], prior: AttemptRecord): AttemptRecord | null {
  return attempts.find((attempt) =>
    attempt !== null && attempt.priorAttemptId === prior.id && attempt.baseCommit !== prior.baseCommit &&
    attempt.sessionId === null && attempt.artifacts !== null) ?? null;
}

/** Whether `prior` is an attempt an update can move at all. */
export function isMovable({ record, gathered }: AcceptPass, prior: AttemptRecord): boolean {
  return gathered.facts.state === 'accepting' && gathered.latestAttempt?.id === prior.id &&
    resolveLaneRunBaseBranch(record) === 'main' && laneFolderFormOf(prior) === 'worktree' &&
    (parseSeatTool(prior.seatSelection?.tool) ?? 'opencode') !== 'agy';
}

/** Whether the unit may move: every cheap condition first, the two test runs last. Whatever cannot be read is unknown. */
async function judgePrior(
  pass: AcceptPass, deps: WiredDeps, prior: AttemptRecord, readFailingFiles: FailingFilesReader, waitOver: boolean,
): Promise<BaseJudgement> {
  const { record } = pass;
  // Once the wait is over the slow checks may run at this head: no later answer may move the branch under them.
  if (waitOver) {
    return 'unknown';
  }
  try {
    const entries = await deps.runJournal.listForRun(record.runId);
    const failingFiles = isPublished(entries) ? null : await readFailingFiles(entries);
    if (failingFiles === null || !(await mayRefresh(deps, record, prior, entries, failingFiles))) {
      return 'unknown';
    }
    return await askTheBase(deps, {
      attemptId: prior.id, baseCommit: prior.baseCommit, headCommit: prior.artifacts!.headCommit, failingFiles,
    });
  } catch {
    return 'unknown';
  }
}

/** Whether the run has a push or a pull request, done or only begun: a rewritten branch could not be pushed any more. */
export function isPublished(entries: readonly LaneRunJournalEntryRecord[]): boolean {
  return entries.some((entry) => {
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    return parsed?.kind === 'step' && (parsed.step === 'push' || parsed.step === 'open-pr');
  });
}

/** The work order and the clone of the host the attempt ran on; null when a part is missing. */
export async function unitCloneOf(
  deps: AdvanceLaneRunDependencies, record: LaneRunRecord, prior: AttemptRecord,
): Promise<{
  readonly workOrder: WorkOrderRecord;
  readonly at: { readonly clonePath: string; readonly recordedHost: AttemptRunnerRecord; readonly expectedRepository: string };
} | null> {
  const workOrder = await deps.workOrderRepo?.findWorkOrderById(record.workOrderId) ?? null;
  const recordedHost = conductedRunnerOf(prior);
  const hostName = recordedHost?.hostName;
  if (workOrder === null || recordedHost === null || typeof hostName !== 'string') {
    return null;
  }
  const profile = await deps.profileRead?.readProjectProfile(workOrder.projectId) ?? null;
  const clone = profile?.clones[hostName];
  if (profile === null || clone === undefined) {
    return null;
  }
  return { workOrder, at: { clonePath: clone.path, recordedHost, expectedRepository: profile.repository } };
}

/** `decideBaseRefresh` over the run's facts: `main` has moved, no failing file is owned, no update in this round yet. */
async function mayRefresh(
  deps: WiredDeps, record: LaneRunRecord, prior: AttemptRecord,
  entries: readonly LaneRunJournalEntryRecord[], failingFiles: readonly string[],
): Promise<boolean> {
  const unit = await unitCloneOf(deps, record, prior);
  if (unit === null) {
    return false;
  }
  const { workOrder, at } = unit;
  const tip = await deps.acceptanceBaseUpdate.resolveBaseTip!({ ...at, baseBranch: 'main' });
  return tip.outcome === 'resolved' && decideBaseRefresh({
    trigger: 'gate-failed',
    runId: record.runId,
    round: record.round,
    history: entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === BASE_REFRESH_REASON_CODE)
      .map(({ key }) => ({ kind: 'result', key, reasonCode: BASE_REFRESH_REASON_CODE })),
    runBaseSha: prior.baseCommit,
    currentMainSha: tip.tip,
    failingFiles,
    failingFilesTruncated: false,
    ownedPaths: [...workOrder.ownedPaths],
  }, deps.isProxy).kind === 'refresh';
}

/** Replay the commits onto `main`, freeze the brief for the new base and save the attempt of the new head. */
export async function moveOntoMain(
  pass: AcceptPass, deps: MoveDeps, place: AcceptKeyPlace, prior: AttemptRecord, receipt: CommandCompletionReceipt,
  port: Pick<WorkspacePort, 'refreshFromMain'>,
): Promise<AdvanceLaneRunResult | null> {
  const headCommit = prior.artifacts!.headCommit;
  const attemptId = 'attempt-' + deps.newUlid();
  // Read before the branch moves: a brief that cannot be read then costs nothing.
  const briefRequest = await briefRequestOf(deps, prior, attemptId);
  if (briefRequest === null) {
    return null;
  }
  let moved: RefreshFromMainResult;
  try {
    moved = await port.refreshFromMain!({
      worktreePath: prior.worktreePath, oldBaseCommit: prior.baseCommit, headCommit, recordedHost: prior.runner ?? null,
    });
  } catch {
    moved = { outcome: 'unknown', reason: 'the update did not complete' };
  }
  if (moved.outcome === 'unknown') {
    return closeUnknown(pass);
  }
  if (moved.outcome === 'refused' && moved.reason === 'head-moved') {
    return parkMoved(pass);
  }
  if (moved.outcome !== 'refreshed' || moved.newHeadCommit === headCommit) {
    return null;
  }
  const frozen = await freezeBrief(deps, prior, briefRequest, moved.newBaseCommit);
  if (frozen === null) {
    return parkMoved(pass);
  }
  const { nowIso } = pass.request;
  const isFix = prior.kind === 'fix';
  const attempt: AttemptRecord = {
    ...(prior.runner === undefined ? {} : { runner: prior.runner }),
    id: attemptId,
    workOrderId: prior.workOrderId,
    kind: prior.kind,
    fixNumber: isFix ? prior.fixNumber + 1 : 0,
    priorAttemptId: prior.id,
    ...(isFix && prior.resumedFromHead !== undefined ? { resumedFromHead: prior.resumedFromHead } : {}),
    worktreePath: prior.worktreePath,
    baseCommit: moved.newBaseCommit,
    ...inheritedLaneFolder(prior),
    state: 'ended',
    outcome: 'partial',
    revision: 0,
    ...frozen,
    // No session ran for this attempt: the receipt is the one of the work that was replayed. Without an
    // authoritative receipt the collection would refuse the attempt.
    sessionId: null,
    completionReceipt: { ...receipt, attemptId, endedAtIso: nowIso },
    artifacts: { headCommit: moved.newHeadCommit, commitsSinceBase: [moved.newHeadCommit], collectedArtifactPaths: [], notes: 'missing' },
    seatPlan: prior.seatPlan ?? null,
    seatSelection: prior.seatSelection ?? null,
    reviewerSeat: prior.reviewerSeat ?? null,
    // Otherwise recorded at the dispatch, which this attempt never has; an absent list blocks the acceptance.
    ...(prior.ownerDecisionReferences === undefined ? {} : { ownerDecisionReferences: prior.ownerDecisionReferences }),
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
  // A throw leaves the key open: the next pass finds the attempt, or a branch that moved without one and parks.
  await deps.attemptRepo.saveAttempt(attempt);
  return finishUpdate(pass, place, attempt);
}

/** The frozen brief of `prior` as the request for the attempt `attemptId`; null when it cannot be read or verified. */
async function briefRequestOf(deps: MoveDeps, prior: AttemptRecord, attemptId: string): Promise<PrepareBriefPackageUseCaseRequest | null> {
  try {
    const read = await readFrozenBriefVerified(prior, deps.artifactPort, deps.computeDigest);
    return read.kind !== 'verified' ? null : briefRequestFromManifest({
      manifest: read.manifest, fixAttemptId: attemptId, worktreePath: prior.worktreePath,
      proseMarkdown: read.prose, recordedHost: conductedRunnerOf(prior),
    });
  } catch {
    return null;
  }
}

/** That brief frozen with the new base; null when it cannot be frozen. */
async function freezeBrief(
  deps: MoveDeps, prior: AttemptRecord, briefRequest: PrepareBriefPackageUseCaseRequest, baseCommit: string,
): Promise<Pick<AttemptRecord, 'briefDigest' | 'briefPackagePath'> | null> {
  try {
    const runnerTool = parseSeatTool(prior.seatSelection?.tool);
    const frozen = await deps.prepareBrief.prepareBriefPackage({
      ...briefRequest, baseCommit, ...(runnerTool === undefined ? {} : { runnerTool }),
    });
    return frozen.outcome === 'prepared'
      ? { briefDigest: frozen.prepared.briefDigest, briefPackagePath: frozen.prepared.prosePath }
      : null;
  } catch {
    return null;
  }
}

/**
 * The writes after the saved attempt, each only when it is missing: the run lists the attempt, a prepare key places it
 * in the key's round and seat, the run enters `collecting`, and only then the accept key closes. A stop after any of
 * them never leaves the new head in `accepting` without an open key, which leads back here.
 */
export async function finishUpdate(pass: AcceptPass, place: AcceptKeyPlace, update: AttemptRecord): Promise<AdvanceLaneRunResult> {
  const { ctx, gathered, decision, request, key } = pass;
  const { state } = gathered.facts;
  if (state !== 'accepting' && state !== 'collecting') {
    return closeUnknown(pass);
  }
  let record = pass.record;
  if (!record.attemptIds.includes(update.id)) {
    const saved = await saveOrRefuse(ctx, { ...record, attemptIds: [...record.attemptIds, update.id], revision: record.revision + 1 }, request);
    if (!saved.ok) {
      return { outcome: 'refused', reason: saved.reason };
    }
    record = saved.record ?? record;
  }
  const placing = buildLaneRunStepKey({
    runId: record.runId, round: place.round, step: 'prepare', seatIndex: place.seatIndex,
    attemptOrdinal: record.attemptIds.indexOf(update.id) + 1, head12: null, retry: null,
  });
  const placed = placing.ok
    ? await journalPreparedKey(ctx, request, placing.key, update.id)
    : { reason: 'journal-refused' as const, detail: placing.error };
  if (placed !== null) {
    return refusedResult(placed);
  }
  if (state === 'accepting') {
    const entered = await performEnter(ctx, record, state, 'collecting', request);
    if (entered.outcome !== 'entered') {
      return entered;
    }
  }
  // The journal takes only a token that starts with a letter, which a commit id need not.
  const detail = `head-${update.artifacts!.headCommit.slice(0, 40)}`;
  const refusal = await appendRunResult(ctx, request, key, 'completed', BASE_REFRESH_REASON_CODE, detail);
  return refusal !== null
    ? refusedResult(refusal)
    : { outcome: 'acted', step: decision.step, key, result: 'completed', reasonCode: BASE_REFRESH_REASON_CODE, detail };
}

/** Close the key as unknown: the bounded repeat of an unknown acceptance decides what follows. */
export async function closeUnknown({ ctx, decision, request, key }: AcceptPass): Promise<AdvanceLaneRunResult> {
  const refusal = await appendRunResult(ctx, request, key, 'ambiguous', 'acceptance-unknown');
  return refusal !== null
    ? refusedResult(refusal)
    : { outcome: 'acted', step: decision.step, key, result: 'ambiguous', reasonCode: 'acceptance-unknown' };
}

/** The branch has moved and no attempt says so. The key closes first: a parked run with an open key would park again on every pass. */
export async function parkMoved(pass: AcceptPass): Promise<AdvanceLaneRunResult> {
  const closed = await closeUnknown(pass);
  return closed.outcome === 'acted'
    ? performPark(pass.ctx, pass.record, 'ambiguous', 'accept', pass.gathered.facts.state, pass.request)
    : closed;
}

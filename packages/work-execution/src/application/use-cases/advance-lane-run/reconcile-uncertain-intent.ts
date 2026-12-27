/**
 * UN2: the reconcile of an interrupted one-way forge side effect (`push`,
 * `merge-enqueue`, `premerge`) whose pending intent has no final result — the
 * intent is `unread` or its only result is `uncertain`. The reconcile never
 * re-runs the side effect: it makes one read-only observation through a forge
 * reader, classifies it with UN1's `classifyInterruptedIntent`, and appends
 * one result under the pending key. Uncertainty closes only by proving the
 * effect happened; `proves-not-done` and an unobservable read stay `uncertain`
 * so the owner resolves them. Application-level: it depends on ports only.
 */

import { sameRepositoryRef } from '@fleet/shared';

import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ForgeReadPort, PullRequestRef } from '../../ports/out/ForgeReadPort.out-port.js';
import { classifyInterruptedIntent } from '../../../domain/lane-run-uncertain.js';
import type { InterruptedIntentObservation } from '../../../domain/lane-run-uncertain.js';
import { MERGE_QUEUE_ENTRY_STATES } from '../../../domain/merge-queue-records.js';
import { matchLaneRunBaseBranch } from '../../../domain/base-branch.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunDecision } from '../../../domain/lane-run-decider.js';
import { readBoundedDenseArray, readExactPlainRecord, snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from './step-context.js';
import { appendRunResult, refusedResult } from './step-context.js';
import { chooseRunEntry } from './merge-enqueue.js';
import type { QueueEntryView } from './merge-enqueue.js';

type ReconcileDecision = Extract<LaneRunDecision, { kind: 'reconcile' }>;

const HEX_40_PATTERN = /^[0-9a-f]{40}$/;

/** Wall-clock bound of one forge observation read, in milliseconds. */
const OBSERVATION_READ_TIMEOUT_MS = 30_000;

/**
 * Awaits one observation read for at most `OBSERVATION_READ_TIMEOUT_MS`; a read
 * that never settles rejects, which the callers map to `unavailable`.
 */
export async function boundedRead(read: () => Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('observation-timeout')), OBSERVATION_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cost bound of one merge-queue listing walk, in entries. Far above a real
 * queue's depth; a longer listing is refused in O(1) by `readBoundedDenseArray`
 * before any entry is read.
 */
const QUEUE_LISTING_MAX = 256;

/** How long one queue or forge read may take, from the advance's own clock. */
const FORGE_CALL_BUDGET_MS = 60_000;

/**
 * Cost bound of one key's journal listing walk, in entries. A key family holds
 * a handful of intents and results at most; a longer listing is refused in O(1)
 * by `readBoundedDenseArray` before any entry is read.
 */
const JOURNAL_KEY_MAX = 64;

/**
 * The safe snapshot of one untrusted journal entry, read through its own
 * property descriptors. The reflection itself is wrapped: a hostile Proxy may
 * throw from `getOwnPropertyDescriptor` or `ownKeys`, and a throw is a refusal
 * (null), never a propagated error and never a pass.
 */
function snapshotEntry(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/** The run stays where it is; nothing is observed, nothing is appended. */
const PARKED: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'parked' };

/** The deadline of one forge read, from the advance clock; null when that clock does not parse. */
function forgeDeadlineOf(nowIso: string): string | null {
  const now = Date.parse(nowIso);
  return Number.isFinite(now) ? new Date(now + FORGE_CALL_BUDGET_MS).toISOString() : null;
}

/**
 * The PR reference for one observation: by number when `record.prNumber` is
 * set, else the run's recorded branch (`record.branchName`, KF-5b), else the
 * last path segment of the latest attempt's worktreePath — the same decision
 * the open-pr/push reconcile takes. Null when neither names a branch.
 */
function pullRequestRefOf(record: LaneRunRecord, latest: NonNullable<GatheredLaneRunFacts['latestAttempt']>): PullRequestRef {
  if (record.prNumber !== null) {
    return { kind: 'number', number: record.prNumber };
  }
  if (record.branchName !== undefined) {
    return { kind: 'branch', branchName: record.branchName };
  }
  const segments = latest.worktreePath.split('/');
  return { kind: 'branch', branchName: segments[segments.length - 1] ?? '' };
}

/**
 * The reconcile of an interrupted forge side effect (UN2). Idempotent: a key
 * whose latest result is already `uncertain` appends no second `uncertain`
 * result and calls no observation port. The observation is one read-only
 * reader per step; its typed outcome is classified by UN1 and appended as the
 * key's result. A refused journal append returns a typed refusal and issues
 * nothing further.
 *
 * Cost bound: the idempotency read is one `listForKey` call; the observation
 * is exactly one port call (the queue listing's walk is bounded by
 * `QUEUE_LISTING_MAX` entries, each snapshotted in O(K) over its own keys).
 */
export async function reconcileInterruptedForgeIntent(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  // Idempotency: check before observing or appending. The listing is read as
  // a bounded dense array (a hole, a Proxy, a getter-backed entry or an
  // oversized listing cannot establish the key's state), and every entry is
  // snapshotted before any field is read — so the run stays parked instead of
  // risking a second uncertain result on a hostile listing.
  let rawEntries: unknown;
  try {
    rawEntries = await boundedRead(() => ctx.deps.runJournal.listForKey(decision.key));
  } catch {
    return PARKED;
  }
  const entries = readBoundedDenseArray(rawEntries, JOURNAL_KEY_MAX);
  if (entries === null) {
    return PARKED;
  }
  let latestResult: Record<string, unknown> | null = null;
  for (const rawEntry of entries.array) {
    const entry = snapshotEntry(rawEntry);
    if (entry === null) {
      return PARKED;
    }
    if (entry['kind'] === 'result') {
      latestResult = entry;
    }
  }
  if (latestResult !== null && latestResult['outcome'] === 'uncertain') {
    // The echoed reason code is only ever one of the typed UN2 tokens the
    // append below writes; anything else (hostile or legacy free text) reads
    // as `null`, never as a pass-through string.
    const reasonCode: unknown = latestResult['reasonCode'];
    const typedReasonCode =
      reasonCode === 'observed-done' || reasonCode === 'observed-not-done' || reasonCode === 'unobservable'
        ? reasonCode
        : null;
    return {
      outcome: 'acted',
      step: decision.step,
      key: decision.key,
      result: 'uncertain',
      reasonCode: typedReasonCode,
    };
  }
  const observation = await observeInterruptedStep(ctx, record, gathered, decision, request);
  const classification = classifyInterruptedIntent({ step: decision.step, observation });
  // `null` and a refusal are unreachable for the three uncertain steps with a
  // typed observation; they keep the run parked rather than guessing.
  if (classification === null || classification.outcome === 'refused') {
    return PARKED;
  }
  const resultRefusal = await appendRunResult(ctx, request, decision.key, classification.outcome, classification.reasonCode);
  if (resultRefusal !== null) {
    return refusedResult(resultRefusal);
  }
  return {
    outcome: 'acted',
    step: decision.step,
    key: decision.key,
    result: classification.outcome,
    reasonCode: classification.reasonCode,
  };
}

/** One read-only observation reader per uncertain forge step; nothing acts. */
async function observeInterruptedStep(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  decision: ReconcileDecision,
  request: AdvanceLaneRunRequest,
): Promise<InterruptedIntentObservation> {
  if (decision.step === 'push') {
    return observePush(ctx, record, gathered);
  }
  if (decision.step === 'merge-enqueue') {
    return observeMergeEnqueue(ctx, record, gathered, request);
  }
  if (decision.step === 'premerge') {
    return observePremerge(ctx, gathered);
  }
  return 'unavailable';
}

/** What one pull request read established: the pull request with its full head, none, or nothing. */
type PullRequestObservation =
  | { readonly kind: 'found'; readonly headSha: string; readonly state: unknown; readonly onRunBase: boolean }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' };

/**
 * One bounded `readPullRequest` read. Only a same-repository pull request with
 * a 40-hex head and a named base is `found`; a throw, a timeout and a
 * malformed, getter-backed or cross-repository answer are `unavailable`.
 */
async function observePullRequest(
  forgeRead: ForgeReadPort,
  record: LaneRunRecord,
  ref: PullRequestRef,
): Promise<PullRequestObservation> {
  let raw: unknown;
  try {
    raw = await boundedRead(() => forgeRead.readPullRequest({ ref }));
  } catch {
    return { kind: 'unavailable' };
  }
  const snapshot = snapshotEntry(raw);
  if (snapshot?.['outcome'] === 'not-found') {
    return { kind: 'not-found' };
  }
  const pullRequest = snapshot?.['outcome'] === 'found' ? snapshotEntry(snapshot['pullRequest']) : null;
  if (pullRequest === null || pullRequest['isCrossRepository'] !== false) {
    return { kind: 'unavailable' };
  }
  const headSha = pullRequest['headSha'];
  const base = matchLaneRunBaseBranch(record, pullRequest['baseRef']);
  if (typeof headSha !== 'string' || !HEX_40_PATTERN.test(headSha) || base === 'unreadable') {
    return { kind: 'unavailable' };
  }
  return { kind: 'found', headSha, state: pullRequest['state'], onRunBase: base === 'run-base' };
}

/**
 * `push`: the remote PR's head is the proof. A found same-repository PR on the
 * run's base branch whose 40-hex head matches the run's head proves the push
 * landed; a clean not-found or another head does not. The run's head on another
 * base is unobservable: the push landed, but not on the run's own pull request.
 * So is everything else (see `observePullRequest`).
 */
async function observePush(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
): Promise<InterruptedIntentObservation> {
  const forgeRead = ctx.deps.forgeRead;
  const latest = gathered.latestAttempt;
  if (forgeRead === undefined || latest === null) {
    return 'unavailable';
  }
  const ref = pullRequestRefOf(record, latest);
  if (ref.kind === 'branch' && ref.branchName === '') {
    return 'unavailable';
  }
  const pullRequest = await observePullRequest(forgeRead, record, ref);
  if (pullRequest.kind === 'unavailable') {
    return 'unavailable';
  }
  if (pullRequest.kind === 'not-found') {
    return 'proves-not-done';
  }
  // The full collected head decides: a remote SHA sharing only the key's
  // 12-hex prefix is a different commit, never proof of done. Without a
  // well-formed full collected head to compare against, the read is
  // unobservable rather than a prefix guess.
  const artifacts = gathered.latestAttempt?.artifacts;
  const collectedHead = artifacts === null || artifacts === undefined ? undefined : artifacts.headCommit;
  if (typeof collectedHead !== 'string' || !HEX_40_PATTERN.test(collectedHead)) {
    return 'unavailable';
  }
  if (pullRequest.headSha !== collectedHead) {
    return 'proves-not-done';
  }
  return pullRequest.onRunBase ? 'proves-done' : 'unavailable';
}

/** What one merge-queue read established about the run's head. */
export type QueueHeadObservation =
  | { readonly kind: 'done' }      // an entry merged or still live at the head
  | { readonly kind: 'absent' }    // read cleanly; nothing merged or live at the head
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'not-wired' }; // the queue port or its repository ref is absent

/**
 * `merge-enqueue`: the queue entry at the run's head is the proof. An entry
 * merged at the head, or still live there, proves the enqueue landed. A clean
 * read with nothing at the head lets the PR decide (a merged PR at the head
 * proves the enqueue landed); with no readable PR either, only the clean
 * queue-absent answer proves not-done. Every hostile or failing read is
 * unobservable.
 */
async function observeMergeEnqueue(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gathered: GatheredLaneRunFacts,
  request: AdvanceLaneRunRequest,
): Promise<InterruptedIntentObservation> {
  const latest = gathered.latestAttempt;
  if (latest === null || latest.artifacts === null) {
    return 'unavailable';
  }
  const headSha = latest.artifacts.headCommit;
  if (typeof headSha !== 'string' || !HEX_40_PATTERN.test(headSha)) {
    return 'unavailable';
  }
  const queue = await queueEntryAtHead(ctx, request, headSha, record.prNumber, record.runId);
  if (queue.kind === 'done') {
    return 'proves-done';
  }
  if (queue.kind === 'unavailable') {
    return 'unavailable';
  }
  const prObservation = await pullRequestMergedAtHead(ctx, record, latest, headSha);
  if (prObservation === 'done') {
    return 'proves-done';
  }
  if (prObservation === 'not-done') {
    return 'proves-not-done';
  }
  if (prObservation === 'unavailable') {
    return 'unavailable';
  }
  // Both readers declined: only a clean queue-absent answer proves not-done.
  return queue.kind === 'absent' ? 'proves-not-done' : 'unavailable';
}

/** One validated queue entry at the run's head, decoded from a snapshot. */
interface QueueEntryAtHead {
  readonly entryId: string;
  readonly state: string;
  readonly reason: string | null;
  readonly supersedes: string | null;
  readonly headOid: string;
  readonly pullRequest: number;
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly runId: string | null;
}

const QUEUE_ENTRY_KEYS: readonly string[] = [
  'entryId', 'state', 'reason', 'supersedes', 'headOid', 'pullRequest', 'repository', 'runId',
];

const ENTRY_REPOSITORY_KEYS: readonly string[] = ['owner', 'repo'];

/** The exact-key record read, wrapped so a hostile Proxy's throw is a refusal. */
function readExactEntry(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    return readExactPlainRecord(value, keys);
  } catch {
    return null;
  }
}

/** A repository pair from an exact-key record: both parts strings, else null. */
function readEntryRepository(value: unknown): { readonly owner: string; readonly repo: string } | null {
  const snapshot = readExactEntry(value, ENTRY_REPOSITORY_KEYS);
  if (snapshot === null) {
    return null;
  }
  const owner = snapshot['owner'];
  const repo = snapshot['repo'];
  if (typeof owner !== 'string' || typeof repo !== 'string') {
    return null;
  }
  return { owner, repo };
}

/** One snapshotted entry at the run's head, or null when any required field is malformed. */
function readQueueEntryAtHead(entry: Record<string, unknown>): QueueEntryAtHead | null {
  const exact = readExactEntry(entry, QUEUE_ENTRY_KEYS);
  if (exact === null) {
    return null;
  }
  const headOid = exact['headOid'];
  const state = exact['state'];
  const pullRequest = exact['pullRequest'];
  const entryId = exact['entryId'];
  const supersedes = exact['supersedes'];
  const runId = exact['runId'];
  const reason = exact['reason'];
  const repository = readEntryRepository(exact['repository']);
  if (
    typeof headOid !== 'string' ||
    typeof state !== 'string' ||
    !MERGE_QUEUE_ENTRY_STATES.includes(state as (typeof MERGE_QUEUE_ENTRY_STATES)[number]) ||
    typeof pullRequest !== 'number' ||
    !Number.isFinite(pullRequest) ||
    repository === null ||
    typeof entryId !== 'string' ||
    (supersedes !== null && typeof supersedes !== 'string') ||
    (runId !== null && typeof runId !== 'string') ||
    (reason !== null && typeof reason !== 'string')
  ) {
    return null;
  }
  return { entryId, state, reason, supersedes, headOid, pullRequest, repository, runId };
}

function queueEntryViewOf(entry: QueueEntryAtHead, repository: { readonly owner: string; readonly repo: string }): QueueEntryView {
  return {
    entryId: entry.entryId,
    state: entry.state,
    reason: entry.reason,
    supersedes: entry.supersedes,
    headOid: entry.headOid,
    runId: entry.runId,
    underRunName: repository.owner === entry.repository.owner && repository.repo === entry.repository.repo,
  };
}

/**
 * One `listMergeEntries` read, walked bounded: what the queue holds at `headSha`
 * for the run's pull request. Own-name merged or live entries prove done; an
 * other-name merged entry proves done; an other-name live entry is unobservable
 * (never done); only terminal other-name entries, absent rows, or another pull
 * request at the head read as absent.
 */
export async function queueEntryAtHead(
  ctx: AdvanceStepContext,
  request: AdvanceLaneRunRequest,
  headSha: string,
  prNumber: number | null,
  runId: string,
): Promise<QueueHeadObservation> {
  const mergeQueue = ctx.deps.mergeQueue;
  const repository = ctx.deps.forgeRepository;
  if (mergeQueue === undefined || repository === undefined) {
    return { kind: 'not-wired' };
  }
  const deadlineIso = forgeDeadlineOf(request.nowIso);
  if (deadlineIso === null) {
    return { kind: 'unavailable' };
  }
  let raw: unknown;
  try {
    raw = await boundedRead(() => mergeQueue.listMergeEntries({ repository, deadlineIso }));
  } catch {
    return { kind: 'unavailable' };
  }
  const listing = readBoundedDenseArray(raw, QUEUE_LISTING_MAX);
  if (listing === null) {
    return { kind: 'unavailable' };
  }
  if (listing.array.length === 0) {
    return { kind: 'absent' };
  }
  const atHead: QueueEntryAtHead[] = [];
  for (const rawEntry of listing.array) {
    const entry = snapshotEntry(rawEntry);
    if (entry === null) {
      // A hole, Proxy or getter-backed entry means the listing was never read
      // cleanly: the queue's state at this head is unobservable, not absent.
      return { kind: 'unavailable' };
    }
    const entryHead: unknown = entry['headOid'];
    if (typeof entryHead !== 'string') {
      // An entry without a readable head is malformed, not absent: the queue's
      // state at this head cannot be established cleanly, so the read is
      // unobservable rather than a silent skip that could classify a hostile
      // listing as a clean not-done.
      return { kind: 'unavailable' };
    }
    if (entryHead !== headSha) {
      continue;
    }
    const parsed = readQueueEntryAtHead(entry);
    if (parsed === null) {
      return { kind: 'unavailable' };
    }
    atHead.push(parsed);
  }
  if (prNumber === null) {
    return atHead.some((entry) => sameRepositoryRef(entry.repository, repository))
      ? { kind: 'unavailable' }
      : { kind: 'absent' };
  }
  const views = atHead
    .filter((entry) => sameRepositoryRef(entry.repository, repository) && entry.pullRequest === prNumber)
    .map((entry) => queueEntryViewOf(entry, repository));
  if (views.some((view) => view.underRunName && view.headOid === headSha && view.state === 'merged')) {
    return { kind: 'done' };
  }
  const choice = chooseRunEntry(views, null, headSha, runId, false);
  if (choice.kind === 'own' || choice.kind === 'other-merged') {
    return { kind: 'done' };
  }
  if (choice.kind === 'other-live') {
    return { kind: 'unavailable' };
  }
  return { kind: 'absent' };
}

/** One `readPullRequest` read: whether the same-repository PR is merged into the run's base branch at exactly `headSha`. */
async function pullRequestMergedAtHead(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: NonNullable<GatheredLaneRunFacts['latestAttempt']>,
  headSha: string,
): Promise<'done' | 'not-done' | 'unavailable' | 'not-wired'> {
  const forgeRead = ctx.deps.forgeRead;
  if (forgeRead === undefined) {
    return 'not-wired';
  }
  const ref = pullRequestRefOf(record, latest);
  if (ref.kind === 'branch' && ref.branchName === '') {
    return 'not-wired';
  }
  const pullRequest = await observePullRequest(forgeRead, record, ref);
  if (pullRequest.kind === 'unavailable') {
    return 'unavailable';
  }
  if (pullRequest.kind === 'not-found') {
    return 'not-done';
  }
  return pullRequest.onRunBase && pullRequest.state === 'merged' && pullRequest.headSha === headSha ? 'done' : 'not-done';
}

/**
 * `premerge`: the commit context named `premerge` at the run's head is the
 * proof. A found context in any state but `missing` proves the post landed;
 * `not-found` or `missing` proves it did not; an absent port, an absent
 * optional method, a throw, `unavailable`, null or a malformed answer is
 * unobservable.
 */
async function observePremerge(
  ctx: AdvanceStepContext,
  gathered: GatheredLaneRunFacts,
): Promise<InterruptedIntentObservation> {
  const forgeRead = ctx.deps.forgeRead;
  const latest = gathered.latestAttempt;
  if (forgeRead === undefined || latest === null || latest.artifacts === null) {
    return 'unavailable';
  }
  const headSha = latest.artifacts.headCommit;
  if (typeof headSha !== 'string' || !HEX_40_PATTERN.test(headSha)) {
    return 'unavailable';
  }
  const readCommitContext = forgeRead.readCommitContext?.bind(forgeRead);
  if (readCommitContext === undefined) {
    return 'unavailable';
  }
  let raw: unknown;
  try {
    raw = await boundedRead(() => readCommitContext({ headSha, contextName: 'premerge' }));
  } catch {
    return 'unavailable';
  }
  const snapshot = snapshotEntry(raw);
  if (snapshot === null) {
    return 'unavailable';
  }
  if (snapshot['outcome'] === 'not-found') {
    return 'proves-not-done';
  }
  if (snapshot['outcome'] !== 'found') {
    return 'unavailable';
  }
  const state = snapshot['state'];
  if (typeof state !== 'string') {
    return 'unavailable';
  }
  // Item 7: the found context must be the context of the requested commit. A
  // success context for a different head is not proof of done — the read is
  // unobservable rather than a mismatched pass.
  const contextHead = snapshot['headSha'];
  if (typeof contextHead !== 'string' || !HEX_40_PATTERN.test(contextHead)) {
    return 'unavailable';
  }
  return contextHead === headSha && state !== 'missing' ? 'proves-done' : 'proves-not-done';
}

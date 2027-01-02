/**
 * Performs one live action of an ordinary merge-queue entry. It checks who merges, the identity, the
 * journal, the pull request and the grant, and hands the action to `performMergeLiveAction` with a forge
 * port that asks for the owner once more right before the write. In doubt nothing is written.
 */
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type { MergePassEntryReport, RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ForgeReadPort, PullRequestSnapshot } from '../../ports/out/ForgeReadPort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { MergeForgeActionPort, MergeForgeActionRequest, MergeForgeActionResult } from '../../ports/out/MergeForgeActionPort.out-port.js';
import type { MergeGrantPort } from '../../ports/out/MergeGrantPort.out-port.js';
import type { ShellTrainStopPort } from '../../ports/out/ShellTrainStopPort.out-port.js';
import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { readLaneRunJournalEntry, type LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildMergeKey, head12Of } from '../../../domain/lane-run-keys.js';
import { MERGE_ACTION_MAX_RETRY, planMergeActionAttempt, type MergeActionAttemptPlan } from '../../../domain/merge-action-retry.js';
import { mergeOwnerOf, type MergeOwner, type MergeOwnerRecordRead } from '../../../domain/merge-owner.js';
import type { MergeStepDecision } from '../../../domain/merge-queue-decider.js';
import { isMergeHex40, readMergeQueueEntryRecord, type MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { readDataProperty, readExactPlainRecord } from '../../../domain/plain-record-reads.js';
import { isTrainStepBlocked } from '../chain-pass-halt.js';
import {
  actionKind, budget, grantId, mapOutcome, member, method, plainAnswers, pullRequestSnapshot, readActDecision, readSubject, report, SNAPSHOT_LIMITS,
} from './adopted-live-actions.js';
import {
  performMergeLiveAction, readForge, reconcileVerdict,
  type MergeLiveActionDependencies, type MergeLiveActionKind, type MergeLiveActionOutcome,
} from './live-actions.js';
import type { MergingMarkResult } from './merging-state.js';

/** What the caller does with the entry next: nothing, decide it again later, drop it for a conflict, or hold it. */
export type MergeActionFollowUp = 'none' | 'again' | 'conflict' | 'hold';

/** The trusted Proxy detector is an argument of the call and no member, as for the adopted entries. */
export interface QueueLiveActionDependencies extends Omit<MergeLiveActionDependencies, 'isProxy'> {
  readonly mergeGrant: MergeGrantPort;
  readonly forgePrRead: Pick<ForgeReadPort, 'readPullRequest'>;
  readonly readCutoverRecord: () => Promise<MergeOwnerRecordRead>;
  readonly shellStop: Pick<ShellTrainStopPort, 'read'>;
  /** Whether the installation has an identity that may perform this kind of action. */
  readonly identityConfigured: (kind: MergeLiveActionKind) => boolean;
  readonly markMerging: (entry: MergeQueueEntryRecord) => Promise<MergingMarkResult>;
  readonly releaseMerging: (entry: MergeQueueEntryRecord) => Promise<MergingMarkResult>;
  readonly nowIso: () => string;
}

export interface QueueLiveActionInput {
  readonly request: RunMergePassRequest;
  readonly entry: MergeQueueEntryRecord;
  readonly decision: Extract<MergeStepDecision, { kind: 'act' }>;
}

/** `entry` is the newest stored form of the entry that the call knows; `null` only when the input could not be read. */
export type QueueLiveActionResult =
  | { readonly kind: 'report'; readonly report: MergePassEntryReport; readonly followUp: MergeActionFollowUp; readonly entry: MergeQueueEntryRecord }
  | { readonly kind: 'report'; readonly report: MergePassEntryReport; readonly followUp: 'none'; readonly entry: null }
  | { readonly kind: 'budget-exhausted' };

/** One call after its input was read: the subject, the kind of action and the ports. */
interface Call {
  readonly deps: QueueLiveActionDependencies;
  readonly live: MergeLiveActionDependencies;
  readonly request: RunMergePassRequest;
  readonly entry: MergeQueueEntryRecord;
  readonly kind: MergeLiveActionKind;
}

/** What the guarded forge port learned about the stored entry while the action ran. */
interface MarkState {
  marked: MergeQueueEntryRecord | null;
  newest: MergeQueueEntryRecord;
  releaseFailed: boolean;
}

/** Ends the call as `budget-exhausted`; thrown only outside the guards around a port. */
class CallBudgetSpent extends Error {}

function spend(call: Pick<Call, 'deps' | 'request'>): { readonly nowIso: string; readonly timeoutMs: number } {
  const remaining = budget(call.deps, call.request.deadlineIso);
  if (!remaining.allowed) {
    throw new CallBudgetSpent();
  }
  return remaining;
}

function required(target: unknown, name: string, isProxy: IsProxy): (...args: readonly unknown[]) => unknown {
  const call = method(target, name, isProxy);
  if (call === undefined) {
    throw new TypeError('port method is not readable');
  }
  return call;
}

/** The named methods of a port, each with its answer copied through the detector; throws when one cannot be read. */
function plainPort<Port>(target: unknown, names: readonly (keyof Port & string)[], isProxy: IsProxy): Port {
  return Object.fromEntries(names.map((name) => [name, plainAnswers(required(target, name, isProxy), isProxy)])) as Port;
}

/** The ports read once through the detector; null when the bag or a port is a Proxy or lacks its method. */
function prepareDependencies(deps: QueueLiveActionDependencies, isProxy: IsProxy): QueueLiveActionDependencies | null {
  try {
    const own = plainPort<Pick<QueueLiveActionDependencies, 'readCutoverRecord' | 'markMerging' | 'releaseMerging'>>(
      deps, ['readCutoverRecord', 'markMerging', 'releaseMerging'], isProxy,
    );
    // The halt readers judge the answers of these ports themselves; only an unreadable port refuses here.
    const halt = member(deps, 'halt', isProxy);
    const killallHalt = readDataProperty(deps, 'killallHalt', isProxy);
    const killallTrainPause = readDataProperty(deps, 'killallTrainPause', isProxy);
    if (method(halt, 'read', isProxy) === undefined || !killallHalt.ok || !killallTrainPause.ok) {
      return null;
    }
    return {
      ...own,
      mergeGrant: plainPort<MergeGrantPort>(member(deps, 'mergeGrant', isProxy), ['issueMergeGrant'], isProxy),
      forgePrRead: plainPort<Pick<ForgeReadPort, 'readPullRequest'>>(member(deps, 'forgePrRead', isProxy), ['readPullRequest'], isProxy),
      forgeAction: plainPort<MergeForgeActionPort>(member(deps, 'forgeAction', isProxy), ['performMergeForgeAction'], isProxy),
      forgeRead: plainPort<MergeLiveActionDependencies['forgeRead']>(member(deps, 'forgeRead', isProxy), ['readForgeMerge'], isProxy),
      journal: plainPort<LaneRunJournalPort>(member(deps, 'journal', isProxy), ['append', 'listForKey', 'listForRun'], isProxy),
      shellStop: plainPort<Pick<ShellTrainStopPort, 'read'>>(member(deps, 'shellStop', isProxy), ['read'], isProxy),
      halt: halt as QueueLiveActionDependencies['halt'],
      killallHalt: killallHalt.value as QueueLiveActionDependencies['killallHalt'],
      killallTrainPause: killallTrainPause.value as QueueLiveActionDependencies['killallTrainPause'],
      identityConfigured: required(deps, 'identityConfigured', isProxy) as QueueLiveActionDependencies['identityConfigured'],
      mintId: required(deps, 'mintId', isProxy) as () => string,
      nowIso: required(deps, 'nowIso', isProxy) as () => string,
    };
  } catch {
    return null;
  }
}

function ended(
  entry: MergeQueueEntryRecord,
  reasonCode: string,
  followUp: MergeActionFollowUp = 'none',
  decision: MergePassEntryReport['decision'] = 'no-action',
): QueueLiveActionResult {
  return { kind: 'report', report: report(entry, decision, reasonCode, null), followUp, entry };
}

function invalidRequest(): QueueLiveActionResult {
  return { kind: 'report', report: report(null, 'no-action', 'invalid-request', null), followUp: 'none', entry: null };
}

/** The one place that decides who merges: the record, then the stop mark, both read anew. A throw of either is `none`. */
async function readMergeOwner(deps: Pick<QueueLiveActionDependencies, 'readCutoverRecord' | 'shellStop'>): Promise<MergeOwner> {
  try {
    const record = await deps.readCutoverRecord();
    return mergeOwnerOf(record, await deps.shellStop.read());
  } catch {
    return 'none';
  }
}

async function isBlocked(live: MergeLiveActionDependencies): Promise<boolean> {
  try {
    return await isTrainStepBlocked(live, true, live.isProxy);
  } catch {
    return true;
  }
}

function hasIdentity(deps: QueueLiveActionDependencies, kind: MergeLiveActionKind): boolean {
  try {
    return deps.identityConfigured(kind) === true;
  } catch {
    return false;
  }
}

/** The reason why the decision does not fit the entry, or null. */
function decisionMismatch({ request, entry, decision }: QueueLiveActionInput, kind: MergeLiveActionKind): string | null {
  if (!isMergeHex40(entry.headOid) || decision.expectedHeadOid !== entry.headOid) {
    return 'head-mismatch';
  }
  const otherPolicy = kind === 'merge-pr' && entry.policyRevision !== request.policy.policyRevision;
  const noReceipt = kind === 'post-status' && entry.tier === 2 && !isMergeHex40(decision.receiptHeadOid);
  return otherPolicy || noReceipt ? 'record-mismatch' : null;
}

function baseKeyOf(call: Call): string {
  const { repoDigest, pullRequest, headOid } = call.entry;
  const built = buildMergeKey({ repoDigest, pullRequest, head12: head12Of(headOid) ?? '', action: call.kind, attemptOrdinal: null, retry: null });
  if (!built.ok) {
    throw new TypeError('merge key is not buildable');
  }
  return built.key;
}

/** The rows of one key; throws for an answer that is no list or has a row of another key. */
function journalRows(answer: unknown, key: string): readonly LaneRunJournalEntryRecord[] {
  if (!Array.isArray(answer)) {
    throw new TypeError('journal answer is no list');
  }
  return answer.map((row: unknown) => {
    const read = readLaneRunJournalEntry(row);
    if (!read.ok || read.entry.key !== key) {
      throw new TypeError('journal row does not belong to the key');
    }
    return read.entry;
  });
}

/** Reads the base key and its retry keys up to one past the first empty key, and plans from all of them. */
async function planAttempt(call: Call, baseKey: string): Promise<MergeActionAttemptPlan> {
  const listings: (readonly LaneRunJournalEntryRecord[])[] = [];
  for (let ordinal = 0; ordinal <= MERGE_ACTION_MAX_RETRY; ordinal += 1) {
    const key = ordinal === 0 ? baseKey : `${baseKey}/r${ordinal}`;
    spend(call);
    const afterEmpty = listings.at(-1)?.length === 0;
    try {
      listings.push(journalRows(await call.deps.journal.listForKey(key), key));
    } catch {
      return { kind: 'unreadable' };
    }
    if (afterEmpty) {
      break;
    }
  }
  return planMergeActionAttempt(listings, spend(call).nowIso);
}

/** The report for a plan that allows no attempt now. */
const PLAN_END = { settled: 'already-settled', wait: 'retry-backoff', exhausted: 'retries-exhausted', unreadable: 'journal-unreadable' } as const;

/** Reads what came of an earlier attempt that may have reached the forge; null when it is clearly still undone. */
async function earlierAttemptEnd(call: Call, key: string): Promise<QueueLiveActionResult | null> {
  const { entry, kind: action, request: { deadlineIso } } = call;
  const subject = { entry, action, expectedHeadOid: entry.headOid, nowIso: spend(call).nowIso, deadlineIso, key };
  const read = await readForge(call.live, subject);
  if (read.outcome === 'budget-exhausted') {
    throw new CallBudgetSpent();
  }
  // `not-found` is unread here: a wrong `absent` would allow a second write.
  if (read.outcome !== 'ok') {
    return ended(entry, 'earlier-attempt-unread');
  }
  const { reasonCode } = reconcileVerdict(subject, read);
  if (reasonCode === 'absent') {
    return null;
  }
  return ended(entry, reasonCode === 'head-moved' ? 'head-mismatch' : 'earlier-attempt-done');
}

/** The open pull request of the entry at the entry's head, or the reason why it is not. */
async function readOpenPullRequest(call: Call): Promise<PullRequestSnapshot | 'pr-unreadable' | 'head-mismatch'> {
  const { entry, request: { repository } } = call;
  const { timeoutMs } = spend(call);
  let pr: PullRequestSnapshot | null;
  try {
    const answer = await call.deps.forgePrRead.readPullRequest({ ref: { kind: 'number', number: entry.pullRequest }, repository, timeoutMs });
    pr = pullRequestSnapshot(answer, call.live.isProxy);
  } catch {
    return 'pr-unreadable';
  }
  if (pr === null || pr.number !== entry.pullRequest || pr.state !== 'open' || pr.isCrossRepository || pr.baseRef !== resolveLaneRunBaseBranch(entry) ||
      pr.headRepositoryOwner.toLowerCase() !== repository.owner.toLowerCase()) {
    return 'pr-unreadable';
  }
  return pr.headSha === entry.headOid ? pr : 'head-mismatch';
}

async function issueGrant(call: Call): Promise<string | null> {
  const { entry, kind: forgeKind, request: { projectId, repository, deadlineIso, policy: { policyRevision: settingRevision } } } = call;
  spend(call);
  try {
    const answer = await call.deps.mergeGrant.issueMergeGrant({
      kind: 'attempt-less', forgeKind, projectId, repository, pullRequestNumber: entry.pullRequest, expectedHeadSha: entry.headOid, settingRevision, deadlineIso,
    });
    return grantId(answer, settingRevision, call.live.isProxy);
  } catch {
    return null;
  }
}

/** The stored entry of a mark or a release; null when it was refused, threw or cannot be read. */
async function storedEntry(change: () => Promise<MergingMarkResult>): Promise<MergeQueueEntryRecord | null> {
  try {
    const answer = await change();
    const read = answer.outcome === 'marked' ? readMergeQueueEntryRecord(answer.entry) : null;
    return read?.ok === true ? read.record : null;
  } catch {
    return null;
  }
}

/** Takes the mark back when there is one. A failure changes nothing here: a later pass settles the entry. */
async function release(call: Call, state: MarkState): Promise<void> {
  const { marked } = state;
  if (marked === null) {
    return;
  }
  const released = await storedEntry(() => call.deps.releaseMerging(marked));
  state.newest = released ?? state.newest;
  state.releaseFailed = released === null;
}

const notSent = (reason: string): MergeForgeActionResult => ({ outcome: 'refused', refusalKind: 'other', reason });

/** Sorts a refusal of the forge: only a clear no is a refusal; an unknown text may hide a write and is ambiguous. */
async function sortRefusal(call: Call, state: MarkState, refusal: Extract<MergeForgeActionResult, { outcome: 'refused' }>): Promise<MergeForgeActionResult> {
  const { refusalKind, reason } = refusal;
  if (reason === 'budget-exhausted') {
    await release(call, state);
    return refusal;
  }
  if (refusalKind === 'conflict' || refusalKind === 'protection' || refusalKind === 'permission') {
    await release(call, state);
    return { outcome: 'refused', refusalKind, reason: `forge-${refusalKind}` };
  }
  return { outcome: 'ambiguous', reason: 'unclear refusal' };
}

/** The forge write behind its last checks: the mark, the halt, then the owner. */
async function guardedWrite(call: Call, state: MarkState, forgeRequest: MergeForgeActionRequest): Promise<MergeForgeActionResult> {
  const { deps, entry, request: { deadlineIso } } = call;
  if (!budget(deps, deadlineIso).allowed) {
    return notSent('budget-exhausted');
  }
  if (call.kind === 'merge-pr') {
    state.marked = await storedEntry(() => deps.markMerging(entry));
    if (state.marked === null) {
      return notSent('entry-changed');
    }
    state.newest = state.marked;
  }
  // The mark may have waited for a lock, so the halt is read again.
  if (await isBlocked(call.live)) {
    await release(call, state);
    return notSent('halted');
  }
  const owner = await readMergeOwner(deps);
  // Nothing is awaited between the answer about the owner and the write; the clock is read without waiting.
  const inTime = budget(deps, deadlineIso).allowed;
  if (owner !== 'platform' || !inTime) {
    await release(call, state);
    return notSent(inTime ? 'merge-owner-changed' : 'budget-exhausted');
  }
  const result = await deps.forgeAction.performMergeForgeAction(forgeRequest);
  return result.outcome === 'refused' ? sortRefusal(call, state, result) : result;
}

function followUpOf(outcome: MergeLiveActionOutcome): MergeActionFollowUp {
  if (outcome.outcome === 'reconciled' && outcome.reconcile === 'absent') {
    return 'again';
  }
  const reason = outcome.outcome === 'skipped' ? outcome.reasonCode : null;
  if (reason === 'forge-conflict') {
    return 'conflict';
  }
  if (reason === 'forge-permission') {
    return 'hold';
  }
  return reason === 'forge-protection' ? 'again' : 'none';
}

/** The journal, the pull request and the grant, then the one action. */
async function act(call: Call): Promise<QueueLiveActionResult> {
  const { entry, kind } = call;
  const baseKey = baseKeyOf(call);
  const plan = await planAttempt(call, baseKey);
  if (plan.kind !== 'attempt') {
    return ended(entry, PLAN_END[plan.kind], plan.kind === 'exhausted' ? 'hold' : 'none');
  }
  const earlier = plan.reconcileFirst === true ? await earlierAttemptEnd(call, baseKey) : null;
  if (earlier !== null) {
    return earlier;
  }
  const pr = await readOpenPullRequest(call);
  if (typeof pr === 'string') {
    return ended(entry, pr);
  }
  const granted = await issueGrant(call);
  if (granted === null) {
    return ended(entry, 'grant-refused');
  }
  const state: MarkState = { marked: null, newest: entry, releaseFailed: false };
  const forgeAction = { ...call.deps.forgeAction, performMergeForgeAction: (forgeRequest: MergeForgeActionRequest) => guardedWrite(call, state, forgeRequest) };
  const description = entry.tier < 2 ? 'not required for tier 1' : 'pre-merge receipt recorded';
  const outcome = await performMergeLiveAction({ ...call.live, forgeAction }, {
    entry,
    action: kind,
    execution: 'live',
    shadowReason: null,
    expectedHeadOid: entry.headOid,
    branchName: pr.headRef,
    grantId: granted,
    status: kind === 'post-status' ? { context: 'premerge', state: 'success', description } : null,
    nowIso: spend(call).nowIso,
    deadlineIso: call.request.deadlineIso,
    retry: plan.retry,
  });
  const mapped = mapOutcome(entry, kind, outcome);
  return mapped.kind === 'report'
    ? { ...mapped, followUp: state.releaseFailed ? 'none' : followUpOf(outcome), entry: state.newest }
    : mapped;
}

/** Who merges, the halt, the kind, the decision and the identity; each of them can end the call. */
async function checkAndAct(deps: QueueLiveActionDependencies, input: QueueLiveActionInput, isProxy: IsProxy): Promise<QueueLiveActionResult> {
  const { request, entry, decision } = input;
  const live: MergeLiveActionDependencies = { ...deps, isProxy };
  if (request.policy.shadow !== false || decision.execution !== 'live') {
    return ended(entry, decision.action, 'none', 'live-deferred');
  }
  spend({ deps, request });
  const owner = await readMergeOwner(deps);
  if (owner !== 'platform') {
    return owner === 'shell' ? ended(entry, decision.action, 'none', 'live-deferred') : ended(entry, 'merge-owner-unknown');
  }
  spend({ deps, request });
  if (await isBlocked(live)) {
    return ended(entry, 'halted');
  }
  const kind = actionKind(decision.action);
  if (kind === null) {
    return ended(entry, decision.action);
  }
  const mismatch = decisionMismatch(input, kind) ?? (hasIdentity(deps, kind) ? null : 'merge-identity-missing');
  return mismatch === null ? act({ deps, live, request, entry, kind }) : ended(entry, mismatch);
}

/** Performs at most one forge action for one decided queue entry. Never throws. */
export async function executeQueueLiveAction(
  deps: QueueLiveActionDependencies,
  input: QueueLiveActionInput,
  isProxy: IsProxy,
): Promise<QueueLiveActionResult> {
  try {
    const prepared = prepareDependencies(deps, isProxy);
    const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
    const top = snapshot.ok ? readExactPlainRecord(snapshot.value, ['request', 'entry', 'decision']) : null;
    const subject = readSubject(top?.request, top?.entry);
    const decision = readActDecision(top?.decision);
    if (prepared === null || subject === null || decision === null) {
      return invalidRequest();
    }
    return await checkAndAct(prepared, { ...subject, decision }, isProxy);
  } catch (error: unknown) {
    return error instanceof CallBudgetSpent ? { kind: 'budget-exhausted' } : invalidRequest();
  }
}

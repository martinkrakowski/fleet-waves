/**
 * One owner-alert delivery tick: every message is claimed in the durable store
 * before delivery, and the claim is cleared with its outcome. A crash between
 * claim and record leaves an unknown outcome, so a later tick repeats that
 * message once under a `.again` claim, and a second crash with `.again` counts
 * it as sent without delivering it again.
 */
import { isStrictIsoInstant } from '../../domain/coordination-records.js';
import { planOwnerAlerts, type OwnerAlertMessage, type OwnerAlertMessageKind,
  type OwnerAlertPlanResult, type OwnerAlertPlanState, type OwnerAlertSignals,
  type OwnerAlertTopic, type OwnerAlertTopicState } from '../../domain/owner-alert-plan.js';
import type { SendOwnerAlertsOutcome, SendOwnerAlertsPort, SendOwnerAlertsRequest,
  SendOwnerAlertsWaiting } from '../ports/in/SendOwnerAlertsPort.in-port.js';
import type { OwnerAlertSignalPort, OwnerAlertSignalReadResult } from '../ports/out/OwnerAlertSignalPort.out-port.js';
import type { OwnerAlertPendingClaim, OwnerAlertStatePort, OwnerAlertStateSaveResult,
  OwnerAlertStoreState } from '../ports/out/OwnerAlertStatePort.out-port.js';
import { OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES,
  type OwnerNotificationDeliveryFailureCode, type OwnerNotificationDeliveryOutcome,
  type OwnerNotificationDeliveryPort } from '../ports/out/OwnerNotificationDeliveryPort.out-port.js';

const CLAIM_AGE_MS = 180_000;
const RETRY_MINUTES = [5, 10, 20, 40] as const;
const MAX_CONFLICT_RESTARTS = 3;
const MAX_RECORD_TRIES = 3;
const UNREADABLE_SOURCE = 'owner-alert-signals';
const DEFAULT_FAILURE_CODE = 'delivery-failed';
/** Fixed, printable ASCII titles: no signal text reaches a title. */
const TITLES: Readonly<Record<OwnerAlertMessageKind, string>> = {
  alert: 'Fleet owner alert', reminder: 'Fleet owner reminder',
  solved: 'Fleet owner alert resolved', morning: 'Fleet owner morning line',
};

export interface OwnerAlertAttention {
  raiseFailure(projectId: string, failureCode: string, consecutiveFailures: number): Promise<void>;
  clearFailure(projectId: string): Promise<void>;
}
export interface SendOwnerAlertsDependencies {
  readonly stateStore: OwnerAlertStatePort;
  readonly signalReader: OwnerAlertSignalPort;
  readonly delivery: OwnerNotificationDeliveryPort;
  readonly newClaimId: () => string;
  readonly attention?: OwnerAlertAttention;
}
interface PreparedTick {
  readonly revision: number; readonly state: OwnerAlertStoreState;
  readonly plan: OwnerAlertPlanResult; readonly crashClaim: OwnerAlertPendingClaim | null;
  readonly baseClaimId: string;
}
/** The one signal read of a tick, shared by its restarts. */
type SignalRead = () => Promise<OwnerAlertSignalReadResult>;
type StepResult = { readonly kind: 'conflict' } |
  { readonly kind: 'outcome'; readonly outcome: SendOwnerAlertsOutcome };
type PreSendResult = { readonly kind: 'saved'; readonly revision: number;
  readonly state: OwnerAlertStoreState } | StepResult;
type StopResult = { readonly kind: 'stop'; readonly reason: 'write-failed' | 'state-unreadable' };
type DeliveryStep = { readonly kind: 'ok' | 'failure-recorded';
  readonly revision: number; readonly state: OwnerAlertStoreState } | StepResult | StopResult;

const completed = (sent: number, failed: number, waiting: SendOwnerAlertsWaiting): SendOwnerAlertsOutcome =>
  ({ outcome: 'completed', sent, failed, waiting });

function parseInstant(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
function isActiveClaim(claim: OwnerAlertPendingClaim | null, nowMs: number): boolean {
  if (claim === null) return false;
  const claimedMs = parseInstant(claim.claimedAtIso);
  return claimedMs !== null && claimedMs <= nowMs && nowMs - claimedMs < CLAIM_AGE_MS;
}
function retryWaitMs(state: OwnerAlertStoreState, nowMs: number): number {
  const n = state.consecutiveSendFailures;
  if (n <= 0) return 0;
  const lastMs = parseInstant(state.lastFailureAtIso);
  if (lastMs === null) return 0;
  const minutes = n <= RETRY_MINUTES.length ? RETRY_MINUTES[n - 1] : 60;
  return Math.max(0, minutes * 60_000 - (nowMs - lastMs));
}
function signalsFrom(result: OwnerAlertSignalReadResult): OwnerAlertSignals {
  if (result.outcome === 'ok') return result.signals;
  return { unreadableSources: result.unreadableSources.length > 0 ? result.unreadableSources : [UNREADABLE_SOURCE] };
}
/** Plan state in which only the counted prefix of planned messages took effect. */
function planStateForSentMessages(
  previous: OwnerAlertPlanState, next: OwnerAlertPlanState, unsent: readonly OwnerAlertMessage[],
): OwnerAlertPlanState {
  if (unsent.length === 0) return next;
  const topics = { ...next.topics } as Record<OwnerAlertTopic, OwnerAlertTopicState>;
  const recent = [...next.recentSentAtIsos];
  let { lastMorningLineDate, toldHolds } = next;
  for (const message of unsent) {
    for (const topic of message.topics) {
      const before = previous.topics[topic];
      const after = topics[topic];
      topics[topic] = { active: after.active, announced: before.announced,
        firstEmptyAtIso: before.firstEmptyAtIso, lastSentAtIso: before.lastSentAtIso,
        unreadableStreak: after.unreadableStreak };
    }
    if (message.topics.includes('merge-held')) toldHolds = previous.toldHolds;
    if (message.kind === 'morning') lastMorningLineDate = previous.lastMorningLineDate;
    if (recent.length > 0) recent.pop();
  }
  return { topics, recentSentAtIsos: recent, lastMorningLineDate, toldHolds };
}
function sameMessage(claim: OwnerAlertPendingClaim, message: OwnerAlertMessage): boolean {
  return claim.kind === message.kind && claim.topics.length === message.topics.length &&
    claim.topics.every((topic, i) => topic === message.topics[i]);
}
/** The message of a crashed claim goes first, so its outcome is stored before another message can fail. */
function crashedMessageFirst(plan: OwnerAlertPlanResult, claim: OwnerAlertPendingClaim | null): OwnerAlertPlanResult {
  if (claim === null) return plan;
  const crashed = plan.messages.filter((message) => sameMessage(claim, message));
  return { ...plan, messages: [...crashed, ...plan.messages.filter((message) => !crashed.includes(message))] };
}
function isSuppressedRepeat(claim: OwnerAlertPendingClaim | null, message: OwnerAlertMessage): boolean {
  return claim !== null && claim.claimId.endsWith('.again') && sameMessage(claim, message);
}
function claimIdFor(tick: PreparedTick, message: OwnerAlertMessage): string {
  const crash = tick.crashClaim;
  return crash !== null && !crash.claimId.endsWith('.again') && sameMessage(crash, message)
    ? `${tick.baseClaimId}.again` : tick.baseClaimId;
}
function isDeliveryFailureCode(code: unknown): code is OwnerNotificationDeliveryFailureCode {
  return typeof code === 'string' &&
    (OWNER_NOTIFICATION_DELIVERY_FAILURE_CODES as readonly string[]).includes(code);
}

export class SendOwnerAlertsUseCase implements SendOwnerAlertsPort {
  constructor(private readonly deps: SendOwnerAlertsDependencies) {}

  async execute(request: SendOwnerAlertsRequest): Promise<SendOwnerAlertsOutcome> {
    try {
      if (request?.policy?.enabled !== true) return { outcome: 'disabled' };
      if (!isStrictIsoInstant(request.nowIso)) return { outcome: 'refused', reason: 'invalid-clock' };
      let reading: Promise<OwnerAlertSignalReadResult> | null = null;
      const signalsOnce = () => (reading ??= this.readSignals(request.nowIso));
      let conflicts = 0;
      for (;;) {
        const step = await this.run(request, signalsOnce);
        if (step.kind === 'outcome') return step.outcome;
        conflicts += 1;
        if (conflicts > MAX_CONFLICT_RESTARTS) return { outcome: 'refused', reason: 'conflict-exhausted' };
      }
    } catch {
      return { outcome: 'refused', reason: 'state-unreadable' };
    }
  }
  private async run(request: SendOwnerAlertsRequest, signalsOnce: SignalRead): Promise<StepResult> {
    const prepared = await this.prepare(request, signalsOnce);
    if (prepared.kind !== 'tick') return prepared;
    return this.deliver(request, prepared.tick);
  }
  /** Read the signals once per tick; a failed read is an unreadable tick, never clear. */
  private async readSignals(nowIso: string): Promise<OwnerAlertSignalReadResult> {
    try { return await this.deps.signalReader.readSignals(nowIso); }
    catch { return { outcome: 'unreadable', unreadableSources: [UNREADABLE_SOURCE] }; }
  }
  private async safeRead() {
    try { return await this.deps.stateStore.read(); }
    catch { return { outcome: 'unreadable' as const, reason: 'io-error' as const }; }
  }
  private async safeSave(revision: number, state: OwnerAlertStoreState): Promise<OwnerAlertStateSaveResult> {
    try { return await this.deps.stateStore.save(revision, state); }
    catch { return { outcome: 'write-failed', reason: 'io-error' }; }
  }
  private composeState(
    state: OwnerAlertStoreState, plan: OwnerAlertPlanResult, counted: number,
    pendingClaim: OwnerAlertPendingClaim | null,
  ): OwnerAlertStoreState {
    return { ...state,
      planState: planStateForSentMessages(state.planState, plan.nextState, plan.messages.slice(counted)),
      pendingClaim };
  }
  private async saveBeforeSend(revision: number, state: OwnerAlertStoreState): Promise<PreSendResult> {
    const saved = await this.safeSave(revision, state);
    if (saved.outcome === 'saved') return { kind: 'saved', revision: saved.revision, state };
    if (saved.outcome === 'conflict') return { kind: 'conflict' };
    return { kind: 'outcome', outcome: { outcome: 'refused',
      reason: saved.outcome === 'unreadable' ? 'state-unreadable' : 'write-failed' } };
  }
  /** Steps 3 to 7 and 9: read state and signals, guard fresh claims, plan, wait or save. */
  private async prepare(request: SendOwnerAlertsRequest, signalsOnce: SignalRead):
    Promise<StepResult | { kind: 'tick'; tick: PreparedTick }> {
    const read = await this.safeRead();
    if (read.outcome !== 'ok') return { kind: 'outcome', outcome: { outcome: 'refused', reason: 'state-unreadable' } };
    const signalsResult = await signalsOnce();
    const nowMs = Date.parse(request.nowIso);
    const claim = read.state.pendingClaim;
    if (isActiveClaim(claim, nowMs)) return { kind: 'outcome', outcome: completed(0, 0, 'claim-in-progress') };
    const plan = crashedMessageFirst(
      planOwnerAlerts(signalsFrom(signalsResult), request.policy, read.state.planState, request.nowIso), claim);
    // A claim whose message is not planned any more is over; kept, it would swallow a later new message.
    const openClaim = claim !== null && plan.messages.some((message) => sameMessage(claim, message)) ? claim : null;
    const waiting = retryWaitMs(read.state, nowMs) > 0 ? 'retry-later' : 'none';
    if (waiting === 'retry-later' || plan.messages.length === 0) {
      const saved = await this.saveBeforeSend(read.revision,
        this.composeState(read.state, plan, 0, openClaim));
      if (saved.kind === 'saved') {
        if (waiting === 'none') await this.clearIfNeeded(request, saved.revision, saved.state);
        return { kind: 'outcome', outcome: completed(0, 0, waiting) };
      }
      return saved;
    }
    return { kind: 'tick', tick: { revision: read.revision, state: read.state, plan,
      crashClaim: openClaim, baseClaimId: this.deps.newClaimId() } };
  }
  private async deliver(request: SendOwnerAlertsRequest, tick: PreparedTick): Promise<StepResult> {
    let revision = tick.revision;
    let state = tick.state;
    let sent = 0;
    let failed = 0;
    const messages = tick.plan.messages;
    let first = 0;
    if (messages.length > 0 && isSuppressedRepeat(tick.crashClaim, messages[0])) {
      // Stored before anything is sent, so no later failure can forget it.
      // The claim does not say which holds its message named: they stay untold, as one may be new since.
      const counted = this.composeState(state, tick.plan, 1, null);
      const saved = await this.saveBeforeSend(revision,
        { ...counted, planState: { ...counted.planState, toldHolds: state.planState.toldHolds } });
      if (saved.kind !== 'saved') return saved;
      revision = saved.revision;
      state = saved.state;
      sent = 1;
      first = 1;
    }
    for (let index = first; index < messages.length; index += 1) {
      const step = await this.deliverOne(request, tick, index, revision, state, index > first);
      if (step.kind === 'conflict') return { kind: 'conflict' };
      if (step.kind === 'stop') return { kind: 'outcome', outcome: { outcome: 'refused', reason: step.reason } };
      if (step.kind === 'outcome') return step;
      revision = step.revision;
      state = step.state;
      if (step.kind === 'failure-recorded') {
        failed += 1;
        return { kind: 'outcome', outcome: { outcome: 'completed', sent, failed, waiting: 'none' } };
      }
      sent += 1;
    }
    await this.clearIfNeeded(request, revision, state);
    return { kind: 'outcome', outcome: { outcome: 'completed', sent, failed, waiting: 'none' } };
  }
  private async deliverOne(request: SendOwnerAlertsRequest, tick: PreparedTick, index: number,
    revision: number, state: OwnerAlertStoreState, hasSentBefore: boolean): Promise<DeliveryStep> {
    const message = tick.plan.messages[index];
    const claimId = claimIdFor(tick, message);
    const claim: OwnerAlertPendingClaim = {
      claimId, kind: message.kind, topics: message.topics, claimedAtIso: request.nowIso };
    const claimed = await this.claimSave(revision,
      this.composeState(state, tick.plan, index, claim), claimId, hasSentBefore);
    if (claimed.kind !== 'saved') return claimed;
    const answer = await this.send(message);
    const failures = state.consecutiveSendFailures + 1;
    // A repeat that failed was not delivered: the crash it repeats stays known, so the next try is still the one repeat.
    const claimAfterFailure = claimId.endsWith('.again') ? tick.crashClaim : null;
    const recordState = this.recordState(tick, request, state, index, answer, failures, claimAfterFailure);
    const record = await this.saveRecord(claimed.revision, claimId, recordState);
    if (!record.ok) return { kind: 'stop', reason: record.reason };
    if (answer.outcome !== 'delivered') {
      await this.raiseIfNeeded(request, recordState.lastFailureCode ?? DEFAULT_FAILURE_CODE, failures);
      // A first failure behind a success: the item of the streak before it is over.
      if (failures === 1 && state.lastFailureCode !== null && await this.clearItem(request, record.revision)) {
        await this.restoreFailureItem(request);
      }
      return { kind: 'failure-recorded', revision: record.revision, state: record.state };
    }
    return { kind: 'ok', revision: record.revision, state: record.state };
  }
  private async claimSave(revision: number, claimState: OwnerAlertStoreState, claimId: string,
    hasSentBefore: boolean): Promise<{ readonly kind: 'saved'; readonly revision: number } | StepResult | StopResult> {
    const saved = await this.safeSave(revision, claimState);
    if (saved.outcome === 'saved') return { kind: 'saved', revision: saved.revision };
    if (saved.outcome === 'conflict') {
      return hasSentBefore ? { kind: 'stop', reason: 'write-failed' } : { kind: 'conflict' };
    }
    if (saved.outcome === 'unreadable') return { kind: 'stop', reason: 'state-unreadable' };
    if (saved.outcome === 'write-failed') {
      const reread = await this.safeRead();
      if (reread.outcome === 'ok' && reread.state.pendingClaim?.claimId === claimId) {
        return { kind: 'saved', revision: reread.revision };
      }
    }
    return { kind: 'stop', reason: 'write-failed' };
  }
  private async send(message: OwnerAlertMessage): Promise<OwnerNotificationDeliveryOutcome> {
    try {
      return await this.deps.delivery.deliverOwnerNotification({ title: TITLES[message.kind], body: message.text });
    } catch {
      return { outcome: 'unavailable', reason: 'delivery-failed' };
    }
  }
  private recordState(tick: PreparedTick, request: SendOwnerAlertsRequest, state: OwnerAlertStoreState,
    index: number, answer: OwnerNotificationDeliveryOutcome, failures: number,
    claimAfterFailure: OwnerAlertPendingClaim | null): OwnerAlertStoreState {
    const counted = answer.outcome === 'delivered' ? index + 1 : index;
    const planState = planStateForSentMessages(state.planState, tick.plan.nextState,
      tick.plan.messages.slice(counted));
    if (answer.outcome === 'delivered') {
      return { ...state, planState, pendingClaim: null, consecutiveSendFailures: 0,
        lastSuccessAtIso: request.nowIso };
    }
    const code = answer.outcome === 'unavailable' && isDeliveryFailureCode(answer.code)
      ? answer.code : DEFAULT_FAILURE_CODE;
    return { ...state, planState, pendingClaim: claimAfterFailure, consecutiveSendFailures: failures,
      lastFailureAtIso: request.nowIso, lastFailureCode: code };
  }
  private async saveRecord(revision: number, claimId: string, nextState: OwnerAlertStoreState): Promise<
    { readonly ok: true; readonly revision: number; readonly state: OwnerAlertStoreState } |
    { readonly ok: false; readonly reason: 'write-failed' }> {
    for (let attempt = 0; attempt < MAX_RECORD_TRIES; attempt += 1) {
      const saved = await this.safeSave(revision, nextState);
      if (saved.outcome === 'saved') return { ok: true, revision: saved.revision, state: nextState };
      if (saved.outcome !== 'conflict' && saved.outcome !== 'write-failed') return { ok: false, reason: 'write-failed' };
      const reread = await this.safeRead();
      if (reread.outcome !== 'ok' || reread.state.pendingClaim?.claimId !== claimId) {
        return { ok: false, reason: 'write-failed' };
      }
      revision = reread.revision;
    }
    return { ok: false, reason: 'write-failed' };
  }
  private async raiseIfNeeded(request: SendOwnerAlertsRequest, failureCode: string, failures: number): Promise<void> {
    if (failures < 3 || this.deps.attention === undefined) return;
    try { await this.deps.attention.raiseFailure(request.projectId, failureCode, failures); }
    catch { /* An attention failure never changes the delivery outcome. */ }
  }
  /** After a success: remove the item of the ended streak, and forget its code only when that worked. */
  private async clearIfNeeded(request: SendOwnerAlertsRequest, revision: number,
    state: OwnerAlertStoreState): Promise<void> {
    if (state.consecutiveSendFailures !== 0 || state.lastFailureCode === null) return;
    if (!(await this.clearItem(request, revision))) return;
    const saved = await this.safeSave(revision, { ...state, lastFailureCode: null });
    if (saved.outcome !== 'saved') await this.restoreFailureItem(request);
  }
  /** Removes the item while the store still holds this tick's own write; false when it was not removed. */
  private async clearItem(request: SendOwnerAlertsRequest, revision: number): Promise<boolean> {
    if (this.deps.attention === undefined) return false;
    const current = await this.safeRead();
    if (current.outcome !== 'ok' || current.revision !== revision) return false;
    try { await this.deps.attention.clearFailure(request.projectId); }
    catch { return false; }
    return true;
  }
  /** An overlapping failure write after a stale clear must keep its attention item. */
  private async restoreFailureItem(request: SendOwnerAlertsRequest): Promise<void> {
    if (this.deps.attention === undefined) return;
    const current = await this.safeRead();
    if (current.outcome !== 'ok' || current.state.consecutiveSendFailures < 3 ||
        current.state.lastFailureCode === null) {
      return;
    }
    try {
      await this.deps.attention.raiseFailure(request.projectId, current.state.lastFailureCode,
        current.state.consecutiveSendFailures);
    } catch { /* An attention failure never changes the delivery outcome. */ }
  }
}

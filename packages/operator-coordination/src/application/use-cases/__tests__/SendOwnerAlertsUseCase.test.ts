import { describe, expect, it } from 'vitest';

import {
  initialOwnerAlertPlanState, planOwnerAlerts,
  type OwnerAlertPlanPolicy, type OwnerAlertPlanState, type OwnerAlertSignals,
  type OwnerAlertTopicState,
} from '../../../domain/owner-alert-plan.js';
import type { SendOwnerAlertsPort, SendOwnerAlertsRequest, SendOwnerAlertsWaiting } from '../../ports/in/SendOwnerAlertsPort.in-port.js';
import type { OwnerAlertSignalPort, OwnerAlertSignalReadResult } from '../../ports/out/OwnerAlertSignalPort.out-port.js';
import {
  initialOwnerAlertStoreState,
  type OwnerAlertStatePort, type OwnerAlertStateReadResult, type OwnerAlertStateSaveResult,
  type OwnerAlertStoreState,
} from '../../ports/out/OwnerAlertStatePort.out-port.js';
import type {
  OwnerNotificationDeliveryOutcome, OwnerNotificationDeliveryPort, OwnerNotificationMessage,
} from '../../ports/out/OwnerNotificationDeliveryPort.out-port.js';
import { SendOwnerAlertsUseCase } from '../SendOwnerAlertsUseCase.use-case.js';

const NOON = '2026-03-10T16:00:00Z';
const POLICY: OwnerAlertPlanPolicy = { enabled: true };
const req = (nowIso = NOON, policy: OwnerAlertPlanPolicy = POLICY): SendOwnerAlertsRequest =>
  ({ nowIso, policy, projectId: 'demo' });
const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const topic = (o: Partial<OwnerAlertTopicState> = {}): OwnerAlertTopicState =>
  ({ active: false, announced: false, firstEmptyAtIso: null, lastSentAtIso: null, unreadableStreak: 0, ...o });
const planState = (o: Partial<OwnerAlertPlanState> = {}): OwnerAlertPlanState =>
  ({ ...initialOwnerAlertPlanState(), ...o });
const storeState = (o: Partial<OwnerAlertStoreState> = {}): OwnerAlertStoreState =>
  ({ ...initialOwnerAlertStoreState(), ...o });
const done = (sent = 0, failed = 0, waiting: SendOwnerAlertsWaiting = 'none') =>
  ({ outcome: 'completed', sent, failed, waiting });

/** In-memory state store that really compares the expected revision on every save. */
class MemoryStore implements OwnerAlertStatePort {
  revision = 0; state = initialOwnerAlertStoreState(); reads = 0; saves = 0;
  failRead = false; failSave: OwnerAlertStateSaveResult | null = null;
  onSave?: (expectedRevision: number, nextState: OwnerAlertStoreState) => OwnerAlertStateSaveResult | undefined;
  async read(): Promise<OwnerAlertStateReadResult> {
    this.reads += 1;
    if (this.failRead) return { outcome: 'unreadable', reason: 'io-error' };
    return { outcome: 'ok', revision: this.revision, state: this.state };
  }
  async save(expectedRevision: number, nextState: OwnerAlertStoreState): Promise<OwnerAlertStateSaveResult> {
    this.saves += 1;
    const override = this.onSave?.(expectedRevision, nextState);
    if (override !== undefined) return override;
    if (this.failSave) return this.failSave;
    if (expectedRevision !== this.revision) return { outcome: 'conflict', currentRevision: this.revision };
    this.state = nextState; this.revision += 1;
    return { outcome: 'saved', revision: this.revision };
  }
  seed(state: OwnerAlertStoreState, revision = 1): void { this.state = state; this.revision = revision; }
}

class Signals implements OwnerAlertSignalPort {
  calls: string[] = [];
  constructor(private readonly result: OwnerAlertSignalReadResult | Error) {}
  async readSignals(nowIso: string): Promise<OwnerAlertSignalReadResult> {
    this.calls.push(nowIso);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

class Delivery implements OwnerNotificationDeliveryPort {
  attempts: OwnerNotificationMessage[] = [];
  answers: Array<OwnerNotificationDeliveryOutcome | Error> = [];
  async deliverOwnerNotification(message: OwnerNotificationMessage): Promise<OwnerNotificationDeliveryOutcome> {
    this.attempts.push(message);
    const answer = this.answers.shift() ?? { outcome: 'delivered' };
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

function makeAttention() {
  return {
    raised: [] as string[],
    cleared: [] as string[],
    failClear: false,
    async raiseFailure(projectId: string, code: string, count: number) {
      this.raised.push(`${projectId}:${code}:${count}`);
    },
    async clearFailure(projectId: string) {
      if (this.failClear) throw new Error('unavailable');
      this.cleared.push(projectId);
    },
  };
}

function setup(opts: { state?: OwnerAlertStoreState; signals?: OwnerAlertSignalReadResult | Error } = {}) {
  const store = new MemoryStore();
  if (opts.state !== undefined) store.seed(opts.state);
  const signals = new Signals(opts.signals ?? { outcome: 'ok', signals: {} });
  const delivery = new Delivery();
  const attention = makeAttention();
  let counter = 0;
  const useCase: SendOwnerAlertsPort = new SendOwnerAlertsUseCase({
    stateStore: store, signalReader: signals, delivery,
    newClaimId: () => `claim-${++counter}`, attention,
  });
  return { useCase, store, signals, delivery, attention };
}

/** A state whose solved message and morning line are both due at NOON. */
const TWO_SIGNALS: OwnerAlertSignals = { activeRunsCount: 2 };
const TWO_STATE = planState({
  lastMorningLineDate: '2026-03-09',
  topics: {
    ...initialOwnerAlertPlanState().topics,
    'runs-stopped': topic({
      announced: true, firstEmptyAtIso: '2026-03-10T15:30:00Z', lastSentAtIso: '2026-03-10T13:00:00Z',
    }),
  },
});
const twoPlan = () => planOwnerAlerts(TWO_SIGNALS, POLICY, TWO_STATE, NOON);

describe('SendOwnerAlertsUseCase', () => {  it('returns disabled without calling any dependency when the policy is off', async () => {
    for (const policy of [{}, { enabled: false }]) {
      const { useCase, store, signals, delivery, attention } = setup();
      expect(await useCase.execute(req(NOON, policy))).toEqual({ outcome: 'disabled' });
      expect([store.reads, store.saves, signals.calls.length, delivery.attempts.length,
        attention.raised.length, attention.cleared.length]).toEqual([0, 0, 0, 0, 0, 0]);
    }
  });
  it('refuses a clock on 30 February and accepts a leap day', async () => {
    const invalid = setup();
    expect(await invalid.useCase.execute(req('2026-02-30T10:00:00Z')))
      .toEqual({ outcome: 'refused', reason: 'invalid-clock' });
    expect([invalid.store.reads, invalid.signals.calls.length]).toEqual([0, 0]);
    const leap = setup();
    expect(await leap.useCase.execute(req('2024-02-29T10:00:00Z'))).toEqual(done());
    expect(leap.signals.calls).toEqual(['2024-02-29T10:00:00Z']);
  });
  it('sends nothing when the state cannot be read or the claim cannot be stored', async () => {
    const unreadable = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    unreadable.store.failRead = true;
    expect(await unreadable.useCase.execute(req())).toEqual({ outcome: 'refused', reason: 'state-unreadable' });
    expect(unreadable.delivery.attempts).toEqual([]);
    expect(unreadable.signals.calls).toEqual([]);

    const denied = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    denied.store.onSave = () => {
      denied.store.seed(storeState({ pendingClaim: {
        claimId: 'other-claim', kind: 'alert', topics: ['credit-low'], claimedAtIso: NOON,
      } }), denied.store.revision + 1);
      return { outcome: 'write-failed', reason: 'io-error' };
    };
    expect(await denied.useCase.execute(req())).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(denied.delivery.attempts).toEqual([]);
  });
  it('sends once when the claim save reports a failed write although the claim is stored', async () => {
    const { useCase, store, signals, delivery } = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    store.onSave = (expectedRevision, nextState) => {
      if (store.saves === 1) {
        store.seed(nextState, expectedRevision + 1);
        return { outcome: 'write-failed', reason: 'io-error' };
      }
      return undefined;
    };
    expect(await useCase.execute(req())).toEqual(done(1));
    expect(signals.calls).toEqual([NOON]);
    expect(delivery.attempts.map((m) => m.body)).toEqual(['The model credit is low.']);
    expect(store.state.pendingClaim).toBeNull();
    expect(store.state.planState.topics['credit-low'].announced).toBe(true);
  });
  it('repeats a message once after a crash behind the send and not a second time', async () => {
    const { useCase, store, delivery } = setup({
      state: storeState({ planState: TWO_STATE, pendingClaim: {
        claimId: 'crashed-before-record', kind: 'solved', topics: ['runs-stopped'], claimedAtIso: at(NOON, -4),
      } }),
      signals: { outcome: 'ok', signals: TWO_SIGNALS },
    });
    const plan = twoPlan();
    expect(plan.messages.map((m) => m.kind)).toEqual(['solved', 'morning']);
    expect(await useCase.execute(req())).toEqual(done(2));
    expect(delivery.attempts.map((m) => m.body)).toEqual(plan.messages.map((m) => m.text));
    expect(store.state.pendingClaim).toBeNull();
    expect(store.state.planState).toEqual(plan.nextState);
    expect(await useCase.execute(req(at(NOON, 5)))).toEqual(done());
    expect(delivery.attempts).toHaveLength(2);
  });
  it('never sends a second repeat when the stored claim already ended with .again', async () => {
    const plan = twoPlan();
    const { useCase, store, delivery } = setup({
      state: storeState({ planState: TWO_STATE, pendingClaim: {
        claimId: 'crashed-claim.again', kind: 'solved', topics: ['runs-stopped'], claimedAtIso: at(NOON, -4),
      } }),
      signals: { outcome: 'ok', signals: TWO_SIGNALS },
    });
    expect(await useCase.execute(req())).toEqual(done(2));
    expect(delivery.attempts.map((m) => m.body)).toEqual([plan.messages[1].text]);
    expect(store.state.pendingClaim).toBeNull();
    expect(store.state.planState).toEqual(plan.nextState);
    expect(await useCase.execute(req(at(NOON, 5)))).toEqual(done());
    expect(delivery.attempts).toHaveLength(1);
  });
  it('keeps a held merge untold when its message fails and tells it at the next try', async () => {
    const mergesHeld = ['00000000000000a1'];
    const { useCase, store, delivery } = setup({ signals: { outcome: 'ok', signals: { mergesHeld } } });
    delivery.answers = [{ outcome: 'unavailable', reason: 'delivery-failed' }];
    expect(await useCase.execute(req())).toEqual(done(0, 1));
    expect(store.state.planState.toldHolds).toEqual([]);
    expect(await useCase.execute(req(at(NOON, 5)))).toEqual(done(1));
    expect(store.state.planState.toldHolds).toEqual(mergesHeld);
    expect(await useCase.execute(req(at(NOON, 10)))).toEqual(done());
    expect(delivery.attempts).toHaveLength(2);
  });
  it('tells a held merge at the next tick when a second repeat was left out', async () => {
    const mergesHeld = ['00000000000000a1'];
    const { useCase, store, delivery } = setup({
      state: storeState({ pendingClaim: {
        claimId: 'crashed.again', kind: 'alert', topics: ['merge-held'], claimedAtIso: at(NOON, -4) } }),
      signals: { outcome: 'ok', signals: { mergesHeld } },
    });
    expect(await useCase.execute(req())).toEqual(done(1));
    expect(delivery.attempts).toEqual([]);
    for (const minute of [5, 10]) await useCase.execute(req(at(NOON, minute)));
    expect(delivery.attempts.map(({ body }) => body)).toEqual(['1 merge is held and needs a decision.']);
    expect(store.state.planState.toldHolds).toEqual(mergesHeld);
  });
  it('marks the repeat as such and repeats no more when it fails first and crashes later', async () => {
    const { useCase, store, delivery } = setup({
      state: storeState({ pendingClaim: {
        claimId: 'crashed', kind: 'alert', topics: ['credit-low'], claimedAtIso: at(NOON, -3) } }),
      signals: { outcome: 'ok', signals: { creditLow: true } },
    });
    const claims: Array<string | undefined> = [];
    store.onSave = (_revision, next) => { claims.push(next.pendingClaim?.claimId); return undefined; };
    delivery.answers = [{ outcome: 'unavailable', reason: 'hidden', code: 'server-error' }];
    expect(await useCase.execute(req())).toEqual(done(0, 1));
    expect(claims).toEqual(['claim-1.again', 'crashed']);
    // The next try is claimed as the repeat again; the process ends before its outcome is stored.
    store.onSave = (revision, next) => {
      if (next.pendingClaim !== null) return undefined;
      return { outcome: 'conflict', currentRevision: revision + 1 };
    };
    expect(await useCase.execute(req(at(NOON, 5)))).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(store.state.pendingClaim?.claimId).toBe('claim-2.again');
    store.onSave = undefined;
    expect(await useCase.execute(req(at(NOON, 65)))).toEqual(done(1));
    expect(delivery.attempts).toHaveLength(2);
    expect(store.state.pendingClaim).toBeNull();
  });
  it('drops a crashed claim once its message is not planned any more so that a new one is sent', async () => {
    for (const claimId of ['crashed', 'crashed.again']) {
      const old = setup({ state: storeState({ pendingClaim: {
        claimId, kind: 'alert', topics: ['credit-low'], claimedAtIso: at(NOON, -4) } }) });
      expect(await old.useCase.execute(req()), claimId).toEqual(done());
      expect(old.store.state.pendingClaim, claimId).toBeNull();
      const next = setup({ state: old.store.state, signals: { outcome: 'ok', signals: { creditLow: true } } });
      expect(await next.useCase.execute(req(at(NOON, 60))), claimId).toEqual(done(1));
      expect(next.delivery.attempts, claimId).toHaveLength(1);
    }
  });
  it('remembers a counted repeat when another message of the same tick fails', async () => {
    const { useCase, store, delivery } = setup({
      state: storeState({ planState: TWO_STATE, pendingClaim: {
        claimId: 'crashed.again', kind: 'morning', topics: twoPlan().messages[1].topics, claimedAtIso: at(NOON, -4) } }),
      signals: { outcome: 'ok', signals: TWO_SIGNALS },
    });
    const solved = twoPlan().messages[0].text;
    delivery.answers = [{ outcome: 'unavailable', reason: 'hidden', code: 'server-error' }];
    expect(await useCase.execute(req())).toEqual(done(1, 1));
    expect(store.state.planState.lastMorningLineDate).toBe('2026-03-10');
    expect(await useCase.execute(req(at(NOON, 5)))).toEqual(done(1));
    expect(delivery.attempts.map((m) => m.body)).toEqual([solved, solved]);
  });
  it('treats a claim of exactly three minutes and one from the future as left by a crash', async () => {
    for (const minutes of [-3, 1]) {
      const { useCase, delivery } = setup({
        state: storeState({ pendingClaim: {
          claimId: 'crashed', kind: 'alert', topics: ['credit-low'], claimedAtIso: at(NOON, minutes) } }),
        signals: { outcome: 'ok', signals: { creditLow: true } },
      });
      expect(await useCase.execute(req()), String(minutes)).toEqual(done(1));
      expect(delivery.attempts, String(minutes)).toHaveLength(1);
    }
  });
  it('sends nothing while a claim is younger than three minutes', async () => {
    const { useCase, store, delivery } = setup({
      state: storeState({ pendingClaim: {
        claimId: 'another-tick', kind: 'alert', topics: ['credit-low'], claimedAtIso: at(NOON, -2),
      } }),
      signals: { outcome: 'ok', signals: { creditLow: true } },
    });
    expect(await useCase.execute(req())).toEqual(done(0, 0, 'claim-in-progress'));
    expect(delivery.attempts).toEqual([]);
    expect(store.saves).toBe(0);
  });
  it('counts only the delivered message when the second of two fails', async () => {
    const plan = twoPlan();
    const { useCase, store, delivery } = setup({
      state: storeState({ planState: TWO_STATE }), signals: { outcome: 'ok', signals: TWO_SIGNALS },
    });
    delivery.answers.push(
      { outcome: 'delivered' },
      { outcome: 'unavailable', reason: 'private transport detail', code: 'timeout' },
    );
    expect(await useCase.execute(req())).toEqual(done(1, 1));
    expect(delivery.attempts.map((m) => m.body)).toEqual(plan.messages.map((m) => m.text));
    expect(store.state.planState.recentSentAtIsos).toEqual([NOON]);
    expect(store.state.planState.lastMorningLineDate).toBe('2026-03-09');
    expect(store.state.planState.topics['runs-stopped'].announced).toBe(false);
    expect(store.state.planState.topics['runs-stopped'].active).toBe(plan.nextState.topics['runs-stopped'].active);
    expect(store.state.planState.topics['runs-stopped'].unreadableStreak).toBe(
      plan.nextState.topics['runs-stopped'].unreadableStreak);
    expect(store.state.pendingClaim).toBeNull();
    expect(store.state.consecutiveSendFailures).toBe(1);
    expect(store.state.lastFailureAtIso).toBe(NOON);
    expect(store.state.lastFailureCode).toBe('timeout');
    expect(JSON.stringify(store.state)).not.toContain('private transport detail');
  });
  it('resets the failure count between messages after a success', async () => {
    const plan = twoPlan();
    const { useCase, store, delivery, attention } = setup({
      state: storeState({
        planState: TWO_STATE, consecutiveSendFailures: 2,
        lastFailureAtIso: at(NOON, -11), lastFailureCode: 'timeout',
      }),
      signals: { outcome: 'ok', signals: TWO_SIGNALS },
    });
    delivery.answers.push(
      { outcome: 'delivered' },
      { outcome: 'unavailable', reason: 'hidden', code: 'server-error' },
    );
    expect(await useCase.execute(req())).toEqual(done(1, 1));
    expect(delivery.attempts.map((m) => m.body)).toEqual(plan.messages.map((m) => m.text));
    expect(store.state.consecutiveSendFailures).toBe(1);
    expect(store.state.lastFailureCode).toBe('server-error');
    expect(attention.raised).toEqual([]);
  });
  it('does not clear a failure item written after this tick succeeded', async () => {
    const { useCase, store, signals, delivery, attention } = setup({
      state: storeState({ consecutiveSendFailures: 0, lastFailureCode: 'timeout' }),
      signals: { outcome: 'ok', signals: { creditLow: true } },
    });
    store.onSave = (expectedRevision, nextState) => {
      const isSuccessRecord = nextState.pendingClaim === null &&
        nextState.lastSuccessAtIso === NOON && nextState.lastFailureCode === 'timeout';
      if (!isSuccessRecord) return undefined;
      const overlap = storeState({
        ...nextState, consecutiveSendFailures: 3,
        lastFailureCode: 'server-error', lastFailureAtIso: at(NOON, 1),
      });
      store.seed(overlap, expectedRevision + 2);
      attention.raised.push('demo:server-error:3');
      return { outcome: 'saved', revision: expectedRevision + 1 };
    };
    expect(await useCase.execute(req())).toEqual(done(1));
    expect(delivery.attempts).toHaveLength(1);
    expect(signals.calls).toEqual([NOON]);
    expect(attention.cleared).toEqual([]);
    expect(store.state.consecutiveSendFailures).toBe(3);
    expect(store.state.lastFailureCode).toBe('server-error');
  });
  it('removes the item of an ended streak when the second message of the same tick fails', async () => {
    const ended = { planState: TWO_STATE, consecutiveSendFailures: 4,
      lastFailureAtIso: at(NOON, -90), lastFailureCode: 'timeout' as const };
    const failing = { outcome: 'unavailable', reason: 'hidden', code: 'server-error' } as const;
    const { useCase, store, delivery, attention } = setup({
      state: storeState(ended), signals: { outcome: 'ok', signals: TWO_SIGNALS } });
    delivery.answers = [{ outcome: 'delivered' }, failing];
    expect(await useCase.execute(req())).toEqual(done(1, 1));
    expect([attention.cleared, attention.raised]).toEqual([['demo'], []]);
    expect([store.state.consecutiveSendFailures, store.state.lastFailureCode]).toEqual([1, 'server-error']);

    const stuck = setup({ state: storeState(ended), signals: { outcome: 'ok', signals: TWO_SIGNALS } });
    stuck.delivery.answers = [{ outcome: 'delivered' }, failing];
    stuck.attention.failClear = true;
    expect(await stuck.useCase.execute(req())).toEqual(done(1, 1));
    stuck.attention.failClear = false;
    expect(await stuck.useCase.execute(req(at(NOON, 10)))).toEqual(done(1));
    expect(stuck.attention.cleared).toEqual(['demo']);
    expect(stuck.store.state.lastFailureCode).toBeNull();
  });
  it('puts the item back when the save after a clear fails and another tick stored a long streak', async () => {
    for (const outcome of ['write-failed', 'conflict'] as const) {
      const { useCase, store, attention } = setup({
        state: storeState({ lastFailureCode: 'timeout', lastFailureAtIso: at(NOON, -90) }) });
      const clear = attention.clearFailure.bind(attention);
      attention.clearFailure = async (projectId: string) => {
        await clear(projectId);
        store.seed(storeState({ consecutiveSendFailures: 3, lastFailureCode: 'server-error', lastFailureAtIso: NOON }), 9);
        store.onSave = () => outcome === 'conflict'
          ? { outcome, currentRevision: 9 } : { outcome, reason: 'io-error' };
      };
      expect(await useCase.execute(req()), outcome).toEqual(done());
      expect(attention.raised, outcome).toEqual(['demo:server-error:3']);
    }
  });
  it('waits 5, 10, 20, 40 and then 60 minutes after failed sends', async () => {
    for (const [index, wait] of [5, 10, 20, 40, 60].entries()) {
      const { useCase, store, delivery } = setup({
        state: storeState({ consecutiveSendFailures: index + 1, lastFailureAtIso: at(NOON, -(wait - 1)), lastFailureCode: 'server-error' }),
        signals: { outcome: 'ok', signals: { creditLow: true } },
      });
      expect(await useCase.execute(req())).toEqual(done(0, 0, 'retry-later'));
      expect(delivery.attempts).toEqual([]);
      expect(store.state.planState.recentSentAtIsos).toEqual([]);
      expect(store.state.planState.topics['credit-low'].announced).toBe(false);
      expect(await useCase.execute(req(at(NOON, 1)))).toEqual(done(1));
      expect(delivery.attempts).toHaveLength(1);
    }
  });
  it('starts again on a conflict before the send and gives up after three conflicts', async () => {
    const once = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    once.store.onSave = () => once.store.saves === 1 ? { outcome: 'conflict', currentRevision: 0 } : undefined;
    expect(await once.useCase.execute(req())).toEqual(done(1));
    expect(once.signals.calls).toEqual([NOON]);
    expect(once.delivery.attempts).toHaveLength(1);

    const always = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    always.store.onSave = () => ({ outcome: 'conflict', currentRevision: always.store.revision });
    expect(await always.useCase.execute(req())).toEqual({ outcome: 'refused', reason: 'conflict-exhausted' });
    expect(always.signals.calls).toEqual([NOON]);
    expect(always.delivery.attempts).toEqual([]);
  });
  it('raises the failure item from the third failure on and clears it after a success, again when the clear failed', async () => {
    const { useCase, store, delivery, attention } = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    for (const atIso of [NOON, at(NOON, 15), at(NOON, 45)]) {
      delivery.answers.push({ outcome: 'unavailable', reason: 'hidden', code: 'server-error' });
      expect(await useCase.execute(req(atIso))).toEqual(done(0, 1));
    }
    expect(attention.raised).toEqual(['demo:server-error:3']);
    expect(await useCase.execute(req(at(NOON, 105)))).toEqual(done(1));
    expect(attention.cleared).toEqual(['demo']);
    expect(store.state.lastFailureCode).toBeNull();
    expect(store.state.consecutiveSendFailures).toBe(0);

    const retry = setup({
      state: storeState({ consecutiveSendFailures: 0, lastFailureCode: 'timeout', lastFailureAtIso: at(NOON, 105), lastSuccessAtIso: at(NOON, 105) }),
      signals: { outcome: 'ok', signals: {} },
    });
    retry.attention.failClear = true;
    expect(await retry.useCase.execute(req(at(NOON, 110)))).toEqual(done());
    expect(retry.store.state.lastFailureCode).toBe('timeout');
    retry.attention.failClear = false;
    expect(await retry.useCase.execute(req(at(NOON, 115)))).toEqual(done());
    expect(retry.attention.cleared).toEqual(['demo']);
    expect(retry.store.state.lastFailureCode).toBeNull();
  });
  it('never reports an open topic as solved when a source is unreadable', async () => {
    const signals: OwnerAlertSignals = {
      runsStopped: { count: 1, oldestAgeMinutes: 120 }, unreadableSources: ['conductor'],
    };
    const previous = planState({
      lastMorningLineDate: '2026-03-10',
      topics: { ...initialOwnerAlertPlanState().topics,
        'runs-stopped': topic({
          active: true, announced: true, firstEmptyAtIso: '2026-03-10T15:30:00Z',
          lastSentAtIso: '2026-03-10T08:00:00Z',
        }) },
    });
    const expected = planOwnerAlerts(signals, POLICY, previous, NOON);
    expect(expected.messages.map((m) => m.kind)).toEqual(['reminder']);

    const { useCase, store, delivery } = setup({ state: storeState({ planState: previous }), signals: { outcome: 'ok', signals } });
    expect(await useCase.execute(req())).toEqual(done(1));
    expect(delivery.attempts.map((m) => m.body)).toEqual([expected.messages[0].text]);
    expect(store.state.planState.topics['runs-stopped'].announced).toBe(true);
    expect(store.state.planState.topics['runs-stopped'].active).toBe(true);
    expect(store.state.planState.topics['runs-stopped'].unreadableStreak).toBe(1);

    const crashed = setup({ state: storeState({ planState: previous }), signals: new Error('reader crashed') });
    expect(await crashed.useCase.execute(req())).toEqual(done());
    expect(crashed.delivery.attempts).toEqual([]);
    expect(crashed.store.state.planState.topics['runs-stopped'].announced).toBe(true);
    expect(crashed.store.state.planState.topics['runs-stopped'].active).toBe(true);
    expect(crashed.store.state.planState.topics['runs-stopped'].unreadableStreak).toBe(1);
  });
  it('retries a failed record while the stored claim is still ours and never sends again on failure', async () => {
    const flaky = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    flaky.store.onSave = () => flaky.store.saves === 2 ? { outcome: 'write-failed', reason: 'io-error' } : undefined;
    expect(await flaky.useCase.execute(req())).toEqual(done(1));
    expect(flaky.delivery.attempts).toHaveLength(1);
    expect(flaky.store.state.pendingClaim).toBeNull();

    const doomed = setup({ signals: { outcome: 'ok', signals: { creditLow: true } } });
    doomed.store.onSave = (expectedRevision, nextState) => {
      if (nextState.pendingClaim !== null) {
        doomed.store.seed(nextState, expectedRevision + 1);
        return { outcome: 'saved', revision: expectedRevision + 1 };
      }
      return { outcome: 'write-failed', reason: 'io-error' };
    };
    expect(await doomed.useCase.execute(req())).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(doomed.delivery.attempts).toHaveLength(1);
  });
});

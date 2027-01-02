import { describe, expect, it } from 'vitest';

import {
  OWNER_ALERT_TOPICS,
  initialOwnerAlertPlanState,
  planOwnerAlerts,
} from '../owner-alert-plan.js';
import type {
  OwnerAlertMessage,
  OwnerAlertPlanPolicy,
  OwnerAlertPlanResult,
  OwnerAlertPlanState,
  OwnerAlertSignals,
  OwnerAlertTopic,
  OwnerAlertTopicState,
} from '../owner-alert-plan.js';

/** The planner switched on: the shipped default is off. */
function plan(
  signals: OwnerAlertSignals,
  policy: OwnerAlertPlanPolicy,
  state: OwnerAlertPlanState,
  nowIso: string,
): OwnerAlertPlanResult {
  return planOwnerAlerts(signals, { enabled: true, ...policy }, state, nowIso);
}

/** 12:00 local (America/New_York) on 2026-03-10, an ordinary working hour. */
const NOON = '2026-03-10T16:00:00Z';
/** The local calendar day of NOON. */
const DAY = '2026-03-10';

/** A fresh state whose morning line of the local day is already sent. */
function stateOn(localDate: string): OwnerAlertPlanState {
  return { ...initialOwnerAlertPlanState(), lastMorningLineDate: localDate };
}

/** One enabled tick over the given state. */
function creditTick(signals: OwnerAlertSignals, state: OwnerAlertPlanState, nowIso: string) {
  return planOwnerAlerts(signals, { enabled: true }, state, nowIso);
}

describe('the credit halt', () => {
  const minutesAfterNoon = (minutes: number): string => new Date(Date.parse(NOON) + minutes * 60_000).toISOString();

  it('is told at the next tick although the low credit was told just before', () => {
    const low = creditTick({ creditLow: true }, stateOn(DAY), NOON);
    const halted = creditTick({ creditLow: true, creditHalted: true }, low.nextState, minutesAfterNoon(5));

    expect(low.messages.map(({ topics }) => topics)).toEqual([['credit-low']]);
    expect(halted.messages.map(({ kind, topics }) => [kind, topics])).toEqual([['alert', ['credit-halted']]]);
    expect(creditTick({ creditLow: true, creditHalted: true }, halted.nextState, minutesAfterNoon(10)).messages).toEqual([]);
  });

  it('leaves an empty topic state two hours after its solved message', () => {
    const topicOf = (state: OwnerAlertPlanState) => state.topics['credit-halted'];
    const halted = creditTick({ creditHalted: true }, stateOn(DAY), NOON);
    const closing = creditTick({}, halted.nextState, minutesAfterNoon(105));
    const solved = creditTick({}, closing.nextState, minutesAfterNoon(120));
    expect(solved.messages.map(({ kind }) => kind)).toEqual(['solved']);

    const within = creditTick({}, solved.nextState, minutesAfterNoon(239));
    expect(topicOf(within.nextState).lastSentAtIso).toBe(minutesAfterNoon(120));
    const after = creditTick({}, within.nextState, minutesAfterNoon(240));
    expect(topicOf(after.nextState)).toEqual(topicOf(initialOwnerAlertPlanState()));
  });
});

describe('a held merge', () => {
  const after = (minutes: number): string => new Date(Date.parse(NOON) + minutes * 60_000).toISOString();
  /** One tick every five minutes from `from` to `to`; every message with its minute. */
  function ticks(state: OwnerAlertPlanState, from: number, to: number, signals: OwnerAlertSignals) {
    const sent: [number, string, string][] = [];
    let current = state;
    for (let minute = from; minute <= to; minute += 5) {
      const result = plan(signals, { quietHoursStart: 0, quietHoursEnd: 0, morningLineHour: 23 }, current, after(minute));
      sent.push(...result.messages.map(({ kind, text }): [number, string, string] => [minute, kind, text]));
      current = result.nextState;
    }
    return { sent, state: current };
  }
  /** The holds with these numbers, each as the key of one raise. */
  const held = (...numbers: number[]): OwnerAlertSignals => ({
    mergesHeld: numbers.map((number) => number.toString(16).padStart(16, '0')),
  });
  const ONE = '1 merge is held and needs a decision.';
  const TWO = '2 merges are held and need a decision.';

  it('is told once and then only as the usual reminder', () => {
    const { sent } = ticks(stateOn(DAY), 0, 365, held(1));
    expect(sent).toEqual([[0, 'alert', ONE], [360, 'reminder', `Reminder: ${ONE}`]]);
  });

  it('is told again at once for a new hold, after a lift and also beside an open one', () => {
    const first = ticks(stateOn(DAY), 0, 5, held(1));
    const lifted = ticks(first.state, 10, 10, {});
    const again = ticks(lifted.state, 15, 20, held(2));
    const second = ticks(again.state, 25, 30, held(2, 3));
    expect([first.sent, lifted.sent, again.sent, second.sent]).toEqual([
      [[0, 'alert', ONE]], [], [[15, 'alert', ONE]], [[25, 'alert', TWO]],
    ]);
  });

  it('is told at once when it takes the place of a lifted one and the number stays the same', () => {
    const first = ticks(stateOn(DAY), 0, 5, held(1, 2));
    const swapped = ticks(first.state, 10, 20, held(2, 3));
    expect([first.sent, swapped.sent]).toEqual([[[0, 'alert', TWO]], [[10, 'alert', TWO]]]);
  });

  it('says nothing new when one of two told holds is lifted', () => {
    const first = ticks(stateOn(DAY), 0, 5, held(1, 2));
    const { sent, state } = ticks(first.state, 10, 200, held(2));
    expect(sent).toEqual([]);
    expect(state.toldHolds).toEqual(held(2).mergesHeld);
  });

  it('is told at once by a state that announced the topic without the told holds', () => {
    const first = ticks(stateOn(DAY), 0, 0, held(1));
    const older = { ...first.state, toldHolds: undefined } as unknown as OwnerAlertPlanState;
    expect(ticks(older, 5, 15, held(1)).sent).toEqual([[5, 'alert', ONE]]);
  });

  it('stays told through ticks that cannot be read', () => {
    const first = ticks(stateOn(DAY), 0, 0, held(1));
    const unread = ticks(first.state, 5, 5, { unreadableSources: ['items'] });
    expect(ticks(unread.state, 10, 15, held(1)).sent).toEqual([]);
  });

  it('stays untold while the hour has no message left and is told after it', () => {
    const full = { ...stateOn(DAY), recentSentAtIsos: [after(-50), after(-50), after(-50), after(-50)] };
    const capped = ticks(full, 0, 5, held(1));
    expect(capped.state.toldHolds).toEqual([]);
    expect([capped.sent, ticks(capped.state, 10, 15, held(1)).sent]).toEqual([[], [[10, 'alert', ONE]]]);
  });

  it('counts as unreadable when a hold has no proper key', () => {
    for (const mergesHeld of [['acme/app#1'], [7], 'x', new Array(2_001).fill('0'.repeat(16))]) {
      const { state } = ticks(stateOn(DAY), 0, 0, { mergesHeld } as unknown as OwnerAlertSignals);
      expect(state.topics['source-unreadable'].unreadableStreak).toBe(1);
      expect(state.topics['merge-held'].announced).toBe(false);
    }
  });

  it('leaves an empty topic state two hours after its solved message', () => {
    const first = ticks(stateOn(DAY), 0, 0, held(1));
    const { sent, state } = ticks(first.state, 5, 240, {});
    expect(sent).toEqual([[120, 'solved', 'No merge is held any more.']]);
    expect(state.topics['merge-held']).toEqual(initialOwnerAlertPlanState().topics['merge-held']);
    expect(state.toldHolds).toEqual([]);
  });
});

/** The first `count` problems of the day, so an announced problem stays open. */
function problemsUpTo(count: number): OwnerAlertSignals {
  const signals: {
    runsStopped?: { readonly count: number; readonly oldestAgeMinutes: number };
    signoffWaiting?: {
      readonly count: number;
      readonly oldestAgeMinutes: number;
    };
    releaseConsecutiveFailures?: number;
    creditLow?: boolean;
    reviewerSilent?: boolean;
  } = {};
  if (count >= 1) signals.runsStopped = { count: 1, oldestAgeMinutes: 120 };
  if (count >= 2) signals.signoffWaiting = { count: 1, oldestAgeMinutes: 120 };
  if (count >= 3) signals.releaseConsecutiveFailures = 2;
  if (count >= 4) signals.creditLow = true;
  if (count >= 5) signals.reviewerSilent = true;
  return signals;
}

/** One night: the quiet tick that holds the problems and the 08:00 tick. */
function night(
  quietTick: string,
  morningTick: string,
  localDate: string,
): { held: OwnerAlertPlanResult; morning: OwnerAlertPlanResult } {
  const held = plan(problemsUpTo(5), {}, stateOn(localDate), quietTick);
  const morning = plan(problemsUpTo(5), {}, held.nextState, morningTick);
  return { held, morning };
}

/** One tick at NOON with nothing sent before. */
function atNoon(signals: OwnerAlertSignals): OwnerAlertPlanResult {
  return plan(signals, {}, stateOn(DAY), NOON);
}

describe('owner alert plan', () => {
  it('sends nothing when policy is disabled', () => {
    const state = stateOn(DAY);
    const result = plan(
      {
        runsStopped: { count: 2, oldestAgeMinutes: 200 },
        signoffWaiting: { count: 1, oldestAgeMinutes: 200 },
        releaseConsecutiveFailures: 2,
        creditLow: true,
        reviewerSilent: true,
        activeRunsCount: 4,
      },
      { enabled: false },
      state,
      NOON,
    );
    expect(result.messages).toEqual([]);
    // The state is untouched: nothing is announced and no send is remembered.
    expect(result.nextState).toEqual(state);
    expect(result.nextState.topics['runs-stopped'].announced).toBe(false);
    expect(result.nextState.topics['runs-stopped'].lastSentAtIso).toBeNull();
    expect(result.nextState.recentSentAtIsos).toEqual([]);
    // A policy that does not say so is off as well.
    expect(planOwnerAlerts({ creditLow: true }, {}, state, NOON).messages).toEqual([]);
  });

  it('enforces wait thresholds for runs-stopped, signoff-waiting, and quiet topics', () => {
    // A stopped run waits 90 minutes before the owner hears about it.
    const earlyRun = atNoon({ runsStopped: { count: 1, oldestAgeMinutes: 89 } });
    expect(earlyRun.messages).toEqual([]);
    const stoppedRun = atNoon({ runsStopped: { count: 2, oldestAgeMinutes: 180 } });
    expect(stoppedRun.messages).toHaveLength(1);
    expect(stoppedRun.messages[0].kind).toBe('alert');
    expect(stoppedRun.messages[0].topics).toEqual(['runs-stopped']);
    expect(stoppedRun.messages[0].text).toBe(
      '2 runs have stopped and need a decision. The oldest has waited 3 hours.',
    );

    // A sign-off waits 60 minutes and is overdue after 120.
    const earlySignoff = atNoon({ signoffWaiting: { count: 1, oldestAgeMinutes: 59 } });
    expect(earlySignoff.messages).toEqual([]);
    const waitingSignoff = atNoon({ signoffWaiting: { count: 1, oldestAgeMinutes: 60 } });
    expect(waitingSignoff.messages[0].text).toBe('1 change is waiting for a sign-off.');
    const overdueSignoff = atNoon({ signoffWaiting: { count: 1, oldestAgeMinutes: 120 } });
    expect(overdueSignoff.messages[0].text).toBe(
      '1 change is waiting for a sign-off. It is overdue.',
    );

    // The conductor is quiet after 15 minutes, unless it halted on purpose.
    const quietConductor = atNoon({ conductorLastFinishedPassAtIso: '2026-03-10T15:45:00Z' });
    expect(quietConductor.messages).toHaveLength(1);
    expect(quietConductor.messages[0].topics).toEqual(['conductor-quiet']);
    expect(quietConductor.messages[0].text).toBe('The conductor has been quiet for 15 minutes.');
    const haltedConductor = atNoon({
      conductorLastFinishedPassAtIso: '2026-03-10T15:45:00Z',
      haltedOnPurpose: true,
    });
    expect(haltedConductor.messages).toEqual([]);

    // The merge train is quiet after 30 minutes, the agy session after 60.
    const later = atNoon({
      trainLastTickAtIso: '2026-03-10T15:30:00Z',
      agyLastActivityAtIso: '2026-03-10T15:01:00Z',
      agyExpectedOn: true,
    });
    expect(later.messages[0].text).toBe('The merge train has been quiet for 30 minutes.');

    // A missing timestamp is no signal at all, never a quiet period.
    const withoutHistory = atNoon({});
    expect(withoutHistory.messages).toEqual([]);
  });

  it('joins new problems per topic within the 2-hour window and sends a reminder after 6 hours', () => {
    // The first problem is announced.
    const first = atNoon({ runsStopped: { count: 1, oldestAgeMinutes: 120 } });
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0].kind).toBe('alert');
    expect(first.messages[0].topics).toEqual(['runs-stopped']);

    // Half an hour later a second run stops and two new topics open. The new
    // problem of the announced topic joins it inside the two-hour window, and
    // the two new topics arrive together as one message.
    const second = plan(
      {
        runsStopped: { count: 3, oldestAgeMinutes: 150 },
        creditLow: true,
        reviewerSilent: true,
      },
      {},
      first.nextState,
      '2026-03-10T16:30:00Z',
    );
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0].kind).toBe('alert');
    expect(second.messages[0].topics).toEqual(['credit-low', 'reviewer-silent']);
    expect(second.messages[0].text).toBe('The model credit is low. A reviewer is not answering.');
    // The joined topic keeps the announcement it already had.
    expect(second.nextState.topics['runs-stopped'].announced).toBe(true);
    expect(second.nextState.topics['runs-stopped'].lastSentAtIso).toBe(NOON);

    // Six hours after its announcement the open topic asks again.
    const third = plan(
      {
        runsStopped: { count: 3, oldestAgeMinutes: 150 },
        creditLow: true,
        reviewerSilent: true,
      },
      {},
      second.nextState,
      '2026-03-10T22:00:00Z',
    );
    expect(third.messages).toHaveLength(1);
    expect(third.messages[0].kind).toBe('reminder');
    expect(third.messages[0].topics).toEqual(['runs-stopped']);
    expect(third.messages[0].text).toBe(
      'Reminder: 3 runs have stopped and need a decision. The oldest has waited 3 hours.',
    );
  });

  it('sends a solved message only after 15 minutes clear and only when previously announced', () => {
    const announced = atNoon({ runsStopped: { count: 1, oldestAgeMinutes: 120 } });
    expect(announced.messages).toHaveLength(1);

    // The problem is gone: the topic counts as empty from that moment on.
    const cleared = plan({}, {}, announced.nextState, '2026-03-10T19:00:00Z');
    expect(cleared.messages).toEqual([]);
    expect(cleared.nextState.topics['runs-stopped'].firstEmptyAtIso).toBe('2026-03-10T19:00:00Z');

    // Ten minutes of emptiness are not enough.
    const tenMinutes = plan({}, {}, cleared.nextState, '2026-03-10T19:10:00Z');
    expect(tenMinutes.messages).toEqual([]);

    // Fifteen minutes of emptiness are enough.
    const fifteenMinutes = plan({}, {}, tenMinutes.nextState, '2026-03-10T19:15:00Z');
    expect(fifteenMinutes.messages).toHaveLength(1);
    expect(fifteenMinutes.messages[0].kind).toBe('solved');
    expect(fifteenMinutes.messages[0].topics).toEqual(['runs-stopped']);
    expect(fifteenMinutes.messages[0].text).toBe('Runs are moving again.');
    // The topic is closed: it is announced no more.
    expect(fifteenMinutes.nextState.topics['runs-stopped'].announced).toBe(false);
    expect(fifteenMinutes.nextState.topics['runs-stopped'].active).toBe(false);

    // A topic that was never announced never produces a solved message.
    const neverAnnounced = atNoon({ runsStopped: { count: 1, oldestAgeMinutes: 30 } });
    expect(neverAnnounced.messages).toEqual([]);
    const stillSilent = plan({}, {}, neverAnnounced.nextState, '2026-03-10T19:15:00Z');
    expect(stillSilent.messages).toEqual([]);
  });

  it('holds messages during quiet hours and sends one joined message at 08:00 including across DST spring-forward and fall-back days', () => {
    // 23:00 local on the day before: the quiet hours hold everything back.
    const ordinary = night('2026-03-09T03:00:00Z', '2026-03-09T12:00:00Z', '2026-03-09');
    expect(ordinary.held.messages).toEqual([]);
    expect(ordinary.held.nextState.topics['runs-stopped'].active).toBe(true);
    expect(ordinary.held.nextState.topics['runs-stopped'].announced).toBe(false);

    // 08:00 local: one joined message carries every topic that stayed open.
    expect(ordinary.morning.messages).toHaveLength(1);
    expect(ordinary.morning.messages[0].kind).toBe('alert');
    expect(ordinary.morning.messages[0].topics).toEqual([
      'runs-stopped',
      'signoff-waiting',
      'release-failed',
      'credit-low',
      'reviewer-silent',
    ]);
    expect(ordinary.morning.messages[0].text).toBe(
      '1 run has stopped and needs a decision. The oldest has waited 2 hours. ' +
        '1 change is waiting for a sign-off. It is overdue. ' +
        'The last two releases failed. The old version is still running. ' +
        'The model credit is low. A reviewer is not answering.',
    );

    // The spring-forward day: 02:00 local never happens, so 01:30 EST is the
    // last hour before the skip and 03:30 EDT the first after it.
    const springForward = night('2026-03-08T06:30:00Z', '2026-03-08T12:00:00Z', '2026-03-08');
    expect(springForward.held.messages).toEqual([]);
    expect(springForward.morning.messages).toHaveLength(1);
    expect(springForward.morning.messages[0].kind).toBe('alert');
    const afterSkip = plan(problemsUpTo(5), {}, stateOn('2026-03-08'), '2026-03-08T07:30:00Z');
    expect(afterSkip.messages).toEqual([]);

    // The fall-back day: 01:00 local happens twice and the quiet hours still
    // end at 08:00 EST.
    const fallBack = night('2026-11-01T12:30:00Z', '2026-11-01T13:00:00Z', '2026-11-01');
    expect(fallBack.held.messages).toEqual([]);
    expect(fallBack.morning.messages).toHaveLength(1);
    expect(fallBack.morning.messages[0].kind).toBe('alert');
    const firstOneThirty = plan(problemsUpTo(5), {}, stateOn('2026-11-01'), '2026-11-01T05:30:00Z');
    expect(firstOneThirty.messages).toEqual([]);
    const repeatedOneThirty = plan(
      problemsUpTo(5),
      {},
      stateOn('2026-11-01'),
      '2026-11-01T06:30:00Z',
    );
    expect(repeatedOneThirty.messages).toEqual([]);
  });

  it('caps delivery at 4 messages per hour and defers overflow without dropping', () => {
    // Five problems open one after another inside one hour.
    const ticks = [
      '2026-03-10T16:00:00Z',
      '2026-03-10T16:10:00Z',
      '2026-03-10T16:20:00Z',
      '2026-03-10T16:30:00Z',
      '2026-03-10T16:40:00Z',
    ];
    let state = stateOn(DAY);
    const sent: OwnerAlertMessage[] = [];
    for (const [index, tick] of ticks.entries()) {
      const result = plan(problemsUpTo(index + 1), {}, state, tick);
      sent.push(...result.messages);
      state = result.nextState;
    }
    // Four messages leave the first hour; the fifth one waits.
    expect(sent).toHaveLength(4);
    expect(sent.map((message) => message.topics[0])).toEqual([
      'runs-stopped',
      'signoff-waiting',
      'release-failed',
      'credit-low',
    ]);
    // The deferred problem is neither announced nor forgotten.
    expect(state.topics['reviewer-silent'].announced).toBe(false);
    expect(state.topics['reviewer-silent'].lastSentAtIso).toBeNull();

    // An hour later the window has room again and the deferred problem goes out.
    const later = plan(problemsUpTo(5), {}, state, '2026-03-10T17:00:00Z');
    expect(later.messages).toHaveLength(1);
    expect(later.messages[0].kind).toBe('alert');
    expect(later.messages[0].topics).toEqual(['reviewer-silent']);
    expect(later.messages[0].text).toBe('A reviewer is not answering.');
  });

  it('emits one morning line per local day when all is quiet', () => {
    const first = plan({ activeRunsCount: 3 }, {}, initialOwnerAlertPlanState(), NOON);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0].kind).toBe('morning');
    expect(first.messages[0].topics).toEqual([]);
    expect(first.messages[0].text).toBe('All quiet: 3 runs working.');
    expect(first.nextState.lastMorningLineDate).toBe(DAY);

    // The same local day sends no second morning line.
    const later = plan({ activeRunsCount: 3 }, {}, first.nextState, '2026-03-10T20:00:00Z');
    expect(later.messages).toEqual([]);

    // The next local day sends one again.
    const nextDay = plan({ activeRunsCount: 0 }, {}, later.nextState, '2026-03-11T16:00:00Z');
    expect(nextDay.messages).toHaveLength(1);
    expect(nextDay.messages[0].kind).toBe('morning');
    expect(nextDay.messages[0].text).toBe('All quiet: no runs working.');
    expect(nextDay.nextState.lastMorningLineDate).toBe('2026-03-11');

    // One working run is named in the singular.
    const oneRun = plan({ activeRunsCount: 1 }, {}, initialOwnerAlertPlanState(), NOON);
    expect(oneRun.messages[0].text).toBe('All quiet: 1 run working.');
  });

  it('treats an unreadable source as unknown rather than solved and alerts after 3 ticks', () => {
    const announced = atNoon({ runsStopped: { count: 1, oldestAgeMinutes: 120 } });
    expect(announced.messages).toHaveLength(1);

    // The source cannot be read: the topic is unknown, never solved.
    const first = plan(
      { unreadableSources: ['owner-signals'] },
      {},
      announced.nextState,
      '2026-03-10T16:10:00Z',
    );
    expect(first.messages).toEqual([]);
    expect(first.nextState.topics['runs-stopped'].active).toBe(true);
    expect(first.nextState.topics['runs-stopped'].announced).toBe(true);
    expect(first.nextState.topics['source-unreadable'].unreadableStreak).toBe(1);

    // The second unreadable tick is still not enough.
    const second = plan(
      { unreadableSources: ['owner-signals'] },
      {},
      first.nextState,
      '2026-03-10T16:20:00Z',
    );
    expect(second.messages).toEqual([]);
    expect(second.nextState.topics['source-unreadable'].unreadableStreak).toBe(2);

    // The third unreadable tick alerts.
    const third = plan(
      { unreadableSources: ['owner-signals'] },
      {},
      second.nextState,
      '2026-03-10T16:30:00Z',
    );
    expect(third.messages).toHaveLength(1);
    expect(third.messages[0].kind).toBe('alert');
    expect(third.messages[0].topics).toEqual(['source-unreadable']);
    expect(third.messages[0].text).toBe('I cannot read the list of problems.');
  });

  it('emits a reviewer-silent alert when a reviewer does not answer', () => {
    const state = stateOn(DAY);
    const silent = plan({ reviewerSilent: true }, {}, state, NOON);
    expect(silent.messages).toHaveLength(1);
    expect(silent.messages[0].kind).toBe('alert');
    expect(silent.messages[0].topics).toEqual(['reviewer-silent']);
    expect(silent.messages[0].text).toBe('A reviewer is not answering.');

    // A reviewer that answers says nothing.
    const answered = plan({ reviewerSilent: false }, {}, state, NOON);
    expect(answered.messages).toEqual([]);
  });

  it('never interpolates arbitrary ids, paths or strings into any rendered message', () => {
    const hostile = ['/srv/fleet/run-42/notes.md', 'PR-42', 'lane-glm-7'];
    const signals: OwnerAlertSignals = {
      runsStopped: { count: 2, oldestAgeMinutes: 180 },
      releaseConsecutiveFailures: 2,
      creditLow: true,
      reviewerSilent: true,
      unreadableSources: hostile,
      activeRunsCount: 0,
    };
    const state = { ...stateOn(DAY), recentSentAtIsos: [hostile[0] as string] };
    const result = plan(signals, {}, state, NOON);

    // Every line of the message is one of the fixed templates.
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].kind).toBe('alert');
    expect(result.messages[0].topics).toEqual([
      'runs-stopped',
      'release-failed',
      'credit-low',
      'reviewer-silent',
    ]);
    expect(result.messages[0].text).toBe(
      '2 runs have stopped and need a decision. The oldest has waited 3 hours. ' +
        'The last two releases failed. The old version is still running. ' +
        'The model credit is low. A reviewer is not answering.',
    );

    // No caller string, id or path is ever rendered.
    for (const fragment of hostile) {
      expect(result.messages[0].text).not.toContain(fragment);
    }
    expect(result.messages[0].text).not.toContain('/');

    // A hostile state is ignored rather than rendered.
    const hostileState = {
      ...stateOn(DAY),
      topics: {
        'runs-stopped': {
          active: 'yes',
          announced: 1,
          firstEmptyAtIso: hostile[0],
          lastSentAtIso: hostile[1],
          unreadableStreak: 'many',
        },
      },
    };
    const withHostileState = plan(
      signals,
      {},
      hostileState as unknown as OwnerAlertPlanState,
      NOON,
    );
    for (const fragment of hostile) {
      expect(withHostileState.messages[0].text).not.toContain(fragment);
    }

    // Hostile shapes are refused or ignored, never thrown and never rendered.
    const hostileInputs: unknown[] = [
      null,
      undefined,
      7,
      'signals',
      { runsStopped: { count: 'many', oldestAgeMinutes: 'long' } },
      { unreadableSources: 'not-a-list' },
    ];
    for (const input of hostileInputs) {
      const refused = plan(input as OwnerAlertSignals, {}, state, NOON);
      expect(refused.messages).toEqual([]);
    }

    // A timestamp that is not a time plans nothing at all.
    const badTime = plan(signals, {}, state, 'not-a-time');
    expect(badTime.messages).toEqual([]);
    expect(badTime.nextState).toBe(state);

    // Every topic of the closed list is tracked.
    expect(Object.keys(result.nextState.topics).sort()).toEqual([...OWNER_ALERT_TOPICS].sort());
  });

  describe('every topic, signal state, previous state and moment', () => {
    type Signal = 'open' | 'waiting' | 'clear' | 'off' | 'unreadable';
    type Previous = 'none' | 'alerted' | 'reminded' | 'pending';
    type Sent = 'alert' | 'reminder' | 'solved' | null;
    const PREVIOUS: readonly Previous[] = ['none', 'alerted', 'reminded', 'pending'];
    const MOMENTS = {
      day: '2026-03-10T16:00:00Z',
      quiet: '2026-03-11T03:00:00Z',
      morning: '2026-03-10T12:00:00Z',
      cap: '2026-03-10T16:00:00Z',
    } as const;
    /** The answer while messages may leave, in the order of PREVIOUS. */
    const ANSWERS: Readonly<Record<Signal, readonly Sent[]>> = {
      open: ['alert', null, 'reminder', null],
      waiting: [null, null, null, null],
      clear: [null, null, null, 'solved'],
      off: [null, null, null, null],
      unreadable: [null, null, null, null],
    };
    /** Whether the morning may say that all is quiet, in the order of PREVIOUS. */
    const ALL_QUIET: Readonly<Record<Signal, readonly boolean[]>> = {
      open: [false, false, false, false],
      waiting: [false, false, false, false],
      clear: [true, false, false, true],
      off: [true, true, true, true],
      unreadable: [false, false, false, false],
    };

    const ago = (nowIso: string, minutes: number): string =>
      new Date(Date.parse(nowIso) - minutes * 60_000).toISOString();
    const unreadable = { unreadableSources: ['any'] };

    /** The signals of one topic; every state a topic does not know is left out. */
    function signalsOf(
      topic: OwnerAlertTopic,
      now: string,
    ): Partial<Record<Signal, OwnerAlertSignals>> {
      const item = (oldestAgeMinutes: number) => ({
        count: 1,
        oldestAgeMinutes,
      });
      const none = { count: 0 };
      switch (topic) {
        case 'runs-stopped':
          return {
            open: { runsStopped: item(90) },
            waiting: { runsStopped: item(89) },
            clear: { runsStopped: none },
            unreadable,
          };
        case 'signoff-waiting':
          return {
            open: { signoffWaiting: item(60) },
            waiting: { signoffWaiting: item(59) },
            clear: { signoffWaiting: none },
            unreadable,
          };
        case 'release-failed':
          return {
            open: { releaseConsecutiveFailures: 2 },
            waiting: { releaseConsecutiveFailures: 1 },
            clear: { releaseConsecutiveFailures: 0 },
            unreadable,
          };
        case 'conductor-quiet':
          return {
            open: { conductorLastFinishedPassAtIso: ago(now, 20) },
            clear: { conductorLastFinishedPassAtIso: ago(now, 1) },
            off: {
              conductorLastFinishedPassAtIso: ago(now, 20),
              haltedOnPurpose: true,
            },
            unreadable: {
              ...unreadable,
              conductorLastFinishedPassAtIso: ago(now, 20),
            },
          };
        case 'train-quiet':
          return {
            open: { trainLastTickAtIso: ago(now, 35) },
            clear: { trainLastTickAtIso: ago(now, 1) },
            off: { trainLastTickAtIso: ago(now, 35), trainStoppedOnPurpose: true },
            unreadable,
          };
        case 'agy-quiet':
          return {
            open: { agyLastActivityAtIso: ago(now, 60), agyExpectedOn: true },
            clear: { agyLastActivityAtIso: ago(now, 1), agyExpectedOn: true },
            off: { agyLastActivityAtIso: ago(now, 60), agyExpectedOn: false },
            unreadable: { ...unreadable, agyLastActivityAtIso: ago(now, 60) },
          };
        case 'credit-halted':
          return {
            open: { creditHalted: true },
            clear: { creditHalted: false },
            unreadable,
          };
        case 'credit-low':
          return {
            open: { creditLow: true },
            clear: { creditLow: false },
            unreadable,
          };
        case 'reviewer-silent':
          return {
            open: { reviewerSilent: true },
            clear: { reviewerSilent: false },
            unreadable,
          };
        case 'merge-held':
          return {
            open: { mergesHeld: ['00000000000000a1'] },
            clear: { mergesHeld: [] },
            unreadable,
          };
        case 'source-unreadable':
          return {
            open: unreadable,
            waiting: unreadable,
            clear: { unreadableSources: [] },
          };
      }
    }

    /** [open text, solved text] of each topic for the signals above. */
    const TEXTS: Readonly<Record<OwnerAlertTopic, readonly [string, string]>> = {
      'runs-stopped': [
        '1 run has stopped and needs a decision. The oldest has waited 2 hours.',
        'Runs are moving again.',
      ],
      'signoff-waiting': [
        '1 change is waiting for a sign-off.',
        'Sign-offs are no longer waiting.',
      ],
      'release-failed': [
        'The last two releases failed. The old version is still running.',
        'Releases are succeeding again.',
      ],
      'conductor-quiet': [
        'The conductor has been quiet for 20 minutes.',
        'The conductor is running again.',
      ],
      'train-quiet': [
        'The merge train has been quiet for 35 minutes.',
        'The merge train is ticking again.',
      ],
      'agy-quiet': [
        'The agy session has been quiet for an hour.',
        'The agy session is active again.',
      ],
      'credit-halted': [
        'The conductor has stopped starting new work because of the model credit check.',
        'The conductor is no longer stopped over the model credit.',
      ],
      'credit-low': ['The model credit is low.', 'The model credit is no longer low.'],
      'reviewer-silent': ['A reviewer is not answering.', 'The reviewer is answering again.'],
      'merge-held': ['1 merge is held and needs a decision.', 'No merge is held any more.'],
      'source-unreadable': [
        'I cannot read the list of problems.',
        'The list of problems can be read again.',
      ],
    };

    function before(previous: Previous, now: string, streak: number): OwnerAlertTopicState {
      const sentAgo = { none: null, alerted: 60, reminded: 360, pending: 180 }[previous];
      return {
        active: previous === 'alerted' || previous === 'reminded',
        announced: previous !== 'none',
        firstEmptyAtIso: previous === 'pending' ? ago(now, 15) : null,
        lastSentAtIso: sentAgo === null ? null : ago(now, sentAgo),
        unreadableStreak: streak,
      };
    }

    it.each(OWNER_ALERT_TOPICS)('answers every cell of the table for %s', (topic) => {
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const [moment, now] of Object.entries(MOMENTS)) {
        for (const [name, signals] of Object.entries(signalsOf(topic, now))) {
          const signal = name as Signal;
          for (const [column, previous] of PREVIOUS.entries()) {
            const streak = topic === 'source-unreadable' && signal === 'open' ? 2 : 0;
            const entry = before(previous, now, streak);
            const fresh = initialOwnerAlertPlanState();
            const result = plan(
              { activeRunsCount: 2, ...signals },
              {},
              {
                topics: { ...fresh.topics, [topic]: entry },
                recentSentAtIsos: moment === 'cap' ? [50, 40, 30, 20].map((m) => ago(now, m)) : [],
                lastMorningLineDate: moment === 'morning' ? '2026-03-09' : DAY,
                toldHolds: entry.announced ? ['00000000000000a1'] : [],
              },
              now,
            );
            const after = result.nextState.topics[topic];
            const cell = `${moment} / ${signal} / ${previous}`;
            actual[cell] = {
              sent: result.messages.map(({ kind, text }) => `${kind}: ${text}`),
              announced: after.announced,
              emptySince: after.firstEmptyAtIso,
            };

            const free = moment === 'day' || moment === 'morning';
            const kind = free ? ANSWERS[signal][column] : null;
            const [openText, solvedText] = TEXTS[topic];
            const line = {
              alert: openText,
              reminder: `Reminder: ${openText}`,
              solved: solvedText,
            };
            const sent = kind ? [`${kind}: ${line[kind]}`] : [];
            if (moment === 'morning' && ALL_QUIET[signal][column]) {
              sent.push('morning: All quiet: 2 runs working.');
            }
            const closed = signal === 'off' || kind === 'solved';
            const announced = !closed && (previous !== 'none' || kind === 'alert');
            expected[cell] = {
              sent,
              announced,
              emptySince: signal === 'clear' && announced ? (entry.firstEmptyAtIso ?? now) : null,
            };
          }
        }
      }
      expect(actual).toEqual(expected);
    });
  });

  it('holds a night problem that cannot be read at 08:00 until it can be read again', () => {
    const held = plan(
      { runsStopped: { count: 2, oldestAgeMinutes: 200 } },
      {},
      stateOn('2026-03-09'),
      '2026-03-10T11:50:00Z',
    );
    const blind = plan({ unreadableSources: ['any'] }, {}, held.nextState, '2026-03-10T12:00:00Z');
    expect(blind.messages).toEqual([]);
    const seen = plan(
      { runsStopped: { count: 2, oldestAgeMinutes: 220 } },
      {},
      blind.nextState,
      '2026-03-10T12:10:00Z',
    );
    expect(seen.messages.map((message) => message.text)).toEqual([
      '2 runs have stopped and need a decision. The oldest has waited 4 hours.',
    ]);
  });

  it('sends the morning line later the same day, only once nothing is open and the run number is known', () => {
    const start = initialOwnerAlertPlanState();
    const unknownNumber = plan({}, {}, start, '2026-03-10T12:00:00Z');
    expect(unknownNumber.messages).toEqual([]);
    const known = plan({ activeRunsCount: 0 }, {}, unknownNumber.nextState, '2026-03-10T12:05:00Z');
    expect(known.messages.map((message) => message.text)).toEqual(['All quiet: no runs working.']);
  });

  it('counts a vanished time of an open topic and a field of the wrong shape as unreadable', () => {
    const wrong = [
      { conductorLastFinishedPassAtIso: null },
      { conductorLastFinishedPassAtIso: '2026-03-10T15:59:00' },
      { runsStopped: { count: 'many' } },
      { signoffWaiting: { count: 1 } },
      { releaseConsecutiveFailures: -1 },
      { creditLow: 'no' },
      { activeRunsCount: Number.NaN },
      { unreadableSources: 'any' },
      null,
    ];
    const open = atNoon({ conductorLastFinishedPassAtIso: '2026-03-10T15:00:00Z' });
    for (const signals of wrong) {
      let state = open.nextState;
      const texts: string[] = [];
      for (const now of ['2026-03-10T16:05:00Z', '2026-03-10T16:20:00Z', '2026-03-10T18:30:00Z']) {
        const result = plan(signals as OwnerAlertSignals, {}, state, now);
        texts.push(...result.messages.map((message) => message.text));
        state = result.nextState;
      }
      expect(texts, JSON.stringify(signals)).toEqual(['I cannot read the list of problems.']);
      expect(state.topics['conductor-quiet'].announced).toBe(true);
    }
  });

  it('closes an announced quiet train silently when it is stopped on purpose', () => {
    const quiet = atNoon({ trainLastTickAtIso: '2026-03-10T15:25:00Z' });
    expect(quiet.messages.map(({ topics }) => topics)).toEqual([['train-quiet']]);

    let state = quiet.nextState;
    // Long enough for a solved message and for a source that cannot be read to be told.
    for (const now of ['2026-03-10T18:00:00Z', '2026-03-10T18:10:00Z', '2026-03-10T18:20:00Z']) {
      const stopped = plan({ trainStoppedOnPurpose: true }, {}, state, now);
      expect(stopped.messages).toEqual([]);
      expect(stopped.nextState.topics['train-quiet']).toMatchObject({ active: false, announced: false });
      expect(stopped.nextState.topics['source-unreadable'].unreadableStreak).toBe(0);
      state = stopped.nextState;
    }
  });

  it('refuses a stopped flag that is not a boolean', () => {
    const quiet = atNoon({ trainLastTickAtIso: '2026-03-10T15:25:00Z' });
    // The train ticks again, so without the refusal the tick would be readable and the topic on its way to solved.
    const signals = { trainLastTickAtIso: '2026-03-10T18:00:00Z', trainStoppedOnPurpose: 'yes' };
    const first = plan(signals as unknown as OwnerAlertSignals, {}, quiet.nextState, '2026-03-10T18:00:00Z');
    const second = plan(signals as unknown as OwnerAlertSignals, {}, first.nextState, '2026-03-10T18:20:00Z');

    expect([...first.messages, ...second.messages]).toEqual([]);
    expect(second.nextState.topics['source-unreadable'].unreadableStreak).toBe(2);
    expect(second.nextState.topics['train-quiet']).toMatchObject({ announced: true, firstEmptyAtIso: null });
  });

  it('does not call releases good again when their count is no longer given', () => {
    let state = atNoon({ releaseConsecutiveFailures: 2 }).nextState;
    expect(state.topics['release-failed'].announced).toBe(true);
    const run = (signals: OwnerAlertSignals, times: readonly string[]): string[] => times.flatMap((time) => {
      const result = plan(signals, {}, state, `2026-03-10T${time}:00Z`);
      state = result.nextState;
      return result.messages.map((message) => message.text);
    });
    expect(run({}, ['16:05', '16:20', '18:30'])).toEqual(['I cannot read the list of problems.']);
    expect(state.topics['release-failed'].announced).toBe(true);
    const solved = run({ releaseConsecutiveFailures: 0 }, ['18:40', '18:56', '20:45', '21:05']);
    expect(solved.join(' ')).toContain('Releases are succeeding again.');
  });

  it('refuses a current time without a zone', () => {
    const state = stateOn(DAY);
    for (const now of [
      '2026-03-10T16:00:00',
      '2026-03-10',
      '2026-03-10 16:00',
      'March 10, 2026 16:00 Z',
    ]) {
      const result = plan({ creditLow: true }, {}, state, now);
      expect(result.messages, now).toEqual([]);
      expect(result.nextState).toBe(state);
    }
    expect(plan({ creditLow: true }, {}, state, '2026-03-10T12:00:00-04:00').messages).toHaveLength(
      1,
    );
  });

  it('waits a full 15 minutes again after an unreadable interruption', () => {
    let state = atNoon({ creditLow: true }).nextState;
    const sent: string[] = [];
    for (const [time, signals] of [
      ['19:00', {}],
      ['19:10', { unreadableSources: ['any'] }],
      ['19:16', {}],
      ['19:30', {}],
      ['19:31', {}],
    ] as const) {
      const result = plan(signals, {}, state, `2026-03-10T${time}:00Z`);
      sent.push(...result.messages.map((message) => `${time} ${message.text}`));
      state = result.nextState;
    }
    expect(sent).toEqual(['19:31 The model credit is no longer low.']);
  });
});

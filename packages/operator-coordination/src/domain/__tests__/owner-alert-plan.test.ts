import { describe, expect, it } from 'vitest';

import {
  OWNER_ALERT_TOPICS,
  initialOwnerAlertPlanState,
  planOwnerAlerts,
} from '../owner-alert-plan.js';
import type {
  OwnerAlertMessage,
  OwnerAlertPlanResult,
  OwnerAlertPlanState,
  OwnerAlertSignals,
} from '../owner-alert-plan.js';

/** 12:00 local (America/New_York) on 2026-03-10, an ordinary working hour. */
const NOON = '2026-03-10T16:00:00Z';
/** The local calendar day of NOON. */
const DAY = '2026-03-10';

/** A fresh state whose morning line of the local day is already sent. */
function stateOn(localDate: string): OwnerAlertPlanState {
  return { ...initialOwnerAlertPlanState(), lastMorningLineDate: localDate };
}

/** The first `count` problems of the day, so an announced problem stays open. */
function problemsUpTo(count: number): OwnerAlertSignals {
  const signals: {
    runsStopped?: { readonly count: number; readonly oldestAgeMinutes: number };
    signoffWaiting?: { readonly count: number; readonly oldestAgeMinutes: number };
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
  const held = planOwnerAlerts(problemsUpTo(5), {}, stateOn(localDate), quietTick);
  const morning = planOwnerAlerts(problemsUpTo(5), {}, held.nextState, morningTick);
  return { held, morning };
}

describe('owner alert plan (AL2)', () => {
  it('sends nothing when policy is disabled', () => {
    const state = stateOn(DAY);
    const result = planOwnerAlerts(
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
  });

  it('enforces wait thresholds for runs-stopped, signoff-waiting, and quiet topics', () => {
    // A stopped run waits 90 minutes before the owner hears about it.
    const earlyRun = planOwnerAlerts(
      { runsStopped: { count: 1, oldestAgeMinutes: 89 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(earlyRun.messages).toEqual([]);
    const stoppedRun = planOwnerAlerts(
      { runsStopped: { count: 2, oldestAgeMinutes: 180 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(stoppedRun.messages).toHaveLength(1);
    expect(stoppedRun.messages[0].kind).toBe('alert');
    expect(stoppedRun.messages[0].topics).toEqual(['runs-stopped']);
    expect(stoppedRun.messages[0].text).toBe(
      '2 runs have stopped and need a decision. The oldest has waited 3 hours.',
    );

    // A sign-off waits 60 minutes and is overdue after 120.
    const earlySignoff = planOwnerAlerts(
      { signoffWaiting: { count: 1, oldestAgeMinutes: 59 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(earlySignoff.messages).toEqual([]);
    const waitingSignoff = planOwnerAlerts(
      { signoffWaiting: { count: 1, oldestAgeMinutes: 60 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(waitingSignoff.messages[0].text).toBe('1 change is waiting for a sign-off.');
    const overdueSignoff = planOwnerAlerts(
      { signoffWaiting: { count: 1, oldestAgeMinutes: 120 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(overdueSignoff.messages[0].text).toBe(
      '1 change is waiting for a sign-off. It is overdue.',
    );

    // The conductor is quiet after 15 minutes, unless it halted on purpose.
    const quietConductor = planOwnerAlerts(
      { conductorLastFinishedPassAtIso: '2026-03-10T15:45:00Z' },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(quietConductor.messages).toHaveLength(1);
    expect(quietConductor.messages[0].topics).toEqual(['conductor-quiet']);
    expect(quietConductor.messages[0].text).toBe('The conductor has been quiet for 15 minutes.');
    const haltedConductor = planOwnerAlerts(
      { conductorLastFinishedPassAtIso: '2026-03-10T15:45:00Z', haltedOnPurpose: true },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(haltedConductor.messages).toEqual([]);

    // The merge train is quiet after 30 minutes, the agy session after 60 and
    // only while it is expected to run.
    const quietTrain = planOwnerAlerts(
      { trainLastTickAtIso: '2026-03-10T15:30:00Z' },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(quietTrain.messages[0].text).toBe('The merge train has been quiet for 30 minutes.');
    const quietAgy = planOwnerAlerts(
      { agyLastActivityAtIso: '2026-03-10T15:00:00Z', agyExpectedOn: true },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(quietAgy.messages[0].text).toBe('The agy session has been quiet for an hour.');
    const unexpectedAgy = planOwnerAlerts(
      { agyLastActivityAtIso: '2026-03-10T15:00:00Z', agyExpectedOn: false },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(unexpectedAgy.messages).toEqual([]);

    // A missing timestamp is no signal at all, never a quiet period.
    const withoutHistory = planOwnerAlerts({}, {}, stateOn(DAY), NOON);
    expect(withoutHistory.messages).toEqual([]);
  });

  it('joins new problems per topic within the 2-hour window and sends a reminder after 6 hours', () => {
    // The first problem is announced.
    const first = planOwnerAlerts(
      { runsStopped: { count: 1, oldestAgeMinutes: 120 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0].kind).toBe('alert');
    expect(first.messages[0].topics).toEqual(['runs-stopped']);

    // Half an hour later a second run stops and two new topics open. The new
    // problem of the announced topic joins it inside the two-hour window, and
    // the two new topics arrive together as one message.
    const second = planOwnerAlerts(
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
    expect(second.messages[0].text).toBe(
      'The model credit is low. A reviewer is not answering.',
    );
    // The joined topic keeps the announcement it already had.
    expect(second.nextState.topics['runs-stopped'].announced).toBe(true);
    expect(second.nextState.topics['runs-stopped'].lastSentAtIso).toBe(NOON);

    // Six hours after its announcement the open topic asks again.
    const third = planOwnerAlerts(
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
    const announced = planOwnerAlerts(
      { runsStopped: { count: 1, oldestAgeMinutes: 120 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(announced.messages).toHaveLength(1);

    // The problem is gone: the topic counts as empty from that moment on.
    const cleared = planOwnerAlerts({}, {}, announced.nextState, '2026-03-10T19:00:00Z');
    expect(cleared.messages).toEqual([]);
    expect(cleared.nextState.topics['runs-stopped'].firstEmptyAtIso).toBe('2026-03-10T19:00:00Z');

    // Ten minutes of emptiness are not enough.
    const tenMinutes = planOwnerAlerts({}, {}, cleared.nextState, '2026-03-10T19:10:00Z');
    expect(tenMinutes.messages).toEqual([]);

    // Fifteen minutes of emptiness are enough.
    const fifteenMinutes = planOwnerAlerts({}, {}, tenMinutes.nextState, '2026-03-10T19:15:00Z');
    expect(fifteenMinutes.messages).toHaveLength(1);
    expect(fifteenMinutes.messages[0].kind).toBe('solved');
    expect(fifteenMinutes.messages[0].topics).toEqual(['runs-stopped']);
    expect(fifteenMinutes.messages[0].text).toBe('Runs are moving again.');
    // The topic is closed: it is announced no more.
    expect(fifteenMinutes.nextState.topics['runs-stopped'].announced).toBe(false);
    expect(fifteenMinutes.nextState.topics['runs-stopped'].active).toBe(false);

    // A topic that was never announced never produces a solved message.
    const neverAnnounced = planOwnerAlerts(
      { runsStopped: { count: 1, oldestAgeMinutes: 30 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(neverAnnounced.messages).toEqual([]);
    const stillSilent = planOwnerAlerts(
      {},
      {},
      neverAnnounced.nextState,
      '2026-03-10T19:15:00Z',
    );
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
    const afterSkip = planOwnerAlerts(
      problemsUpTo(5),
      {},
      stateOn('2026-03-08'),
      '2026-03-08T07:30:00Z',
    );
    expect(afterSkip.messages).toEqual([]);

    // The fall-back day: 01:00 local happens twice and the quiet hours still
    // end at 08:00 EST.
    const fallBack = night('2026-11-01T12:30:00Z', '2026-11-01T13:00:00Z', '2026-11-01');
    expect(fallBack.held.messages).toEqual([]);
    expect(fallBack.morning.messages).toHaveLength(1);
    expect(fallBack.morning.messages[0].kind).toBe('alert');
    const firstOneThirty = planOwnerAlerts(
      problemsUpTo(5),
      {},
      stateOn('2026-11-01'),
      '2026-11-01T05:30:00Z',
    );
    expect(firstOneThirty.messages).toEqual([]);
    const repeatedOneThirty = planOwnerAlerts(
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
      const result = planOwnerAlerts(problemsUpTo(index + 1), {}, state, tick);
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
    const later = planOwnerAlerts(problemsUpTo(5), {}, state, '2026-03-10T17:00:00Z');
    expect(later.messages).toHaveLength(1);
    expect(later.messages[0].kind).toBe('alert');
    expect(later.messages[0].topics).toEqual(['reviewer-silent']);
    expect(later.messages[0].text).toBe('A reviewer is not answering.');
  });

  it('emits one morning line per local day when all is quiet', () => {
    const first = planOwnerAlerts({ activeRunsCount: 3 }, {}, initialOwnerAlertPlanState(), NOON);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0].kind).toBe('morning');
    expect(first.messages[0].topics).toEqual([]);
    expect(first.messages[0].text).toBe('All quiet: 3 runs working.');
    expect(first.nextState.lastMorningLineDate).toBe(DAY);

    // The same local day sends no second morning line.
    const later = planOwnerAlerts(
      { activeRunsCount: 3 },
      {},
      first.nextState,
      '2026-03-10T20:00:00Z',
    );
    expect(later.messages).toEqual([]);

    // The next local day sends one again.
    const nextDay = planOwnerAlerts(
      { activeRunsCount: 0 },
      {},
      later.nextState,
      '2026-03-11T16:00:00Z',
    );
    expect(nextDay.messages).toHaveLength(1);
    expect(nextDay.messages[0].kind).toBe('morning');
    expect(nextDay.messages[0].text).toBe('All quiet: no runs working.');
    expect(nextDay.nextState.lastMorningLineDate).toBe('2026-03-11');

    // One working run is named in the singular.
    const oneRun = planOwnerAlerts(
      { activeRunsCount: 1 },
      {},
      initialOwnerAlertPlanState(),
      NOON,
    );
    expect(oneRun.messages[0].text).toBe('All quiet: 1 run working.');
  });

  it('treats an unreadable source as unknown rather than solved and alerts after 3 ticks', () => {
    const announced = planOwnerAlerts(
      { runsStopped: { count: 1, oldestAgeMinutes: 120 } },
      {},
      stateOn(DAY),
      NOON,
    );
    expect(announced.messages).toHaveLength(1);

    // The source cannot be read: the topic is unknown, never solved.
    const first = planOwnerAlerts(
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
    const second = planOwnerAlerts(
      { unreadableSources: ['owner-signals'] },
      {},
      first.nextState,
      '2026-03-10T16:20:00Z',
    );
    expect(second.messages).toEqual([]);
    expect(second.nextState.topics['source-unreadable'].unreadableStreak).toBe(2);

    // The third unreadable tick alerts.
    const third = planOwnerAlerts(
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
    const silent = planOwnerAlerts({ reviewerSilent: true }, {}, state, NOON);
    expect(silent.messages).toHaveLength(1);
    expect(silent.messages[0].kind).toBe('alert');
    expect(silent.messages[0].topics).toEqual(['reviewer-silent']);
    expect(silent.messages[0].text).toBe('A reviewer is not answering.');

    // A reviewer that answers says nothing.
    const answered = planOwnerAlerts({ reviewerSilent: false }, {}, state, NOON);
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
    const result = planOwnerAlerts(signals, {}, state, NOON);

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
    const withHostileState = planOwnerAlerts(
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
      const refused = planOwnerAlerts(input as OwnerAlertSignals, {}, state, NOON);
      expect(refused.messages).toEqual([]);
    }

    // A timestamp that is not a time plans nothing at all.
    const badTime = planOwnerAlerts(signals, {}, state, 'not-a-time');
    expect(badTime.messages).toEqual([]);
    expect(badTime.nextState).toBe(state);

    // Every topic of the closed list is tracked.
    expect(Object.keys(result.nextState.topics).sort()).toEqual([...OWNER_ALERT_TOPICS].sort());
  });
});

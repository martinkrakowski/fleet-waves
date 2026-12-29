import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import {
  buildLaneRunStepKey,
  LANE_RUN_MAX_RETRY,
  laneRunMergeEnqueueKey,
  laneRunParkLabelKey,
  laneRunPremergeKey,
} from '../lane-run-keys.js';
import type { LaneRunKeyStep } from '../lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import type { LaneRunJournalOutcome } from '../lane-run-journal.js';
import {
  boundedParkCauses,
  PARK_CAUSE_PROVIDER_CODES,
  PROVIDER_REFUSAL_CODES,
  parkCausesStateOf,
  parkCausesStateText,
  UNREADABLE_CAUSES,
  PARK_CAUSES_ENTRIES_CAP,
  PARK_CAUSES_MAX,
  parkCauseLine,
  parkCauseText,
  parkCausesOf,
} from '../park-causes.js';

const RUN = 'run-01JB0000000000000000000000';
const NOW = '2026-12-19T10:00:00.000Z';
let counter = 0;
const id = (): string => '01JB' + String(counter++).padStart(22, '0');
const isProxy = types.isProxy;

function stepKey(round: number, step: LaneRunKeyStep, ordinal: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN,
    round,
    step,
    seatIndex: 0,
    attemptOrdinal: step === 'dispatch' || step === 'collect' || step === 'prepare' ? (ordinal ?? 1) : null,
    head12: step === 'accept' || step === 'gate' || step === 'code-review' || step === 'push' ? 'abcdef012345' : null,
    retry: null,
  });
  if (!built.ok) throw new Error('fixture key ' + built.error);
  return built.key;
}

function result(
  key: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
  detail: string | null = null,
): LaneRunJournalEntryRecord[] {
  return [laneRunIntentEntry(id(), RUN, key, null, NOW), laneRunResultEntry(id(), RUN, key, outcome, reasonCode, NOW, detail)];
}

function labelKey(): string {
  const built = laneRunParkLabelKey(RUN, id());
  if (!built.ok) throw new Error('fixture key');
  return built.key;
}

/** The key of a pre-merge step or of a merge request, which carry no seat. */
function mergeKey(kind: 'premerge' | 'merge-enqueue', round = 2, head12 = 'abcdef012345', runId = RUN): string {
  const built = (kind === 'premerge' ? laneRunPremergeKey : laneRunMergeEnqueueKey)(runId, round, head12);
  if (!built.ok) throw new Error('fixture key ' + built.error);
  return built.key;
}

const parked = (): LaneRunJournalEntryRecord => laneRunConductEntry(id(), RUN, 'parked', NOW);

describe('parkCausesOf', () => {
  it('names a refused collect as the cause of a round-2 park with no findings, and the inspect view adds the later escalation refusal', () => {
    const entries = [
      ...result(stepKey(2, 'collect'), 'refused', 'edit-only-diff-findings'),
      parked(),
      ...result(labelKey(), 'completed', 'escalation-refused', 'prior-not-collected-or-cancelled'),
    ];
    // At park time the escalation refusal is not journalled yet.
    const atPark = parkCausesOf(entries.slice(0, 3), RUN, 2, isProxy);
    expect(atPark.causes).toEqual([
      { step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false },
    ]);
    expect(atPark.escalation).toBeNull();
    const later = parkCausesOf(entries, RUN, 2, isProxy);
    expect(later.causes).toEqual(atPark.causes);
    expect(later.escalation).toBe('prior-not-collected-or-cancelled');
  });

  it('shows a slow-gate rejection and a later provider-billing refusal as two causes, newest first', () => {
    const entries = [
      ...result(stepKey(2, 'accept'), 'completed', 'acceptance-rejected', 'slow-gate'),
      ...result(stepKey(2, 'dispatch'), 'refused', 'runner-refused', 'next-seat-provider-error-none'),
      ...result(labelKey(), 'completed', 'provider-refused', 'provider-billing'),
      parked(),
    ];
    const read = parkCausesOf(entries, RUN, 2, isProxy);
    // The provider code is the detail of the refused start, not a cause of its own.
    expect(read.causes.map((cause) => `${cause.step}/${cause.reasonCode}/${cause.detail}/${cause.resumeHelps}`)).toEqual([
      'dispatch/runner-refused/provider-billing/false',
      'accept/acceptance-rejected/slow-gate/false',
    ]);
    expect(parkCauseLine(read.causes[0]!)).toBe('- cause: dispatch/runner-refused (provider-billing), resume does not help');
    // A provider record that follows no refused start names nothing.
    const orphan = [...result(stepKey(2, 'collect'), 'completed', 'collected'), ...result(labelKey(), 'completed', 'provider-refused', 'provider-billing')];
    expect(parkCausesOf(orphan, RUN, 2, isProxy).causes).toEqual([]);
  });

  it('a head that went to its pull request with its suites owed to CI is not a cause', () => {
    const entries = [...result(stepKey(2, 'accept'), 'completed', 'acceptance-rejected', 'ci-owed'), parked()];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([]);
  });

  it('keeps the three newest causes and maps an unknown code to other', () => {
    const entries = [
      ...result(stepKey(1, 'collect', 1), 'refused', 'collect-refused'),
      ...result(stepKey(1, 'collect', 2), 'refused', 'no-completion-receipt'),
      ...result(stepKey(2, 'gate'), 'completed', 'gate-failed', 'command-not-found'),
      ...result(stepKey(2, 'prepare'), 'refused', 'prepare-refused', 'seat-not-in-plan'),
      ...result(stepKey(2, 'accept'), 'completed', 'acceptance-rejected', 'free text, not a code'),
    ];
    const read = parkCausesOf(entries, RUN, 2, isProxy);
    expect(read.causes).toHaveLength(PARK_CAUSES_MAX);
    expect(read.causes.map((cause) => cause.step)).toEqual(['accept', 'prepare', 'gate']);
    expect(read.causes[0]).toEqual({ step: 'accept', reasonCode: 'acceptance-rejected', detail: null, resumeHelps: false });
    // The unknown code reads as `other` and never helps.
    const odd = [...result(stepKey(2, 'gate'), 'refused', 'carried-text-code' as LaneRunResultReasonCode, 'seat-not-in-plan')];
    expect(parkCausesOf(odd, RUN, 2, isProxy).causes).toEqual([
      { step: 'gate', reasonCode: 'other', detail: null, resumeHelps: false },
    ]);
  });

  it('keeps successes, rounds out of the window and other runs out of the causes', () => {
    const entries = [
      ...result(stepKey(0, 'collect'), 'refused', 'collect-refused'),
      ...result(stepKey(2, 'collect'), 'completed', 'collected'),
      ...result(stepKey(2, 'gate'), 'completed', 'gate-passed'),
      ...result(stepKey(2, 'dispatch'), 'completed', 'dispatch-started'),
    ];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([]);
    // A review failure at round 1 is inside the window of a round-2 park, and a transient one may resume.
    const review = result(stepKey(1, 'code-review'), 'completed', 'review-failed');
    expect(parkCausesOf(review, RUN, 2, isProxy).causes).toEqual([
      { step: 'code-review', reasonCode: 'review-failed', detail: null, resumeHelps: true },
    ]);
    expect(parkCausesOf(review, 'run-01JB0000000000000000000001', 2, isProxy).causes).toEqual([]);
  });

  it('ignores an ambiguous result once a later result closes its key', () => {
    const key = stepKey(2, 'gate');
    const entries = [
      laneRunIntentEntry(id(), RUN, key, null, NOW),
      laneRunResultEntry(id(), RUN, key, 'ambiguous', 'gate-unknown', NOW, null),
      laneRunResultEntry(id(), RUN, key, 'completed', 'gate-passed', NOW, null),
    ];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([]);
    expect(parkCausesOf(entries.slice(0, 2), RUN, 2, isProxy).causes).toEqual([
      { step: 'gate', reasonCode: 'gate-unknown', detail: null, resumeHelps: true },
    ]);
  });

  /** The first `runs` accepts at `head12`, each under its own key and each ended with `outcome`, `reasonCode` and `detail`. */
  function accepts(
    runs: number,
    head12: string,
    [outcome, reasonCode, detail]: readonly [LaneRunJournalOutcome, LaneRunResultReasonCode, string | null],
    runId = RUN,
  ): LaneRunJournalEntryRecord[] {
    return Array.from({ length: runs }, (_, run) => {
      const built = buildLaneRunStepKey({ runId, round: 2, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12, retry: run === 0 ? null : run });
      if (!built.ok) throw new Error('fixture key ' + built.error);
      return [
        laneRunIntentEntry(id(), runId, built.key, null, NOW),
        laneRunResultEntry(id(), runId, built.key, outcome, reasonCode, NOW, detail),
      ];
    }).flat();
  }
  const INFRA = ['completed', 'acceptance-rejected', 'slow-gate-infra'] as const;

  it.each([
    ['a slow gate without a verdict', INFRA],
    ['an assessment without a verdict', ['ambiguous', 'acceptance-unknown', null] as const],
  ])('says a resume helps after %s while an accept key is left, and not once the last one is used', (_name, answer) => {
    const helps = (runs: number) => parkCausesOf([...accepts(runs, 'abcdef012345', answer), parked()], RUN, 2, isProxy).causes.map((cause) => cause.resumeHelps);
    expect(helps(1)).toEqual([true]);
    expect(helps(LANE_RUN_MAX_RETRY)).toEqual([true, true, true]);
    expect(helps(LANE_RUN_MAX_RETRY + 1)).toEqual([false, false, false]);
  });

  it('counts the used accept keys of the cause\'s own head and run only', () => {
    const spent = LANE_RUN_MAX_RETRY + 1;
    const otherHead = [...accepts(spent, 'aaaaaaaaaaaa', INFRA), ...accepts(1, 'bbbbbbbbbbbb', INFRA)];
    expect(parkCausesOf(otherHead, RUN, 2, isProxy).causes.map((cause) => cause.resumeHelps)).toEqual([true, false, false]);
    const otherRun = [...accepts(spent, 'aaaaaaaaaaaa', INFRA, 'run-01JB0000000000000000000001'), ...accepts(1, 'aaaaaaaaaaaa', INFRA)];
    expect(parkCausesOf(otherRun, RUN, 2, isProxy).causes.map((cause) => cause.resumeHelps)).toEqual([true]);
    // Another step at that head keeps its own reading.
    const gate = [...accepts(spent, 'abcdef012345', INFRA), ...result(stepKey(2, 'gate'), 'completed', 'gate-failed')];
    expect(parkCausesOf(gate, RUN, 2, isProxy).causes.map((cause) => `${cause.step}/${cause.resumeHelps}`)).toEqual(['gate/true', 'accept/false', 'accept/false']);
  });

  // Each kind of cause goes through the same window (round-1 to round) and the same cure filter.
  const kinds: readonly { readonly name: string; readonly failure: (round: number, ordinal: number) => LaneRunJournalEntryRecord[]; readonly success: (round: number, ordinal: number) => LaneRunJournalEntryRecord[]; readonly step: string }[] = [
    {
      name: 'a refused collect',
      step: 'collect',
      failure: (round, ordinal) => result(stepKey(round, 'collect', ordinal), 'refused', 'collect-refused'),
      success: (round, ordinal) => result(stepKey(round, 'collect', ordinal), 'completed', 'collected'),
    },
    {
      name: 'a refused start with a provider code',
      step: 'dispatch',
      failure: (round, ordinal) => [
        ...result(stepKey(round, 'dispatch', ordinal), 'refused', 'runner-refused', 'next-seat-provider-error-none'),
        ...result(labelKey(), 'completed', 'provider-refused', 'provider-billing'),
      ],
      success: (round, ordinal) => result(stepKey(round, 'dispatch', ordinal), 'completed', 'dispatch-started'),
    },
  ];

  it.each(kinds)('leaves out $name from before the two-round window, with no cure involved', ({ failure, step }) => {
    expect(parkCausesOf(failure(0, 1), RUN, 2, isProxy).causes).toEqual([]);
    expect(parkCausesOf(failure(1, 1), RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual([step]);
    expect(parkCausesOf(failure(2, 1), RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual([step]);
  });

  it.each(kinds)('leaves out $name inside the window when a later success of the same step cured it', ({ failure, success, step }) => {
    const cured = [...failure(1, 1), ...success(2, 2)];
    expect(parkCausesOf(cured, RUN, 2, isProxy).causes).toEqual([]);
    // A success that came before the failure cures nothing.
    const notCured = [...success(1, 1), ...failure(2, 2)];
    expect(parkCausesOf(notCured, RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual([step]);
  });

  it('names a refused pre-merge step and a refused merge request as causes', () => {
    const entries = [
      ...result(mergeKey('premerge', 1), 'refused', 'grant-refused'),
      ...result(mergeKey('premerge', 2, 'aaaaaaaaaaaa'), 'refused', 'forge-refused'),
      ...result(mergeKey('merge-enqueue'), 'refused', 'merge-enqueue-refused', 'invalid-head'),
      parked(),
    ];
    const read = parkCausesOf(entries, RUN, 2, isProxy);
    expect(read.causes).toEqual([
      { step: 'merge-enqueue', reasonCode: 'merge-enqueue-refused', detail: null, resumeHelps: false },
      { step: 'premerge', reasonCode: 'forge-refused', detail: null, resumeHelps: false },
      { step: 'premerge', reasonCode: 'grant-refused', detail: null, resumeHelps: false },
    ]);
    expect(boundedParkCauses(read.causes, isProxy)).toEqual(read.causes);
    // A failed pre-merge step is completed, yet a failure: it is named, and it cures no earlier refusal.
    const failed = [
      ...result(mergeKey('premerge', 1), 'refused', 'forge-refused'),
      ...result(mergeKey('premerge', 2), 'completed', 'premerge-failure'),
    ];
    expect(parkCausesOf(failed, RUN, 2, isProxy).causes.map((cause) => cause.reasonCode)).toEqual(['premerge-failure', 'forge-refused']);
    // A later success of the same step and head still removes the cause.
    const cured = [
      ...result(mergeKey('premerge', 1), 'refused', 'forge-refused'),
      ...result(mergeKey('premerge', 2), 'completed', 'premerge-success'),
    ];
    expect(parkCausesOf(cured, RUN, 2, isProxy).causes).toEqual([]);
  });

  it('names an interrupted push that could not be proved done', () => {
    for (const code of ['observed-not-done', 'unobservable'] as const) {
      const entries = [...result(stepKey(2, 'push'), 'uncertain', code), parked()];
      expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([
        { step: 'push', reasonCode: code, detail: null, resumeHelps: false },
      ]);
    }
    const forge = result(mergeKey('premerge'), 'ambiguous', 'forge-ambiguous');
    expect(parkCausesOf(forge, RUN, 2, isProxy).causes).toEqual([
      { step: 'premerge', reasonCode: 'forge-ambiguous', detail: null, resumeHelps: false },
    ]);
  });

  it('drops an uncertain result once a later result closes its key', () => {
    for (const key of [stepKey(2, 'push'), mergeKey('merge-enqueue')]) {
      const entries = [
        laneRunIntentEntry(id(), RUN, key, null, NOW),
        laneRunResultEntry(id(), RUN, key, 'uncertain', 'unobservable', NOW, null),
        laneRunResultEntry(id(), RUN, key, 'overtaken', 'unobservable', NOW, null),
      ];
      expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([]);
      expect(parkCausesOf(entries.slice(0, 2), RUN, 2, isProxy).causes).toHaveLength(1);
    }
  });

  it('keeps the merge steps of another round and another run out of the causes', () => {
    const otherRun = 'run-01JB0000000000000000000001';
    for (const kind of ['premerge', 'merge-enqueue'] as const) {
      const at = (round: number) => result(mergeKey(kind, round), 'refused', 'forge-refused');
      expect(parkCausesOf(at(0), RUN, 2, isProxy).causes).toEqual([]);
      expect(parkCausesOf(at(2), RUN, 1, isProxy).causes).toEqual([]);
      expect(parkCausesOf(at(1), RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual([kind]);
      // An entry of this run under the key of another run names nothing.
      const foreign = result(mergeKey(kind, 2, 'abcdef012345', otherRun), 'refused', 'forge-refused');
      expect(parkCausesOf(foreign, RUN, 2, isProxy).causes).toEqual([]);
      expect(parkCausesOf(at(2), otherRun, 2, isProxy).causes).toEqual([]);
    }
  });

  it.each(['premerge', 'merge-enqueue'] as const)('a later %s success clears a refusal at its own head only', (kind) => {
    const refusal = result(mergeKey(kind, 2, 'aaaaaaaaaaaa'), 'refused', 'forge-refused');
    const stepsAfter = (round: number, head12: string) =>
      parkCausesOf([...refusal, ...result(mergeKey(kind, round, head12), 'completed', 'gate-passed')], RUN, 2, isProxy)
        .causes.map((cause) => cause.step);
    expect(stepsAfter(1, 'aaaaaaaaaaaa')).toEqual([]);
    expect(stepsAfter(2, 'bbbbbbbbbbbb')).toEqual([kind]);
  });

  it('keeps an unknown code and detail of a merge step out of the causes text', () => {
    const entries = [
      ...result(mergeKey('premerge'), 'refused', 'carried-text-code' as LaneRunResultReasonCode, 'a path /etc/x'),
      ...result(mergeKey('merge-enqueue'), 'refused', 'merge-enqueue-refused', 'no-reservation'),
    ];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes.map(parkCauseLine)).toEqual([
      '- cause: merge-enqueue/merge-enqueue-refused, resume does not help',
      '- cause: premerge/other, resume does not help',
    ]);
  });

  it('drops an escalation detail that is not in the allow-list', () => {
    const outside = [parked(), ...result(labelKey(), 'completed', 'escalation-refused', 'some-other-detail')];
    expect(parkCausesOf(outside, RUN, 2, isProxy)).toEqual({ readable: true, causes: [], escalation: null });
    for (const token of ['missing-seat-plan', 'escalation-seat-not-in-plan', 'escalation-seat-unconfigured', 'escalation-seat-free-barred', 'escalation-seat-unknown']) {
      const inside = [parked(), ...result(labelKey(), 'completed', 'escalation-refused', token)];
      expect(parkCausesOf(inside, RUN, 2, isProxy).escalation).toBe(token);
    }
  });

  it('reads the provider codes from the one closed list', () => {
    expect([...PARK_CAUSE_PROVIDER_CODES]).toEqual([...PROVIDER_REFUSAL_CODES]);
    expect(PROVIDER_REFUSAL_CODES).toEqual(['provider-billing', 'provider-auth', 'rate-limit']);
  });

  it('tells none recorded from unreadable and unwired', () => {
    const none = parkCausesOf([], RUN, 2, isProxy);
    expect(none).toEqual({ readable: true, causes: [], escalation: null });
    expect(parkCausesStateOf(none)).toBe('none');
    expect(parkCausesStateOf(parkCausesOf(null, RUN, 2, isProxy))).toBe('unreadable');
    expect(parkCausesStateOf(UNREADABLE_CAUSES)).toBe('unreadable');
    expect(parkCausesStateOf(null)).toBe('unwired');
    const listed = parkCausesOf(result(stepKey(2, 'collect'), 'refused', 'collect-refused'), RUN, 2, isProxy);
    expect(parkCausesStateOf(listed)).toBe('listed');
    expect(new Set(['none', 'unreadable', 'unwired'].map((state) => parkCausesStateText(state as 'none')))).toHaveProperty('size', 3);
  });

  it('does not list a failure that a later success of the same step and head cured', () => {
    const entries = [
      ...result(stepKey(1, 'collect', 1), 'refused', 'collect-refused'),
      ...result(stepKey(2, 'collect', 2), 'completed', 'collected'),
      ...result(stepKey(2, 'gate'), 'completed', 'gate-failed'),
    ];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual(['gate']);
    // A success of another step, or of the same step at another head, cures nothing.
    const other = [
      ...result(stepKey(2, 'gate'), 'completed', 'gate-failed'),
      ...result(stepKey(2, 'collect'), 'completed', 'collected'),
    ];
    expect(parkCausesOf(other, RUN, 2, isProxy).causes.map((cause) => cause.step)).toEqual(['gate']);
    const build = (head12: string) => {
      const built = buildLaneRunStepKey({ runId: RUN, round: 2, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12, retry: null });
      if (!built.ok) throw new Error('fixture key');
      return built.key;
    };
    const otherHead = [
      ...result(build('aaaaaaaaaaaa'), 'completed', 'gate-failed'),
      ...result(build('bbbbbbbbbbbb'), 'completed', 'gate-passed'),
    ];
    expect(parkCausesOf(otherHead, RUN, 2, isProxy).causes).toHaveLength(1);
    // A success that came BEFORE the failure cures nothing.
    const before = [...result(stepKey(2, 'collect', 2), 'completed', 'collected'), ...result(stepKey(2, 'collect', 3), 'refused', 'collect-refused')];
    expect(parkCausesOf(before, RUN, 2, isProxy).causes).toHaveLength(1);
  });

  it('a success on another head does not cure a failure', () => {
    const keyAt = (head12: string) => {
      const built = buildLaneRunStepKey({ runId: RUN, round: 2, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12, retry: null });
      if (!built.ok) throw new Error('fixture key');
      return built.key;
    };
    const entries = [
      ...result(keyAt('aaaaaaaaaaaa'), 'completed', 'gate-failed'),
      ...result(keyAt('bbbbbbbbbbbb'), 'completed', 'gate-passed'),
    ];
    const causes = parkCausesOf(entries, RUN, 2, isProxy).causes;
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject({ step: 'gate', reasonCode: 'gate-failed' });
  });

  it('refuses a hostile journal list without throwing and without inventing a cause', () => {
    const good = result(stepKey(2, 'collect'), 'refused', 'collect-refused');
    // An unreadable input is typed unreadable, never the readable "none recorded".
    const empty = { readable: false, causes: [], escalation: null };
    const holey = [...good];
    delete (holey as unknown[])[0];
    const withGetter = [...good];
    Object.defineProperty(withGetter, 1, { enumerable: true, get: () => good[1] });
    const arrayLike = { length: 2, 0: good[0], 1: good[1] };
    const huge = new Array<unknown>(PARK_CAUSES_ENTRIES_CAP + 1).fill(good[1]);
    const proxied = new Proxy([...good], {});
    const withSymbol = [...good] as unknown[] & Record<symbol, unknown>;
    withSymbol[Symbol('x')] = 1;
    for (const hostile of [null, undefined, 'text', 7, {}, arrayLike, holey, withGetter, huge, proxied, withSymbol]) {
      expect(parkCausesOf(hostile, RUN, 2, isProxy)).toEqual(empty);
    }
    // A bad run id, round or detector is refused with the same typed empty result.
    expect(parkCausesOf(good, null, 2, isProxy)).toEqual(empty);
    expect(parkCausesOf(good, '', 2, isProxy)).toEqual(empty);
    expect(parkCausesOf(good, RUN, -1, isProxy)).toEqual(empty);
    expect(parkCausesOf(good, RUN, 1.5, isProxy)).toEqual(empty);
    expect(parkCausesOf(good, RUN, Number.NaN, isProxy)).toEqual(empty);
    expect(parkCausesOf(good, RUN, '2', isProxy)).toEqual(empty);
    expect(parkCausesOf(good, RUN, 2, undefined as unknown as typeof isProxy)).toEqual(empty);
    // The same list, well formed, names its cause: the refusals above are the input's fault, not a constant.
    expect(parkCausesOf(good, RUN, 2, isProxy).causes).toHaveLength(1);
  });

  it('skips a malformed, accessor or proxied entry and keeps the readable ones', () => {
    const readable = result(stepKey(2, 'collect'), 'refused', 'collect-refused');
    const getterEntry = { ...readable[1]! } as Record<string, unknown>;
    Object.defineProperty(getterEntry, 'reasonCode', { enumerable: true, get: () => 'collect-refused' });
    const polluted = JSON.parse('{"__proto__": {"kind": "result"}, "kind": "result"}') as unknown;
    const entries = [
      null, 5, 'x', polluted, getterEntry,
      new Proxy({ ...readable[1]! }, {}),
      { ...readable[1]!, detail: 7 },
      { ...readable[1]!, kind: 'other' },
      ...readable,
    ];
    expect(parkCausesOf(entries, RUN, 2, isProxy).causes).toEqual([
      { step: 'collect', reasonCode: 'collect-refused', detail: null, resumeHelps: false },
    ]);
  });
});

describe('parkCauseText', () => {
  it('renders outside-scope file and extra count in parkCauseText without altering failing-test causes', () => {
    expect(parkCauseText({
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
      file: 'packages/example/a.ts', more: 2,
    })).toBe('collect/edit-only-diff-findings, resume does not help, outside-scope file: packages/example/a.ts (+2 more)');
    expect(parkCauseText({
      step: 'gate', reasonCode: 'gate-failed', detail: 'diff-check-outside-allowed-paths', resumeHelps: true,
      file: 'outside/file.ts',
    })).toBe('gate/gate-failed (diff-check-outside-allowed-paths), resume may help, outside-scope file: outside/file.ts');
    expect(parkCauseText({
      step: 'collect', reasonCode: 'edits-outside-owned-paths', detail: null, resumeHelps: false,
      file: 'other.txt',
    })).toBe('collect/edits-outside-owned-paths, resume does not help, outside-scope file: other.txt');
    expect(parkCauseText({
      step: 'gate', reasonCode: 'gate-failed', detail: null, resumeHelps: true,
      file: 'src/x.test.ts', test: 'names a thing', excerpt: 'expected 1', more: 1,
    })).toBe("gate/gate-failed, resume may help, failing test outside the run's allowed paths: src/x.test.ts (+1 more), test: names a thing, excerpt: expected 1");
    expect(parkCauseText({
      step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate', resumeHelps: false,
      file: 'test/y.spec.ts',
    })).toBe("accept/acceptance-rejected (slow-gate), resume does not help, failing test outside the run's allowed paths: test/y.spec.ts");
    // The safe-path screen applies to a file re-bound from a request.
    expect(boundedParkCauses([{
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
      file: 'dir with space/a.ts',
    }], isProxy)).toEqual([{
      step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false,
    }]);
  });
});

describe('boundedParkCauses', () => {
  it('re-bounds a request: unknown codes, details and shapes are dropped and the list is capped', () => {
    const ok = { step: 'collect', reasonCode: 'collect-refused', detail: null, resumeHelps: false };
    const input = [
      ok, ok, ok, ok,
      { ...ok, step: 'nope' },
      { ...ok, reasonCode: 'free text' },
    ];
    expect(boundedParkCauses(input, isProxy)).toHaveLength(PARK_CAUSES_MAX);
    expect(boundedParkCauses([{ ...ok, detail: 'a path /etc/x' }], isProxy)).toEqual([]);
    expect(boundedParkCauses([{ ...ok, resumeHelps: 'yes' }], isProxy)).toEqual([]);
    expect(boundedParkCauses([{ ...ok, reasonCode: 'other' }], isProxy)).toEqual([{ ...ok, reasonCode: 'other' }]);
    const withGetter = { ...ok };
    Object.defineProperty(withGetter, 'detail', { enumerable: true, get: () => null });
    for (const hostile of [null, 'x', {}, [withGetter], new Proxy([ok], {}), [new Proxy(ok, {})]]) {
      expect(boundedParkCauses(hostile, isProxy)).toEqual([]);
    }
    expect(boundedParkCauses([ok], undefined as unknown as typeof isProxy)).toEqual([]);
  });
});

describe('a review without a usable answer', () => {
  it.each([
    ['review-unknown', 'unparseable-verdict-truncated', 'resume may help'],
    ['review-unknown', 'unparseable-verdict-no-json', 'resume may help'],
    ['review-unknown', 'empty', 'resume may help'],
    ['review-no-receipt', 'not-read-only', 'resume does not help'],
    ['review-no-receipt', 'review-input-unreadable', 'resume does not help'],
  ] as const)('%s/%s is a cause that names what happened', (reasonCode, detail, help) => {
    const { causes } = parkCausesOf(result(stepKey(0, 'code-review'), 'completed', reasonCode, detail), RUN, 0, isProxy);
    expect(causes.map(parkCauseLine)).toEqual([`- cause: code-review/${reasonCode} (${detail}), ${help}`]);
  });

  it('is no cause once a later review of the head passed', () => {
    const key = stepKey(0, 'code-review');
    const entries = [...result(key, 'completed', 'review-unknown', 'empty'), ...result(`${key}/retry1`, 'completed', 'review-passed')];
    expect(parkCausesOf(entries, RUN, 0, isProxy).causes).toEqual([]);
  });
});

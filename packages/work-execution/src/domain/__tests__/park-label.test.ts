import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey, laneRunParkLabelKey, parseLaneRunKey } from '../lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { autoParkLabel, citationClearedAtLatestReviewHead, isSeatParkCapLabel, OPERATOR_PARK_LABELS, parkLabelOf, parseOperatorParkLabel, parseParkLabel, seatParkCountOf, seatParkStateOf } from '../park-label.js';

const RUN = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T10:00:00.000Z';
const ULID = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');
let counter = 0;
const id = () => ULID(counter++);

function reviewKey(head12: string, retry: number | null = null): string {
  const built = buildLaneRunStepKey({ runId: RUN, round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12, retry });
  if (!built.ok) throw new Error('fixture key');
  return built.key;
}

function review(key: string, reasonCode: 'review-unknown' | 'review-failed' | 'review-passed', detail: string | null): LaneRunJournalEntryRecord[] {
  return [laneRunIntentEntry(id(), RUN, key, null, NOW), laneRunResultEntry(id(), RUN, key, 'completed', reasonCode, NOW, detail)];
}

function label(value: string, operator = false): LaneRunJournalEntryRecord[] {
  const key = laneRunParkLabelKey(RUN, ULID(40 + counter++));
  if (!key.ok) throw new Error('fixture key');
  return [laneRunIntentEntry(id(), RUN, key.key, null, NOW), laneRunResultEntry(id(), RUN, key.key, 'completed', operator ? 'park-labelled-by-operator' : 'park-labelled', NOW, value)];
}

const HEAD = 'abcdef012345';

describe('park-label key (CRI C8)', () => {
  it('builds and parses a park-label key and refuses a malformed one', () => {
    const built = laneRunParkLabelKey(RUN, ULID(1));
    expect(built).toEqual({ ok: true, key: `${RUN}/park-label/${ULID(1)}` });
    expect(parseLaneRunKey(`${RUN}/park-label/${ULID(1)}`)).toEqual({ kind: 'park-label', runId: RUN, labelId: ULID(1) });
    expect(parseLaneRunKey(`${RUN}/park-label/not-a-ulid`)).toBeNull();
    expect(laneRunParkLabelKey('nope', ULID(1)).ok).toBe(false);
  });
});

describe('parkLabelOf', () => {
  it('is unlabelled with no label, and reads the latest label after the latest park', () => {
    expect(parkLabelOf([], RUN)).toBe('unlabelled');
    const entries = [
      laneRunConductEntry(id(), RUN, 'parked', NOW), ...label('true-blocker'), ...label('valid-unfixed'),
    ];
    expect(parkLabelOf(entries, RUN)).toBe('valid-unfixed');
  });

  it('an operator label beats a code label for the same park whatever the order', () => {
    const base = [laneRunConductEntry(id(), RUN, 'parked', NOW)];
    expect(parkLabelOf([...base, ...label('no-op'), ...label('true-blocker', true)], RUN)).toBe('true-blocker');
    expect(parkLabelOf([...base, ...label('true-blocker', true), ...label('no-op')], RUN)).toBe('true-blocker');
    expect(parkLabelOf([...base, ...label('true-blocker', true), ...label('valid-unfixed', true)], RUN)).toBe('valid-unfixed');
  });

  it('a label from an earlier park does not carry to the next park', () => {
    const entries = [
      laneRunConductEntry(id(), RUN, 'parked', NOW), ...label('no-op'),
      laneRunConductEntry(id(), RUN, 'fixing', NOW), laneRunConductEntry(id(), RUN, 'parked', NOW),
    ];
    expect(parkLabelOf(entries, RUN)).toBe('unlabelled');
  });

  it('parseParkLabel accepts only the five labels', () => {
    expect(['true-blocker', 'false-positive', 'stale-base', 'no-op', 'valid-unfixed'].map(parseParkLabel)).not.toContain(null);
    expect(parseParkLabel('unlabelled')).toBeNull();
    expect(parseParkLabel('x')).toBeNull();
  });
});

describe('citationClearedAtLatestReviewHead', () => {
  it('is true when the citation re-review passed', () => {
    const passed = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-passed', null)];
    expect(citationClearedAtLatestReviewHead(passed, RUN)).toBe(true);
  });

  it('does not auto-label false-positive when the citation re-review fails on valid blockers', () => {
    const failed = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-failed', null)];
    const citationCleared = citationClearedAtLatestReviewHead(failed, RUN);
    expect(citationCleared).toBe(false);
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared })).toBeNull();
  });

  it('is false when the invalid citation repeated, when no re-review ran, or on a later head', () => {
    const stands = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-failed', 'citation-stands')];
    expect(citationClearedAtLatestReviewHead(stands, RUN)).toBe(false);
    expect(citationClearedAtLatestReviewHead(review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), RUN)).toBe(false);
    const later = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-passed', null), ...review(reviewKey('111111111111'), 'review-failed', null)];
    expect(citationClearedAtLatestReviewHead(later, RUN)).toBe(false);
    const unknownAgain = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-unknown', 'unparseable-verdict')];
    expect(citationClearedAtLatestReviewHead(unknownAgain, RUN)).toBe(false);
  });
});

describe('autoParkLabel', () => {
  it('labels each known source and leaves the rest unlabelled', () => {
    expect(autoParkLabel({ reason: 'stale-base', citationCleared: false })).toBe('stale-base');
    expect(autoParkLabel({ reason: 'fix-no-progress', citationCleared: false })).toBe('no-op');
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: true })).toBe('false-positive');
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false })).toBeNull();
    expect(autoParkLabel({ reason: 'stale-base', citationCleared: true })).toBe('stale-base');
    // A citation-cleared review on the head says nothing about a park the review did not cause.
    for (const reason of ['cost-ceiling', 'halted', 'ci-failed-no-rounds', 'owner-merge', 'gate-unrelated']) {
      expect(autoParkLabel({ reason, citationCleared: true })).toBeNull();
    }
    expect(autoParkLabel({ reason: 'acceptance-rejected', citationCleared: true })).toBe('false-positive');
  });

  it('autoParkLabel writes robustness and false-positive but never true-blocker from the triage answer', () => {
    // A robustness-shaped park is labelled by the code.
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false, triage: 'robustness' })).toBe('robustness');
    expect(autoParkLabel({ reason: 'acceptance-rejected', citationCleared: false, triage: 'robustness' })).toBe('robustness');
    // A dispute is a false positive.
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false, triage: 'dispute' })).toBe('false-positive');
    expect(autoParkLabel({ reason: 'acceptance-rejected', citationCleared: false, triage: 'dispute' })).toBe('false-positive');
    // A true blocker is never written by the code: the label stays the operator's.
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false, triage: 'true-blocker' })).toBeNull();
    // An unknown answer and an absent answer change nothing.
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false, triage: 'unknown' })).toBeNull();
    expect(autoParkLabel({ reason: 'blocker-after-round-2', citationCleared: false })).toBeNull();
    // Only a review-caused park carries a triage label.
    expect(autoParkLabel({ reason: 'halted', citationCleared: false, triage: 'robustness' })).toBeNull();
    expect(autoParkLabel({ reason: 'halted', citationCleared: false, triage: 'dispute' })).toBeNull();
    expect(autoParkLabel({ reason: 'cost-ceiling', citationCleared: false, triage: 'robustness' })).toBeNull();
    // The seat-park labels are the code's own and ignore the triage.
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, triage: 'robustness' })).toBe('seat-park-review');
  });

  it('robustness is a code label, never an operator label', () => {
    expect(parseParkLabel('robustness')).toBe('robustness');
    expect(parseOperatorParkLabel('robustness')).toBeNull();
    expect(OPERATOR_PARK_LABELS).not.toContain('robustness');
    // The operator labels are the ones an operator may set, and they release a same-unit redispatch.
    expect(OPERATOR_PARK_LABELS).toEqual(['true-blocker', 'false-positive', 'stale-base', 'no-op', 'valid-unfixed']);
  });
});

describe('seat-unavailable park cap labels', () => {
  let seq = 0;
  function label(value: string, operator = false): LaneRunJournalEntryRecord[] {
    seq += 1;
    const key = laneRunParkLabelKey(RUN, '01JC' + String(seq).padStart(22, '0'));
    if (!key.ok) throw new Error('fixture key');
    const ids = ['01JD' + String(seq).padStart(22, '0'), '01JE' + String(seq).padStart(22, '0')];
    return [laneRunIntentEntry(ids[0]!, RUN, key.key, null, NOW), laneRunResultEntry(ids[1]!, RUN, key.key, 'completed', operator ? 'park-labelled-by-operator' : 'park-labelled', NOW, value)];
  }
  it('labels each park of a seat reason and the park that reaches the cap, per reason, default cap 3', () => {
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false })).toBe('seat-park-review');
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, priorSeatParks: 1 })).toBe('seat-park-review');
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, priorSeatParks: 2 })).toBe('seat-park-cap-review');
    expect(autoParkLabel({ reason: 'second-review-unavailable', citationCleared: false, priorSeatParks: 0 })).toBe('seat-park-second');
    expect(autoParkLabel({ reason: 'second-review-unavailable', citationCleared: false, priorSeatParks: 7 })).toBe('seat-park-cap-second');
  });

  it('honours a configured cap and reads an invalid one as the default', () => {
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, priorSeatParks: 1, maxSeatParks: 2 })).toBe('seat-park-cap-review');
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, priorSeatParks: 1, maxSeatParks: 0 })).toBe('seat-park-review');
    expect(autoParkLabel({ reason: 'review-seat-unavailable', citationCleared: false, priorSeatParks: 2, maxSeatParks: 21 })).toBe('seat-park-cap-review');
  });

  it('leaves every other park reason as before', () => {
    expect(autoParkLabel({ reason: 'ambiguous', citationCleared: false, priorSeatParks: 9 })).toBeNull();
    expect(autoParkLabel({ reason: 'fix-no-progress', citationCleared: false, priorSeatParks: 9 })).toBe('no-op');
  });

  it('counts code-written parks of one reason over the whole run, never an operator label or another reason', () => {
    const entries = [
      ...label('seat-park-review'),
      ...label('seat-park-second'),
      ...label('seat-park-review'),
      ...label('seat-park-cap-review'),
      ...label('seat-park-review', true),
    ];
    expect(seatParkCountOf(entries, RUN, 'review-seat-unavailable')).toBe(3);
    expect(seatParkCountOf(entries, RUN, 'second-review-unavailable')).toBe(1);
    expect(seatParkCountOf(entries, RUN, 'ambiguous')).toBe(0);
    expect(seatParkCountOf(entries, 'run-01JB0000000000000000000009', 'review-seat-unavailable')).toBe(0);
  });

  it('shows the cap label on the current park only: a later park without one reads unlabelled again', () => {
    const parked = (n: number) => laneRunConductEntry('01JF' + String(n).padStart(22, '0'), RUN, 'parked', NOW);
    const capped = [parked(1), ...label('seat-park-cap-review')];
    expect(parkLabelOf(capped, RUN)).toBe('seat-park-cap-review');
    expect(isSeatParkCapLabel(parkLabelOf(capped, RUN))).toBe(true);
    expect(parkLabelOf([...capped, parked(2)], RUN)).toBe('unlabelled');
    expect(isSeatParkCapLabel('seat-park-review')).toBe(false);
    expect(parseParkLabel('seat-park-cap-second')).toBe('seat-park-cap-second');
  });

  it('reads the seat-park state from the code labels only: an operator relabel never hides a cap, a missing label is unknown', () => {
    const parked = (n: number) => laneRunConductEntry('01JF' + String(n).padStart(22, '0'), RUN, 'parked', NOW);
    expect(seatParkStateOf([parked(1)], RUN)).toBe('unknown');
    expect(seatParkStateOf([parked(1), ...label('seat-park-review')], RUN)).toBe('counted');
    expect(seatParkStateOf([parked(1), ...label('seat-park-cap-second'), ...label('true-blocker', true)], RUN)).toBe('capped');
    expect(parkLabelOf([parked(1), ...label('seat-park-cap-second'), ...label('true-blocker', true)], RUN)).toBe('true-blocker');
    // An operator seat label is not the code's, and a label of an earlier park does not carry over.
    expect(seatParkStateOf([parked(1), ...label('seat-park-review', true)], RUN)).toBe('unknown');
    expect(seatParkStateOf([parked(1), ...label('seat-park-cap-review'), parked(2)], RUN)).toBe('unknown');
  });

  it('lets an operator set only the original labels', () => {
    expect(parseOperatorParkLabel('true-blocker')).toBe('true-blocker');
    for (const code of ['seat-park-review', 'seat-park-second', 'seat-park-cap-review', 'seat-park-cap-second', 'x', 3]) {
      expect(parseOperatorParkLabel(code)).toBeNull();
    }
  });
});

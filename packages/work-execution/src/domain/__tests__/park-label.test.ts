import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey, laneRunParkLabelKey, parseLaneRunKey } from '../lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { autoParkLabel, citationClearedAtLatestReviewHead, parkLabelOf, parseParkLabel } from '../park-label.js';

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
  it('is true when the citation re-review passed or failed on other grounds', () => {
    const passed = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-passed', null)];
    expect(citationClearedAtLatestReviewHead(passed, RUN)).toBe(true);
    const failed = [...review(reviewKey(HEAD), 'review-unknown', 'citation-invalid'), ...review(reviewKey(HEAD, 1), 'review-failed', null)];
    expect(citationClearedAtLatestReviewHead(failed, RUN)).toBe(true);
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
    for (const reason of ['cost-ceiling', 'halted', 'ci-failed-no-rounds', 'owner-merge', 'review-seat-unavailable', 'gate-unrelated']) {
      expect(autoParkLabel({ reason, citationCleared: true })).toBeNull();
    }
    expect(autoParkLabel({ reason: 'acceptance-rejected', citationCleared: true })).toBe('false-positive');
  });
});

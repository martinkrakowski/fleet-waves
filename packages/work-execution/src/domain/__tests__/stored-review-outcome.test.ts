import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import type { LaneRunKeyStep } from '../lane-run-records.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import { decideStoredReviewOutcome, type StoredReviewRun } from '../stored-review-outcome.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
const REQUEST = 'review-01JB0000000000000000000A01';
const MAJOR = { findingId: 'f-1', severity: 'major', summary: 'x', filePath: 'src/other.ts', line: null };

const RECEIPT = {
  receiptId: 'rcpt-1', requestId: REQUEST, kind: 'brief-check', reviewerModel: 'qwen-4',
  candidateHeadSha: HEAD, verdict: 'failed', findings: [MAJOR], clearedByScope: true,
};

function run(options: {
  round?: number; head?: string; step?: LaneRunKeyStep; requestId?: string;
  results?: readonly LaneRunResultReasonCode[]; asked?: number; presentRound?: number;
} = {}): StoredReviewRun {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: options.round ?? 1, step: options.step ?? 'brief-check', seatIndex: 0, attemptOrdinal: null,
    head12: (options.head ?? HEAD).slice(0, 12), retry: null,
  });
  if (!built.ok) throw new Error('fixture key');
  return {
    runId: RUN_ID,
    round: options.presentRound ?? 1,
    entries: [
      ...Array.from({ length: options.asked ?? 1 }, (_, i) =>
        laneRunIntentEntry('01JB000000000000000000001' + i, RUN_ID, built.key, options.requestId ?? REQUEST, NOW)),
      ...(options.results ?? ['review-passed']).map((reasonCode, i) =>
        laneRunResultEntry('01JB000000000000000000002' + i, RUN_ID, built.key, 'completed', reasonCode, NOW)),
    ],
  };
}

/** The run's journal with its entries of one kind belonging to another run. */
function foreign(kind: 'intent' | 'result'): StoredReviewRun {
  const own = run();
  return {
    ...own,
    entries: own.entries.map((entry) => (entry.kind === kind ? { ...entry, runId: 'run-01JB0000000000000000000001' } : entry)),
  };
}

describe('decideStoredReviewOutcome', () => {
  it('reads a failed review as passed when the store cleared it and its step passed it', () => {
    expect(decideStoredReviewOutcome(RECEIPT, run())).toBe('passed');
    expect(decideStoredReviewOutcome({ ...RECEIPT, kind: 'code-review' }, run({ step: 'code-review' }))).toBe('passed');
    expect(decideStoredReviewOutcome({ ...RECEIPT, kind: 'pre-merge' }, run({ step: 'pre-merge' }))).toBe('passed');
  });

  it.each<[string, object, StoredReviewRun]>([
    ['the store did not clear it', { clearedByScope: undefined }, run()],
    ['the mark is not the literal true', { clearedByScope: 'true' }, run()],
    ['one finding is a blocker', { findings: [MAJOR, { ...MAJOR, severity: 'blocker' }] }, run()],
    ['the step failed it', {}, run({ results: ['review-failed'] })],
    ['the step has both answers', {}, run({ results: ['review-passed', 'review-failed'] })],
    ['the step has no result', {}, run({ results: [] })],
    ['the step passed another request', {}, run({ requestId: 'review-01JB0000000000000000000A02' })],
    ['two intents name the request', {}, run({ asked: 2 })],
    ['the receipt has no request id', { requestId: null }, run()],
    ['the step was of another kind', {}, run({ step: 'code-review' })],
    ['the step was at another head', {}, run({ head: 'b'.repeat(40) })],
    ['the receipt is of another head', { candidateHeadSha: 'b'.repeat(40) }, run()],
    ['the step was in another round', {}, run({ round: 0 })],
    ['the run is another one', {}, { ...run(), runId: 'run-01JB0000000000000000000001' }],
    ['the intent is of another run', {}, foreign('intent')],
    ['the result is of another run', {}, foreign('result')],
    ['a pre-merge receipt was passed by a step of another kind', { kind: 'pre-merge' }, run()],
    ['a pre-merge receipt has no request id', { kind: 'pre-merge', requestId: null }, run({ step: 'pre-merge' })],
    ['a pre-merge receipt holds a blocker', { kind: 'pre-merge', findings: [{ ...MAJOR, severity: 'blocker' }] }, run({ step: 'pre-merge' })],
    ['its kind has no scope step', { kind: 'gate' }, run({ step: 'gate' })],
    ['the journal is empty', {}, { ...run(), entries: [] }],
  ])('keeps it failed when %s', (_name, change, journal) => {
    expect(decideStoredReviewOutcome({ ...RECEIPT, ...change }, journal)).toBe('failed');
  });

  it('keeps a cleared failure failed when the matching journal step is not a review kind', () => {
    // The step of the journal is the one the receipt names, but it is no review step at all.
    expect(decideStoredReviewOutcome({ ...RECEIPT, kind: 'gate' }, run({ step: 'gate' }))).toBe('failed');
  });

  it('never lifts what is not a readable failure', () => {
    expect(decideStoredReviewOutcome({ ...RECEIPT, findings: [] }, run())).toBe('unknown');
    expect(decideStoredReviewOutcome({ ...RECEIPT, verdict: 'unknown' }, run())).toBe('unknown');
    expect(decideStoredReviewOutcome(null, run())).toBe('unknown');
    expect(decideStoredReviewOutcome(RECEIPT, { ...run(), entries: null as unknown as StoredReviewRun['entries'] })).toBe('failed');
  });

  it('keeps the severity outcome of every other review', () => {
    const minor = { ...MAJOR, severity: 'minor' };
    expect(decideStoredReviewOutcome({ ...RECEIPT, clearedByScope: undefined, findings: [minor] }, run({ results: [] }))).toBe('passed');
  });
});

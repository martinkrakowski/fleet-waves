import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { ReportSeatPassRatesUseCase } from '../ReportSeatPassRatesUseCase.use-case.js';

const RUN = 'run-01JB0000000000000000000000';
const HEAD = 'a'.repeat(12);

function key(step: 'dispatch' | 'gate' | 'code-review', ordinal: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: step === 'dispatch' ? ordinal : null,
    head12: step === 'dispatch' ? null : HEAD,
    retry: null,
  });
  if (!built.ok) {
    throw new Error(JSON.stringify(built));
  }
  return built.key;
}

const intent = (attemptId: string, ordinal: number) =>
  ({ kind: 'intent', key: key('dispatch', ordinal), mintedId: attemptId }) as LaneRunJournalEntryRecord;
const verdict = (step: 'gate' | 'code-review', reasonCode: string) =>
  ({ kind: 'result', outcome: 'completed', key: key(step, 1), reasonCode }) as LaneRunJournalEntryRecord;

const report = (minSample: number) =>
  new ReportSeatPassRatesUseCase({
    runRepo: { list: async () => [{ runId: RUN, tier: 2 }] as never },
    runJournal: {
      listForRun: async () => [
        intent('one', 1),
        verdict('gate', 'gate-failed'),
        intent('two', 2),
        verdict('gate', 'gate-failed'),
        verdict('gate', 'gate-passed'),
        verdict('code-review', 'review-passed'),
      ],
    },
    attemptRepo: {
      listAllAttempts: async () =>
        ['one', 'two'].map((id) => ({ id, seatSelection: { seatId: 'seat-a', role: 'first-pass' } })) as never,
    },
  }).reportSeatPassRates({ minSample });

describe('ReportSeatPassRatesUseCase', () => {
  it('counts the last verdict of each attempt by seat, role and tier', async () => {
    expect(await report(1)).toEqual({
      outcome: 'reported',
      minSample: 1,
      seats: [
        {
          seatId: 'seat-a',
          role: 'first-pass',
          tier: 2,
          gate: { passed: 1, total: 2, rate: 0.5 },
          review: { passed: 1, total: 1, rate: 1 },
          sampleSufficient: true,
        },
      ],
    });
  });

  it('shows no rate below the minimum sample and refuses a bad minimum', async () => {
    const result = await report(2);
    expect(result).toMatchObject({ seats: [{ gate: { rate: 0.5 }, review: { rate: null }, sampleSufficient: false }] });
    expect(await report(0)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });
});

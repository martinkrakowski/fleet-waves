import { describe, expect, it } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { seatPassRates } from '../../../domain/seat-pass-rates.js';
import { ReportSeatPassRatesUseCase } from '../ReportSeatPassRatesUseCase.use-case.js';

const RUN = 'run-01JB0000000000000000000000';
const HEAD = 'a'.repeat(12);

type Step = 'dispatch' | 'gate' | 'code-review' | 'accept';

function key(step: Step, ordinal: number): string {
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
const verdict = (step: 'gate' | 'code-review' | 'accept', reasonCode: string, detail: string | null = null) =>
  ({ kind: 'result', outcome: 'completed', key: key(step, 1), reasonCode, detail }) as LaneRunJournalEntryRecord;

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
  it('counts the last verdict of each attempt', async () => {
    expect(await report(1)).toEqual({
      outcome: 'reported',
      minSample: 1,
      runCount: 1,
      rule: { minSample: 1, minGateRate: 0.8, minReviewRate: 0.8 },
      seats: [
        {
          seatId: 'seat-a',
          role: 'first-pass',
          tier: 2,
          gate: { passed: 1, total: 2, rate: 0.5 },
          review: { passed: 1, total: 1, rate: 1 },
          sampleSufficient: true,
          proposal: 'keep',
        },
      ],
    });
  });

  it('keeps one row per seat, role and tier', () => {
    const other = 'run-01JB0000000000000000000001';
    const passed = (id: string) => [intent(id, 1), verdict('gate', 'gate-passed')];
    const rows = seatPassRates({
      runs: [{ runId: RUN, tier: 1 }, { runId: other, tier: 2 }] as never,
      journals: new Map([
        [RUN, [...passed('a1'), ...passed('b1'), ...passed('a-fix')]],
        [other, passed('a2')],
      ]),
      attempts: [
        { id: 'a1', seatSelection: { seatId: 'seat-a', role: 'first-pass' } },
        { id: 'b1', seatSelection: { seatId: 'seat-b', role: 'first-pass' } },
        { id: 'a-fix', seatSelection: { seatId: 'seat-a', role: 'fix' } },
        { id: 'a2', seatSelection: { seatId: 'seat-a', role: 'first-pass' } },
      ] as never,
      minSample: 1,
    });
    expect(rows.map((row) => [row.seatId, row.role, row.tier, row.gate.total])).toEqual([
      ['seat-a', 'first-pass', 1, 1],
      ['seat-a', 'first-pass', 2, 1],
      ['seat-a', 'fix', 1, 1],
      ['seat-b', 'first-pass', 1, 1],
    ]);
  });

  const gateCount = (...entries: readonly LaneRunJournalEntryRecord[]) =>
    seatPassRates({
      runs: [{ runId: RUN, tier: 1 }] as never,
      journals: new Map([[RUN, [intent('one', 1), ...entries]]]),
      attempts: [{ id: 'one', seatSelection: { seatId: 'seat-a', role: 'fix' } }] as never,
      minSample: 1,
    }).map((row) => [row.gate.passed, row.gate.total]);
  const fastPass = verdict('gate', 'gate-passed', 'phased');

  it.each([
    ['the slow phase failed', [fastPass, verdict('accept', 'acceptance-rejected', 'slow-gate')], [[0, 1]]],
    ['the head was accepted', [fastPass, verdict('accept', 'accepted')], [[1, 1]]],
    ['the slow phase is still owed', [fastPass], [[0, 0]]],
    ['the slow phase is owed after a second try', [verdict('gate', 'gate-passed', 'phased-after-targeted-rerun')], [[0, 0]]],
    ['the slow phase gave no verdict', [fastPass, verdict('accept', 'acceptance-rejected', 'slow-gate-infra')], [[0, 0]]],
    ['a full pass was rejected for another reason', [verdict('gate', 'gate-passed'), verdict('accept', 'acceptance-rejected', 'review-findings')], [[1, 1]]],
    ['a retry after the slow phase passed in full', [fastPass, verdict('accept', 'acceptance-rejected', 'slow-gate'), verdict('gate', 'gate-passed')], [[1, 1]]],
  ])('counts a two-phase gate by both phases: %s', (_name, entries, expected) => {
    expect(gateCount(...entries)).toEqual(expected);
  });

  it.each(['command-not-found', 'gate-record-unwritable'])('counts no verdict for a gate that could not run (%s)', (detail) => {
    expect(gateCount(verdict('gate', 'gate-failed', detail))).toEqual([]);
    expect(gateCount(verdict('gate', 'gate-failed', 'changed-path-outside-allowed'))).toEqual([[0, 1]]);
  });

  it('refuses when a store cannot be read and says so when there was no run to count', async () => {
    const stores = (list: () => Promise<never>, attempts: () => Promise<never>) =>
      new ReportSeatPassRatesUseCase({
        runRepo: { list },
        runJournal: { listForRun: async () => [] },
        attemptRepo: { listAllAttempts: attempts },
      }).reportSeatPassRates({});
    const none = async () => [] as never;
    const broken = async () => {
      throw new Error('unreadable');
    };
    expect(await stores(broken, none)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await stores(none, broken)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await stores(none, none)).toMatchObject({ outcome: 'reported', runCount: 0, seats: [] });
  });

  it('proposes promotion only with both samples and both rates at the bar', () => {
    const rows = (gates: readonly boolean[], reviews: readonly boolean[], minSample: number) => {
      const count = Math.max(gates.length, reviews.length);
      const entries = Array.from({ length: count }, (_, index) => [
        intent(`id-${index}`, index + 1),
        ...(index < gates.length ? [verdict('gate', gates[index] ? 'gate-passed' : 'gate-failed')] : []),
        ...(index < reviews.length ? [verdict('code-review', reviews[index] ? 'review-passed' : 'review-failed')] : []),
      ]).flat();
      return seatPassRates({
        runs: [{ runId: RUN, tier: 1 }] as never,
        journals: new Map([[RUN, entries]]),
        attempts: Array.from({ length: count }, (_, index) => ({
          id: `id-${index}`,
          seatSelection: { seatId: 'seat-a', role: 'fix' },
        })) as never,
        minSample,
      })[0]?.proposal;
    };
    const fourOfFive = [true, true, true, true, false];
    expect(rows(fourOfFive, fourOfFive, 5)).toBe('propose-promotion');
    expect(rows(fourOfFive, [true, true, true, false, false], 5)).toBe('keep');
    expect(rows([true, true, true, false, false], fourOfFive, 5)).toBe('keep');
    expect(rows(fourOfFive, [true], 5)).toBe('insufficient-sample');
  });

  it('counts a gate reason only from a gate step', () => {
    const [row] = seatPassRates({
      runs: [{ runId: RUN, tier: 1 }] as never,
      journals: new Map([[RUN, [intent('one', 1), verdict('code-review', 'gate-passed'), verdict('gate', 'review-passed')]]]),
      attempts: [{ id: 'one', seatSelection: { seatId: 'seat-a', role: 'fix' } }] as never,
      minSample: 1,
    });
    expect(row).toBeUndefined();
  });

  it('does not credit verdicts after a dispatch intent with null mintedId to the previous attempt', () => {
    const missingMinted = {
      kind: 'intent',
      key: key('dispatch', 2),
      mintedId: null,
    } as LaneRunJournalEntryRecord;
    const [row] = seatPassRates({
      runs: [{ runId: RUN, tier: 1 }] as never,
      journals: new Map([
        [
          RUN,
          [
            intent('one', 1),
            verdict('gate', 'gate-failed'),
            missingMinted,
            verdict('gate', 'gate-passed'),
            verdict('code-review', 'review-passed'),
          ],
        ],
      ]),
      attempts: [{ id: 'one', seatSelection: { seatId: 'seat-a', role: 'fix' } }] as never,
      minSample: 1,
    });
    expect(row).toMatchObject({
      gate: { passed: 0, total: 1, rate: 0 },
      review: { passed: 0, total: 0, rate: null },
      sampleSufficient: false,
      proposal: 'insufficient-sample',
    });
  });

  it('shows no rate below the minimum sample and refuses a bad minimum', async () => {
    const result = await report(2);
    expect(result).toMatchObject({ seats: [{ gate: { rate: 0.5 }, review: { rate: null }, sampleSufficient: false }] });
    expect(await report(0)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });
});

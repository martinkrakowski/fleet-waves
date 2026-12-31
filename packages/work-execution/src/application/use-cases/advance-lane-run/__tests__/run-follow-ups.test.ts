/** The collection of the follow-ups of a whole run, over fake receipt reads. */
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { FindReviewReceiptRequest, FindReviewReceiptResult, ReviewReceiptSummary } from '../../../ports/out/ReviewRequestPort.out-port.js';
import { runFollowUpsOf } from '../run-follow-ups.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN = 'run-01JB0000000000000000000001';
const NOW = '2026-10-27T10:00:00.000Z';
const HEADS = ['a', 'b', 'c'].map((digit) => digit.repeat(40));

type Step = 'brief-check' | 'code-review' | 'pre-merge';
type Reason = Parameters<typeof laneRunResultEntry>[4];

let entryCount = 0;
const entryId = (): string => `01JB${String((entryCount += 1)).padStart(22, '0')}`;

function keyOf(step: Step, round: number, retry: number | null = null, runId = RUN_ID): string {
  const built = buildLaneRunStepKey({
    runId, round, step, seatIndex: 0, attemptOrdinal: null, head12: HEADS[round]!.slice(0, 12), retry,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return built.key;
}

const intent = (key: string, mintedId: string | null, runId = RUN_ID): LaneRunJournalEntryRecord =>
  laneRunIntentEntry(entryId(), runId, key, mintedId, NOW);
const result = (key: string, reason: Reason, detail: string | null = null): LaneRunJournalEntryRecord =>
  laneRunResultEntry(entryId(), RUN_ID, key, 'completed', reason, NOW, detail);

/** A review whose open remarks were recorded for later. */
const kept = (key: string, requestId: string): LaneRunJournalEntryRecord[] => [
  intent(key, requestId), result(key, 'review-passed', 'follow-up-findings'),
];

const attempt = (id: string, headCommit: string | null): AttemptRecord =>
  ({ id, artifacts: headCommit === null ? null : { headCommit } }) as unknown as AttemptRecord;
const ATTEMPTS = HEADS.map((head, index) => attempt(`attempt-${index}`, head));

/** A receipt with these entries; the ids in `followUps` are the ones kept for later. */
function receiptOf(ids: readonly string[], followUps: readonly string[], over: Partial<ReviewReceiptSummary> = {}): ReviewReceiptSummary {
  return {
    receiptId: `receipt-${ids.join('-')}`, requestId: 'any', kind: 'code-review', reviewerModel: 'model', candidateHeadSha: HEADS[0]!,
    verdict: 'failed',
    findings: ids.map((findingId) => ({ findingId, severity: 'major', summary: `text ${findingId}`, filePath: 'src/a.ts', line: 1 })),
    ...(followUps.length > 0 ? { followUpFindingIds: followUps } : {}),
    ...over,
  };
}

type Stored = ReviewReceiptSummary | 'unavailable' | 'throw';

/** Receipts by `<attempt>/<request>/<head digit>`; anything else is not found. */
function readerOf(stored: Readonly<Record<string, Stored>>) {
  const reads: string[] = [];
  const findReviewReceipt = async (request: FindReviewReceiptRequest): Promise<FindReviewReceiptResult> => {
    const place = `${request.attemptId}/${request.requestId}/${request.candidateHeadSha[0]}`;
    reads.push(place);
    const answer = stored[place];
    if (answer === 'throw') {
      throw new Error('not readable');
    }
    if (answer === 'unavailable') {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    return answer === undefined
      ? { outcome: 'not-found' }
      : { outcome: 'found', receipt: { ...answer, receiptId: `receipt-${request.requestId}`, candidateHeadSha: request.candidateHeadSha } };
  };
  return { reads, findReviewReceipt };
}

async function collect(
  entries: readonly LaneRunJournalEntryRecord[],
  stored: Readonly<Record<string, Stored>>,
  attempts: readonly (AttemptRecord | null)[] = ATTEMPTS,
) {
  const reader = readerOf(stored);
  const { findings, complete } = await runFollowUpsOf({ reviewRequest: reader, entries, attempts, runId: RUN_ID });
  return {
    ids: findings.map(({ findingId }) => findingId),
    severities: findings.map(({ severity }) => severity),
    complete,
    reads: reader.reads,
  };
}

describe('the follow-ups of a run', () => {
  it('collects the follow-ups of every round and both kinds once each', async () => {
    const entries = [
      ...kept(keyOf('brief-check', 0), 'q-1'),
      intent(keyOf('code-review', 0), 'q-2'),
      result(keyOf('code-review', 0), 'review-failed'),
      ...kept(keyOf('brief-check', 1), 'q-3'),
      ...kept(keyOf('code-review', 1), 'q-4'),
      ...kept(keyOf('code-review', 1), 'q-4'),
      ...kept(keyOf('code-review', 2), 'q-5'),
    ];
    const { ids, complete, reads } = await collect(entries, {
      'attempt-0/q-1/a': receiptOf(['f-1', 'f-2'], ['f-2']),
      'attempt-0/q-2/a': receiptOf(['f-3'], []),
      'attempt-1/q-3/b': receiptOf(['f-4'], ['f-4']),
      'attempt-1/q-4/b': receiptOf(['f-5', 'f-6', 'f-7'], ['f-7', 'f-5']),
      'attempt-2/q-5/c': receiptOf(['f-7', 'f-8'], ['f-7', 'f-8']),
    });
    expect(ids).toEqual(['f-2', 'f-4', 'f-5', 'f-7', 'f-8']);
    expect(complete).toBe(true);
    expect(reads).toEqual(['attempt-0/q-1/a', 'attempt-0/q-2/a', 'attempt-1/q-3/b', 'attempt-1/q-4/b', 'attempt-2/q-5/c']);
  });

  it('reads no other step, no other run and no request without an id', async () => {
    const { ids, complete, reads } = await collect(
      [
        intent(keyOf('pre-merge', 0), 'q-1'),
        intent(keyOf('code-review', 0, null, OTHER_RUN), 'q-2', OTHER_RUN),
        intent(keyOf('code-review', 0), null),
        result(keyOf('code-review', 0), 'review-passed'),
      ],
      { 'attempt-0/q-1/a': receiptOf(['f-1'], ['f-1']), 'attempt-0/q-2/a': receiptOf(['f-2'], ['f-2']) },
    );
    expect({ ids, complete, reads }).toEqual({ ids: [], complete: true, reads: [] });
  });

  it('finds the receipt under any attempt that collected the same head', async () => {
    const attempts = [attempt('attempt-0', HEADS[0]!), attempt('attempt-x', null), attempt('attempt-1', HEADS[0]!)];
    const stored = { 'attempt-1/q-1/a': receiptOf(['f-1'], ['f-1']) };
    const { ids, complete, reads } = await collect(kept(keyOf('code-review', 0), 'q-1'), stored, attempts);
    expect({ ids, complete }).toEqual({ ids: ['f-1'], complete: true });
    expect(reads).toEqual(['attempt-0/q-1/a', 'attempt-1/q-1/a']);
  });

  it('an unreadable receipt makes the collection incomplete and never throws', async () => {
    const entries = [...kept(keyOf('code-review', 0), 'q-1'), ...kept(keyOf('code-review', 1), 'q-2')];
    const second = { 'attempt-1/q-2/b': receiptOf(['f-2'], ['f-2']) };
    for (const answer of ['unavailable', 'throw'] as const) {
      const { ids, complete } = await collect(entries, { 'attempt-0/q-1/a': answer, ...second });
      expect({ ids, complete }, answer).toEqual({ ids: ['f-2'], complete: false });
    }
    // The record of the attempt is missing, or it has no head.
    for (const first of [null, attempt('attempt-0', null)]) {
      const { ids, complete } = await collect(entries, second, [first, ATTEMPTS[1]!]);
      expect({ ids, complete }).toEqual({ ids: ['f-2'], complete: false });
    }
    // Neither the port nor the journal can be read.
    const input = { reviewRequest: readerOf({}), entries, attempts: ATTEMPTS, runId: RUN_ID };
    expect(await runFollowUpsOf({ ...input, reviewRequest: undefined })).toEqual({ findings: [], complete: false });
    expect(await runFollowUpsOf({ ...input, entries: null as never })).toEqual({ findings: [], complete: false });
  });

  it('a receipt that is not found is missing only when the journal says there was one', async () => {
    const key = keyOf('code-review', 0);
    const cases: readonly (readonly [Reason, string | null, boolean])[] = [
      ['review-no-receipt', 'timeout', true],
      ['review-unknown', null, true],
      ['review-unknown', 'prior-verdict-missing', false],
      ['review-passed', 'follow-up-findings', false],
      ['review-failed', null, false],
    ];
    for (const [reason, detail, complete] of cases) {
      const answer = await collect([intent(key, 'q-1'), result(key, reason, detail)], {});
      expect({ ids: answer.ids, complete: answer.complete }, `${reason} ${detail}`).toEqual({ ids: [], complete });
    }
    expect((await collect([intent(key, 'q-1')], {})).complete).toBe(true);
    // No attempt has the head, so nothing was read.
    expect((await collect([intent(key, 'q-1')], {}, [ATTEMPTS[1]!])).complete).toBe(false);
    // Another attempt whose record is missing may hold it.
    expect((await collect([intent(key, 'q-1')], {}, [...ATTEMPTS, null])).complete).toBe(false);
  });

  it('an id that another review raises again is no follow-up', async () => {
    const first = kept(keyOf('code-review', 0), 'q-1');
    const early = receiptOf(['f-1', 'f-2'], ['f-1', 'f-2']);
    const nit = { findingId: 'f-1', severity: 'nit', summary: 'text', filePath: null, line: null } as const;
    const cases: readonly (readonly [string, 0 | 1, ReviewReceiptSummary, readonly string[]])[] = [
      ['open on the same head', 0, receiptOf(['f-1'], []), ['f-2']],
      ['kept twice on the same head', 0, receiptOf(['f-1'], ['f-1']), ['f-2']],
      ['open on a later head', 1, receiptOf(['f-1'], []), ['f-2']],
      ['kept again on a later head', 1, receiptOf(['f-1'], ['f-1']), ['f-1', 'f-2']],
      ['only a nit', 0, receiptOf([], [], { findings: [nit] }), ['f-1', 'f-2']],
      ['in a review that no longer counts', 0, receiptOf(['f-1'], [], { superseded: true }), ['f-1', 'f-2']],
    ];
    for (const [label, round, other, expected] of cases) {
      const key = keyOf('code-review', round, 1);
      const answer = other.followUpFindingIds === undefined ? [intent(key, 'q-2'), result(key, 'review-failed')] : kept(key, 'q-2');
      const place = round === 0 ? 'attempt-0/q-2/a' : 'attempt-1/q-2/b';
      const { ids, complete } = await collect([...first, ...answer], { 'attempt-0/q-1/a': early, [place]: other });
      expect({ ids: [...ids].sort(), complete }, label).toEqual({ ids: expected, complete: true });
    }
    const twice = { 'attempt-0/q-1/a': receiptOf(['f-1', 'f-2', 'f-1'], ['f-1', 'f-2', 'f-1']) };
    expect((await collect(first, twice)).ids).toEqual(['f-2']);
  });

  it('keeps the blocking finding when a follow-up id also appears as minor or nit', async () => {
    const key = keyOf('code-review', 0);
    for (const [low, high] of [['minor', 'major'], ['nit', 'blocker']] as const) {
      const receipt = receiptOf(['f-1'], ['f-1'], {
        findings: [
          { findingId: 'f-1', severity: low, summary: 'low text', filePath: null, line: null },
          { findingId: 'f-1', severity: high, summary: 'high text', filePath: null, line: null },
        ],
      });
      const { ids, severities, complete } = await collect(kept(key, 'q-1'), { 'attempt-0/q-1/a': receipt });
      expect({ ids, severities, complete }, low).toEqual({ ids: ['f-1'], severities: [high], complete: true });
    }
  });

  it('marks the collection incomplete when a named follow-up id has no blocking finding', async () => {
    const key = keyOf('code-review', 0);
    const minorOnly = receiptOf(['f-1'], ['f-1'], {
      findings: [{ findingId: 'f-1', severity: 'minor', summary: 'low text', filePath: null, line: null }],
    });
    const minor = await collect(kept(key, 'q-1'), { 'attempt-0/q-1/a': minorOnly });
    expect({ ids: minor.ids, complete: minor.complete }).toEqual({ ids: [], complete: false });
    // An id that names no finding at all is just as incomplete.
    const missing = await collect(kept(key, 'q-1'), { 'attempt-0/q-1/a': receiptOf(['f-2'], ['f-1']) });
    expect({ ids: missing.ids, complete: missing.complete }).toEqual({ ids: [], complete: false });
  });

  it('a receipt and a journal that disagree about follow-ups make the collection incomplete', async () => {
    const key = keyOf('code-review', 0);
    const none = receiptOf(['f-1'], []);
    const some = receiptOf(['f-1'], ['f-1']);
    const cases: readonly (readonly [Reason, string | null, ReviewReceiptSummary, boolean])[] = [
      ['review-passed', 'follow-up-findings', some, true],
      ['review-passed', 'follow-up-findings', none, false],
      ['review-passed', null, some, false],
      ['review-failed', null, some, false],
      ['review-failed', null, none, true],
      ['review-unknown', 'prior-verdict-missing', some, true],
      ['review-unknown', 'prior-verdict-missing', none, false],
      ['review-unknown', 'prior-verdict-missing', receiptOf([], []), true],
    ];
    for (const [reason, detail, receipt, complete] of cases) {
      const answer = await collect([intent(key, 'q-1'), result(key, reason, detail)], { 'attempt-0/q-1/a': receipt });
      const label = `${reason} ${detail} ${receipt.followUpFindingIds}`;
      expect({ ids: answer.ids, complete: answer.complete }, label).toEqual({ ids: receipt.followUpFindingIds ?? [], complete });
    }
    // Follow-ups without any result in the journal.
    expect(await collect([intent(key, 'q-1')], { 'attempt-0/q-1/a': some })).toMatchObject({ ids: ['f-1'], complete: false });
  });
});

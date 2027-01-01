import { describe, expect, it } from 'vitest';

import {
  buildMergeKey,
  MERGE_KEY_TRANSIENT_REFUSAL_REASON,
} from '../lane-run-keys.js';
import type { MergeKeyRetryProof } from '../lane-run-keys.js';
import { LANE_RUN_JOURNAL_OUTCOMES } from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../lane-run-journal.js';
import {
  MERGE_ACTION_MAX_RETRY,
  MERGE_ACTION_RETRY_WAIT_MS,
  planMergeActionAttempt,
} from '../merge-action-retry.js';

const REPO_DIGEST = 'fedcba987654';
const HEAD12 = '0123456789ab';
const RUN_ID = 'run-01JB0000000000000000000000';
const BASE_KEY = `merge/${REPO_DIGEST}/42/${HEAD12}/merge-pr`;
/** The keys a plan must lead to, written out so that no builder is compared with itself. */
const RETRY_KEYS: Readonly<Record<number, string>> = {
  1: 'merge/fedcba987654/42/0123456789ab/merge-pr/r1',
  2: 'merge/fedcba987654/42/0123456789ab/merge-pr/r2',
  9: 'merge/fedcba987654/42/0123456789ab/merge-pr/r9',
};
const BASE_RECORDED_AT = '2026-01-01T00:00:00.000Z';

const DRY_RUN_PROOF: MergeKeyRetryProof = {
  priorOutcome: 'dry-run',
  priorReasonCode: null,
  postconditionAbsent: true,
};

function proofOfResult(entry: LaneRunJournalEntryRecord): MergeKeyRetryProof {
  if (entry.kind !== 'result' || entry.outcome === null) {
    throw new Error('expected a journal result entry');
  }
  return {
    priorOutcome: entry.outcome,
    priorReasonCode: entry.reasonCode ?? null,
    postconditionAbsent: true,
  };
}

function mergeKey(retry: number | null, proof: MergeKeyRetryProof): string {
  const built = buildMergeKey({
    repoDigest: REPO_DIGEST,
    pullRequest: 42,
    head12: HEAD12,
    action: 'merge-pr',
    attemptOrdinal: null,
    retry,
    retryProof: retry === null ? null : proof,
  });
  if (!built.ok) throw new Error(built.error);
  return built.key;
}

function keyForOrdinal(ordinal: number, proof: MergeKeyRetryProof): string {
  return ordinal === 0 ? BASE_KEY : mergeKey(ordinal, proof);
}

function intent(key: string, recordedAtIso: string, entryId: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'intent',
    key,
    runId: RUN_ID,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function result(
  key: string,
  recordedAtIso: string,
  entryId: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: string | null = null,
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'result',
    key,
    runId: RUN_ID,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome,
    reasonCode,
    detail: null,
    grantId: null,
    state: null,
  };
}

function settled(reason: { outcome: LaneRunJournalOutcome; reasonCode?: string | null }): LaneRunJournalEntryRecord[] {
  return [
    intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
    result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', reason.outcome, reason.reasonCode ?? null),
  ];
}

function expectAttemptWithProof(
  plan: ReturnType<typeof planMergeActionAttempt>,
  ordinal: number,
  proof: MergeKeyRetryProof,
  reconcileFirst = false,
): void {
  expect(plan).toStrictEqual({
    kind: 'attempt',
    retry: { ordinal, proof },
    ...(reconcileFirst ? { reconcileFirst: true } : {}),
  });
  const expectedKey = RETRY_KEYS[ordinal];
  if (expectedKey === undefined) throw new Error(`no fixed key for ordinal ${ordinal}`);
  if (plan.kind !== 'attempt' || plan.retry === null) {
    throw new Error('expected a retry attempt');
  }
  const built = buildMergeKey({
    repoDigest: REPO_DIGEST,
    pullRequest: 42,
    head12: HEAD12,
    action: 'merge-pr',
    attemptOrdinal: null,
    retry: plan.retry.ordinal,
    retryProof: plan.retry.proof,
  });
  expect(built).toEqual({ ok: true, key: expectedKey });
  // the proof must be exactly the one the key builder accepts for this ordinal
  const rejected = buildMergeKey({
    repoDigest: REPO_DIGEST,
    pullRequest: 42,
    head12: HEAD12,
    action: 'merge-pr',
    attemptOrdinal: null,
    retry: plan.retry.ordinal,
    retryProof: null,
  });
  expect(rejected).toEqual({
    ok: false,
    error: 'LaneRun merge key retry requires a postcondition-absent proof',
  });
}

describe('planMergeActionAttempt', () => {
  it('starts on the base key', () => {
    expect(planMergeActionAttempt([], '2026-01-01T00:10:00.000Z')).toEqual({
      kind: 'attempt',
      retry: null,
    });
    expect(planMergeActionAttempt([[]], '2026-01-01T00:10:00.000Z')).toEqual({
      kind: 'attempt',
      retry: null,
    });
    // A non-empty base listing is judged by its result instead of starting over.
    expect(planMergeActionAttempt([settled({ outcome: 'completed' })], '2026-01-01T00:10:00.000Z')).toEqual({
      kind: 'settled',
    });
  });

  it('never repeats a settled action', () => {
    const settledOutcomes = LANE_RUN_JOURNAL_OUTCOMES.filter(
      (outcome) => outcome !== 'dry-run' && outcome !== 'not-started' && outcome !== 'ambiguous',
    );
    for (const outcome of settledOutcomes) {
      expect(planMergeActionAttempt([settled({ outcome })], '2026-01-01T01:00:00.000Z')).toEqual({
        kind: 'settled',
      });
    }
    expect(
      planMergeActionAttempt(
        [settled({ outcome: 'refused', reasonCode: 'other' })],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'settled' });

    // Non-settled counterparts: a trial row advances at once, a fault waits then advances.
    expectAttemptWithProof(
      planMergeActionAttempt([settled({ outcome: 'dry-run' })], '2026-01-01T01:00:00.000Z'),
      1,
      DRY_RUN_PROOF,
    );
    const faultListings = [settled({ outcome: 'not-started' })];
    const faultAtMs = Date.parse('2026-01-01T00:01:00.000Z');
    expect(
      planMergeActionAttempt(
        faultListings,
        new Date(faultAtMs + MERGE_ACTION_RETRY_WAIT_MS - 1).toISOString(),
      ),
    ).toEqual({ kind: 'wait' });
    expectAttemptWithProof(
      planMergeActionAttempt(
        faultListings,
        new Date(faultAtMs + MERGE_ACTION_RETRY_WAIT_MS).toISOString(),
      ),
      1,
      { priorOutcome: 'not-started', priorReasonCode: null, postconditionAbsent: true },
    );
  });

  it('a trial row leads to the first live attempt at once', () => {
    const listings = [[
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'dry-run', null),
    ]];
    const plan = planMergeActionAttempt(listings, '2026-01-01T00:01:00.001Z');
    expectAttemptWithProof(plan, 1, {
      priorOutcome: 'dry-run',
      priorReasonCode: null,
      postconditionAbsent: true,
    });
  });

  it('waits and asks for a reconcile when a trial row closed an intent that a live pass had written', () => {
    // A live pass wrote the intent and may have called the forge; a pass under a shadow policy closed it as a trial.
    const closedBy = (mintedId: string | null) => [[
      { ...intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'), mintedId },
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'dry-run', 'shadow-intent-closed'),
    ]];
    const proof: MergeKeyRetryProof = {
      priorOutcome: 'dry-run',
      priorReasonCode: 'shadow-intent-closed',
      postconditionAbsent: true,
    };
    const sent = closedBy('01JB0000000000000000000009');
    expect(planMergeActionAttempt(sent, '2026-01-01T00:01:00.001Z')).toEqual({ kind: 'wait' });
    expect(planMergeActionAttempt(sent, '2026-01-01T00:05:59.999Z')).toEqual({ kind: 'wait' });
    expectAttemptWithProof(planMergeActionAttempt(sent, '2026-01-01T00:06:00.000Z'), 1, proof, true);
    // control: the same row on an intent that sent nothing goes on at once and asks for no reconcile
    expectAttemptWithProof(planMergeActionAttempt(closedBy(null), '2026-01-01T00:01:00.001Z'), 1, proof);
  });

  it('asks for a reconcile when the trial row closed a live intent on a later key than the base', () => {
    const notStartedProof: MergeKeyRetryProof = {
      priorOutcome: 'not-started',
      priorReasonCode: null,
      postconditionAbsent: true,
    };
    const retry1Key = keyForOrdinal(1, notStartedProof);
    const base = [
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'not-started', null),
    ];
    const withMinted = (mintedId: string | null): LaneRunJournalEntryRecord[][] => [
      base,
      [
        { ...intent(retry1Key, '2026-01-01T00:02:00.000Z', '01JB0000000000000000000003'), mintedId },
        result(retry1Key, '2026-01-01T00:03:00.000Z', '01JB0000000000000000000004', 'dry-run', null),
      ],
    ];
    const sent = withMinted('01JB0000000000000000000009');
    expect(planMergeActionAttempt(sent, '2026-01-01T00:07:59.999Z')).toEqual({ kind: 'wait' });
    expectAttemptWithProof(planMergeActionAttempt(sent, '2026-01-01T00:08:00.000Z'), 2, DRY_RUN_PROOF, true);
    expectAttemptWithProof(planMergeActionAttempt(withMinted(null), '2026-01-01T00:03:00.001Z'), 2, DRY_RUN_PROOF);
  });

  it('waits five minutes after a passing fault, then takes the next key', () => {
    const recordedAtMs = Date.parse('2026-01-01T00:01:00.000Z');
    const nowWait = new Date(recordedAtMs + MERGE_ACTION_RETRY_WAIT_MS - 1).toISOString();
    const nowGo = new Date(recordedAtMs + MERGE_ACTION_RETRY_WAIT_MS).toISOString();
    const future = new Date(recordedAtMs - 1).toISOString();
    const faults: Array<{ outcome: LaneRunJournalOutcome; reasonCode: string | null; nowWait: string; nowGo: string; future: string }> = [
      {
        outcome: 'refused',
        reasonCode: MERGE_KEY_TRANSIENT_REFUSAL_REASON,
        nowWait,
        nowGo,
        future,
      },
      {
        outcome: 'not-started',
        reasonCode: null,
        nowWait,
        nowGo,
        future,
      },
    ];

    for (const fault of faults) {
      const listings = [[
        intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
        result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', fault.outcome, fault.reasonCode),
      ]];
      expect(planMergeActionAttempt(listings, fault.nowWait)).toEqual({ kind: 'wait' });
      expect(planMergeActionAttempt(listings, fault.future)).toEqual({ kind: 'wait' });

      const plan = planMergeActionAttempt(listings, fault.nowGo);
      expectAttemptWithProof(plan, 1, {
        priorOutcome: fault.outcome,
        priorReasonCode: fault.reasonCode,
        postconditionAbsent: true,
      });
    }
  });

  it('an open attempt is taken up again on its own key', () => {
    // intent only on base key
    const intentOnly = [[intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001')]];
    expect(planMergeActionAttempt(intentOnly, '2026-01-01T00:10:00.000Z')).toEqual({
      kind: 'attempt',
      retry: null,
    });

    // ambiguous (non-final) on base key
    const ambiguous = [[
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'ambiguous', null),
    ]];
    expect(planMergeActionAttempt(ambiguous, '2026-01-01T00:10:00.000Z')).toEqual({
      kind: 'attempt',
      retry: null,
    });

    // a crash left an intent on retry 2: retry 1 settled with a passing fault, retry 2 has intent only
    const forgeErrorProof: MergeKeyRetryProof = {
      priorOutcome: 'refused',
      priorReasonCode: MERGE_KEY_TRANSIENT_REFUSAL_REASON,
      postconditionAbsent: true,
    };
    const retry1Key = keyForOrdinal(1, DRY_RUN_PROOF);
    const retry2Key = keyForOrdinal(2, forgeErrorProof);
    const crashOnRetry2 = [
      [
        intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
        result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'dry-run', null),
      ],
      [
        intent(retry1Key, '2026-01-01T00:02:00.000Z', '01JB0000000000000000000003'),
        result(retry1Key, '2026-01-01T00:03:00.000Z', '01JB0000000000000000000004', 'refused', MERGE_KEY_TRANSIENT_REFUSAL_REASON),
      ],
      [intent(retry2Key, '2026-01-01T00:10:00.000Z', '01JB0000000000000000000005')],
    ];
    const plan = planMergeActionAttempt(crashOnRetry2, '2026-01-01T00:20:00.000Z');
    expectAttemptWithProof(plan, 2, forgeErrorProof);

    // the same with `ambiguous` as the last result of retry 2
    const ambiguousOnRetry2 = [
      ...crashOnRetry2.slice(0, 2),
      [
        ...crashOnRetry2[2],
        result(retry2Key, '2026-01-01T00:11:00.000Z', '01JB0000000000000000000006', 'ambiguous', null),
      ],
    ];
    expectAttemptWithProof(planMergeActionAttempt(ambiguousOnRetry2, '2026-01-01T00:20:00.000Z'), 2, forgeErrorProof);
  });

  it('judges a key by the final result that follows an ambiguous one', () => {
    const listingWith = (outcome: LaneRunJournalOutcome) => [[
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'ambiguous', null),
      result(BASE_KEY, '2026-01-01T00:02:00.000Z', '01JB0000000000000000000003', outcome, null),
    ]];
    expect(planMergeActionAttempt(listingWith('completed'), '2026-01-01T01:00:00.000Z')).toEqual({ kind: 'settled' });
    // the wait counts from the later result, not from the ambiguous one
    expect(planMergeActionAttempt(listingWith('not-started'), '2026-01-01T00:06:59.999Z')).toEqual({ kind: 'wait' });
    expectAttemptWithProof(planMergeActionAttempt(listingWith('not-started'), '2026-01-01T00:07:00.000Z'), 1, {
      priorOutcome: 'not-started',
      priorReasonCode: null,
      postconditionAbsent: true,
    });
    // a second ambiguous result leaves the key open
    expect(planMergeActionAttempt(listingWith('ambiguous'), '2026-01-01T01:00:00.000Z')).toEqual({
      kind: 'attempt',
      retry: null,
    });
  });

  it('stops after nine retries', () => {
    // build 10 listings: base + retries 1..9, each ending in dry-run (so next is allowed)
    const listings: LaneRunJournalEntryRecord[][] = [];
    for (let ordinal = 0; ordinal <= MERGE_ACTION_MAX_RETRY; ordinal += 1) {
      const proof = ordinal === 0 ? DRY_RUN_PROOF : proofOfResult(listings[ordinal - 1][1]);
      const key = keyForOrdinal(ordinal, proof);
      listings.push([
        intent(key, `2026-01-01T00:${String(ordinal).padStart(2, '0')}:00.000Z`, `01JB00000000000000000000${String(ordinal * 2 + 1).padStart(2, '0')}`),
        result(key, `2026-01-01T00:${String(ordinal).padStart(2, '0')}:30.000Z`, `01JB00000000000000000000${String(ordinal * 2 + 2).padStart(2, '0')}`, 'dry-run', null),
      ]);
    }
    // last non-empty is retry 9 (index 9), its final is dry-run => would want ordinal 10 => exhausted
    expect(planMergeActionAttempt(listings, '2026-01-01T01:00:00.000Z')).toEqual({ kind: 'exhausted' });

    // also confirm 9th retry (index 9) is still allowed to produce attempt 9 when index 8 is the one that settled
    const eightRetries: LaneRunJournalEntryRecord[][] = listings.slice(0, 9); // base..retry8
    const plan = planMergeActionAttempt(eightRetries, '2026-01-01T01:00:00.000Z');
    expectAttemptWithProof(plan, 9, {
      priorOutcome: 'dry-run',
      priorReasonCode: null,
      postconditionAbsent: true,
    });
  });

  it.each<[string, LaneRunJournalOutcome, string | null]>([
    ['not-started', 'not-started', null],
    ['a passing forge error', 'refused', MERGE_KEY_TRANSIENT_REFUSAL_REASON],
  ])('stops after nine retries when the last one ended with %s', (_name, outcome, reasonCode) => {
    const listings: LaneRunJournalEntryRecord[][] = [];
    for (let ordinal = 0; ordinal <= 9; ordinal += 1) {
      const proof = ordinal === 0 ? DRY_RUN_PROOF : proofOfResult(listings[ordinal - 1][1]);
      const key = keyForOrdinal(ordinal, proof);
      listings.push([
        intent(key, `2026-01-01T0${ordinal}:00:00.000Z`, `01JB00000000000000000000${String(ordinal * 2 + 1).padStart(2, '0')}`),
        result(key, `2026-01-01T0${ordinal}:01:00.000Z`, `01JB00000000000000000000${String(ordinal * 2 + 2).padStart(2, '0')}`, outcome, reasonCode),
      ]);
    }
    expect(planMergeActionAttempt(listings, '2026-01-01T09:06:00.000Z')).toEqual({ kind: 'exhausted' });
    // at once too, and with a last result dated in the future: no wait ends in another key
    expect(planMergeActionAttempt(listings, '2026-01-01T09:01:00.001Z')).toEqual({ kind: 'exhausted' });
    expect(planMergeActionAttempt(listings, '2026-01-01T09:00:30.000Z')).toEqual({ kind: 'exhausted' });
    // control: one key earlier the ninth retry is still planned
    expectAttemptWithProof(planMergeActionAttempt(listings.slice(0, 9), '2026-01-01T08:06:00.000Z'), 9, {
      priorOutcome: outcome,
      priorReasonCode: reasonCode,
      postconditionAbsent: true,
    });
  });

  it('waits when the time of a passing fault cannot be read', () => {
    const listings = [[
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, 'not-a-time', '01JB0000000000000000000002', 'not-started', null),
    ]];
    expect(planMergeActionAttempt(listings, '2026-01-01T01:00:00.000Z')).toEqual({ kind: 'wait' });
  });

  it('answers unreadable for a list no journal would write', () => {
    const good = [
      intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
      result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'dry-run', null),
    ];
    const retry1Key = keyForOrdinal(1, DRY_RUN_PROOF);
    const retry1Intent = [intent(retry1Key, '2026-01-01T00:02:00.000Z', '01JB0000000000000000000003')];

    // control: a valid sequence is readable and plans the next attempt
    expectAttemptWithProof(
      planMergeActionAttempt([good], '2026-01-01T01:00:00.000Z'),
      1,
      DRY_RUN_PROOF,
    );
    // an empty list before a filled one
    expect(planMergeActionAttempt([[], good], '2026-01-01T01:00:00.000Z')).toEqual({ kind: 'unreadable' });
    // a result first
    expect(
      planMergeActionAttempt(
        [[result(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001', 'completed', null)]],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // two intents
    expect(
      planMergeActionAttempt(
        [[
          intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
          intent(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002'),
        ]],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // an entry after a final result
    expect(
      planMergeActionAttempt(
        [[
          intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
          result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'completed', null),
          result(BASE_KEY, '2026-01-01T00:02:00.000Z', '01JB0000000000000000000003', 'completed', null),
        ]],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // eleven lists
    const eleven: LaneRunJournalEntryRecord[][] = Array.from({ length: 11 }, () => []);
    eleven[0] = [intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001')];
    expect(planMergeActionAttempt(eleven, '2026-01-01T01:00:00.000Z')).toEqual({ kind: 'unreadable' });
    // completed with an intent on the next key
    expect(
      planMergeActionAttempt(
        [[
          intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
          result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'completed', null),
        ], retry1Intent],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // an open key with an intent on the next key
    expect(
      planMergeActionAttempt(
        [[intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001')], retry1Intent],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // refused for another reason with a next key
    expect(
      planMergeActionAttempt(
        [[
          intent(BASE_KEY, BASE_RECORDED_AT, '01JB0000000000000000000001'),
          result(BASE_KEY, '2026-01-01T00:01:00.000Z', '01JB0000000000000000000002', 'refused', 'other'),
        ], retry1Intent],
        '2026-01-01T01:00:00.000Z',
      ),
    ).toEqual({ kind: 'unreadable' });
    // a time that does not parse
    expect(planMergeActionAttempt([good], 'not-a-time')).toEqual({ kind: 'unreadable' });
  });
});

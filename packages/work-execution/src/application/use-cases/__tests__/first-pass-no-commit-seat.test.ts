import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import {
  FREE_SEATS_NOT_ALLOWED_REASON,
  selectSeat,
  type SeatHistoryEntry,
} from '../../../domain/seat-selection.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import {
  selectImplementerSeatFromLane,
  spentImplementerSeatIndexesOf,
} from '../gather-seat-selection-facts.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const RUN_ID = 'run-01JB0000000000000000000000';

const PAID_SEAT = { id: 'paid-a', model: 'model-a', tool: 'opencode' };
const FREE_SEAT = { id: 'free-a', model: 'model-b', tool: 'opencode' };

const MIXED_PLAN = SeatPlan.create({
  version: 1,
  'first-pass': [PAID_SEAT, FREE_SEAT],
  fix: [
    { id: 'fix-a', model: 'model-fa', tool: 'opencode' },
    { id: 'fix-b', model: 'model-fb', tool: 'opencode' },
    { id: 'fix-c', model: 'model-fc', tool: 'opencode' },
  ],
  review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
}).value!;

const THREE_SEAT_PLAN = SeatPlan.create({
  version: 1,
  'first-pass': [
    { id: 'seat-0', model: 'model-0', tool: 'opencode' },
    { id: 'seat-1', model: 'model-1', tool: 'opencode' },
    { id: 'seat-2', model: 'model-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fix-a', model: 'model-fa', tool: 'opencode' }],
  review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
}).value!;

function zeroCommitAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/wt',
    baseCommit: COMMIT_A,
    state: 'collected',
    outcome: 'no-commit',
    stopReason: 'no-commit',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: {
      headCommit: COMMIT_A,
      commitsSinceBase: [],
      collectedArtifactPaths: [],
      notes: 'missing',
    },
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'paid-a',
      model: 'model-a',
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    createdAtIso: '2026-12-29T00:00:00.000Z',
    updatedAtIso: '2026-12-29T00:01:00.000Z',
    ...overrides,
  };
}

function attemptOnSeat(index: number): AttemptRecord {
  return zeroCommitAttempt({
    id: 'attempt-' + index,
    seatSelection: {
      role: 'first-pass',
      seatIndex: index,
      seatId: 'seat-' + index,
      model: 'model-' + index,
      tool: 'opencode',
      variant: null,
      agent: null,
    },
  });
}

function firstPassHistory(seatIndex: number, stopReason: SeatHistoryEntry['stopReason'] = 'no-commit'): SeatHistoryEntry {
  return { role: 'first-pass', seatIndex, model: 'model-a', stopReason };
}

describe('zero-commit first-pass seats', () => {
  it('spends a zero-commit first-pass seat once even when another seat in the plan is barred', () => {
    const attempt = zeroCommitAttempt();
    expect(spentImplementerSeatIndexesOf('first-pass', [attempt], [], RUN_ID, undefined)).toEqual([0]);
    expect(
      spentImplementerSeatIndexesOf(
        'first-pass',
        [
          zeroCommitAttempt({ id: 'attempt-null-artifacts', artifacts: null }),
          zeroCommitAttempt({
            id: 'attempt-empty-commit',
            artifacts: {
              headCommit: COMMIT_B,
              commitsSinceBase: [COMMIT_B],
              collectedArtifactPaths: [],
              notes: 'present',
            },
          }),
          zeroCommitAttempt({ id: 'attempt-stop-only', outcome: null }),
        ],
        [],
        RUN_ID,
        undefined,
      ),
    ).toEqual([0]);

    const legacy = { ...zeroCommitAttempt(), outcome: null, stopReason: undefined } as unknown as AttemptRecord;
    expect(spentImplementerSeatIndexesOf('first-pass', [legacy], [], RUN_ID, undefined)).toEqual([]);
    expect(spentImplementerSeatIndexesOf('first-pass', [zeroCommitAttempt({ outcome: 'done', stopReason: 'none' })], [], RUN_ID, undefined)).toEqual([]);

    const unsorted = [
      zeroCommitAttempt({ id: 'attempt-1', seatSelection: { ...attempt.seatSelection!, seatIndex: 1 } }),
      zeroCommitAttempt({ id: 'attempt-0' }),
      zeroCommitAttempt({ id: 'attempt-0-again' }),
    ];
    expect(spentImplementerSeatIndexesOf('first-pass', unsorted, [], RUN_ID, undefined)).toEqual([0, 1]);

    for (const seatIndex of [-1, 0.5, Number.NaN]) {
      const invalid = zeroCommitAttempt({
        seatSelection: { ...attempt.seatSelection!, seatIndex },
      });
      expect(spentImplementerSeatIndexesOf('first-pass', [invalid], [], RUN_ID, undefined)).toEqual([]);
    }

    const history = [firstPassHistory(0)];
    const expected = {
      ok: false,
      reason:
        'Seat plan exhausted for role first-pass: free-a: free-seats-not-allowed-for-project; paid-a: made no progress on this finding',
    };
    expect(
      selectSeat({ plan: MIXED_PLAN, role: 'first-pass', history, ineligibleSeatIds: ['free-a'] }),
    ).toEqual(expected);
    expect(
      selectImplementerSeatFromLane({
        plan: MIXED_PLAN,
        role: 'first-pass',
        attemptRecords: [attempt],
        entries: [],
        runId: RUN_ID,
        ineligibleSeatIds: ['free-a'],
      }),
    ).toEqual(expected);

    const withoutHistory = selectSeat({
      plan: MIXED_PLAN,
      role: 'first-pass',
      history: [],
      ineligibleSeatIds: ['free-a'],
    });
    for (const seatIndex of [-1, 0.5, 2, 99]) {
      const withInvalid = selectSeat({
        plan: MIXED_PLAN,
        role: 'first-pass',
        history: [firstPassHistory(seatIndex)],
        ineligibleSeatIds: ['free-a'],
      });
      expect(withInvalid).toEqual(withoutHistory);
      // The stored index is ignored, but the model that refused is not: it stays out of the lane.
      const withRefusedModel = selectSeat({
        plan: MIXED_PLAN,
        role: 'first-pass',
        history: [{ ...firstPassHistory(seatIndex), stopReason: 'rate-limited' }],
        ineligibleSeatIds: ['free-a'],
      });
      expect(withRefusedModel).toEqual({
        ok: false,
        reason:
          'Seat plan exhausted for role first-pass: paid-a: model refused earlier in this lane (rate-limited); free-a: free-seats-not-allowed-for-project',
      });
    }

    const fallbackPlan = SeatPlan.create({
      version: 1,
      'first-pass': [
        { id: 'paid-a', model: 'model-a', tool: 'opencode' },
        { id: 'fallback-a', model: 'model-fallback', tool: 'opencode', on: ['rate-limited'] },
      ],
      fix: [{ id: 'fix-a', model: 'model-fa', tool: 'opencode' }],
      review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
    }).value!;
    for (const seatIndex of [-1, 0.5, 2, 99]) {
      const withInvalidTrigger = selectSeat({
        plan: fallbackPlan,
        role: 'first-pass',
        history: [{ ...firstPassHistory(seatIndex), stopReason: 'rate-limited' }],
      });
      // The refused model opens the fallback seat even when the stored index names no seat.
      expect(withInvalidTrigger).toMatchObject({ ok: true, role: 'first-pass', seatIndex: 1 });
    }

    expect(
      selectSeat({
        plan: MIXED_PLAN,
        role: 'first-pass',
        history,
        ineligibleSeatIds: ['paid-a', 'free-a'],
      }),
    ).toEqual({ ok: false, reason: FREE_SEATS_NOT_ALLOWED_REASON });
  });

  it('keeps a refused model and its trigger class when a history index lies outside the role seats', () => {
    const plan = SeatPlan.create({
      version: 1,
      'first-pass': [
        { id: 'fp-0', model: 'model-0', tool: 'opencode' },
        { id: 'fp-1', model: 'model-1', tool: 'opencode' },
        { id: 'fp-2', model: 'model-2', tool: 'opencode' },
      ],
      fix: [
        { id: 'fix-a', model: 'model-2', tool: 'opencode' },
        { id: 'fix-b', model: 'model-4', tool: 'opencode', on: ['rate-limited'] },
      ],
      review: [{ id: 'rv-1', model: 'review-x', tool: 'review-cli' }],
    }).value!;
    // First-pass seat 2 names no fix seat: the index is ignored, the refusal it carries is not.
    const refused: SeatHistoryEntry = {
      role: 'first-pass',
      seatIndex: 2,
      model: 'model-2',
      stopReason: 'rate-limited',
    };
    expect(selectSeat({ plan, role: 'fix', history: [refused] })).toMatchObject({
      ok: true,
      role: 'fix',
      seatIndex: 1,
    });

    const attempt = zeroCommitAttempt({
      outcome: 'stopped',
      stopReason: 'rate-limited',
      seatSelection: {
        role: 'first-pass',
        seatIndex: 2,
        seatId: 'fp-2',
        model: 'model-2',
        tool: 'opencode',
        variant: null,
        agent: null,
      },
    });
    expect(
      selectImplementerSeatFromLane({
        plan,
        role: 'fix',
        attemptRecords: [attempt],
        entries: [],
        runId: RUN_ID,
      }),
    ).toMatchObject({ ok: true, role: 'fix', seatIndex: 1 });
  });

  it('selects the next eligible seat after a zero-commit first pass and exhausts when none remain', () => {
    const history = (count: number) => Array.from({ length: count }, (_, index) => firstPassHistory(index));
    expect(selectSeat({ plan: THREE_SEAT_PLAN, role: 'first-pass', history: history(1) })).toMatchObject({
      ok: true,
      role: 'first-pass',
      seatIndex: 1,
    });
    expect(
      selectImplementerSeatFromLane({
        plan: THREE_SEAT_PLAN,
        role: 'first-pass',
        attemptRecords: [attemptOnSeat(0)],
        entries: [],
        runId: RUN_ID,
      }),
    ).toMatchObject({ ok: true, role: 'first-pass', seatIndex: 1 });
    expect(selectSeat({ plan: THREE_SEAT_PLAN, role: 'first-pass', history: history(2) })).toMatchObject({
      ok: true,
      role: 'first-pass',
      seatIndex: 2,
    });
    const exhausted = selectSeat({ plan: THREE_SEAT_PLAN, role: 'first-pass', history: history(3) });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.reason).toContain('Seat plan exhausted for role first-pass:');
      for (const index of [0, 1, 2]) {
        expect(exhausted.reason).toContain('seat-' + index + ': made no progress on this finding');
      }
    }
    expect(
      selectImplementerSeatFromLane({
        plan: THREE_SEAT_PLAN,
        role: 'first-pass',
        attemptRecords: [attemptOnSeat(0), attemptOnSeat(1), attemptOnSeat(2)],
        entries: [],
        runId: RUN_ID,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('Seat plan exhausted for role first-pass:') });
  });

  it('keeps fix-role no-commit history scoped to explicit noOpSeatIndexes and skips noOp seats on rotationStart', () => {
    const fixNoCommit: SeatHistoryEntry = {
      role: 'fix',
      seatIndex: 0,
      model: 'model-fa',
      stopReason: 'no-commit',
    };
    expect(
      selectSeat({
        plan: MIXED_PLAN,
        role: 'fix',
        history: [fixNoCommit],
        unhealthySeatIds: ['fix-b', 'fix-c'],
      }),
    ).toMatchObject({ ok: true, role: 'fix', seatIndex: 0 });

    const withExplicitNoOp = selectSeat({
      plan: MIXED_PLAN,
      role: 'fix',
      history: [fixNoCommit],
      noOpSeatIndexes: [0],
      unhealthySeatIds: ['fix-b', 'fix-c'],
    });
    expect(withExplicitNoOp).toEqual({
      ok: false,
      reason:
        'Seat plan exhausted for role fix: fix-b: unhealthy; fix-c: unhealthy; fix-a: made no progress on this finding',
    });

    expect(
      selectSeat({
        plan: MIXED_PLAN,
        role: 'fix',
        history: [],
        noOpSeatIndexes: [0],
        rotationStart: 0,
      }),
    ).toMatchObject({ ok: true, role: 'fix', seatIndex: 1 });
    expect(
      selectSeat({
        plan: MIXED_PLAN,
        role: 'fix',
        history: [],
        noOpSeatIndexes: [1],
        rotationStart: 0,
      }),
    ).toMatchObject({ ok: true, role: 'fix', seatIndex: 0 });
  });
});

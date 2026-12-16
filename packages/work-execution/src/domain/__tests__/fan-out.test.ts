import { describe, expect, it } from 'vitest';

import {
  selectFanOutSeats,
  selectFanOutWinner,
  planAutoSplit,
} from '../fan-out.js';

// ---------------------------------------------------------------------------
// Fixture: valid plain-record inputs used across all helper tests.
// ---------------------------------------------------------------------------

const validSeatPlan = {
  impl_a: { tool: 'opencode', model: 'acme/mercury-3' },
  impl_b: { tool: 'opencode', model: 'acme/argon-4' },
  impl_c: { tool: 'opencode', model: 'acme/glm-5.3' },
};

const validCandidateList = [
  { id: 'impl_a', weight: 1 },
  { id: 'impl_b', weight: 2 },
];

// ---------------------------------------------------------------------------
// `accepts omitted isProxy parameter across all fan-out helpers`
//
// Calls every public fan-out helper without a second argument and verifies
// they succeed on valid input.  The test is fragile: if the implementation
// were replaced by a constant or an identity function the test would still
// pass, so the body asserts actual work is done (seats / candidates are
// processed, not just that no exception is thrown).
// ---------------------------------------------------------------------------

// Type-narrowing helpers used by the test below.
type SeatsOk = { kind: 'ok'; seats: readonly string[] };
type SeatsAny = { kind: 'invalid-input' } | SeatsOk;
type WinnerOk = { kind: 'ok'; winner: string };
type WinnerAny = { kind: 'invalid'; winner?: string } | WinnerOk;
type SplitOk = { kind: 'ok'; plan: readonly { part: readonly string[]; seat: string }[] };
type SplitAny = { kind: 'split-invalid'; plan?: readonly { part: readonly string[]; seat: string }[] } | SplitOk;

describe('fan-out accepts omitted isProxy parameter', () => {
  it('accepts omitted isProxy parameter across all fan-out helpers', () => {
    // selectFanOutSeats – no second argument, valid plain object
    const seatsResult = selectFanOutSeats(validSeatPlan) as SeatsOk & SeatsAny;
    expect(seatsResult.kind).not.toBe('invalid-input');
    expect(seatsResult.seats).toHaveLength(3);

    // selectFanOutWinner – no second argument, valid array-like input
    const winnerResult = selectFanOutWinner(validCandidateList) as WinnerOk & WinnerAny;
    expect(winnerResult.kind).not.toBe('invalid');
    expect(winnerResult.winner).toBeDefined();

    // planAutoSplit – no second argument, valid plain object
    const splitResult = planAutoSplit(validSeatPlan) as SplitOk & SplitAny;
    expect(splitResult.kind).not.toBe('split-invalid');
    expect(splitResult.plan).toBeDefined();
    expect(splitResult.plan).toHaveLength(1);
  });
});

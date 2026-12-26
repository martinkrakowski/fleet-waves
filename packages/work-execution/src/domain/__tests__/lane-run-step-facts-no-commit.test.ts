import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import type { LaneRunJournalOutcome } from '../lane-run-journal.js';
import {
  LANE_RUN_RESULT_REASON_CODES,
  laneRunCollectRefusalNormalized,
  laneRunRefusedStep,
  laneRunResultEntry,
} from '../lane-run-step-facts.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';

function collectResult(outcome: LaneRunJournalOutcome) {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'collect',
    seatIndex: 0,
    attemptOrdinal: 1,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return laneRunResultEntry('01JB0000000000000000000001', RUN_ID, built.key, outcome, 'no-commit', NOW);
}

describe('no-commit collect result reason', () => {
  it('LANE_RUN_RESULT_REASON_CODES includes no-commit once', () => {
    const codes = LANE_RUN_RESULT_REASON_CODES as readonly string[];
    expect(codes.includes('no-commit')).toBe(true);
    expect(codes.filter((code) => code === 'no-commit')).toHaveLength(1);
  });

  it('a completed no-commit result is not a refused collect step', () => {
    const completed = [collectResult('completed')];
    expect(laneRunRefusedStep(completed, RUN_ID, 0)).toBeNull();
    expect(laneRunCollectRefusalNormalized(completed, RUN_ID, 0)).toBe(false);

    const refused = [collectResult('refused')];
    expect(laneRunRefusedStep(refused, RUN_ID, 0)).toBe('collect');
    expect(laneRunCollectRefusalNormalized(refused, RUN_ID, 0)).toBe(false);
  });
});

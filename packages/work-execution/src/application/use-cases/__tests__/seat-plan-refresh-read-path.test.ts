import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { runSeatPlanOf } from '../gather-seat-selection-facts.js';

const OLD_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp', model: 'm/one', tool: 'opencode' }],
  fix: [{ id: 'fx-old', model: 'm/one', tool: 'opencode' }],
  review: [{ id: 'rv', model: 'r/one' }],
};
function attempt(id: string, seatPlan: unknown): AttemptRecord {
  return { id, workOrderId: 'wo', kind: 'initial', state: 'collected', seatPlan } as unknown as AttemptRecord;
}

describe('the run seat plan read path', () => {
  it('behaves as before for a run that was never refreshed', () => {
    const attempts = [attempt('a1', OLD_PLAN), attempt('a2', OLD_PLAN)];
    expect(runSeatPlanOf(attempts)?.toJSON()).toEqual(OLD_PLAN);
    expect(runSeatPlanOf([null, attempt('a1', OLD_PLAN)])).toBeNull();
    expect(runSeatPlanOf([attempt('a1', { version: 1 }), attempt('a2', OLD_PLAN)])).toBeNull();
    // A latest attempt without a plan falls back to the newest attempt that has one.
    expect(runSeatPlanOf([attempt('a1', OLD_PLAN), attempt('a2', null)])?.toJSON()).toEqual(OLD_PLAN);
  });
});

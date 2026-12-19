import { describe, expect, it } from 'vitest';

import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { implementerSeatOf } from '../advance-lane-run/facts.js';
import { seatEscalationPrecheck } from '../advance-lane-run/step-context.js';
import { runSeatPlanOf } from '../gather-seat-selection-facts.js';

const RUN_ID = 'run-01MA5Q772ZT40NF1K976BHPW6Z';
const NOW = '2026-12-18T00:00:00.000Z';
const OLD_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp', model: 'm/one', tool: 'opencode' }],
  fix: [{ id: 'fx-old', model: 'm/one', tool: 'opencode' }],
  review: [{ id: 'rv', model: 'r/one' }],
};
const NEW_PLAN = { ...OLD_PLAN, fix: [...OLD_PLAN.fix, { id: 'fx-esc', model: 'k/two', tool: 'agy' }] };

function attempt(id: string, seatPlan: unknown): AttemptRecord {
  return { id, workOrderId: 'wo', kind: 'initial', state: 'collected', seatPlan } as unknown as AttemptRecord;
}

function gathered(attempts: readonly AttemptRecord[]): never {
  const latest = attempts[attempts.length - 1]!;
  return { attemptRecords: attempts, facts: { attempt: { phase: 'collected' }, latest } } as never;
}

const record = { runId: RUN_ID, round: 2 } as never;
const escalationEntries = [laneRunConductEntry('01MA5Q772ZT40NF1K976BHPW6Z', RUN_ID, 'fixing', NOW, 'escalation-seat')];

describe('the run seat plan read path', () => {
  it('accepts an escalation seat only the refreshed plan holds', () => {
    const first = attempt('a1', OLD_PLAN);
    const refreshedLatest = attempt('a2', NEW_PLAN);
    expect(seatEscalationPrecheck(gathered([first, attempt('a2', OLD_PLAN)]), 'fx-esc')).toEqual({
      ok: false,
      reason: 'escalation-seat-not-in-plan',
    });
    expect(seatEscalationPrecheck(gathered([first, refreshedLatest]), 'fx-esc')).toEqual({ ok: true });
    expect(
      implementerSeatOf(record, 'fixing', escalationEntries, [first, refreshedLatest], (l, r) => l === r, 'fx-esc', []),
    ).toEqual({ ok: true, seatIndex: 1 });
    expect(
      implementerSeatOf(record, 'fixing', escalationEntries, [first, attempt('a2', OLD_PLAN)], (l, r) => l === r, 'fx-esc', []),
    ).toEqual({ ok: false, escalation: true });
  });

  it('behaves as before for a run that was never refreshed', () => {
    const attempts = [attempt('a1', OLD_PLAN), attempt('a2', OLD_PLAN)];
    expect(runSeatPlanOf(attempts)?.toJSON()).toEqual(OLD_PLAN);
    expect(seatEscalationPrecheck(gathered(attempts), 'fx-old')).toEqual({ ok: true });
    expect(runSeatPlanOf([null, attempt('a1', OLD_PLAN)])).toBeNull();
    expect(runSeatPlanOf([attempt('a1', { version: 1 }), attempt('a2', OLD_PLAN)])).toBeNull();
    expect(seatEscalationPrecheck(gathered([attempt('a1', null)]), 'fx-old')).toEqual({
      ok: false,
      reason: 'missing-seat-plan',
    });
    // A latest attempt without a plan falls back to the newest attempt that has one.
    expect(runSeatPlanOf([attempt('a1', OLD_PLAN), attempt('a2', null)])?.toJSON()).toEqual(OLD_PLAN);
  });
});

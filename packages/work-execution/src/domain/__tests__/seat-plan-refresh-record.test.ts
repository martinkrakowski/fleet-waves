import { describe, expect, it } from 'vitest';

import { readAttemptRecord } from '../execution-record-readers.js';

const REF_A = 'a'.repeat(64);
const REF_B = 'b'.repeat(64);
const PLAN = { version: 1, 'first-pass': [{ id: 'fp', model: 'm/one', tool: 'opencode' }], fix: [{ id: 'fx', model: 'm/one', tool: 'opencode' }], review: [] };

function attempt(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'attempt-01MA5Q772ZT40NF1K976BHPW6Z',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/w/a',
    baseCommit: 'a'.repeat(40),
    state: 'collected',
    revision: 1,
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-12-18T00:00:00.000Z',
    updatedAtIso: '2026-12-18T00:00:00.000Z',
    seatPlan: PLAN,
    ...extra,
  };
}

describe('attempt seatPlanRefresh', () => {
  it('reads seatPlanRefresh from an attempt record and refuses a malformed one', () => {
    const refresh = { refreshedAtIso: '2026-12-18T01:00:00.000Z', fromRef: REF_A, toRef: REF_B, from: PLAN };
    const read = readAttemptRecord(attempt({ seatPlanRefresh: refresh }));
    expect(read.ok).toBe(true);
    expect(read.ok && read.record.seatPlanRefresh).toEqual(refresh);
    const bad = [
      { ...refresh, fromRef: 'short' },
      { ...refresh, toRef: REF_B.toUpperCase() },
      { ...refresh, from: { version: 9 } },
      { ...refresh, from: null },
      { ...refresh, refreshedAtIso: '' },
      { ...refresh, extra: 1 },
      'text',
    ];
    for (const value of bad) {
      expect(readAttemptRecord(attempt({ seatPlanRefresh: value })).ok).toBe(false);
    }
  });

  it('reads an attempt without a refresh, and an explicit null, as never refreshed', () => {
    const plain = readAttemptRecord(attempt());
    expect(plain.ok && plain.record.seatPlanRefresh).toBeUndefined();
    const nulled = readAttemptRecord(attempt({ seatPlanRefresh: null }));
    expect(nulled.ok && nulled.record.seatPlanRefresh).toBeNull();
  });
});

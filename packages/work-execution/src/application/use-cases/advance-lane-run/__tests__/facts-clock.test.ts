import { describe, expect, it } from 'vitest';

import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { gatherFacts } from '../facts.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const INJECTED_NOW = '2030-01-02T03:04:05.678Z';

const RECORD: LaneRunRecord = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 1,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: [],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};

describe('gatherFacts', () => {
  it('passes injected pass timestamp to turnedOffSeats', async () => {
    const calls: { readonly role: string; readonly nowIso: string }[] = [];
    const deps = {
      attemptRepo: {
        findAttemptById: async () => null,
      },
      executionJournal: {
        listActiveReservations: async () => [],
        listJournalEntriesForAttempt: async () => [],
      },
      turnedOffSeats: (role: string, nowIso: string) => {
        calls.push({ role, nowIso });
        return { off: [] };
      },
    } as unknown as AdvanceLaneRunDependencies;

    await gatherFacts(
      { deps },
      RECORD,
      [],
      {
        runId: RUN_ID,
        lease: { holderId: 'driver', fence: 1 },
        halted: false,
        nowIso: INJECTED_NOW,
      },
      'ready',
    );

    expect(calls).toEqual([{ role: 'reviewer', nowIso: INJECTED_NOW }]);
  });
});

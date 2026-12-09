/**
 * R7b3 tests for `InspectLaneRunsUseCase`: the status view's `escalation` field.
 * An `escalation-seat` conduct marker for the run, with the record's recorded
 * seat, gives the seat escalation view (unspent with the trimmed seat, or spent
 * with no seat). Every absent, malformed or other-run case reads `null`. The
 * attempt store is never read for it.
 */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
const NOW = '2026-10-27T10:00:00.000Z';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1', 'attempt-example-2'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  schemaVersion: 1,
};

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

let entryCount = 0;

/** A conduct entry into `fixing` with a unique entry id, marked `mode`. */
function escalationConduct(runId: string, mode: 'escalation-seat' | 'commit-pending' = 'escalation-seat'): LaneRunJournalEntryRecord {
  entryCount += 1;
  return laneRunConductEntry(`01JB00000000000000000000${String(entryCount).padStart(2, '0')}`, runId, 'fixing', NOW, mode);
}

/** Inspects `record` with `entries` as its journal; reports the escalation and how often the attempt store was read. */
async function escalationOf(record: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[]) {
  let attemptReads = 0;
  const useCase = new InspectLaneRunsUseCase({
    runRepo: {
      get: async (runId) => (runId === record.runId ? record : null),
      list: async () => [record],
    },
    runJournal: { listForRun: async (runId) => (runId === record.runId ? entries : []) },
    halt: { read: async () => ({ state: 'clear', record: null }) },
    driverLease: { read: async () => null },
    attemptRepo: {
      findAttemptById: async () => {
        attemptReads += 1;
        return null;
      },
    },
  });
  const result = await useCase.inspectLaneRuns({ runId: record.runId, nowIso: NOW });
  expect(result.outcome).toBe('listed');
  if (result.outcome !== 'listed') {
    throw new Error('expected listed');
  }
  expect(result.runs).toHaveLength(1);
  return { escalation: result.runs[0]!.escalation, attemptReads };
}

describe('InspectLaneRunsUseCase seat escalation view', () => {
  it('reads null when the journal holds no escalation conduct, and the marker is what makes it non-null', async () => {
    const record = runRecord({ seatEscalation: { seat: 'seat-b', freshSession: true, findings: [] } });
    expect((await escalationOf(record, [])).escalation).toBeNull();
    expect((await escalationOf(record, [escalationConduct(RUN_ID)])).escalation).toEqual({
      mode: 'escalation-seat',
      seat: 'seat-b',
      spent: false,
    });
  });

  it('reads null when the only conduct entry is commit-pending, and the escalation-seat marker is what makes it non-null', async () => {
    const record = runRecord({ seatEscalation: { seat: 'seat-b', freshSession: true, findings: [] } });
    expect((await escalationOf(record, [escalationConduct(RUN_ID, 'commit-pending')])).escalation).toBeNull();
    expect((await escalationOf(record, [escalationConduct(RUN_ID, 'commit-pending'), escalationConduct(RUN_ID)])).escalation).toEqual({
      mode: 'escalation-seat',
      seat: 'seat-b',
      spent: false,
    });
  });

  it('ignores an escalation-seat conduct entry that belongs to another run', async () => {
    const record = runRecord({ seatEscalation: { seat: 'seat-b', freshSession: true, findings: [] } });
    expect((await escalationOf(record, [escalationConduct(OTHER_RUN_ID)])).escalation).toBeNull();
    expect((await escalationOf(record, [escalationConduct(RUN_ID)])).escalation).not.toBeNull();
  });

  it('reports an unspent escalation with the trimmed recorded seat, without reading the attempt store', async () => {
    const record = runRecord({ seatEscalation: { seat: '  seat-b  ', freshSession: true, findings: [] } });
    const { escalation, attemptReads } = await escalationOf(record, [escalationConduct(RUN_ID)]);
    expect(escalation).toEqual({ mode: 'escalation-seat', seat: 'seat-b', spent: false });
    expect(attemptReads).toBe(0);
  });

  it('reads null for an unspent escalation whose recorded seat is empty, whitespace-only or not a string', async () => {
    const entries = [escalationConduct(RUN_ID)];
    for (const seat of ['', '   ', '\t\n', 7, null, true, ['seat-b'], { name: 'seat-b' }]) {
      const record = { ...runRecord(), seatEscalation: { seat, freshSession: true, findings: [] } } as unknown as LaneRunRecord;
      expect((await escalationOf(record, entries)).escalation).toBeNull();
    }
    const valid = { ...runRecord(), seatEscalation: { seat: 'seat-b', freshSession: true, findings: [] } } as unknown as LaneRunRecord;
    expect((await escalationOf(valid, entries)).escalation).toEqual({ mode: 'escalation-seat', seat: 'seat-b', spent: false });
  });

  it('reports a spent escalation with no seat when the recorded seatEscalation is null or absent, without reading the attempt store', async () => {
    const entries = [escalationConduct(RUN_ID)];
    const spentNull = runRecord({ seatEscalation: null });
    const spentAbsent = runRecord();
    expect(Object.hasOwn(spentAbsent, 'seatEscalation')).toBe(false);
    for (const record of [spentNull, spentAbsent]) {
      const { escalation, attemptReads } = await escalationOf(record, entries);
      expect(escalation).toEqual({ mode: 'escalation-seat', seat: null, spent: true });
      expect(attemptReads).toBe(0);
    }
  });
});

// CB42: a resume of a run whose fix chain is spent fails once with `fix-seats-exhausted`,
// instead of resuming into `seat-failed` and parking again within seconds.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry } from '../../../domain/lane-run-step-facts.js';
import { SEAT_ESCALATION_MODE } from '../../../domain/park-escalation.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T10:00:00.000Z';
const LEASE_UNTIL = '2026-12-16T10:10:00.000Z';
const HOLDER = 'driver-example-1';

function record(overrides: Partial<LaneRunRecord>): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 2,
    attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
    ...overrides,
  });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function minter(): () => string {
  let next = 0;
  return () => '01JB00000000000000000000' + String(next++ + 10).padStart(2, '0');
}

async function seed(park: LaneRunParkRecord, escalated: boolean) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const ulid = minter();
  await repo.create(record({}));
  await repo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW });
  await repo.save(
    record({ parked: park, parkCount: 1, revision: 2, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL } }),
    { holderId: HOLDER, fence: 1, nowIso: NOW },
  );
  if (escalated) {
    await journal.append(laneRunConductEntry(ulid(), RUN_ID, 'fixing', NOW, SEAT_ESCALATION_MODE));
  }
  await journal.append(laneRunConductEntry(ulid(), RUN_ID, 'parked', NOW));
  return { repo, journal, resume: new ResumeLaneRunUseCase({ runRepo: repo, runJournal: journal, newUlid: ulid }) };
}

const PARK = (reason: LaneRunParkRecord['reason']): LaneRunParkRecord => ({
  reason, qualifier: null, parkedFrom: 'seat-failed', questionId: null, class: 'other',
});

describe('CB42: resuming a run with no fix seat left', () => {
  it('refuses a fix-seats-exhausted park with that reason and writes no resume intent', async () => {
    const fx = await seed(PARK('fix-seats-exhausted'), false);
    expect(await fx.resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000001', nowIso: NOW }))
      .toEqual({ outcome: 'refused', reason: 'fix-seats-exhausted' });
    const entries = await fx.journal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent')).toEqual([]);
  });

  it('refuses a legacy seat-plan-exhausted park once the escalation seat was spent', async () => {
    const fx = await seed(PARK('seat-plan-exhausted'), true);
    expect(await fx.resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000001', nowIso: NOW }))
      .toEqual({ outcome: 'refused', reason: 'fix-seats-exhausted' });
  });

  it('still records a resume for a seat-plan-exhausted park that never escalated', async () => {
    const fx = await seed(PARK('seat-plan-exhausted'), false);
    expect(await fx.resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000001', nowIso: NOW }))
      .toMatchObject({ outcome: 'resume-recorded', to: 'seat-failed' });
  });

  it('refuses a resume intent recorded earlier, journalling the reason on its key', async () => {
    const fx = await seed(PARK('seat-plan-exhausted'), true);
    const key = `${RUN_ID}/park/1/resume@cli`;
    await fx.journal.append({ ...laneRunIntentEntry('01JB0000000000000000000099', RUN_ID, key, null, NOW), expectedRevision: 2 });
    const applied = await fx.resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW });
    expect(applied).toEqual({ outcome: 'refused', key, reason: 'fix-seats-exhausted' });
    const results = (await fx.journal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'result');
    expect(results).toEqual([expect.objectContaining({ key, outcome: 'refused', reasonCode: 'fix-seats-exhausted' })]);
    expect((await fx.repo.get(RUN_ID))?.parked).toMatchObject({ reason: 'seat-plan-exhausted' });
  });
});

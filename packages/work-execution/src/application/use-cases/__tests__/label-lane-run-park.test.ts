/** CRI C8: `LabelLaneRunParkUseCase` journals an operator label and `conductor status` shows it. */

import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';
import { LabelLaneRunParkUseCase } from '../LabelLaneRunParkUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T10:00:00.000Z';
const ULID = (n: number) => '01JB00000000000000000000' + String(n).padStart(2, '0');

function record(parked: boolean): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'], prNumber: null,
    parked: parked ? { reason: 'halted', qualifier: null, parkedFrom: 'code-review', questionId: null } : null,
    parkCount: parked ? 1 : 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  });
  if (!result.success) throw new Error('fixture must be a valid LaneRun record');
  return result.value.toRecord();
}

async function setup(parked: boolean) {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  expect((await repo.create(record(parked))).outcome).toBe('saved');
  if (parked) {
    expect((await journal.append(laneRunConductEntry(ULID(90), RUN_ID, 'parked', NOW))).outcome).toBe('appended');
  }
  let next = 0;
  const labels = new LabelLaneRunParkUseCase({ runRepo: repo, runJournal: journal, newUlid: () => ULID(next++) });
  const inspect = new InspectLaneRunsUseCase({
    runRepo: repo, runJournal: journal, halt: new ConductorHaltAdapter(), driverLease: new ConductorDriverLeaseAdapter(),
  });
  const statusOf = async () => {
    const listed = await inspect.inspectLaneRuns({ nowIso: NOW });
    if (listed.outcome !== 'listed') throw new Error('expected listed');
    return listed.runs[0]!;
  };
  return { labels, statusOf, journal };
}

describe('LabelLaneRunParkUseCase (CRI C8)', () => {
  it('status shows unlabelled until a label is set, then the latest label', async () => {
    const { labels, statusOf } = await setup(true);
    expect((await statusOf()).parkLabel).toBe('unlabelled');
    const first = await labels.labelPark({ runId: RUN_ID, label: 'true-blocker', parkId: ULID(90), labelId: ULID(50), nowIso: NOW });
    expect(first).toEqual({ outcome: 'labelled', runId: RUN_ID, label: 'true-blocker', key: `${RUN_ID}/park-label/${ULID(50)}` });
    expect((await statusOf()).parkLabel).toBe('true-blocker');
    await labels.labelPark({ runId: RUN_ID, label: 'false-positive', parkId: ULID(90), labelId: ULID(51), nowIso: NOW });
    expect((await statusOf()).parkLabel).toBe('false-positive');
  });

  it('refuses a label for a park that is no longer the run\'s (CAS on the journal park id), writing nothing', async () => {
    const { labels, statusOf, journal } = await setup(true);
    const before = (await journal.listForRun(RUN_ID)).length;
    expect(await labels.labelPark({ runId: RUN_ID, label: 'no-op', parkId: ULID(89), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'park-changed' });
    expect((await journal.listForRun(RUN_ID)).length).toBe(before);
    expect((await statusOf()).parkId).toBe(ULID(90));
  });

  it('a park that begins between the check and the append refuses park-changed, writing no label', async () => {
    const { labels, statusOf, journal } = await setup(true);
    // The new park's conduct entry lands after the use case's read and before its guarded append.
    let injected = false;
    const racing = Object.create(journal) as typeof journal;
    racing.listForRun = async (runId: string) => {
      const entries = await journal.listForRun(runId);
      if (!injected) {
        injected = true;
        await journal.append(laneRunConductEntry(ULID(91), RUN_ID, 'fixing', NOW));
        await journal.append(laneRunConductEntry(ULID(92), RUN_ID, 'parked', NOW));
      }
      return entries;
    };
    const repo = new LaneRunRepositoryAdapter();
    await repo.create(record(true));
    const raced = new LabelLaneRunParkUseCase({ runRepo: repo, runJournal: racing, newUlid: () => ULID(55) });
    expect(await raced.labelPark({ runId: RUN_ID, label: 'no-op', parkId: ULID(90), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'park-changed' });
    expect((await journal.listForRun(RUN_ID)).some((entry) => entry.reasonCode === 'park-labelled-by-operator')).toBe(false);
    expect((await statusOf()).parkLabel).toBe('unlabelled');
    expect(labels).toBeDefined();
  });

  it('a new park saved before its parked conduct entry is appended is not labelled by the old park id', async () => {
    const { labels, journal } = await setup(true);
    // The run resumed (latest conduct entry no longer parked); the record may already say parked again.
    await journal.append(laneRunConductEntry(ULID(91), RUN_ID, 'fixing', NOW));
    expect(await labels.labelPark({ runId: RUN_ID, label: 'no-op', parkId: ULID(90), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'park-changed' });
  });

  it('an operator label beats a code label for the same park, in either order', async () => {
    const { labels, statusOf, journal } = await setup(true);
    const key = (n: number) => `${RUN_ID}/park-label/${ULID(n)}`;
    const auto = async (n: number) => {
      await journal.append(laneRunIntentEntry(ULID(70 + n), RUN_ID, key(60 + n), null, NOW));
      await journal.append(laneRunResultEntry(ULID(75 + n), RUN_ID, key(60 + n), 'completed', 'park-labelled', NOW, 'no-op'));
    };
    await auto(0);
    expect((await statusOf()).parkLabel).toBe('no-op');
    await labels.labelPark({ runId: RUN_ID, label: 'true-blocker', parkId: ULID(90), labelId: ULID(50), nowIso: NOW });
    await auto(1);
    expect((await statusOf()).parkLabel).toBe('true-blocker');
  });

  it('refuses an unknown label, an unparked run and an unknown run, and writes nothing', async () => {
    const parked = await setup(true);
    const before = (await parked.journal.listForRun(RUN_ID)).length;
    expect(await parked.labels.labelPark({ runId: RUN_ID, label: 'unlabelled', parkId: ULID(90), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await parked.labels.labelPark({ runId: RUN_ID, label: 'no-op', parkId: ULID(90), labelId: 'bad', nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await parked.labels.labelPark({ runId: 'run-01JB0000000000000000000001', label: 'no-op', parkId: ULID(90), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'not-found', runId: 'run-01JB0000000000000000000001' });
    expect((await parked.journal.listForRun(RUN_ID)).length).toBe(before);
    const running = await setup(false);
    expect(await running.labels.labelPark({ runId: RUN_ID, label: 'no-op', parkId: ULID(90), labelId: ULID(50), nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'not-parked' });
    expect((await running.statusOf()).parkLabel).toBeUndefined();
  });
});

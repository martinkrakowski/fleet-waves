// A requested resume waits while the stop-everything marker is set or cannot be read.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';
import type { RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-12-20T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';

const PARKED_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: { reason: 'step-refused', qualifier: 'dispatch', parkedFrom: 'ready', questionId: null },
  parkCount: 1,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  schemaVersion: 1,
};

/** `set` and `unreadable` are what the next marker read answers. */
type Marker = 'clear' | 'set' | 'unreadable';

/** One parked run with a requested resume, over the real resume step. */
async function parkedRun(initial: Marker, repo = new LaneRunRepositoryAdapter()) {
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const created = LaneRun.create(PARKED_RECORD);
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  await expect(repo.create(created.value.toRecord())).resolves.toMatchObject({ outcome: 'saved' });
  await journal.append(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'parked', NOW));
  let nextId = 3;
  const resume = new ResumeLaneRunUseCase({
    runRepo: repo,
    runJournal: journal,
    newUlid: () => `01JB00000000000000000000${String(nextId++).padStart(2, '0')}`,
  });
  await expect(
    resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000002', nowIso: NOW }),
  ).resolves.toMatchObject({ outcome: 'resume-recorded' });

  let marker = initial;
  /** Answers given out before `marker` takes over, one per read. */
  const earlier: Marker[] = [];
  const applied: string[] = [];
  const recordingResume: RunConductorPassDependencies['resume'] = {
    applyPendingResume: async (request) => {
      applied.push(request.runId);
      return resume.applyPendingResume(request);
    },
  };
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: new ConductorDriverLeaseAdapter(),
    runRepo: repo,
    runJournal: journal,
    halt: new ConductorHaltAdapter(),
    killallHalt: {
      read: async () => {
        const answer = earlier.shift() ?? marker;
        if (answer === 'unreadable') {
          throw new Error('marker read failed');
        }
        return { state: answer === 'set' ? 'halted' : 'clear' };
      },
    },
    resume: recordingResume,
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
    now: () => NOW,
  });
  return {
    applied,
    setMarker: (next: Marker, before: readonly Marker[] = []) => {
      marker = next;
      earlier.push(...before);
    },
    run: () => useCase.runPass({ holderId: 'driver-example', nowIso: NOW }),
    isParked: async () => (await repo.get(RUN_ID))?.parked !== null,
    entries: () => journal.listForRun(RUN_ID),
  };
}

/** A run list taken before the run was parked; every other read and write sees the stored record. */
class ListedBeforeParkRepository extends LaneRunRepositoryAdapter {
  override async list() {
    return (await super.list()).map((record) => ({ ...record, parked: null }));
  }
}

describe('a requested resume and the stop marker', () => {
  it('a run parked after the pass listed it keeps its requested resume pending', async () => {
    const parked = await parkedRun('set', new ListedBeforeParkRepository());

    await parked.run();
    expect(parked.applied).toEqual([]);
    expect(await parked.isParked()).toBe(true);
  });


  it('a requested resume stays pending while the stop marker is set', async () => {
    const parked = await parkedRun('set');
    const before = await parked.entries();

    expect(await parked.run()).toMatchObject({ outcome: 'completed' });
    expect(parked.applied).toEqual([]);
    expect(await parked.isParked()).toBe(true);
    expect(await parked.entries()).toEqual(before);
  });

  it('a marker set after the pass started holds a requested resume', async () => {
    const parked = await parkedRun('clear');
    parked.setMarker('set', ['clear']);

    await parked.run();
    expect(parked.applied).toEqual([]);
    expect(await parked.isParked()).toBe(true);
  });

  it('an unreadable stop marker holds a requested resume', async () => {
    const parked = await parkedRun('unreadable');
    const before = await parked.entries();

    expect(await parked.run()).toMatchObject({ outcome: 'completed' });
    expect(parked.applied).toEqual([]);
    expect(await parked.isParked()).toBe(true);
    expect(await parked.entries()).toEqual(before);
  });

  it('the first pass after the marker is cleared applies the resume', async () => {
    const parked = await parkedRun('set');
    await parked.run();
    expect(parked.applied).toEqual([]);

    parked.setMarker('clear');
    await parked.run();
    expect(parked.applied).toEqual([RUN_ID]);
    expect(await parked.isParked()).toBe(false);
  });
});

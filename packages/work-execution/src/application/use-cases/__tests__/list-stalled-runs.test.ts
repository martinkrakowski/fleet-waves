// PT1a (SN3): the stalled-runs view lists the same runs the pass raises attention for, oldest first.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { CapacityReservationRecord } from '../../../domain/execution-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ListStalledRunsUseCase } from '../ListStalledRunsUseCase.use-case.js';

const RUN_A = 'run-01M63WPH4GMF2CA3NQ7JAM4HS1';
const RUN_B = 'run-01M63WPH4GMF2CA3NQ7JAM4HS2';
const RUN_C = 'run-01M63WPH4GMF2CA3NQ7JAM4HS3';
const NOW = '2026-11-06T21:00:00.000Z';

async function seed(repo: LaneRunRepositoryAdapter, journal: LaneRunJournalAdapter, runId: string, workOrderId: string, parkedAtIso: string, parkClass: string | undefined): Promise<void> {
  const created = LaneRun.create({
    version: 1,
    runId,
    workOrderId,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB'],
    prNumber: null,
    parked: { reason: 'halted', qualifier: null, parkedFrom: 'ready', questionId: null, ...(parkClass === undefined ? {} : { class: parkClass }) },
    parkCount: 1,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy:conductor@7844746b0277',
    schemaVersion: 1,
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  await repo.create(created.value.toRecord());
  await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7' + runId.slice(-3).padStart(3, '0'), runId, 'parked', parkedAtIso));
}

describe('ListStalledRunsUseCase (PT1a)', () => {
  it('lists id, class, age and work order, oldest first, with the threshold it used', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await seed(repo, journal, RUN_B, 'wo-fleet-v2-co14b-2026-11-06', '2026-11-06T20:00:00.000Z', undefined);
    await seed(repo, journal, RUN_A, 'wo-fleet-v2-rv4-2026-11-06', '2026-11-06T19:00:00.000Z', 'blocker');
    const result = await new ListStalledRunsUseCase({ runRepo: repo, runJournal: journal, stallAfterMinutes: 45 }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({
      outcome: 'listed',
      stallAfterMinutes: 45,
      stalled: [
        { runId: RUN_A, class: 'blocker', ageMinutes: 120, workOrderId: 'wo-fleet-v2-rv4-2026-11-06' },
        { runId: RUN_B, class: 'other', ageMinutes: 60, workOrderId: 'wo-fleet-v2-co14b-2026-11-06' },
      ],
    });
  });

  it('lists a non-parked gating run as an idle row without a class', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const created = LaneRun.create({
      version: 1,
      runId: RUN_C,
      workOrderId: 'wo-fleet-v2-t2c-2026-11-06',
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: ['attempt-01M64PT1PX2MAZVQDYAYMZ7WNB'],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy:conductor@7844746b0277',
      schemaVersion: 1,
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    await repo.create(created.value.toRecord());
    await journal.append(laneRunConductEntry('01M64PT1PX2MAZVQDYAYMZ7' + RUN_C.slice(-3).padStart(3, '0'), RUN_C, 'gating', '2026-11-06T19:00:00.000Z'));
    const result = await new ListStalledRunsUseCase({ runRepo: repo, runJournal: journal, stallAfterMinutes: 30 }).listStalledRuns({ nowIso: NOW });
    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      return;
    }
    expect(result.stalled).toHaveLength(1);
    expect(result.stalled[0]!).toEqual({
      runId: RUN_C,
      state: 'gating',
      ageMinutes: 120,
      workOrderId: 'wo-fleet-v2-t2c-2026-11-06',
      lastAdvancedAtIso: '2026-11-06T19:00:00.000Z',
    });
    expect(result.stalled[0]!).not.toHaveProperty('class');
  });

  it('shows no age for a run whose journal cannot be read', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await seed(repo, journal, RUN_A, 'wo-fleet-v2-rv4-2026-11-06', '2026-11-06T19:00:00.000Z', 'blocker');
    const runJournal = { listForRun: async () => [null] as never };
    const result = await new ListStalledRunsUseCase({ runRepo: repo, runJournal }).listStalledRuns({ nowIso: NOW });
    expect(result).toMatchObject({ outcome: 'listed', stalled: [{ runId: RUN_A, state: 'unknown', ageMinutes: null }] });
  });

  it('defaults the threshold to 30 and lists nothing under it', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    await seed(repo, journal, RUN_A, 'wo-fleet-v2-rv4-2026-11-06', '2026-11-06T20:45:00.000Z', 'blocker');
    const result = await new ListStalledRunsUseCase({ runRepo: repo, runJournal: journal }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({ outcome: 'listed', stallAfterMinutes: 30, stalled: [] });
  });

  it('refuses a malformed clock and an unreadable store as typed values', async () => {
    const repo = new LaneRunRepositoryAdapter();
    const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
    const useCase = new ListStalledRunsUseCase({ runRepo: repo, runJournal: journal });
    expect(await useCase.listStalledRuns({ nowIso: 'yesterday' })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await useCase.listStalledRuns(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    const broken = new ListStalledRunsUseCase({
      runRepo: { list: async () => { throw new Error('unreadable'); } },
      runJournal: journal,
    });
    expect(await broken.listStalledRuns({ nowIso: NOW })).toEqual({ outcome: 'refused', reason: 'unreadable' });
  });
});

function held(id: string, attemptId: string, reservedAtIso: string): CapacityReservationRecord {
  return {
    id,
    attemptId,
    hostId: 'lane-example',
    slotIndex: 0,
    held: true,
    seatTool: null,
    reservedAtIso,
    releasedAtIso: null,
  };
}

async function parkedStore() {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  await seed(repo, journal, RUN_A, 'wo-fleet-v2-rv4-2026-11-06', '2026-11-06T20:00:00.000Z', 'blocker');
  return { repo, journal };
}

const PARKED_ROW = { runId: RUN_A, class: 'blocker', ageMinutes: 60, workOrderId: 'wo-fleet-v2-rv4-2026-11-06' };

function looseRow(reservationId: string, blockedMinutes: number) {
  return { reservationId, slotIndex: 0, attemptId: 'attempt-loose', blockedMinutes, workOrderId: null };
}

describe('ListStalledRunsUseCase reservation rows', () => {
  it('a blocking reservation is listed beside a parked run, oldest first', async () => {
    const { repo, journal } = await parkedStore();
    const result = await new ListStalledRunsUseCase({
      runRepo: repo,
      runJournal: journal,
      executionJournal: {
        listActiveReservations: async () => [
          held('res-young', 'attempt-loose', '2026-11-06T20:15:00.000Z'),
          held('res-old', 'attempt-loose', '2026-11-06T19:00:00.000Z'),
        ],
      },
    }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({
      outcome: 'listed',
      stallAfterMinutes: 30,
      stalled: [looseRow('res-old', 120), PARKED_ROW, looseRow('res-young', 45)],
    });
  });

  it('lists parked runs and reservation stalls when more than 1000 stored runs exist', async () => {
    const { repo, journal } = await parkedStore();
    const [parked] = await repo.list();
    const finished = Array.from({ length: 1049 }, (_, index) => ({
      ...parked!,
      runId: 'run-finished-' + String(index),
      parked: null,
      attemptIds: ['attempt-finished-' + String(index)],
    }));
    const stored = [parked!, ...finished];
    expect(stored).toHaveLength(1050);
    const result = await new ListStalledRunsUseCase({
      runRepo: { list: async () => stored },
      runJournal: journal,
      executionJournal: {
        listActiveReservations: async () => [
          held('res-matched', 'attempt-finished-1048', '2026-11-06T19:00:00.000Z'),
          held('res-loose', 'attempt-loose', '2026-11-06T19:00:00.000Z'),
        ],
      },
    }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({ outcome: 'listed', stallAfterMinutes: 30, stalled: [looseRow('res-loose', 120), PARKED_ROW] });
  });

  it.each([
    [
      'refuses the stalled view as unreadable when active reservations exceed 1000',
      async () => Array.from({ length: 1001 }, (_, index) => held('res-' + String(index), 'attempt-loose', NOW)),
    ],
    ['a throwing reservation read refuses the stalled view', async () => { throw new Error('unreadable'); }],
    ['a non-array reservation read refuses the stalled view', async () => ({}) as never],
  ] satisfies [string, () => Promise<CapacityReservationRecord[]>][])('%s', async (_title, listActiveReservations) => {
    const { repo, journal } = await parkedStore();
    const result = await new ListStalledRunsUseCase({
      runRepo: repo,
      runJournal: journal,
      executionJournal: { listActiveReservations },
    }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'unreadable' });
  });

  it('a refusal from the stall derivation refuses the stalled view', async () => {
    const { repo, journal } = await parkedStore();
    const result = await new ListStalledRunsUseCase({
      runRepo: repo,
      runJournal: journal,
      executionJournal: {
        listActiveReservations: async () => [
          held('res-1', 'attempt-01M64PT1PX2MAZVQDYAYMZ7WNB', '2026-11-06T19:00:00.000Z'),
        ],
      },
      // Flags only the run projections, which the derivation alone snapshots.
      isProxy: (value) => Object.hasOwn(value as object, 'attemptIds'),
    }).listStalledRuns({ nowIso: NOW });
    expect(result).toEqual({ outcome: 'refused', reason: 'unreadable' });
  });
});

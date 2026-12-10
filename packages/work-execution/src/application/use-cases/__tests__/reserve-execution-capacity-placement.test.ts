import { describe, expect, it } from 'vitest';

import type { CapacityReservationRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import type { ReserveExecutionCapacityCandidateHost } from '../../ports/in/ReserveExecutionCapacityPort.in-port.js';
import { ReserveExecutionCapacityUseCase } from '../ReserveExecutionCapacityUseCase.use-case.js';

type ReserveResult = Awaited<ReturnType<ReserveExecutionCapacityUseCase['reserveExecutionCapacity']>>;

function iso(second: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
}

function candidate(
  name: string,
  overrides: Partial<ReserveExecutionCapacityCandidateHost> = {},
): ReserveExecutionCapacityCandidateHost {
  return {
    name,
    kind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: 4166,
    maxLanes: 1,
    worktreeRoot: '/srv/fleet/worktrees',
    ...overrides,
  };
}

function makeUseCase(journal: ExecutionJournalAdapter): ReserveExecutionCapacityUseCase {
  return new ReserveExecutionCapacityUseCase({
    journal,
    attemptRepo: new AttemptRepositoryAdapter(),
  });
}

async function reserve(
  useCase: ReserveExecutionCapacityUseCase,
  n: number,
  candidates: ReserveExecutionCapacityCandidateHost[],
): Promise<ReserveResult> {
  return useCase.reserveExecutionCapacity({
    reservationId: `res-${n}`,
    attemptId: `att-${n}`,
    workOrderId: 'wo-placement',
    seatTool: 'opencode',
    candidateHosts: candidates,
    nowIso: iso(n),
  } as Parameters<ReserveExecutionCapacityUseCase['reserveExecutionCapacity']>[0]);
}

function hostOf(result: ReserveResult): string | null | undefined {
  if (result.outcome !== 'reserved') {
    throw new Error(`expected a reservation, got ${result.outcome}`);
  }
  return result.reservation.hostName;
}

function seedHeld(journal: ExecutionJournalAdapter, hostName: string, slotIndex: number, second: number): Promise<void> {
  const record: CapacityReservationRecord = {
    id: `seed-${hostName}-${second}`,
    attemptId: `seed-att-${hostName}-${second}`,
    hostId: hostName,
    slotIndex,
    held: true,
    seatTool: 'opencode',
    hostName,
    hostKind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: 4166,
    worktreePath: null,
    reservedAtIso: iso(second),
    releasedAtIso: null,
  };
  return journal.saveCapacityReservation(record);
}

const SOLSTICE = 'solstice';
const MIDNIGHT = 'midnight';

describe('ReserveExecutionCapacityUseCase round-robin placement', () => {
  it('alternates equal-rank hosts in declared order and wraps back to the first', async () => {
    const useCase = makeUseCase(new ExecutionJournalAdapter());
    const hosts = [candidate(SOLSTICE, { maxLanes: 2 }), candidate(MIDNIGHT, { maxLanes: 2 })];
    expect(hostOf(await reserve(useCase, 10, hosts))).toBe(SOLSTICE);
    expect(hostOf(await reserve(useCase, 11, hosts))).toBe(MIDNIGHT);
    expect(hostOf(await reserve(useCase, 12, hosts))).toBe(SOLSTICE);
  });

  it('advances from the released cursor instead of resetting to the first host', async () => {
    const journal = new ExecutionJournalAdapter();
    const useCase = makeUseCase(journal);
    const hosts = [candidate(SOLSTICE), candidate(MIDNIGHT)];
    expect(hostOf(await reserve(useCase, 10, hosts))).toBe(SOLSTICE);
    expect(hostOf(await reserve(useCase, 11, hosts))).toBe(MIDNIGHT);
    await journal.releaseCapacityReservation('att-10', iso(20));
    await journal.releaseCapacityReservation('att-11', iso(20));
    // Held reservations are now empty, so only the released records carry the cursor.
    expect(hostOf(await reserve(useCase, 12, hosts))).toBe(SOLSTICE);
    await journal.releaseCapacityReservation('att-12', iso(21));
    // The released solstice record is the latest first reservation, so midnight is next.
    expect(hostOf(await reserve(useCase, 13, hosts))).toBe(MIDNIGHT);
  });

  it('does not move the round-robin cursor on a fix-round reservation', async () => {
    const useCase = makeUseCase(new ExecutionJournalAdapter());
    const hosts = [candidate(SOLSTICE, { maxLanes: 2 }), candidate(MIDNIGHT, { maxLanes: 2 })];
    expect(hostOf(await reserve(useCase, 10, hosts))).toBe(SOLSTICE);
    const fixRound = await useCase.reserveExecutionCapacity({
      reservationId: 'res-fix',
      attemptId: 'att-fix',
      workOrderId: 'wo-placement',
      seatTool: 'opencode',
      hostId: 'legacy-host',
      worktreePath: '/srv/legacy/worktree',
      maxSlots: 4,
      nowIso: iso(11),
    } as Parameters<ReserveExecutionCapacityUseCase['reserveExecutionCapacity']>[0]);
    expect(fixRound.outcome).toBe('reserved');
    expect(hostOf(await reserve(useCase, 12, hosts))).toBe(MIDNIGHT);
  });

  it('skips a full host, and treats an over-held host as full rather than refusing', async () => {
    const skipJournal = new ExecutionJournalAdapter();
    await seedHeld(skipJournal, MIDNIGHT, 0, 1);
    await seedHeld(skipJournal, SOLSTICE, 0, 2);
    const skipUseCase = makeUseCase(skipJournal);
    const threeHosts = [
      candidate(SOLSTICE),
      candidate(MIDNIGHT),
      candidate('zenith'),
    ];
    expect(hostOf(await reserve(skipUseCase, 10, threeHosts))).toBe('zenith');

    const overJournal = new ExecutionJournalAdapter();
    await seedHeld(overJournal, SOLSTICE, 0, 1);
    await seedHeld(overJournal, SOLSTICE, 1, 2);
    const overUseCase = makeUseCase(overJournal);
    const twoHosts = [candidate(SOLSTICE), candidate(MIDNIGHT)];
    expect(hostOf(await reserve(overUseCase, 10, twoHosts))).toBe(MIDNIGHT);
  });

  it('a lower-rank host dominates even when a higher-rank host has more free slots', async () => {
    const useCase = makeUseCase(new ExecutionJournalAdapter());
    const hosts = [
      candidate(SOLSTICE, { maxLanes: 8, rank: 100 }),
      candidate(MIDNIGHT, { maxLanes: 1, rank: 50 }),
    ];
    expect(hostOf(await reserve(useCase, 10, hosts))).toBe(MIDNIGHT);
    expect(hostOf(await reserve(useCase, 11, hosts))).toBe(SOLSTICE);
  });

  it('refuses when placement returns refused or unknown host', async () => {
    const useCase = makeUseCase(new ExecutionJournalAdapter());
    const duplicated = [candidate(SOLSTICE), candidate(SOLSTICE)];
    expect(await reserve(useCase, 10, duplicated)).toEqual({
      outcome: 'refused',
      reason: 'hosts.hostId:duplicate',
    });
  });

  it('reports no-capacity when every candidate host is full', async () => {
    const useCase = makeUseCase(new ExecutionJournalAdapter());
    const hosts = [candidate(SOLSTICE), candidate(MIDNIGHT)];
    expect(hostOf(await reserve(useCase, 10, hosts))).toBe(SOLSTICE);
    expect(hostOf(await reserve(useCase, 11, hosts))).toBe(MIDNIGHT);
    expect(await reserve(useCase, 12, hosts)).toEqual({ outcome: 'no-capacity' });
  });
});

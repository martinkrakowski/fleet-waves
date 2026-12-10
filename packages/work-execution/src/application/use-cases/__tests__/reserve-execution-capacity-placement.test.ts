import { describe, expect, it } from 'vitest';

import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import type {
  ReserveExecutionCapacityCandidateHost,
  ReserveExecutionCapacityRequest,
  ReserveExecutionCapacityResult,
} from '../../ports/in/ReserveExecutionCapacityPort.in-port.js';
import { ReserveExecutionCapacityUseCase } from '../ReserveExecutionCapacityUseCase.use-case.js';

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
    maxLanes: 4,
    worktreeRoot: `/srv/${name}`,
    ...overrides,
  };
}

const PAIR = [candidate('solstice'), candidate('midnight')];

function setup() {
  const journal = new ExecutionJournalAdapter();
  const useCase = new ReserveExecutionCapacityUseCase({
    journal,
    attemptRepo: new AttemptRepositoryAdapter(),
  });
  const reserve = (
    attemptId: string,
    candidateHosts = PAIR,
  ): Promise<ReserveExecutionCapacityResult> =>
    useCase.reserveExecutionCapacity({
      reservationId: `res-${attemptId}`,
      attemptId,
      workOrderId: 'wo-placement',
      seatTool: 'opencode',
      candidateHosts,
    } as ReserveExecutionCapacityRequest);
  return { journal, useCase, reserve };
}

function reservationOf(result: ReserveExecutionCapacityResult) {
  if (result.outcome !== 'reserved') throw new Error(`expected a reservation, got ${result.outcome}`);
  return result.reservation;
}

const hostOf = (result: ReserveExecutionCapacityResult) => reservationOf(result).hostName;

describe('ReserveExecutionCapacityUseCase host placement', () => {
  it('alternates equal-rank hosts in declared order and wraps', async () => {
    const { reserve } = setup();
    expect(hostOf(await reserve('one'))).toBe('solstice');
    expect(hostOf(await reserve('two'))).toBe('midnight');
    expect(hostOf(await reserve('three'))).toBe('solstice');
  });

  it('advances from a released reservation instead of resetting', async () => {
    const { journal, reserve } = setup();
    expect(hostOf(await reserve('one'))).toBe('solstice');
    await journal.releaseCapacityReservation('one', '2026-12-01T00:00:00.000Z');
    expect(await journal.listActiveReservations()).toEqual([]);
    expect(hostOf(await reserve('two'))).toBe('midnight');
    await journal.releaseCapacityReservation('two', '2026-12-01T00:01:00.000Z');
    expect(hostOf(await reserve('three'))).toBe('solstice');
  });

  it('does not move the turn for a fix-round reservation', async () => {
    const { journal, useCase, reserve } = setup();
    const first = reservationOf(await reserve('one'));
    expect(hostOf(await reserve('two'))).toBe('midnight');
    await journal.releaseCapacityReservation('one', '2026-12-01T00:00:00.000Z');
    const fix = await useCase.reserveExecutionCapacity({
      reservationId: 'res-fix',
      attemptId: 'one-fix',
      workOrderId: 'wo-placement',
      seatTool: 'opencode',
      hostId: 'solstice',
      maxSlots: 4,
      worktreePath: first.worktreePath as string,
      host: {
        hostName: 'solstice',
        hostKind: 'opencode',
        transport: 'local',
        sshAlias: null,
        port: 4166,
      },
    });
    expect(hostOf(fix)).toBe('solstice');
    // The newest first reservation is still the one on midnight.
    expect(hostOf(await reserve('three'))).toBe('solstice');
  });

  it('ignores a newer reservation on a host that is not offered', async () => {
    const { reserve } = setup();
    expect(hostOf(await reserve('one'))).toBe('solstice');
    expect(hostOf(await reserve('elsewhere', [candidate('other')]))).toBe('other');
    expect(hostOf(await reserve('two'))).toBe('midnight');
  });

  it('skips a full or over-held host', async () => {
    const { reserve } = setup();
    const wide = [candidate('a', { maxLanes: 2 }), candidate('b')];
    expect(hostOf(await reserve('one', wide))).toBe('a');
    expect(hostOf(await reserve('two', wide))).toBe('b');
    expect(hostOf(await reserve('three', wide))).toBe('a');
    expect(hostOf(await reserve('four', wide))).toBe('b');
    // The turn is back at `a`, which is full.
    expect(hostOf(await reserve('five', wide))).toBe('b');
    // A smaller budget leaves `a` over-held: still skipped, not refused.
    const narrow = [candidate('a', { maxLanes: 1 }), candidate('b', { maxLanes: 8 })];
    expect(hostOf(await reserve('six', narrow))).toBe('b');
  });

  it('keeps picking a lower-rank host over one with more free slots', async () => {
    const { reserve } = setup();
    const hosts = [candidate('high', { rank: 2, maxLanes: 8 }), candidate('low', { rank: 1, maxLanes: 2 })];
    expect(hostOf(await reserve('one', hosts))).toBe('low');
    expect(hostOf(await reserve('two', hosts))).toBe('low');
  });

  it('returns no-capacity when all hosts are full', async () => {
    const { reserve } = setup();
    const hosts = [candidate('a', { maxLanes: 1 }), candidate('b', { maxLanes: 1 })];
    await reserve('one', hosts);
    await reserve('two', hosts);
    expect(await reserve('three', hosts)).toEqual({ outcome: 'no-capacity' });
  });

  it('refuses with request.runId:invalid when attemptId has surrounding whitespace', async () => {
    const { journal, reserve } = setup();
    expect(await reserve(' padded ')).toEqual({ outcome: 'refused', reason: 'request.runId:invalid' });
    expect(await journal.listActiveReservations()).toEqual([]);
  });
});

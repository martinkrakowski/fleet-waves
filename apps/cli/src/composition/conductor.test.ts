// Production wiring: the composed run journal verifies a fenced append against
// the run's own lease, never against the driver lease, and keeps one high-water
// mark per run. The tests go through the real composition
// (`createFleetCliRuntime`), never a test-only wiring.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildLaneRunStepKey,
  fenceTokenOf,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { gateHostExecutors } from './conductor.js';

const NOW = '2026-10-27T10:00:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:02:00.000Z';
const RUN_A = 'run-01JB0000000000000000000001';
const RUN_B = 'run-01JB0000000000000000000002';

function validRun(runId: string): LaneRunRecord {
  return {
    version: 1,
    runId,
    workOrderId: `wo-${runId}`,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
  };
}

function dispatchIntent(runId: string, entryId: string): LaneRunJournalEntryRecord {
  const built = buildLaneRunStepKey({
    runId, round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: 1,
    entryId,
    kind: 'intent',
    key: built.key,
    runId,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: `0${entryId.slice(1)}`.replace(/^0/, 'a'),
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    schemaVersion: 1,
  } as unknown as LaneRunJournalEntryRecord;
}

describe('conductor composition: run-lease journal fence', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-conductor-fence-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  async function leasedRun(
    conductor: ReturnType<typeof createFleetCliRuntime>['conductor'],
    runId: string,
  ) {
    expect((await conductor.laneRunRepository.create(validRun(runId))).outcome).toBe('saved');
    const acquired = await conductor.laneRunRepository.acquireLease(runId, {
      holderId: 'driver-1', observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW,
    });
    if (acquired.outcome !== 'saved') {
      throw new Error('lease not acquired');
    }
    return acquired.record.lease;
  }

  it('appends under a run lease fence that is below the driver lease fence', async () => {
    await fs.writeFile(
      path.join(stateDir, 'conductor-driver-lease.json'),
      JSON.stringify([{ version: 1, holderId: 'driver-1', fence: 25423, leaseUntilIso: LEASE_UNTIL }]),
      'utf8',
    );
    const { conductor } = createFleetCliRuntime({ stateDir });
    const lease = await leasedRun(conductor, RUN_A);
    expect(lease?.fence).toBe(1);
    const result = await conductor.laneRunJournal.append(
      dispatchIntent(RUN_A, '01JB0000000000000000000011'),
      fenceTokenOf(lease)!,
    );
    expect(result.outcome).toBe('appended');
  });

  it('verifies each run against its own lease and refuses a fence-ahead token', async () => {
    const { conductor } = createFleetCliRuntime({ stateDir });
    const leaseA = await leasedRun(conductor, RUN_A);
    const leaseB = await leasedRun(conductor, RUN_B);
    expect((await conductor.laneRunJournal.append(
      dispatchIntent(RUN_A, '01JB0000000000000000000011'), fenceTokenOf(leaseA)!,
    )).outcome).toBe('appended');
    expect((await conductor.laneRunJournal.append(
      dispatchIntent(RUN_B, '01JB0000000000000000000012'), fenceTokenOf(leaseB)!,
    )).outcome).toBe('appended');
    const ahead = await conductor.laneRunJournal.append(
      dispatchIntent(RUN_B, '01JB0000000000000000000013'),
      { holderId: 'driver-1', fence: 9 },
    );
    expect(ahead).toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'fence-ahead' });
  });
});

describe('conductor gate hosts', () => {
  it('gateHostExecutors excludes agy lane-runner hosts and keeps opencode lane-runner hosts', () => {
    const opencodeExecutor = {
      run: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    };
    const installation = {
      schemaVersion: 2,
      hosts: {
        agyLane: {
          roles: ['lane-runner'],
          transport: 'ssh',
          sshAlias: 'agy-lane',
          runner: { kind: 'agy' },
        },
        opencodeLane: {
          roles: ['lane-runner'],
          transport: 'ssh',
          sshAlias: 'opencode-lane',
          runner: { kind: 'opencode', port: 4096 },
        },
        duplicateOpencodeLane: {
          roles: ['lane-runner'],
          transport: 'ssh',
          sshAlias: 'opencode-lane-2',
          runner: { kind: 'opencode', port: 4097 },
        },
        notALaneRunner: {
          roles: ['worker'],
          transport: 'ssh',
          sshAlias: 'worker',
          runner: { kind: 'opencode', port: 4098 },
        },
      },
    } as unknown as Parameters<typeof gateHostExecutors>[0];
    const resolve = vi.fn((_runner: unknown) => ({
      ok: true as const,
      executor: opencodeExecutor,
    }));

    expect(gateHostExecutors(installation, resolve)).toEqual([opencodeExecutor]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

describe('conductor composition: reservation stall attention wiring', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-conductor-reservation-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  function heldReservation(id = 'res-cli-1', attemptId = 'attempt-cli-1') {
    return {
      id,
      attemptId,
      hostId: 'lane-example',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode' as const,
      workOrderId: 'wo-cli-1',
      reservedAtIso: '2026-11-06T10:00:00.000Z',
      releasedAtIso: null,
    };
  }

  it('composed listStalledRuns includes long-held empty reservations from executionJournal', async () => {
    const runtime = createFleetCliRuntime({ stateDir });
    await runtime.execution.executionJournal.saveCapacityReservation(heldReservation());

    const result = await runtime.conductor.listStalledRuns.listStalledRuns({
      nowIso: '2026-11-06T11:00:00.000Z',
    });

    expect(result.outcome).toBe('listed');
    if (result.outcome !== 'listed') {
      return;
    }
    expect(result.stalled).toContainEqual({
      reservationId: 'res-cli-1',
      slotIndex: 0,
      attemptId: 'attempt-cli-1',
      blockedMinutes: 60,
      workOrderId: 'wo-cli-1',
    });
  });

  it('composed stallAttention loads held reservations from executionJournal and records, lists, and clears reservation stalls', async () => {
    const runtime = createFleetCliRuntime({ stateDir });
    await runtime.execution.executionJournal.saveCapacityReservation(heldReservation());
    const stallAttention = runtime.conductor.stallAttention;

    const loaded = await stallAttention.loadHeldReservations();
    expect(loaded.outcome).toBe('read');
    if (loaded.outcome !== 'read') {
      return;
    }
    expect(loaded.reservations).toHaveLength(1);
    expect(loaded.reservations[0]).toMatchObject({
      id: 'res-cli-1',
      attemptId: 'attempt-cli-1',
      held: true,
      reservedAtIso: '2026-11-06T10:00:00.000Z',
    });

    expect(
      await stallAttention.raiseReservationStall({
        projectId: 'project-cli-1',
        workOrderId: 'wo-cli-1',
        reservationId: 'res-cli-1',
        slotIndex: 0,
        attemptId: 'attempt-cli-1',
      }),
    ).toEqual({ outcome: 'raised', reasonCode: null });
    expect(await stallAttention.listOpenReservationStalls()).toEqual({
      outcome: 'found',
      items: [{ projectId: 'project-cli-1', reservationId: 'res-cli-1' }],
    });
    expect(
      await stallAttention.clearReservationStall({
        projectId: 'project-cli-1',
        reservationId: 'res-cli-1',
      }),
    ).toEqual({ outcome: 'cleared', reasonCode: null });
    expect(await stallAttention.listOpenReservationStalls()).toEqual({
      outcome: 'found',
      items: [],
    });
  });

  it('composed listStalledRuns refuses a proxied reservation read', async () => {
    const runtime = createFleetCliRuntime({ stateDir });
    const read = runtime.execution.executionJournal.listActiveReservations.bind(
      runtime.execution.executionJournal,
    );
    await runtime.execution.executionJournal.saveCapacityReservation(heldReservation());
    const saved = await read();
    vi.spyOn(runtime.execution.executionJournal, 'listActiveReservations').mockImplementation(
      async () => new Proxy(saved, {}) as typeof saved,
    );

    expect(types.isProxy(saved)).toBe(false);
    expect(
      await runtime.conductor.listStalledRuns.listStalledRuns({
        nowIso: '2026-11-06T11:00:00.000Z',
      }),
    ).toEqual({ outcome: 'refused', reason: 'unreadable' });
  });
});

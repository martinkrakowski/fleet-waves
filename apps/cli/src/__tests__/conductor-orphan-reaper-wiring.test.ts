// ORR1: the live conductor driver reaps reservations no attempt backs on each completed pass.
/**
 * The runtime is the production composition over file stores in an isolated
 * temporary state directory; its subprocess runner throws, so nothing
 * dispatches. The pass is the one `buildLiveConductorDriver` builds.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapacityReservationRecord } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const tempDirs: string[] = [];

function tempStateDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HOLDER = 'driver-01M64ORR1X2MAZVQDYAYMZ7WNB';

interface PassInternals {
  readonly deps: { readonly orphanReservations?: unknown };
}

function runtimeOf(stateDir: string): FleetCliRuntime {
  return createFleetCliRuntime({
    stateDir,
    runSubprocess: () => {
      throw new Error('the conductor must never dispatch a subprocess');
    },
    env: {},
  });
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function heldReservation(id: string, attemptId: string, slotIndex: number, reservedAtIso: string): CapacityReservationRecord {
  return {
    id,
    attemptId,
    hostId: 'local',
    slotIndex,
    held: true,
    seatTool: 'opencode',
    reservedAtIso,
    releasedAtIso: null,
  };
}

async function heldIds(runtime: FleetCliRuntime): Promise<string[]> {
  return (await runtime.execution.executionJournal.listActiveReservations()).map((entry) => entry.id).sort();
}

describe('conductor orphan reservation reaper wiring (ORR1)', () => {
  it('the live driver passes the live reaper, not the dry-run one, to the pass', () => {
    const runtime = runtimeOf(tempStateDir('fleet-v2-orr1-wiring-'));
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    const wired = (driver.pass as unknown as PassInternals).deps.orphanReservations;
    expect(wired).toBe(runtime.conductor.reapOrphanReservations);
    expect(wired).not.toBe(runtime.conductor.reapOrphanReservationsDryRun);
  });

  it('a completed pass releases a held reservation with no attempt past the grace window and keeps a young one', async () => {
    const stateDir = tempStateDir('fleet-v2-orr1-pass-');
    const runtime = runtimeOf(stateDir);
    const journal = runtime.execution.executionJournal;
    // A start that crashed after it reserved and before it wrote its attempt, an hour ago.
    await journal.saveCapacityReservation(heldReservation('res-01M64ORR1CRASHED', 'attempt-crashed', 0, minutesAgo(60)));
    // The same shape, a minute ago: a start that may still be writing its attempt.
    await journal.saveCapacityReservation(heldReservation('res-01M64ORR1YOUNG', 'attempt-young', 1, minutesAgo(1)));
    expect(await runtime.execution.attemptRepository.findAttemptById('attempt-crashed')).toBeNull();
    expect(await heldIds(runtime)).toEqual(['res-01M64ORR1CRASHED', 'res-01M64ORR1YOUNG']);

    const reap = vi.spyOn(runtime.conductor.reapOrphanReservations, 'reapOrphanReservations');
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
    const result = await driver.pass.runPass({ holderId: HOLDER, nowIso: new Date().toISOString() });

    expect(result).toMatchObject({ outcome: 'completed' });
    expect(reap).toHaveBeenCalledTimes(1);
    expect(reap).toHaveBeenCalledWith({ dryRun: false, nowIso: expect.any(String), releaseUnstartedNoAttempt: true });
    const reaped = await reap.mock.results[0]!.value;
    expect(reaped).toMatchObject({ outcome: 'reaped', dryRun: false });
    expect(reaped.released.map((entry: { reservationId: string; reason: string }) => [entry.reservationId, entry.reason])).toEqual([
      ['res-01M64ORR1CRASHED', 'no-run-no-attempt'],
    ]);
    expect(await heldIds(runtime)).toEqual(['res-01M64ORR1YOUNG']);

    // A later pass leaves the young reservation alone and the released one released.
    await driver.pass.runPass({ holderId: HOLDER, nowIso: new Date().toISOString() });
    expect(await heldIds(runtime)).toEqual(['res-01M64ORR1YOUNG']);
  });

  it('the operator command path still reports a no-attempt reservation and releases nothing', async () => {
    const stateDir = tempStateDir('fleet-v2-orr1-operator-');
    const runtime = runtimeOf(stateDir);
    await runtime.execution.executionJournal.saveCapacityReservation(heldReservation('res-01M64ORR1CRASHED', 'attempt-crashed', 0, minutesAgo(60)));

    const result = await runtime.conductor.reapOrphanReservations.reapOrphanReservations({ dryRun: false, nowIso: new Date().toISOString() });

    expect(result).toMatchObject({ outcome: 'reaped', released: [], orphans: [] });
    expect(result.outcome === 'reaped' && result.reportOnly.map((entry) => entry.reason)).toEqual(['no-run-unstarted']);
    expect(await heldIds(runtime)).toEqual(['res-01M64ORR1CRASHED']);
  });
});

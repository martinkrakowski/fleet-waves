// Read-only status never holds the lane-run store lock.
/**
 * `inspectLaneRuns` reads the store lock-free: a probe it makes (here the
 * journal read) runs while the store lock is free, a writer is never blocked by
 * it, and a lock held by someone else never delays the listing.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { withFileLock } from '../../../infrastructure/adapters/file-store.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { InspectLaneRunsUseCase } from '../InspectLaneRunsUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:02:00.000Z';
const WRITERS = 16;

function runRecord(index: number): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: `run-01JB00000000000000000${String(index).padStart(5, '0')}`,
    workOrderId: `wo-example-${index}`,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [`attempt-example-${index}`],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

describe('conductor status and the lane-run store lock', () => {
  let stateDir: string;
  let lockPath: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-status-lock-'));
    lockPath = path.join(stateDir, 'lane-runs.json.lock');
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  function statusUseCase(onProbe: () => Promise<void>): InspectLaneRunsUseCase {
    return new InspectLaneRunsUseCase({
      runRepo: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
      runJournal: {
        listForRun: async () => {
          await onProbe();
          return [];
        },
      },
      halt: new ConductorHaltAdapter({ stateDir, readOnly: true }),
      driverLease: new ConductorDriverLeaseAdapter({ stateDir, readOnly: true }),
    });
  }

  it('leaves the store lock free while a probe runs, so a writer is not blocked', async () => {
    const writer = new LaneRunRepositoryAdapter({ stateDir });
    await writer.create(runRecord(1));
    let probes = 0;
    let lockExistedDuringProbe = true;
    let writerSavedDuringProbe = false;

    const status = statusUseCase(async () => {
      probes += 1;
      lockExistedDuringProbe = await fs.stat(lockPath).then(() => true, () => false);
      // A writer takes the lock with its default timeout; status holding it would fail this.
      const result = await writer.acquireLease(runRecord(1).runId, {
        holderId: 'driver-example-1',
        observedFence: 0,
        leaseUntilIso: LATER,
        nowIso: NOW,
      });
      writerSavedDuringProbe = result.outcome === 'saved';
    });

    const result = await status.inspectLaneRuns({ nowIso: NOW });

    expect(result.outcome).toBe('listed');
    expect(probes).toBeGreaterThan(0);
    expect(lockExistedDuringProbe).toBe(false);
    expect(writerSavedDuringProbe).toBe(true);
  });

  it('lists without waiting for a lock another process holds', async () => {
    await new LaneRunRepositoryAdapter({ stateDir }).create(runRecord(1));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: Promise<void> = Promise.resolve();
    await new Promise<void>((entered) => {
      held = withFileLock(lockPath, () => {
        entered();
        return gate;
      });
    });
    try {
      const started = Date.now();
      const result = await statusUseCase(async () => {}).inspectLaneRuns({ nowIso: NOW });
      expect(result.outcome).toBe('listed');
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      release();
      await held;
    }
  });
});

describe('LaneRunRepositoryAdapter parsed-store reuse', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-cache-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  it('sees a write made through another adapter instance', async () => {
    const first = new LaneRunRepositoryAdapter({ stateDir });
    const second = new LaneRunRepositoryAdapter({ stateDir });
    await first.create(runRecord(1));
    expect((await first.list()).map((r) => r.runId)).toEqual([runRecord(1).runId]);
    await second.create(runRecord(2));
    expect((await first.list()).map((r) => r.runId)).toEqual([runRecord(1).runId, runRecord(2).runId]);
    expect(await first.get(runRecord(2).runId)).not.toBeNull();
  });

  it('sees a file replaced behind its back and refuses to create over a run it holds', async () => {
    const adapter = new LaneRunRepositoryAdapter({ stateDir });
    await adapter.create(runRecord(1));
    await adapter.list();
    const file = path.join(stateDir, 'lane-runs.json');
    const stored = JSON.parse(await fs.readFile(file, 'utf8')) as unknown[];
    await fs.writeFile(`${file}.next`, `${JSON.stringify([...stored, runRecord(3)], null, 2)}\n`);
    await fs.rename(`${file}.next`, file);
    expect((await adapter.list()).map((r) => r.runId)).toEqual([runRecord(1).runId, runRecord(3).runId]);
    expect((await adapter.create(runRecord(3))).outcome).toBe('refused');
  });

  it('loses no update when another instance writes between cached writes', async () => {
    const first = new LaneRunRepositoryAdapter({ stateDir });
    const second = new LaneRunRepositoryAdapter({ stateDir });
    await first.create(runRecord(1));
    await first.create(runRecord(2));
    await second.create(runRecord(3));
    await first.create(runRecord(4));
    await second.create(runRecord(5));
    await first.create(runRecord(6));
    const ids = (await new LaneRunRepositoryAdapter({ stateDir }).list()).map((r) => r.runId);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6].map((i) => runRecord(i).runId));
  });

  it('sees a same-size, same-timestamp rewrite by a foreign writer', async () => {
    const adapter = new LaneRunRepositoryAdapter({ stateDir });
    await adapter.create(runRecord(1));
    expect((await adapter.get(runRecord(1).runId))?.workOrderId).toBe('wo-example-1');
    const file = path.join(stateDir, 'lane-runs.json');
    const before = await fs.stat(file);
    const text = await fs.readFile(file, 'utf8');
    const rewritten = text.replace('wo-example-1', 'wo-example-9');
    expect(rewritten.length).toBe(text.length);
    await fs.writeFile(file, rewritten);
    await fs.utimes(file, before.atime, before.mtime);
    expect((await adapter.get(runRecord(1).runId))?.workOrderId).toBe('wo-example-9');
    // A write that follows builds on the foreign bytes, not on the cached copy.
    await adapter.create(runRecord(2));
    expect((await adapter.get(runRecord(1).runId))?.workOrderId).toBe('wo-example-9');
  });

  it('serialises many concurrent writers without losing one', async () => {
    // Every write flushes to the disk under the lock, and the last writer waits for all the others within the lock's
    // ten seconds. What is proven is the order of the writers, not the flush, so the flush is left out here.
    const handle = await fs.open(path.join(stateDir, 'probe'), 'w');
    const flush = vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'sync').mockResolvedValue(undefined);
    onTestFinished(() => flush.mockRestore());
    await handle.close();
    const adapter = new LaneRunRepositoryAdapter({ stateDir });
    const records = Array.from({ length: WRITERS }, (_, i) => runRecord(i + 1));
    const results = await Promise.all(records.map((r) => adapter.create(r)));
    expect(results.every((r) => r.outcome === 'saved')).toBe(true);
    expect(await new LaneRunRepositoryAdapter({ stateDir }).list()).toHaveLength(WRITERS);
    expect(flush).toHaveBeenCalled();
  });
});

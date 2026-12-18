// HLD1b3: the live conductor driver wires the held work-order release; the dry-run driver does not.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { buildDryRunConductorDriver, buildLiveConductorDriver } from '../conductor-wiring.js';
import { storesForScratch } from '../conductor.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface PassInternals {
  readonly deps: { readonly releaseHeldWorkOrders?: unknown };
}

describe('conductor held release wiring (HLD1b3)', () => {
  it('the live driver wires releaseHeldWorkOrders', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-v2-hld1b3-wiring-'));
    tempDirs.push(stateDir);
    const runtime = createFleetCliRuntime({
      stateDir,
      runSubprocess: () => {
        throw new Error('the conductor must never dispatch a subprocess');
      },
      env: {},
    });
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    expect(typeof (driver.pass as unknown as PassInternals).deps.releaseHeldWorkOrders).toBe('function');
  });

  it('the dry-run driver does not wire releaseHeldWorkOrders', () => {
    const driver = buildDryRunConductorDriver(storesForScratch(null), {
      maxActiveRuns: 1,
      nowIso: () => '2026-12-01T12:00:00.000Z',
    });
    expect((driver.pass as unknown as PassInternals).deps.releaseHeldWorkOrders).toBeUndefined();
  });
});

describe('park-label gate wiring (P2E)', () => {
  it('the composed registerWorkOrder use case receives the run journal beside the run repository', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-v2-p2e-wiring-'));
    tempDirs.push(stateDir);
    const runtime = createFleetCliRuntime({
      stateDir,
      runSubprocess: () => {
        throw new Error('the conductor must never dispatch a subprocess');
      },
      env: {},
    });
    const deps = (runtime.execution.registerWorkOrder as unknown as { deps: { runRepo?: unknown; runJournal?: unknown } }).deps;
    expect(deps.runRepo).toBeDefined();
    expect(deps.runJournal).toBeDefined();
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    expect(driver).toBeDefined();
  });
});

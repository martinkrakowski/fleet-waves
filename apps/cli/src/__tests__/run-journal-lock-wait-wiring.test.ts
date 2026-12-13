import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => [] as Array<{ readonly options: Record<string, unknown> | undefined; readonly wait: number }>);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.LaneRunJournalAdapter as new (options?: Record<string, unknown>) => { appendLockWaitMs: number };
  return {
    ...original,
    LaneRunJournalAdapter: class extends Original {
      constructor(options?: Record<string, unknown>) {
        super(options);
        built.push({ options, wait: this.appendLockWaitMs });
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';

describe('run-journal append lock wait wiring (CB3)', () => {
  let dir: string | undefined;

  afterEach(async () => {
    built.length = 0;
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('gives the conductor driver 60 s while every other writable wiring keeps the 10 s default', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'fleet-cb3-wiring-'));
    const runtime = createFleetCliRuntime({ stateDir: dir });
    expect(runtime.conductor.laneRunJournal.appendLockWaitMs).toBe(60_000);
    const writable = built.filter((entry) => entry.options?.['readOnly'] !== true && entry.options?.['stateDir'] === dir);
    // Exactly one writable adapter (the driver's) waits 60 s; the daemon's own adapter and every other
    // writer keep the 10 s default.
    const waits = writable.map((entry) => entry.wait);
    expect(waits.filter((wait) => wait === 60_000)).toHaveLength(1);
    expect(waits.filter((wait) => wait === 10_000).length).toBeGreaterThanOrEqual(1);
    expect(waits.every((wait) => wait === 60_000 || wait === 10_000)).toBe(true);
    for (const entry of built.filter((item) => item.options?.['readOnly'] === true)) {
      expect(entry.wait).toBe(10_000);
    }
  });
});

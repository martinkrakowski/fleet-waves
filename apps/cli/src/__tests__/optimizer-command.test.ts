import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  OptimizerPlan,
  PlanWorkUnitsRequest,
  PlanWorkUnitsResult,
} from '@fleet/work-execution';

import { runCli } from '../index.js';
import {
  OPTIMIZER_HELP,
  optimizerCommand,
  type OptimizerCliOptions,
} from '../optimizer.js';

const NOW = '2026-12-19T12:00:00.000Z';

const PLAN: OptimizerPlan = {
  generatedAt: NOW,
  assumedCapacity: { freeSlots: 2, hosts: 2 },
  waves: [
    { index: 1, unitIds: ['unit-a'], prerequisites: [] },
    { index: 2, unitIds: ['unit-b'], prerequisites: ['unit-a'] },
  ],
  held: [],
  blocked: [],
  conflicts: [
    {
      unitA: 'unit-a',
      unitB: 'unit-b',
      sharedPaths: ['packages/shared.ts'],
      reason: 'owned-path-overlap',
    },
  ],
  unlockAmendments: [
    {
      unitId: 'unit-b',
      field: 'ownedPaths',
      oldValue: ['packages/shared.ts'],
      newValue: [],
      reason: 'assign-hot-file-to-one-unit',
      note: 'lowest-id-keeps-file',
    },
  ],
  unlockBatches: [],
  stale: [{ unitId: 'unit-c', code: 'already-merged', severity: 'close' }],
  briefLint: [
    { unitId: 'unit-a', code: 'missing-acceptance-titles', severity: 'error' },
  ],
  capacityNotices: [{ host: 'host-b', code: 'host-added', from: null, to: 1 }],
  seatSuggestions: [
    { unitId: 'unit-b', action: 'split', reason: 'park-loop' },
  ],
};

interface CapturedIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    out,
    err,
  };
}

function planReturning(result: PlanWorkUnitsResult): NonNullable<OptimizerCliOptions['plan']> {
  return vi.fn(async (_request: PlanWorkUnitsRequest): Promise<PlanWorkUnitsResult> => result);
}

describe('optimizer plan command', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prints a summary of waves, conflicts, unlocks, stale units and assumed slots', async () => {
    const io = captureIo();
    const plan = planReturning({ ok: true, plan: PLAN });

    const exitCode = await optimizerCommand(['plan'], io, {
      stateDir: '/state',
      plan,
    });

    expect(exitCode).toBe(0);
    expect(io.err).toEqual([]);
    expect(io.out).toEqual([
      'optimizer plan waves=2 units-per-wave=1,1 conflicts=1 unlock-proposals=1 stale-findings=1 lint-findings=1 assumed-free-slots=2\n',
    ]);
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it('prints the plan as JSON with --json', async () => {
    const io = captureIo();

    const exitCode = await optimizerCommand(['plan', '--json'], io, {
      stateDir: '/state',
      plan: planReturning({ ok: true, plan: PLAN }),
    });

    expect(exitCode).toBe(0);
    expect(io.err).toEqual([]);
    expect(io.out).toEqual([`${JSON.stringify(PLAN)}\n`]);
  });

  it('refuses without a state directory', async () => {
    const io = captureIo();
    const plan = planReturning({ ok: true, plan: PLAN });

    const exitCode = await optimizerCommand(['plan'], io, { plan });

    expect(exitCode).toBe(1);
    expect(io.out).toEqual([]);
    expect(io.err).toEqual(['optimizer: no state directory\n']);
    expect(plan).not.toHaveBeenCalled();
  });

  it('exits 1 with the reason code when the use case refuses', async () => {
    for (const reason of ['facts-unavailable', 'invalid-facts', 'plan-not-written'] as const) {
      const io = captureIo();

      const exitCode = await optimizerCommand(['plan'], io, {
        stateDir: '/state',
        plan: planReturning({ ok: false, reason }),
      });

      expect(exitCode).toBe(1);
      expect(io.out).toEqual([]);
      expect(io.err).toEqual([`${reason}\n`]);
    }
  });

  it('rejects unknown subcommands and flags with exit 2', async () => {
    for (const argv of [
      ['unknown'],
      ['plan', '--unknown'],
      ['plan', '--json', 'extra'],
      ['plan', '--json', '--json'],
    ]) {
      const io = captureIo();

      const exitCode = await optimizerCommand(argv, io, {
        stateDir: '/state',
        plan: planReturning({ ok: true, plan: PLAN }),
      });

      expect(exitCode).toBe(2);
      expect(io.out).toEqual([]);
      expect(io.err).toEqual([`Invalid optimizer arguments\n${OPTIMIZER_HELP}\n`]);
    }
  });

  it('never takes the driver lock or composes the runtime', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'fleet-optimizer-command-'));
    const io = captureIo();
    const runtime = new Proxy(
      {},
      {
        get: () => {
          throw new Error('the optimizer must not compose the runtime');
        },
      },
    ) as unknown as Parameters<typeof runCli>[2];

    try {
      const exitCode = await runCli(
        ['--state-dir', stateDir, 'optimizer', 'plan'],
        io,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { plan: planReturning({ ok: true, plan: PLAN }) },
      );

      expect(io.err).toEqual([]);
      expect(exitCode).toBe(0);
      expect(await readdir(stateDir)).toEqual([]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

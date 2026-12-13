import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import { afterEach, describe, expect, it, vi } from 'vitest';

const passDeps = vi.hoisted(() => [] as Array<{ readonly runJournal: { readonly appendLockWaitMs: number } }>);
const advanceDeps = vi.hoisted(() => [] as Array<{ readonly runJournal: { readonly appendLockWaitMs: number } }>);
const startDeps = vi.hoisted(() => [] as Array<{ readonly runJournal: { readonly appendLockWaitMs: number } }>);
const admissionDeps = vi.hoisted(() => [] as Array<{ readonly runJournal: { readonly appendLockWaitMs: number } }>);
const daemonInputs = vi.hoisted(() => [] as Array<{ readonly conductor: { readonly laneRunJournal: { readonly appendLockWaitMs: number } } }>);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.RunConductorPassUseCase as new (deps: unknown) => object;
  const Advance = original.AdvanceLaneRunUseCase as new (deps: unknown) => object;
  const Start = original.StartLaneRunUseCase as new (deps: unknown) => object;
  const Admission = original.LaneRunAdmissionAdapter as new (deps: unknown) => object;
  type Deps = { readonly runJournal: { readonly appendLockWaitMs: number } };
  return {
    ...original,
    LaneRunAdmissionAdapter: class extends Admission {
      constructor(deps: Deps) {
        super(deps);
        admissionDeps.push(deps);
      }
    },
    AdvanceLaneRunUseCase: class extends Advance {
      constructor(deps: Deps) {
        super(deps);
        advanceDeps.push(deps);
      }
    },
    StartLaneRunUseCase: class extends Start {
      constructor(deps: Deps) {
        super(deps);
        startDeps.push(deps);
      }
    },
    RunConductorPassUseCase: class extends Original {
      constructor(deps: { readonly runJournal: { readonly appendLockWaitMs: number } }) {
        super(deps);
        passDeps.push(deps);
      }
    },
  };
});

vi.mock('../composition/daemon.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../composition/daemon.js')>();
  return {
    ...original,
    composeDaemon: (input: (typeof daemonInputs)[number]) => {
      daemonInputs.push(input);
      return (original.composeDaemon as (value: unknown) => ReturnType<typeof original.composeDaemon>)(input);
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';
import { storesForScratch } from '../conductor.js';

const HOSTS = {
  local: {
    transport: 'local' as const,
    worktreeRoot: '/tmp/fleet-cb3-worktrees',
    roles: ['orchestrator', 'lane-runner'] as ('orchestrator' | 'lane-runner')[],
    runner: { kind: 'opencode' as const, agent: 'lane', model: 'm', variant: 'low' },
  },
};

describe('run-journal append lock wait wiring (CB3)', () => {
  let dir: string | undefined;

  afterEach(async () => {
    passDeps.length = 0;
    advanceDeps.length = 0;
    startDeps.length = 0;
    admissionDeps.length = 0;
    daemonInputs.length = 0;
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('gives only the driver run pass 60 s; the shared conductor journal and the daemon keep 10 s', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'fleet-cb3-wiring-'));
    const base = { schemaVersion: 2, hosts: HOSTS, forge: { mode: 'none' } } as unknown as FleetInstallation;
    const runtime = createFleetCliRuntime({
      stateDir: dir,
      installation: base,
      loadInstallationForAutoMerge: () => ({ status: 'invalid' as const, file: 'fleet.example.yaml', errors: [] }),
    });
    expect(runtime.conductor.laneRunJournal.appendLockWaitMs).toBe(10_000);
    expect(daemonInputs).toHaveLength(1);
    expect(daemonInputs[0]?.conductor.laneRunJournal.appendLockWaitMs).toBe(10_000);

    buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir: dir });
    expect(passDeps).toHaveLength(1);
    expect(passDeps[0]?.runJournal.appendLockWaitMs).toBe(60_000);
    // The appenders inside the live driver pass wait 60 s as well; the shared journal stays at 10 s.
    expect(advanceDeps).toHaveLength(1);
    expect(advanceDeps[0]?.runJournal.appendLockWaitMs).toBe(60_000);
    expect(startDeps).toHaveLength(1);
    expect(startDeps[0]?.runJournal.appendLockWaitMs).toBe(60_000);
    // Admission appends through the run-pass journal too, never the shared 10 s one.
    expect(admissionDeps).toHaveLength(1);
    expect(admissionDeps[0]?.runJournal.appendLockWaitMs).toBe(60_000);
    expect(admissionDeps[0]?.runJournal).not.toBe(runtime.conductor.laneRunJournal);
    expect(runtime.conductor.laneRunJournal.appendLockWaitMs).toBe(10_000);
  });

  it('keeps the dry-run scratch journal at the 10 s default', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'fleet-cb3-scratch-'));
    expect(storesForScratch(dir).runJournal.appendLockWaitMs).toBe(10_000);
    expect(storesForScratch(null).runJournal.appendLockWaitMs).toBe(10_000);
  });
});

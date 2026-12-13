import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import { afterEach, describe, expect, it, vi } from 'vitest';

const passDeps = vi.hoisted(() => [] as Array<{ readonly runJournal: { readonly appendLockWaitMs: number } }>);
const daemonInputs = vi.hoisted(() => [] as Array<{ readonly conductor: { readonly laneRunJournal: { readonly appendLockWaitMs: number } } }>);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const Original = original.RunConductorPassUseCase as new (deps: unknown) => object;
  return {
    ...original,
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
  });
});

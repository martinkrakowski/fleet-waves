// `conductor close-work-order`: usage (2), refusal and unrecorded-stop (1) and closed (0) exits.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-12T10:00:00.000Z';
const SHA = 'c'.repeat(40);
const GOOD = ['close-work-order', '--work-order-id', 'wo-1', '--pr', '1753', '--merge-sha', SHA, '--yes'];

async function run(argv: readonly string[], runtime: FleetCliRuntime, options: ConductorCliOptions) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
  const code = await conductorCommand(argv, io, runtime, options);
  return { code, out: out.join(''), err: err.join('') };
}

function fakeRuntime(closeResult: unknown, stopOutcome: string) {
  const seen: { guards?: Record<string, unknown>; request?: unknown; stops: string[] } = { stops: [] };
  const runtime = {
    execution: {
      closeWorkOrder: {
        withGuards: (guards: Record<string, unknown>) => {
          seen.guards = guards;
          return {
            closeWorkOrder: async (request: unknown) => {
              seen.request = request;
              const recordRunStop = guards.recordRunStop as (id: string) => Promise<boolean>;
              await recordRunStop('run-1');
              return closeResult;
            },
          };
        },
      },
    },
    conductor: {
      newUlid: () => 'ulid-1',
      requestLaneRunStop: {
        requestLaneRunStop: async (req: { runId: string; mode: string }) => {
          seen.stops.push(`${req.runId}:${req.mode}`);
          return { result: { outcome: stopOutcome }, auditGap: false };
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, seen };
}

describe('conductor close-work-order', () => {
  const options = { stateDir: '/x', now: () => NOW } as ConductorCliOptions;

  it.each([
    ['no --yes', GOOD.filter((t) => t !== '--yes')],
    ['a missing flag', ['close-work-order', '--work-order-id', 'wo-1', '--yes']],
    ['an unknown flag', [...GOOD, '--zz']],
    ['a repeated flag', [...GOOD, '--pr', '2']],
    ['a short sha', ['close-work-order', '--work-order-id', 'wo-1', '--pr', '1', '--merge-sha', 'abc', '--yes']],
    ['a non-numeric pr', ['close-work-order', '--work-order-id', 'wo-1', '--pr', 'x', '--merge-sha', SHA, '--yes']],
    ['the = form', ['close-work-order', '--work-order-id=wo-1', '--pr', '1', '--merge-sha', SHA, '--yes']],
  ])('is a usage error (exit 2) for %s', async (_name, argv) => {
    const { runtime, seen } = fakeRuntime({ outcome: 'closed' }, 'stop-recorded');
    const result = await run(argv, runtime, options);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(seen.request).toBeUndefined();
  });

  it('is a usage error (exit 2) without a state directory', async () => {
    const { runtime } = fakeRuntime({ outcome: 'closed' }, 'stop-recorded');
    expect((await run(GOOD, runtime, { now: () => NOW } as ConductorCliOptions)).code).toBe(2);
  });

  it('exits 0 on closed and records a graceful stop through the conductor', async () => {
    const { runtime, seen } = fakeRuntime({ outcome: 'closed', workOrderId: 'wo-1', state: 'merged', revision: 2 }, 'stop-recorded');
    const result = await run(GOOD, runtime, options);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).outcome).toBe('closed');
    expect(seen.request).toEqual({ workOrderId: 'wo-1', state: 'merged', nowIso: NOW, pullRequestNumber: 1753, mergeCommitSha: SHA });
    expect(seen.stops).toEqual(['run-1:graceful']);
    expect(typeof seen.guards?.leaseGuard).toBe('function');
  });

  it('exits 1 when the use case refuses or leaves a stop unrecorded', async () => {
    const refused = fakeRuntime({ outcome: 'refused', workOrderId: 'wo-1', reason: 'driver-lease-live' }, 'refused');
    expect((await run(GOOD, refused.runtime, options)).code).toBe(1);
    const unrecorded = fakeRuntime({ outcome: 'closed-stop-unrecorded', workOrderId: 'wo-1' }, 'refused');
    expect((await run(GOOD, unrecorded.runtime, options)).code).toBe(1);
  });

  it('exits 1 for an unknown work order over a real state directory, saving nothing', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-close-wo-'));
    const runtime = createFleetCliRuntime({ stateDir });
    const result = await run(GOOD, runtime, { stateDir, now: () => NOW } as ConductorCliOptions);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).outcome).not.toBe('closed');
  });
});

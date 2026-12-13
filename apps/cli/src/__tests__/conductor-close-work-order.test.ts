// `conductor close-work-order`: usage (2), refusal and unrecorded-stop (1) and closed (0) exits.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { recordCloseAudit, recordGracefulStop } from '../conductor-close-work-order.js';
import { runCli } from '../index.js';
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
    ['a pr beyond the safe integer range', ['close-work-order', '--work-order-id', 'wo-1', '--pr', '9007199254740993', '--merge-sha', SHA, '--yes']],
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

  it('passes --bind-external through, wires the audit recorder and writes a synced line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-close-audit-'));
    const { runtime, seen } = fakeRuntime({ outcome: 'closed', workOrderId: 'wo-1', state: 'merged', revision: 2 }, 'stop-recorded');
    const argv = [...GOOD.slice(0, -1), '--bind-external', '--yes'];
    const result = await run(argv, runtime, { stateDir: dir, now: () => NOW } as ConductorCliOptions);
    expect(result.code).toBe(0);
    expect(seen.request).toEqual({ workOrderId: 'wo-1', state: 'merged', nowIso: NOW, pullRequestNumber: 1753, mergeCommitSha: SHA, bindExternal: true });
    const record = seen.guards?.recordCloseAudit as (e: unknown) => Promise<boolean>;
    expect(await record({ phase: 'intent', workOrderId: 'wo-1', pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external' })).toBe(true);
    const lines = readFileSync(join(dir, 'work-order-close-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([{ phase: 'intent', workOrderId: 'wo-1', pullRequestNumber: 1753, mergeCommitSha: SHA, binding: 'external', atIso: NOW }]);
    // An unwritable state directory reports false, never throws.
    expect(await (seen.guards?.recordCloseAudit as (e: unknown) => Promise<boolean>)({})).toBe(true);
    expect(await recordCloseAudit(join(dir, 'missing', 'x'), NOW)({} as never)).toBe(false);
  });

  it('is a usage error for a repeated --bind-external', async () => {
    const { runtime, seen } = fakeRuntime({ outcome: 'closed' }, 'stop-recorded');
    expect((await run([...GOOD, '--bind-external', '--bind-external'], runtime, options)).code).toBe(2);
    expect(seen.request).toBeUndefined();
  });

  it('exits 1 for closed-late-run and for closed with an audit gap', async () => {
    const late = fakeRuntime({ outcome: 'closed-late-run', workOrderId: 'wo-1' }, 'stop-recorded');
    expect((await run([...GOOD, '--bind-external'], late.runtime, options)).code).toBe(1);
    const gap = fakeRuntime({ outcome: 'closed', workOrderId: 'wo-1', auditGap: true }, 'stop-recorded');
    expect((await run([...GOOD, '--bind-external'], gap.runtime, options)).code).toBe(1);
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

  async function seeded(): Promise<{ stateDir: string; runtime: FleetCliRuntime }> {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-close-wo-'));
    const runtime = createFleetCliRuntime({ stateDir });
    const io: CliIo = { stdout: () => undefined, stderr: () => undefined };
    const cliRun = async (argv: string[]) => runCli(argv, io, runtime);
    expect(
      await cliRun([
        'coordination', 'register-profile', '--json',
        JSON.stringify({
          projectId: 'example-project', displayName: 'Example Project', repository: 'https://example.com/example.git',
          designatedDispatcherHost: 'host-example', policyRevision: 'pol-1', maxConcurrentLanes: 2,
          runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
        }),
      ]),
    ).toBe(0);
    expect(
      await cliRun([
        'work-order', 'register', '--work-order-id', 'wo-1', '--project-id', 'example-project', '--task-id', 'task-1',
        '--lane-id', 'lane-1', '--repository', 'https://example.com/example.git', '--base-commit', 'abc123',
        '--owned-paths', 'packages/example', '--policy-revision', 'pol-1',
      ]),
    ).toBe(0);
    return { stateDir, runtime };
  }

  it('refuses driver-lease-live under a live driver lease and leaves the work-order store byte-identical', async () => {
    const { stateDir, runtime } = await seeded();
    const file = join(stateDir, 'work-orders.json');
    const before = readFileSync(file);
    const acquired = await runtime.conductor.driverLease.acquire({
      holderId: 'driver-other', observedFence: 0, leaseUntilIso: '2026-12-12T10:05:00.000Z', nowIso: NOW,
    });
    expect(acquired.outcome).toBe('ok');
    const result = await run(GOOD, runtime, { stateDir, now: () => NOW } as ConductorCliOptions);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', workOrderId: 'wo-1', reason: 'driver-lease-live' });
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('reaches the use case once the lease has lapsed, and saves nothing when the forge cannot confirm', async () => {
    const { stateDir, runtime } = await seeded();
    const file = join(stateDir, 'work-orders.json');
    const before = readFileSync(file);
    await runtime.conductor.driverLease.acquire({
      holderId: 'driver-other', observedFence: 0, leaseUntilIso: NOW, nowIso: '2026-12-12T09:55:00.000Z',
    });
    const result = await run(GOOD, runtime, { stateDir, now: () => NOW } as ConductorCliOptions);
    expect(result.code).toBe(1);
    const document = JSON.parse(result.out);
    expect(document.outcome).toBe('refused');
    expect(document.reason).not.toBe('driver-lease-live');
    expect(document.reason).not.toBe('needs-lease-wiring');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('reports close-failed, not a live lease, when the guarded work throws', async () => {
    const { stateDir, runtime } = await seeded();
    const failing = {
      ...runtime,
      execution: {
        ...runtime.execution,
        closeWorkOrder: {
          withGuards: (guards: { leaseGuard: (w: () => Promise<unknown>) => Promise<unknown> }) => ({
            closeWorkOrder: async () => {
              await guards.leaseGuard(async () => {
                throw new Error('boom');
              });
              return { outcome: 'refused', workOrderId: 'wo-1', reason: 'driver-lease-live' };
            },
          }),
        },
      },
    } as unknown as FleetCliRuntime;
    const result = await run(GOOD, failing, { stateDir, now: () => NOW } as ConductorCliOptions);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', workOrderId: 'wo-1', reason: 'close-failed' });
  });
});

describe('recordGracefulStop', () => {
  const conductorWith = (impl: () => Promise<unknown>) =>
    ({ newUlid: () => 'ulid-1', requestLaneRunStop: { requestLaneRunStop: impl } }) as unknown as Parameters<typeof recordGracefulStop>[0];

  it.each([
    ['stop-recorded', true],
    ['already-requested', true],
    ['refused', false],
    ['not-found', false],
  ])('returns %s as %s', async (outcome, expected) => {
    const record = recordGracefulStop(conductorWith(async () => ({ result: { outcome }, auditGap: false })), NOW);
    expect(await record('run-1')).toBe(expected);
  });

  it('returns false when the stop port throws', async () => {
    const record = recordGracefulStop(
      conductorWith(async () => {
        throw new Error('down');
      }),
      NOW,
    );
    expect(await record('run-1')).toBe(false);
  });
});

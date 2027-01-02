// The CLI composition hands the marks of refused seat keys to the conducted seat bar, for the opencode lane hosts
// only, and they count only when the installation's seat policy asks for it.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import { AttemptRepositoryAdapter, WorkOrderRepositoryAdapter } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';

const NOW = '2026-10-15T10:00:00.000Z';

const host = (roles: readonly string[], kind = 'opencode') => ({
  transport: 'local',
  worktreeRoot: '/lanes',
  roles,
  runner: kind === 'opencode' ? { kind, port: 4096 } : { kind },
});

const installation = (seats?: Readonly<Record<string, unknown>>): FleetInstallation =>
  ({
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      'host-a': host(['orchestrator', 'lane-runner']),
      'host-b': host(['lane-runner']),
      'host-agy': host(['lane-runner'], 'agy'),
      'host-verify': host(['verify']),
    },
    seats: [
      { id: 'one', tool: 'opencode', model: 'acme/one', roles: ['implementer'], costClass: 'paid' },
      { id: 'two', tool: 'opencode', model: 'other/two', roles: ['implementer'], costClass: 'paid' },
    ],
    chains: { implementer: [{ seatId: 'one' }, { seatId: 'two' }] },
    policy: seats === undefined ? {} : { seats },
  }) as unknown as FleetInstallation;

describe('seat-health bar wiring', () => {
  let stateDir: string;
  let file: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'seat-health-bar-'));
    file = join(stateDir, 'seat-health.json');
    await markOn(['host-a', 'host-b']);
  });
  afterEach(() => rm(stateDir, { recursive: true, force: true }));

  const markOn = (hosts: readonly string[]) =>
    writeFile(
      file,
      JSON.stringify({
        version: 1,
        revision: 1,
        marks: hosts.map((name) => ({ key: `acme|opencode@${name}`, markedAtIso: NOW, code: 'provider-auth', lastProbeAtIso: null })),
        cleared: [],
      }),
    );
  const barWith = (seats?: Readonly<Record<string, unknown>>, catalogue: object = {}) =>
    createFleetCliRuntime({ installation: { ...installation(seats), ...catalogue }, stateDir }).execution.freeSeatBar('work-order', 'implementer');

  it('bars a seat marked on every opencode lane host when the policy asks for it', async () => {
    expect(await barWith({ skipUnhealthySeatKeys: true })).toEqual(['one']);
    await markOn(['host-a']);
    expect(await barWith({ skipUnhealthySeatKeys: true })).toEqual([]);
  });

  it('bars nothing and leaves the file alone while the switch is off or absent', async () => {
    const before = await readFile(file, 'utf8');
    expect(await barWith()).toEqual([]);
    expect(await barWith({ skipUnhealthySeatKeys: false })).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('hands the switch for limited providers to the bar', async () => {
    await rm(file, { force: true });
    const freeSeats = ['one', 'two', 'three'].map((name) => ({ id: `free-${name}`, tool: 'opencode', model: `acme/${name}`, roles: ['implementer'], costClass: 'free' }));
    const catalogue = {
      seats: [...freeSeats, { id: 'paid-one', tool: 'opencode', model: 'acme/paid', roles: ['implementer'], costClass: 'paid' }],
      chains: { implementer: ['free-one', 'free-two', 'free-three', 'paid-one'].map((seatId) => ({ seatId })) },
    };
    const runtime = createFleetCliRuntime({ installation: { ...installation(), ...catalogue } as FleetInstallation, stateDir });
    expect((await runtime.coordination.registerProjectProfile.registerProjectProfile({
      projectId: 'project-limit', displayName: 'Project', repository: 'example-org/example-repo',
      designatedDispatcherHost: 'host-a', policyRevision: 'pol-1', maxConcurrentLanes: 1, runnerCapabilities: {}, allowFreeSeats: true,
    })).outcome).toBe('registered');
    const now = Date.now();
    const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();
    await new WorkOrderRepositoryAdapter({ stateDir }).saveWorkOrder({
      id: 'work-order', projectId: 'project-limit', taskId: 'task-1', laneId: 'lane-1',
      repository: 'example-org/example-repo', baseCommit: 'a'.repeat(40), ownedPaths: ['src'], policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [], state: 'implementing', revision: 1, createdAtIso: minutesAgo(60), updatedAtIso: minutesAgo(60),
    });
    const attempts = new AttemptRepositoryAdapter({ stateDir });
    for (const [index, seatId] of ['free-one', 'free-two'].entries()) {
      const stamp = minutesAgo(index === 0 ? 50 : 10);
      const model = freeSeats.find((seat) => seat.id === seatId)?.model ?? '';
      await attempts.saveAttempt({
        id: `attempt-${index}`, workOrderId: 'work-order', kind: 'initial', fixNumber: 0, priorAttemptId: null,
        worktreePath: `/lanes/work-order-${index}`, baseCommit: 'a'.repeat(40), state: 'ended', outcome: 'stopped',
        briefDigest: null, briefPackagePath: null, sessionId: null, completionReceipt: null, artifacts: null,
        stopReason: 'rate-limited',
        seatSelection: { role: 'first-pass', seatIndex: index, seatId, model, tool: 'opencode', variant: null, agent: null },
        createdAtIso: stamp, updatedAtIso: stamp,
      });
    }
    const barredWith = async (restRefusedSeats: boolean, restAccountLimitedSeats: boolean) =>
      [...(await barWith({ restRefusedSeats, restAccountLimitedSeats }, catalogue))].sort();
    expect(await barredWith(true, true)).toEqual(['free-one', 'free-three', 'free-two']);
    expect(await barredWith(true, false)).toEqual(['free-one', 'free-two']);
    expect(await barredWith(false, true)).toEqual([]);
  });
});

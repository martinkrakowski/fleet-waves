// `work-order register --retire-predecessor`: flag handling and the composed runtime's wiring.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { LaneRunRecord } from '@fleet/work-execution';

import { seedProfile } from '../../__tests__/capability-grant-fixture.js';
import { createFleetCliRuntime } from '../../composition.js';
import { CliUsageError } from '../payload.js';
import { workOrderCommands } from '../work-order.js';

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function recordingRuntime() {
  const requests: Record<string, unknown>[] = [];
  const runtime = {
    execution: {
      registerWorkOrder: {
        registerWorkOrder: async (request: Record<string, unknown>) => {
          requests.push(request);
          return { outcome: 'registered' };
        },
      },
    },
  } as unknown as Parameters<(typeof workOrderCommands)['register']>[1];
  return { runtime, requests };
}

describe('work-order register --retire-predecessor', () => {
  it.each([['yes'], [''], [1], [null]])(
    'refuses a valued --retire-predecessor flag with CliUsageError (%j)',
    async (value) => {
      const { runtime, requests } = recordingRuntime();
      await expect(async () => workOrderCommands.register({ retirePredecessor: value }, runtime)).rejects.toThrow(
        new CliUsageError('work-order register --retire-predecessor takes no value'),
      );
      expect(requests).toEqual([]);
    },
  );

  it('forwards retirePredecessor only when --retire-predecessor is true', async () => {
    const { runtime, requests } = recordingRuntime();
    await workOrderCommands.register({ retirePredecessor: true }, runtime);
    await workOrderCommands.register({ retirePredecessor: false }, runtime);
    await workOrderCommands.register({}, runtime);
    expect(requests.map((request) => Object.hasOwn(request, 'retirePredecessor'))).toEqual([true, false, false]);
    expect(requests[0].retirePredecessor).toBe(true);
  });

  it('composed runtime unwraps audited stop port when retiring a predecessor on registration', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-retire-predecessor-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    const profile = await seedProfile(runtime, {
      projectId: 'proj-1',
      displayName: 'Example Project',
      repository: 'https://example.com/example.git',
      designatedDispatcherHost: 'host-example',
      policyRevision: 'pol-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
    });
    expect(profile.outcome).toBe('registered');
    const request = {
      projectId: 'proj-1',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/example.git',
      baseCommit: '1111111111111111111111111111111111111111',
      ownedPaths: ['packages/a/src'],
      policyRevision: 'pol-1',
    };
    const first = await runtime.execution.registerWorkOrder.registerWorkOrder({ ...request, workOrderId: 'wo-old' });
    expect(first.outcome).toBe('registered');
    const runId = 'run-01JB0000000000000000000001';
    const created = await runtime.conductor.laneRunRepository.create({
      version: 1,
      runId,
      workOrderId: 'wo-old',
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': null, fix: null, review: null },
      round: 0,
      attemptIds: [],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    } as LaneRunRecord);
    expect(created.outcome).toBe('saved');

    const result = await workOrderCommands.register(
      { ...request, workOrderId: 'wo-new', supersedesWorkOrderId: 'wo-old', retirePredecessor: true },
      runtime,
    );

    expect(result).toMatchObject({ outcome: 'registered', workOrder: { id: 'wo-new' } });
    const entries = await runtime.conductor.laneRunJournal.listForRun(runId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ runId, kind: 'intent' });
    expect(entries[0].key).toContain('stop');
    const old = await runtime.execution.inspectWorkOrder.inspectWorkOrder({ workOrderId: 'wo-old' });
    expect(JSON.stringify(old)).toContain('"state":"stopped"');
  });
});

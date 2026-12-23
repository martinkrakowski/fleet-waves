// The CLI composition hands the seat commit to the fix preparation only when the
// installation's seat policy rotates the fix role.
import { describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import type { AttemptRecord, WorkOrderRecord } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';

const WORK_ORDER_ID = 'wo-fix-rotation';
const NOW = '2026-10-15T10:00:00.000Z';
const FIX_SEATS = [{ id: 'fix-a', model: 'acme/model-a', tool: 'opencode' }];

function installationRotating(rotate: readonly string[]): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    seats: [{ id: 'fix-a', tool: 'opencode', model: 'acme/model-a', roles: ['implementer'], costClass: 'paid' }],
    chains: { implementer: [{ seatId: 'fix-a' }], fix: [{ seatId: 'fix-a' }] },
    policy: { seats: { rotate } },
  } as unknown as FleetInstallation;
}

async function prepareFirstFix(rotate: readonly string[]) {
  const { execution } = createFleetCliRuntime({ installation: installationRotating(rotate) });
  const workOrder: WorkOrderRecord = {
    id: WORK_ORDER_ID,
    projectId: 'proj-fix-rotation',
    taskId: 'task-fix-rotation',
    laneId: 'lane-fix-rotation',
    repository: 'github.com/org/repo',
    state: 'implementing',
    revision: 1,
    baseCommit: 'abc123',
    ownedPaths: ['src/'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
  const prior: AttemptRecord = {
    id: 'attempt-0',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-0',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: { version: 1, 'first-pass': FIX_SEATS, fix: FIX_SEATS, review: [] },
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
  await execution.workOrderRepository.saveWorkOrder(workOrder);
  await execution.attemptRepository.saveAttempt(prior);
  return execution.prepareFixAttempt.prepareFixAttempt({
    fixAttemptId: 'attempt-1',
    workOrderId: WORK_ORDER_ID,
    priorAttemptId: 'attempt-0',
    numberedFixes: ['fix the gate findings'],
  });
}

describe('fix seat rotation wiring', () => {
  it('the CLI wires the ticket commit only when fix seats rotate', async () => {
    const rotating = await prepareFirstFix(['fix']);
    const still = await prepareFirstFix(['first-pass']);

    expect(rotating).toMatchObject({ outcome: 'prepared' });
    expect(still).toMatchObject({ outcome: 'prepared' });
    expect(rotating.outcome === 'prepared' && rotating.attempt.seatSelection).toMatchObject({
      seatId: 'fix-a',
      availableCount: 1,
    });
    expect(rotating.outcome === 'prepared' && rotating.attempt.seatSelection).toHaveProperty('ticket');
    expect(still.outcome === 'prepared' && still.attempt.seatSelection).not.toHaveProperty('ticket');
  });
});

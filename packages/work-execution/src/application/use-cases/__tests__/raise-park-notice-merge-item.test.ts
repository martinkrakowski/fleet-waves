import { describe, expect, it, vi } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import { LaneRunParkNoticeAdapter } from '../../../infrastructure/adapters/LaneRunParkNoticeAdapter.adapter.js';
import { raiseParkNotice } from '../advance-lane-run/step-context.js';

const NOW = '2026-12-05T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const WORK_ORDER_ID = 'wo-example-1';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: [],
  prNumber: 12,
  parked: { reason: 'owner-merge', qualifier: null, parkedFrom: 'merging', questionId: null },
  parkCount: 1,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  schemaVersion: 1,
} as const;

function runRecord(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function workOrderRecord(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-feature',
    repository: 'example-org/example-repo',
    baseCommit: 'b'.repeat(40),
    ownedPaths: ['src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

interface RaiseFixture {
  readonly attention: ReturnType<typeof vi.fn>;
  readonly ownerItem: ReturnType<typeof vi.fn>;
  readonly raise: (
    reason: Parameters<typeof raiseParkNotice>[2],
    record?: LaneRunRecord,
    workOrder?: WorkOrderRecord | null | 'throw',
  ) => Promise<void>;
}

function fixture(): RaiseFixture {
  const attention = vi.fn(async () => ({ outcome: 'raised' }));
  const ownerItem = vi.fn(async () => ({ outcome: 'recorded' }));
  const adapter = new LaneRunParkNoticeAdapter({
    recordAttentionItem: attention,
    recordOwnerItem: ownerItem,
    askOwnerQuestion: async () => ({ outcome: 'refused', reason: 'unreadable' }),
  });
  return {
    attention,
    ownerItem,
    raise: async (reason, record = runRecord(), workOrder = workOrderRecord()) => {
      const ctx = {
        deps: {
          parkNotice: adapter,
          workOrderRepo: {
            findWorkOrderById: async () => {
              if (workOrder === 'throw') {
                throw new Error('work order store unavailable');
              }
              return workOrder;
            },
          },
        },
      } as unknown as Parameters<typeof raiseParkNotice>[0];
      await raiseParkNotice(ctx, record, reason, null, { runId: RUN_ID, nowIso: NOW } as never);
    },
  };
}

describe('raiseParkNotice merge owner item', () => {
  it('opens a merge owner item for an owner-merge park with a pull request and a plan ref', async () => {
    const f = fixture();
    await f.raise(
      'owner-merge',
      runRecord(),
      workOrderRecord({ planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: 'lane-1' } }),
    );

    expect(f.ownerItem).toHaveBeenCalledTimes(1);
    const [body, actor] = f.ownerItem.mock.calls[0] as [Record<string, unknown>, string];
    expect(actor).toBe('conductor');
    expect(body).toMatchObject({
      projectId: 'proj-1',
      kind: 'merge',
      refs: [
        { kind: 'pr', repository: 'example-org/example-repo', number: 12 },
        { kind: 'run', id: RUN_ID },
        { kind: 'work-order', id: WORK_ORDER_ID },
      ],
      blocks: [{ kind: 'lane', ref: 'plan-1/lane-1' }],
    });
    expect([...(body.subject as string)].length).toBeLessThanOrEqual(120);
  });

  it('falls back to the work order lane and a work-order block when there is no plan ref', async () => {
    const captured: LaneRunParkRequest[] = [];
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      askOwnerQuestion: async () => ({ outcome: 'refused', reason: 'unreadable' }),
    });
    const ctx = {
      deps: {
        parkNotice: {
          recordParkAttention: async (request: LaneRunParkRequest) => {
            captured.push(request);
            return adapter.recordParkAttention(request);
          },
          askParkQuestion: async (request: LaneRunParkRequest) => adapter.askParkQuestion(request),
        },
        workOrderRepo: { findWorkOrderById: async () => workOrderRecord() },
      },
    } as unknown as Parameters<typeof raiseParkNotice>[0];

    await raiseParkNotice(ctx, runRecord(), 'owner-merge', null, { runId: RUN_ID, nowIso: NOW } as never);
    expect(captured[0]?.mergeItem).toEqual({
      repository: 'example-org/example-repo',
      number: 12,
      laneId: 'lane-feature',
      planId: null,
    });

    const f = fixture();
    await f.raise('owner-merge');
    const [body] = f.ownerItem.mock.calls[0] as [Record<string, unknown>];
    expect(body.blocks).toEqual([{ kind: 'work-order', ref: WORK_ORDER_ID }]);
  });

  it('opens no item without a pull request number, a readable repository or for another reason', async () => {
    const noPr = fixture();
    await noPr.raise('owner-merge', runRecord({ prNumber: null }));
    expect(noPr.attention).toHaveBeenCalledTimes(1);
    expect(noPr.ownerItem).not.toHaveBeenCalled();

    const badRepository = fixture();
    await badRepository.raise('owner-merge', runRecord(), workOrderRecord({ repository: 'not a coordinate' }));
    expect(badRepository.attention).toHaveBeenCalledTimes(1);
    expect(badRepository.ownerItem).not.toHaveBeenCalled();

    const otherReason = fixture();
    await otherReason.raise('one-way-door');
    expect(otherReason.attention).toHaveBeenCalledTimes(1);
    expect(otherReason.ownerItem).not.toHaveBeenCalled();

    // Each of the three differs from this park in exactly one fact, and this one opens the item.
    const complete = fixture();
    await complete.raise('owner-merge');
    expect(complete.ownerItem).toHaveBeenCalledTimes(1);
  });

  it('raises nothing when the work order cannot be read', async () => {
    const missing = fixture();
    await missing.raise('owner-merge', runRecord(), null);
    expect(missing.attention).not.toHaveBeenCalled();
    expect(missing.ownerItem).not.toHaveBeenCalled();

    const throwing = fixture();
    await throwing.raise('owner-merge', runRecord(), 'throw');
    expect(throwing.attention).not.toHaveBeenCalled();
    expect(throwing.ownerItem).not.toHaveBeenCalled();

    const readable = fixture();
    await readable.raise('owner-merge', runRecord(), workOrderRecord());
    expect(readable.attention).toHaveBeenCalledTimes(1);
    expect(readable.ownerItem).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../execution-records.js';
import { classifyHeldSupersession } from '../held-work-order.js';

const HELD_AT = '2026-11-07T10:00:00.000Z';
const held = { workOrderId: 'wo-b', heldAtIso: HELD_AT, projectId: 'p', laneId: 'l' };
function order(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo-x', projectId: 'p', taskId: 't', laneId: 'l', repository: 'r', baseCommit: 'c', ownedPaths: [], policyRevision: 'v',
    prerequisiteWorkOrderIds: [], state: 'approved', revision: 1,
    createdAtIso: '2026-11-07T09:00:00.000Z', updatedAtIso: '2026-11-07T09:00:00.000Z', ...overrides,
  };
}

describe('classifyHeldSupersession', () => {
  it('is none for no orders, equal times, earlier merges, other lanes, projects and the order itself', () => {
    expect(classifyHeldSupersession(held, [])).toBe('none');
    expect(classifyHeldSupersession(held, [
      order({ createdAtIso: HELD_AT, updatedAtIso: HELD_AT, state: 'merged' }),
      order({ id: 'wo-y', state: 'merged' }),
      order({ id: 'wo-z', laneId: 'other', createdAtIso: '2026-11-07T11:00:00.000Z' }),
      order({ id: 'wo-w', projectId: 'other', createdAtIso: '2026-11-07T11:00:00.000Z' }),
      order({ id: 'wo-b', createdAtIso: '2026-11-07T11:00:00.000Z' }),
    ])).toBe('none');
  });
  it('names a merge after the hold and a newer order, comparing times and never ids', () => {
    expect(classifyHeldSupersession(held, [order({ id: 'wo-zzzz', state: 'merged', updatedAtIso: '2026-11-07T10:00:00.001Z' })])).toBe('lane-merged-since-hold');
    expect(classifyHeldSupersession(held, [order({ id: 'wo-a0', state: 'stopped', createdAtIso: '2026-11-07T10:00:00.001Z' })])).toBe('newer-lane-order');
  });
  it('answers unknown for an unreadable time or hold time, unless another order proves the lane moved on', () => {
    expect(classifyHeldSupersession(held, [order({ createdAtIso: 'x' })])).toBe('unknown');
    expect(classifyHeldSupersession({ ...held, heldAtIso: 'x' }, [])).toBe('unknown');
    expect(classifyHeldSupersession({ ...held, laneId: 1 }, [])).toBe('unknown');
    expect(classifyHeldSupersession(held, [null as never])).toBe('unknown');
    expect(classifyHeldSupersession(held, [order({ updatedAtIso: 'x' }), order({ id: 'wo-n', createdAtIso: '2026-11-07T11:00:00.000Z' })])).toBe('newer-lane-order');
  });
  it('supersedes by a later held request of the lane; ties pick the later id; other lanes and unreadable times behave', () => {
    const h = (id: string, at: unknown, lane = 'l') => ({ workOrderId: id, heldAtIso: at, projectId: 'p', laneId: lane });
    expect(classifyHeldSupersession(held, [], [h('wo-n', '2026-11-07T10:00:00.001Z')])).toBe('newer-held-request');
    expect(classifyHeldSupersession(held, [], [h('wo-n', '2026-11-07T09:00:00.000Z'), h('wo-o', HELD_AT, 'other'), h('wo-b', '2026-11-07T11:00:00.000Z')])).toBe('none');
    expect(classifyHeldSupersession(held, [], [h('wo-c', HELD_AT)])).toBe('newer-held-request');
    expect(classifyHeldSupersession(held, [], [h('wo-a', HELD_AT)])).toBe('none');
    expect(classifyHeldSupersession({ ...held, workOrderId: 'wo-c' }, [], [h('wo-b', HELD_AT)])).toBe('none');
    expect(classifyHeldSupersession(held, [], [h('wo-n', 'x')])).toBe('unknown');
    expect(classifyHeldSupersession(held, [], [h('wo-n', 'x'), h('wo-m', '2026-11-07T11:00:00.000Z')])).toBe('newer-held-request');
  });
  it('keeps the request held when an order of the project, or a held request, has no readable lane', () => {
    expect(classifyHeldSupersession(held, [order({ laneId: undefined as never })])).toBe('unknown');
    expect(classifyHeldSupersession(held, [order({ laneId: 7 as never, projectId: 'other' })])).toBe('none');
    expect(classifyHeldSupersession(held, [], [{ workOrderId: 'wo-n', heldAtIso: HELD_AT, projectId: 'p', laneId: null }])).toBe('unknown');
  });
});

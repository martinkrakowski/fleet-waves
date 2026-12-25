import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../execution-records.js';
import { decideWaitingStart, MAX_WAITING_START_ORDERS } from '../waiting-start.js';

const EARLIER = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';

function order(id: string, over: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id,
    projectId: 'project-a',
    taskId: 'task-' + id,
    laneId: 'lane-' + id,
    repository: 'owner/repo',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['src/' + id + '.ts'],
    policyRevision: 'policy-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: EARLIER,
    updatedAtIso: EARLIER,
    ...over,
  };
}

const dependent = order('wo-b', { prerequisiteWorkOrderIds: ['wo-a'] });
const merged = order('wo-a', { state: 'merged' });

// Rest arguments, so that an explicit `undefined` is passed through rather than replaced by a default.
function decide(orders: unknown, ...rest: [runs?: unknown, id?: unknown]) {
  const runs = rest.length > 0 ? rest[0] : [];
  const id = rest.length > 1 ? rest[1] : 'wo-b';
  return decideWaitingStart(id, orders, runs, types.isProxy);
}

const UNREADABLE = { kind: 'wait', code: 'unreadable' };

describe('decideWaitingStart', () => {
  it('promotes an approved order whose prerequisites all merged', () => {
    const second = order('wo-c', { state: 'merged' });
    const both = order('wo-b', { prerequisiteWorkOrderIds: ['wo-a', 'wo-c'] });
    expect(decide([merged, second, both], ['wo-a'])).toEqual({ kind: 'promote' });
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
  });

  it('waits while a prerequisite is live', () => {
    const live = { kind: 'wait', code: 'prerequisite-live' };
    expect(decide([order('wo-a', { state: 'reviewing' }), dependent])).toEqual(live);
    const stopped = order('wo-a', { state: 'stopped' });
    const successor = order('wo-a2', { supersedesWorkOrderId: 'wo-a' });
    expect(decide([stopped, successor, dependent])).toEqual(live);
  });

  it('waits for an order that is not registered', () => {
    expect(decide([merged])).toEqual({ kind: 'wait', code: 'not-registered' });
    expect(decide([])).toEqual({ kind: 'wait', code: 'not-registered' });
  });

  it('waits for a known order state that is not approved', () => {
    expect(decide([order('wo-b', { state: 'prepared' })])).toEqual({ kind: 'wait', code: 'not-approved' });
  });

  it('waits on an unknown order state', () => {
    const odd = 'paused' as WorkOrderRecord['state'];
    const unknown = { kind: 'wait', code: 'unknown-state' };
    expect(decide([order('wo-b', { state: odd })])).toEqual(unknown);
    expect(decide([order('wo-a', { state: odd }), dependent])).toEqual(unknown);
  });

  it('drops a stopped order', () => {
    const terminal = { kind: 'drop', code: 'order-terminal' };
    expect(decide([order('wo-b', { state: 'stopped' })])).toEqual(terminal);
    expect(decide([order('wo-b', { state: 'merged' })], ['wo-b'])).toEqual(terminal);
  });

  it('drops an order that already has a run', () => {
    expect(decide([order('wo-b')], ['wo-b'])).toEqual({ kind: 'drop', code: 'has-run' });
  });

  it('drops an order with a newer order for the same project and lane', () => {
    const newer = order('wo-n', { laneId: 'lane-wo-b', createdAtIso: LATER });
    expect(decide([order('wo-b'), newer])).toEqual({ kind: 'drop', code: 'superseded' });
  });

  it('breaks a tie between same-lane orders with equal creation times by id', () => {
    const smaller = order('wo-a', { laneId: 'lane-shared' });
    const greater = order('wo-b', { laneId: 'lane-shared' });

    expect(decide([smaller, greater], [], 'wo-a')).toEqual({ kind: 'drop', code: 'superseded' });
    expect(decide([smaller, greater], [], 'wo-b')).toEqual({ kind: 'promote' });
  });

  it('breaks a tie across equivalent ISO timestamps with different offsets', () => {
    const utc = order('wo-a', {
      laneId: 'lane-shared',
      createdAtIso: '2026-12-01T10:00:00.000Z',
    });
    const offset = order('wo-b', {
      laneId: 'lane-shared',
      createdAtIso: '2026-12-01T12:00:00.000+02:00',
    });

    expect(decide([utc, offset], [], 'wo-a')).toEqual({ kind: 'drop', code: 'superseded' });
    expect(decide([utc, offset], [], 'wo-b')).toEqual({ kind: 'promote' });
  });

  it('does not let an older order with a greater id supersede a newer one', () => {
    const older = order('wo-z', { laneId: 'lane-shared', createdAtIso: EARLIER });
    const newer = order('wo-a', { laneId: 'lane-shared', createdAtIso: LATER });

    expect(decide([older, newer], [], 'wo-z')).toEqual({ kind: 'drop', code: 'superseded' });
    expect(decide([older, newer], [], 'wo-a')).toEqual({ kind: 'promote' });
  });

  it('ignores equal-timestamp orders with a greater id in another lane or another project', () => {
    const target = order('wo-a', { laneId: 'lane-shared' });
    const otherLane = order('wo-z', { laneId: 'lane-other' });
    const otherProject = order('wo-y', { laneId: 'lane-shared', projectId: 'project-b' });

    expect(decide([target, otherLane, otherProject], [], 'wo-a')).toEqual({ kind: 'promote' });
  });

  it('keeps an order when the other order is older, in another lane or in another project', () => {
    const older = order('wo-o', { laneId: 'lane-wo-b', createdAtIso: '2026-11-01T10:00:00.000Z' });
    const otherLane = order('wo-l', { createdAtIso: LATER });
    const otherProject = order('wo-p', { laneId: 'lane-wo-b', projectId: 'project-b', createdAtIso: LATER });
    expect(decide([order('wo-b'), older, otherLane, otherProject])).toEqual({ kind: 'promote' });
  });

  it('drops an order with a dead prerequisite', () => {
    const dead = { kind: 'drop', code: 'dead-prerequisite' };
    expect(decide([order('wo-a', { state: 'stopped' }), dependent])).toEqual(dead);
    expect(decide([dependent])).toEqual(dead);
  });

  it('accepts a record with a plan reference', () => {
    const planned = order('wo-b', { planRef: { projectId: 'project-a', planId: 'plan-1', laneId: 'L1' } });
    const result = decide([planned]);
    expect(result).toEqual({ kind: 'promote' });
  });

  it('never promotes on unreadable input', () => {
    const inputs: unknown[] = [null, undefined, 7, 'orders', {}, { length: 1, 0: order('wo-b') }, new Set()];
    for (const orders of inputs) {
      expect(decide(orders)).toEqual(UNREADABLE);
    }
    for (const runs of [null, undefined, 7, 'wo-b', new Set(['wo-b']), [7], ['']]) {
      expect(decide([order('wo-b')], runs)).toEqual(UNREADABLE);
    }
    for (const id of [null, undefined, 7, '']) {
      expect(decide([order('wo-b')], [], id)).toEqual(UNREADABLE);
    }
  });

  it('refuses an order with empty owned paths', () => {
    expect(decide([order('wo-b', { ownedPaths: [] })])).toEqual(UNREADABLE);
  });

  it.each([
    ['owned path that is not a string', { ownedPaths: [7] }],
    ['empty owned path', { ownedPaths: [''] }],
    ['prerequisite list that is not a list', { prerequisiteWorkOrderIds: 'wo-a' }],
    ['prerequisite id that is not a string', { prerequisiteWorkOrderIds: [7] }],
    ['missing lane id', { laneId: '' }],
    ['missing task id', { taskId: 7 }],
    ['unparseable creation time', { createdAtIso: 'soon' }],
    ['unparseable update time', { updatedAtIso: 7 }],
    ['missing repository', { repository: '' }],
    ['state that is not a string', { state: 7 }],
  ])('refuses a record with %s', (_label, over) => {
    expect(decide([{ ...order('wo-b'), ...over }])).toEqual(UNREADABLE);
  });

  it('refuses a record that is not a plain object', () => {
    for (const record of [null, 7, 'wo-b', []]) {
      expect(decide([order('wo-b'), record])).toEqual(UNREADABLE);
    }
  });

  it('refuses two records with the same id', () => {
    expect(decide([order('wo-b'), order('wo-b', { state: 'stopped' })])).toEqual(UNREADABLE);
  });

  it('refuses an array with a hole', () => {
    const holed = new Array<unknown>(2);
    holed[0] = order('wo-b');
    expect(decide(holed)).toEqual(UNREADABLE);
  });

  it('refuses an accessor without reading it', () => {
    let reads = 0;
    const record = Object.defineProperty({ ...order('wo-b') }, 'state', {
      enumerable: true,
      get: () => {
        reads += 1;
        return 'approved';
      },
    });
    expect(decide([record])).toEqual(UNREADABLE);
    expect(reads).toBe(0);
  });

  it('refuses a proxy without running a trap', () => {
    let traps = 0;
    const handler = {
      get: () => {
        traps += 1;
        return undefined;
      },
    };
    expect(decide(new Proxy([order('wo-b')], handler))).toEqual(UNREADABLE);
    expect(decide([order('wo-b')], new Proxy([], handler))).toEqual(UNREADABLE);
    expect(traps).toBe(0);
  });

  it('refuses a prototype key on a record', () => {
    const polluted = JSON.parse(JSON.stringify(order('wo-b')).replace('{', '{"__proto__":{"state":"approved"},'));
    delete polluted.state;
    expect(decide([polluted])).toEqual(UNREADABLE);
  });

  it('refuses a list above the size cap', () => {
    const many = Array.from({ length: MAX_WAITING_START_ORDERS + 1 }, (_unused, index) => order('wo-' + index));
    expect(decide(many, [], 'wo-0')).toEqual(UNREADABLE);
    expect(decide(many.slice(1), [], 'wo-1')).toEqual({ kind: 'promote' });
  });

  it('refuses a missing proxy detector', () => {
    expect(decideWaitingStart('wo-b', [order('wo-b')], [], undefined as never)).toEqual(UNREADABLE);
  });
});

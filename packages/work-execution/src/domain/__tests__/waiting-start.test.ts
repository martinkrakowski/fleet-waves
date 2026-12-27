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

/**
 * Every hostile input below answers with the typed `unreadable` wait and never throws a named
 * error: the decision reads untrusted input only through the plain-data snapshot.
 */
function refusesUnreadably(workOrderId: unknown, orders: unknown, runs: unknown): void {
  expect(() => decide(orders, runs, workOrderId)).not.toThrow();
  expect(decide(orders, runs, workOrderId)).toEqual(UNREADABLE);
}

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

  it('refuses an order with empty owned paths', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    expect(decide([order('wo-b', { ownedPaths: [] })])).toEqual(UNREADABLE);
  });

  it('refuses unzoned, date-only and calendar-invalid timestamps', () => {
    // The same order with a zoned, calendar-valid timestamp promotes, so this test cannot pass on a
    // constant answer.
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    const unreadable = [
      '2026-12-01T10:00:00',
      '2026-12-01T10:00:00.000',
      '2026-12-01',
      '2026-02-31T00:00:00Z',
    ];
    for (const value of unreadable) {
      expect(decide([order('wo-b', { createdAtIso: value })])).toEqual(UNREADABLE);
      expect(decide([order('wo-b', { updatedAtIso: value })])).toEqual(UNREADABLE);
    }
    // A zoned timestamp with another offset is still a zoned timestamp.
    expect(decide([order('wo-b', { createdAtIso: '2026-12-01T12:00:00.000+02:00' })])).toEqual({
      kind: 'promote',
    });
  });

  it('refuses whitespace-only and control-character identifiers', () => {
    // The same order with plain identifiers promotes, so this test cannot pass on a constant answer.
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    const bell = String.fromCharCode(7);
    const nul = String.fromCharCode(0);
    const del = String.fromCharCode(127);
    const unreadable = ['   ', 'wo' + bell + 'b', 'wo' + nul + 'b', 'wo' + del + 'b'];
    for (const id of unreadable) {
      expect(decide([order('wo-b')], [], id)).toEqual(UNREADABLE);
      expect(decide([order('wo-b')], [id])).toEqual(UNREADABLE);
      expect(decide([order('wo-b', { laneId: id })])).toEqual(UNREADABLE);
      expect(decide([order('wo-b', { taskId: id })])).toEqual(UNREADABLE);
      expect(decide([order('wo-b', { ownedPaths: [id] })])).toEqual(UNREADABLE);
      expect(decide([order('wo-b', { prerequisiteWorkOrderIds: [id] })])).toEqual(UNREADABLE);
    }
  });

  it.each([
    ['owned path that is not a string', { ownedPaths: [7] }],
    ['empty owned path', { ownedPaths: [''] }],
    ['prerequisite list that is not a list', { prerequisiteWorkOrderIds: 'wo-a' }],
    ['prerequisite id that is not a string', { prerequisiteWorkOrderIds: [7] }],
    ['missing lane id', { laneId: '' }],
    ['task id that is not a string', { taskId: 7 }],
    ['unparseable creation time', { createdAtIso: 'soon' }],
    ['update time that is not a string', { updatedAtIso: 7 }],
    ['missing repository', { repository: '' }],
    ['state that is not a string', { state: 7 }],
  ])('refuses a record with %s', (_label, over) => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    expect(decide([{ ...order('wo-b'), ...over }])).toEqual(UNREADABLE);
  });

  it('refuses a record that is not a plain object', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    for (const record of [null, 7, 'wo-b', []]) {
      expect(decide([order('wo-b'), record])).toEqual(UNREADABLE);
    }
  });

  it('refuses two records with the same id', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    expect(decide([order('wo-b'), order('wo-b', { state: 'stopped' })])).toEqual(UNREADABLE);
  });
});

describe('decideWaitingStart on hostile input', () => {
  it('refuses null and undefined input with a typed unreadable wait', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    refusesUnreadably('wo-b', null, []);
    refusesUnreadably('wo-b', undefined, []);
    refusesUnreadably(null, [order('wo-b')], []);
    refusesUnreadably(undefined, [order('wo-b')], []);
    refusesUnreadably('wo-b', [order('wo-b')], null);
    refusesUnreadably('wo-b', [order('wo-b')], undefined);
  });

  it('refuses a non-iterable where an array is declared', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    for (const value of [7, 'wo-b', {}, new Set(['wo-b'])]) {
      refusesUnreadably('wo-b', value, []);
      refusesUnreadably('wo-b', [order('wo-b')], value);
    }
  });

  it('refuses an array hole, in the list and inside an array field', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    const holed = new Array<unknown>(2);
    holed[0] = order('wo-b');
    refusesUnreadably('wo-b', holed, []);
    const holedPaths = new Array<string>(1);
    refusesUnreadably('wo-b', [order('wo-b', { ownedPaths: holedPaths })], []);
  });

  it('refuses a wrong primitive type in either direction', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    // A number where a string is declared, in a record field and in a list of ids.
    refusesUnreadably('wo-b', [{ ...order('wo-b'), laneId: 7 }], []);
    refusesUnreadably('wo-b', [{ ...order('wo-b'), taskId: 7 }], []);
    refusesUnreadably('wo-b', [order('wo-b')], [7]);
    refusesUnreadably(7, [order('wo-b')], []);
    // A string where a number is declared.
    refusesUnreadably('wo-b', [{ ...order('wo-b'), revision: '1' }], []);
    refusesUnreadably('wo-b', [{ ...order('wo-b'), createdAtIso: 7 }], []);
    // An empty string where a text is declared.
    refusesUnreadably('', [order('wo-b')], []);
    refusesUnreadably('wo-b', [order('wo-b')], ['']);
  });

  it('refuses an accessor without reading it', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    let reads = 0;
    const record = Object.defineProperty({ ...order('wo-b') }, 'state', {
      enumerable: true,
      get: () => {
        reads += 1;
        return 'approved';
      },
    });
    refusesUnreadably('wo-b', [record], []);
    expect(reads).toBe(0);
  });

  it('refuses a throwing getter without invoking it', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    let reads = 0;
    const record = Object.defineProperty({ ...order('wo-b') }, 'laneId', {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error('the getter must never run');
      },
    });
    refusesUnreadably('wo-b', [record], []);
    expect(reads).toBe(0);
  });

  it('refuses a proxy without running a trap', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    let traps = 0;
    const handler = {
      get: () => {
        traps += 1;
        return undefined;
      },
    };
    refusesUnreadably('wo-b', new Proxy([order('wo-b')], handler), []);
    refusesUnreadably('wo-b', [order('wo-b')], new Proxy([], handler));
    expect(traps).toBe(0);
  });

  it('refuses an array-like with a lying or enormous length without walking it', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    let reads = 0;
    // An array-like that claims two items and holds one is not an array at all.
    refusesUnreadably('wo-b', { length: 2, 0: order('wo-b') }, []);
    // An array-like whose item is an accessor is refused without reading the item.
    const lying = {
      length: 1_000_000,
      get 0() {
        reads += 1;
        return order('wo-b');
      },
    };
    refusesUnreadably('wo-b', lying, []);
    expect(reads).toBe(0);
    // An array above the size cap is refused before any index is walked.
    const enormous = new Array<unknown>(1_000_000_000);
    Object.defineProperty(enormous, 0, {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return order('wo-b');
      },
    });
    refusesUnreadably('wo-b', enormous, []);
    expect(reads).toBe(0);
  });

  it('refuses a record whose prototype-polluting key carries the state', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const record: Record<string, unknown> = { ...order('wo-b') };
      Reflect.deleteProperty(record, 'state');
      Object.defineProperty(record, key, {
        value: { state: 'approved' },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      // The polluting key never supplies the state, so the record stays unreadable.
      refusesUnreadably('wo-b', [record], []);
    }
  });

  it('refuses a list above the size cap', () => {
    const many = Array.from({ length: MAX_WAITING_START_ORDERS + 1 }, (_unused, index) => order('wo-' + index));
    expect(decide(many, [], 'wo-0')).toEqual(UNREADABLE);
    expect(decide(many.slice(1), [], 'wo-1')).toEqual({ kind: 'promote' });
  });

  it('refuses a missing proxy detector', () => {
    expect(decide([order('wo-b')])).toEqual({ kind: 'promote' });
    expect(decideWaitingStart('wo-b', [order('wo-b')], [], undefined as never)).toEqual(UNREADABLE);
  });
});

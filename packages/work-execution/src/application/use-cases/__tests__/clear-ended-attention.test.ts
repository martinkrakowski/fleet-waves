/**
 * Tests for the ended-subject compaction helper: it is off by default, it
 * clears only the open items whose attempt, slot or work order has ended, and
 * it never offers an item of another kind to the planner. The fakes are
 * object literals; nothing here touches a store, a forge or the network.
 */
import { describe, expect, it } from 'vitest';

import type { AttentionItemRecord, AttentionItemSubjectKind } from '@fleet/operator-coordination';

import { clearEndedAttentionItems, ENDED_ATTENTION_COMPACTION_KINDS } from '../clear-ended-attention.js';
import type { ClearEndedAttentionDeps } from '../clear-ended-attention.js';

type StoreName = 'items' | 'attempts' | 'reservations' | 'work-orders';
type StoreRead<T> = { readonly ok: true; readonly items: readonly T[] } | { readonly ok: false };

interface HarnessOptions {
  readonly items?: readonly AttentionItemRecord[];
  readonly attempts?: readonly { readonly attemptId: string; readonly ended: boolean }[];
  readonly reservations?: readonly {
    readonly reservationId: string;
    readonly released: boolean;
    readonly attemptId?: string | null;
  }[];
  readonly workOrders?: readonly { readonly workOrderId: string; readonly ended: boolean }[];
  /** The stores that answer a refusal instead of their rows. */
  readonly unreadable?: readonly StoreName[];
  /** The store whose read throws instead of answering. */
  readonly failing?: StoreName;
}

interface Harness {
  readonly deps: ClearEndedAttentionDeps;
  readonly cleared: AttentionItemRecord[];
  readonly reads: string[];
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const cleared: AttentionItemRecord[] = [];
  const reads: string[] = [];

  function reader<T>(name: StoreName, rows: readonly T[]): () => Promise<StoreRead<T>> {
    return async () => {
      reads.push(name);
      if (options.failing === name) {
        throw new Error(`the ${name} store is unreadable`);
      }
      if (options.unreadable?.includes(name)) {
        return { ok: false };
      }
      return { ok: true, items: rows };
    };
  }

  const deps: ClearEndedAttentionDeps = {
    readOpenAttentionItems: reader('items', options.items ?? []),
    readAttemptStates: reader('attempts', options.attempts ?? []),
    readReservationStates: reader('reservations', options.reservations ?? []),
    readWorkOrderStates: reader('work-orders', options.workOrders ?? []),
    clearItem: async (item: AttentionItemRecord): Promise<'cleared' | 'unchanged' | 'failed'> => {
      cleared.push(item);
      return 'cleared';
    },
  };

  return { deps, cleared, reads };
}

function item(
  itemId: string,
  kind: string,
  subjectKind: AttentionItemSubjectKind,
  ref: string,
): AttentionItemRecord {
  return {
    itemId,
    projectId: 'example-project',
    kind,
    subject: { kind: subjectKind, ref },
    workOrderId: null,
    summary: 'a sample attention item',
    state: 'open',
    raisedBy: 'test',
    firstRaisedAtIso: '2026-11-01T00:00:00.000Z',
    lastRaisedAtIso: '2026-11-01T00:00:00.000Z',
    raisedCount: 1,
    clearance: null,
  };
}

function attempt(attemptId: string, ended = true) {
  return { attemptId, ended };
}

function slot(reservationId: string, released: boolean, attemptId?: string) {
  return { reservationId, released, attemptId };
}

function workOrder(workOrderId: string, ended = true) {
  return { workOrderId, ended };
}

/** The shape of a finished pass, so every test states only what it expects. */
function completed(cleared: number, unreadableStores: readonly string[] = []) {
  return { outcome: 'completed', cleared, unchanged: 0, failed: 0, unreadableStores };
}

function clearedItemIds(items: readonly AttentionItemRecord[]): readonly string[] {
  return items.map((entry) => entry.itemId);
}

describe('clearEndedAttentionItems', () => {
  it('returns disabled without reading any store when clearEndedAttentionItems is off', async () => {
    const harness = makeHarness({
      items: [item('att-1', 'dead-attempt', 'attempt', 'attempt-1')],
      attempts: [attempt('attempt-1')],
    });

    expect(await clearEndedAttentionItems(harness.deps, {})).toEqual({ outcome: 'disabled' });
    expect(await clearEndedAttentionItems(harness.deps, { enabled: false })).toEqual({
      outcome: 'disabled',
    });
    expect(harness.reads).toEqual([]);
    expect(harness.cleared).toEqual([]);
  });

  it('clears the 19 ended-subject items while keeping held slots, attempts holding a slot, and other item kinds open', async () => {
    expect(ENDED_ATTENTION_COMPACTION_KINDS).toEqual([
      'crashed-start',
      'dead-attempt',
      'leaked-slot',
      'start-refused',
      'work-order-waiting',
    ]);

    const crashedRefs = Array.from({ length: 14 }, (_, index) => `attempt-crashed-${index + 1}`);
    const deadRefs = ['attempt-dead-1', 'attempt-dead-2', 'attempt-dead-3'];
    const items: AttentionItemRecord[] = [
      ...crashedRefs.map((ref, index) => item(`att-crashed-${index + 1}`, 'crashed-start', 'attempt', ref)),
      ...deadRefs.map((ref, index) => item(`att-dead-${index + 1}`, 'dead-attempt', 'attempt', ref)),
      item('att-leaked-released', 'leaked-slot', 'reservation', 'slot-released'),
      item('att-wo-ended', 'work-order-waiting', 'work-order', 'wo-ended'),
      // A held slot, an ended attempt that still holds one and a work order
      // that has not ended: all of them stay open.
      item('att-leaked-held', 'leaked-slot', 'reservation', 'slot-held'),
      item('att-dead-holding', 'dead-attempt', 'attempt', 'attempt-holding'),
      item('att-wo-active', 'work-order-waiting', 'work-order', 'wo-active'),
      // Other kinds on a subject that does end: never offered to the planner.
      item('att-sign-off', 'auto-merge', 'attempt', 'attempt-dead-1'),
      item('att-merge-notice', 'auto-merge', 'work-order', 'wo-ended'),
    ];

    const harness = makeHarness({
      items,
      attempts: [...deadRefs.map((id) => attempt(id)), attempt('attempt-holding')],
      reservations: [
        ...crashedRefs.map((ref, index) => slot(`slot-crashed-${index + 1}`, true, ref)),
        slot('slot-released', true, 'attempt-dead-1'),
        slot('slot-held', false, 'attempt-untracked'),
        slot('slot-holding', false, 'attempt-holding'),
      ],
      workOrders: [workOrder('wo-ended'), workOrder('wo-active', false)],
    });

    const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

    expect(result).toEqual(completed(19));
    expect(clearedItemIds(harness.cleared)).toEqual([
      ...crashedRefs.map((_, index) => `att-crashed-${index + 1}`),
      ...deadRefs.map((_, index) => `att-dead-${index + 1}`),
      'att-leaked-released',
      'att-wo-ended',
    ]);
  });

  it('omits empty or unreadable ref lists instead of passing undefined and clears nothing from unreadable stores', async () => {
    const items: AttentionItemRecord[] = [
      item('att-dead', 'dead-attempt', 'attempt', 'attempt-1'),
      item('att-leaked', 'leaked-slot', 'reservation', 'slot-1'),
      item('att-wo', 'work-order-waiting', 'work-order', 'wo-1'),
    ];
    const stores = {
      attempts: [attempt('attempt-1')],
      reservations: [slot('slot-1', true, 'attempt-1')],
      workOrders: [workOrder('wo-1')],
    };

    // An unreadable attention store clears nothing at all.
    const unreadableAttention = makeHarness({ items, failing: 'items' });
    expect(await clearEndedAttentionItems(unreadableAttention.deps, { enabled: true })).toEqual({
      outcome: 'unreadable',
      store: 'attention',
    });
    expect(unreadableAttention.cleared).toEqual([]);
    expect(unreadableAttention.reads).toEqual(['items']);

    // Each other store in turn: its list is left out, its items stay open and
    // the store is named in the result.
    const expectations = [
      { store: 'attempts', cleared: ['att-leaked', 'att-wo'] },
      { store: 'reservations', cleared: ['att-wo'] },
      { store: 'work-orders', cleared: ['att-dead', 'att-leaked'] },
    ] as const;
    for (const expectation of expectations) {
      const harness = makeHarness({
        items,
        attempts: stores.attempts,
        reservations: stores.reservations,
        workOrders: stores.workOrders,
        unreadable: [expectation.store],
      });
      const result = await clearEndedAttentionItems(harness.deps, { enabled: true });
      expect(result).toEqual(completed(expectation.cleared.length, [expectation.store]));
      expect(clearedItemIds(harness.cleared)).toEqual(expectation.cleared);
    }
  });

  it('clears an item although 2000 other attempts, slots and orders have ended', async () => {
    const harness = makeHarness({
      items: [item('att-dead', 'dead-attempt', 'attempt', 'attempt-1')],
      attempts: [
        attempt('attempt-1'),
        ...Array.from({ length: 2000 }, (_, index) => attempt(`attempt-other-${index + 1}`)),
      ],
      reservations: Array.from({ length: 2000 }, (_, index) =>
        slot(`slot-other-${index + 1}`, true, `attempt-other-${index + 1}`),
      ),
      workOrders: Array.from({ length: 2000 }, (_, index) => workOrder(`wo-other-${index + 1}`)),
    });

    const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

    expect(result).toEqual(completed(1));
    expect(clearedItemIds(harness.cleared)).toEqual(['att-dead']);
  });

  it('reports a refused plan instead of a finished pass', async () => {
    const harness = makeHarness({
      items: [
        item('att-dead', 'dead-attempt', 'attempt', 'attempt-1'),
        // A subject ref the planner cannot read: the whole plan is refused.
        item('att-unreadable', 'dead-attempt', 'attempt', 'has space'),
      ],
      attempts: [attempt('attempt-1')],
    });

    expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual({
      outcome: 'plan-refused',
    });
    expect(harness.cleared).toEqual([]);
  });

  it('clears a crashed start without an attempt row only when all its slots are released', async () => {
    const harness = makeHarness({
      items: [
        item('att-crashed-held', 'crashed-start', 'attempt', 'attempt-crashed-held'),
        item('att-crashed-free', 'crashed-start', 'attempt', 'attempt-crashed-free'),
        item('att-crashed-unknown', 'crashed-start', 'attempt', 'attempt-crashed-unknown'),
      ],
      attempts: [],
      reservations: [
        slot('slot-held-1', true, 'attempt-crashed-held'),
        slot('slot-held-2', false, 'attempt-crashed-held'),
        slot('slot-free', true, 'attempt-crashed-free'),
      ],
    });

    const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

    expect(result).toEqual(completed(1));
    expect(clearedItemIds(harness.cleared)).toEqual(['att-crashed-free']);
  });

  it('clears a crashed start without an attempt row without clearing another item on the same attempt', async () => {
    const harness = makeHarness({
      items: [
        item('att-crashed', 'crashed-start', 'attempt', 'attempt-gone'),
        item('att-dead', 'dead-attempt', 'attempt', 'attempt-gone'),
      ],
      attempts: [],
      reservations: [slot('slot-gone', true, 'attempt-gone')],
    });

    const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

    // The crashed start is ended by its released slot; the dead attempt has no
    // row of its own, so it keeps the evidence its own kind gives it.
    expect(result).toEqual(completed(1));
    expect(clearedItemIds(harness.cleared)).toEqual(['att-crashed']);
  });

  it('does not treat a missing attempt row as ended for a dead-attempt item', async () => {
    const harness = makeHarness({
      items: [item('att-dead', 'dead-attempt', 'attempt', 'attempt-gone')],
      attempts: [],
      reservations: [slot('slot-gone', true, 'attempt-gone')],
    });

    const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

    expect(result).toEqual(completed(0));
    expect(harness.cleared).toEqual([]);
  });

  it('refuses malformed store rows instead of reading them as released or throwing', async () => {
    const items = [
      item('att-leaked', 'leaked-slot', 'reservation', 'slot-1'),
      item('att-dead', 'dead-attempt', 'attempt', 'attempt-1'),
    ];
    const malformedRows = [
      [{ reservationId: 'slot-1', released: 'false', attemptId: 'attempt-1' }],
      [null],
    ] as unknown as readonly (readonly {
      reservationId: string;
      released: boolean;
      attemptId?: string;
    }[])[];

    for (const reservations of malformedRows) {
      const harness = makeHarness({
        items,
        attempts: [attempt('attempt-1')],
        reservations,
      });

      const result = await clearEndedAttentionItems(harness.deps, { enabled: true });

      expect(result).toEqual(completed(0, ['reservations']));
      expect(harness.cleared).toEqual([]);
    }
  });

  it('passes the read snapshot so a raise before the clear leaves the newer item open', async () => {
    const original = item('att-dead', 'dead-attempt', 'attempt', 'attempt-1');
    let stored = { ...original };
    const seen: { itemId: string; raisedCount: number; lastRaisedAtIso: string }[] = [];
    const harness = makeHarness({
      items: [original],
      attempts: [attempt('attempt-1')],
    });
    const deps: ClearEndedAttentionDeps = {
      ...harness.deps,
      readWorkOrderStates: async () => {
        const raised = {
          ...stored,
          lastRaisedAtIso: '2026-11-01T00:05:00.000Z',
          raisedCount: 2,
        };
        stored = raised;
        // A store that hands out its live record and raises in place.
        Object.assign(original, raised);
        return { ok: true, items: [] };
      },
      clearItem: async (_item, expected) => {
        seen.push({
          itemId: expected.itemId,
          raisedCount: expected.raisedCount,
          lastRaisedAtIso: expected.lastRaisedAtIso,
        });
        if (
          stored.raisedCount !== expected.raisedCount ||
          stored.lastRaisedAtIso !== expected.lastRaisedAtIso ||
          stored.state !== expected.state
        ) {
          return 'unchanged';
        }
        stored = { ...stored, state: 'cleared' };
        return 'cleared';
      },
    };

    const result = await clearEndedAttentionItems(deps, { enabled: true });

    expect(result).toEqual({
      outcome: 'completed',
      cleared: 0,
      unchanged: 1,
      failed: 0,
      unreadableStores: [],
    });
    expect(seen).toEqual([
      {
        itemId: 'att-dead',
        raisedCount: 1,
        lastRaisedAtIso: '2026-11-01T00:00:00.000Z',
      },
    ]);
    expect(stored.state).toBe('open');
  });

  it('an attempt, a slot or a work order whose rows contradict each other keeps its item open in both row orders', async () => {
    const cases: readonly HarnessOptions[] = [
      {
        items: [item('att-dead', 'dead-attempt', 'attempt', 'attempt-1')],
        attempts: [attempt('attempt-1'), attempt('attempt-1', false)],
      },
      {
        items: [item('att-leaked', 'leaked-slot', 'reservation', 'slot-1')],
        reservations: [slot('slot-1', true, 'attempt-1'), slot('slot-1', false, 'attempt-1')],
      },
      {
        items: [item('att-wo', 'work-order-waiting', 'work-order', 'wo-1')],
        workOrders: [workOrder('wo-1'), workOrder('wo-1', false)],
      },
    ];

    for (const sample of cases) {
      for (const reversed of [false, true]) {
        const harness = makeHarness({
          items: sample.items,
          attempts: reversed ? [...(sample.attempts ?? [])].reverse() : sample.attempts,
          reservations: reversed ? [...(sample.reservations ?? [])].reverse() : sample.reservations,
          workOrders: reversed ? [...(sample.workOrders ?? [])].reverse() : sample.workOrders,
        });

        expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual(completed(0));
        expect(harness.cleared).toEqual([]);
      }
    }
  });

  it('an ended attempt with a contradicting active slot keeps its dead-attempt item open', async () => {
    const items = [item('att-dead', 'dead-attempt', 'attempt', 'attempt-1')];
    const reservationCases: ReadonlyArray<
      HarnessOptions['reservations']
    > = [
      [slot('slot-active', false, 'attempt-1')],
      [slot('slot-1', true, 'attempt-1'), slot('slot-1', false, 'attempt-1')],
      [slot('slot-1', false, 'attempt-1'), slot('slot-1', true, 'attempt-1')],
    ];

    for (const reservations of reservationCases) {
      const harness = makeHarness({
        items,
        attempts: [attempt('attempt-1')],
        reservations,
      });

      expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual(completed(0));
      expect(harness.cleared).toEqual([]);
    }
  });

  it('two equal rows for one ended subject still clear its item', async () => {
    const harness = makeHarness({
      items: [
        item('att-dead', 'dead-attempt', 'attempt', 'attempt-1'),
        item('att-leaked', 'leaked-slot', 'reservation', 'slot-1'),
        item('att-wo', 'work-order-waiting', 'work-order', 'wo-1'),
      ],
      attempts: [attempt('attempt-1'), attempt('attempt-1')],
      reservations: [slot('slot-1', true, 'attempt-1'), slot('slot-1', true, 'attempt-1')],
      workOrders: [workOrder('wo-1'), workOrder('wo-1')],
    });

    expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual(completed(3));
    expect(clearedItemIds(harness.cleared)).toEqual(['att-dead', 'att-leaked', 'att-wo']);
  });

  it('a crashed start keeps its item while a slot it names has contradicting rows', async () => {
    const items = [item('att-crashed', 'crashed-start', 'attempt', 'attempt-crashed')];
    const released = slot('slot-crashed', true, 'attempt-crashed');
    const unreleased = slot('slot-crashed', false);

    for (const reservations of [
      [released, unreleased],
      [unreleased, released],
    ]) {
      const harness = makeHarness({ items, reservations });

      expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual(completed(0));
      expect(harness.cleared).toEqual([]);
    }
  });

  it('each store reader that throws clears nothing from that store and is named in the result', async () => {
    const items: AttentionItemRecord[] = [
      item('att-dead', 'dead-attempt', 'attempt', 'attempt-1'),
      item('att-leaked', 'leaked-slot', 'reservation', 'slot-1'),
      item('att-wo', 'work-order-waiting', 'work-order', 'wo-1'),
    ];
    const stores = {
      attempts: [attempt('attempt-1')],
      reservations: [slot('slot-1', true, 'attempt-1')],
      workOrders: [workOrder('wo-1')],
    };

    const attention = makeHarness({ items, failing: 'items' });
    expect(await clearEndedAttentionItems(attention.deps, { enabled: true })).toEqual({
      outcome: 'unreadable',
      store: 'attention',
    });
    expect(attention.cleared).toEqual([]);

    const expectations = [
      { store: 'attempts', cleared: ['att-leaked', 'att-wo'] },
      { store: 'reservations', cleared: ['att-wo'] },
      { store: 'work-orders', cleared: ['att-dead', 'att-leaked'] },
    ] as const;
    for (const expectation of expectations) {
      const harness = makeHarness({ items, ...stores, failing: expectation.store });
      expect(await clearEndedAttentionItems(harness.deps, { enabled: true })).toEqual(
        completed(expectation.cleared.length, [expectation.store]),
      );
      expect(clearedItemIds(harness.cleared)).toEqual(expectation.cleared);
    }
  });

  it('a clear that throws or answers failed is counted as failed and the pass goes on to the next item', async () => {
    const harness = makeHarness({
      items: [
        item('att-throws', 'dead-attempt', 'attempt', 'attempt-1'),
        item('att-failed', 'dead-attempt', 'attempt', 'attempt-2'),
        item('att-ok', 'dead-attempt', 'attempt', 'attempt-3'),
      ],
      attempts: [attempt('attempt-1'), attempt('attempt-2'), attempt('attempt-3')],
    });
    const tried: string[] = [];
    const deps: ClearEndedAttentionDeps = {
      ...harness.deps,
      clearItem: async (entry) => {
        tried.push(entry.itemId);
        if (entry.itemId === 'att-throws') {
          throw new Error('the clear failed');
        }
        if (entry.itemId === 'att-failed') {
          return 'failed';
        }
        return 'cleared';
      },
    };

    const result = await clearEndedAttentionItems(deps, { enabled: true });

    expect(result).toEqual({
      outcome: 'completed',
      cleared: 1,
      unchanged: 0,
      failed: 2,
      unreadableStores: [],
    });
    expect(tried).toEqual(['att-throws', 'att-failed', 'att-ok']);
  });

  it('a missing options value answers disabled and reads no store', async () => {
    const harness = makeHarness({
      items: [item('att-dead', 'dead-attempt', 'attempt', 'attempt-1')],
      attempts: [attempt('attempt-1')],
    });

    expect(await clearEndedAttentionItems(harness.deps, null)).toEqual({ outcome: 'disabled' });
    expect(await clearEndedAttentionItems(harness.deps, undefined)).toEqual({ outcome: 'disabled' });
    expect(harness.reads).toEqual([]);
    expect(harness.cleared).toEqual([]);
  });
});

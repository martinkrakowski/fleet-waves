import { describe, expect, it } from 'vitest';

import {
  ATTENTION_COMPACTION_MAX_ITEMS,
  ATTENTION_COMPACTION_MAX_REFS,
  ATTENTION_COMPACTION_MAX_STRING,
  planAttentionCompaction,
} from './attention-compaction.js';
import type { AttentionCompactionResult } from './attention-compaction.js';
import type {
  AttentionItemClearanceRecord,
  AttentionItemRecord,
  AttentionItemState,
  AttentionItemSubjectKind,
  AttentionItemSubjectRecord,
} from './attention-item-records.js';

const CLEARANCE: AttentionItemClearanceRecord = {
  reason: 'stale',
  via: 'machine',
  by: 'test',
  atIso: '2026-11-08T00:00:00.000Z',
};

/** The ended-ref lists the planner reads; each is optional and each is bound. */
const ENDED_REF_LISTS = [
  'terminalAttemptRefs',
  'releasedReservationRefs',
  'terminalWorkOrderRefs',
] as const;

function makeItem(overrides: Partial<AttentionItemRecord> = {}): AttentionItemRecord {
  return {
    itemId: 'att-1',
    projectId: 'example-project',
    kind: 'sample-kind',
    subject: { kind: 'run', ref: 'run-1' },
    workOrderId: null,
    summary: 'a sample attention item',
    state: 'open',
    raisedBy: 'test',
    firstRaisedAtIso: '2026-11-01T00:00:00.000Z',
    lastRaisedAtIso: '2026-11-01T00:00:00.000Z',
    raisedCount: 1,
    clearance: null,
    ...overrides,
  };
}

function expectRefusal(result: AttentionCompactionResult): void {
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.code).toBe('invalid');
    expect(result.error.message).toBe('AttentionCompaction input could not be read');
  }
}

describe('planAttentionCompaction', () => {
  it('marks an open run item stale when its run ref is terminal (rule 1)', () => {
    const result = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
      terminalRunRefs: ['run-1'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-a']);
    }
  });

  it('never marks a cleared item stale, even when its run is terminal (rule 2)', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({
          itemId: 'att-a',
          state: 'cleared',
          clearance: CLEARANCE,
          subject: { kind: 'run', ref: 'run-1' },
        }),
        makeItem({ itemId: 'att-open', subject: { kind: 'run', ref: 'run-1' } }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-open']);
    }
  });

  it('never marks a non-run subject stale, even when its ref equals a terminal run ref (rule 3)', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({
          itemId: 'att-a',
          subject: { kind: 'work-order', ref: 'run-1' },
        }),
        makeItem({ itemId: 'att-run', subject: { kind: 'run', ref: 'run-1' } }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-run']);
    }
  });

  it('compares refs by exact string equality, without normalising (rule 4)', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'Run-1' } }),
        makeItem({ itemId: 'att-b', subject: { kind: 'run', ref: 'run_1' } }),
        makeItem({ itemId: 'att-exact', subject: { kind: 'run', ref: 'run-1' } }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-exact']);
    }
  });

  it('preserves item order and emits each id at most once, even when duplicated (rule 5)', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({ itemId: 'att-b', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({ itemId: 'att-b', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({ itemId: 'att-c', subject: { kind: 'run', ref: 'run-9' } }),
      ],
      terminalRunRefs: ['run-1', 'run-2'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-b', 'att-a']);
    }
  });

  it('yields an empty plan for empty items, empty terminal refs, and non-terminal runs, and plans a matching run (rule 6)', () => {
    const emptyOne = planAttentionCompaction({ items: [], terminalRunRefs: ['run-1'] });
    const emptyTwo = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
      terminalRunRefs: [],
    });
    const emptyThree = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-9' } })],
      terminalRunRefs: ['run-1'],
    });
    const matched = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
      terminalRunRefs: ['run-1'],
    });

    expect(emptyOne.success).toBe(true);
    if (emptyOne.success) {
      expect(emptyOne.value.staleItemIds).toEqual([]);
    }
    expect(emptyTwo.success).toBe(true);
    if (emptyTwo.success) {
      expect(emptyTwo.value.staleItemIds).toEqual([]);
    }
    expect(emptyThree.success).toBe(true);
    if (emptyThree.success) {
      expect(emptyThree.value.staleItemIds).toEqual([]);
    }
    expect(matched.success).toBe(true);
    if (matched.success) {
      expect(matched.value.staleItemIds).toEqual(['att-a']);
    }
  });

  it('returns a frozen plan, never hands back a caller-owned array, and returns a fresh array each call (rule 7)', () => {
    const item = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
    Object.freeze(item.subject);
    Object.freeze(item);
    const items = Object.freeze([item]);
    const terminalRunRefs = Object.freeze(['run-1']);

    const result = planAttentionCompaction({ items, terminalRunRefs });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(Object.isFrozen(result.value)).toBe(true);
      expect(Object.isFrozen(result.value.staleItemIds)).toBe(true);
      expect(result.value.staleItemIds).toEqual(['att-a']);
      expect(result.value.staleItemIds).not.toBe(items);
      expect(result.value.staleItemIds).not.toBe(terminalRunRefs);
    }

    const emptyOne = planAttentionCompaction({ items: [], terminalRunRefs: [] });
    const emptyTwo = planAttentionCompaction({ items: [], terminalRunRefs: [] });
    expect(emptyOne.success).toBe(true);
    expect(emptyTwo.success).toBe(true);
    if (emptyOne.success && emptyTwo.success) {
      expect(emptyOne.value.staleItemIds).toEqual([]);
      expect(emptyOne.value.staleItemIds).not.toBe(emptyTwo.value.staleItemIds);
      expect(Object.isFrozen(emptyOne.value)).toBe(true);
      expect(Object.isFrozen(emptyOne.value.staleItemIds)).toBe(true);
      expect(Object.isFrozen(emptyTwo.value)).toBe(true);
      expect(Object.isFrozen(emptyTwo.value.staleItemIds)).toBe(true);
    }
  });

  it('refuses null, undefined, and a non-record argument', () => {
    expectRefusal(planAttentionCompaction(null));
    expectRefusal(planAttentionCompaction(undefined));
    expectRefusal(planAttentionCompaction(42));
    expectRefusal(planAttentionCompaction(true));
    expectRefusal(planAttentionCompaction(['x']));
  });

  it('refuses an envelope missing items or terminalRunRefs', () => {
    expectRefusal(planAttentionCompaction({ items: [] }));
    expectRefusal(planAttentionCompaction({ terminalRunRefs: [] }));
  });

  it('refuses a non-array items value', () => {
    expectRefusal(planAttentionCompaction({ items: 'x', terminalRunRefs: [] }));
    const arrayLike = { length: 1, 0: makeItem() };
    expectRefusal(planAttentionCompaction({ items: arrayLike, terminalRunRefs: [] }));
  });

  it('refuses a string terminalRunRefs instead of iterating its characters', () => {
    const result = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'S' } })],
      terminalRunRefs: 'SENTINEL-VALUE',
    });
    expectRefusal(result);
  });

  it('refuses a non-string terminal run ref', () => {
    const result = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
      terminalRunRefs: ['run-1', 42],
    });
    expectRefusal(result);
  });

  it('refuses an over-long items or terminalRunRefs array', () => {
    const tooManyItems = Array.from({ length: ATTENTION_COMPACTION_MAX_ITEMS + 1 }, (_, i) =>
      makeItem({ itemId: `att-${i}`, subject: { kind: 'run', ref: 'run-1' } }),
    );
    expectRefusal(planAttentionCompaction({ items: tooManyItems, terminalRunRefs: [] }));

    const tooManyRefs = Array.from({ length: ATTENTION_COMPACTION_MAX_REFS + 1 }, (_, i) => `ref-${i}`);
    expectRefusal(planAttentionCompaction({ items: [], terminalRunRefs: tooManyRefs }));
  });

  it('refuses an over-long string', () => {
    const overLong = 'x'.repeat(ATTENTION_COMPACTION_MAX_STRING + 1);
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: overLong, subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: overLong } })],
        terminalRunRefs: ['run-1'],
      }),
    );
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: [overLong],
      }),
    );
  });

  it('refuses a sparse items array', () => {
    const sparse = new Array(2);
    sparse[0] = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
    expectRefusal(planAttentionCompaction({ items: sparse, terminalRunRefs: ['run-1'] }));
  });

  it('refuses a null item', () => {
    const result = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }), null],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(result);
  });

  it('refuses a non-record item', () => {
    class Foo {}
    const stringItem = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }), 'junk'],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(stringItem);

    const classItem = planAttentionCompaction({
      items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }), new Foo()],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(classItem);
  });

  it('refuses a missing or non-string itemId', () => {
    const missingId = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }) as {
      itemId?: string;
    };
    delete missingId.itemId;
    expectRefusal(planAttentionCompaction({ items: [missingId], terminalRunRefs: ['run-1'] }));

    const nonStringId = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
    (nonStringId as { itemId: unknown }).itemId = 1;
    expectRefusal(planAttentionCompaction({ items: [nonStringId], terminalRunRefs: ['run-1'] }));
  });

  it('refuses an itemId that is not a printable id', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: '', subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'has space', subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a secret-shaped itemId', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'ghp_abcdefghijklmnopqrstuvwxyz123456', subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a run subject ref that is not a valid slug (space)', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run 1' } })],
        terminalRunRefs: ['run 1'],
      }),
    );
  });

  it('refuses a terminalRunRef that is not a valid run slug (space)', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } })],
        terminalRunRefs: ['run 1'],
      }),
    );
  });

  it('refuses a worktree subject ref that is not a wt- digest', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'worktree', ref: 'not-a-digest' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a pr subject ref that is not owner/repo#number', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'pr', ref: 'invalid-ref' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a project subject ref that is not a project id', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'project', ref: 'has space' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses an attempt subject ref that is not a slug', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'attempt', ref: 'has space' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a reservation subject ref that is not a slug', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'reservation', ref: 'has space' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses a work-order subject ref that is not a slug', () => {
    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'work-order', ref: 'has space' } })],
        terminalRunRefs: ['run-1'],
      }),
    );
  });

  it('refuses an item whose subject cannot be read', () => {
    const missingSubject = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }) as {
      subject?: AttentionItemSubjectRecord;
    };
    delete missingSubject.subject;
    expectRefusal(planAttentionCompaction({ items: [missingSubject], terminalRunRefs: ['run-1'] }));

    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: null as unknown as AttentionItemSubjectRecord })],
        terminalRunRefs: ['run-1'],
      }),
    );

    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { ref: 'run-1' } as unknown as AttentionItemSubjectRecord })],
        terminalRunRefs: ['run-1'],
      }),
    );

    expectRefusal(
      planAttentionCompaction({
        items: [makeItem({ itemId: 'att-a', subject: { kind: 'run' } as unknown as AttentionItemSubjectRecord })],
        terminalRunRefs: ['run-1'],
      }),
    );

    const clearedBesideStale = planAttentionCompaction({
      items: [
        makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({
          itemId: 'att-cleared',
          state: 'cleared',
          clearance: CLEARANCE,
          subject: null as unknown as AttentionItemSubjectRecord,
        }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(clearedBesideStale);
  });

  it('refuses an unknown state', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({
          itemId: 'att-pending',
          state: 'pending' as AttentionItemState,
          subject: { kind: 'run', ref: 'run-1' },
        }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(result);
  });

  it('refuses an unknown subject kind', () => {
    const result = planAttentionCompaction({
      items: [
        makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } }),
        makeItem({
          itemId: 'att-host',
          subject: { kind: 'host' as AttentionItemSubjectKind, ref: 'run-1' },
        }),
      ],
      terminalRunRefs: ['run-1'],
    });
    expectRefusal(result);
  });

  it('refuses a throwing getter on a decision field without running it', () => {
    for (const field of ['itemId', 'state', 'subject'] as const) {
      let ran = false;
      const item = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
      Object.defineProperty(item, field, {
        enumerable: true,
        configurable: true,
        get() {
          ran = true;
          throw new Error('boom');
        },
      });
      const result = planAttentionCompaction({ items: [item], terminalRunRefs: ['run-1'] });
      expectRefusal(result);
      expect(ran).toBe(false);
    }
  });

  it('refuses a proxy whose descriptor trap throws', () => {
    const proxy = new Proxy(
      { itemId: 'att-a', state: 'open', subject: { kind: 'run', ref: 'run-1' } },
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      },
    );
    const result = planAttentionCompaction({ items: [proxy], terminalRunRefs: ['run-1'] });
    expectRefusal(result);
  });

  it('plans a matching item when the array iterator throws', () => {
    const item = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
    const items = new Proxy([item], {
      [Symbol.iterator]() {
        throw new Error('iterator');
      },
    } as unknown as ProxyHandler<AttentionItemRecord[]>);
    const result = planAttentionCompaction({ items, terminalRunRefs: ['run-1'] });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-a']);
    }
  });

  it('plans a matching item when an unread field is a throwing getter', () => {
    const item = makeItem({ itemId: 'att-a', subject: { kind: 'run', ref: 'run-1' } });
    Object.defineProperty(item, 'summary', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('boom');
      },
    });
    const result = planAttentionCompaction({ items: [item], terminalRunRefs: ['run-1'] });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual(['att-a']);
    }
  });

  it('clears open items for ended attempts, released reservations, and terminal work orders while keeping held slots open', () => {
    const crashedRefs = Array.from({ length: 14 }, (_, i) => `attempt-crashed-${i + 1}`);
    const deadRefs = ['dead-1', 'dead-2', 'dead-3'];
    const items: AttentionItemRecord[] = [
      ...crashedRefs.map((ref, i) =>
        makeItem({ itemId: `att-crashed-${i + 1}`, kind: 'crashed-start', subject: { kind: 'attempt', ref } }),
      ),
      ...deadRefs.map((ref, i) =>
        makeItem({ itemId: `att-dead-${i + 1}`, kind: 'dead-attempt', subject: { kind: 'attempt', ref } }),
      ),
      makeItem({
        itemId: 'att-leaked-released',
        kind: 'leaked-slot',
        subject: { kind: 'reservation', ref: 'slot-released' },
      }),
      makeItem({
        itemId: 'att-wo-ended',
        kind: 'work-order-waiting',
        subject: { kind: 'work-order', ref: 'wo-ended' },
      }),
      makeItem({
        itemId: 'att-leaked-held',
        kind: 'leaked-slot',
        subject: { kind: 'reservation', ref: 'slot-held' },
      }),
      makeItem({
        itemId: 'att-crashed-active',
        kind: 'crashed-start',
        subject: { kind: 'attempt', ref: 'attempt-active' },
      }),
      makeItem({
        itemId: 'att-wo-active',
        kind: 'work-order-waiting',
        subject: { kind: 'work-order', ref: 'wo-active' },
      }),
      makeItem({
        itemId: 'att-dead-cleared',
        kind: 'dead-attempt',
        state: 'cleared',
        clearance: CLEARANCE,
        subject: { kind: 'attempt', ref: 'dead-1' },
      }),
    ];

    const result = planAttentionCompaction({
      items,
      terminalRunRefs: ['run-other'],
      terminalAttemptRefs: [...crashedRefs, ...deadRefs],
      releasedReservationRefs: ['slot-released'],
      terminalWorkOrderRefs: ['wo-ended'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual([
        ...crashedRefs.map((_, i) => `att-crashed-${i + 1}`),
        ...deadRefs.map((_, i) => `att-dead-${i + 1}`),
        'att-leaked-released',
        'att-wo-ended',
      ]);
    }
  });

  it('keeps subject kinds isolated so a ref in one ended set never clears another subject kind', () => {
    const uniqueRefs = ['only-run', 'only-attempt', 'only-reservation', 'only-work-order'];
    const shared = 'shared-id';
    const kinds: readonly AttentionItemSubjectKind[] = ['run', 'attempt', 'reservation', 'work-order'];
    const items: AttentionItemRecord[] = [];
    for (const ref of [...uniqueRefs, shared]) {
      for (const kind of kinds) {
        items.push(makeItem({ itemId: `att-${ref}-${kind}`, subject: { kind, ref } }));
      }
    }
    items.push(
      makeItem({ itemId: 'att-worktree', subject: { kind: 'worktree', ref: 'wt-0123456789ab' } }),
      makeItem({ itemId: 'att-pr', subject: { kind: 'pr', ref: 'octo/repo#12' } }),
      makeItem({ itemId: 'att-project', subject: { kind: 'project', ref: shared } }),
    );

    const result = planAttentionCompaction({
      items,
      terminalRunRefs: ['only-run', shared],
      terminalAttemptRefs: ['only-attempt', shared],
      releasedReservationRefs: ['only-reservation', shared],
      terminalWorkOrderRefs: ['only-work-order', shared],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.staleItemIds).toEqual([
        ...uniqueRefs.map((ref, i) => `att-${ref}-${kinds[i]}`),
        ...kinds.map((kind) => `att-${shared}-${kind}`),
      ]);
    }
  });

  it('preserves existing run-only compaction when optional ended-ref lists are omitted', () => {
    const items = [
      makeItem({ itemId: 'att-run-open', subject: { kind: 'run', ref: 'run-1' } }),
      makeItem({
        itemId: 'att-run-cleared',
        state: 'cleared',
        clearance: CLEARANCE,
        subject: { kind: 'run', ref: 'run-1' },
      }),
      makeItem({ itemId: 'att-attempt', subject: { kind: 'attempt', ref: 'run-1' } }),
      makeItem({ itemId: 'att-reservation', subject: { kind: 'reservation', ref: 'run-1' } }),
      makeItem({ itemId: 'att-work-order', subject: { kind: 'work-order', ref: 'run-1' } }),
    ];
    const omitted = planAttentionCompaction({ items, terminalRunRefs: ['run-1'] });
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.value.staleItemIds).toEqual(['att-run-open']);
    }

    const explicitEmpty = planAttentionCompaction({
      items,
      terminalRunRefs: ['run-1'],
      terminalAttemptRefs: [],
      releasedReservationRefs: [],
      terminalWorkOrderRefs: [],
    });
    expect(explicitEmpty.success).toBe(true);
    if (explicitEmpty.success) {
      expect(explicitEmpty.value.staleItemIds).toEqual(['att-run-open']);
    }
  });

  it('refuses invalid, oversized, and hostile attempt, reservation, and work-order ref lists', () => {
    const fields = ['terminalAttemptRefs', 'releasedReservationRefs', 'terminalWorkOrderRefs'] as const;
    const tooManyRefs = Array.from({ length: ATTENTION_COMPACTION_MAX_REFS + 1 }, (_, i) => `ref-${i}`);
    const overLong = 'x'.repeat(ATTENTION_COMPACTION_MAX_STRING + 1);
    const badRefs = ['path/attempt-1', '..', '', 'has space', 'bad\nref', '__proto__', 'x'.repeat(129), overLong];

    for (const field of fields) {
      const withField = (value: unknown): unknown => ({ items: [], terminalRunRefs: [], [field]: value });
      for (const bad of [null, undefined, 42, true, 'SENTINEL', {}, { length: 1, 0: 'attempt-1' }, tooManyRefs]) {
        expectRefusal(planAttentionCompaction(withField(bad)));
      }
      for (const ref of badRefs) {
        expectRefusal(planAttentionCompaction(withField([ref])));
      }
      for (const badElement of [42, null, {}, undefined]) {
        expectRefusal(planAttentionCompaction(withField(['attempt-1', badElement])));
      }

      const sparse = new Array(2);
      sparse[0] = 'attempt-1';
      expectRefusal(planAttentionCompaction(withField(sparse)));

      let rootGetterRan = false;
      const root = {
        items: [],
        terminalRunRefs: [],
        get [field]() {
          rootGetterRan = true;
          return ['attempt-1'];
        },
      };
      expectRefusal(planAttentionCompaction(root));
      expect(rootGetterRan).toBe(false);

      let indexGetterRan = false;
      const indexGetter = ['attempt-1'];
      Object.defineProperty(indexGetter, 1, {
        enumerable: true,
        configurable: true,
        get() {
          indexGetterRan = true;
          return 'attempt-2';
        },
      });
      expectRefusal(planAttentionCompaction(withField(indexGetter)));
      expect(indexGetterRan).toBe(false);

      const proxy = new Proxy(['attempt-1'], {
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      });
      expectRefusal(planAttentionCompaction(withField(proxy)));

      const lengthProxy = new Proxy(['attempt-1'], {
        getOwnPropertyDescriptor() {
          return {
            enumerable: false,
            configurable: true,
            get() {
              return 2;
            },
          };
        },
      });
      expectRefusal(planAttentionCompaction(withField(lengthProxy)));
    }
  });

  it('refuses 257-character slugs in each ended-ref list, accepts exactly 1024 refs, and refuses a length accessor', () => {
    const overLong = 'x'.repeat(ATTENTION_COMPACTION_MAX_STRING + 1);
    const exactly = Array.from({ length: ATTENTION_COMPACTION_MAX_REFS }, (_, i) => `ref-${i}`);

    for (const field of ENDED_REF_LISTS) {
      expectRefusal(planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: [overLong] }));
      const accepted = planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: exactly });
      expect(accepted.success).toBe(true);
      const accessor = Object.defineProperty({}, 'length', { get: () => 1 });
      expectRefusal(planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: accessor }));
    }
  });

  it('accepts exactly 1024 refs in each new ended-ref list and refuses one more', () => {
    for (const field of ENDED_REF_LISTS) {
      const exact = Array.from({ length: ATTENTION_COMPACTION_MAX_REFS }, (_, i) => `ref-${i}`);
      const accepted = planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: exact });
      expect(accepted.success).toBe(true);
      if (accepted.success) {
        expect(accepted.value.staleItemIds).toEqual([]);
      }
      const oneMore = Array.from({ length: ATTENTION_COMPACTION_MAX_REFS + 1 }, (_, i) => `ref-${i}`);
      expectRefusal(planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: oneMore }));
    }
  });

  it('refuses a real length accessor on each ended-ref list without running its getter', () => {
    for (const field of ENDED_REF_LISTS) {
      let ran = false;
      const accessor = Object.defineProperty({}, 'length', {
        get() {
          ran = true;
          return 1;
        },
      });
      expectRefusal(planAttentionCompaction({ items: [], terminalRunRefs: [], [field]: accessor }));
      expect(ran).toBe(false);
    }
  });
});

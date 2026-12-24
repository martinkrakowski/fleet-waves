/**
 * Lane WB3a-3-1 unit tests for the record-and-list owner item use cases.
 *
 * Every refusal path, find-or-create by natural key, the key-conflict race,
 * the minted-id revision conflict, list narrowing and one-entry-per-item-id.
 * The clock and id source are always injected; names are example-only.
 */

import { describe, expect, it } from 'vitest';

import { OwnerItem, ownerItemLeftAtIso, type OwnerItemResult } from '../../../domain/entities/OwnerItem.js';
import type { OwnerItemRecord } from '../../../domain/owner-item-records.js';
import type {
  OwnerItemClock,
  OwnerItemIdSource,
  RecordOwnerItemResult,
} from '../../ports/in/RecordOwnerItemPort.in-port.js';
import type { ListOwnerItemsRequest } from '../../ports/in/ListOwnerItemsPort.in-port.js';
import type { ListOwnerItemsResult } from '../../ports/in/ListOwnerItemsPort.in-port.js';
import type {
  OwnerItemRepositoryPort,
  StoredOwnerItem,
} from '../../ports/out/OwnerItemRepositoryPort.out-port.js';
import { OwnerItemRepositoryAdapter } from '../../../infrastructure/adapters/OwnerItemRepositoryAdapter.adapter.js';
import { ListOwnerItemsUseCase } from '../ListOwnerItemsUseCase.use-case.js';
import { RecordOwnerItemUseCase } from '../RecordOwnerItemUseCase.use-case.js';

const NOW_ISO = '2026-10-27T10:00:00.000Z';

/** Secret-shaped fakes are assembled at runtime from inert pieces; the scanner still recognises the shape. */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

/** A clock the composition root would inject; it counts its reads. */
function clock(at: string = NOW_ISO): OwnerItemClock & { calls: number } {
  const state = { calls: 0 };
  return {
    get calls() {
      return state.calls;
    },
    nowIso() {
      state.calls += 1;
      return at;
    },
  };
}

/** An id source returning oi-example-1, oi-example-2, ... in order; it counts its reads. */
function ids(): OwnerItemIdSource & { calls: number } {
  const state = { calls: 0 };
  return {
    get calls() {
      return state.calls;
    },
    newItemId() {
      state.calls += 1;
      return `oi-example-${state.calls}`;
    },
  };
}

const MERGE_BODY = {
  projectId: 'example-project',
  kind: 'merge',
  subject: null,
  refs: [{ kind: 'pr', repository: 'example-org/example-repo', number: 251 }],
  blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
};

const DECISION_BODY = {
  projectId: 'example-project',
  kind: 'decision',
  subject: null,
  refs: [{ kind: 'plan-decision', planId: '2026-10-27_example', decisionId: 'D1' }],
  blocks: [],
};

/** Narrow a result to the refused member; throws when it is not one. */
function refusal(
  result: RecordOwnerItemResult,
): Extract<RecordOwnerItemResult, { outcome: 'refused' }> {
  if (result.outcome !== 'refused') {
    throw new Error('expected a refusal');
  }
  return result;
}

describe('RecordOwnerItemUseCase', () => {
  it('records an open merge item from a closed body', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const result = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');

    expect(result).toEqual({
      outcome: 'recorded',
      item: expect.objectContaining({
        itemId: 'oi-example-1',
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        createdBy: 'orch-example-1',
        createdAtIso: NOW_ISO,
        state: 'open',
      }),
      revision: 1,
    });
    const stored = await repo.get('oi-example-1');
    expect(stored?.item.createdBy).toBe('orch-example-1');
    expect(stored?.revision).toBe(1);
  });

  it('refuses a body that is not exactly the closed record shape', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const i = ids();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: i });

    const bodies: unknown[] = [
      { ...MERGE_BODY, itemId: 'oi-sneak' },
      { ...MERGE_BODY, createdBy: 'orch-example-1' },
      { ...MERGE_BODY, state: 'open' },
      { ...MERGE_BODY, createdAtIso: NOW_ISO },
      { projectId: 'example-project', kind: 'merge' },
      ['example-project'],
      null,
      42,
    ];
    const results = await Promise.all(
      bodies.map((body) => uc.recordOwnerItem(body, 'orch-example-1')),
    );
    for (const result of results) {
      expect(refusal(result).code).toBe('request');
    }
    expect(i.calls).toBe(0);

    const throwingProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      },
    );
    const proxyRefused = refusal(await uc.recordOwnerItem(throwingProxy, 'orch-example-1'));
    expect(proxyRefused.code).toBe('request');
    expect(i.calls).toBe(0);

    expect(await repo.list()).toEqual([]);
  });

  it('refuses an unidentified actor; the reason never echoes the input', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const numberRefused = refusal(await uc.recordOwnerItem(MERGE_BODY, 42 as unknown as string));
    expect(numberRefused.code).toBe('request');
    expect(numberRefused.reason).toBe('RecordOwnerItem the actor could not be identified');
    expect(numberRefused.reason).not.toContain('42');

    const emptyRefused = refusal(await uc.recordOwnerItem(MERGE_BODY, ''));
    expect(emptyRefused.code).toBe('invalid');

    expect(await repo.list()).toEqual([]);
  });

  it('refuses when the clock cannot be read', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock('not-a-time'), ids: ids() });

    const refused = refusal(await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1'));
    expect(refused.code).toBe('clock');

    expect(await repo.list()).toEqual([]);
  });

  it('passes domain refusals through with the domain code and message', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const noSubject = refusal(
      await uc.recordOwnerItem({ ...MERGE_BODY, kind: 'other', subject: null }, 'orch-example-1'),
    );
    expect(noSubject.code).toBe('invalid');

    const fake = fakeSecretShape();
    const secretShaped = refusal(
      await uc.recordOwnerItem({ ...MERGE_BODY, subject: fake }, 'orch-example-1'),
    );
    expect(secretShaped.code).toBe('invalid');
    expect(secretShaped.reason).not.toContain(fake);

    expect(await repo.list()).toEqual([]);
  });

  it('is find-or-create: the same merge recorded twice yields the one item', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const first = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(first.outcome).toBe('recorded');

    const second = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-2');
    expect(second).toEqual({
      outcome: 'exists',
      item: expect.objectContaining({ itemId: 'oi-example-1', createdBy: 'orch-example-1' }),
      revision: 1,
    });

    expect(await repo.list()).toHaveLength(1);
  });

  it('is find-or-create for decision items by plan-decision and question refs', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const planFirst = await uc.recordOwnerItem(DECISION_BODY, 'orch-example-1');
    expect(planFirst.outcome).toBe('recorded');
    const planSecond = await uc.recordOwnerItem(DECISION_BODY, 'orch-example-2');
    expect(planSecond.outcome).toBe('exists');
    expect(await repo.list()).toHaveLength(1);

    const questionBody = {
      projectId: 'example-project',
      kind: 'decision',
      subject: null,
      refs: [{ kind: 'question', id: 'q-example-1' }],
      blocks: [],
    };
    const questionFirst = await uc.recordOwnerItem(questionBody, 'orch-example-1');
    expect(questionFirst.outcome).toBe('recorded');
    const questionSecond = await uc.recordOwnerItem(questionBody, 'orch-example-2');
    expect(questionSecond.outcome).toBe('exists');
    expect(await repo.list()).toHaveLength(2);
  });

  it('refuses a key held by an item of another kind, naming the holder', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const other = await uc.recordOwnerItem(
      {
        projectId: 'example-project',
        kind: 'other',
        subject: 'example follow-up',
        refs: [{ kind: 'question', id: 'q-example-1' }],
        blocks: [],
      },
      'orch-example-1',
    );
    expect(other.outcome).toBe('recorded');

    const decision = await uc.recordOwnerItem(
      {
        projectId: 'example-project',
        kind: 'decision',
        subject: null,
        refs: [{ kind: 'question', id: 'q-example-1' }],
        blocks: [],
      },
      'orch-example-1',
    );
    expect(decision).toEqual({
      outcome: 'key-held',
      heldByItemId: 'oi-example-1',
      reason: 'RecordOwnerItem another owner item holds this natural key',
    });

    expect(await repo.list()).toHaveLength(1);
  });

  it('re-reads the holder when a key is taken between the check and the save', async () => {
    const real = new OwnerItemRepositoryAdapter();
    const direct = OwnerItem.open(
      {
        itemId: 'oi-direct-1',
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        refs: [{ kind: 'pr', repository: 'example-org/example-repo', number: 251 }],
        blocks: [],
        createdBy: 'orch-example-1',
      },
      NOW_ISO,
    );
    expect(direct.success).toBe(true);
    if (!direct.success) {
      return;
    }
    await real.save(direct.value.toRecord(), 0);

    let lookups = 0;
    const racing: OwnerItemRepositoryPort = {
      async save(item: OwnerItemRecord, expectedRevision: number) {
        return real.save(item, expectedRevision);
      },
      async get(itemId: string) {
        return real.get(itemId);
      },
      async findByKey(key: string) {
        lookups += 1;
        if (lookups === 1) {
          return null;
        }
        return real.findByKey(key);
      },
      async list() {
        return real.list();
      },
    };

    const uc = new RecordOwnerItemUseCase({
      itemRepo: racing,
      clock: clock(),
      ids: { newItemId: () => 'oi-example-1' },
    });
    const result = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(result).toEqual({
      outcome: 'exists',
      item: expect.objectContaining({ itemId: 'oi-direct-1' }),
      revision: 1,
    });
    expect(lookups).toBe(2);
  });

  it('refuses a minted item id that is already taken', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({
      itemRepo: repo,
      clock: clock(),
      ids: { newItemId: () => 'oi-example-1' },
    });

    const first = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(first.outcome).toBe('recorded');

    const second = await uc.recordOwnerItem(
      {
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        refs: [{ kind: 'pr', repository: 'example-org/example-repo', number: 999 }],
        blocks: [],
      },
      'orch-example-1',
    );
    expect(refusal(second).code).toBe('id-taken');
  });

  it('RecordOwnerItem refuses a sparse refs array as invalid without throwing', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const sparse = new Array(1);
    const bodies: unknown[] = [
      { ...MERGE_BODY, refs: sparse },
      { ...MERGE_BODY, refs: [null] },
      { ...MERGE_BODY, refs: [undefined] },
      { ...MERGE_BODY, refs: ['nope'] },
    ];
    const results = await Promise.all(
      bodies.map((body) => uc.recordOwnerItem(body, 'orch-example-1')),
    );
    for (const result of results) {
      expect(refusal(result).code).toBe('invalid');
    }
    expect(await repo.list()).toEqual([]);
  });

  it('RecordOwnerItem refuses an unknown kind without echoing it', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const refused = refusal(
      await uc.recordOwnerItem({ ...MERGE_BODY, kind: 'not-a-kind' }, 'orch-example-1'),
    );
    expect(refused.code).toBe('invalid');
    expect(refused.reason).not.toContain('not-a-kind');
    expect(await repo.list()).toEqual([]);
  });

  it('RecordOwnerItem refuses a throwing clock as clock', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const throwing: OwnerItemClock = {
      nowIso() {
        throw new Error('rejected');
      },
    };
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: throwing, ids: ids() });

    const refused = refusal(await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1'));
    expect(refused.code).toBe('clock');
    expect(refused.reason).toBe('RecordOwnerItem the clock could not be read');
    expect(await repo.list()).toEqual([]);
  });

  it('RecordOwnerItem refuses a symbol clock value as clock', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const symbolClock: OwnerItemClock = {
      nowIso(): string {
        return Symbol('not-a-string') as unknown as string;
      },
    };
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: symbolClock, ids: ids() });

    const refused = refusal(await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1'));
    expect(refused.code).toBe('clock');
    expect(refused.reason).toBe('RecordOwnerItem the clock could not be read');
    expect(await repo.list()).toEqual([]);
  });

  it('RecordOwnerItem a repeat after a failed save records the item', async () => {
    const real = new OwnerItemRepositoryAdapter();
    let saveCalls = 0;
    const flaky: OwnerItemRepositoryPort = {
      async save(item: OwnerItemRecord, expectedRevision: number) {
        saveCalls += 1;
        if (saveCalls === 1) {
          throw new Error('rejected');
        }
        return real.save(item, expectedRevision);
      },
      async get(itemId: string) {
        return real.get(itemId);
      },
      async findByKey(key: string) {
        return real.findByKey(key);
      },
      async list() {
        return real.list();
      },
    };
    const uc = new RecordOwnerItemUseCase({
      itemRepo: flaky,
      clock: clock(),
      ids: { newItemId: () => 'oi-example-1' },
    });

    const first = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(refusal(first).code).toBe('store');

    const second = await uc.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(second).toEqual({
      outcome: 'recorded',
      item: expect.objectContaining({ itemId: 'oi-example-1' }),
      revision: 1,
    });
    expect(saveCalls).toBe(2);
  });

  it('throws Not implemented when unconfigured', async () => {
    await expect(new RecordOwnerItemUseCase().recordOwnerItem({}, 'x')).rejects.toThrow(
      'Not implemented: RecordOwnerItemUseCase',
    );
  });
});

describe('ListOwnerItemsUseCase', () => {
  async function seededStore(): Promise<OwnerItemRepositoryAdapter> {
    const repo = new OwnerItemRepositoryAdapter();

    const mergeOpen = OwnerItem.open(
      {
        itemId: 'oi-example-1',
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        refs: [{ kind: 'pr', repository: 'example-org/example-repo', number: 251 }],
        blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
        createdBy: 'orch-example-1',
      },
      NOW_ISO,
    );
    expect(mergeOpen.success).toBe(true);
    if (!mergeOpen.success) {
      return repo;
    }
    await repo.save(mergeOpen.value.toRecord(), 0);

    const decisionOpen = OwnerItem.open(
      {
        itemId: 'oi-example-2',
        projectId: 'example-project',
        kind: 'decision',
        subject: null,
        refs: [{ kind: 'plan-decision', planId: '2026-10-27_example', decisionId: 'D1' }],
        blocks: [{ kind: 'pr', ref: 'example-org/example-repo#251' }],
        createdBy: 'orch-example-1',
      },
      NOW_ISO,
    );
    expect(decisionOpen.success).toBe(true);
    if (!decisionOpen.success) {
      return repo;
    }
    await repo.save(decisionOpen.value.toRecord(), 0);

    const secretOpen = OwnerItem.open(
      {
        itemId: 'oi-example-3',
        projectId: 'example-project',
        kind: 'secret',
        subject: 'example rotation',
        refs: [],
        blocks: [],
        createdBy: 'orch-example-1',
      },
      NOW_ISO,
    );
    expect(secretOpen.success).toBe(true);
    if (!secretOpen.success) {
      return repo;
    }
    const done = secretOpen.value.markDone({ via: 'web', by: 'orch-example-1', atIso: NOW_ISO });
    expect(done.success).toBe(true);
    if (!done.success) {
      return repo;
    }
    await repo.save(done.value.toRecord(), 0);

    return repo;
  }

  /** Throws unless the result is a listed one, then returns it narrowed. */
  function listed(result: ListOwnerItemsResult): ListOwnerItemsResult & { outcome: 'listed' } {
    if (result.outcome !== 'listed') {
      throw new Error(`expected outcome 'listed', got '${result.outcome}'`);
    }
    return result;
  }

  it('lists items in store order with gating derived from the record', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });

    const all = listed(await uc.listOwnerItems());
    expect(all.items.map((entry) => entry.item.itemId)).toEqual([
      'oi-example-1',
      'oi-example-2',
      'oi-example-3',
    ]);

    const byId = new Map(all.items.map((entry) => [entry.item.itemId, entry] as const));
    expect(byId.get('oi-example-1')?.gating).toBe(true);
    expect(byId.get('oi-example-1')?.gatedBlocks).toEqual([
      { kind: 'lane', ref: '2026-10-27_example/A1' },
    ]);
    expect(byId.get('oi-example-2')?.gating).toBe(false);
    expect(byId.get('oi-example-2')?.gatedBlocks).toEqual([]);
    expect(byId.get('oi-example-3')?.gating).toBe(false);
    expect(byId.get('oi-example-3')?.gatedBlocks).toEqual([]);
  });

  it('narrows by project, state and kind, combined, and refuses invalid filters', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });

    const byProject = listed(await uc.listOwnerItems({ projectId: 'example-project' }));
    expect(byProject.items).toHaveLength(3);

    const byState = listed(await uc.listOwnerItems({ state: 'closed' }));
    expect(byState.items.map((entry) => entry.item.itemId)).toEqual(['oi-example-3']);

    const byKind = listed(await uc.listOwnerItems({ kind: 'secret' }));
    expect(byKind.items.map((entry) => entry.item.itemId)).toEqual(['oi-example-3']);

    const combined = listed(
      await uc.listOwnerItems({
        projectId: 'example-project',
        state: 'closed',
        kind: 'secret',
      }),
    );
    expect(combined.items.map((entry) => entry.item.itemId)).toEqual(['oi-example-3']);

    expect(
      await uc.listOwnerItems({ state: 'XYZZY' } as unknown as ListOwnerItemsRequest),
    ).toMatchObject({ outcome: 'refused', code: 'request' });
    expect(
      await uc.listOwnerItems({ kind: 'XYZZY' } as unknown as ListOwnerItemsRequest),
    ).toMatchObject({ outcome: 'refused', code: 'request' });
    expect(
      await uc.listOwnerItems({ projectId: 42 } as unknown as ListOwnerItemsRequest),
    ).toMatchObject({ outcome: 'refused', code: 'request' });
  });

  it('lists everything when no argument is given and refuses a non-object argument', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });

    expect(listed(await uc.listOwnerItems()).items).toHaveLength(3);
    expect(await uc.listOwnerItems('x' as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
    });
  });

  it('lists one entry per item id even when the store repeats an entry', async () => {
    const real = new OwnerItemRepositoryAdapter();
    const opened = OwnerItem.open(
      {
        itemId: 'oi-example-1',
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        refs: [{ kind: 'pr', repository: 'example-org/example-repo', number: 251 }],
        blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
        createdBy: 'orch-example-1',
      },
      NOW_ISO,
    );
    expect(opened.success).toBe(true);
    if (!opened.success) {
      return;
    }
    const stored: StoredOwnerItem = await real.save(opened.value.toRecord(), 0);

    const duplicate: OwnerItemRepositoryPort = {
      async save(item: OwnerItemRecord, expectedRevision: number) {
        return real.save(item, expectedRevision);
      },
      async get(itemId: string) {
        return real.get(itemId);
      },
      async findByKey(key: string) {
        return real.findByKey(key);
      },
      async list() {
        return [stored, stored];
      },
    };

    const uc = new ListOwnerItemsUseCase({ itemRepo: duplicate });
    const result = listed(await uc.listOwnerItems());
    expect(result.items.map((entry) => entry.item.itemId)).toEqual(['oi-example-1']);
  });

  it('throws Not implemented when unconfigured', async () => {
    await expect(new ListOwnerItemsUseCase().listOwnerItems()).rejects.toThrow(
      'Not implemented: ListOwnerItemsUseCase',
    );
  });

  it('ListOwnerItems refuses a throwing getter on the filter as request', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });
    const filter = new Proxy(
      {},
      {
        get() {
          throw new Error('rejected');
        },
      },
    );
    expect(await uc.listOwnerItems(filter as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
      reason: 'ListOwnerItems the filter could not be read',
    });
  });

  it('ListOwnerItems refuses an array or null filter as request', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });
    expect(await uc.listOwnerItems([1, 2] as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
    });
    expect(await uc.listOwnerItems(null as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
    });
  });

  it('ListOwnerItems refuses a non-plain object filter as request', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });
    expect(await uc.listOwnerItems(new Date() as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
    });
    expect(await uc.listOwnerItems(new Map() as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
    });
  });

  it('ListOwnerItems refuses a filter with an unknown key as request', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });
    expect(await uc.listOwnerItems({ projctId: 'example-project' } as unknown as ListOwnerItemsRequest)).toMatchObject({
      outcome: 'refused',
      code: 'request',
      reason: 'ListOwnerItems the filter has an unknown key',
    });
    expect(
      await uc.listOwnerItems({ kind: 'merge', extra: 1 } as unknown as ListOwnerItemsRequest),
    ).toMatchObject({ outcome: 'refused', code: 'request' });
  });

  it('ListOwnerItems refuses a revoked proxy filter as request', async () => {
    const repo = await seededStore();
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo });
    const { revoke, proxy } = Proxy.revocable({}, {});
    revoke();
    const result = await uc.listOwnerItems(proxy as unknown as ListOwnerItemsRequest);
    expect(result).toMatchObject({ outcome: 'refused', code: 'request' });
    if (result.outcome === 'refused') {
      expect(result.reason).not.toContain('rejected');
    }
  });

  it('ListOwnerItems reports an unreadable store as unknown, never an empty list', async () => {
    const repo = await seededStore();
    const throwing: OwnerItemRepositoryPort = {
      async save(item: OwnerItemRecord, expectedRevision: number) {
        return repo.save(item, expectedRevision);
      },
      async get(itemId: string) {
        return repo.get(itemId);
      },
      async findByKey(key: string) {
        return repo.findByKey(key);
      },
      async list() {
        throw new Error('rejected');
      },
    };
    const uc = new ListOwnerItemsUseCase({ itemRepo: throwing });
    expect(await uc.listOwnerItems()).toEqual({
      outcome: 'unknown',
      reason: 'ListOwnerItems the owner item store could not be read',
    });
  });

  it('ListOwnerItems caps the output at 200 entries and reports truncation', async () => {
    const real = new OwnerItemRepositoryAdapter();
    const stored: StoredOwnerItem[] = [];
    for (let i = 1; i <= 201; i += 1) {
      const id = `oi-example-${String(i).padStart(3, '0')}`;
      const opened = OwnerItem.open(
        {
          itemId: id,
          projectId: 'example-project',
          kind: 'secret',
          subject: `example rotation ${i}`,
          refs: [],
          blocks: [],
          createdBy: 'orch-example-1',
        },
        NOW_ISO,
      );
      expect(opened.success).toBe(true);
      if (!opened.success) {
        return;
      }
      stored.push(await real.save(opened.value.toRecord(), 0));
    }
    const fake: OwnerItemRepositoryPort = {
      async save(item: OwnerItemRecord, expectedRevision: number) {
        return real.save(item, expectedRevision);
      },
      async get(itemId: string) {
        return real.get(itemId);
      },
      async findByKey(key: string) {
        return real.findByKey(key);
      },
      async list() {
        return stored;
      },
    };
    const uc = new ListOwnerItemsUseCase({ itemRepo: fake });
    const result = listed(await uc.listOwnerItems());
    expect(result.items).toHaveLength(200);
    expect(result.truncated).toBe(true);

    const seeded = await seededStore();
    const short = listed(await new ListOwnerItemsUseCase({ itemRepo: seeded }).listOwnerItems());
    expect(short.items).toHaveLength(3);
    expect(short.truncated).toBe(false);
  });
});

describe('WB3a-3-2 required regression: record after a domain close', () => {
  it('returns exists with revision 2 when the same merge body is recorded after the stored item is closed', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const useCase = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const first = await useCase.recordOwnerItem(MERGE_BODY, 'orch-example-1');
    expect(first.outcome).toBe('recorded');

    const stored = await repo.get('oi-example-1');
    expect(stored).not.toBeNull();
    if (stored === null) {
      return;
    }
    const loaded = OwnerItem.create(stored.item);
    expect(loaded.success).toBe(true);
    if (!loaded.success) {
      return;
    }
    const merged = loaded.value.observePullRequest({
      repository: 'example-org/example-repo',
      number: 251,
      state: 'merged',
      source: 'merge-record',
      observedAtIso: NOW_ISO,
    });
    expect(merged.success).toBe(true);
    if (!merged.success) {
      return;
    }
    await repo.save(merged.value.toRecord(), stored.revision);

    const second = await useCase.recordOwnerItem(MERGE_BODY, 'orch-example-2');
    expect(second).toEqual({
      outcome: 'exists',
      item: expect.objectContaining({ itemId: 'oi-example-1', state: 'closed' }),
      revision: 2,
    });

    expect(await repo.list()).toHaveLength(1);
  });
});

describe('owner item texts carrying a direction mark', () => {
  const MARKED = {
    subject: 'which\u200e door?',
    finding: 'two\u200f doors',
    options: ['free\u061cze', 'roll'],
    recommendation: 'free\ufeffze',
  };
  const SHOWN = { subject: 'which door?', finding: 'two doors', options: ['freeze', 'roll'], recommendation: 'freeze' };

  /** A repository holding a decision item whose texts carry marks, saved past the write refusal. */
  async function markedRepo(): Promise<OwnerItemRepositoryAdapter> {
    const opened = OwnerItem.open(
      { ...DECISION_BODY, itemId: 'oi-marked', createdBy: 'orch-example-1' },
      NOW_ISO,
    );
    if (!opened.success) {
      throw new Error('fixture open failed');
    }
    const repo = new OwnerItemRepositoryAdapter();
    await repo.save({ ...opened.value.toRecord(), ...MARKED }, 0);
    return repo;
  }

  it('answers exists, shown without marks, when the body of a stored marked decision is recorded again', async () => {
    const repo = await markedRepo();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const result = await uc.recordOwnerItem({ ...DECISION_BODY, subject: MARKED.subject }, 'orch-example-1');

    expect(result).toMatchObject({ outcome: 'exists', item: { itemId: 'oi-marked', ...SHOWN }, revision: 1 });
    expect((await repo.get('oi-marked'))?.item).toMatchObject(MARKED);
  });

  it('refuses a new item carrying a mark and saves nothing', async () => {
    const repo = new OwnerItemRepositoryAdapter();
    const uc = new RecordOwnerItemUseCase({ itemRepo: repo, clock: clock(), ids: ids() });

    const result = await uc.recordOwnerItem({ ...DECISION_BODY, subject: MARKED.subject }, 'orch-example-1');

    expect(result).toMatchObject({ outcome: 'refused', code: 'invalid' });
    expect(await repo.list()).toEqual([]);
  });

  it('lists every text field without marks and leaves the stored texts', async () => {
    const repo = await markedRepo();

    const result = await new ListOwnerItemsUseCase({ itemRepo: repo }).listOwnerItems();

    expect(result).toMatchObject({ outcome: 'listed', items: [{ item: SHOWN }] });
    expect((await repo.get('oi-marked'))?.item).toMatchObject(MARKED);
  });
});

describe('ListOwnerItemsUseCase leftSinceIso', () => {
  const SINCE = '2026-10-13T10:00:00.000Z';
  const OLD = '2026-09-01T10:00:00.000Z';
  const sinceShifted = (ms: number): string => new Date(Date.parse(SINCE) + ms).toISOString();

  const value = (result: OwnerItemResult): OwnerItem => {
    if (!result.success) throw result.error;
    return result.value;
  };

  function openItem(itemId: string, createdIso: string, kind = 'other', refs: unknown[] = []): OwnerItem {
    const body = { itemId, projectId: 'example-project', kind, subject: itemId, refs, blocks: [], createdBy: 'cli' };
    return value(OwnerItem.open(body, createdIso));
  }

  function doneItem(itemId: string, leftIso: string, createdIso: string = OLD): OwnerItemRecord {
    return value(openItem(itemId, createdIso).markDone({ via: 'cli', by: 'cli', atIso: leftIso })).toRecord();
  }

  async function listing(records: readonly OwnerItemRecord[]): Promise<ListOwnerItemsUseCase> {
    const repo = new OwnerItemRepositoryAdapter();
    for (const record of records) await repo.save(record, 0);
    return new ListOwnerItemsUseCase({ itemRepo: repo });
  }

  /** The item ids and the truncation flag of one listed answer. */
  async function listed(uc: ListOwnerItemsUseCase, request: ListOwnerItemsRequest): Promise<[string[], boolean]> {
    const result = await uc.listOwnerItems(request);
    if (result.outcome !== 'listed') throw new Error(result.reason);
    return [result.items.map((entry) => entry.item.itemId), result.truncated];
  }

  const many = (count: number, leftIso: string): OwnerItemRecord[] =>
    Array.from({ length: count }, (_, i) => doneItem(`many-${1000 + i}`, leftIso));

  it('filters before the 200 cut, so the newest items are not lost', async () => {
    const late = [1, 2, 3, 4, 5].map((n) => doneItem(`late-${n}`, NOW_ISO, SINCE));
    const uc = await listing([...many(245, OLD), ...late]);

    expect(await listed(uc, { state: 'closed', leftSinceIso: SINCE })).toEqual([
      ['late-1', 'late-2', 'late-3', 'late-4', 'late-5'],
      false,
    ]);
    const [all, truncated] = await listed(uc, { state: 'closed' });
    expect([all.length, truncated]).toEqual([200, true]);
  });

  it('still cuts at 200 when more than 200 items left since then', async () => {
    const [kept, truncated] = await listed(await listing(many(201, NOW_ISO)), { state: 'closed', leftSinceIso: SINCE });
    expect([kept.length, truncated]).toEqual([200, true]);
  });

  it('counts the time an item left, not the time it was created', async () => {
    const handMade = { ...doneItem('made-today', OLD), createdAtIso: NOW_ISO };
    const records = [doneItem('closed-today', NOW_ISO), handMade];
    const repo = { list: async () => records.map((item) => ({ item, revision: 1 })) };
    const uc = new ListOwnerItemsUseCase({ itemRepo: repo as unknown as OwnerItemRepositoryPort });

    expect(await listed(uc, { state: 'closed', leftSinceIso: SINCE })).toEqual([['closed-today'], false]);
  });

  it.each([SINCE, '2026-10-13T12:00:00.000+02:00', '2026-10-13T05:00:00.000-05:00'])(
    'keeps an item that left exactly at %s and drops one 1 ms earlier',
    async (leftSinceIso) => {
      const uc = await listing([doneItem('at', SINCE), doneItem('before', sinceShifted(-1))]);
      expect(await listed(uc, { state: 'closed', leftSinceIso })).toEqual([['at'], false]);
    },
  );

  const AT = { atIso: SINCE };
  const pr = [{ kind: 'pr', repository: 'example-org/example-repo', number: 7 }];
  const question = [{ kind: 'question', id: 'q-example-1' }];
  const planned = [{ kind: 'plan-decision', planId: '2026-10-27_example', decisionId: 'D1' }];
  const observed = (state: string, source: string): OwnerItemResult =>
    openItem('oi', OLD, 'merge', pr).observePullRequest({
      repository: 'example-org/example-repo',
      number: 7,
      state,
      source,
      observedAtIso: SINCE,
    });
  const planDecision = (outcome: string): OwnerItemResult =>
    openItem('oi', OLD, 'decision', planned).recordPlanDecision({
      planId: '2026-10-27_example',
      decisionId: 'D1',
      outcome,
      planRevision: 2,
      ...AT,
    });

  it.each<[string, 'closed' | 'withdrawn', () => OwnerItemResult]>([
    ['merged', 'closed', () => observed('merged', 'merge-record')],
    ['pr-closed', 'closed', () => observed('closed', 'forge-observation')],
    [
      'answered',
      'closed',
      () =>
        openItem('oi', OLD, 'decision', question).recordAnswer({
          questionId: 'q-example-1',
          shape: 'accept',
          hasOption: false,
          hasText: false,
          answeredAtIso: SINCE,
        }),
    ],
    ['plan-decided', 'closed', () => planDecision('decided')],
    ['decision-removed', 'closed', () => planDecision('removed')],
    ['done', 'closed', () => openItem('oi', OLD).markDone({ via: 'web', by: 'cli', ...AT })],
    ['withdrawn', 'withdrawn', () => openItem('oi', OLD).withdraw({ reason: 'duplicate', by: 'cli', ...AT })],
  ])('reads the leaving time of a %s item', async (_name, state, make) => {
    const record = value(make()).toRecord();
    expect(ownerItemLeftAtIso(record)).toBe(SINCE);
    const uc = await listing([record]);
    expect(await listed(uc, { state, leftSinceIso: SINCE })).toEqual([['oi'], false]);
    expect(await listed(uc, { state, leftSinceIso: sinceShifted(1) })).toEqual([[], false]);
  });

  it('gives an open item no leaving time', () => {
    expect(ownerItemLeftAtIso(openItem('oi', OLD).toRecord())).toBeNull();
  });

  const FIELD = 'ListOwnerItems a filter field is invalid';
  const STATE = 'ListOwnerItems leftSinceIso needs the state closed or withdrawn';
  const UNREADABLE = 'ListOwnerItems the filter could not be read';
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  it.each<[string, unknown, string]>([
    ['a number', { state: 'closed', leftSinceIso: 1798000000000 }, FIELD],
    ['null', { state: 'closed', leftSinceIso: null }, FIELD],
    ['a Date', { state: 'closed', leftSinceIso: new Date(0) }, FIELD],
    ['empty', { state: 'closed', leftSinceIso: '' }, FIELD],
    ['not a time', { state: 'withdrawn', leftSinceIso: 'yesterday' }, FIELD],
    ['given with no state', { leftSinceIso: SINCE }, STATE],
    ['given with the open state', { state: 'open', leftSinceIso: SINCE }, STATE],
    [
      'behind a getter that throws',
      {
        state: 'closed',
        get leftSinceIso(): string {
          throw new Error('boom');
        },
      },
      UNREADABLE,
    ],
    ['inside a revoked proxy', revoked.proxy, 'ListOwnerItems requires a filter object or no argument'],
  ])('refuses a leftSinceIso that is %s', async (_name, request, reason) => {
    const uc = await listing([]);
    expect(await uc.execute(request)).toEqual({ outcome: 'refused', code: 'request', reason });
  });

  it('reads leftSinceIso once', async () => {
    let reads = 0;
    const request: ListOwnerItemsRequest = {
      state: 'closed',
      get leftSinceIso(): string {
        reads += 1;
        return reads === 1 ? SINCE : 'yesterday';
      },
    };
    const uc = await listing([doneItem('oi', NOW_ISO)]);
    expect(await listed(uc, request)).toEqual([['oi'], false]);
    expect(reads).toBe(1);
  });
});

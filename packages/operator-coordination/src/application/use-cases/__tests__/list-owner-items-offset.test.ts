import { describe, expect, it } from 'vitest';

import { OwnerItemRepositoryAdapter } from '../../../infrastructure/adapters/OwnerItemRepositoryAdapter.adapter.js';
import { ListOwnerItemsUseCase } from '../ListOwnerItemsUseCase.use-case.js';
import { RecordOwnerItemUseCase } from '../RecordOwnerItemUseCase.use-case.js';

describe('ListOwnerItemsUseCase offset', () => {
  it('pages past the limit without a gap or a repeat, and refuses an offset that is no count', async () => {
    const itemRepo = new OwnerItemRepositoryAdapter();
    let minted = 0;
    const record = new RecordOwnerItemUseCase({
      itemRepo,
      clock: { nowIso: () => '2026-12-05T10:00:00.000Z' },
      ids: { newItemId: () => `oi-${(minted += 1)}` },
    });
    for (let number = 1; number <= 201; number += 1) {
      const refs = [{ kind: 'pr', repository: 'example-org/repository-a', number }];
      await record.recordOwnerItem({ projectId: 'project-a', kind: 'merge', subject: null, refs, blocks: [] }, 'example-actor');
    }
    const list = new ListOwnerItemsUseCase({ itemRepo });
    const page = async (offset?: number) => {
      const listed = await list.execute({ kind: 'merge', ...(offset === undefined ? {} : { offset }) });
      if (listed.outcome !== 'listed') throw new Error('not listed');
      return { ids: listed.items.map(({ item }) => item.itemId), truncated: listed.truncated };
    };
    const [first, second] = [await page(), await page(200)];
    expect([first.ids.length, first.truncated, second.ids.length, second.truncated]).toEqual([200, true, 1, false]);
    expect(new Set([...first.ids, ...second.ids]).size).toBe(201);
    for (const offset of [-1, 1.5, '1', Number.NaN]) {
      expect(await list.execute({ offset })).toMatchObject({ outcome: 'refused', code: 'request' });
    }
  });
});

import { describe, expect, it, vi } from 'vitest';

import {
  OwnerItemRepositoryAdapter,
  OwnerQuestionRepositoryAdapter,
  RecordOwnerItemUseCase,
  ResolveOwnerItemUseCase,
} from '@fleet/operator-coordination';

import { LaneRunParkNoticeAdapter } from './LaneRunParkNoticeAdapter.adapter.js';

const MERGE_REQUEST = {
  key: 'run-42/park@1',
  projectId: 'proj-1',
  workOrderId: 'wo-7',
  runId: 'run-42',
  reason: 'owner-merge',
  parkCount: 1,
  mergeItem: {
    repository: 'example-org/example-repo',
    number: 12,
    laneId: 'lane-1',
    planId: 'plan-1',
  },
} as const;

function ownerItemStore() {
  const itemRepo = new OwnerItemRepositoryAdapter();
  let tick = 0;
  let itemCounter = 0;
  const clock = { nowIso: () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString() };
  const ids = { newItemId: () => `oi-example-${++itemCounter}` };
  const record = new RecordOwnerItemUseCase({ itemRepo, clock, ids });
  const resolve = new ResolveOwnerItemUseCase({
    itemRepo,
    ownerQuestionRepo: new OwnerQuestionRepositoryAdapter(),
    clock,
  });
  return { itemRepo, record, resolve };
}

describe('LaneRunParkNoticeAdapter merge owner item', () => {
  it('opens a merge owner item with pr, run and work-order refs and a lane block', async () => {
    const store = ownerItemStore();
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem: (body, actor) => store.record.recordOwnerItem(body, actor),
    });

    expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });

    const items = await store.itemRepo.list();
    expect(items).toHaveLength(1);
    const item = items[0]!.item;
    expect(item).toMatchObject({
      projectId: 'proj-1',
      kind: 'merge',
      createdBy: 'conductor',
      state: 'open',
      refs: [
        { kind: 'pr', repository: 'example-org/example-repo', number: 12 },
        { kind: 'run', id: 'run-42' },
        { kind: 'work-order', id: 'wo-7' },
      ],
      blocks: [{ kind: 'lane', ref: 'plan-1/lane-1' }],
    });
    expect(item.subject).not.toBeNull();
    expect([...(item.subject ?? '')].length).toBeLessThanOrEqual(120);
  });

  it('opens with a work-order block when there is no plan id and caps a long subject', async () => {
    const store = ownerItemStore();
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem: (body, actor) => store.record.recordOwnerItem(body, actor),
    });
    const longRepository = 'owner-example/' + 'r'.repeat(180);

    expect(
      await adapter.recordParkAttention({
        ...MERGE_REQUEST,
        mergeItem: { repository: longRepository, number: 12, laneId: 'lane-1', planId: null },
      }),
    ).toEqual({ outcome: 'recorded' });

    const item = (await store.itemRepo.list())[0]!.item;
    expect(item.blocks).toEqual([{ kind: 'work-order', ref: 'wo-7' }]);
    expect([...(item.subject ?? '')].length).toBe(120);
  });

  it('raises the attention item and no owner item when no recorder is bound', async () => {
    const recordAttentionItem = vi.fn(async () => ({ outcome: 'raised' }));
    const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });

    expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
    expect(recordAttentionItem).toHaveBeenCalledTimes(1);
  });

  it('keeps the park and the attention result when the recorder refuses or throws', async () => {
    for (const answer of [
      { outcome: 'refused', code: 'request', reason: 'bad' },
      { outcome: 'key-held', heldByItemId: 'oi-other', reason: 'held' },
    ]) {
      const recordOwnerItem = vi.fn(async () => answer);
      const adapter = new LaneRunParkNoticeAdapter({
        recordAttentionItem: async () => ({ outcome: 'raised' }),
        recordOwnerItem,
      });
      expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
      expect(recordOwnerItem).toHaveBeenCalledTimes(1);
    }

    const throwingRecorder = vi.fn(async () => {
      throw new Error('store down');
    });
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem: throwingRecorder,
    });
    expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
    expect(throwingRecorder).toHaveBeenCalledTimes(1);

    const attentionFails = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => {
        throw new Error('attention down');
      },
      recordOwnerItem: async () => ({ outcome: 'recorded' }),
    });
    expect(await attentionFails.recordParkAttention(MERGE_REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });
  });

  it('opens no item when the pull request was already observed closed or merged', async () => {
    for (const pullRequestState of ['closed', 'merged']) {
      const recordOwnerItem = vi.fn(async () => ({ outcome: 'recorded' }));
      const adapter = new LaneRunParkNoticeAdapter({
        recordAttentionItem: async () => ({ outcome: 'raised' }),
        recordOwnerItem,
        pullRequestState: async () => pullRequestState,
      });
      expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
      expect(recordOwnerItem).not.toHaveBeenCalled();
    }

    const recordOwnerItem = vi.fn(async () => ({ outcome: 'recorded' }));
    const openAdapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem,
      pullRequestState: async () => 'open',
    });
    expect(await openAdapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
    expect(recordOwnerItem).toHaveBeenCalledTimes(1);

    const unreadableRecorder = vi.fn(async () => ({ outcome: 'recorded' }));
    const unreadableAdapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem: unreadableRecorder,
      pullRequestState: async () => {
        throw new Error('observation store down');
      },
    });
    expect(await unreadableAdapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
    expect(unreadableRecorder).toHaveBeenCalledTimes(1);
  });

  it('a repeat park of the same pull request never opens a second item', async () => {
    const store = ownerItemStore();
    const save = vi.spyOn(store.itemRepo, 'save');
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async () => ({ outcome: 'raised' }),
      recordOwnerItem: (body, actor) => store.record.recordOwnerItem(body, actor),
    });

    expect(await adapter.recordParkAttention(MERGE_REQUEST)).toEqual({ outcome: 'recorded' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await adapter.recordParkAttention({ ...MERGE_REQUEST, key: 'run-42/park@2' })).toEqual({
      outcome: 'recorded',
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await store.itemRepo.list()).toHaveLength(1);

    const items = await store.itemRepo.list();
    const closed = await store.resolve.resolveOwnerItem(
      {
        action: 'observe-pr',
        projectId: 'proj-1',
        repository: 'example-org/example-repo',
        number: 12,
        state: 'closed',
        source: 'forge-observation',
        observedAtIso: '2026-12-05T11:00:00.000Z',
      },
      'forge-sync',
    );
    expect(closed.outcome).toBe('resolved');

    expect(await adapter.recordParkAttention({ ...MERGE_REQUEST, key: 'run-42/park@3' })).toEqual({
      outcome: 'recorded',
    });
    expect(save).toHaveBeenCalledTimes(2);
    const after = await store.itemRepo.list();
    expect(after).toHaveLength(1);
    expect(after[0]!.item.itemId).toBe(items[0]!.item.itemId);
    expect(after[0]!.item.state).toBe('closed');
  });
});

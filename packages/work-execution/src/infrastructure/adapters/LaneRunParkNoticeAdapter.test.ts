import { describe, expect, it, vi } from 'vitest';

import {
  AttentionItem,
  AttentionItemRepositoryAdapter,
  attentionItemKey,
  RecordAttentionItemUseCase,
} from '@fleet/operator-coordination';

import { LaneRunParkNoticeAdapter } from './LaneRunParkNoticeAdapter.adapter.js';
import type { LaneRunParkFindingView } from '../../domain/park-findings-view.js';

const REQUEST = {
  key: 'park:proj-1:wo-7:one-way-door',
  projectId: 'proj-1',
  workOrderId: 'wo-7',
  runId: 'run-42',
  reason: 'one-way-door',
} as const;

const BLOCKER_REQUEST = {
  key: 'park:proj-1:wo-7:blocker-after-round-2',
  projectId: 'proj-1',
  workOrderId: 'wo-7',
  runId: 'run-42',
  reason: 'blocker-after-round-2',
} as const;

const FINDINGS: readonly LaneRunParkFindingView[] = [
  {
    findingId: 'finding-1',
    severity: 'blocker',
    summary: 'blocks the acceptance check',
    filePath: 'src/ex.ts',
    line: 4,
  },
  {
    findingId: 'finding-2',
    severity: 'major',
    summary: 'second finding',
    filePath: null,
    line: null,
  },
];

function attentionDelegate() {
  return vi.fn(async (_body: unknown, _actor: string) => ({
    outcome: 'raised',
    item: { itemId: 'att-1' },
    revision: 1,
  }));
}

describe('LaneRunParkNoticeAdapter', () => {
  describe('recordParkAttention', () => {
    it('refuses as not-configured when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.recordParkAttention(REQUEST)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('raises the fixed attention body naming the reason code, as the conductor', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordParkAttention(REQUEST)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledWith(
        {
          projectId: 'proj-1',
          kind: 'conductor-park',
          subject: { kind: 'run', ref: 'run-42' },
          workOrderId: 'wo-7',
          summary: 'The conductor parked run-42 with reason one-way-door.',
        },
        'conductor',
      );
    });

    it('keeps the attention body byte-identical when findings are present (GB2 correction 1)', async () => {
      // The attention item contract is closed; the bounded findings reach only
      // the keyed owner question, never the attention body.
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordParkAttention({ ...BLOCKER_REQUEST, findings: FINDINGS });
      expect(recordAttentionItem).toHaveBeenCalledWith(
        {
          projectId: 'proj-1',
          kind: 'conductor-park',
          subject: { kind: 'run', ref: 'run-42' },
          workOrderId: 'wo-7',
          summary: 'The conductor parked run-42 with reason blocker-after-round-2.',
        },
        'conductor',
      );
      expect(recordAttentionItem.mock.calls[0]?.[0]).not.toHaveProperty('findings');
    });

    it('records an attention item for a non-owner park reason such as step-refused (Q1c)', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      for (const reason of ['step-refused', 'ambiguous', 'review-seat-unavailable'] as const) {
        expect(await adapter.recordParkAttention({ ...REQUEST, reason })).toEqual({ outcome: 'recorded' });
      }
      expect(recordAttentionItem).toHaveBeenCalledTimes(3);
      expect(recordAttentionItem.mock.calls[0]?.[0]).toMatchObject({ summary: 'The conductor parked run-42 with reason step-refused.' });
    });

    it('names the qualifier code in the summary when one is given', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordParkAttention({ ...REQUEST, qualifier: 'ci-unknown' });
      expect(recordAttentionItem).toHaveBeenCalledWith(
        expect.objectContaining({
          summary: 'The conductor parked run-42 with reason one-way-door, qualifier ci-unknown.',
        }),
        'conductor',
      );
    });

    it('refuses an unknown reason code with invalid-request without raising', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordParkAttention({ ...REQUEST, reason: 'mystery' })).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('refuses a qualifier that is not a lowercase code with invalid-request', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordParkAttention({ ...REQUEST, qualifier: 'Ci-Unknown' })).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('maps refreshed to exists and raised/reopened to recorded', async () => {
      const refreshed = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_request: unknown) => ({ outcome: 'refreshed', item: {}, revision: 2 })),
      });
      expect(await refreshed.recordParkAttention(REQUEST)).toEqual({ outcome: 'exists' });

      for (const outcome of ['raised', 'reopened']) {
        const adapter = new LaneRunParkNoticeAdapter({
          recordAttentionItem: vi.fn(async (_request: unknown) => ({ outcome, item: {}, revision: 2 })),
        });
        expect(await adapter.recordParkAttention(REQUEST)).toEqual({ outcome: 'recorded' });
      }
    });

    it('maps a refused delegate answer and a throw to refused unreadable', async () => {
      const refused = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_request: unknown) => ({ outcome: 'refused', code: 'request', reason: 'bad' })),
      });
      expect(await refused.recordParkAttention(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });

      const thrown = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.recordParkAttention(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    });
  });

  describe('recordPremergeWaitAttention', () => {
    const HEAD_A = 'a'.repeat(40);
    const HEAD_B = 'b'.repeat(40);
    const WAIT_REQUEST = {
      projectId: 'proj-1',
      workOrderId: 'wo-7',
      runId: 'run-42',
      prNumber: 77,
      headSha: HEAD_A,
    } as const;

    it('refuses as not-configured when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('raises the fixed summary naming the run, PR number, full head and attest command', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledWith(
        {
          projectId: 'proj-1',
          kind: 'conductor-premerge-wait',
          subject: { kind: 'run', ref: 'run-42' },
          workOrderId: 'wo-7',
          summary: `The conductor is holding run-42 at premerge-pending (PR #77, head ${HEAD_A}); a Tier 2 run needs an independent pre-merge review receipt at that head, then \`fleet-v2 conductor premerge attest --run run-42 --yes\`.`,
        },
        'conductor',
      );
    });

    it('names an unknown PR number when the request carries none', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordPremergeWaitAttention({ ...WAIT_REQUEST, prNumber: null });
      const body = recordAttentionItem.mock.calls[0]?.[0] as { summary: string };
      expect(body.summary).toContain('(PR unknown, head ' + HEAD_A + ')');
    });

    it('refuses null, throwing-getter, and malformed requests with invalid-request without raising', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const throwing = (field: string): unknown =>
        Object.defineProperty({ ...WAIT_REQUEST }, field, {
          enumerable: true,
          get() {
            throw new Error('hostile getter');
          },
        });
      const bad: readonly unknown[] = [
        null,
        undefined,
        'run-42',
        [],
        Object.create({ ...WAIT_REQUEST }) as unknown,
        throwing('projectId'),
        throwing('workOrderId'),
        throwing('runId'),
        throwing('prNumber'),
        throwing('headSha'),
        { ...WAIT_REQUEST, headSha: 'A'.repeat(40) },
        { ...WAIT_REQUEST, headSha: 'a'.repeat(12) },
        { ...WAIT_REQUEST, headSha: 'a'.repeat(41) },
        { ...WAIT_REQUEST, headSha: 42 },
        { ...WAIT_REQUEST, prNumber: 0 },
        { ...WAIT_REQUEST, prNumber: -3 },
        { ...WAIT_REQUEST, prNumber: 1.5 },
        { ...WAIT_REQUEST, prNumber: Number.MAX_SAFE_INTEGER + 1 },
        { ...WAIT_REQUEST, prNumber: '77' },
        { ...WAIT_REQUEST, prNumber: undefined },
        { ...WAIT_REQUEST, projectId: '' },
        { ...WAIT_REQUEST, workOrderId: '' },
        { ...WAIT_REQUEST, runId: '' },
        { ...WAIT_REQUEST, runId: '../run' },
      ];
      for (const request of bad) {
        expect(await adapter.recordPremergeWaitAttention(request as never)).toEqual({
          outcome: 'refused',
          reason: 'invalid-request',
        });
      }
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('maps refreshed to exists and raised/reopened to recorded', async () => {
      const refreshed = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'refreshed', item: {}, revision: 2 })),
      });
      expect(await refreshed.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'exists' });
      for (const outcome of ['raised', 'reopened']) {
        const adapter = new LaneRunParkNoticeAdapter({
          recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome, item: {}, revision: 2 })),
        });
        expect(await adapter.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'recorded' });
      }
    });

    it('maps a refused delegate answer, unknown outcome, and a throw to refused unreadable', async () => {
      const answers: readonly unknown[] = [
        { outcome: 'refused', code: 'request', reason: 'bad' },
        { outcome: 'mystery' },
        null,
        'raised',
      ];
      for (const answer of answers) {
        const adapter = new LaneRunParkNoticeAdapter({
          recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => answer),
        });
        expect(await adapter.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({
          outcome: 'refused',
          reason: 'unreadable',
        });
      }
      const thrown = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });
      const syncThrown = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn((_body: unknown, _actor: string): Promise<unknown> => {
          throw new Error('sync down');
        }),
      });
      expect(await syncThrown.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    });

    describe('durability across separate instances over one store', () => {
      const BASE_MS = Date.parse('2026-12-04T10:00:00.000Z');

      function instance(store: AttentionItemRepositoryAdapter, label: string, startMs = BASE_MS) {
        let calls = 0;
        const useCase = new RecordAttentionItemUseCase({
          itemRepo: store,
          clock: { nowIso: () => new Date(startMs + 20_000 * calls++).toISOString() },
          ids: { newItemId: () => `att-${label}` },
        });
        return new LaneRunParkNoticeAdapter({
          recordAttentionItem: (body, actor) => useCase.recordAttentionItem(body, actor),
        });
      }

      const KEY = attentionItemKey('proj-1', { kind: 'run', ref: 'run-42' }, 'conductor-premerge-wait');

      it('writes nothing for a second instance at the same head', async () => {
        const store = new AttentionItemRepositoryAdapter();
        const first = instance(store, 'one');
        const second = instance(store, 'two', BASE_MS + 1_200_000);
        expect(await first.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'recorded' });
        const save = vi.spyOn(store, 'save');
        expect(await second.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'exists' });
        expect(await second.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'exists' });
        expect(save).not.toHaveBeenCalled();
        const stored = await store.findByKey(KEY);
        expect(stored?.revision).toBe(1);
        expect(stored?.item.raisedCount).toBe(1);
      });

      it('does not reopen an owner-cleared item at the same head, and reopens it for a new head', async () => {
        const store = new AttentionItemRepositoryAdapter();
        const first = instance(store, 'one');
        const second = instance(store, 'two', BASE_MS + 1_200_000);
        await first.recordPremergeWaitAttention(WAIT_REQUEST);

        const raised = await store.findByKey(KEY);
        expect(raised).not.toBeNull();
        const loaded = AttentionItem.create(raised!.item);
        expect(loaded.success).toBe(true);
        if (!loaded.success) {
          return;
        }
        const cleared = loaded.value.clear(
          { reason: 'dismissed', via: 'cli', by: 'example-owner' },
          new Date(BASE_MS + 600_000).toISOString(),
        );
        expect(cleared.success).toBe(true);
        if (!cleared.success) {
          return;
        }
        await store.save(cleared.value.toRecord(), raised!.revision);

        const save = vi.spyOn(store, 'save');
        expect(await second.recordPremergeWaitAttention(WAIT_REQUEST)).toEqual({ outcome: 'exists' });
        expect(save).not.toHaveBeenCalled();
        expect((await store.findByKey(KEY))?.item.state).toBe('cleared');

        expect(await second.recordPremergeWaitAttention({ ...WAIT_REQUEST, headSha: HEAD_B })).toEqual({
          outcome: 'recorded',
        });
        expect(save).toHaveBeenCalledTimes(1);
        const reopened = await store.findByKey(KEY);
        expect(reopened?.item.state).toBe('open');
        expect(reopened?.item.summary).toContain(HEAD_B);
        expect(reopened?.item.summary).not.toContain(HEAD_A);
      });

      it('updates an open item for a new head', async () => {
        const store = new AttentionItemRepositoryAdapter();
        const first = instance(store, 'one');
        const second = instance(store, 'two', BASE_MS + 1_200_000);
        await first.recordPremergeWaitAttention(WAIT_REQUEST);
        expect(await second.recordPremergeWaitAttention({ ...WAIT_REQUEST, headSha: HEAD_B })).toEqual({
          outcome: 'exists',
        });
        const stored = await store.findByKey(KEY);
        expect(stored?.revision).toBe(2);
        expect(stored?.item.summary).toContain(HEAD_B);
      });
    });
  });

  describe('askParkQuestion', () => {
    it('refuses as not-configured when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.askParkQuestion(REQUEST)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('refuses an unknown reason code without asking', async () => {
      const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
      const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
      expect(await adapter.askParkQuestion({ ...REQUEST, reason: 'mystery' })).toEqual({
        outcome: 'refused',
        reason: 'unknown-reason',
      });
      expect(askOwnerQuestion).not.toHaveBeenCalled();
    });

    it.each(['one-way-door', 'owner-merge', 'blocker-after-round-2', 'seat-plan-exhausted', 'fix-no-progress'] as const)(
      'asks the fixed question for %s with the keyed idempotency key',
      async (reason) => {
        const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
        const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
        expect(await adapter.askParkQuestion({ ...REQUEST, reason })).toEqual({
          outcome: 'recorded',
          questionId: 'q-1',
        });
        const ask = askOwnerQuestion.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(ask.askedBy).toBe('conductor');
        expect(ask.idempotencyKey).toBe(REQUEST.key);
        expect(ask.questionId).toBe(`park-question:${REQUEST.key}`);
        expect(ask.linkedRequestId).toBeNull();
        expect(ask.doorKind).toBe(reason === 'one-way-door' ? 'one-way' : 'two-way');
        if (reason === 'fix-no-progress') {
          // A resume would re-collect the same head and park again: stop is the only option.
          expect(ask.options).toEqual([
            { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops; its work order is released once no slot or other run still holds it, and the lane is re-run under a new work order.' },
          ]);
          expect(ask.recommendation).toEqual({
            optionId: 'stop',
            because: 'A resume re-collects the same unchanged head and parks again.',
          });
        } else {
          expect(ask.options).toEqual([
            {
              id: 'resume',
              label: 'Resume the run',
              consequence: 'The lane run continues from its parked state.',
            },
            { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops and stays parked.' },
          ]);
          expect(ask.recommendation).toEqual({
            optionId: 'resume',
            because: 'The parked run should continue once the owner has seen the notice.',
          });
        }
        const expectedTexts: Record<string, { title: string; body: string }> = {
          'one-way-door': {
            title: 'Lane run parked: one-way door (one-way-door)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason one-way-door. The run reached a one-way door that the owner must decide before the run may continue. Choose resume or stop.',
          },
          'owner-merge': {
            title: 'Lane run parked: owner merge (owner-merge)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason owner-merge. Automatic merge is off for this run, so the owner merges by hand. Choose resume or stop.',
          },
          'blocker-after-round-2': {
            title: 'Lane run parked: blocker after round 2 (blocker-after-round-2)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason blocker-after-round-2. The run still carries a blocker after its second fix round. Choose resume or stop.',
          },
          'seat-plan-exhausted': {
            title: 'Lane run parked: seat plan exhausted (seat-plan-exhausted)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason seat-plan-exhausted. The seat plan has no remaining seat for the run. Choose resume or stop.',
          },
          'fix-no-progress': {
            title: 'Lane run parked: fix made no progress (fix-no-progress)',
            body:
              "The conductor parked run run-42 of work order wo-7 in project proj-1 with reason fix-no-progress. A fix attempt was collected at its prior attempt's head, so it changed nothing to gate or review. A resume would park again: stop the run and start a new one.",
          },
        };
        expect(ask.title).toBe(expectedTexts[reason].title);
        expect(ask.body).toBe(expectedTexts[reason].body);
      },
    );

    it('maps a keyed repeat to exists with the stored question id', async () => {
      const askOwnerQuestion = vi.fn(async (_request: unknown) => ({
        outcome: 'exists',
        question: { questionId: 'q-stored' },
      }));
      const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
      expect(await adapter.askParkQuestion(REQUEST)).toEqual({ outcome: 'exists', questionId: 'q-stored' });
    });

    it('appends one severity-labelled findings line per finding to the blocker question body (GB2 correction 4)', async () => {
      const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
      const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
      await adapter.askParkQuestion({ ...BLOCKER_REQUEST, findings: FINDINGS });
      const ask = askOwnerQuestion.mock.calls[0]?.[0] as { body: string };
      expect(ask.body).toContain('- [blocker] blocks the acceptance check (src/ex.ts:4)');
      expect(ask.body).toContain('- [major] second finding');
      // The location suffix is omitted when filePath and line are both null.
      expect(ask.body).not.toContain('second finding (');
    });

    it('leaves the blocker question body byte-identical when no findings are present', async () => {
      const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
      const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
      await adapter.askParkQuestion(BLOCKER_REQUEST);
      const ask = askOwnerQuestion.mock.calls[0]?.[0] as { body: string };
      expect(ask.body).toBe(
        'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason blocker-after-round-2. The run still carries a blocker after its second fix round. Choose resume or stop.',
      );
    });

    it('re-caps findings beyond the cap even when the caller bypassed the domain helper', async () => {
      const many = Array.from({ length: 8 }, (_unused, index) => ({
        findingId: 'finding-' + String(index),
        severity: 'blocker' as const,
        summary: 'finding ' + String(index),
        filePath: null as string | null,
        line: null as number | null,
      }));
      const askOwnerQuestion = vi.fn(async (_request: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
      const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
      await adapter.askParkQuestion({ ...BLOCKER_REQUEST, findings: many });
      const bodyLines = (askOwnerQuestion.mock.calls[0]?.[0] as { body: string }).body
        .split('\n')
        .filter((line) => line.startsWith('- ['));
      expect(bodyLines).toHaveLength(5);
    });

    it('maps a refused delegate answer and a throw to refused unreadable', async () => {
      const refused = new LaneRunParkNoticeAdapter({
        askOwnerQuestion: vi.fn(async (_request: unknown) => ({ outcome: 'refused', reason: 'no' })),
      });
      expect(await refused.askParkQuestion(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });

      const thrown = new LaneRunParkNoticeAdapter({
        askOwnerQuestion: vi.fn(async (_request: unknown) => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.askParkQuestion(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    });
  });

  describe('findParkQuestion', () => {
    it('reports unavailable when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.findParkQuestion({ key: REQUEST.key })).toEqual({ outcome: 'unavailable' });
    });

    it('looks the question up by the key and maps the open state', async () => {
      const findOwnerQuestionByKey = vi.fn(async (_request: unknown) => ({
        outcome: 'found',
        question: { questionId: 'q-9', state: 'open' },
      }));
      const adapter = new LaneRunParkNoticeAdapter({ findOwnerQuestionByKey });
      expect(await adapter.findParkQuestion({ key: REQUEST.key })).toEqual({
        outcome: 'found',
        questionId: 'q-9',
        state: 'open',
      });
      expect(findOwnerQuestionByKey).toHaveBeenCalledWith({ idempotencyKey: REQUEST.key });
    });

    it.each([
      ['open', 'open'],
      ['answered', 'answered'],
      ['acknowledged', 'answered'],
      ['rejected', 'answered'],
      ['expired', 'expired'],
    ] as const)('maps owner-question state %s to %s', async (state, expected) => {
      const adapter = new LaneRunParkNoticeAdapter({
        findOwnerQuestionByKey: vi.fn(async (_request: unknown) => ({
          outcome: 'found',
          question: { questionId: 'q-9', state },
        })),
      });
      expect(await adapter.findParkQuestion({ key: REQUEST.key })).toEqual({
        outcome: 'found',
        questionId: 'q-9',
        state: expected,
      });
    });

    it.each([undefined, 'weird', 42] as const)(
      'reports unavailable for an unknown owner-question state %s',
      async (state) => {
        const adapter = new LaneRunParkNoticeAdapter({
          findOwnerQuestionByKey: vi.fn(async (_request: unknown) => ({
            outcome: 'found',
            question: { questionId: 'q-9', state },
          })),
        });
        expect(await adapter.findParkQuestion({ key: REQUEST.key })).toEqual({ outcome: 'unavailable' });
      },
    );

    it('maps known absence to not-found and malformed or thrown answers to unavailable', async () => {
      const absent = new LaneRunParkNoticeAdapter({
        findOwnerQuestionByKey: vi.fn(async (_request: unknown) => ({ outcome: 'not-found' })),
      });
      expect(await absent.findParkQuestion({ key: REQUEST.key })).toEqual({ outcome: 'not-found' });

      const malformed = new LaneRunParkNoticeAdapter({
        findOwnerQuestionByKey: vi.fn(async (_request: unknown) => ({ outcome: 'found', question: {} })),
      });
      expect(await malformed.findParkQuestion({ key: REQUEST.key })).toEqual({ outcome: 'unavailable' });

      const thrown = new LaneRunParkNoticeAdapter({
        findOwnerQuestionByKey: vi.fn(async (_request: unknown) => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.findParkQuestion({ key: REQUEST.key })).toEqual({ outcome: 'unavailable' });
    });
  });
});

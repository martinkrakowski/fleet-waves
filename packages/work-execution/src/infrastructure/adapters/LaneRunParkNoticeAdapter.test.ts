import { describe, expect, it, vi } from 'vitest';

import {
  AttentionItemRepositoryAdapter,
  ClearAttentionItemUseCase,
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
          summary: 'The conductor parked run-42 with reason blocker-after-round-2; no fix round left, cut the unit smaller.',
        },
        'conductor',
      );
      expect(recordAttentionItem.mock.calls[0]?.[0]).not.toHaveProperty('findings');
    });

    it('names CI checks that did not finish instead of advising a smaller unit', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordParkAttention({ ...BLOCKER_REQUEST, reason: 'ci-failed-no-rounds', qualifier: 'checks-did-not-finish' });
      await adapter.recordParkAttention({ ...BLOCKER_REQUEST, reason: 'ci-failed-no-rounds' });
      expect(recordAttentionItem.mock.calls.map((call) => (call as unknown as [{ summary: string }])[0].summary)).toEqual([
        'The conductor parked run-42 with reason ci-failed-no-rounds, qualifier checks-did-not-finish; CI checks did not finish.',
        'The conductor parked run-42 with reason ci-failed-no-rounds; no fix round left, cut the unit smaller.',
      ]);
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

    it('says which guard check failed, and nothing for a clean or malformed one', async () => {
      const check = {
        callPoint: 'before-run',
        outcome: 'failed',
        hostName: 'example-host',
        checkedAtIso: '2026-12-26T10:00:00.000Z',
        durationMs: 900,
        exitCode: 1,
        checks: ['process-left'],
      } as const;
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const summaryOf = async (agyGuardCheck: unknown): Promise<unknown> => {
        await adapter.recordParkAttention({ ...REQUEST, agyGuardCheck } as never);
        return (recordAttentionItem.mock.calls.at(-1)?.[0] as { summary?: unknown }).summary;
      };
      expect(await summaryOf(check)).toBe(
        'The conductor parked run-42 with reason one-way-door; agy guard check before the run: failed (exit 1; process-left).',
      );
      for (const other of [undefined, { ...check, outcome: 'clean' }, { ...check, checks: ['/a/path'] }]) {
        expect(await summaryOf(other)).toBe('The conductor parked run-42 with reason one-way-door.');
      }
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

    it.each(['one-way-door', 'owner-merge', 'blocker-after-round-2', 'seat-plan-exhausted', 'escalation-seat-unavailable', 'fix-seats-exhausted', 'fix-no-progress', 'ambiguous'] as const)(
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
        expect(ask.doorKind).toBe('two-way');
        if (reason === 'one-way-door' || reason === 'fix-no-progress' || reason === 'fix-seats-exhausted' || reason === 'escalation-seat-unavailable') {
          // A resume cannot work: it is not offered.
          expect(ask.options).toEqual([
            { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops; its work order is released once no slot or other run still holds it, and the lane is re-run under a new work order.' },
            { id: 'leave', label: 'Leave the run parked', consequence: 'Nothing changes; the work order stays held until the run is stopped.' },
          ]);
          expect(ask.recommendation).toEqual({
            optionId: 'stop',
            because: {
              'one-way-door': 'A resume is refused at a one-way door; the decision itself is made outside this question.',
              'fix-no-progress': 'A resume re-collects the same unchanged head and parks again.',
              'fix-seats-exhausted': 'Every fix seat in the plan was tried this round; a resume would fail at once.',
              'escalation-seat-unavailable': 'The escalation seat no longer exists, so a resume parks again.',
            }[reason],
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
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason one-way-door. The run reached a one-way door. Choose stop or leave.',
          },
          'owner-merge': {
            title: 'Lane run parked: owner merge (owner-merge)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason owner-merge. Automatic merge is off for this run, so the owner merges by hand. Choose resume or stop.',
          },
          'blocker-after-round-2': {
            title: 'Lane run parked: no fix round left (blocker-after-round-2)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason blocker-after-round-2. The run used its fix rounds and still has open findings. Cut the unit smaller: start the next brief from the open findings and causes below. Choose resume or stop.',
          },
          'seat-plan-exhausted': {
            title: 'Lane run parked: seat plan exhausted (seat-plan-exhausted)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason seat-plan-exhausted. The seat plan has no remaining seat for the run. Choose resume or stop.',
          },
          'escalation-seat-unavailable': {
            title: 'Lane run parked: escalation seat unavailable (escalation-seat-unavailable)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason escalation-seat-unavailable. The run was escalated to a seat that no longer exists. A resume would park again: stop the run.',
          },
          'fix-seats-exhausted': {
            title: 'Lane run parked: fix seats exhausted (fix-seats-exhausted)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason fix-seats-exhausted. Every fix seat in the plan has been tried this round (a seat that made no progress is not tried again). A resume would fail at once: rescue the branch or stop the run.',
          },
          'fix-no-progress': {
            title: 'Lane run parked: fix made no progress (fix-no-progress)',
            body:
              "The conductor parked run run-42 of work order wo-7 in project proj-1 with reason fix-no-progress. A fix attempt was collected at its prior attempt's head, so it changed nothing to gate or review. A resume would park again: stop the run and start a new one.",
          },
          ambiguous: {
            title: 'Lane run parked: ambiguous outcome (ambiguous)',
            body:
              'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason ambiguous. The run reached an ambiguous outcome that requires an owner decision before continuing. Choose resume or stop.',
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
        'The conductor parked run run-42 of work order wo-7 in project proj-1 with reason blocker-after-round-2. The run used its fix rounds and still has open findings. Cut the unit smaller: start the next brief from the open findings and causes below. Choose resume or stop.',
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

  describe('recordPremergeWaitAttention', () => {
    const PREFIX = 'abc123abc123';
    const HEAD_A = PREFIX + '0'.repeat(28);
    /** Shares HEAD_A's 12-hex prefix; only the full 40-hex sha tells them apart. */
    const HEAD_A2 = PREFIX + '1'.repeat(28);
    const HEAD_B = 'def456def456' + '2'.repeat(28);
    const HEAD_C = '0f1e2d3c4b5a' + '3'.repeat(28);
    const WAIT = { projectId: 'proj-1', workOrderId: 'wo-7', runId: 'run-42', prNumber: 12, headSha: HEAD_A } as const;
    const CLEAR = { projectId: 'proj-1', runId: 'run-42' } as const;

    const summaryOf = (headSha: string, ordinal: number, pr = '#12', earlier: readonly string[] = []): string =>
      `The conductor is waiting on run-42 (PR ${pr}) at pre-merge pending at head ${headSha}: it needs an independent pre-merge review receipt at that head, then \`fleet-v2 conductor premerge attest --run run-42 --yes\`${earlier.length === 0 ? '' : ` (earlier heads: ${earlier.join(' ')})`} (wait ${ordinal}).`;

    /** Real coordination use cases over one shared store: what two conductor processes share. */
    function sharedStore() {
      const itemRepo = new AttentionItemRepositoryAdapter();
      let tick = 0;
      const clock = { nowIso: () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString() };
      let ids = 0;
      const record = new RecordAttentionItemUseCase({ itemRepo, clock, ids: { newItemId: () => `att-${++ids}` } });
      const clear = new ClearAttentionItemUseCase({ itemRepo, clock });
      const save = vi.spyOn(itemRepo, 'save');
      return {
        save,
        adapter: () =>
          new LaneRunParkNoticeAdapter({
            recordAttentionItem: (body, actor) => record.recordAttentionItem(body, actor),
            clearAttentionItem: (request, via, actor) =>
              clear.clearAttentionItem(
                request as Parameters<typeof clear.clearAttentionItem>[0],
                via as Parameters<typeof clear.clearAttentionItem>[1],
                actor,
              ),
          }),
        items: () => itemRepo.list(),
      };
    }

    it('refuses as not-configured when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'refused', reason: 'not-configured' });
      expect(await new LaneRunParkNoticeAdapter({}).recordPremergeWaitAttention(WAIT)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('raises one fixed summary naming the run, PR number, full head and the attest command', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledWith(
        {
          projectId: 'proj-1',
          kind: 'conductor-premerge-wait',
          subject: { kind: 'run', ref: 'run-42' },
          workOrderId: 'wo-7',
          summary: summaryOf(HEAD_A, 1),
        },
        'conductor',
      );
      const summary = String((recordAttentionItem.mock.calls[0]?.[0] as { summary: string }).summary);
      expect(summary).toContain('run-42');
      expect(summary).toContain('#12');
      expect(summary).toContain(HEAD_A);
      expect(summary).toContain('`fleet-v2 conductor premerge attest --run run-42 --yes`');
    });

    it('names an unknown PR number as unknown', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordPremergeWaitAttention({ ...WAIT, prNumber: null });
      expect(recordAttentionItem.mock.calls[0]?.[0]).toMatchObject({ summary: summaryOf(HEAD_A, 1, 'unknown') });
    });

    it('refuses null, throwing-getter, and malformed requests with invalid-request without raising', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const refused = { outcome: 'refused', reason: 'invalid-request' };
      expect(await adapter.recordPremergeWaitAttention(null as never)).toEqual(refused);
      expect(await adapter.recordPremergeWaitAttention(undefined as never)).toEqual(refused);

      for (const field of ['projectId', 'workOrderId', 'runId', 'prNumber', 'headSha'] as const) {
        const hostile = { ...WAIT };
        Object.defineProperty(hostile, field, {
          enumerable: true,
          get: () => {
            throw new Error('getter ran');
          },
        });
        expect(await adapter.recordPremergeWaitAttention(hostile)).toEqual(refused);
      }
      const throwingProxy = new Proxy(
        { ...WAIT },
        {
          getOwnPropertyDescriptor: () => {
            throw new Error('trap ran');
          },
        },
      );
      expect(await adapter.recordPremergeWaitAttention(throwingProxy)).toEqual(refused);

      for (const headSha of [HEAD_A.slice(0, 12), HEAD_A.slice(0, 39), HEAD_A + '0', HEAD_A.toUpperCase(), 'g'.repeat(40), '']) {
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, headSha })).toEqual(refused);
      }
      for (const prNumber of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '7', undefined]) {
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, prNumber } as never)).toEqual(refused);
      }
      for (const field of ['projectId', 'workOrderId', 'runId'] as const) {
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, [field]: '' })).toEqual(refused);
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, [field]: 7 } as never)).toEqual(refused);
      }
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('refuses non-plain and inherited-field requests with invalid-request', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const refused = { outcome: 'refused', reason: 'invalid-request' };
      class WaitRequest {
        readonly projectId = WAIT.projectId;
        readonly workOrderId = WAIT.workOrderId;
        readonly runId = WAIT.runId;
        readonly prNumber = WAIT.prNumber;
        readonly headSha = WAIT.headSha;
      }
      expect(await adapter.recordPremergeWaitAttention(new WaitRequest())).toEqual(refused);
      expect(await adapter.recordPremergeWaitAttention(Object.assign([], WAIT) as never)).toEqual(refused);
      expect(await adapter.recordPremergeWaitAttention(Object.create(WAIT) as never)).toEqual(refused);
      expect(await adapter.recordPremergeWaitAttention(Object.create(null, { projectId: { value: 'proj-1' } }) as never)).toEqual(refused);
      expect(await adapter.recordPremergeWaitAttention('run-42' as never)).toEqual(refused);
      const nullPrototype = Object.assign(Object.create(null), WAIT);
      expect(await adapter.recordPremergeWaitAttention(nullPrototype)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(1);
    });

    it('maps a refused delegate answer, unknown outcome, and a throw to refused unreadable', async () => {
      const unreadable = { outcome: 'refused', reason: 'unreadable' };
      for (const answer of [{ outcome: 'refused', code: 'request', reason: 'bad' }, null, undefined, 'raised', { outcome: 'mystery' }, {}]) {
        const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => answer) });
        expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
      }
      const thrown = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
      const syncThrow = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn((_body: unknown, _actor: string): Promise<unknown> => {
          throw new Error('sync');
        }),
      });
      expect(await syncThrow.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
    });

    it('maps refreshed to exists and raised/reopened to recorded', async () => {
      const refreshed = new LaneRunParkNoticeAdapter({
        recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'refreshed', item: {}, revision: 2 })),
      });
      expect(await refreshed.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      for (const outcome of ['raised', 'reopened']) {
        const adapter = new LaneRunParkNoticeAdapter({
          recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome, item: {}, revision: 2 })),
        });
        expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      }
    });

    it('raises through the real attention use case, and a second instance at the same head writes nothing', async () => {
      const store = sharedStore();
      expect(await store.adapter().recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect(store.save).toHaveBeenCalledTimes(1);
      store.save.mockClear();

      expect(await store.adapter().recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      const items = await store.items();
      expect(items).toHaveLength(1);
      expect(items[0]?.item).toMatchObject({ kind: 'conductor-premerge-wait', state: 'open', summary: summaryOf(HEAD_A, 1) });
    });

    it('does not reopen an owner-cleared item at the same head, in either instance', async () => {
      const store = sharedStore();
      const first = store.adapter();
      await first.recordPremergeWaitAttention(WAIT);
      expect(await first.clearPremergeWaitAttention(CLEAR)).toEqual({ outcome: 'recorded' });
      store.save.mockClear();

      expect(await first.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await store.adapter().recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item.state).toBe('cleared');
    });

    it('refuses a run id that is not a plain token', async () => {
      const recordAttentionItem = vi.fn();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem, clearAttentionItem: vi.fn() });
      for (const runId of ['run 42', 'run-42`x`', 'run-42;ls', '$(x)']) {
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, runId })).toEqual({
          outcome: 'refused',
          reason: 'invalid-request',
        });
      }
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('names at most 12 earlier heads and keeps the summary inside the attention summary limit', async () => {
      const store = sharedStore();
      const adapter = store.adapter();
      const heads = Array.from({ length: 16 }, (_, i) => i.toString(16).padStart(2, '0').repeat(20));
      for (const headSha of heads) {
        await adapter.recordPremergeWaitAttention({ ...WAIT, headSha });
      }
      const summary = (await store.items())[0]?.item.summary ?? '';
      expect(summary.length).toBeLessThanOrEqual(1024);
      expect(summary).toContain(` (earlier heads: ${heads.slice(3, 15).join(' ')}) (wait 16).`);
      expect(summary).toContain(`at head ${heads[15]}:`);
    });

    it('raises a new head as the next occurrence, reopening a cleared item, from the same or a second instance', async () => {
      const store = sharedStore();
      const first = store.adapter();
      await first.recordPremergeWaitAttention(WAIT);
      expect(await first.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B })).toEqual({ outcome: 'exists' });
      expect((await store.items())[0]?.item).toMatchObject({ state: 'open', summary: summaryOf(HEAD_B, 2, '#12', [HEAD_A]) });

      await first.clearPremergeWaitAttention(CLEAR);
      expect(await first.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_C })).toEqual({ outcome: 'recorded' });
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'open',
        summary: summaryOf(HEAD_C, 3, '#12', [HEAD_A, HEAD_B]),
      });

      // A second instance has no memory of the heads, but the stored summary
      // names the heads already left: a head it does not name is new and takes
      // the next ordinal after the stored one.
      const restarted = store.adapter();
      expect(await restarted.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_A2 })).toEqual({ outcome: 'exists' });
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'open',
        summary: summaryOf(HEAD_A2, 4, '#12', [HEAD_A, HEAD_B, HEAD_C]),
      });
      expect(await restarted.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_A2 })).toEqual({ outcome: 'exists' });
      expect((await store.items())).toHaveLength(1);
    });

    it('keeps the PR number of the first raise for the whole (run, head) occurrence', async () => {
      const store = sharedStore();
      const adapter = store.adapter();
      await adapter.recordPremergeWaitAttention({ ...WAIT, prNumber: null });
      await adapter.clearPremergeWaitAttention(CLEAR);
      store.save.mockClear();
      // The caller passes the record's number for the occurrence: a repeat with
      // the same input is identical and writes nothing, even once cleared.
      expect(await store.adapter().recordPremergeWaitAttention({ ...WAIT, prNumber: null })).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item).toMatchObject({ state: 'cleared', summary: summaryOf(HEAD_A, 1, 'unknown') });
    });

    it('guards A -> B -> A: a head the run left never refreshes or reopens the newer item', async () => {
      const store = sharedStore();
      const adapter = store.adapter();
      await adapter.recordPremergeWaitAttention(WAIT);
      await adapter.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B });
      await adapter.clearPremergeWaitAttention(CLEAR);
      store.save.mockClear();

      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'cleared',
        summary: summaryOf(HEAD_B, 2, '#12', [HEAD_A]),
      });
    });

    it('guards A -> B -> A across instances while B is open: a fresh adapter never overwrites the newer item', async () => {
      const store = sharedStore();
      const first = store.adapter();
      await first.recordPremergeWaitAttention(WAIT);
      await first.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B });
      store.save.mockClear();

      const restarted = store.adapter();
      expect(await restarted.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await restarted.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'open',
        summary: summaryOf(HEAD_B, 2, '#12', [HEAD_A]),
      });
    });

    it('guards A -> B -> A after the ordinal memory was evicted: the stored summary still names the old head', async () => {
      const store = sharedStore();
      const adapter = store.adapter();
      await adapter.recordPremergeWaitAttention(WAIT);
      await adapter.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B });
      // Enough other runs to push run-42 out of the per-instance memory.
      for (let index = 0; index < 300; index += 1) {
        await adapter.recordPremergeWaitAttention({ ...WAIT, runId: `run-evict-${index}` });
      }
      store.save.mockClear();

      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      const item = (await store.items()).find((entry) => entry.item.subject.ref === 'run-42')?.item;
      expect(item).toMatchObject({ state: 'open', summary: summaryOf(HEAD_B, 2, '#12', [HEAD_A]) });
    });

    it('guards A -> B -> A across instances: a fresh adapter never reopens the cleared item at the old head', async () => {
      const store = sharedStore();
      const first = store.adapter();
      await first.recordPremergeWaitAttention(WAIT);
      await first.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B });
      await first.clearPremergeWaitAttention(CLEAR);
      store.save.mockClear();

      // A second instance has no memory of head A, so its first sight of it
      // proposes a lower ordinal than the stored head B holds; the cleared
      // holder must never be bumped above or reopened, in either pass.
      const restarted = store.adapter();
      expect(await restarted.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await restarted.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'cleared',
        summary: summaryOf(HEAD_B, 2, '#12', [HEAD_A]),
      });
      expect((await store.items())).toHaveLength(1);
    });

    it('keys on the full 40-hex head: A, A2 sharing a 12-hex prefix, then A again keeps its first ordinal', async () => {
      const store = sharedStore();
      const adapter = store.adapter();
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect((await store.items())[0]?.item.summary).toBe(summaryOf(HEAD_A, 1));
      expect(await adapter.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_A2 })).toEqual({ outcome: 'exists' });
      expect((await store.items())[0]?.item.summary).toBe(summaryOf(HEAD_A2, 2, '#12', [HEAD_A]));
      await adapter.clearPremergeWaitAttention(CLEAR);
      store.save.mockClear();

      // Repeating A keeps ordinal 1 (below A2's 2): no new ordinal, no reopen.
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await adapter.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_A2 })).toEqual({ outcome: 'exists' });
      expect(store.save).not.toHaveBeenCalled();
      expect((await store.items())[0]?.item).toMatchObject({
        state: 'cleared',
        summary: summaryOf(HEAD_A2, 2, '#12', [HEAD_A]),
      });
    });

    it('bounds the ordinal memory without throwing', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      for (let index = 0; index < 300; index += 1) {
        await adapter.recordPremergeWaitAttention({ ...WAIT, runId: `run-${index}` });
      }
      for (let index = 0; index < 80; index += 1) {
        const headSha = index.toString(16).padStart(12, '0') + '4'.repeat(28);
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, headSha })).toEqual({ outcome: 'recorded' });
      }
      expect(recordAttentionItem).toHaveBeenCalledTimes(380);
    });
  });

  describe('clearPremergeWaitAttention', () => {
    const CLEAR = { projectId: 'proj-1', runId: 'run-42' } as const;

    it('refuses as not-configured when the clear delegate is unbound', async () => {
      expect(await new LaneRunParkNoticeAdapter().clearPremergeWaitAttention(CLEAR)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
      expect(await new LaneRunParkNoticeAdapter({ recordAttentionItem: attentionDelegate() }).clearPremergeWaitAttention(CLEAR)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('refuses null, non-plain and malformed requests without clearing', async () => {
      const clearAttentionItem = vi.fn(async (_request: unknown, _via: string, _actor: string) => ({ outcome: 'cleared' }));
      const adapter = new LaneRunParkNoticeAdapter({ clearAttentionItem });
      const refused = { outcome: 'refused', reason: 'invalid-request' };
      expect(await adapter.clearPremergeWaitAttention(null as never)).toEqual(refused);
      expect(await adapter.clearPremergeWaitAttention({ ...CLEAR, runId: '' })).toEqual(refused);
      expect(await adapter.clearPremergeWaitAttention(Object.create(CLEAR) as never)).toEqual(refused);
      const hostile = { ...CLEAR };
      Object.defineProperty(hostile, 'projectId', {
        enumerable: true,
        get: () => {
          throw new Error('getter ran');
        },
      });
      expect(await adapter.clearPremergeWaitAttention(hostile)).toEqual(refused);
      expect(clearAttentionItem).not.toHaveBeenCalled();
    });

    it('resolves the run item as the conductor via machine and maps the answer', async () => {
      const clearAttentionItem = vi.fn(async (_request: unknown, _via: string, _actor: string) => ({ outcome: 'cleared' }));
      const adapter = new LaneRunParkNoticeAdapter({ clearAttentionItem });
      expect(await adapter.clearPremergeWaitAttention(CLEAR)).toEqual({ outcome: 'recorded' });
      expect(clearAttentionItem).toHaveBeenCalledWith(
        {
          action: 'resolve',
          projectId: 'proj-1',
          kind: 'conductor-premerge-wait',
          subject: { kind: 'run', ref: 'run-42' },
          reason: 'resolved',
        },
        'machine',
        'conductor',
      );
      for (const outcome of ['unchanged', 'not-found']) {
        const quiet = new LaneRunParkNoticeAdapter({ clearAttentionItem: vi.fn(async () => ({ outcome })) });
        expect(await quiet.clearPremergeWaitAttention(CLEAR)).toEqual({ outcome: 'exists' });
      }
    });

    it('maps a refused, null, unknown or thrown delegate answer to refused unreadable', async () => {
      for (const answer of [{ outcome: 'refused', code: 'request', reason: 'bad' }, null, { outcome: 'mystery' }]) {
        const adapter = new LaneRunParkNoticeAdapter({ clearAttentionItem: vi.fn(async () => answer) });
        expect(await adapter.clearPremergeWaitAttention(CLEAR)).toEqual({ outcome: 'refused', reason: 'unreadable' });
      }
      const thrown = new LaneRunParkNoticeAdapter({
        clearAttentionItem: vi.fn(async () => {
          throw new Error('store down');
        }),
      });
      expect(await thrown.clearPremergeWaitAttention(CLEAR)).toEqual({ outcome: 'refused', reason: 'unreadable' });
    });
  });
});

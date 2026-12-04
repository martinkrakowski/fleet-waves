import { describe, expect, it, vi } from 'vitest';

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

  describe('recordPremergeWaitAttention', () => {
    const HEAD_A = 'a'.repeat(40);
    const HEAD_B = 'b'.repeat(40);
    const WAIT = {
      projectId: 'proj-1',
      workOrderId: 'wo-7',
      runId: 'run-42',
      prNumber: 7,
      headSha: HEAD_A,
    } as const;

    it('refuses as not-configured when unbound', async () => {
      const adapter = new LaneRunParkNoticeAdapter();
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({
        outcome: 'refused',
        reason: 'not-configured',
      });
    });

    it('raises conductor-premerge-wait naming run id, PR number, full head sha, and attest command', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(1);
      const [body, actor] = recordAttentionItem.mock.calls[0]!;
      expect(actor).toBe('conductor');
      expect(body).toMatchObject({
        projectId: 'proj-1',
        kind: 'conductor-premerge-wait',
        subject: { kind: 'run', ref: 'run-42' },
        workOrderId: 'wo-7',
      });
      const summary = (body as { summary: string }).summary;
      expect(summary.length).toBeLessThan(1024);
      expect(summary).toMatch(/^[\x20-\x7e]+$/);
      expect(summary).toContain('run-42');
      expect(summary).toContain('PR #7');
      expect(summary).toContain(HEAD_A);
      expect(summary).toContain('fleet-v2 conductor premerge attest --run run-42 --yes');
    });

    it('names PR pending when the PR number is not yet known', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordPremergeWaitAttention({ ...WAIT, prNumber: null });
      expect((recordAttentionItem.mock.calls[0]![0] as { summary: string }).summary).toContain('PR pending');
    });

    it('dedupes repeat calls at the same (projectId, runId, headSha) without calling recordAttentionItem again', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(1);
      expect(await adapter.recordPremergeWaitAttention({ ...WAIT, runId: 'run-43' })).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(2);
    });

    it('raises a new attention item when headSha changes for the same run', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      await adapter.recordPremergeWaitAttention(WAIT);
      expect(await adapter.recordPremergeWaitAttention({ ...WAIT, headSha: HEAD_B })).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(2);
      expect((recordAttentionItem.mock.calls[1]![0] as { summary: string }).summary).toContain(HEAD_B);
    });

    it('maps a refreshed answer to exists and remembers the head', async () => {
      const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'refreshed' }));
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'exists' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(1);
    });

    it('refuses invalid headSha or invalid prNumber with invalid-request without calling recordAttentionItem', async () => {
      const recordAttentionItem = attentionDelegate();
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const invalid = [
        { headSha: 'a'.repeat(39) },
        { headSha: 'A'.repeat(40) },
        { headSha: 'a'.repeat(12) },
        { prNumber: 0 },
        { prNumber: -1 },
        { prNumber: 1.5 },
        { prNumber: Number.NaN },
        { prNumber: Number.MAX_SAFE_INTEGER + 1 },
      ];
      for (const override of invalid) {
        expect(await adapter.recordPremergeWaitAttention({ ...WAIT, ...override })).toEqual({
          outcome: 'refused',
          reason: 'invalid-request',
        });
      }
      expect(recordAttentionItem).not.toHaveBeenCalled();
    });

    it('maps refused or throwing delegate to refused unreadable without caching in dedupe map', async () => {
      const answers: unknown[] = [{ outcome: 'refused' }, 'throw', null, { outcome: 'raised' }];
      const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => {
        const next = answers.shift();
        if (next === 'throw') {
          throw new Error('store down');
        }
        return next;
      });
      const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
      const unreadable = { outcome: 'refused', reason: 'unreadable' };
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual(unreadable);
      expect(recordAttentionItem).toHaveBeenCalledTimes(3);
      expect(await adapter.recordPremergeWaitAttention(WAIT)).toEqual({ outcome: 'recorded' });
      expect(recordAttentionItem).toHaveBeenCalledTimes(4);
    });
  });
});

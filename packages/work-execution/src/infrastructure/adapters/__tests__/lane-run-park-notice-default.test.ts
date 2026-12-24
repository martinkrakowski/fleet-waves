import { describe, expect, it, vi } from 'vitest';

import {
  AskOwnerQuestionUseCase,
  CoordinationRequestRepositoryAdapter,
  OwnerQuestionRepositoryAdapter,
} from '@fleet/operator-coordination';

import { LaneRunParkNoticeAdapter, PARK_QUESTION_REASONS } from '../LaneRunParkNoticeAdapter.adapter.js';

const STOP_APPLY = { optionId: 'stop', atExpiry: 'apply' };
const ASKED_AT = '2026-12-22T10:00:00.000Z';

function requestFor(reason: string) {
  return {
    key: `park:proj-1:wo-7:${reason}`,
    projectId: 'proj-1',
    workOrderId: 'wo-7',
    runId: 'run-42',
    reason,
  };
}

async function askedBody(reason: string): Promise<Record<string, unknown>> {
  const askOwnerQuestion = vi.fn(async (_ask: unknown) => ({ outcome: 'asked', question: { questionId: 'q-1' } }));
  const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion });
  await adapter.askParkQuestion(requestFor(reason));
  expect(askOwnerQuestion).toHaveBeenCalledTimes(1);
  return askOwnerQuestion.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe('LaneRunParkNoticeAdapter park question default', () => {
  it('asks a parked run with a default that leaves it parked', async () => {
    for (const reason of ['blocker-after-round-2', 'seat-plan-exhausted', 'escalation-seat-unavailable']) {
      const ask = await askedBody(reason);
      expect(ask.defaultAnswer, reason).toEqual(STOP_APPLY);
      expect('expiresAt' in ask, reason).toBe(false);
    }
  });

  it('escalates a merge, an ambiguous outcome and a one-way door instead of applying a default', async () => {
    for (const reason of ['owner-merge', 'ambiguous', 'one-way-door']) {
      const ask = await askedBody(reason);
      expect(ask.defaultAnswer, reason).toEqual({ optionId: 'resume', atExpiry: 'escalate' });
    }
  });

  it('escalates a reason whose stop option releases the work order', async () => {
    for (const reason of ['fix-seats-exhausted', 'fix-no-progress']) {
      const ask = await askedBody(reason);
      expect(ask.defaultAnswer, reason).toEqual({ optionId: 'stop', atExpiry: 'escalate' });
    }
  });

  it('escalates a park reason that is not in the closed list', async () => {
    const applied = [];
    for (const reason of PARK_QUESTION_REASONS) {
      const ask = await askedBody(reason);
      if ((ask.defaultAnswer as { atExpiry: string }).atExpiry === 'apply') {
        applied.push(reason);
      }
    }
    expect(applied.sort()).toEqual(['blocker-after-round-2', 'escalation-seat-unavailable', 'seat-plan-exhausted']);
    const unknown = vi.fn(async (_ask: unknown) => ({ outcome: 'asked' }));
    const result = await new LaneRunParkNoticeAdapter({ askOwnerQuestion: unknown }).askParkQuestion(
      requestFor('some-new-reason'),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'unknown-reason' });
    expect(unknown).not.toHaveBeenCalled();
  });

  it('is accepted by the ask use case with an expiry filled in', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new CoordinationRequestRepositoryAdapter(),
      clock: { nowIso: () => ASKED_AT },
    });
    const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion: (ask) => useCase.execute(ask) });
    for (const reason of ['seat-plan-exhausted', 'fix-no-progress', 'owner-merge']) {
      const result = await adapter.askParkQuestion(requestFor(reason));
      expect(result.outcome, reason).toBe('recorded');
    }
    const stored = await repo.findByIdempotencyKey(requestFor('seat-plan-exhausted').key);
    expect(stored?.defaultAnswer).toEqual(STOP_APPLY);
    expect(stored?.expiresAt).toBe('2026-12-29T10:00:00.000Z');
  });
});

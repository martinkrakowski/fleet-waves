/**
 * The park question as the real ask use case and the real question store take
 * it: every park reason must be stored and readable.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AskOwnerQuestionUseCase,
  CoordinationRequestRepositoryAdapter,
  OwnerQuestionRepositoryAdapter,
} from '@fleet/operator-coordination';

import { LaneRunParkNoticeAdapter, PARK_QUESTION_REASONS } from '../LaneRunParkNoticeAdapter.adapter.js';

const CANNOT_CONTINUE = ['one-way-door', 'fix-no-progress', 'fix-seats-exhausted'] as const;
const RUN_ID = 'run-01JB0000000000000000000000';
const KEY = `${RUN_ID}/park@1`;
const QUESTION_ID = `park-question:${KEY}`;

describe('a park question in the question store', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'park-question-'));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  /** Ask with the real use case, then read the record back from a fresh store. */
  async function storedQuestion(reason: string) {
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: new OwnerQuestionRepositoryAdapter({ stateDir }),
      requestRepo: new CoordinationRequestRepositoryAdapter({ stateDir }),
      clock: { nowIso: () => '2026-10-27T10:00:00.000Z' },
    });
    const adapter = new LaneRunParkNoticeAdapter({ askOwnerQuestion: (request) => ask.execute(request) });
    const request = { key: KEY, projectId: 'proj-1', workOrderId: 'wo-example-1', runId: RUN_ID, reason, parkCount: 1 };
    const result = await adapter.askParkQuestion(request);
    const stored = await new OwnerQuestionRepositoryAdapter({ stateDir }).get(QUESTION_ID);
    return { result, stored };
  }

  it.each(PARK_QUESTION_REASONS)('%s is stored by the ask use case as an open two-way question', async (reason) => {
    const { result, stored } = await storedQuestion(reason);
    expect(result).toEqual({ outcome: 'recorded', questionId: QUESTION_ID });
    expect(stored).toMatchObject({ questionId: QUESTION_ID, state: 'open', doorKind: 'two-way' });
    expect(stored?.title).toContain(`(${reason})`);
  });

  it.each(CANNOT_CONTINUE)('offers stop and leave, and never resume, for a %s park', async (reason) => {
    const { stored } = await storedQuestion(reason);
    expect(stored?.options).toEqual([
      {
        id: 'stop',
        label: 'Stop the run',
        consequence:
          'The lane run stops; its work order is released once no slot or other run still holds it, and the lane is re-run under a new work order.',
      },
      {
        id: 'leave',
        label: 'Leave the run parked',
        consequence: 'Nothing changes; the work order stays held until the run is stopped.',
      },
    ]);
    expect(stored?.recommendation?.optionId).toBe('stop');
  });

  it.each([
    ['one-way-door', 'A resume is refused at a one-way door; the decision itself is made outside this question.'],
    ['fix-no-progress', 'A resume re-collects the same unchanged head and parks again.'],
    ['fix-seats-exhausted', 'Every fix seat in the plan was tried this round; a resume would fail at once.'],
  ])('gives a %s park its own recommendation text', async (reason, because) => {
    const { stored } = await storedQuestion(reason);
    expect(stored?.recommendation).toEqual({ optionId: 'stop', because });
  });
});

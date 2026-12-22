/**
 * Default-answer expiry tests for ExpireOwnerQuestionsUseCase.
 *
 * A two-way question whose default answer applies at expiry is answered with
 * that default at the clock's time; an escalated or one-way question keeps
 * its default unanswered and stays open; a lost revision race is left for the
 * next run; a question with no default still expires as before. The clock is
 * always injected.
 */

import { describe, expect, it } from 'vitest';

import type { OwnerQuestionRecord } from '../../../domain/owner-question-records.js';
import { OwnerQuestion } from '../../../domain/entities/OwnerQuestion.js';
import type { OwnerQuestionClock } from '../../ports/in/AskOwnerQuestionPort.in-port.js';
import { OwnerQuestionRevisionConflictError } from '../../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import type {
  OwnerQuestionListQuery,
  OwnerQuestionRepositoryPort,
} from '../../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import { ExpireOwnerQuestionsUseCase } from '../ExpireOwnerQuestionsUseCase.use-case.js';

const NOW_ISO = '2026-10-16T12:00:00.000Z';

function clock(at: string = NOW_ISO): OwnerQuestionClock {
  return { nowIso: () => at };
}

class FakeOwnerQuestionRepo implements OwnerQuestionRepositoryPort {
  readonly records = new Map<string, OwnerQuestionRecord>();
  saveCalls = 0;
  readonly savedWithExpectedRevision: number[] = [];
  failNextSaveWith: OwnerQuestionRevisionConflictError | null = null;
  readonly queries: OwnerQuestionListQuery[] = [];

  async save(record: OwnerQuestionRecord, expectedRevision: number): Promise<void> {
    this.saveCalls += 1;
    this.savedWithExpectedRevision.push(expectedRevision);
    const stored = this.records.get(record.questionId);
    const freshRevision = stored === undefined ? 0 : stored.revision;
    if (expectedRevision !== freshRevision) {
      throw new OwnerQuestionRevisionConflictError(
        record.questionId,
        record.revision,
        `stored revision ${freshRevision} does not match expected revision ${expectedRevision}`,
      );
    }
    if (this.failNextSaveWith !== null) {
      const failure = this.failNextSaveWith;
      this.failNextSaveWith = null;
      throw failure;
    }
    if (record.revision !== expectedRevision + 1) {
      throw new Error(
        `fake repo requires record revision ${expectedRevision + 1} with expected revision ${expectedRevision}, got ${record.revision}`,
      );
    }
    this.records.set(record.questionId, record);
  }

  async get(questionId: string): Promise<OwnerQuestionRecord | null> {
    return this.records.get(questionId) ?? null;
  }

  async list(query?: OwnerQuestionListQuery): Promise<readonly OwnerQuestionRecord[]> {
    this.queries.push(query ?? {});
    return [...this.records.values()].filter((record) => {
      return query?.state === undefined || record.state === query.state;
    });
  }

  async findByIdempotencyKey(key: string): Promise<OwnerQuestionRecord | null> {
    return [...this.records.values()].find((r) => r.idempotencyKey === key) ?? null;
  }
}

/** A parked run's own stop question: the only shape an applied default may answer. */
function parkedRunRecord(overrides: Partial<OwnerQuestionRecord> = {}): OwnerQuestionRecord {
  return {
    questionId: 'park-question:run-7',
    revision: 1,
    askedBy: 'orchestrator',
    title: 'Should the parked run stop?',
    body: 'The run parked for an owner answer and its wait is over.',
    options: [
      { id: 'stop', label: 'Stop the run', consequence: 'The run ends here, unreleased.' },
      { id: 'hold', label: 'Keep waiting', consequence: 'The run stays parked.' },
    ],
    recommendation: { optionId: 'stop', because: 'An unattended parked run should not linger.' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [{ kind: 'lane', ref: 'run-7' }],
    state: 'open',
    askedAt: '2026-10-16T10:00:00.000Z',
    expiresAt: '2026-10-16T11:59:59.000Z',
    defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
}

describe('ExpireOwnerQuestionsUseCase default answers', () => {
  function setup(records: OwnerQuestionRecord[]) {
    const repo = new FakeOwnerQuestionRepo();
    for (const record of records) {
      repo.records.set(record.questionId, record);
    }
    const useCase = new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo: repo, clock: clock() });
    return { repo, useCase };
  }

  it('answers a parked-run question with its default once the expiry has passed', async () => {
    const { repo, useCase } = setup([parkedRunRecord()]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.defaulted.map((question) => question.questionId)).toEqual([
      'park-question:run-7',
    ]);
    expect(result.expired).toHaveLength(0);
    expect(result.overdue).toHaveLength(0);
    expect(result.unchanged).toHaveLength(0);
    const stored = repo.records.get('park-question:run-7');
    expect(stored?.state).toBe('answered');
    expect(stored?.revision).toBe(2);
    expect(stored?.answer).toEqual({
      shape: 'answer',
      optionId: 'stop',
      text: null,
      reason: null,
      questionRevision: 1,
      answeredVia: 'default',
      answeredAt: NOW_ISO,
      sessionId: null,
      actor: 'default-rule',
    });
    expect(repo.savedWithExpectedRevision).toEqual([1]);
    // The written record is one the domain still accepts as stored.
    expect(OwnerQuestion.fromRecord(stored!).getState()).toBe('answered');
  });

  it('keeps an escalated question open and lists it as overdue', async () => {
    const { repo, useCase } = setup([
      parkedRunRecord({
        questionId: 'park-question:run-8',
        defaultAnswer: { optionId: 'stop', atExpiry: 'escalate' },
      }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.overdue.map((question) => question.questionId)).toEqual([
      'park-question:run-8',
    ]);
    expect(result.defaulted).toHaveLength(0);
    expect(result.expired).toHaveLength(0);
    expect(result.unchanged).toHaveLength(0);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('park-question:run-8')?.state).toBe('open');
  });

  it('never answers a one-way question by default', async () => {
    const { repo, useCase } = setup([
      parkedRunRecord({
        questionId: 'q-one-way-default',
        doorKind: 'one-way',
        linkedRequestId: 'request-9',
        defaultAnswer: { optionId: 'stop', atExpiry: 'apply' },
      }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.overdue.map((question) => question.questionId)).toEqual([
      'q-one-way-default',
    ]);
    expect(result.defaulted).toHaveLength(0);
    expect(result.expired).toHaveLength(0);
    expect(result.unchanged).toHaveLength(0);
    expect(repo.saveCalls).toBe(0);
    const stored = repo.records.get('q-one-way-default');
    expect(stored?.state).toBe('open');
    expect(stored?.answer).toBeNull();
  });

  it('leaves a question with time left unchanged', async () => {
    const { repo, useCase } = setup([
      parkedRunRecord({ questionId: 'park-question:run-9', expiresAt: '2026-10-16T12:00:01.000Z' }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.unchanged.map((question) => question.questionId)).toEqual([
      'park-question:run-9',
    ]);
    expect(result.defaulted).toHaveLength(0);
    expect(result.expired).toHaveLength(0);
    expect(result.overdue).toHaveLength(0);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('park-question:run-9')?.state).toBe('open');
  });

  it('leaves a question whose save loses a revision race for the next run without calling it answered', async () => {
    const { repo, useCase } = setup([parkedRunRecord()]);
    repo.failNextSaveWith = new OwnerQuestionRevisionConflictError(
      'park-question:run-7',
      2,
      'lost race',
    );
    const result = await useCase.expireOwnerQuestions();
    expect(result.unchanged.map((question) => question.questionId)).toEqual([
      'park-question:run-7',
    ]);
    expect(result.defaulted).toHaveLength(0);
    expect(result.expired).toHaveLength(0);
    expect(result.overdue).toHaveLength(0);
    const stored = repo.records.get('park-question:run-7');
    expect(stored?.state).toBe('open');
    expect(stored?.answer).toBeNull();
  });

  it('still expires a question that has no default answer', async () => {
    const { repo, useCase } = setup([
      parkedRunRecord({ questionId: 'park-question:run-10', defaultAnswer: undefined }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired.map((question) => question.questionId)).toEqual([
      'park-question:run-10',
    ]);
    expect(result.defaulted).toHaveLength(0);
    expect(result.overdue).toHaveLength(0);
    expect(result.unchanged).toHaveLength(0);
    expect(repo.records.get('park-question:run-10')?.state).toBe('expired');
  });
});

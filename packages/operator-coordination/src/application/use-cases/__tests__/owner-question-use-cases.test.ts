/**
 * Lane Q1b unit tests for the owner-question use cases.
 *
 * Every refusal path, answer idempotency, the revision conflict, one-way
 * answering only through the decision transport, and the invariant that no
 * step here ever writes a coordination request. The clock is always injected.
 */

import { describe, expect, it } from 'vitest';

import type {
  CoordinationRequestRecord,
} from '../../../domain/coordination-records.js';
import {
  OWNER_QUESTION_RECORD_VERSION,
  type OwnerQuestionRecord,
} from '../../../domain/owner-question-records.js';
import { OwnerQuestion } from '../../../domain/entities/OwnerQuestion.js';
import type { OwnerQuestionClock } from '../../ports/in/AskOwnerQuestionPort.in-port.js';
import type {
  AcknowledgeOwnerAnswerRequest,
} from '../../ports/in/AcknowledgeOwnerAnswerPort.in-port.js';
import type { AnswerOwnerQuestionRequest } from '../../ports/in/AnswerOwnerQuestionPort.in-port.js';
import type { AskOwnerQuestionRequest } from '../../ports/in/AskOwnerQuestionPort.in-port.js';
import type { CoordinationRequestRepositoryPort } from '../../ports/out/CoordinationRequestRepositoryPort.out-port.js';
import type {
  DecisionAnswer,
  DecisionAnswerQuery,
  DecisionTransportPort,
} from '../../ports/out/DecisionTransportPort.out-port.js';
import { OwnerQuestionRevisionConflictError } from '../../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import { OwnerQuestionRepositoryAdapter } from '../../../infrastructure/adapters/OwnerQuestionRepositoryAdapter.adapter.js';
import type {
  OwnerQuestionListQuery,
  OwnerQuestionRepositoryPort,
} from '../../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import { AcknowledgeOwnerAnswerUseCase } from '../AcknowledgeOwnerAnswerUseCase.use-case.js';
import { AnswerOwnerQuestionUseCase } from '../AnswerOwnerQuestionUseCase.use-case.js';
import { AskOwnerQuestionUseCase } from '../AskOwnerQuestionUseCase.use-case.js';
import { ExpireOwnerQuestionsUseCase } from '../ExpireOwnerQuestionsUseCase.use-case.js';
import { ListOwnerQuestionsUseCase } from '../ListOwnerQuestionsUseCase.use-case.js';
import { ReadOwnerQuestionUseCase } from '../ReadOwnerQuestionUseCase.use-case.js';
import { SyncOneWayOwnerQuestionsUseCase } from '../SyncOneWayOwnerQuestionsUseCase.use-case.js';

const NOW_ISO = '2026-10-16T12:00:00.000Z';

/** A clock the composition root would inject; it counts its reads. */
function clock(at: string = NOW_ISO): OwnerQuestionClock & { calls: number } {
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

/* ------------------------------------------------------------------ *
 * Test doubles
 * ------------------------------------------------------------------ */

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
    // Enforce the same revision arithmetic as the real adapter: the saved
    // record must arrive as exactly expectedRevision + 1.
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
    const sinceMs = query?.since === undefined ? null : new Date(query.since).getTime();
    return [...this.records.values()].filter((record) => {
      if (query?.state !== undefined && record.state !== query.state) {
        return false;
      }
      if (sinceMs !== null && new Date(record.askedAt).getTime() < sinceMs) {
        return false;
      }
      return true;
    });
  }

  async findByIdempotencyKey(key: string): Promise<OwnerQuestionRecord | null> {
    return [...this.records.values()].find((r) => r.idempotencyKey === key) ?? null;
  }
}

/** A coordination request repository that refuses every write: no owner
 * question use case may ever write a CoordinationRequest. */
class NeverWritingRequestRepo implements CoordinationRequestRepositoryPort {
  saveRequestCalls = 0;
  constructor(private readonly records: Map<string, CoordinationRequestRecord>) {}

  async saveRequest(): Promise<void> {
    this.saveRequestCalls += 1;
    throw new Error('a coordination request must never be written by an owner question use case');
  }

  async findRequestById(requestId: string): Promise<CoordinationRequestRecord | null> {
    return this.records.get(requestId) ?? null;
  }

  async findRequestByGrantId(): Promise<CoordinationRequestRecord | null> {
    return null;
  }

  async listRequests(): Promise<readonly CoordinationRequestRecord[]> {
    return [...this.records.values()];
  }
}

class StubDecisionTransport implements DecisionTransportPort {
  calls: DecisionAnswerQuery[] = [];
  constructor(
    private readonly answers: DecisionAnswer | Error,
  ) {}

  async readDecisionAnswer(query: DecisionAnswerQuery): Promise<DecisionAnswer> {
    this.calls.push(query);
    if (this.answers instanceof Error) {
      throw this.answers;
    }
    return this.answers;
  }
}

/* ------------------------------------------------------------------ *
 * Record factories
 * ------------------------------------------------------------------ */

const ANY_AUDIENCE = {
  schemaVersion: OWNER_QUESTION_RECORD_VERSION,
  audience: 'any' as const,
};

function twoWayRecord(overrides: Partial<OwnerQuestionRecord> = {}): OwnerQuestionRecord {
  return {
    questionId: 'q-two-way',
    revision: 1,
    askedBy: 'orchestrator',
    title: 'Which rollout door do we take?',
    body: 'Choosing the rollout path for the migration.',
    options: [
      { id: 'a', label: 'Freeze first', consequence: 'Slower but reversible.' },
      { id: 'b', label: 'Roll forward', consequence: 'Faster but commits.' },
    ],
    recommendation: { optionId: 'a', because: 'Reversibility beats speed here.' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [],
    state: 'open',
    askedAt: '2026-10-16T10:00:00.000Z',
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
}

function oneWayRecord(overrides: Partial<OwnerQuestionRecord> = {}): OwnerQuestionRecord {
  return twoWayRecord({
    questionId: 'q-one-way',
    doorKind: 'one-way',
    linkedRequestId: 'request-9',
    ...overrides,
  });
}

function requestRecord(id: string, kind: CoordinationRequestRecord['kind'] = 'action-decision'): CoordinationRequestRecord {
  return {
    id,
    projectId: 'proj-1',
    kind,
    state: 'proposed',
    actionScope: 'forge:push-and-open-pr',
    expectedHeadSha: 'commit-1',
    proposalDigest: 'prop-1',
    policyRevision: 'pol-1',
    decisionRevision: null,
    grantId: null,
    consumptions: [],
    acknowledgements: [],
    deliveryStatus: 'pending',
    deliveryGapReason: null,
    revision: 1,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };
}

function askRequest(overrides: Partial<AskOwnerQuestionRequest> = {}): AskOwnerQuestionRequest {
  return {
    questionId: 'q-new',
    askedBy: 'orchestrator',
    title: 'Which rollout door do we take?',
    body: 'Choosing the rollout path for the migration.',
    options: [
      { id: 'a', label: 'Freeze first', consequence: 'Slower but reversible.' },
      { id: 'b', label: 'Roll forward', consequence: 'Faster but commits.' },
    ],
    recommendation: { optionId: 'a', because: 'Reversibility beats speed here.' },
    doorKind: 'two-way',
    ...overrides,
  };
}

function answerRequest(
  overrides: Partial<AnswerOwnerQuestionRequest> = {},
): AnswerOwnerQuestionRequest {
  return {
    questionId: 'q-two-way',
    questionRevision: 1,
    shape: 'accept',
    answeredVia: 'web',
    ...overrides,
  };
}

function ackRequest(
  overrides: Partial<AcknowledgeOwnerAnswerRequest> = {},
): AcknowledgeOwnerAnswerRequest {
  return { questionId: 'q-two-way', by: 'orchestrator', ...overrides };
}

/* ------------------------------------------------------------------ *
 * Ask
 * ------------------------------------------------------------------ */

describe('AskOwnerQuestionUseCase', () => {
  it('asks a two-way question at revision 1 with askedAt from the injected clock', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const injectedClock = clock();
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: injectedClock,
    });
    const result = await useCase.askOwnerQuestion(askRequest());
    expect(result.outcome).toBe('asked');
    if (result.outcome !== 'asked') return;
    expect(result.question.revision).toBe(1);
    expect(result.question.state).toBe('open');
    expect(result.question.askedAt).toBe(NOW_ISO);
    expect(repo.savedWithExpectedRevision).toEqual([0]);
  });

  it('asks a one-way question that references an existing action-decision request', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const requests = new Map([[ 'request-9', requestRecord('request-9') ]]);
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(requests),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(
      askRequest({
        doorKind: 'one-way',
        linkedRequestId: 'request-9',
        blocks: [{ kind: 'lane', ref: 'lane-7' }],
      }),
    );
    expect(result.outcome).toBe('asked');
    expect(repo.saveCalls).toBe(1);
  });

  it('accepts a one-way question referencing an existing policy-proposal request', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const requests = new Map([[
      'request-9',
      requestRecord('request-9', 'policy-proposal'),
    ]]);
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(requests),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(
      askRequest({ doorKind: 'one-way', linkedRequestId: 'request-9' }),
    );
    expect(result.outcome).toBe('asked');
  });

  it('refuses a one-way question whose linked request is not recorded', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(
      askRequest({ doorKind: 'one-way', linkedRequestId: 'request-9' }),
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'the linked request was not found or is not an action-decision or policy-proposal',
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses a one-way question whose linked request is a relay, not a decision', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const requests = new Map([[ 'request-9', requestRecord('request-9', 'relay') ]]);
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(requests),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(
      askRequest({ doorKind: 'one-way', linkedRequestId: 'request-9' }),
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: expect.stringContaining('action-decision or policy-proposal'),
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses a record the domain rejects and stores nothing', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(
      askRequest({ options: [{ id: 'a', label: 'Only', consequence: 'One path.' }] }),
    );
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses when the save loses a revision race', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.failNextSaveWith = new OwnerQuestionRevisionConflictError('q-new', 1, 'lost race');
    const useCase = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: clock(),
    });
    const result = await useCase.askOwnerQuestion(askRequest());
    expect(result.outcome).toBe('refused');
  });

  it('is not implemented without dependencies', async () => {
    const useCase = new AskOwnerQuestionUseCase();
    await expect(useCase.execute(askRequest())).rejects.toThrow(/Not implemented/);
  });
});

/* ------------------------------------------------------------------ *
 * Answer
 * ------------------------------------------------------------------ */

describe('AnswerOwnerQuestionUseCase', () => {
  function setup(record: OwnerQuestionRecord) {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set(record.questionId, record);
    const useCase = new AnswerOwnerQuestionUseCase({ ownerQuestionRepo: repo, clock: clock() });
    return { repo, useCase };
  }

  it('answers an open two-way question at the current revision with the clock moment', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(answerRequest({ shape: 'answer', optionId: 'b' }));
    expect(result.outcome).toBe('answered');
    if (result.outcome !== 'answered') return;
    expect(result.replayed).toBe(false);
    expect(result.question.state).toBe('answered');
    expect(result.question.answer?.optionId).toBe('b');
    expect(result.question.answer?.answeredAt).toBe(NOW_ISO);
    expect(result.question.answer?.questionRevision).toBe(1);
    expect(result.question.revision).toBe(2);
    expect(repo.records.get('q-two-way')?.revision).toBe(2);
    expect(repo.savedWithExpectedRevision).toEqual([1]);
  });

  it('moves a reject answer to the rejected state', async () => {
    const { useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ shape: 'reject', reason: 'not now' }),
    );
    expect(result.outcome).toBe('answered');
    if (result.outcome !== 'answered') return;
    expect(result.question.state).toBe('rejected');
    expect(result.question.answer?.shape).toBe('reject');
    expect(result.question.answer?.reason).toBe('not now');
  });

  it('refuses a one-way question: only a signed owner decision answers it', async () => {
    const { useCase } = setup(oneWayRecord());
    const result = await useCase.answerOwnerQuestion(answerRequest({ questionId: 'q-one-way' }));
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'one-way questions are answered only by a signed owner decision',
    });
  });

  it('refuses an answer whose revision is not the current revision', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(answerRequest({ questionRevision: 2 }));
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('replays the same answer idempotently without a second write', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const first = await useCase.answerOwnerQuestion(answerRequest());
    const second = await useCase.answerOwnerQuestion(answerRequest());
    expect(first).toMatchObject({ outcome: 'answered', replayed: false });
    expect(second).toMatchObject({ outcome: 'answered', replayed: true, question: first.outcome === 'answered' ? first.question : undefined });
    expect(repo.saveCalls).toBe(1);
  });

  it('refuses a different answer for an already answered revision', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    await useCase.answerOwnerQuestion(answerRequest());
    const different = await useCase.answerOwnerQuestion(
      answerRequest({ shape: 'answer', optionId: 'b' }),
    );
    expect(different.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(1);
  });

  it('refuses an answer the domain rejects, without saving', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ shape: 'accept', reason: 'accept carries no reason' }),
    );
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses an answer for an unknown question', async () => {
    const { useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(answerRequest({ questionId: 'q-unknown' }));
    expect(result.outcome).toBe('refused');
  });

  it('refuses an answer on an expired question', async () => {
    const { repo, useCase } = setup(twoWayRecord({ state: 'expired' }));
    const result = await useCase.answerOwnerQuestion(answerRequest());
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses an answeredVia reserved for signed decisions', async () => {
    const { useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ answeredVia: 'signed-decision' as 'web' }),
    );
    expect(result.outcome).toBe('refused');
  });

  it('records an agent answer on a question open to any answerer', async () => {
    const { repo, useCase } = setup(twoWayRecord(ANY_AUDIENCE));
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ actor: 'agent:relay-1' }),
    );
    expect(result.outcome).toBe('answered');
    if (result.outcome !== 'answered') return;
    expect(result.question.answer?.actor).toBe('agent:relay-1');
    expect(repo.saveCalls).toBe(1);
    expect(repo.records.get('q-two-way')?.answer?.actor).toBe('agent:relay-1');
  });

  const person = `user:acc_${'0123456789abcdef'.repeat(2)}`;

  it("records a signed-in person's answer on an owner-only question", async () => {
    const { repo, useCase } = setup(twoWayRecord({ audience: 'owner-only' }));
    const result = await useCase.answerOwnerQuestion(answerRequest({ actor: person }));
    expect(result).toMatchObject({ outcome: 'answered', replayed: false });
    expect(repo.records.get('q-two-way')?.answer?.actor).toBe(person);
  });

  it('replays the same answer of the same account without a second save', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    await useCase.answerOwnerQuestion(answerRequest({ actor: person }));
    const again = await useCase.answerOwnerQuestion(answerRequest({ actor: person }));
    expect(again).toMatchObject({ outcome: 'answered', replayed: true });
    expect(repo.saveCalls).toBe(1);
  });

  it('refuses the identical answer of another account', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    await useCase.answerOwnerQuestion(answerRequest({ actor: person }));
    const other = await useCase.answerOwnerQuestion(
      answerRequest({ actor: `user:acc_${'f'.repeat(32)}` }),
    );
    expect(other).toEqual({
      outcome: 'refused',
      reason: 'this question revision already carries a different answer',
    });
    expect(repo.saveCalls).toBe(1);
  });

  it('refuses a signed-in person on a one-way question', async () => {
    const { repo, useCase } = setup(oneWayRecord());
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ questionId: 'q-one-way', actor: person }),
    );
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('records the owner when no actor was named', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.answerOwnerQuestion(answerRequest());
    expect(result.outcome).toBe('answered');
    if (result.outcome !== 'answered') return;
    expect(result.question.answer?.actor).toBe('owner');
    expect(repo.records.get('q-two-way')?.answer?.actor).toBe('owner');
  });

  it('refuses an answering identity of an unknown form', async () => {
    for (const actor of [null, '', 'default-rule']) {
      const { repo, useCase } = setup(twoWayRecord(ANY_AUDIENCE));
      const result = await useCase.answerOwnerQuestion(
        answerRequest({ actor: actor as unknown as string }),
      );
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'the answering identity is not valid',
      });
      expect(repo.saveCalls).toBe(0);
    }
  });

  it('refuses an agent on a question that is not open to any answerer', async () => {
    const open = setup(twoWayRecord({ audience: 'owner-only' }));
    const openResult = await open.useCase.answerOwnerQuestion(
      answerRequest({ actor: 'agent:relay-1' }),
    );
    expect(openResult).toEqual({
      outcome: 'refused',
      reason: 'this question is answered by the owner only',
    });
    expect(open.repo.saveCalls).toBe(0);

    const answered = setup(
      twoWayRecord({
        audience: 'owner-only',
        state: 'answered',
        answer: {
          shape: 'accept',
          optionId: 'a',
          text: null,
          reason: null,
          questionRevision: 1,
          answeredVia: 'web',
          answeredAt: NOW_ISO,
          sessionId: null,
          actor: 'owner',
        },
      }),
    );
    const answeredResult = await answered.useCase.answerOwnerQuestion(
      answerRequest({ actor: 'agent:relay-1' }),
    );
    expect(answeredResult).toEqual({
      outcome: 'refused',
      reason: 'this question is answered by the owner only',
    });
    expect(answered.repo.saveCalls).toBe(0);
  });

  it('refuses an agent on a one-way question', async () => {
    const { repo, useCase } = setup(oneWayRecord(ANY_AUDIENCE));
    const result = await useCase.answerOwnerQuestion(
      answerRequest({ questionId: 'q-one-way', actor: 'agent:relay-1' }),
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'one-way questions are answered only by a signed owner decision',
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('does not replay an answer given by another identity', async () => {
    const { repo, useCase } = setup(twoWayRecord(ANY_AUDIENCE));
    const first = await useCase.answerOwnerQuestion(answerRequest({ actor: 'agent:relay-1' }));
    expect(first.outcome).toBe('answered');
    const second = await useCase.answerOwnerQuestion(answerRequest({ actor: 'agent:relay-2' }));
    expect(second).toEqual({
      outcome: 'refused',
      reason: 'this question revision already carries a different answer',
    });
    expect(repo.saveCalls).toBe(1);
  });
});

/* ------------------------------------------------------------------ *
 * Expire
 * ------------------------------------------------------------------ */

describe('ExpireOwnerQuestionsUseCase', () => {
  function setup(records: OwnerQuestionRecord[]) {
    const repo = new FakeOwnerQuestionRepo();
    for (const record of records) {
      repo.records.set(record.questionId, record);
    }
    const useCase = new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo: repo, clock: clock() });
    return { repo, useCase };
  }

  it('refuses to run with an unreadable clock and expires nothing', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-old', twoWayRecord({ questionId: 'q-old', expiresAt: '2026-10-16T11:59:59.000Z' }));
    const useCase = new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo: repo, clock: { nowIso: () => 'not-a-time' } });
    await expect(useCase.expireOwnerQuestions()).rejects.toThrow(/valid clock time/);
    expect(repo.records.get('q-old')?.state).toBe('open');
  });

  it('expires an open question whose expiresAt has passed and it stays blocking', async () => {
    const { repo, useCase } = setup([
      twoWayRecord({ questionId: 'q-old', expiresAt: '2026-10-16T11:59:59.000Z' }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired).toHaveLength(1);
    expect(result.unchanged).toHaveLength(0);
    const stored = repo.records.get('q-old');
    expect(stored?.state).toBe('expired');
    expect(stored?.revision).toBe(2);
    expect(OwnerQuestion.fromRecord(stored!).isBlocking()).toBe(true);
    expect(repo.savedWithExpectedRevision).toEqual([1]);
  });

  it('expires exactly at the boundary (expiresAt <= now)', async () => {
    const { repo, useCase } = setup([
      twoWayRecord({ questionId: 'q-edge', expiresAt: NOW_ISO }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired.map((question) => question.questionId)).toEqual(['q-edge']);
    expect(repo.records.get('q-edge')?.state).toBe('expired');
  });

  it('leaves questions with future expiry or no expiry unchanged', async () => {
    const { repo, useCase } = setup([
      twoWayRecord({ questionId: 'q-future', expiresAt: '2026-10-16T12:00:01.000Z' }),
      twoWayRecord({ questionId: 'q-no-expiry', expiresAt: null }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired).toHaveLength(0);
    expect(result.unchanged).toHaveLength(2);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('q-future')?.state).toBe('open');
    expect(repo.records.get('q-no-expiry')?.state).toBe('open');
  });

  it('leaves a question whose save loses a revision race for the next run', async () => {
    const { repo, useCase } = setup([
      twoWayRecord({ questionId: 'q-old', expiresAt: '2026-10-16T11:00:00.000Z' }),
    ]);
    repo.failNextSaveWith = new OwnerQuestionRevisionConflictError('q-old', 2, 'lost race');
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired).toHaveLength(0);
    expect(result.unchanged).toHaveLength(1);
  });

  it('skips open one-way questions, leaving them for SyncOneWay', async () => {
    const { repo, useCase } = setup([
      oneWayRecord({ questionId: 'q-one-old', expiresAt: '2026-10-16T11:00:00.000Z' }),
      twoWayRecord({ questionId: 'q-two-old', expiresAt: '2026-10-16T11:00:00.000Z' }),
    ]);
    const result = await useCase.expireOwnerQuestions();
    expect(result.expired.map((question) => question.questionId)).toEqual(['q-two-old']);
    expect(result.unchanged.map((question) => question.questionId)).toEqual(['q-one-old']);
    expect(repo.records.get('q-one-old')?.state).toBe('open');
    expect(repo.records.get('q-two-old')?.state).toBe('expired');
  });
});

/* ------------------------------------------------------------------ *
 * Acknowledge
 * ------------------------------------------------------------------ */

describe('AcknowledgeOwnerAnswerUseCase', () => {
  function setup(record: OwnerQuestionRecord) {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set(record.questionId, record);
    const useCase = new AcknowledgeOwnerAnswerUseCase({
      ownerQuestionRepo: repo,
      clock: clock(),
    });
    return { repo, useCase };
  }

  it('acknowledges an answered question with by from the request and at from the clock', async () => {
    const answered = OwnerQuestion.fromRecord(twoWayRecord())
      .transitionTo('answered', {
        answer: {
          shape: 'accept',
          optionId: 'a',
          text: null,
          reason: null,
          questionRevision: 1,
          answeredVia: 'web',
          answeredAt: '2026-10-16T11:00:00.000Z',
          sessionId: null,
        },
      })
      .toRecord();
    const { repo, useCase } = setup(answered);
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest({ by: 'the-owner' }));
    expect(result.outcome).toBe('acknowledged');
    if (result.outcome !== 'acknowledged') return;
    expect(result.question.state).toBe('acknowledged');
    expect(result.acknowledgement).toEqual({ by: 'the-owner', at: NOW_ISO });
    expect(result.question.revision).toBe(2);
    expect(repo.records.get('q-two-way')?.revision).toBe(2);
    expect(repo.savedWithExpectedRevision).toEqual([1]);
  });

  it('acknowledges a rejected question', async () => {
    const rejected = OwnerQuestion.fromRecord(twoWayRecord())
      .transitionTo('rejected', {
        answer: {
          shape: 'reject',
          optionId: null,
          text: null,
          reason: null,
          questionRevision: 1,
          answeredVia: 'cli',
          answeredAt: '2026-10-16T11:00:00.000Z',
          sessionId: null,
        },
      })
      .toRecord();
    const { useCase } = setup(rejected);
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest());
    expect(result.outcome).toBe('acknowledged');
  });

  it('refuses to acknowledge an open question', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest());
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses to acknowledge an expired question', async () => {
    const { useCase } = setup(twoWayRecord({ state: 'expired' }));
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest());
    expect(result.outcome).toBe('refused');
  });

  it('refuses an empty acknowledger', async () => {
    const { repo, useCase } = setup(twoWayRecord());
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest({ by: '  ' }));
    expect(result.outcome).toBe('refused');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses with the conflict reason when the save loses a revision race', async () => {
    const answered = OwnerQuestion.fromRecord(twoWayRecord())
      .transitionTo('answered', {
        answer: {
          shape: 'accept',
          optionId: 'a',
          text: null,
          reason: null,
          questionRevision: 1,
          answeredVia: 'web',
          answeredAt: '2026-10-16T11:00:00.000Z',
          sessionId: null,
        },
      })
      .toRecord();
    const { repo, useCase } = setup(answered);
    repo.failNextSaveWith = new OwnerQuestionRevisionConflictError('q-two-way', 2, 'lost race');
    const result = await useCase.acknowledgeOwnerAnswer(ackRequest());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'another writer moved this question first; read it and acknowledge again',
    });
    expect(repo.records.get('q-two-way')?.state).toBe('answered');
  });
});

/* ------------------------------------------------------------------ *
 * SyncOneWay
 * ------------------------------------------------------------------ */

describe('SyncOneWayOwnerQuestionsUseCase', () => {
  function setup(record: OwnerQuestionRecord, answers: DecisionAnswer | Error) {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set(record.questionId, record);
    const requests = new Map([[ record.linkedRequestId ?? '', requestRecord(record.linkedRequestId ?? '') ]]);
    const requestRepo = new NeverWritingRequestRepo(requests);
    const transport = new StubDecisionTransport(answers);
    const useCase = new SyncOneWayOwnerQuestionsUseCase({
      ownerQuestionRepo: repo,
      requestRepo,
      decisionTransport: transport,
      clock: clock(),
    });
    return { repo, requestRepo, transport, useCase };
  }

  it('moves an approved one-way question to answered via signed-decision', async () => {
    const { repo, requestRepo, transport, useCase } = setup(
      oneWayRecord(),
      { state: 'approved', decisionRevision: 'd-1', grantId: null, signature: null },
    );
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.answered).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
    const stored = repo.records.get('q-one-way');
    expect(stored?.state).toBe('answered');
    expect(stored?.revision).toBe(2);
    expect(stored?.answer).toMatchObject({
      shape: 'accept',
      optionId: 'a',
      answeredVia: 'signed-decision',
      questionRevision: 1,
      answeredAt: NOW_ISO,
    });
    expect(transport.calls).toEqual([
      {
        requestId: 'request-9',
        projectId: 'proj-1',
        actionScope: 'forge:push-and-open-pr',
        expectedHeadSha: 'commit-1',
      },
    ]);
    expect(repo.savedWithExpectedRevision).toEqual([1]);
    expect(requestRepo.saveRequestCalls).toBe(0);
  });

  it('moves a declined one-way question to rejected', async () => {
    const { repo, useCase } = setup(
      oneWayRecord(),
      { state: 'declined', decisionRevision: 'd-1', grantId: null, signature: null },
    );
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.rejected).toHaveLength(1);
    expect(result.answered).toHaveLength(0);
    const stored = repo.records.get('q-one-way');
    expect(stored?.state).toBe('rejected');
    expect(stored?.answer).toMatchObject({ shape: 'reject', answeredVia: 'signed-decision' });
  });

  it('leaves an awaiting one-way question unchanged', async () => {
    const { repo, useCase } = setup(
      oneWayRecord(),
      { state: 'awaiting-decision', decisionRevision: null, grantId: null, signature: null },
    );
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.unchanged).toHaveLength(1);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('q-one-way')?.state).toBe('open');
  });

  it('leaves a one-way question unchanged when its answer carries a refusal reason', async () => {
    const { repo, useCase } = setup(oneWayRecord(), {
      state: 'approved',
      decisionRevision: 'd-1',
      grantId: null,
      signature: null,
      refusalReason: 'owner-key-unpinned',
    });
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.answered).toHaveLength(0);
    expect(result.unchanged).toHaveLength(1);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('q-one-way')?.state).toBe('open');
  });

  it('leaves a one-way question unchanged when the transport fails', async () => {
    const { repo, useCase } = setup(oneWayRecord(), new Error('transport down'));
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.unchanged).toHaveLength(1);
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.get('q-one-way')?.state).toBe('open');
  });

  it('never writes a coordination request, even when a decision lands', async () => {
    const { requestRepo, useCase } = setup(
      oneWayRecord(),
      { state: 'approved', decisionRevision: 'd-1', grantId: null, signature: null },
    );
    await useCase.syncOneWayOwnerQuestions();
    expect(requestRepo.saveRequestCalls).toBe(0);
  });

  it('ignores two-way questions entirely', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-two-way', twoWayRecord());
    const requestRepo = new NeverWritingRequestRepo(new Map());
    const transport = new StubDecisionTransport(
      { state: 'approved', decisionRevision: 'd-1', grantId: null, signature: null },
    );
    const useCase = new SyncOneWayOwnerQuestionsUseCase({
      ownerQuestionRepo: repo,
      requestRepo,
      decisionTransport: transport,
      clock: clock(),
    });
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result).toEqual({ outcome: 'synced', answered: [], rejected: [], unchanged: [] });
    expect(transport.calls).toHaveLength(0);
    expect(repo.saveCalls).toBe(0);
  });

  it('leaves a question whose save loses a revision race unchanged', async () => {
    const { repo, useCase } = setup(
      oneWayRecord(),
      { state: 'approved', decisionRevision: 'd-1', grantId: null, signature: null },
    );
    repo.failNextSaveWith = new OwnerQuestionRevisionConflictError('q-one-way', 2, 'lost race');
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.answered).toHaveLength(0);
    expect(result.unchanged).toHaveLength(1);
    expect(repo.records.get('q-one-way')?.state).toBe('open');
  });
});

/* ------------------------------------------------------------------ *
 * List and Read
 * ------------------------------------------------------------------ */

describe('ListOwnerQuestionsUseCase and ReadOwnerQuestionUseCase', () => {
  it('passes state and since filters through as a thin read', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-1', twoWayRecord());
    repo.records.set('q-2', twoWayRecord({ questionId: 'q-2', askedAt: '2026-10-17T10:00:00.000Z' }));
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    const all = await useCase.listOwnerQuestions();
    expect(all.questions).toHaveLength(2);
    const narrowed = await useCase.listOwnerQuestions({ state: 'open', since: '2026-10-17T00:00:00.000Z' });
    expect(narrowed.questions.map((question) => question.questionId)).toEqual(['q-2']);
    expect(repo.queries[1]).toEqual({ state: 'open', since: '2026-10-17T00:00:00.000Z' });
  });

  it('refuses a since without an explicit zone', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-1', twoWayRecord());
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    const result = await useCase.listOwnerQuestions({ since: '2026-10-16T00:00:00' });
    expect(result.questions).toEqual([]);
  });

  it('returns no invented questions for an unknown state or unreadable since', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-1', twoWayRecord());
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    expect((await useCase.listOwnerQuestions({ state: 'nonsense' as 'open' })).questions).toEqual([]);
    expect((await useCase.listOwnerQuestions({ since: 'not-a-time' })).questions).toEqual([]);
  });

  it('reads a recorded question and reports known absence', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-1', twoWayRecord());
    const useCase = new ReadOwnerQuestionUseCase({ ownerQuestionRepo: repo });
    const found = await useCase.readOwnerQuestion({ questionId: 'q-1' });
    expect(found).toEqual({ outcome: 'found', question: twoWayRecord() });
    const missing = await useCase.readOwnerQuestion({ questionId: 'q-none' });
    expect(missing).toEqual({ outcome: 'not-found', questionId: 'q-none' });
  });
});

/* ------------------------------------------------------------------ *
 * Pages of the list
 * ------------------------------------------------------------------ */

describe('ListOwnerQuestionsUseCase pages', () => {
  // `q-c` and `q-d` are asked at the same moment, and a page of two ends between them.
  const ASKED: ReadonlyArray<readonly [string, string]> = [
    ['q-d', '2026-10-16T09:00:00.000Z'],
    ['q-a', '2026-10-16T07:00:00.000Z'],
    ['q-e', '2026-10-16T10:00:00.000Z'],
    ['q-c', '2026-10-16T09:00:00.000Z'],
    ['q-b', '2026-10-16T08:00:00.000Z'],
  ];

  async function seeded() {
    const repo = new OwnerQuestionRepositoryAdapter();
    for (const [questionId, askedAt] of ASKED) {
      await repo.save(twoWayRecord({ questionId, askedAt }), 0);
    }
    return { repo, useCase: new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo }) };
  }

  const ids = (questions: readonly OwnerQuestionRecord[]) => questions.map((question) => question.questionId);

  it('walks every question once, newest first, across pages', async () => {
    const { useCase } = await seeded();
    const expected = ids((await useCase.execute()).questions).reverse();
    const pages: string[][] = [];
    let before: string | undefined;
    // Bounded, so a cursor that never ends fails here instead of hanging.
    for (let turn = 0; turn < ASKED.length; turn += 1) {
      const result = await useCase.execute({ limit: 2, before });
      pages.push(ids(result.questions));
      if (result.page?.outcome !== 'page' || result.page.nextBefore === null) {
        break;
      }
      before = result.page.nextBefore;
    }
    expect(expected).toEqual(['q-e', 'q-d', 'q-c', 'q-b', 'q-a']);
    expect(pages).toEqual([expected.slice(0, 2), expected.slice(2, 4), expected.slice(4)]);
  });

  it('keeps the cursor of a question whose state changed', async () => {
    const { repo, useCase } = await seeded();
    const first = await useCase.execute({ limit: 2, state: 'open' });
    expect(first.page).toEqual({ outcome: 'page', nextBefore: 'q-d' });
    await repo.save(
      twoWayRecord({ questionId: 'q-d', askedAt: '2026-10-16T09:00:00.000Z', revision: 2, state: 'expired' }),
      1,
    );
    const second = await useCase.execute({ limit: 2, state: 'open', before: 'q-d' });
    expect(ids(second.questions)).toEqual(['q-c', 'q-b']);
    expect(second.page).toEqual({ outcome: 'page', nextBefore: 'q-b' });
  });

  it('names no next page when nothing older matches', async () => {
    const { useCase } = await seeded();
    const exact = await useCase.execute({ limit: 5 });
    expect(exact.questions).toHaveLength(5);
    expect(exact.page).toEqual({ outcome: 'page', nextBefore: null });
    // Older questions exist, but `since` leaves them out.
    const narrowed = await useCase.execute({ limit: 2, before: 'q-e', since: '2026-10-16T09:00:00Z' });
    expect(ids(narrowed.questions)).toEqual(['q-d', 'q-c']);
    expect(narrowed.page).toEqual({ outcome: 'page', nextBefore: null });
    const oldest = await useCase.execute({ limit: 2, before: 'q-a' });
    expect(oldest).toEqual({ questions: [], page: { outcome: 'page', nextBefore: null } });
  });

  it('answers the whole list as before when no page is asked for', async () => {
    const repo = new FakeOwnerQuestionRepo();
    repo.records.set('q-1', twoWayRecord({ questionId: 'q-1' }));
    repo.records.set('q-2', twoWayRecord({ questionId: 'q-2' }));
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    const result = await useCase.execute({ state: 'open' });
    expect(Object.keys(result)).toEqual(['questions']);
    expect(ids(result.questions)).toEqual(['q-1', 'q-2']);
    expect(repo.queries).toEqual([{ state: 'open', since: undefined }]);
  });

  it('refuses a page size that is not a whole number from 1 to 500', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    const refused = { questions: [], page: { outcome: 'refused', reason: 'invalid-limit' } };
    for (const limit of [0, 501, 1.5, -1, Number.NaN, '2', '', 'two', null, [2], { 0: 2, length: 1 }]) {
      expect(await useCase.execute({ limit })).toEqual(refused);
    }
    expect(await useCase.execute({ before: 'q-1' })).toEqual(refused);
    expect(repo.queries).toHaveLength(0);
    for (const limit of [1, 500]) {
      expect((await useCase.execute({ limit })).page).toEqual({ outcome: 'page', nextBefore: null });
    }
  });

  it('refuses a cursor that is not a question id', async () => {
    const repo = new FakeOwnerQuestionRepo();
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo });
    for (const before of ['', '   ', 'q'.repeat(257), 5, null, ['q-1'], { 0: 'q-1', length: 1 }]) {
      expect(await useCase.execute({ limit: 2, before })).toEqual({
        questions: [],
        page: { outcome: 'refused', reason: 'invalid-cursor' },
      });
    }
    expect(repo.queries).toHaveLength(0);
    // 256 characters are still looked up.
    expect((await useCase.execute({ limit: 2, before: 'q'.repeat(256) })).page).toEqual({
      outcome: 'refused',
      reason: 'unknown-cursor',
    });
  });

  it('refuses a cursor that no stored question has', async () => {
    const { useCase } = await seeded();
    expect(await useCase.execute({ limit: 2, before: 'q-none' })).toEqual({
      questions: [],
      page: { outcome: 'refused', reason: 'unknown-cursor' },
    });
  });
});

/* ------------------------------------------------------------------ *
 * The real in-memory OwnerQuestionRepositoryAdapter (no stateDir)
 * ------------------------------------------------------------------ */

describe('owner-question use cases through the real OwnerQuestionRepositoryAdapter', () => {
  /** The real adapter with no stateDir: a pure in-process store that
   * enforces stored === expected AND record.revision === expected + 1. */
  function adapter(): OwnerQuestionRepositoryAdapter {
    return new OwnerQuestionRepositoryAdapter();
  }

  it('Ask stores a revision-1 question, and List and Read see it', async () => {
    const repo = adapter();
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: clock(),
    });
    const asked = await ask.askOwnerQuestion(askRequest({ questionId: 'q-real' }));
    expect(asked.outcome).toBe('asked');
    const stored = await repo.get('q-real');
    expect(stored?.revision).toBe(1);
    const listed = await new ListOwnerQuestionsUseCase({ ownerQuestionRepo: repo }).listOwnerQuestions({ state: 'open' });
    expect(listed.questions.map((question) => question.questionId)).toEqual(['q-real']);
    const read = await new ReadOwnerQuestionUseCase({ ownerQuestionRepo: repo }).readOwnerQuestion({ questionId: 'q-real' });
    expect(read.outcome).toBe('found');
  });

  it('Ask refuses a one-way question whose linked request is missing, without echoing the id', async () => {
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: adapter(),
      requestRepo: new NeverWritingRequestRepo(new Map()),
      clock: clock(),
    });
    const result = await ask.askOwnerQuestion(
      askRequest({ doorKind: 'one-way', linkedRequestId: 'request-9' }),
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'the linked request was not found or is not an action-decision or policy-proposal',
    });
  });

  it('Answer bumps the stored revision to 2 and keeps the answered revision on the answer', async () => {
    const repo = adapter();
    await repo.save(twoWayRecord(), 0);
    const useCase = new AnswerOwnerQuestionUseCase({ ownerQuestionRepo: repo, clock: clock() });
    const result = await useCase.answerOwnerQuestion(answerRequest({ shape: 'answer', optionId: 'b' }));
    expect(result.outcome).toBe('answered');
    if (result.outcome !== 'answered') return;
    expect(result.replayed).toBe(false);
    expect(result.question.revision).toBe(2);
    expect(result.question.answer?.questionRevision).toBe(1);
    const stored = await repo.get('q-two-way');
    expect(stored?.revision).toBe(2);
    expect(stored?.state).toBe('answered');
  });

  it('Answer refuses a stale revision with the server-value reason', async () => {
    const repo = adapter();
    await repo.save(twoWayRecord(), 0);
    const useCase = new AnswerOwnerQuestionUseCase({ ownerQuestionRepo: repo, clock: clock() });
    const result = await useCase.answerOwnerQuestion(answerRequest({ questionRevision: 2 }));
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'the answer names a stale revision; current revision is 1',
    });
  });

  it('Answer refuses an expired question', async () => {
    const repo = adapter();
    await repo.save(twoWayRecord({ state: 'expired' }), 0);
    const useCase = new AnswerOwnerQuestionUseCase({ ownerQuestionRepo: repo, clock: clock() });
    const result = await useCase.answerOwnerQuestion(answerRequest());
    expect(result.outcome).toBe('refused');
    const stored = await repo.get('q-two-way');
    expect(stored?.state).toBe('expired');
    expect(stored?.answer).toBeNull();
  });

  it('Acknowledge bumps the stored revision to 3 after Answer bumped it to 2', async () => {
    const repo = adapter();
    await repo.save(twoWayRecord(), 0);
    const answered = await new AnswerOwnerQuestionUseCase({ ownerQuestionRepo: repo, clock: clock() })
      .answerOwnerQuestion(answerRequest());
    expect(answered.outcome).toBe('answered');
    const result = await new AcknowledgeOwnerAnswerUseCase({ ownerQuestionRepo: repo, clock: clock() })
      .acknowledgeOwnerAnswer(ackRequest({ by: 'the-owner' }));
    expect(result.outcome).toBe('acknowledged');
    const stored = await repo.get('q-two-way');
    expect(stored?.revision).toBe(3);
    expect(stored?.state).toBe('acknowledged');
    expect(stored?.acknowledgement).toEqual({ by: 'the-owner', at: NOW_ISO });
  });

  it('Expire expires an overdue two-way question and skips a one-way question', async () => {
    const repo = adapter();
    await repo.save(
      twoWayRecord({ questionId: 'q-exp', expiresAt: '2026-10-16T11:00:00.000Z' }),
      0,
    );
    await repo.save(
      oneWayRecord({ questionId: 'q-stay', expiresAt: '2026-10-16T11:00:00.000Z' }),
      0,
    );
    const result = await new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo: repo, clock: clock() })
      .expireOwnerQuestions();
    expect(result.expired.map((question) => question.questionId)).toEqual(['q-exp']);
    expect(result.unchanged.map((question) => question.questionId)).toEqual(['q-stay']);
    expect((await repo.get('q-exp'))?.state).toBe('expired');
    expect((await repo.get('q-exp'))?.revision).toBe(2);
    expect((await repo.get('q-stay'))?.state).toBe('open');
    expect((await repo.get('q-stay'))?.revision).toBe(1);
  });

  it('SyncOneWay moves an approved one-way question to answered at revision 2', async () => {
    const repo = adapter();
    await repo.save(oneWayRecord(), 0);
    const useCase = new SyncOneWayOwnerQuestionsUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new NeverWritingRequestRepo(new Map([
        ['request-9', requestRecord('request-9')],
      ])),
      decisionTransport: new StubDecisionTransport({
        state: 'approved',
        decisionRevision: 'd-1',
        grantId: null,
        signature: null,
      }),
      clock: clock(),
    });
    const result = await useCase.syncOneWayOwnerQuestions();
    expect(result.answered).toHaveLength(1);
    const stored = await repo.get('q-one-way');
    expect(stored?.revision).toBe(2);
    expect(stored?.state).toBe('answered');
    expect(stored?.answer).toMatchObject({ answeredVia: 'signed-decision', questionRevision: 1 });
  });
});

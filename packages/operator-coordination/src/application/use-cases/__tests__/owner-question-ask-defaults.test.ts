import { describe, expect, it } from 'vitest';

import type { OwnerQuestionRecord } from '../../../domain/owner-question-records.js';
import { CoordinationRequestRepositoryAdapter } from '../../../infrastructure/adapters/CoordinationRequestRepositoryAdapter.adapter.js';
import { OwnerQuestionRepositoryAdapter } from '../../../infrastructure/adapters/OwnerQuestionRepositoryAdapter.adapter.js';
import type {
  AskOwnerQuestionRequest,
  OwnerQuestionClock,
} from '../../ports/in/AskOwnerQuestionPort.in-port.js';
import type {
  OwnerQuestionListQuery,
  OwnerQuestionRepositoryPort,
} from '../../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import {
  AskOwnerQuestionUseCase,
  OWNER_QUESTION_DEFAULT_TTL_DAYS,
} from '../AskOwnerQuestionUseCase.use-case.js';

const NOW_ISO = '2026-12-22T10:00:00.000Z';
const LATER_ISO = '2026-12-22T11:00:00.000Z';
const KEY = 'owner-question-defaults-key';
const DAY_MS = 86_400_000;

function clock(at: string = NOW_ISO): OwnerQuestionClock {
  return {
    nowIso: () => at,
  };
}

function askRequest(
  overrides: Partial<AskOwnerQuestionRequest> = {},
): AskOwnerQuestionRequest {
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

function useCase(
  repo: OwnerQuestionRepositoryPort,
  at: string = NOW_ISO,
): AskOwnerQuestionUseCase {
  return new AskOwnerQuestionUseCase({
    ownerQuestionRepo: repo,
    requestRepo: new CoordinationRequestRepositoryAdapter(),
    clock: clock(at),
  });
}

class HidingFirstKeyLookupRepo implements OwnerQuestionRepositoryPort {
  private keyLookups = 0;

  constructor(private readonly inner: OwnerQuestionRepositoryPort) {}

  async save(record: OwnerQuestionRecord, expectedRevision: number): Promise<void> {
    await this.inner.save(record, expectedRevision);
  }

  async get(questionId: string): Promise<OwnerQuestionRecord | null> {
    return this.inner.get(questionId);
  }

  async list(query?: OwnerQuestionListQuery): Promise<readonly OwnerQuestionRecord[]> {
    return this.inner.list(query);
  }

  async findByIdempotencyKey(key: string): Promise<OwnerQuestionRecord | null> {
    this.keyLookups += 1;
    if (this.keyLookups === 1) {
      return null;
    }
    return this.inner.findByIdempotencyKey(key);
  }
}

function legacyQuestion(): OwnerQuestionRecord {
  return {
    questionId: 'q-new',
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
    askedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    idempotencyKey: KEY,
  };
}

describe('AskOwnerQuestionUseCase defaults', () => {
  it('fills in an escalated default and an expiry seven days after asking', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();

    const result = await useCase(repo).askOwnerQuestion(askRequest());

    expect(result.outcome).toBe('asked');
    if (result.outcome !== 'asked') return;
    expect(result.question.defaultAnswer).toEqual({ optionId: 'a', atExpiry: 'escalate' });
    expect(result.question.expiresAt).toBe(
      new Date(Date.parse(NOW_ISO) + OWNER_QUESTION_DEFAULT_TTL_DAYS * DAY_MS).toISOString(),
    );
  });

  it('keeps the default and the expiry the asker named', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const expiresAt = '2030-01-02T03:04:05.000Z';

    const result = await useCase(repo).askOwnerQuestion(
      askRequest({
        defaultAnswer: { optionId: 'b', atExpiry: 'escalate' },
        expiresAt,
      }),
    );

    expect(result.outcome).toBe('asked');
    if (result.outcome !== 'asked') return;
    expect(result.question.defaultAnswer).toEqual({ optionId: 'b', atExpiry: 'escalate' });
    expect(result.question.expiresAt).toBe(expiresAt);
  });

  it('fills in the default when the asker sends null', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();

    const result = await useCase(repo).askOwnerQuestion(
      askRequest({ defaultAnswer: null }),
    );

    expect(result.outcome).toBe('asked');
    if (result.outcome !== 'asked') return;
    expect(result.question.defaultAnswer).toEqual({ optionId: 'a', atExpiry: 'escalate' });
  });

  it('finds a keyed question again on a later retry although the filled-in expiry differs', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const first = await useCase(repo).askOwnerQuestion(askRequest({ idempotencyKey: KEY }));
    expect(first.outcome).toBe('asked');

    const retry = await useCase(repo, LATER_ISO).askOwnerQuestion(
      askRequest({ idempotencyKey: KEY }),
    );

    expect(retry.outcome).toBe('exists');
    if (retry.outcome !== 'exists') return;
    expect(retry.question.expiresAt).toBe(
      new Date(Date.parse(NOW_ISO) + OWNER_QUESTION_DEFAULT_TTL_DAYS * DAY_MS).toISOString(),
    );
    expect(await repo.list()).toHaveLength(1);
  });

  it('finds a keyed question stored without an expiry before this change', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    await repo.save(legacyQuestion(), 0);

    const result = await useCase(repo, LATER_ISO).askOwnerQuestion(
      askRequest({ idempotencyKey: KEY }),
    );

    expect(result.outcome).toBe('exists');
    if (result.outcome !== 'exists') return;
    expect(result.question.expiresAt).toBeNull();
    expect(result.question.defaultAnswer).toBeUndefined();
    expect(await repo.list()).toHaveLength(1);
  });

  it('refuses a default the domain does not allow and stores nothing', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();

    const result = await useCase(repo).askOwnerQuestion(
      askRequest({ defaultAnswer: { optionId: 'a', atExpiry: 'apply' } }),
    );

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') return;
    expect(result.reason).toContain('apply is allowed only for stopping a parked run');
    expect(await repo.list()).toHaveLength(0);
  });

  it('refuses a malformed expiry instead of replacing it', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();

    const result = await useCase(repo).askOwnerQuestion(
      askRequest({ expiresAt: 'not-a-time' }),
    );

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') return;
    expect(result.reason).toContain('expiresAt must be a valid timestamp');
    expect(await repo.list()).toHaveLength(0);
  });

  it('refuses an ask without a recommendation instead of throwing', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const request = askRequest();
    const withoutRecommendation = {
      ...request,
      recommendation: undefined,
    } as unknown as AskOwnerQuestionRequest;

    const result = await useCase(repo).askOwnerQuestion(withoutRecommendation);

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') return;
    expect(result.reason).toContain('recommendation');
    expect(await repo.list()).toHaveLength(0);
  });

  it('finds a keyed question again when a later retry loses the race on its id', async () => {
    const inner = new OwnerQuestionRepositoryAdapter();
    const first = await useCase(inner).askOwnerQuestion(askRequest({ idempotencyKey: KEY }));
    expect(first.outcome).toBe('asked');
    const repo = new HidingFirstKeyLookupRepo(inner);

    const retry = await useCase(repo, LATER_ISO).askOwnerQuestion(
      askRequest({ idempotencyKey: KEY }),
    );

    expect(retry.outcome).toBe('exists');
    if (retry.outcome !== 'exists') return;
    expect(retry.question.expiresAt).toBe(
      new Date(Date.parse(NOW_ISO) + OWNER_QUESTION_DEFAULT_TTL_DAYS * DAY_MS).toISOString(),
    );
    expect(await repo.list()).toHaveLength(1);
  });

  it('refuses the ask when the clock cannot be read and stores nothing', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const failingClock: OwnerQuestionClock = {
      nowIso: () => {
        throw new Error('clock unavailable');
      },
    };
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo: repo,
      requestRepo: new CoordinationRequestRepositoryAdapter(),
      clock: failingClock,
    });

    const result = await ask.askOwnerQuestion(askRequest());

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') return;
    expect(result.reason).toContain('clock unavailable');
    expect(await repo.list()).toHaveLength(0);
  });

  it('refuses a keyed retry that names an expiry other than the stored one', async () => {
    const repo = new OwnerQuestionRepositoryAdapter();
    const first = await useCase(repo).askOwnerQuestion(
      askRequest({
        idempotencyKey: KEY,
        expiresAt: '2030-01-02T03:04:05.000Z',
      }),
    );
    expect(first.outcome).toBe('asked');

    const retry = await useCase(repo, LATER_ISO).askOwnerQuestion(
      askRequest({
        idempotencyKey: KEY,
        expiresAt: '2030-01-03T03:04:05.000Z',
      }),
    );

    expect(retry.outcome).toBe('refused');
    if (retry.outcome !== 'refused') return;
    expect(retry.reason).toBe(
      'another question holds this idempotency key with a different ask',
    );
    expect(await repo.list()).toHaveLength(1);
  });

  it('finds a keyed question again when a later retry loses the race on its key', async () => {
    const inner = new OwnerQuestionRepositoryAdapter();
    const first = await useCase(inner).askOwnerQuestion(
      askRequest({ idempotencyKey: KEY, questionId: 'q-holder' }),
    );
    expect(first.outcome).toBe('asked');
    const repo = new HidingFirstKeyLookupRepo(inner);

    const retry = await useCase(repo, LATER_ISO).askOwnerQuestion(
      askRequest({ idempotencyKey: KEY, questionId: 'q-new' }),
    );

    expect(retry.outcome).toBe('exists');
    if (retry.outcome !== 'exists') return;
    expect(retry.question.questionId).toBe('q-holder');
    expect(await repo.list()).toHaveLength(1);
  });
});

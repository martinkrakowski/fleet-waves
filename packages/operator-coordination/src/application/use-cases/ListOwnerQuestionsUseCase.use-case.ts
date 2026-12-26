/**
 * ListOwnerQuestionsUseCase implements ListOwnerQuestionsPort. It is a thin
 * read over the owner question repository, optionally narrowed by lifecycle
 * state and asked-at lower bound. A caller may ask for a page, newest first;
 * a bad page request is refused and never answered as an empty list. Reading
 * writes nothing and invents nothing.
 */

import type {
  ListOwnerQuestionsPort,
  ListOwnerQuestionsRequest,
  ListOwnerQuestionsResult,
  OwnerQuestionPage,
} from '../ports/in/ListOwnerQuestionsPort.in-port.js';
import type { OwnerQuestionRecord } from '../../domain/owner-question-records.js';
import type { OwnerQuestionListQuery, OwnerQuestionRepositoryPort } from '../ports/out/OwnerQuestionRepositoryPort.out-port.js';

export interface ListOwnerQuestionsDependencies {
  readonly ownerQuestionRepo: OwnerQuestionRepositoryPort;
}

const STATES: readonly string[] = ['open', 'answered', 'rejected', 'expired', 'acknowledged'];

const MAX_PAGE_SIZE = 500;
const MAX_CURSOR_CHARS = 256;

interface PageRequest {
  readonly limit: number;
  readonly before?: string;
}

type PageRefusal = Extract<OwnerQuestionPage, { outcome: 'refused' }>['reason'];

function isPageSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PAGE_SIZE;
}

function isCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CURSOR_CHARS && value.trim() !== '';
}

/** The page asked for: undefined when neither field is given. */
function readPageRequest(request: ListOwnerQuestionsRequest): PageRequest | PageRefusal | undefined {
  const { limit, before } = request;
  if (limit === undefined && before === undefined) {
    return undefined;
  }
  if (!isPageSize(limit)) {
    return 'invalid-limit';
  }
  if (before !== undefined && !isCursor(before)) {
    return 'invalid-cursor';
  }
  return { limit, before };
}

function refused(reason: PageRefusal): ListOwnerQuestionsResult {
  return { questions: [], page: { outcome: 'refused', reason } };
}

/**
 * Cut the whole list at the cursor, then narrow, then take the page: the
 * question the cursor names may have left the narrowed list since.
 */
function takePage(
  stored: readonly OwnerQuestionRecord[],
  { limit, before }: PageRequest,
  { state, since }: OwnerQuestionListQuery,
): ListOwnerQuestionsResult {
  const newestFirst = [...stored].reverse();
  let start = 0;
  if (before !== undefined) {
    const found = newestFirst.findIndex((question) => question.questionId === before);
    if (found === -1) {
      return refused('unknown-cursor');
    }
    start = found + 1;
  }
  const sinceMs = since === undefined ? undefined : Date.parse(since);
  const matching = newestFirst
    .slice(start)
    .filter(
      (question) =>
        (state === undefined || question.state === state) &&
        (sinceMs === undefined || Date.parse(question.askedAt) >= sinceMs),
    );
  const questions = matching.slice(0, limit);
  const nextBefore = matching.length > limit ? questions[limit - 1].questionId : null;
  return { questions, page: { outcome: 'page', nextBefore } };
}

export class ListOwnerQuestionsUseCase implements ListOwnerQuestionsPort {
  constructor(private readonly deps?: ListOwnerQuestionsDependencies) {}

  async listOwnerQuestions(request?: ListOwnerQuestionsRequest): Promise<ListOwnerQuestionsResult> {
    return this.execute(request);
  }

  async execute(input?: unknown): Promise<ListOwnerQuestionsResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: ListOwnerQuestionsUseCase');
    }
    const request =
      typeof input === 'object' && input !== null ? (input as ListOwnerQuestionsRequest) : {};
    const page = readPageRequest(request);
    if (typeof page === 'string') {
      return refused(page);
    }
    const state = request.state;
    if (state !== undefined && !STATES.includes(state)) {
      return { questions: [] };
    }
    const since = request.since;
    // An ISO date-time with an explicit Z or offset, so the filter means the
    // same instant on every host.
    const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
    if (
      since !== undefined &&
      (typeof since !== 'string' || !ISO_WITH_ZONE.test(since) || Number.isNaN(Date.parse(since)))
    ) {
      return { questions: [] };
    }
    const query = {
      state,
      since: since === undefined ? undefined : new Date(since).toISOString(),
    };
    if (page !== undefined) {
      return takePage(await this.deps.ownerQuestionRepo.list(), page, query);
    }
    return { questions: await this.deps.ownerQuestionRepo.list(query) };
  }
}

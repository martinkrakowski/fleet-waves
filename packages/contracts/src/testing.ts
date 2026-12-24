import {
  parseAnsweredResult,
  parseEnvelope,
  parseQuestionsResult,
  parseRunsResult,
  ROUTES,
  type Question,
  type Scope,
} from './api.js';

export interface ContractRequest {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  /** Send the request with a credential that holds exactly this scope. */
  readonly scope: Scope;
  readonly body?: unknown;
}

export interface ContractResponse {
  readonly status: number;
  /** The parsed JSON body. */
  readonly body: unknown;
}

export type SendContractRequest = (request: ContractRequest) => Promise<ContractResponse>;

/** The part of a test runner that the suite uses; `describe`, `it` and `expect` of Vitest or Jest fit. */
export interface ContractRunner {
  describe(name: string, body: () => void): unknown;
  it(name: string, body: () => Promise<void>): unknown;
  expect(actual: unknown): { toBe(expected: unknown): void };
}

const [RUNS, QUESTIONS, ANSWERS] = ROUTES;

/**
 * The tests of the promised routes. The server under test must hold at least one open two-way
 * question: the suite answers the first one it is given.
 */
export function describeApiRoutesContract(
  request: SendContractRequest,
  { describe, it, expect }: ContractRunner,
): void {
  /** A 200 answer in an envelope, parsed by `parse`; fails the test when either is not as promised. */
  async function read<T>(sent: ContractRequest, parse: (result: unknown) => T | null): Promise<T> {
    const response = await request(sent);
    expect(response.status).toBe(200);
    const envelope = parseEnvelope(response.body);
    const parsed = envelope === null ? null : parse(envelope.result);
    expect(parsed === null).toBe(false);
    return parsed as T;
  }

  async function openQuestion(): Promise<Question> {
    const { questions } = await read(QUESTIONS_REQUEST, parseQuestionsResult);
    const found = questions.find((entry) => entry.state === 'open' && entry.doorKind === 'two-way');
    expect(found === undefined).toBe(false);
    return found as Question;
  }

  const QUESTIONS_REQUEST = { method: QUESTIONS.method, path: QUESTIONS.path, scope: QUESTIONS.scope };

  describe('the promised /v1 routes', () => {
    it('GET /v1/runs answers with the promised form', async () => {
      await read({ method: RUNS.method, path: RUNS.path, scope: RUNS.scope }, parseRunsResult);
    });

    it('GET /v1/questions answers with the promised form', async () => {
      await read(QUESTIONS_REQUEST, parseQuestionsResult);
    });

    it('a route refuses a credential without its scope', async () => {
      for (const { method, path, scope } of ROUTES) {
        const other: Scope = scope === 'read' ? 'message' : 'read';
        const response = await request({
          method,
          path: path.replace(':id', 'contract-no-such-question'),
          scope: other,
          ...(method === 'POST' ? { body: { questionRevision: 1, shape: 'accept' } } : {}),
        });
        expect(response.status).toBe(403);
      }
    });

    it('an unknown question is not answered', async () => {
      const response = await request({
        method: ANSWERS.method,
        path: ANSWERS.path.replace(':id', 'contract-no-such-question'),
        scope: ANSWERS.scope,
        body: { questionRevision: 1, shape: 'accept' },
      });
      expect(response.status >= 400 && response.status < 500).toBe(true);
      expect(parseEnvelope(response.body) === null).toBe(false);
    });

    it('POST /v1/questions/:id/answers answers once and repeats as a replay', async () => {
      const question = await openQuestion();
      const answer: ContractRequest = {
        method: ANSWERS.method,
        path: ANSWERS.path.replace(':id', encodeURIComponent(question.questionId)),
        scope: ANSWERS.scope,
        body: { questionRevision: question.revision, shape: 'accept' },
      };
      for (const replayed of [false, true]) {
        const result = await read(answer, parseAnsweredResult);
        expect(result.replayed).toBe(replayed);
        expect(result.question.questionId).toBe(question.questionId);
        expect(result.question.state).toBe('answered');
      }
    });
  });
}

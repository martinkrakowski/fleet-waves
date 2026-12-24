import { describe, expect, it } from 'vitest';

import { describeApiRoutesContract, type ContractRunner, type SendContractRequest } from '../testing.js';
import { question, runs } from './fixtures.js';

/** A correct fake of the three routes, holding one open question. */
function fake(): SendContractRequest {
  const stored = question();
  return async ({ method, path, scope }) => {
    const envelope = (result: unknown) => ({ operationId: 'op', code: 'OK', result });
    if (scope !== (method === 'GET' ? 'read' : 'message')) return { status: 403, body: { error: 'Forbidden' } };
    if (path === '/v1/runs') return { status: 200, body: envelope(runs()) };
    if (path === '/v1/questions') return { status: 200, body: envelope({ questions: [{ ...stored }] }) };
    if (path !== `/v1/questions/${stored.questionId}/answers`) return { status: 422, body: envelope(null) };
    const replayed = stored.state === 'answered';
    stored.state = 'answered';
    return { status: 200, body: envelope({ outcome: 'answered', replayed, question: { ...stored } }) };
  };
}

/** Run the suite without a test runner and give the names of its failing tests. */
async function failures(request: SendContractRequest): Promise<string[]> {
  const tests: [string, () => Promise<void>][] = [];
  const runner: ContractRunner = {
    describe: (_name, body) => body(),
    it: (name, body) => tests.push([name, body]),
    expect: (actual) => ({
      toBe: (expected) => {
        if (!Object.is(actual, expected)) throw new Error('not as expected');
      },
    }),
  };
  describeApiRoutesContract(request, runner);
  const failed: string[] = [];
  for (const [name, body] of tests) await body().catch(() => failed.push(name));
  return failed;
}

/** The correct fake with one kind of answer changed. */
function wrong(change: (response: { status: number; body: unknown }, path: string) => unknown): SendContractRequest {
  const right = fake();
  return async (request) => {
    const response = await right(request);
    return { ...response, ...(change(response, request.path) as object) };
  };
}

const RUNS = 'GET /v1/runs answers with the promised form';
const QUESTIONS = 'GET /v1/questions answers with the promised form';
const SCOPE = 'a route refuses a credential without its scope';
const UNKNOWN = 'an unknown question is not answered';
const ANSWER = 'POST /v1/questions/:id/answers answers once and repeats as a replay';

describe('the contract suite', () => {
  it('passes against a correct fake', async () => {
    expect(await failures(fake())).toEqual([]);
  });

  it('fails against a fake that answers another form', async () => {
    const formless = wrong((response) =>
      response.status === 200 ? { body: { operationId: 'op', code: 'OK', result: {} } } : {},
    );
    expect(await failures(formless)).toEqual([RUNS, QUESTIONS, ANSWER]);
  });

  it('fails against a fake that ignores the scope', async () => {
    const right = fake();
    const open: SendContractRequest = (request) =>
      right({ ...request, scope: request.method === 'GET' ? 'read' : 'message' });
    expect(await failures(open)).toEqual([SCOPE]);
  });

  it('fails against a fake that accepts an unknown question', async () => {
    const credulous = wrong((response) => (response.status === 422 ? { status: 200 } : {}));
    expect(await failures(credulous)).toEqual([UNKNOWN]);
  });

  it('fails against a fake that never reports a replay, or holds no open question', async () => {
    const forgetful = wrong((response) => ({
      body: JSON.parse(JSON.stringify(response.body).replace('"replayed":true', '"replayed":false')) as unknown,
    }));
    expect(await failures(forgetful)).toEqual([ANSWER]);
    const empty = wrong((response, path) =>
      path === '/v1/questions' ? { body: { operationId: 'op', code: 'OK', result: { questions: [] } } } : {},
    );
    expect(await failures(empty)).toEqual([ANSWER]);
  });
});

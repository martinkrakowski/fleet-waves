import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { IndependentReviewAdapter, type IndependentReviewTransportResult } from '../IndependentReviewAdapter.adapter.js';

const REQUEST: RunIndependentReviewRequest = {
  attemptId: 'att-1',
  candidateHeadSha: 'sha-candidate-head',
  implementerModel: 'example-provider/glm-5.3',
  reviewerModel: 'example-provider/grok-4.7',
};

async function run(extra: Record<string, unknown>) {
  const adapter = new IndependentReviewAdapter({
    runReview: async () =>
      ({
        rawOutput: 'ok',
        readOnlyVerified: true,
        result: 'pass',
        findings: [],
        completedAtIso: '2026-12-12T00:00:00.000Z',
        ...extra,
      }) as IndependentReviewTransportResult,
  });
  const result = await adapter.runIndependentReview(REQUEST);
  if (result.outcome !== 'completed') {
    throw new Error(`expected a completed review, got ${result.outcome}`);
  }
  return result;
}

describe('IndependentReviewAdapter transport propagation (APIRV1a)', () => {
  it('propagates an api transport and omits the fallback keys', async () => {
    const result = await run({ transport: 'api' });
    expect(result.transport).toBe('api');
    expect('fallbackFrom' in result).toBe(false);
    expect('fallbackCode' in result).toBe(false);
  });

  it('propagates a whole fallback trio from an opencode review', async () => {
    const result = await run({ transport: 'opencode', fallbackFrom: 'api', fallbackCode: 'timeout' });
    expect(result.transport).toBe('opencode');
    expect(result.fallbackFrom).toBe('api');
    expect(result.fallbackCode).toBe('timeout');
  });

  it('drops an unknown transport value and keeps the review', async () => {
    const result = await run({ transport: 'cli' });
    expect(result.result).toBe('pass');
    expect('transport' in result).toBe(false);
  });

  it('drops a fallback pair that does not come with opencode', async () => {
    const result = await run({ transport: 'api', fallbackFrom: 'api', fallbackCode: 'timeout' });
    expect(result.transport).toBe('api');
    expect('fallbackFrom' in result).toBe(false);
    expect('fallbackCode' in result).toBe(false);
  });

  it('drops a fallback source that has no code', async () => {
    const result = await run({ transport: 'opencode', fallbackFrom: 'api' });
    expect(result.transport).toBe('opencode');
    expect('fallbackFrom' in result).toBe(false);
    expect('fallbackCode' in result).toBe(false);
  });

  it('omits every transport key when the transport says nothing', async () => {
    const result = await run({});
    expect('transport' in result).toBe(false);
    expect('fallbackFrom' in result).toBe(false);
    expect('fallbackCode' in result).toBe(false);
  });
});

describe('IndependentReviewAdapter diagnostics propagation (REVCAPTURE-1)', () => {
  const diagnostics = {
    responseChars: 10, jsonParsed: true, verdictToken: 'FAIL', findingsDeclared: 0, findingsParsed: 0,
    finishReason: 'stop', truncated: false, inputChars: 99,
  };

  it('propagates well-formed diagnostics of an unknown review', async () => {
    expect((await run({ result: 'unknown', unknownReason: 'no-findings-on-fail', diagnostics })).diagnostics).toEqual(diagnostics);
  });

  it('drops malformed diagnostics, and any on a decided review, and keeps the review', async () => {
    const malformed = await run({ result: 'unknown', unknownReason: 'empty', diagnostics: { ...diagnostics, note: 'text' } });
    expect(malformed.result).toBe('unknown');
    expect('diagnostics' in malformed).toBe(false);
    expect('diagnostics' in (await run({ diagnostics }))).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import { MAX_API_REVIEW_DIFF_BYTES } from '../ApiReviewTransport.adapter.js';
import { MAX_CLI_PROMPT_BYTES } from '../CliReviewTransport.adapter.js';
import { buildReviewPrompt, MAX_OCM_EMBEDDED_DIFF_BYTES, MAX_OCM_PROMPT_BYTES } from '../OcmReviewTransport.adapter.js';
import { REVIEW_PROMPT_FRAMING_RESERVE_BYTES, reviewEmbedLimitsOf } from '../ReviewTransportRouter.js';

const OCM_LIMIT = { diffBytes: MAX_OCM_EMBEDDED_DIFF_BYTES, promptBytes: MAX_OCM_PROMPT_BYTES };
const CLI_LIMIT = { diffBytes: null, promptBytes: MAX_CLI_PROMPT_BYTES };
const API_LIMIT = { diffBytes: MAX_API_REVIEW_DIFF_BYTES, promptBytes: null };

function seat(id: string, tool: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, tool, model: `vendor/${id}`, roles: ['reviewer'], ...extra };
}

function chain(...seatIds: string[]): { seatId: string }[] {
  return seatIds.map((seatId) => ({ seatId }));
}

describe('review embed limits', () => {
  it('pins the framing reserve at or above what the real prompt builder adds around an empty diff and brief', () => {
    const framing = (kind: 'brief-check' | 'code-review' | 'pre-merge'): number => {
      const request: RunIndependentReviewRequest = {
        attemptId: 'attempt-' + 'a'.repeat(26),
        candidateHeadSha: 'a'.repeat(40),
        implementerModel: 'vendor/implementer',
        reviewerModel: 'vendor/reviewer',
        kind,
        // A brief-check refuses a blank brief, so the smallest brief is one byte, taken off below.
        briefText: 'x',
      };
      return Buffer.byteLength(buildReviewPrompt(request, 'b'.repeat(32), ''), 'utf8') - 1;
    };
    const measured = Math.max(framing('brief-check'), framing('code-review'), framing('pre-merge'));
    expect(REVIEW_PROMPT_FRAMING_RESERVE_BYTES).toBeGreaterThanOrEqual(measured);
    expect(REVIEW_PROMPT_FRAMING_RESERVE_BYTES - measured).toBeLessThanOrEqual(4096);
  });

  it('classes each seat by its transport, with the transports own caps', () => {
    const seats = [
      seat('ocm', 'opencode'),
      seat('cli-a', 'agy'),
      seat('cli-g', 'grok'),
      seat('direct', 'api'),
      seat('api-first', 'opencode', { reviewApiModel: 'vendor/wire' }),
      seat('api-first-variant', 'opencode', { reviewApiModel: 'vendor/wire', variant: 'low' }),
    ];
    const roleOf = (seatId: string) =>
      reviewEmbedLimitsOf(seats, { reviewer: chain(seatId) }).roles[0]?.seats;
    expect(roleOf('ocm')).toEqual([OCM_LIMIT]);
    expect(roleOf('cli-a')).toEqual([CLI_LIMIT]);
    expect(roleOf('cli-g')).toEqual([CLI_LIMIT]);
    expect(roleOf('direct')).toEqual([API_LIMIT]);
    expect(roleOf('api-first')).toEqual([API_LIMIT]);
    expect(roleOf('api-first-variant')).toEqual([OCM_LIMIT]);
  });

  it('reports each role with its own seats, dropping duplicates and leaving a role out when any seat cannot be classed', () => {
    const seats = [seat('a', 'opencode'), seat('b', 'opencode'), seat('c', 'agy'), seat('odd', 'mystery')];
    expect(
      reviewEmbedLimitsOf(seats, { reviewer: chain('a', 'b', 'c'), 'high-risk-reviewer': chain('c') }),
    ).toEqual({
      roles: [
        { role: 'reviewer', seats: [OCM_LIMIT, CLI_LIMIT] },
        { role: 'high-risk-reviewer', seats: [CLI_LIMIT] },
      ],
    });
    // An unclassifiable seat, an unknown seat id and an empty chain leave their role out; the other role stays.
    expect(reviewEmbedLimitsOf(seats, { reviewer: chain('a', 'odd'), 'high-risk-reviewer': chain('c') })).toEqual({
      roles: [{ role: 'high-risk-reviewer', seats: [CLI_LIMIT] }],
    });
    expect(reviewEmbedLimitsOf(seats, { reviewer: chain('a', 'missing'), 'high-risk-reviewer': [] })).toEqual({ roles: [] });
  });

  it('refuses hostile seats and chains with no roles and never throws or runs a getter', () => {
    let getterRuns = 0;
    const withGetter = { reviewer: chain('a') } as Record<string, unknown>;
    Object.defineProperty(withGetter, 'high-risk-reviewer', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return chain('a');
      },
    });
    const seats = [seat('a', 'opencode')];
    const hostile: [unknown, unknown][] = [
      [null, { reviewer: chain('a') }],
      [seats, null],
      [seats, 'reviewer'],
      [seats, []],
      [new Array(3), { reviewer: chain('a') }],
      [Array.from({ length: 257 }, (_, index) => seat(`s${index}`, 'opencode')), { reviewer: chain('s0') }],
      [seats, new Proxy({ reviewer: chain('a') }, { getOwnPropertyDescriptor: () => { throw new Error('trap'); } })],
      [seats, { reviewer: new Array(65).fill({ seatId: 'a' }) }],
      [seats, { reviewer: [{ seatId: '__proto__' }] }],
    ];
    for (const [index, [badSeats, badChains]] of hostile.entries()) {
      expect(reviewEmbedLimitsOf(badSeats, badChains), `case ${index}`).toEqual({ roles: [] });
    }
    // An accessor on one chain key is never read: that role is left out, the other role is unaffected.
    expect(reviewEmbedLimitsOf(seats, withGetter)).toEqual({ roles: [{ role: 'reviewer', seats: [OCM_LIMIT] }] });
    expect(getterRuns).toBe(0);
  });
});

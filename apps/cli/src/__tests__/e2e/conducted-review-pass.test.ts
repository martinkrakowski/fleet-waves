import { describe, expect, it } from 'vitest';

import { reviewPassTextFor } from './conducted.js';

const answerOf = (text: string): { verdict: string; findings: Array<Record<string, unknown>> } =>
  JSON.parse(text.replace(/^```json\n/, '').replace(/\n```$/, ''));

describe('the e2e fake reviewer answers a re-review prompt', () => {
  it('resolves a path-less prior with a path-less verdict', () => {
    const answer = answerOf(reviewPassTextFor(['- id r-1:f-1 (major) at no file: general gap']));
    expect(answer.findings).toEqual([{ severity: 'nit', summary: '[resolved] r-1:f-1' }]);
  });

  it('resolves priors by id, including a path with spaces and a line suffix', () => {
    const answer = answerOf(
      reviewPassTextFor([
        '- id r-1:f-1 (blocker) at docs/a b.md:7: x\n- id r-1:f-2 (major) at src/c.ts: y\n- id r-1:f-3 (major) at no file: z',
      ]),
    );
    expect(answer.findings).toEqual([
      { severity: 'nit', file: 'docs/a b.md', line: 7, summary: '[resolved] r-1:f-1' },
      { severity: 'nit', file: 'src/c.ts', line: 1, summary: '[resolved] r-1:f-2' },
      { severity: 'nit', summary: '[resolved] r-1:f-3' },
    ]);
  });

  it('cites the listed file and line exactly', () => {
    const answer = answerOf(reviewPassTextFor(['- id r-9:f-1 (blocker) at docs/a b.md:7: x']));
    expect(answer.findings).toEqual([{ severity: 'nit', file: 'docs/a b.md', line: 7, summary: '[resolved] r-9:f-1' }]);
  });

  it('a prompt with no listed priors is the plain PASS', () => {
    expect(answerOf(reviewPassTextFor(['nothing'])).findings).toEqual([]);
  });
});

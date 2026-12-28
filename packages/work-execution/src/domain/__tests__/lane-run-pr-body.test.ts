import { describe, expect, it } from 'vitest';

import { renderPrBody } from '../lane-run-pr-body.js';
import type { RenderPrBodyInput } from '../lane-run-pr-body.js';

const WORK_ORDER_ID = 'wo-01JB0000000000000000000000';
const RUN_ID = 'run-01JB0000000000000000000000';
const TITLE = 'Add the K6 render step';

function baseInput(): RenderPrBodyInput {
  return {
    workOrderId: WORK_ORDER_ID,
    title: TITLE,
    tier: 2,
    runId: RUN_ID,
    rounds: 2,
    gate: 'passed',
    reviews: [
      {
        kind: 'code-review',
        reviewerModel: 'review-model-a',
        round: 1,
        verdict: 'passed',
        findingCounts: { blocker: 0, major: 0, minor: 1, nit: 0 },
      },
    ],
    frozen: {
      hardToUndo: 'Rewrites the lane table in place.',
      assumptions: 'The journal is the only source of truth.',
      challengeThis: 'Revert with the lane rollback script if wrong.',
    },
  };
}

describe('renderPrBody', () => {
  it('renders the sections in order: What, Proof, Hard to undo, Assumptions, Challenge this', () => {
    const result = renderPrBody(baseInput());
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    const order = [
      result.body.indexOf('## What'),
      result.body.indexOf('## Proof'),
      result.body.indexOf('## Hard to undo'),
      result.body.indexOf('## Assumptions'),
      result.body.indexOf('## Challenge this'),
    ];
    for (const index of order) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('names the frozen title and the work order id under What', () => {
    const result = renderPrBody(baseInput());
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(result.title).toBe(TITLE);
    expect(result.body).toContain(TITLE);
    expect(result.body).toContain(`Work order: ${WORK_ORDER_ID}`);
  });

  it('states tier, gate and one line per review round under Proof', () => {
    const result = renderPrBody(baseInput());
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(result.body).toContain('Tier 2');
    expect(result.body).toContain('gate passed');
    expect(result.body).toContain('- code-review round 1: passed');
  });

  it('says that the test suites run in CI when the pull request is opened before them', () => {
    const result = renderPrBody({ ...baseInput(), gate: 'fast-passed' });
    expect(result.ok && result.body).toContain("Tier 2; fast gate passed, test suites run in this pull request's CI; rounds 2.");
  });

  it('carries the reviewer model name and counts and severities, never a finding summary', () => {
    const input = baseInput();
    const result = renderPrBody(input);
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(result.body).toContain('review-model-a');
    expect(result.body).toContain('minor 1');
    // The record shape has no reviewer text; a smuggled extra field never reaches the body.
    const smuggled = { ...input.reviews[0]!, findingSummary: 'SMUGGLED-FINDING-TEXT' } as unknown as RenderPrBodyInput['reviews'][number];
    const smuggledResult = renderPrBody({ ...input, reviews: [smuggled] });
    if (!smuggledResult.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(smuggledResult.body).not.toContain('SMUGGLED-FINDING-TEXT');
  });

  it('carries the three frozen D7 sections verbatim', () => {
    const result = renderPrBody(baseInput());
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(result.body).toContain('Rewrites the lane table in place.');
    expect(result.body).toContain('The journal is the only source of truth.');
    expect(result.body).toContain('Revert with the lane rollback script if wrong.');
  });

  it('refuses with missing-pr-notes when any frozen section is empty', () => {
    const blank = '';
    const whitespace = '   \n  ';
    for (const empty of [blank, whitespace]) {
      expect(renderPrBody({ ...baseInput(), frozen: { hardToUndo: empty, assumptions: 'a', challengeThis: 'c' } }))
        .toEqual({ ok: false, reason: 'missing-pr-notes' });
      expect(renderPrBody({ ...baseInput(), frozen: { hardToUndo: 'h', assumptions: empty, challengeThis: 'c' } }))
        .toEqual({ ok: false, reason: 'missing-pr-notes' });
      expect(renderPrBody({ ...baseInput(), frozen: { hardToUndo: 'h', assumptions: 'a', challengeThis: empty } }))
        .toEqual({ ok: false, reason: 'missing-pr-notes' });
    }
  });

  it('refuses with secret-shaped when any declared input carries a secret shape', () => {
    // Built from parts so the repository's own secret scan does not flag the fixture.
    const secret = ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('-');
    expect(renderPrBody({ ...baseInput(), title: `Fix ${secret}` }))
      .toEqual({ ok: false, reason: 'secret-shaped' });
    expect(renderPrBody({ ...baseInput(), frozen: { hardToUndo: secret, assumptions: 'a', challengeThis: 'c' } }))
      .toEqual({ ok: false, reason: 'secret-shaped' });
    const reviews = [{ ...baseInput().reviews[0]!, reviewerModel: secret }];
    expect(renderPrBody({ ...baseInput(), reviews }))
      .toEqual({ ok: false, reason: 'secret-shaped' });
  });

  it.each([
    ['a secret-shaped kind', { kind: ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('-') }],
    ['an unknown verdict', { verdict: 'approved-by-me' }],
    ['a negative count', { findingCounts: { blocker: -1, major: 0, minor: 0, nit: 0 } }],
    ['a non-numeric count', { findingCounts: { blocker: 0, major: Number.NaN, minor: 0, nit: 0 } }],
    ['a missing count', { findingCounts: { blocker: 0, major: 0, minor: 0 } }],
    ['a fractional round', { round: 1.5 }],
  ])('refuses with invalid-review for %s, never rendering it', (_label, patch) => {
    const reviews = [{ ...baseInput().reviews[0]!, ...patch }] as unknown as RenderPrBodyInput['reviews'];
    expect(renderPrBody({ ...baseInput(), reviews })).toEqual({ ok: false, reason: 'invalid-review' });
  });

  it('reports no findings only when every count is zero', () => {
    const reviews = [{ ...baseInput().reviews[0]!, findingCounts: { blocker: 0, major: 0, minor: 0, nit: 0 } }];
    const result = renderPrBody({ ...baseInput(), reviews });
    expect(result.ok && result.body).toContain('(no findings)');
  });

  it('refuses with too-long when the body exceeds the size cap', () => {
    const pad = 'x'.repeat(60_001);
    expect(renderPrBody({ ...baseInput(), frozen: { hardToUndo: pad, assumptions: 'a', challengeThis: 'c' } }))
      .toEqual({ ok: false, reason: 'too-long' });
  });

  it('adds no attribution footer', () => {
    const result = renderPrBody(baseInput());
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(result.body.toLowerCase()).not.toContain('generated by');
    expect(result.body.toLowerCase()).not.toContain('co-authored-by');
  });
});

describe('renderPrBody carried minors (GB1)', () => {
  it('states only the number of carried minors and never a severity, path or line', () => {
    const result = renderPrBody({
      ...baseInput(),
      carriedMinors: [
        { severity: 'minor', filePath: 'src/ex.ts', line: 4 },
        { severity: 'nit', filePath: 'src/other.ts', line: 9 },
        { severity: 'nit', filePath: null, line: 3 },
        { severity: 'minor', filePath: 'src/no-line.ts', line: null },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('unreachable: expected ok');
    }
    const challenge = result.body.slice(result.body.indexOf('## Challenge this'));
    // The whole section: the frozen paragraph, then exactly one line.
    expect(challenge).toBe(
      '## Challenge this\n\nRevert with the lane rollback script if wrong.\n- Minor remarks not fixed here: 4\n',
    );
    for (const absent of ['[minor]', '[nit]', 'src/', '(no path)', ':4', ':9']) {
      expect(result.body).not.toContain(absent);
    }
  });

  it('says 50 or more at the limit of the caller', () => {
    const bodyWith = (count: number): string => {
      const carriedMinors = Array.from({ length: count }, (_value, index) => ({
        severity: 'minor' as const,
        filePath: 'src/ex.ts',
        line: index + 1,
      }));
      const result = renderPrBody({ ...baseInput(), carriedMinors });
      if (!result.ok) {
        throw new Error('unreachable: expected ok');
      }
      return result.body;
    };
    expect(bodyWith(49).endsWith('\n- Minor remarks not fixed here: 49\n')).toBe(true);
    expect(bodyWith(50).endsWith('\n- Minor remarks not fixed here: 50 or more\n')).toBe(true);
    expect(bodyWith(51).endsWith('\n- Minor remarks not fixed here: 50 or more\n')).toBe(true);
  });

  it('without carried minors the text is byte for byte the earlier one', () => {
    const plain = renderPrBody(baseInput());
    const withEmpty = renderPrBody({ ...baseInput(), carriedMinors: [] });
    expect(withEmpty).toEqual(plain);
    if (!plain.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(plain.body).toBe(
      [
        '## What',
        '',
        TITLE,
        '',
        `Work order: ${WORK_ORDER_ID}`,
        `Run: ${RUN_ID}`,
        '',
        '## Proof',
        '',
        'Tier 2; gate passed; rounds 2.',
        '- code-review round 1: passed (minor 1) — review-model-a',
        '',
        '## Hard to undo',
        '',
        'Rewrites the lane table in place.',
        '',
        '## Assumptions',
        '',
        'The journal is the only source of truth.',
        '',
        '## Challenge this',
        '',
        'Revert with the lane rollback script if wrong.',
        '',
      ].join('\n'),
    );
  });

  it('still refuses a malformed carried minor', () => {
    const wellFormed = { severity: 'minor', filePath: 'src/ex.ts', line: 4 };
    for (const malformed of [null, undefined, 'src/ex.ts', 4, {}, { ...wellFormed, severity: 'major' }]) {
      expect(renderPrBody({ ...baseInput(), carriedMinors: [wellFormed, malformed] as never }))
        .toEqual({ ok: false, reason: 'invalid-review' });
    }
  });

  it.each([
    ['a blocker severity', [{ severity: 'blocker', filePath: 'src/ex.ts', line: 4 }]],
    ['a major severity', [{ severity: 'major', filePath: 'src/ex.ts', line: 4 }]],
    ['a non-integer line', [{ severity: 'minor', filePath: 'src/ex.ts', line: 1.5 }]],
    ['a zero line', [{ severity: 'minor', filePath: 'src/ex.ts', line: 0 }]],
    ['a non-string path', [{ severity: 'minor', filePath: 42, line: 4 }]],
    ['an absolute path', [{ severity: 'minor', filePath: '/etc/passwd', line: 1 }]],
    ['a dot-dot component', [{ severity: 'minor', filePath: 'src/../secret.ts', line: 1 }]],
    ['an empty component', [{ severity: 'minor', filePath: 'src//ex.ts', line: 1 }]],
    ['an empty path', [{ severity: 'minor', filePath: '', line: 1 }]],
    ['an over-long path', [{ severity: 'minor', filePath: 'a'.repeat(301), line: 1 }]],
    ['a path with a newline', [{ severity: 'minor', filePath: 'src/ex.ts\ninjected', line: 1 }]],
  ])('refuses invalid-review for %s', (_label, carriedMinors) => {
    expect(renderPrBody({ ...baseInput(), carriedMinors: carriedMinors as never }))
      .toEqual({ ok: false, reason: 'invalid-review' });
  });

  it('refuses a secret-shaped filePath with secret-shaped', () => {
    const secret = ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('-');
    expect(renderPrBody({ ...baseInput(), carriedMinors: [{ severity: 'minor', filePath: secret, line: 1 }] }))
      .toEqual({ ok: false, reason: 'secret-shaped' });
  });

  it('stays short however many carried minors with long paths it is given', () => {
    const carriedMinors = Array.from({ length: 220 }, (_value, index) => ({
      severity: 'minor' as const,
      filePath: 'src/' + String(index).padStart(3, '0') + '/' + 'a'.repeat(291),
      line: index + 1,
    }));
    const plain = renderPrBody(baseInput());
    if (!plain.ok) {
      throw new Error('unreachable: expected ok');
    }
    expect(renderPrBody({ ...baseInput(), carriedMinors }))
      .toEqual({ ...plain, body: plain.body + '- Minor remarks not fixed here: 50 or more\n' });
  });
});

describe('renderPrBody follow-ups', () => {
  const UNREAD = '- Some earlier reviews could not be read; the run status has the list.\n';

  function challengeOf(extra: Partial<RenderPrBodyInput>): string {
    const result = renderPrBody({ ...baseInput(), ...extra });
    if (!result.ok) {
      throw new Error(`unreachable: expected ok, got ${result.reason}`);
    }
    return result.body.slice(result.body.indexOf('## Challenge this'));
  }

  const PLAIN = '## Challenge this\n\nRevert with the lane rollback script if wrong.\n';

  it('states the number of kept findings and nothing else about them', () => {
    expect(challengeOf({ followUps: { total: 3, complete: true } })).toBe(`${PLAIN}- Remarks kept for later (not fixed here): 3\n`);
    // After the line of the carried minors, and nothing of an extra field.
    const followUps = { total: 1, complete: true, findings: [{ severity: 'major', filePath: 'src/ex.ts', line: 4 }] };
    expect(challengeOf({ carriedMinors: [{ severity: 'nit', filePath: null, line: null }], followUps })).toBe(
      `${PLAIN}- Minor remarks not fixed here: 1\n- Remarks kept for later (not fixed here): 1\n`,
    );
  });

  it('a body without follow-ups is byte for byte the earlier one', () => {
    const plain = renderPrBody(baseInput());
    expect(renderPrBody({ ...baseInput(), followUps: { total: 0, complete: true } })).toEqual(plain);
    expect(challengeOf({})).toBe(PLAIN);
  });

  it('says in the text that some reviews could not be read', () => {
    expect(challengeOf({ followUps: { total: 0, complete: false } })).toBe(`${PLAIN}${UNREAD}`);
    expect(challengeOf({ followUps: { total: 2, complete: false } })).toBe(
      `${PLAIN}- Remarks kept for later (not fixed here): 2\n${UNREAD}`,
    );
  });

  it('refuses a malformed follow-up count', () => {
    for (const followUps of [
      null, 3, [], {}, { total: 1 }, { complete: true }, { total: -1, complete: true }, { total: 1.5, complete: true },
      { total: '1', complete: true }, { total: 1, complete: 'yes' },
    ]) {
      expect(renderPrBody({ ...baseInput(), followUps: followUps as never }), JSON.stringify(followUps)).toEqual({
        ok: false, reason: 'invalid-review',
      });
    }
  });
});

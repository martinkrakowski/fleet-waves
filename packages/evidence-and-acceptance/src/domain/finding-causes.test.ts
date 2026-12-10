import { describe, expect, it } from 'vitest';

import {
  classifyFindingCauses,
  FINDING_CAUSE_CODES,
  MAX_FINDING_CAUSE_COUNT,
  MAX_FINDING_CAUSE_SUMMARY_LENGTH,
  type FindingCauseInput,
} from './finding-causes.js';

function finding(overrides: Partial<FindingCauseInput> = {}): FindingCauseInput {
  return { severity: 'major', summary: 'a finding', ...overrides };
}

const GOLDEN: Readonly<Record<(typeof FINDING_CAUSE_CODES)[number], string>> = {
  'missing-dependent-tests': 'the change has no tests for the dependent module',
  'harness-gap': 'the harness cannot reproduce the failure',
  lint: 'eslint reports an unused import',
  'design-key-mismatch': 'the design key does not match the spec',
  'wrong-source-of-value': 'the value is read from the wrong source',
  'id-collision': 'two records share an id collision in the index',
  'scope-widening': 'this is scope creep into the billing module',
  other: 'the naming reads awkwardly',
};

describe('classifyFindingCauses', () => {
  it('classifies a golden summary for every cause code', () => {
    for (const code of FINDING_CAUSE_CODES) {
      expect(classifyFindingCauses([finding({ summary: GOLDEN[code] })])).toEqual({
        ok: true,
        causeCodes: [code],
        severityCounts: { blocker: 0, major: 1, minor: 0, nit: 0 },
      });
    }
  });

  it('returns an empty cause list and zero counts for no findings', () => {
    expect(classifyFindingCauses([])).toEqual({
      ok: true,
      causeCodes: [],
      severityCounts: { blocker: 0, major: 0, minor: 0, nit: 0 },
    });
  });

  it('deduplicates cause codes in canonical order and tallies severities', () => {
    const result = classifyFindingCauses([
      finding({ severity: 'nit', summary: GOLDEN.other }),
      finding({ severity: 'blocker', summary: GOLDEN.lint }),
      finding({ severity: 'blocker', summary: GOLDEN.lint }),
      finding({ severity: 'minor', summary: GOLDEN['harness-gap'] }),
      finding({ severity: 'blocker', summary: GOLDEN['missing-dependent-tests'] }),
    ]);
    expect(result).toEqual({
      ok: true,
      causeCodes: ['missing-dependent-tests', 'harness-gap', 'lint', 'other'],
      severityCounts: { blocker: 3, major: 0, minor: 1, nit: 1 },
    });
  });

  it('does not treat an incidental mention of dependent tests as missing tests', () => {
    const result = classifyFindingCauses([
      finding({ severity: 'major', summary: 'dependent tests pass, but lint fails' }),
    ]);
    expect(result).toEqual({
      ok: true,
      causeCodes: ['lint'],
      severityCounts: { blocker: 0, major: 1, minor: 0, nit: 0 },
    });
  });

  it('classifies a summary containing a secret-shaped string without echoing it', () => {
    const secret = 'hunter2-PLACEHOLDER-SECRET-VALUE';
    const summary = `lint fails and leaks password ${secret} into the log`;
    const result = classifyFindingCauses([finding({ severity: 'major', summary })]);
    expect(result).toEqual({
      ok: true,
      causeCodes: ['lint'],
      severityCounts: { blocker: 0, major: 1, minor: 0, nit: 0 },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(classifyFindingCauses([finding({ summary: secret })])).toEqual({
      ok: true,
      causeCodes: ['other'],
      severityCounts: { blocker: 0, major: 1, minor: 0, nit: 0 },
    });
  });

  it('refuses null, undefined, and non-array findings with invalid-input', () => {
    for (const value of [null, undefined, {}, 'finding', 7]) {
      expect(classifyFindingCauses(value as unknown as FindingCauseInput[])).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('refuses malformed finding entries and invalid severity or summary types with invalid-input', () => {
    const malformed: unknown[] = [
      null,
      'a finding',
      ['blocker', 'a finding'],
      { severity: 'blocker' },
      { severity: 'blocker', summary: 42 },
      { severity: 'critical', summary: 'a finding' },
      { summary: 'a finding' },
    ];
    for (const entry of malformed) {
      expect(classifyFindingCauses([entry as FindingCauseInput])).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('refuses findings exceeding maximum length or summary length with budget-exhausted', () => {
    const tooMany = Array.from({ length: MAX_FINDING_CAUSE_COUNT + 1 }, () => finding());
    expect(classifyFindingCauses(tooMany)).toEqual({ ok: false, reason: 'budget-exhausted' });

    const atLimit = Array.from({ length: MAX_FINDING_CAUSE_COUNT }, () => finding());
    expect(classifyFindingCauses(atLimit).ok).toBe(true);

    const longSummary = finding({ summary: 'a'.repeat(MAX_FINDING_CAUSE_SUMMARY_LENGTH + 1) });
    expect(classifyFindingCauses([longSummary])).toEqual({
      ok: false,
      reason: 'budget-exhausted',
    });

    const maxSummary = finding({ summary: 'a'.repeat(MAX_FINDING_CAUSE_SUMMARY_LENGTH) });
    expect(classifyFindingCauses([maxSummary]).ok).toBe(true);
  });
});

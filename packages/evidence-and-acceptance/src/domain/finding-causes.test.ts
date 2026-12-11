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

  const INVALID = { ok: false, reason: 'invalid-input' } as const;
  const EXHAUSTED = { ok: false, reason: 'budget-exhausted' } as const;

  function classify(value: unknown) {
    return classifyFindingCauses(value as FindingCauseInput[]);
  }

  it.each([
    ['missing-dependent-tests', 'missing-dependent-tests'],
    ['no-dependent-test', 'missing-dependent-tests'],
    ['missing-tests', 'missing-dependent-tests'],
    ['wrong-source-of-value', 'wrong-source-of-value'],
    ['source-of-the-value', 'wrong-source-of-value'],
    ['id-collision', 'id-collision'],
    ['duplicate-id', 'id-collision'],
    ['scope-widening', 'scope-widening'],
  ])('classifies the hyphenated phrasing %s as %s', (summary, code) => {
    expect(classify([finding({ summary })])).toMatchObject({ ok: true, causeCodes: [code] });
  });

  it.each([
    ['unprettier', 'other'],
    ['uneslinted', 'other'],
    ['prettier', 'lint'],
    ['eslint', 'lint'],
    ['.prettierrc', 'lint'],
    ['.eslintrc', 'lint'],
  ])('matches lint tool names on word boundaries: %s is %s', (summary, code) => {
    expect(classify([finding({ summary })])).toMatchObject({ ok: true, causeCodes: [code] });
  });

  it('refuses array-like objects with invalid-input', () => {
    expect(classify({ length: 1, 0: finding() })).toEqual(INVALID);
  });

  it('refuses sparse array holes with invalid-input', () => {
    const trailingHole: unknown[] = [finding()];
    trailingHole.length = 2;
    expect(classify(new Array(1))).toEqual(INVALID);
    expect(classify(trailingHole)).toEqual(INVALID);
  });

  it('refuses an array entry even when valid severity and summary fields are attached', () => {
    const entry = Object.assign([], { severity: 'major', summary: 'a finding' });
    expect(classify([entry])).toEqual(INVALID);
  });

  it('refuses prototype-polluting severity values and ignores extra prototype-polluting keys', () => {
    for (const severity of ['__proto__', 'constructor', 'prototype']) {
      expect(classify([{ severity, summary: 'a finding' }])).toEqual(INVALID);
    }
    const entry: unknown = JSON.parse(
      '{"severity":"major","summary":"a finding","__proto__":{"polluted":1},"constructor":2,"prototype":3}',
    );
    expect(classify([entry])).toEqual({
      ok: true,
      causeCodes: ['other'],
      severityCounts: { blocker: 0, major: 1, minor: 0, nit: 0 },
    });
    expect('polluted' in {}).toBe(false);
  });

  it('refuses a throwing getter without propagating its error message', () => {
    const fail = (): never => {
      throw new Error('getter message');
    };
    const throwingEntries = [
      {
        summary: 'a finding',
        get severity() {
          return fail();
        },
      },
      {
        severity: 'major',
        get summary() {
          return fail();
        },
      },
    ];
    const throwingArrays = ['length', '0'].map(
      (key) =>
        new Proxy([finding()], {
          get: (target, property) => (property === key ? fail() : Reflect.get(target, property)),
        }),
    );
    for (const value of [...throwingEntries.map((entry) => [entry]), ...throwingArrays]) {
      expect(classify(value)).toEqual(INVALID);
    }
  });

  it('reads each finding field once even when a getter or Proxy changes between reads', () => {
    const reads: string[] = [];
    const first: Record<string, unknown> = { severity: 'blocker', summary: GOLDEN.lint };
    const changing = (name: string, key: string): unknown => {
      const seenBefore = reads.includes(`${name}.${key}`);
      reads.push(`${name}.${key}`);
      return seenBefore ? 42 : first[key];
    };
    const getterEntry = {
      get severity() {
        return changing('getter', 'severity');
      },
      get summary() {
        return changing('getter', 'summary');
      },
    };
    const proxyEntry = new Proxy({}, { get: (_, key) => changing('proxy', String(key)) });
    const elements: unknown[] = [getterEntry, proxyEntry];
    const findings = new Proxy(elements, {
      get: (target, key) => {
        reads.push(`findings.${String(key)}`);
        return Reflect.get(target, key) as unknown;
      },
    });

    expect(classify(findings)).toEqual({
      ok: true,
      causeCodes: ['lint'],
      severityCounts: { blocker: 2, major: 0, minor: 0, nit: 0 },
    });
    expect([...reads].sort()).toEqual([
      'findings.0',
      'findings.1',
      'findings.length',
      'getter.severity',
      'getter.summary',
      'proxy.severity',
      'proxy.summary',
    ]);
  });

  it('refuses an array or Proxy with enormous length in O(1) before reading elements', () => {
    expect(classify(new Array(2 ** 32 - 1))).toEqual(EXHAUSTED);
    for (const length of [Number.MAX_SAFE_INTEGER, Infinity]) {
      const reads: PropertyKey[] = [];
      const findings = new Proxy([], {
        get: (_, key) => {
          reads.push(key);
          return key === 'length' ? length : finding();
        },
      });
      expect(classify(findings)).toEqual(EXHAUSTED);
      expect(reads).toEqual(['length']);
    }
  });

  it('refuses a Proxy reporting a non-integer, negative or non-numeric length with invalid-input', () => {
    for (const length of [Number.NaN, -1, 1.5, '1']) {
      const findings = new Proxy([finding()], {
        get: (target, key) => (key === 'length' ? length : (Reflect.get(target, key) as unknown)),
      });
      expect(classify(findings)).toEqual(INVALID);
    }
  });

  it('enforces deterministic refusal precedence between count budget, invalid entry, and summary length', () => {
    const long = finding({ summary: 'a'.repeat(MAX_FINDING_CAUSE_SUMMARY_LENGTH + 1) });
    const tooMany = Array.from({ length: MAX_FINDING_CAUSE_COUNT + 1 }, () => null);
    expect(classify(tooMany)).toEqual(EXHAUSTED);
    expect(classify([null, long])).toEqual(INVALID);
    expect(classify([long, null])).toEqual(EXHAUSTED);
  });
});

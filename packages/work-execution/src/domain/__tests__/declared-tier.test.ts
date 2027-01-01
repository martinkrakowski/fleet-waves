import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  checkDeclaredRunTier,
  MAX_DECLARED_TIER_DOCUMENT_LENGTH,
} from '../declared-tier.js';

function check(documentText: string, unitId = 'AB1', carriedTier: 1 | 2 = 2) {
  return checkDeclaredRunTier({ documentText, unitId, carriedTier }, types.isProxy);
}

function refusedWith(reason: string) {
  return { outcome: 'refused', reason };
}

function conflictAt(...lines: number[]) {
  return { outcome: 'unknown', reason: 'conflicting-declarations', lines };
}

const ABSENT = { outcome: 'unknown', reason: 'unit-absent', lines: [] };
const VALID = { documentText: '**AB1** (Tier 2)', unitId: 'AB1', carriedTier: 2 };

const TIER_TABLE = [
  '| Unit | Scope | Tier | After |',
  '|---|---|---|---|',
  '| AB1 | mentions AB2 | 2 | none (Tier 1) |',
  '| AB10 | longer id | 1 | AB1 |',
  '| XY1 | records | 0/1 | owner |',
  '| AB2 | T0 | 1 | AB1 |',
].join('\n');

const LANE_TABLE = [
  '| # | Lane | Plan | Tier | Why here |',
  '|---|---|---|---|---|',
  '| 1 | R1: a failing review blocks | #1 | 2 | after V1 |',
  '| 2 | V1: coverage | #2 | 1 | precedes R1: the receipt work |',
  '| 3 | R10: other | #3 | 0 | T2 |',
].join('\n');

const DISPOSITION_TABLE = [
  '| Unit | Disposition |',
  '|---|---|',
  '| S1 split gate | keep (T0, scripts; D4: adopted through KS6) |',
  '| KS4a/KS4b warm pool | keep (T2 ×2). W2 |',
  '| K8 shadow replay | **drop** (was T2): replayed in CI |',
  "| K11b' driver pass | keep (T1, apps/cli) |",
  '| Q10 metrics | **merge → S7** (was T2) |',
  '| T2x odd token | keep (T2x) |',
].join('\n');

describe('checkDeclaredRunTier declarations', () => {
  it('matches and disagrees on heading declarations with boundary checks and CRLF trimming', () => {
    const text = [
      '**AB10 — longer id.** (Tier 1)',
      '**AB1-x — suffixed id.** (Tier 1)',
      'prose **AB1** (Tier 1)',
      '**AB1 — stall.** (Tier 2, no decision needed.) (Tier 20)',
      'trailing prose',
    ].join('\r\n');
    const sourceLine = '**AB1 — stall.** (Tier 2, no decision needed.) (Tier 20)';

    expect(check(text)).toEqual({ outcome: 'match', tier: 2, line: 4, sourceLine });
    expect(check(text, 'AB1', 1)).toEqual({ outcome: 'disagree', carried: 1, declared: 2, line: 4, sourceLine });
    expect(check('  **AB1** (Tier 0)')).toEqual({
      outcome: 'disagree', carried: 2, declared: 0, line: 1, sourceLine: '  **AB1** (Tier 0)',
    });
    expect(check('**AB1** (tier 2) (Tier 3) (Tier 12)')).toEqual(ABSENT);
  });

  it('matches, disagrees, and checks boundaries on Unit/Tier and Lane/Tier tables without reading After or Why cells', () => {
    expect(check(TIER_TABLE)).toEqual({
      outcome: 'match', tier: 2, line: 3, sourceLine: '| AB1 | mentions AB2 | 2 | none (Tier 1) |',
    });
    expect(check(TIER_TABLE, 'AB2')).toMatchObject({ outcome: 'disagree', declared: 1, line: 6 });
    expect(check(LANE_TABLE, 'R1')).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
    expect(check(LANE_TABLE, 'V1', 1)).toMatchObject({ outcome: 'match', tier: 1, line: 4 });
    expect(check(LANE_TABLE, 'R10')).toMatchObject({ outcome: 'disagree', declared: 0, line: 5 });
    expect(check(LANE_TABLE, 'R')).toEqual(ABSENT);
  });

  it('applies a table header only until the first non-table line', () => {
    const text = '| Unit | Tier |\n|---|---|\n\n| AB1 | 2 |';
    expect(check(text)).toEqual(ABSENT);
  });

  it('matches, disagrees, and handles multi-unit and dropped rows on Disposition tables', () => {
    expect(check(DISPOSITION_TABLE, 'S1')).toMatchObject({ outcome: 'disagree', declared: 0, line: 3 });
    expect(check(DISPOSITION_TABLE, 'KS4a')).toMatchObject({ outcome: 'match', tier: 2, line: 4 });
    expect(check(DISPOSITION_TABLE, 'KS4b', 1)).toMatchObject({ outcome: 'disagree', declared: 2, line: 4 });
    expect(check(DISPOSITION_TABLE, 'K11b', 1)).toMatchObject({ outcome: 'match', tier: 1, line: 6 });
    for (const unit of ['K8', 'Q10', 'KS6', 'S7', 'KS4']) {
      expect(check(DISPOSITION_TABLE, unit)).toEqual(ABSENT);
    }
    expect(check(DISPOSITION_TABLE, 'T2x')).toEqual(conflictAt(8));
  });

  it('uses only the Tier column when a table has both Tier and Disposition', () => {
    const text = '| Unit | Disposition | Tier |\n|---|---|---|\n| AB1 | keep (T1) | 2 |';
    expect(check(text)).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
  });

  it('returns unknown conflicting-declarations for ambiguous and conflicting tier declarations', () => {
    expect(check('**AB1** (Tier 0/1)', 'AB1', 1)).toEqual(conflictAt(1));
    expect(check('**AB1** (Tier 2) then (Tier 1)')).toEqual(conflictAt(1));
    expect(check(TIER_TABLE, 'XY1', 1)).toEqual(conflictAt(5));
    for (const cell of ['T1 / T0', 'T1 script + T0']) {
      const text = `| Unit | Disposition |\n|---|---|\n| AB1 and AB2 | keep (${cell}) |`;
      expect(check(text, 'AB1', 1)).toEqual(conflictAt(3));
      expect(check(text, 'AB2', 1)).toEqual(conflictAt(3));
    }
    expect(check('**AB1** (Tier 2)\n\n**AB1** (Tier 1)', 'AB1', 1)).toEqual(conflictAt(1, 3));
    const many = Array.from({ length: 12 }, (_, index) => `**AB1** (Tier ${index % 2 + 1})`).join('\n');
    expect(check(many)).toEqual(conflictAt(1, 2, 3, 4, 5, 6, 7, 8));
  });

  it('returns conflicting-declarations for slash alternatives and suffixed tokens on headings', () => {
    for (const marker of ['Tier 1 / Tier 2', 'Tier 1/T2', 'Tier 1/3', 'Tier 2x', 'Tier 2-draft']) {
      expect(check(`**AB1** (${marker})`)).toEqual(conflictAt(1));
      expect(check(`**AB1** (${marker})`, 'AB1', 1)).toEqual(conflictAt(1));
    }
  });

  it('returns conflicting-declarations for slash alternatives in Disposition cells', () => {
    for (const cell of ['T0/1', 'T1/2', 'T1 / 2', 'T1/T2x', 'T2x/T1']) {
      const text = `| Unit | Disposition |\n|---|---|\n| AB1 | keep (${cell}) |`;
      expect(check(text, 'AB1', 1)).toEqual(conflictAt(3));
    }
  });

  it('returns conflicting-declarations when one heading parenthetical names two tiers', () => {
    for (const marker of [
      'Tier 1 or Tier 2', 'Tier 1 + Tier 2', 'Tier 1, Tier 2', 'Tier 1 or 2', 'Tier 2, was T1',
      'Tier 1–2', 'Tiers 1 and 2', 'now T1, then T2', 'Tier 1 (or Tier 2)', 'Tier 1-2',
    ]) {
      expect(check(`**AB1** (${marker})`, 'AB1', 1)).toEqual(conflictAt(1));
      expect(check(`**AB1** (${marker})`)).toEqual(conflictAt(1));
    }
    expect(check('**AB1** (Tier 2, T2 review ×2)')).toMatchObject({ outcome: 'match', tier: 2 });
  });

  it('reads a multiplied count as a count and not as another tier', () => {
    const table = '| Unit | Disposition |\n|---|---|\n| AB1 | keep (T2 ×3). W6 |';
    expect(check(table)).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
    expect(check('**AB1** (Tier 2 ×3)')).toMatchObject({ outcome: 'match', tier: 2 });
  });

  it('applies the module token boundary to slashed and suffixed tokens in Disposition cells', () => {
    const table = (cell: string) => `| Unit | Disposition |\n|---|---|\n| AB1 | keep (${cell}) |`;
    for (const cell of ['foo_T1/2', 'T1_/2 T1/', 'T2, scripts/T1-check', 'T1 or 2', 'T2, Tier 1']) {
      expect(check(table(cell), 'AB1', 1)).toEqual(conflictAt(3));
    }
    expect(check(table('T2, replaces A-T1/B'))).toMatchObject({ outcome: 'match', tier: 2 });
  });

  it('returns conflicting-declarations for a Tier cell that is not exactly one tier but holds a tier digit', () => {
    for (const cell of ['1/3', '2x', '2-draft', '1/T2', '1 or 2']) {
      const table = `| Unit | Tier |\n|---|---|\n| AB1 | ${cell} |`;
      expect(check(table)).toEqual(conflictAt(3));
      expect(check(`**AB1** (Tier 2)\n${table}`)).toEqual(conflictAt(1, 4));
    }
    for (const cell of ['—', '2 (data)', '1 (read route, F-READS)']) {
      expect(check(`| Unit | Tier |\n|---|---|\n| AB1 | ${cell} |`)).toEqual(ABSENT);
    }
    expect(check('| Unit | Tier |\n|---|---|\n| AB1 | 2 + 0 |')).toEqual(conflictAt(3));
  });

  it('declares no tier from a row that mentions a drop or merge without starting with keep', () => {
    for (const cell of ['**AB1 merges into S7** (was T2)', '**AB1 dropped** (was T2)', 'now merged in S7, T2']) {
      expect(check(`| Unit | Disposition |\n|---|---|\n| AB1 | ${cell} |`)).toEqual(ABSENT);
    }
    const kept = '| Unit | Disposition |\n|---|---|\n| AB1 | keep (T2). **Q10 merges → S7** |';
    expect(check(kept)).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
  });

  it('returns conflicting-declarations for declarations inside fenced code blocks', () => {
    for (const fence of ['```', '~~~']) {
      expect(check(`${fence}md\n**AB1** (Tier 2)\n${fence}`)).toEqual(conflictAt(2));
      expect(check(`${fence}\n| Unit | Tier |\n|---|---|\n| AB1 | 2 |\n${fence}`)).toEqual(conflictAt(4));
      expect(check(`${fence}\nexample\n${fence}\n**AB1** (Tier 2)`)).toMatchObject({ outcome: 'match', line: 4 });
    }
  });

  it('declares no tier from dropped or merged Disposition rows that mention one', () => {
    const cells = [
      '**drop** (was T2)',
      'Dropped, was T2',
      '**merge → T2**',
      "**merge → the reap lanes** for the command. The rest stays as **K9'** (T2)",
      "**A-S merges → SR7**; W9 keep (T2)",
    ];
    for (const cell of cells) {
      expect(check(`| Unit | Disposition |\n|---|---|\n| AB1 | ${cell} |`)).toEqual(ABSENT);
    }
    const kept = '| Unit | Disposition |\n|---|---|\n| AB1 | keep (T2). **Q10 merges into S7** |';
    expect(check(kept)).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
  });

  it('closes a fence only on the same character, at least as long, with nothing after it', () => {
    const declaration = '**AB1** (Tier 2)';
    const stillFenced = [
      ['~~~md', '```', declaration, '```', '~~~'],
      ['````', '```', declaration, '```', '````'],
      ['```', '~~~', declaration, '```'],
      ['```', '```ts', declaration, '```'],
      ['```', '    ```', declaration, '```'],
      ['    ```', '```', declaration],
    ];
    for (const lines of stillFenced) {
      expect(check(lines.join('\n'))).toEqual(conflictAt(lines.indexOf(declaration) + 1));
    }
    const notFenced = [
      ['```foo``` starts a paragraph', declaration],
      ['```', '~~~', '```', declaration],
      ['~~~', 'example', '~~~~  ', declaration],
      ['  ```a', 'example', '```', declaration],
    ];
    for (const lines of notFenced) {
      expect(check(lines.join('\n'))).toMatchObject({ outcome: 'match', line: lines.length });
    }
  });

  it('returns conflicting-declarations for a slash between a tier word and its digit', () => {
    for (const marker of ['Tier 2, tier / 2', 'Tier 2, Tier/2', 'Tier/2']) {
      expect(check(`**AB1** (Tier 2) (${marker})`)).toEqual(conflictAt(1));
    }
    expect(check('| Unit | Disposition |\n|---|---|\n| AB1 | keep (T1, Tier/1) |', 'AB1', 1)).toEqual(conflictAt(3));
  });

  it('reads a suffixed word after punctuation as prose only when the same tier is declared outright', () => {
    expect(check('**AB1** (Tier 2, per tier: 2-phase)')).toMatchObject({ outcome: 'match', tier: 2 });
    const table = '| Unit | Disposition |\n|---|---|\n| AB1 | keep (T2; checks tier, 2x faster) |';
    expect(check(table)).toMatchObject({ outcome: 'match', tier: 2, line: 3 });
    for (const marker of ['Tier 1, per tier: 2x', 'Tier 2, tier: 2-3', 'Tier: 2-draft']) {
      expect(check(`**AB1** (${marker})\n| Unit | Tier |\n|---|---|\n| AB1 | 2 |`)).toEqual(conflictAt(1, 4));
    }
    expect(check('**AB1** (Tier 2) (Tier **0/1**)')).toEqual(conflictAt(1));
  });

  it('scans a long run of multiplied counts in linear time', () => {
    const counts = ' ×1'.repeat(200_000);
    const slashes = ' T2'.repeat(100_000);
    const started = performance.now();

    expect(check(`**AB1** (Tier 2${counts})`)).toMatchObject({ outcome: 'match' });
    expect(check(`**AB1** (Tier 2${slashes})`)).toMatchObject({ outcome: 'match' });
    // Takes well under a second; a text read again for each count takes minutes.
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it('matches earliest line when heading and table agree and caps sourceLine at 500 characters', () => {
    const heading = `**AB1** (Tier 2) ${'x'.repeat(600)}`;
    const text = `intro\n${heading}\n| Unit | Tier |\n|---|---|\n| AB1 | 2 |`;
    expect(check(text)).toEqual({ outcome: 'match', tier: 2, line: 2, sourceLine: heading.slice(0, 500) });
  });

  it('returns unknown unit-absent for an absent unit and an empty document', () => {
    expect(check('**AB2** (Tier 2)')).toEqual(ABSENT);
    expect(check('')).toEqual(ABSENT);
  });
});

describe('checkDeclaredRunTier refusals', () => {
  it('refuses null and undefined with invalid-input', () => {
    expect(checkDeclaredRunTier(null, types.isProxy)).toEqual(refusedWith('invalid-input'));
    expect(checkDeclaredRunTier(undefined, types.isProxy)).toEqual(refusedWith('invalid-input'));
  });

  it('refuses arrays, array-likes, and malformed or polluting records without invoking getters', () => {
    let calls = 0;
    const trap = {
      enumerable: true,
      get: () => {
        calls += 1;
        throw new Error('read');
      },
    };
    const sparse: unknown[] = new Array(3);
    Object.defineProperty(sparse, 1, trap);
    const polluting = ['__proto__', 'constructor', 'prototype'].flatMap((key) => {
      const extra = { ...VALID };
      const swapped: Record<string, unknown> = { documentText: '', unitId: 'AB1' };
      for (const target of [extra, swapped]) {
        Object.defineProperty(target, key, { enumerable: true, value: { polluted: true } });
      }
      const flat: Record<string, unknown> = { documentText: '', unitId: 'AB1' };
      Object.defineProperty(flat, key, { enumerable: true, value: 2 });
      return [extra, swapped, flat];
    });
    const malformed: unknown[] = [
      sparse,
      [],
      { length: 1e15 },
      { documentText: '', unitId: 'AB1' },
      { ...VALID, extra: 1 },
      { ...VALID, [Symbol('s')]: 1 },
      Object.defineProperty({ documentText: '', unitId: 'AB1' }, 'carriedTier', { enumerable: false, value: 2 }),
      'text',
      7,
      ...polluting,
    ];

    for (const input of malformed) {
      expect(checkDeclaredRunTier(input, types.isProxy)).toEqual(refusedWith('invalid-input'));
    }
    const lyingLength = Object.defineProperty({}, 'length', trap);
    expect(checkDeclaredRunTier(lyingLength, types.isProxy)).toEqual(refusedWith('hostile-input'));
    expect(calls).toBe(0);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(check('__proto__ constructor **AB1** (Tier 2)\n**AB1** (Tier 2)')).toMatchObject({ outcome: 'match' });
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it('refuses a throwing getter and throwing Proxy with hostile-input', () => {
    let calls = 0;
    const thrower = (): never => {
      calls += 1;
      throw new Error('read');
    };
    for (const key of ['documentText', 'unitId', 'carriedTier']) {
      const input = Object.defineProperty({ ...VALID }, key, { enumerable: true, get: thrower });
      expect(checkDeclaredRunTier(input, types.isProxy)).toEqual(refusedWith('hostile-input'));
    }
    const proxy = new Proxy({ ...VALID }, { get: thrower, ownKeys: thrower, getPrototypeOf: thrower });

    expect(checkDeclaredRunTier(proxy, types.isProxy)).toEqual(refusedWith('hostile-input'));
    expect(calls).toBe(0);
    // Without an injected detector the trap runs, and the throw is still typed.
    expect(checkDeclaredRunTier(proxy)).toEqual(refusedWith('hostile-input'));
    expect(checkDeclaredRunTier(VALID, thrower)).toEqual(refusedWith('hostile-input'));
  });

  it('refuses non-string and Proxy documentText with invalid-document', () => {
    let gets = 0;
    const proxied = new Proxy({}, {
      get: () => {
        gets += 1;
        return undefined;
      },
    });
    for (const documentText of [1, true, null, proxied]) {
      expect(checkDeclaredRunTier({ ...VALID, documentText }, types.isProxy)).toEqual(refusedWith('invalid-document'));
    }
    expect(gets).toBe(0);
    expect(checkDeclaredRunTier({ ...VALID, carriedTier: proxied }, types.isProxy))
      .toEqual(refusedWith('invalid-carried-tier'));
    for (const documentText of [{}, [], undefined, Number.NaN]) {
      expect(checkDeclaredRunTier({ ...VALID, documentText }, types.isProxy)).toEqual(refusedWith('invalid-input'));
    }
    expect(checkDeclaredRunTier({ ...VALID, unitId: proxied }, types.isProxy)).toEqual(refusedWith('invalid-input'));
  });

  it('refuses a document past the cost bound and accepts exactly 1048576 characters', () => {
    const head = '**AB1** (Tier 2)\n';
    const exact = head + 'x'.repeat(1_048_576 - head.length);

    expect(MAX_DECLARED_TIER_DOCUMENT_LENGTH).toBe(1_048_576);
    expect(exact).toHaveLength(1_048_576);
    expect(check(exact)).toMatchObject({ outcome: 'match', line: 1 });
    expect(check(`${exact}x`)).toEqual(refusedWith('document-too-large'));
  });

  it('refuses invalid unit ids and wrong primitive carried tiers', () => {
    for (const unitId of ['', 'ab1', '1A', 'A-', 'A_1', 'A.*', `A${'1'.repeat(32)}`, 1]) {
      expect(checkDeclaredRunTier({ ...VALID, unitId })).toEqual(refusedWith('invalid-unit'));
    }
    for (const carriedTier of ['1', '2', 0, 3, true, null]) {
      expect(checkDeclaredRunTier({ ...VALID, carriedTier })).toEqual(refusedWith('invalid-carried-tier'));
    }
    expect(check('', 'A')).toEqual(ABSENT);
    expect(check('', `A${'1'.repeat(31)}`)).toEqual(ABSENT);
  });
});

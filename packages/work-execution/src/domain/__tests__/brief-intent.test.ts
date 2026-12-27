import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { compareBriefIntent } from '../brief-intent.js';

const FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['TIER: 1', 'intent-tier'],
  ['OWNED: src/a.ts', 'intent-owned'],
  ['ALLOWED: src/b.ts', 'intent-allowed'],
  ['GATE: yarn build', 'intent-gate'],
  ['DEPENDS: none', 'intent-depends'],
  ['BASE: main', 'intent-base'],
  ['GOAL: add a comparer', 'intent-goal'],
];
const NOTES = ['Some prose.', ...FIELDS.map(([line]) => line)].join('\n');

const READY = { verdict: 'ready', reason: 'intent-equal' };
const INVALID = { verdict: 'unknown', reason: 'invalid-input' };
const NOT_TEXT = { verdict: 'format', reason: 'not-text' };

function compare(left: unknown, right: unknown) {
  return compareBriefIntent(left, right, types.isProxy);
}

function change(reason: string) {
  return { verdict: 'needs-owner', reason };
}

/** Both argument orders, so neither side can be left unread. */
function bothSides(value: unknown) {
  return [compare(value, NOTES), compare(NOTES, value)];
}

describe('compareBriefIntent', () => {
  it('a non-string notes value returns format', () => {
    for (const value of [42, null, true, {}, []]) {
      expect(bothSides(value)).toEqual([NOT_TEXT, NOT_TEXT]);
    }
  });

  it('a keyed object, a non-empty array or a missing value returns unknown', () => {
    const values: unknown[] = [
      undefined,
      { notes: NOTES },
      JSON.parse('{"__proto__": 1}'),
      { constructor: 1 },
      { prototype: 1 },
      { length: 1e12, 0: NOTES },
      [NOTES],
      new Array(3),
      new Map(),
      {
        get notes(): string {
          throw new Error('read');
        },
      },
    ];
    for (const value of values) {
      expect(bothSides(value)).toEqual([INVALID, INVALID]);
    }
  });

  it('notes over the byte cap return unknown', () => {
    const atCap = `${NOTES}\n${'x'.repeat(65_536 - NOTES.length - 1)}`;
    expect(atCap).toHaveLength(65_536);
    expect(compare(atCap, atCap)).toEqual(READY);
    expect(bothSides(`${atCap}x`)).toEqual([INVALID, INVALID]);
  });

  it('a Proxy notes value returns unknown', () => {
    // An empty object is otherwise plain data, so only the Proxy check can refuse this one.
    const wrapped = new Proxy({}, {});
    expect(bothSides(wrapped)).toEqual([INVALID, INVALID]);
  });

  it('notes with no intent field return format', () => {
    const noIntent = { verdict: 'format', reason: 'no-intent' };
    const prose = 'Only prose.\n  TIER: 1\ntier: 1\n## Goals\ntext';
    expect(compare(prose, prose)).toEqual(noIntent);
    expect(bothSides('')).toEqual([noIntent, noIntent]);
  });

  it('any one changed intent field returns needs-owner', () => {
    for (const [line, reason] of FIELDS) {
      const changed = NOTES.replace(line, `${line} `);
      expect(compare(NOTES, changed)).toEqual({ verdict: 'needs-owner', reason });
      expect(compare(changed, NOTES)).toEqual({ verdict: 'needs-owner', reason });
    }
  });

  it('the first differing field in order sets the reason', () => {
    const changed = NOTES.replace('BASE: main', 'BASE: other').replace('OWNED: src/a.ts', 'OWNED: src/c.ts');
    expect(compare(NOTES, changed)).toEqual({ verdict: 'needs-owner', reason: 'intent-owned' });
  });

  it('a removed or repeated field line returns needs-owner', () => {
    const tier = { verdict: 'needs-owner', reason: 'intent-tier' };
    expect(compare(NOTES, NOTES.replace('TIER: 1\n', ''))).toEqual(tier);
    expect(compare(NOTES, `TIER: 2\n${NOTES}`)).toEqual(tier);
    expect(compare(NOTES, `${NOTES}\nTIER: 2`)).toEqual(tier);
  });

  it('a secret-shaped notes value returns format', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    for (const outcome of bothSides(`${NOTES}\n${secret}`)) {
      expect(outcome).toEqual({ verdict: 'format', reason: 'secret-shaped' });
      expect(JSON.stringify(outcome)).not.toContain(secret);
    }
  });

  it('prose outside the intent fields stays ready', () => {
    expect(compare(NOTES, NOTES.replace('Some prose.', 'Other prose.'))).toEqual(READY);
  });

  it('the gate block stops at the next field', () => {
    const notes = 'GATE: yarn build\n  yarn lint\nDEPENDS: one';
    expect(compare(notes, notes.replace('yarn lint', 'yarn test'))).toEqual({
      verdict: 'needs-owner',
      reason: 'intent-gate',
    });
    expect(compare(notes, notes.replace('DEPENDS: one', 'DEPENDS: two'))).toEqual({
      verdict: 'needs-owner',
      reason: 'intent-depends',
    });
  });

  it('the gate block stops at a heading or a blank line', () => {
    for (const newline of ['\n', '\r\n']) {
      for (const end of ['', '  ', '## Notes']) {
        const notes = ['GATE: yarn build', 'yarn lint', end, 'trailing prose'].join(newline);
        expect(compare(notes, notes.replace('trailing', 'other'))).toEqual(READY);
        expect(compare(notes, notes.replace('yarn lint', 'yarn test'))).toEqual({
          verdict: 'needs-owner',
          reason: 'intent-gate',
        });
      }
    }
  });

  it('an empty or tab-indented heading line does not end a goal heading', () => {
    for (const newline of ['\n', '\r\n']) {
      for (const line of ['##  ', '## ', '\t# x', '    # x']) {
        const notes = ['## Goal', line, 'last line'].join(newline);
        expect(compare(notes, notes.replace('last line', 'changed line'))).toEqual({
          verdict: 'needs-owner',
          reason: 'intent-goal',
        });
      }
    }
  });

  it('a fenced line is neither a field nor a heading', () => {
    for (const fence of ['```', '~~~~']) {
      const notes = ['## Goal', fence, '## Other', fence, 'last line'].join('\n');
      expect(compare(notes, notes.replace('last line', 'changed'))).toEqual(change('intent-goal'));
      const fenced = `${NOTES}\n${fence}sh\nTIER: 2\n${fence}`;
      expect(compare(NOTES, fenced)).toEqual(READY);
    }
  });

  it('a fence closes only on its own marker at full length', () => {
    for (const inner of ['~~~~', '```', '```` x']) {
      const notes = ['TIER: 1', '````', inner, 'TIER: 2', '````'].join('\n');
      expect(compare(notes, notes.replace('TIER: 2', 'TIER: 3'))).toEqual(READY);
    }
  });

  it('an unclosed fence never returns ready', () => {
    const open = `${NOTES}\n\`\`\`\nTIER: 2`;
    for (const outcome of [...bothSides(open), compare(open, open)]) {
      expect(outcome).toEqual({ verdict: 'format', reason: 'open-fence' });
    }
  });

  it('a fenced gate command is compared, also across blank lines', () => {
    for (const head of ['GATE:\n', 'GATE:\n\n', 'GATE: see below\n\n']) {
      const notes = `${head}\`\`\`\n# build\n\nTIER: x\nyarn test\n\`\`\`\nDEPENDS: none`;
      expect(compare(notes, notes.replace('yarn test', 'yarn lint'))).toEqual(change('intent-gate'));
    }
  });

  it('a goal section ends only at a heading of the same or a higher level', () => {
    for (const end of ['## Next', '# Top']) {
      const notes = ['## Goal', '### Detail', 'inner', end, 'after'].join('\n');
      expect(compare(notes, notes.replace('inner', 'changed'))).toEqual(change('intent-goal'));
      expect(compare(notes, notes.replace('after', 'changed'))).toEqual(READY);
    }
  });

  it('an indented hash line continues the gate block', () => {
    const notes = 'GATE: yarn build\n  # lint\n  yarn lint\n\n  yarn test';
    expect(compare(notes, notes.replace('yarn lint', 'yarn e2e'))).toEqual(change('intent-gate'));
    expect(compare(notes, notes.replace('yarn test', 'yarn e2e'))).toEqual(change('intent-gate'));
  });

  it('an absent goal matches an absent goal', () => {
    expect(compare('TIER: 1\nfirst', 'TIER: 1\nsecond')).toEqual(READY);
    expect(compare('TIER: 1', 'TIER: 1\nGOAL: new')).toEqual({ verdict: 'needs-owner', reason: 'intent-goal' });
  });

  it('a goal heading is compared in full', () => {
    const goal = { verdict: 'needs-owner', reason: 'intent-goal' };
    for (const newline of ['\n', '\r\n']) {
      const notes = ['##  Goal ##', 'first line', '', 'last line', '## Other', 'tail'].join(newline);
      expect(compare(notes, notes.replace('last line', 'changed line'))).toEqual(goal);
      expect(compare(notes, notes.replace('##  Goal ##', '## Goal'))).toEqual(goal);
      expect(compare(notes, notes.replace('tail', 'changed tail'))).toEqual(READY);
    }
  });

  it('a GOAL line takes the place of a goal heading', () => {
    const notes = 'GOAL: one\n## Goal\nfirst';
    expect(compare(notes, notes.replace('first', 'second'))).toEqual(READY);
  });
});

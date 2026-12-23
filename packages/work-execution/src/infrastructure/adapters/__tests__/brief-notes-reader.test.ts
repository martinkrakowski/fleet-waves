import { describe, expect, it } from 'vitest';

import { readBriefNotes } from '../brief-notes-reader.js';

const BASE: Readonly<Record<string, string>> = {
  ID: 'SAMPLE-UNIT-A',
  TIER: '2',
  WORKSPACE: '@fleet/sample',
  GATE: 'yarn build\nyarn typecheck\nyarn sample:check',
  VERIFY: 'none',
  DEPENDS: 'SAMPLE-UNIT-B',
  OWNED: 'packages/sample/src/a.ts, packages/sample/src/b.ts',
  ALLOWED: 'packages/sample/src/a.ts, packages/sample/src/b.ts, packages/sample/src/c.ts',
};

/** A notes text with some keys replaced; `null` leaves a key out. */
function notesText(overrides: Readonly<Record<string, string | null>> = {}): string {
  return Object.entries({ ...BASE, ...overrides })
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

const NOTES = {
  id: 'SAMPLE-UNIT-A',
  tier: 2,
  owned: ['packages/sample/src/a.ts', 'packages/sample/src/b.ts'],
  allowed: ['packages/sample/src/a.ts', 'packages/sample/src/b.ts', 'packages/sample/src/c.ts'],
  gateCommands: ['yarn build', 'yarn typecheck', 'yarn sample:check'],
  depends: ['sample-unit-b'],
};

/** Assembled at run time so that no credential-shaped literal is in the file. */
const SECRET = ['ghp', 'a1B2'.repeat(9)].join('_');

const repeated = (count: number, item: (index: number) => string): string[] =>
  Array.from({ length: count }, (_, index) => item(index));

const refused = (reason: string) => ({ ok: false, reason });

describe('readBriefNotes', () => {
  it('reads every field of a notes text', () => {
    expect(readBriefNotes(notesText())).toStrictEqual({ ok: true, notes: NOTES });
    expect(readBriefNotes(notesText().replaceAll('\n', '\r\n'))).toStrictEqual({
      ok: true,
      notes: NOTES,
    });
    expect(
      readBriefNotes(notesText({ ID: 'other.id_1', TIER: '0', DEPENDS: 'none' })),
    ).toStrictEqual({ ok: true, notes: { ...NOTES, id: 'other.id_1', tier: 0, depends: [] } });
  });

  it('reads gate commands up to the next key', () => {
    const text = notesText({ GATE: '\n  yarn one  \n\nyarn two\nTRAILER: x\nyarn not-a-command' });
    expect(readBriefNotes(text)).toMatchObject({
      notes: { gateCommands: ['yarn one', 'yarn two'] },
    });
    const most = repeated(32, (index) => `run ${index}`);
    expect(readBriefNotes(notesText({ GATE: most.join('\n') }))).toMatchObject({
      notes: { gateCommands: most },
    });
  });

  it('strips backticks and the new marker from paths', () => {
    const text = notesText({
      OWNED: '`src/a.ts`, src/b.ts (new), `src/c.ts` (new), `src/d.ts (new)`',
      ALLOWED: '`dir/e f.ts`',
    });
    expect(readBriefNotes(text)).toMatchObject({
      notes: { owned: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'], allowed: ['dir/e f.ts'] },
    });
    const most = repeated(64, (index) => `src/${index}.ts`);
    expect(readBriefNotes(notesText({ OWNED: most.join(',') }))).toMatchObject({
      notes: { owned: most },
    });
  });

  it('skips unknown keys, also reserved names', () => {
    const text = [
      'free text before the first key',
      notesText(),
      '__proto__: {"polluted":true}',
      'constructor: x',
      'prototype: x',
      'CONSTRUCTOR: x',
      'CONSTRUCTOR: y',
      '__PROTO__: x',
    ].join('\n');
    const result = readBriefNotes(text);
    expect(result).toStrictEqual({ ok: true, notes: NOTES });
    expect(Object.keys(result.ok ? result.notes : {})).toEqual(Object.keys(NOTES));
    expect(Object.getPrototypeOf(result.ok ? result.notes : null)).toBe(Object.prototype);
  });

  it('refuses non-text, oversized and secret-shaped input', () => {
    const arrayLike = { 0: 'I', 1: 'D', length: 2 };
    for (const value of [undefined, null, 7, true, [notesText()], arrayLike]) {
      expect(readBriefNotes(value)).toStrictEqual(refused('not-a-string'));
    }
    const room = 65_536 - Buffer.byteLength(`${notesText()}\n`);
    expect(readBriefNotes(`${notesText()}\n${'x'.repeat(room)}`)).toMatchObject({ ok: true });
    expect(readBriefNotes(`${notesText()}\n${'x'.repeat(room + 1)}`)).toStrictEqual(
      refused('too-large'),
    );
    // Fewer characters than the bound, more bytes; also secret-shaped and without a key.
    expect(readBriefNotes(`${SECRET}\n${'é'.repeat(33_000)}`)).toStrictEqual(refused('too-large'));
    expect(readBriefNotes(`${notesText()}\nnote ${SECRET}`)).toStrictEqual(
      refused('secret-shaped'),
    );
    expect(readBriefNotes(`ID: a\nID: a\n${SECRET}`)).toStrictEqual(refused('secret-shaped'));
  });

  it('refuses a missing and a repeated required key', () => {
    for (const key of ['ID', 'TIER', 'OWNED', 'ALLOWED', 'GATE', 'DEPENDS']) {
      expect(readBriefNotes(notesText({ [key]: null }))).toStrictEqual(refused('missing-key'));
      expect(readBriefNotes(`${notesText()}\n${key}: ${BASE[key]}`)).toStrictEqual(
        refused('duplicate-key'),
      );
    }
    for (const text of ['', 'just prose', '{"ID":"a","TIER":2}', 'id: a\ntier: 1']) {
      expect(readBriefNotes(text)).toStrictEqual(refused('missing-key'));
    }
    // A repeated key is reported before a missing one.
    expect(readBriefNotes('TIER: 1\nTIER: 1')).toStrictEqual(refused('duplicate-key'));
  });

  it('refuses a bad id, tier, path, gate list and dependency list', () => {
    const cases: readonly (readonly [string, readonly string[], string])[] = [
      ['ID', ['', 'a b', 'a/b', 'a'.repeat(20)], 'bad-id'],
      ['TIER', ['', '3', '-1', '1.0', '01', 'one', '1 2'], 'bad-tier'],
      [
        'OWNED',
        [
          '',
          '``',
          'a.ts,',
          '/etc/a',
          'C:/outside/a.ts',
          'c:a',
          'a\\b',
          'a\u0007b',
          'a\u0085b',
          '.',
          '..',
          './a',
          'a/../b',
          'a/..',
          repeated(65, (index) => `f${index}`).join(','),
        ],
        'bad-path',
      ],
      ['ALLOWED', ['', 'ok.ts, ../a'], 'bad-path'],
      ['GATE', ['', '\n\n', repeated(33, (index) => `run ${index}`).join('\n')], 'bad-gate'],
      ['DEPENDS', ['a b', 'one,,two', 'none, a'], 'bad-depends'],
    ];
    for (const [key, values, reason] of cases) {
      for (const value of values) {
        expect(readBriefNotes(notesText({ [key]: value })), `${key}=${value}`).toStrictEqual(
          refused(reason),
        );
      }
    }
    // The reasons keep their order when several fields are bad.
    const order = ['ID', 'TIER', 'OWNED', 'GATE', 'DEPENDS'] as const;
    const reasons = ['bad-id', 'bad-tier', 'bad-path', 'bad-gate', 'bad-depends'];
    const bad = ['a b', '9', '..', '', 'a b'];
    for (const [first, reason] of reasons.entries()) {
      const overrides = Object.fromEntries(
        order.slice(first).map((key, offset) => [key, bad[first + offset] ?? '']),
      );
      expect(readBriefNotes(notesText(overrides))).toStrictEqual(refused(reason));
    }
  });
});

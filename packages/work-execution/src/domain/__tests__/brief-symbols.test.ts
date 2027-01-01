import { describe, expect, it } from 'vitest';

import { briefSymbolsOf } from '../brief-symbols.js';

const ok = (symbols: readonly string[]) => ({ outcome: 'ok', symbols });

describe('briefSymbolsOf', () => {
  it('extracts camelCase, two-capital PascalCase, and UPPER_SNAKE backticked symbols', () => {
    const dispatch = 'Relies on `parseHeaders`, on `LaneRun` and on `MAX_PATHS`.';
    expect(briefSymbolsOf(dispatch)).toEqual(ok(['parseHeaders', 'LaneRun', 'MAX_PATHS']));
  });

  it('strips trailing call parentheses and skips short or single-capital words', () => {
    const dispatch = 'Call `parseHeaders(a, b)` and `LaneRun()` but not `Readme`, `parsH` or `short`.';
    expect(briefSymbolsOf(dispatch)).toEqual(ok(['parseHeaders', 'LaneRun']));
  });

  it('skips fenced blocks, Commands, and Required test titles sections', () => {
    const dispatch = [
      '## Goal',
      '',
      'Relies on `parseHeaders`.',
      '',
      '```text',
      '`fencedName`',
      '```',
      '',
      '## Commands',
      '',
      '`commandName`',
      '',
      '## Run',
      '',
      '`runName`',
      '',
      '## Required test titles',
      '',
      '- `testTitleName`',
      '',
      '## Rules',
      '',
      '`keptName`',
    ].join('\n');
    expect(briefSymbolsOf(dispatch)).toEqual(ok(['parseHeaders', 'keptName']));
  });

  it('skips paths, flags, and FLEET_ environment variables', () => {
    const dispatch = [
      'See `packages/work-execution/src/domain/brief-symbols.ts`,',
      '`--dry-run`, `FLEET_STATE_DIR`, `some.file.ts` and `parseHeaders`.',
    ].join('\n');
    expect(briefSymbolsOf(dispatch)).toEqual(ok(['parseHeaders']));
  });

  it('a name declared once is skipped at every mention', () => {
    const declared = 'Add `parseHeaders` (new) and rely on `parseHeaders` and `otherName`.';
    expect(briefSymbolsOf(declared)).toEqual(ok(['otherName']));

    const borrowed = 'Add `parseHeaders` (from UI-U4b) and rely on `parseHeaders` and `otherName`.';
    expect(briefSymbolsOf(borrowed)).toEqual(ok(['otherName']));

    const section = [
      '## New symbols',
      '',
      '- `parseHeaders`',
      '',
      '## Goal',
      '',
      'Rely on `parseHeaders` and `otherName`.',
    ].join('\n');
    expect(briefSymbolsOf(section)).toEqual(ok(['otherName']));
  });

  it('returns too-many when more than 200 unique symbols are found', () => {
    const names = Array.from({ length: 201 }, (_, index) => `symbol${index}Name`);
    const dispatch = names.map((name) => `\`${name}\``).join(' ');
    expect(briefSymbolsOf(dispatch)).toEqual({ outcome: 'too-many' });

    const allowed = names.slice(0, 200);
    expect(briefSymbolsOf(allowed.map((name) => `\`${name}\``).join(' '))).toEqual(ok(allowed));
  });

  it('a very long line ends in linear time', () => {
    const long = 'a'.repeat(240_000);
    const line = `\`parseHeaders\` ${'`parseHeaders` '.repeat(20_000)}\`${long}\``;
    const started = Date.now();
    const result = briefSymbolsOf(line);
    const elapsed = Date.now() - started;
    expect(result).toEqual(ok(['parseHeaders']));
    // Takes milliseconds; a line read again for each name takes more than a minute.
    expect(elapsed).toBeLessThan(10_000);
  }, 60_000);

  it('names no symbol in an empty brief', () => {
    expect(briefSymbolsOf('')).toEqual(ok([]));
    expect(briefSymbolsOf('   \n\t\n  ')).toEqual(ok([]));
  });

  it('names a symbol the notes hold', () => {
    expect(briefSymbolsOf('Relies on `parseHeaders`.', 'Also on `otherName`.')).toEqual(
      ok(['parseHeaders', 'otherName']),
    );
  });
});

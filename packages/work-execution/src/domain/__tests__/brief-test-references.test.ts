import { describe, expect, it } from 'vitest';

import {
  BRIEF_TEST_WARNINGS_MAX,
  BRIEF_TEXT_MAX_CHARS,
  REQUIRED_TEST_TITLES_MAX,
  TEST_TITLE_MAX_CHARS,
  UNIT_ID_MAX_CHARS,
  changedModulesOf,
  isTestFile,
  namesRealCommandRun,
  realCommandWarnings,
  requiredTestTitlesOf,
  startsOwnCommand,
  unitIdOf,
  unlistedTestWarnings,
} from '../brief-test-references.js';
import type { CommandCheckEntry } from '../brief-test-references.js';

describe('brief test references', () => {
  it('counts a file under __tests__ only when it is TypeScript', () => {
    expect(['a/__tests__/x.ts', 'a/__tests__/deep/x.tsx', 'a/x.test.ts', 'x.spec.tsx'].filter(isTestFile)).toHaveLength(4);
    expect(['a/__tests__/x.json', 'a/__tests__/x.snap', 'a/__tests__/x.md', 'a/x.ts'].filter(isTestFile)).toEqual([]);
  });

  it('keeps the likeliest tests under the cap and counts the rest', () => {
    const modules = changedModulesOf(['packages/x/src/sub/thing.ts']);
    const rest = Array.from({ length: BRIEF_TEST_WARNINGS_MAX }, (_, i) => `packages/x/a/t${String(i).padStart(2, '0')}.test.ts`);
    const likely = ['packages/x/src/sub/__tests__/near.test.ts', 'packages/x/z/thing.test.ts'];
    const warnings = unlistedTestWarnings([...rest, ...likely], [], modules);
    expect(warnings.slice(0, 3)).toEqual([
      'test-not-listed: packages/x/z/thing.test.ts',
      'test-not-listed: packages/x/src/sub/__tests__/near.test.ts',
      'test-not-listed: packages/x/a/t00.test.ts',
    ]);
    expect(warnings).toHaveLength(BRIEF_TEST_WARNINGS_MAX + 1);
    expect(warnings.at(-1)).toBe('test-not-listed: 2 more');
  });

  it('reads the required test titles of one brief', () => {
    const brief = [
      '# QA-3-b: read from a pinned commit',
      '',
      '## Other Section',
      '',
      '- `ignored other title`',
      '',
      '## Required Test Titles',
      '',
      '- `alpha behaviour holds`',
      '- `beta behaviour holds`',
      '- `__proto__`',
      '- `alpha behaviour holds`',
      '',
      '## Last Section',
      '',
      '- `ignored last title`',
      '',
    ].join('\n');
    expect(requiredTestTitlesOf(brief)).toEqual(['alpha behaviour holds', 'beta behaviour holds', '__proto__']);
    expect(requiredTestTitlesOf('# E5: another\n\n## Required Test Titles\n\n- `gamma behaviour holds`\n'))
      .toEqual(['gamma behaviour holds']);
    expect(requiredTestTitlesOf('# E5: another\n\n## Notes\n\n- `gamma behaviour holds`\n')).toEqual([]);
    const twice = '## Required Test Titles\n\n- `one`\n\n## Required Test Titles\n\n- `two`\n';
    expect(requiredTestTitlesOf(twice)).toEqual([]);
  });

  it('says nothing about a brief with too many or malformed titles', () => {
    const section = (titles: readonly string[]): string =>
      `# QA-3: fact\n\n## Required Test Titles\n\n${titles.map((title) => `- \`${title}\``).join('\n')}\n`;
    const many = Array.from({ length: REQUIRED_TEST_TITLES_MAX + 1 }, (_, i) => `title number ${String(i)}`);
    expect(requiredTestTitlesOf(section(many))).toBeNull();
    expect(requiredTestTitlesOf(section([`x`.repeat(TEST_TITLE_MAX_CHARS + 1)]))).toBeNull();
    expect(requiredTestTitlesOf(section([`x`.repeat(TEST_TITLE_MAX_CHARS)]))).toEqual(['x'.repeat(TEST_TITLE_MAX_CHARS)]);
    expect(requiredTestTitlesOf(section(['title with a\u0007 control']))).toBeNull();
    expect(requiredTestTitlesOf(section(['']))).toBeNull();
    expect(requiredTestTitlesOf('# QA-3: fact\n\n## Required Test Titles\n\n- plain title without backticks\n'))
      .toBeNull();
    expect(requiredTestTitlesOf('# QA-3: fact\n'.padEnd(BRIEF_TEXT_MAX_CHARS + 1, 'x'))).toBeNull();
    expect(requiredTestTitlesOf('# QA-3: fact\n'.padEnd(BRIEF_TEXT_MAX_CHARS, 'x'))).toEqual([]);
  });

  it('reads the unit id from the first heading only', () => {
    expect(unitIdOf('# QA-3-b: read from a pinned commit\n# ZZ-9: a later heading\n')).toBe('QA-3-b');
    expect(unitIdOf('# E5: short id\r\nmore text')).toBe('E5');
    expect(unitIdOf('# H7: short id')).toBe('H7');
    expect(unitIdOf('# Ab3: a lower-case letter before the first digit')).toBe('Ab3');
    expect(unitIdOf('# ABC: no digit')).toBeNull();
    expect(unitIdOf('# qa-3: lowercase start')).toBeNull();
    expect(unitIdOf('# QA-3 without a colon')).toBeNull();
    expect(unitIdOf('plain text\n# QA-3: not the first line')).toBeNull();
    const longest = `A${'1'.repeat(UNIT_ID_MAX_CHARS - 1)}`;
    expect(unitIdOf(`# ${longest}: bounded`)).toBe(longest);
    expect(unitIdOf(`# A${'1'.repeat(UNIT_ID_MAX_CHARS)}: overlong`)).toBeNull();
  });

  it('refuses non-text and array-like brief input with a typed null', () => {
    for (const input of [null, undefined, 42, {}, [], { '# QA-3: x': true }, { 0: '# QA-3: x', length: 1 }]) {
      expect(requiredTestTitlesOf(input)).toBeNull();
      expect(unitIdOf(input)).toBeNull();
    }
    const brief = '# QA-3: fact\n\n## Required Test Titles\n\n- `alpha behaviour holds`\n';
    expect(requiredTestTitlesOf(brief)).toEqual(['alpha behaviour holds']);
    expect(unitIdOf(brief)).toBe('QA-3');
  });

  it('ignores code fences and treats reserved words as plain titles', () => {
    const brief = [
      '# QA-3: fact',
      '',
      '```markdown',
      '## Required Test Titles',
      '- `fenced title`',
      '```',
      '',
      '## Required Test Titles',
      '',
      '- `constructor`',
      '- `prototype`',
      '- `__proto__`',
      '```',
      '- `inside fence title`',
      '```',
      '',
    ].join('\n');
    expect(requiredTestTitlesOf(brief)).toEqual(['constructor', 'prototype', '__proto__']);
    expect(unitIdOf(brief)).toBe('QA-3');
  });

  it('closes a code fence only with a marker of its own kind and length', () => {
    const inFence = (open: string, inner: string, close: string): string =>
      [
        '# QA-3: fact', '', open, inner, '## Required Test Titles', '- `fenced title`', close, '',
        '## Required Test Titles', '', '- `first title`', open, inner, '- `inside fence title`', close,
        '- `last title`', '',
      ].join('\n');
    const fences = [['```', '~~~', '```'], ['~~~', '```', '~~~'], ['````md', '```', '````'], ['```', '```ts', '`````']];
    for (const [open, inner, close] of fences) {
      expect(requiredTestTitlesOf(inFence(open!, inner!, close!))).toEqual(['first title', 'last title']);
    }
  });

  it('takes the first code span of an item as its title', () => {
    const titlesOf = (item: string) => requiredTestTitlesOf(`# QA-3: fact\n\n## Required Test Titles\n\n- ${item}\n`);
    expect(titlesOf('`first title` (`path/x.test.ts`, `path/y.test.ts`)')).toEqual(['first title']);
    expect(titlesOf('new: `first title`')).toEqual(['first title']);
    expect(titlesOf('``reads `x` as text`` (`path/x.test.ts`)')).toEqual(['reads `x` as text']);
    expect(titlesOf('`` `x` stands first `` (`path/x.test.ts`)')).toEqual(['`x` stands first']);
    for (const item of ['`never closed', '``closed by a shorter run`', '`closed by a longer run``']) {
      expect(titlesOf(item)).toBeNull();
    }
  });

  it('reads a line that opens and ends a code span as text, not as a fence', () => {
    const brief = '# QA-3: fact\n\n```inline```\n\n## Required Test Titles\n\n- `first title`\n';
    expect(requiredTestTitlesOf(brief)).toEqual(['first title']);
  });
});

describe('runs of the own program', () => {
  const entry = (path: string, kind: CommandCheckEntry['kind'], text: string): CommandCheckEntry =>
    ({ path, kind, text });
  /** The shape of a real composition file of this repository: an argument list with the entry file. */
  const runnerText = [
    "import { execFile } from 'node:child_process';",
    "const cliArgv = [process.execPath, fileURLToPath(new URL('../bin.js', import.meta.url)), '--state-dir', dir];",
    'execFile(cliArgv[0]!, cliArgv);',
  ].join('\n');
  const plainTitles = ['alpha behaviour holds'] as const;

  it('warns when an owned file starts the built program and no title names a run of it', () => {
    const entries = [
      entry('packages/x/src/runner.ts', 'blob', runnerText),
      entry('packages/x/src/plain.ts', 'blob', 'export {};\n'),
      entry('packages/x/src/runner.test.ts', 'blob', runnerText),
      entry('packages/x/notes.md', 'blob', runnerText),
    ];
    expect(realCommandWarnings(entries, [...plainTitles])).toEqual([
      'real-command-not-tested: packages/x/src/runner.ts',
    ]);
    for (const notCounting of ['really commands the runner', 'starts the program for real', 'builtins of the command']) {
      expect(namesRealCommandRun(notCounting)).toBe(false);
    }
  });

  it('adds no such warning when a title names a run of the real command', () => {
    const entries = [entry('packages/x/src/runner.ts', 'blob', runnerText)];
    for (const title of ['runs the real command', 'Runs The Built CLI', 'starts the REAL program']) {
      expect(namesRealCommandRun(title)).toBe(true);
      expect(realCommandWarnings(entries, [title])).toEqual([]);
    }
    expect(realCommandWarnings(entries, ['alpha behaviour holds', 'runs the real command'])).toEqual([]);
    expect(realCommandWarnings(entries, [...plainTitles])).toEqual([
      'real-command-not-tested: packages/x/src/runner.ts',
    ]);
  });

  it('does not judge a mention in a comment', () => {
    const commented = [
      '// spawn(ctl, cliArgv) would start bin.js here',
      '/* const cliPath = join(root, "bin.js"); execFile(cliPath); */',
      'export {};',
    ].join('\n');
    expect(startsOwnCommand(commented)).toBe(false);
    expect(realCommandWarnings([entry('src/a.ts', 'blob', commented)], [...plainTitles])).toEqual([]);
    expect(startsOwnCommand(`${commented}\n${runnerText}`)).toBe(true);
  });

  it('holds quotes open, so a slash pair inside a string starts no comment', () => {
    const address = "const where = 'https://host/a//b'; execFile('bin.js');\nexport {};\n";
    expect(startsOwnCommand(address)).toBe(true);
    expect(realCommandWarnings([entry('src/a.ts', 'blob', address)], [...plainTitles])).toEqual([
      'real-command-not-tested: src/a.ts',
    ]);
    const blocked = "const where = 'https://host/a//b'; /* the rest was advice */\nexport {};\n";
    expect(startsOwnCommand(blocked)).toBe(false);
  });

  it('gives the named warning for an unreadable or oversized file, none for absent and tree entries', () => {
    const entries = [
      entry('packages/x/src/gone.ts', 'absent', ''),
      entry('packages/x/src/folder.ts', 'tree', ''),
      entry('packages/x/src/lost.ts', 'unreadable', ''),
      entry('packages/x/src/huge.ts', 'oversized', ''),
    ];
    expect(realCommandWarnings(entries, [...plainTitles])).toEqual([
      'real-command-check-unreadable: packages/x/src/lost.ts',
      'real-command-check-unreadable: packages/x/src/huge.ts',
    ]);
  });

  it('says nothing without titles and stops at the warning cap', () => {
    const entries = [entry('packages/x/src/runner.ts', 'blob', runnerText)];
    expect(realCommandWarnings(entries, null)).toEqual([]);
    expect(realCommandWarnings(entries, [])).toEqual([]);
    const many = Array.from({ length: BRIEF_TEST_WARNINGS_MAX + 5 }, (_, index) =>
      entry(`packages/x/src/r${String(index).padStart(2, '0')}.ts`, 'blob', runnerText));
    expect(realCommandWarnings(many, [...plainTitles])).toHaveLength(BRIEF_TEST_WARNINGS_MAX);
  });

  it('treats reserved words in a file text and in titles as plain words', () => {
    const text = "const __proto__ = 'bin.js';\nspawn(__proto__, ['x']);\n";
    expect(realCommandWarnings([entry('src/a.ts', 'blob', text)], ['constructor', 'prototype', '__proto__']))
      .toEqual(['real-command-not-tested: src/a.ts']);
    expect(realCommandWarnings([entry('src/a.ts', 'blob', 'export {};\n')], ['constructor', 'prototype', '__proto__']))
      .toEqual([]);
  });
});

/** The referencing-test search against a real repository in a temporary folder; no network. */

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  REQUIRED_TEST_TITLES_MAX,
  TEST_TITLE_MAX_CHARS,
  changedModulesOf,
  isTestFile,
} from '../../../domain/brief-test-references.js';
import { PinnedCommitReadAdapter } from '../PinnedCommitReadAdapter.adapter.js';

const executor: CommandExecutorPort = {
  async run(argv) {
    const [command, ...args] = argv;
    const run = spawnSync(command!, args, { encoding: 'utf8' });
    return { exitCode: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
  },
};

/** One title stands in each file; a file is searched exactly when the domain calls it a test. */
const TITLE_PATHS = [
  '__tests__/helper.ts',
  'packages/w/__tests__/cases.ts',
  'packages/w/__tests__/deep/view.tsx',
  'packages/w/__tests__/data.json',
  'packages/w/my__tests__/cases.ts',
  'packages/w/__tests__.ts',
  'packages/w/src/one.test.ts',
  'packages/w/src/two.test.tsx',
  'packages/w/src/three.spec.ts',
  'packages/w/src/four.spec.tsx',
  'packages/w/src/five.test.js',
  'packages/w/src/sixtest.ts',
  'packages/w/src/näme "quoted" file.test.ts',
  'packages/w/src/plain.ts',
];

let repo = '';
let commit = '';

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'referencing-tests-'));
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  write('packages/x/src/thing.use-case.ts', 'export {};\n');
  write('packages/x/src/imports.test.ts', "import '../src/thing.use-case.js';\n");
  write('packages/x/src/thing-usage.test.ts', "import '../index.js';\n");
  write('packages/x/src/other.test.ts', "import './something.use-case.js';\n");
  write('packages/y/src/thing.test.ts', 'export {};\n');
  write('packages/x/src/not-a-test.ts', "import './thing.use-case.js';\n");
  write('packages/y/src/foreign.test.ts', "import '../../x/src/thing.use-case.js';\n");
  write('packages/x/__tests__/support.ts', "import '../src/thing.use-case.js';\n");
  write('packages/x/__tests__/thing.json', '"./thing.use-case.js"\n');
  write('packages/x/__tests__/thing.snap', "'./thing.use-case.js'\n");
  write('packages/x/__tests__/thing.md', "'./thing.use-case.js'\n");
  for (const extension of ['jsx', 'ts', 'tsx']) {
    write(`packages/x/src/by-${extension}.test.ts`, `import './widget.${extension}';\n`);
  }
  write('rooted.test.ts', "import './rooted.js';\n");
  write('packages/x/src/rooted.test.ts', "import './rooted.js';\n");
  write('packages/z/src/title-product.ts', "export const text = 'quoted title in product';\n");
  write(
    'packages/z/src/__tests__/title-check.test.ts',
    [
      "it('alpha behaviour holds', () => {});",
      'it("beta behaviour holds", () => {});',
      'it(`__proto__`, () => {});',
      "it('größe → [a-z]+ (50%) $x', () => {});",
      "it('alpha \\'escaped\\' behaviour holds', () => {});",
      '',
    ].join('\n'),
  );
  write('packages/z/src/other.spec.tsx', "it('gamma behaviour holds', () => {});\n");
  write('packages/z/src/title-product.test.ts.bak', "'title in a backup file'\n");
  for (const [index, path] of TITLE_PATHS.entries()) {
    write(path, `it('placed title ${String(index)}.', () => {});\n`);
  }
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  const author = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  git(...author, 'commit', '-q', '--allow-empty', '-m', 'feat: neighbour\n\nFleet work order wo-fleet-v2-qa-3-b-2026-12-27\n');
  git(
    ...author,
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'feat: other unit\n\nFleet work order wo-fleet-v2-ui-e7-2026-12-27\nDiscussed with wo-fleet-v2-qa-3-2026-12-27\n'
    + 'Fleet work order wo-fleet-v2-ui-wb6x-2026-12-27\n',
  );
  git(
    ...author,
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'feat: lowercase id\n\nFleet work order wo-fleet-v2-ab3-2026-12-27\n',
  );
  commit = git('rev-parse', 'HEAD').trim();
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('PinnedCommitReadAdapter.findReferencingTests', () => {
  const search = (path: string) =>
    new PinnedCommitReadAdapter({ executor }).findReferencingTests({
      repositoryPath: repo,
      commit,
      modules: changedModulesOf([path]),
    });

  const pathsOf = async (path: string) => {
    const found = await search(path);
    return found.status === 'read' ? [...found.paths].sort() : found;
  };

  it('finds the tests that import the module or are named after it in its package', async () => {
    expect(await pathsOf('packages/x/src/thing.use-case.ts')).toEqual([
      'packages/x/__tests__/support.ts',
      'packages/x/src/imports.test.ts',
      'packages/x/src/thing-usage.test.ts',
    ]);
  });

  it('searches each module in its own package only', async () => {
    const found = await new PinnedCommitReadAdapter({ executor }).findReferencingTests({
      repositoryPath: repo,
      commit,
      modules: changedModulesOf(['packages/x/src/unreferenced.ts', 'packages/y/src/thing.use-case.ts']),
    });
    expect(found.status === 'read' ? [...found.paths].sort() : found).toEqual([
      'packages/y/src/foreign.test.ts',
      'packages/y/src/thing.test.ts',
    ]);
  });

  it('matches a module at the repository root with root tests only', async () => {
    expect(await pathsOf('rooted.ts')).toEqual(['rooted.test.ts']);
  });

  it('accepts jsx, ts and tsx specifiers', async () => {
    expect(await pathsOf('packages/x/src/widget.ts')).toEqual([
      'packages/x/src/by-jsx.test.ts',
      'packages/x/src/by-ts.test.ts',
      'packages/x/src/by-tsx.test.ts',
    ]);
  });

  it('searches for no barrel', async () => {
    expect(await pathsOf('packages/x/src/index.ts')).toEqual([]);
  });

  it('reads no match as an empty list', async () => {
    expect(await search('packages/x/src/unreferenced.ts')).toEqual({ status: 'read', paths: [] });
  });

  it('is unreadable for a commit the repository does not hold', async () => {
    const adapter = new PinnedCommitReadAdapter({ executor });
    const answer = await adapter.findReferencingTests({
      repositoryPath: repo,
      commit: 'b'.repeat(40),
      modules: changedModulesOf(['packages/x/src/thing.ts']),
    });
    expect(answer).toEqual({ status: 'unreadable' });
  });
});

const COMMIT_TYPE: CommandRunResult = { exitCode: 0, signal: null, stdout: 'commit\n', stderr: '' };
const FAILED_GIT: CommandRunResult = { exitCode: 128, signal: null, stdout: '', stderr: 'git failed' };

/** Answers the commit-type check, then the scripted git search result. */
function searchExecutor(result: CommandRunResult | 'throw'): CommandExecutorPort {
  return {
    async run(argv) {
      if (argv.at(-2) === '-t' && !argv.at(-1)?.includes(':')) return COMMIT_TYPE;
      if (result === 'throw') throw new Error('down');
      return result;
    },
  };
}

describe('PinnedCommitReadAdapter.findTestTitles and mergedUnitOrder', () => {
  const adapter = () => new PinnedCommitReadAdapter({ executor });

  it('finds the titles that stand quoted in a test file and names no other', async () => {
    const titles = [
      'alpha behaviour holds',
      'beta behaviour holds',
      '__proto__',
      'gamma behaviour holds',
      'absent title',
      "alpha 'escaped' behaviour holds",
    ];
    const found = await adapter().findTestTitles({ repositoryPath: repo, commit, titles });
    expect(found).toEqual({
      status: 'read',
      titles: ['alpha behaviour holds', 'beta behaviour holds', '__proto__', 'gamma behaviour holds'],
    });
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles: [...titles, 'beta behaviour holds'] }))
      .toEqual(found);
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles: [] }))
      .toEqual({ status: 'read', titles: [] });
  });

  it('searches exactly the files that the domain calls tests', async () => {
    const titleOf = (path: string): string => `placed title ${String(TITLE_PATHS.indexOf(path))}.`;
    const found = await adapter().findTestTitles({ repositoryPath: repo, commit, titles: TITLE_PATHS.map(titleOf) });
    expect(found).toEqual({ status: 'read', titles: TITLE_PATHS.filter(isTestFile).map(titleOf) });
    expect(TITLE_PATHS.filter(isTestFile)).toHaveLength(8);
  });

  it('finds a title with letters outside ASCII and pattern characters as plain text', async () => {
    const titles = ['größe → [a-z]+ (50%) $x', 'größe → [a-z]+ (50%) $y'];
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles }))
      .toEqual({ status: 'read', titles: [titles[0]] });
  });

  it('does not find a title that stands only in a product file', async () => {
    expect(await adapter().findTestTitles({
      repositoryPath: repo,
      commit,
      titles: ['quoted title in product', 'title in a backup file', 'beta behaviour holds'],
    })).toEqual({ status: 'read', titles: ['beta behaviour holds'] });
  });

  it('finds the merged order of a unit and not that of a neighbour with a longer id', async () => {
    const orderOf = (id: string) => adapter().mergedUnitOrder({ repositoryPath: repo, commit, id });
    expect(await orderOf('QA-3')).toEqual({ status: 'read', order: null });
    expect(await orderOf('QA-3-B')).toEqual({ status: 'read', order: 'wo-fleet-v2-qa-3-b-2026-12-27' });
    expect(await orderOf('E7')).toEqual({ status: 'read', order: null });
    expect(await orderOf('UI-E7')).toEqual({ status: 'read', order: 'wo-fleet-v2-ui-e7-2026-12-27' });
    expect(await orderOf('WB6X')).toEqual({ status: 'read', order: null });
    expect(await orderOf('UI-WB6X')).toEqual({ status: 'read', order: 'wo-fleet-v2-ui-wb6x-2026-12-27' });
    expect(await orderOf('Ab3')).toEqual({ status: 'read', order: 'wo-fleet-v2-ab3-2026-12-27' });
    expect(await orderOf('ZZ-9')).toEqual({ status: 'read', order: null });
  });

  it('answers unreadable when git fails or the commit is not a commit', async () => {
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    const tree = git('rev-parse', `${commit}^{tree}`);
    const blob = git('rev-parse', 'HEAD:packages/z/src/title-product.ts');
    for (const badCommit of ['b'.repeat(40), 'HEAD', tree, blob]) {
      expect(await adapter().findTestTitles({ repositoryPath: repo, commit: badCommit, titles: ['alpha behaviour holds'] }))
        .toEqual({ status: 'unreadable' });
      expect(await adapter().mergedUnitOrder({ repositoryPath: repo, commit: badCommit, id: 'QA-3' }))
        .toEqual({ status: 'unreadable' });
    }
    const badAnswers: (CommandRunResult | 'throw')[] = [
      FAILED_GIT,
      'throw',
      { ...COMMIT_TYPE, stdout: 'x'.repeat(4097) },
      { ...COMMIT_TYPE, stdout: 42 as unknown as string },
    ];
    for (const answer of badAnswers) {
      const failing = new PinnedCommitReadAdapter({ executor: searchExecutor(answer) });
      expect(await failing.findTestTitles({ repositoryPath: repo, commit, titles: ['alpha behaviour holds'] }))
        .toEqual({ status: 'unreadable' });
      expect(await failing.mergedUnitOrder({ repositoryPath: repo, commit, id: 'QA-3' }))
        .toEqual({ status: 'unreadable' });
    }
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles: ['alpha behaviour holds'] }))
      .toEqual({ status: 'read', titles: ['alpha behaviour holds'] });
    expect(await adapter().mergedUnitOrder({ repositoryPath: repo, commit, id: 'QA-3-B' }))
      .toEqual({ status: 'read', order: 'wo-fleet-v2-qa-3-b-2026-12-27' });
  });

  it('reads titles that stand nowhere as an empty list', async () => {
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles: ['absent title', 'another absent title'] }))
      .toEqual({ status: 'read', titles: [] });
  });

  it('answers unreadable when git cannot read one test file, whether or not another title is found', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'referencing-tests-damaged-'));
    try {
      cpSync(repo, copy, { recursive: true });
      const search = (titles: readonly string[]) => adapter().findTestTitles({ repositoryPath: copy, commit, titles });
      expect(await search(['gamma behaviour holds'])).toEqual({ status: 'read', titles: ['gamma behaviour holds'] });
      const blob = execFileSync('git', ['-C', copy, 'rev-parse', `${commit}:packages/z/src/other.spec.tsx`], { encoding: 'utf8' }).trim();
      rmSync(join(copy, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      expect(await search(['gamma behaviour holds'])).toEqual({ status: 'unreadable' });
      expect(await search(['gamma behaviour holds', 'alpha behaviour holds'])).toEqual({ status: 'unreadable' });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('writes nothing to stderr when every object is readable', async () => {
    const errors: string[] = [];
    const watching = new PinnedCommitReadAdapter({
      executor: {
        async run(argv: readonly string[]) {
          const result = await executor.run(argv);
          errors.push(result.stderr);
          return result;
        },
      },
    });
    await watching.findTestTitles({ repositoryPath: repo, commit, titles: ['alpha behaviour holds'] });
    await watching.findTestTitles({ repositoryPath: repo, commit, titles: ['absent title'] });
    await watching.mergedUnitOrder({ repositoryPath: repo, commit, id: 'ZZ-9' });
    expect(errors).toEqual(Array.from({ length: 7 }, () => ''));
  });

  it('answers unreadable for an order that a shallow history does not hold', async () => {
    const shallow = mkdtempSync(join(tmpdir(), 'referencing-tests-shallow-'));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
      const orderOf = (id: string) => adapter().mergedUnitOrder({ repositoryPath: shallow, commit, id });
      expect(await orderOf('E7')).toEqual({ status: 'unreadable' });
      expect(await orderOf('Ab3')).toEqual({ status: 'read', order: 'wo-fleet-v2-ab3-2026-12-27' });
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it('refuses malformed title and id requests without running git', async () => {
    const recorded: (readonly string[])[] = [];
    const recording = new PinnedCommitReadAdapter({
      executor: {
        async run(argv: readonly string[]) {
          recorded.push([...argv]);
          return FAILED_GIT;
        },
      },
    });
    const titles: unknown[] = [
      { 0: 'alpha behaviour holds', length: 1 },
      [null],
      [''],
      [`x`.repeat(TEST_TITLE_MAX_CHARS + 1)],
      ['title with a\u0007 control'],
      Array.from({ length: REQUIRED_TEST_TITLES_MAX + 1 }, (_, i) => `title ${String(i)}`),
    ];
    for (const candidate of titles) {
      expect(await recording.findTestTitles({ repositoryPath: repo, commit, titles: candidate as string[] }))
        .toEqual({ status: 'unreadable' });
    }
    for (const id of ['', 'qa-3', '__proto__', 'QA', 'QA-3;x', `A${'1'.repeat(128)}`]) {
      expect(await recording.mergedUnitOrder({ repositoryPath: repo, commit, id }))
        .toEqual({ status: 'unreadable' });
    }
    expect(await recording.findTestTitles({ repositoryPath: 'relative', commit, titles: ['alpha behaviour holds'] }))
      .toEqual({ status: 'unreadable' });
    expect(await recording.mergedUnitOrder({ repositoryPath: repo, commit: 'HEAD', id: 'QA-3' }))
      .toEqual({ status: 'unreadable' });
    expect(recorded).toEqual([]);
    expect(await adapter().findTestTitles({ repositoryPath: repo, commit, titles: ['alpha behaviour holds'] }))
      .toEqual({ status: 'read', titles: ['alpha behaviour holds'] });
    expect(await adapter().mergedUnitOrder({ repositoryPath: repo, commit, id: 'UI-E7' }))
      .toEqual({ status: 'read', order: 'wo-fleet-v2-ui-e7-2026-12-27' });
  });

  it('answers unreadable when importer grep writes to stderr', async () => {
    const commit = 'a'.repeat(40);
    const cases: readonly [CommandRunResult, { status: 'unreadable' } | { status: 'read'; paths: readonly string[] }][] = [
      [
        { exitCode: 0, signal: null, stdout: `${commit}:packages/x/src/imports.test.ts\0`, stderr: 'unable to read blob\n' },
        { status: 'unreadable' },
      ],
      [
        { exitCode: 1, signal: null, stdout: '', stderr: 'unable to read blob\n' },
        { status: 'unreadable' },
      ],
      [
        { exitCode: 1, signal: null, stdout: '', stderr: '' },
        { status: 'read', paths: [] },
      ],
    ];
    for (const [grep, expected] of cases) {
      const scripted: CommandExecutorPort = {
        async run(argv) {
          if (argv.includes('cat-file')) return COMMIT_TYPE;
          if (argv.includes('ls-tree')) {
            return { exitCode: 0, signal: null, stdout: 'packages/x/src/unrelated.ts\0', stderr: '' };
          }
          return grep;
        },
      };
      const answer = await new PinnedCommitReadAdapter({ executor: scripted }).findReferencingTests({
        repositoryPath: '/srv/fleet-v2',
        commit,
        modules: [{ name: 'thing.use-case', stem: 'thing', root: 'packages/x' }],
      });
      expect(answer).toEqual(expected);
    }
  });
});

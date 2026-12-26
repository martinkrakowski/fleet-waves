/** The referencing-test search against a real repository in a temporary folder; no network. */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { changedModulesOf } from '../../../domain/brief-test-references.js';
import { PinnedCommitReadAdapter } from '../PinnedCommitReadAdapter.adapter.js';

const executor: CommandExecutorPort = {
  async run(argv) {
    const [command, ...args] = argv;
    const run = spawnSync(command!, args, { encoding: 'utf8' });
    return { exitCode: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
  },
};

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
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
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

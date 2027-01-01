// The named test run of a gate command: the runner's own line and what it means.
/**
 * Covers the pure helpers of the named test run: the runner's "no test ran"
 * line read from the real runner of this repository, the bounded and typed
 * answer for every other output, and the judgement of a command that named a
 * test file and ran none.
 *
 * Nothing here throws: every refusal is a typed result, and every test says
 * so in its title.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  judgeNamedTestRun,
  namedTestFiles,
  namedTestRun,
  packageFolderOfDeletedFile,
} from '../NamedTestRun.helper.js';

/** The runner of this repository, run as a plain program with the test runner's own node. */
const VITEST_CLI = resolve(createRequire(import.meta.url).resolve('vitest/package.json'), '..', 'vitest.mjs');

/** A command that names one test file in one package. */
const COMMAND: readonly string[] = ['yarn', 'workspace', '@fleet/demo', 'test', 'src/a.test.ts'];

/** The runner's own line, spelled out: a runner that changes it must fail the test below. */
const LINE = 'No test files found, exiting with code 0';

describe('the named test run of a gate command', { timeout: 30_000 }, () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'named-test-run-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reads the real output of a runner that found no file', () => {
    const run = spawnSync(process.execPath, [VITEST_CLI, 'run', '--passWithNoTests', 'src/no-such-file.test.ts'], {
      cwd: directory,
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    // The line the runner really prints, spelled out here: a runner that
    // changes its wording must fail this test.
    expect(run.stdout.split('\n')).toContain(LINE);
    expect(namedTestRun(COMMAND, run.stdout, '')).toBe('ran-none');
    // A command that names no file is not a named test run at all.
    expect(namedTestRun(['yarn', 'workspace', '@fleet/demo', 'test'], run.stdout, '')).toBe('other');
  });

  it('answers other when the line is before the last 64 KiB of the stream', () => {
    const padding = 'x'.repeat(64 * 1024);
    expect(namedTestRun(COMMAND, LINE + '\n' + padding, '')).toBe('other');
    // The same line inside the last 64 KiB is read.
    expect(namedTestRun(COMMAND, padding + '\n' + LINE + '\n', '')).toBe('ran-none');
  });

  it('answers other for text that is not the line, for no output, for null and for a wrong type', () => {
    expect(namedTestRun(COMMAND, 'Tests  1 passed (1)', '')).toBe('other');
    expect(namedTestRun(COMMAND, undefined, undefined)).toBe('other');
    expect(namedTestRun(COMMAND, null, null)).toBe('other');
    expect(namedTestRun(COMMAND, 42, { line: LINE })).toBe('other');
    // The line itself is read, so the answer above is not a constant.
    expect(namedTestRun(COMMAND, LINE, '')).toBe('ran-none');
  });

  it('answers other when the line carries an extra word or another exit code', () => {
    expect(namedTestRun(COMMAND, 'warning: ' + LINE, '')).toBe('other');
    expect(namedTestRun(COMMAND, LINE + ' (skipped)', '')).toBe('other');
    expect(namedTestRun(COMMAND, 'No test files found, exiting with code 1', '')).toBe('other');
    // The line without an extra word is read.
    expect(namedTestRun(COMMAND, LINE, '')).toBe('ran-none');
  });

  it('treats a reserved key as plain text, in the output and in a file name', () => {
    expect(namedTestRun(COMMAND, LINE, '')).toBe('ran-none');
    expect(namedTestRun(['yarn', 'workspace', '@fleet/demo', 'test', 'src/__proto__.test.ts'], LINE, '')).toBe('ran-none');
    expect(namedTestRun(['yarn', 'workspace', '@fleet/demo', 'test', 'src/constructor.test.ts'], '__proto__', '')).toBe('other');
    expect(namedTestRun(['yarn', 'workspace', '@fleet/demo', 'test', 'src/prototype.test.ts'], 'constructor', '')).toBe('other');
    // A package named like a reserved key is plain text too.
    expect(namedTestRun(['yarn', 'workspace', '__proto__', 'test', 'src/a.test.ts'], LINE, '')).toBe('ran-none');
  });

  it('answers other for an array-like text', () => {
    expect(namedTestRun(COMMAND, '["' + LINE + '"]', '')).toBe('other');
    expect(namedTestRun(COMMAND, '["No test files found"]', '')).toBe('other');
    // The plain line is read, so the answer above is not a constant.
    expect(namedTestRun(COMMAND, LINE, '')).toBe('ran-none');
  });

  it('answers deleted when the change deleted every named file in that package', () => {
    const files = namedTestFiles(COMMAND);
    expect(judgeNamedTestRun(files, [{ path: 'packages/demo/src/a.test.ts', packageName: '@fleet/demo' }])).toEqual({
      kind: 'deleted',
    });
    // The same path in another package is not the file of this command.
    expect(judgeNamedTestRun(files, [{ path: 'packages/demo/src/a.test.ts', packageName: '@fleet/other' }])).toEqual({
      kind: 'no-match',
      file: 'src/a.test.ts',
    });
  });

  it('answers no-match when no deleted path names the file', () => {
    const files = namedTestFiles(COMMAND);
    expect(judgeNamedTestRun(files, [])).toEqual({ kind: 'no-match', file: 'src/a.test.ts' });
    expect(
      judgeNamedTestRun(files, [{ path: 'packages/demo/src/b.test.ts', packageName: '@fleet/demo' }]),
    ).toEqual({ kind: 'no-match', file: 'src/a.test.ts' });
    // A deleted file of the command's own package is deleted.
    expect(
      judgeNamedTestRun(files, [{ path: 'packages/demo/src/b.test.ts', packageName: '@fleet/demo' }, {
        path: 'packages/demo/src/a.test.ts',
        packageName: '@fleet/demo',
      }]),
    ).toEqual({ kind: 'deleted' });
  });

  it('answers repository-path when every named file is named by its repository path', () => {
    const files = namedTestFiles([
      'yarn',
      'workspace',
      '@fleet/demo',
      'test',
      'packages/demo/src/a.test.ts',
    ]);
    expect(judgeNamedTestRun(files, [])).toEqual({ kind: 'repository-path' });
    // One file named inside the package is not a repository path.
    const mixed = namedTestFiles([
      'yarn',
      'workspace',
      '@fleet/demo',
      'test',
      'packages/demo/src/a.test.ts',
      'src/b.test.ts',
    ]);
    expect(judgeNamedTestRun(mixed, [])).toEqual({ kind: 'no-match', file: 'packages/demo/src/a.test.ts' });
  });

  it('names the package folder of a deleted file', () => {
    expect(packageFolderOfDeletedFile('packages/demo/src/a.test.ts', 'src/a.test.ts')).toBe('packages/demo');
    expect(packageFolderOfDeletedFile('apps/web/src/a.test.ts', 'src/a.test.ts')).toBe('apps/web');
    expect(packageFolderOfDeletedFile('packages/demo/src/b.test.ts', 'src/a.test.ts')).toBeNull();
    expect(packageFolderOfDeletedFile('src/a.test.ts', 'src/a.test.ts')).toBeNull();
  });
});

// The named test run of a gate command: the runner's own "no test ran" line and
// what such a command means for the change under test.
/**
 * A gate command that names a test file but ran none.
 *
 * The runner's own line (`No test files found, exiting with code 0`) says that
 * the command exited 0 without running a test: it proved nothing, and the
 * gate must not record it as a pass. This module reads that line once, at the
 * boundary, and every later read uses the answer of `namedTestRun`. The
 * output is parsed text: it can hold no accessor and no trap, so nothing here
 * looks anything up in it.
 *
 * The second half judges what such a command means. The change deleted the
 * file it names (the command does not apply to this change), the command
 * names the file by its repository path (the runner reads the file from the
 * package folder, where that path names no file) or no test file matches the
 * name at all (the command proves nothing).
 *
 * Both helpers are pure: they read plain data and answer a typed result.
 * Nothing here throws.
 */

import { stripAnsi } from '@fleet/evidence-and-acceptance';

import { workspaceTestFiles } from '../../domain/ci-gate-parity.js';

/** The line a test runner prints when it found no file to run. */
export const NO_TEST_FILES_LINE = 'No test files found, exiting with code 0';

/** The last bytes of each stream the line is looked for in. */
const MAX_STREAM_BYTES = 64 * 1024;

/**
 * What a command's output says about the test file it named: `ran-none` when
 * the runner's own line says that no test ran, `other` for every other
 * output (no line at all, a line that is not the runner's, a stream that is
 * not text).
 */
export type NamedTestRun = 'ran-none' | 'other';

/** One test file a command names, with the package the command runs in. */
export interface NamedTestFile {
  /** The path the command names, as the command names it. */
  readonly path: string;
  /** The package the command runs in (`yarn workspace <package>`). */
  readonly packageName: string;
}

/** One path the change deleted, with the package it was in. */
export interface DeletedTestPath {
  /** The repository-relative path the change deleted. */
  readonly path: string;
  /**
   * The `name` of the package.json in the folder of the path; null when the
   * path is in no package folder or its folder names no package.
   */
  readonly packageName: string | null;
}

/**
 * What a command that named a test file and ran none means: the change
 * deleted every file it names (`deleted`), every file it names is named by
 * its repository path (`repository-path`), or no test file matches the first
 * file it names (`no-match`).
 */
export type NamedTestRunJudgement =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'repository-path' }
  | { readonly kind: 'no-match'; readonly file: string };

/**
 * The last `maxBytes` bytes of `text`. The window starts at a character
 * boundary, so a cut character never becomes a replacement character.
 */
function tailBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const bytes = Buffer.from(text, 'utf8');
  return bytes.subarray(bytes.length - maxBytes).toString('utf8').replace(/^\uFFFD/, '');
}

/**
 * Whether the text carries the runner's line as a whole line: an extra word
 * before or after it, or another exit code, is another line.
 */
function carriesNoTestFilesLine(text: string): boolean {
  return stripAnsi(text)
    .split('\n')
    .some((line) => (line.endsWith('\r') ? line.slice(0, -1) : line) === NO_TEST_FILES_LINE);
}

/**
 * Whether one stream carries the runner's line. Only the last 64 KiB of the
 * stream are parsed, so a line before them is not read. A stream that is not
 * text (no output at all, a `null`, a wrong type) carries no line.
 */
function streamCarriesNoTestFilesLine(stream: unknown): boolean {
  if (typeof stream !== 'string') {
    return false;
  }
  return carriesNoTestFilesLine(tailBytes(stream, MAX_STREAM_BYTES));
}

/**
 * The package a `yarn workspace <package> …` command runs in, or null when the
 * command names no package.
 */
function workspacePackageName(argv: readonly string[]): string | null {
  const runnerIndex = argv[0] === 'corepack' && argv[1] === 'yarn' ? 1 : 0;
  if (argv[runnerIndex] !== 'yarn' || argv[runnerIndex + 1] !== 'workspace') {
    return null;
  }
  const name = argv[runnerIndex + 2];
  return name === undefined || name.startsWith('-') ? null : name;
}

/**
 * The test files the command names, with the package the command runs in.
 */
export function namedTestFiles(argv: readonly string[]): readonly NamedTestFile[] {
  const packageName = workspacePackageName(argv);
  return workspaceTestFiles(argv).map((path) => ({ path, packageName: packageName ?? '' }));
}

/**
 * Whether the command named a test file and the runner's output says that it
 * ran none.
 *
 * The output is read once, here. Every later read of the same output uses
 * this answer, so the line is never looked for twice.
 */
export function namedTestRun(argv: readonly string[], stdout: unknown, stderr: unknown): NamedTestRun {
  if (namedTestFiles(argv).length === 0) {
    return 'other';
  }
  return streamCarriesNoTestFilesLine(stdout) || streamCarriesNoTestFilesLine(stderr)
    ? 'ran-none'
    : 'other';
}

/** A path of a package folder: `packages/<name>/…` or `apps/<name>/…`. */
const PACKAGE_PATH = /^(packages|apps)\/([^/]+)\/(.+)$/;

/** A path without its leading `./`. */
function withoutLeadingDot(path: string): string {
  return path.startsWith('./') ? path.slice(2) : path;
}

/**
 * The package folder whose deleted file is the named file, or null when the
 * deleted path is not that file in a package folder.
 */
export function packageFolderOfDeletedFile(deletedPath: string, file: string): string | null {
  const match = PACKAGE_PATH.exec(withoutLeadingDot(deletedPath));
  if (match === null || withoutLeadingDot(match[3]) !== withoutLeadingDot(file)) {
    return null;
  }
  return match[1] + '/' + match[2];
}

/**
 * Whether the change deleted the named file in the package the command runs
 * in. A file of the same name that was deleted in another package does not
 * count.
 */
function deletedByChange(file: NamedTestFile, deletedPaths: readonly DeletedTestPath[]): boolean {
  return deletedPaths.some(
    (deleted) =>
      deleted.packageName === file.packageName &&
      packageFolderOfDeletedFile(deleted.path, file.path) !== null,
  );
}

/**
 * Whether the command names the file by its repository path (`packages/…` or
 * `apps/…`): the runner reads the file from the package folder, where that
 * path names no file.
 */
function namedByRepositoryPath(file: NamedTestFile): boolean {
  return file.path.startsWith('packages/') || file.path.startsWith('apps/');
}

/**
 * What a command that named a test file and ran none means: the change
 * deleted every file it names (the command does not apply to this change),
 * every file it names is named by its repository path (the command keeps its
 * verdict), or no test file matches the first file it names (the command
 * proves nothing).
 */
export function judgeNamedTestRun(
  files: readonly NamedTestFile[],
  deletedPaths: readonly DeletedTestPath[],
): NamedTestRunJudgement {
  const first = files[0];
  if (first === undefined) {
    return { kind: 'no-match', file: '' };
  }
  if (files.every((file) => deletedByChange(file, deletedPaths))) {
    return { kind: 'deleted' };
  }
  if (files.every(namedByRepositoryPath)) {
    return { kind: 'repository-path' };
  }
  return { kind: 'no-match', file: first.path };
}

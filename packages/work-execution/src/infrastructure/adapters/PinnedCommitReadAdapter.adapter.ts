/**
 * Read-only kind and text of one path at one pinned commit. A token search reads the
 * commit messages reachable from that commit. Every git call is an argv array through
 * `CommandExecutorPort.run`: only `cat-file`, `ls-tree`, `log`, `grep` and `rev-parse` run, with no shell, no write, no fetch and no network transport. A blob
 * above 1 MiB is reported `oversized` before its content is read. Every read first requires the pinned id to be a commit object. A path is
 * `absent` only when that commit's tree has no entry there; every other failure is `unreadable`. A request that is not well formed runs
 * nothing.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import {
  isInPackageOf,
  isNamedAfter,
  isTestFile,
  REQUIRED_TEST_TITLES_MAX,
  TEST_FILE_PATTERNS,
  TEST_TITLE_MAX_CHARS,
  UNIT_ID_MAX_CHARS,
} from '../../domain/brief-test-references.js';

import type {
  PinnedCommitReadPort,
  PinnedCommitReadRequest,
  PinnedCommitTestsRequest,
  PinnedCommitTitlesRequest,
  PinnedCommitTokenRequest,
  PinnedCommitUnitRequest,
  PinnedMergedOrderRead,
  PinnedPathKind,
  PinnedTestsRead,
  PinnedTextRead,
  PinnedTitlesRead,
  PinnedTokenMention,
} from '../../application/ports/out/PinnedCommitReadPort.out-port.js';
import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';

export interface PinnedCommitReadAdapterOptions {
  readonly executor: CommandExecutorPort;
}

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BLOB_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

/** Pins replace refs and grafts, and refuses every transport and lazy fetch, inside the command itself. */
const GIT_ARGV_PREFIX = [
  'env',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_ALLOW_PROTOCOL=none',
  'GIT_TERMINAL_PROMPT=0',
  'GIT_NO_REPLACE_OBJECTS=1',
  'GIT_GRAFT_FILE=/nonexistent/fleet-v2-repository-facts-no-grafts',
  'git',
  '--no-replace-objects',
  '-c',
  'core.pager=cat',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'protocol.allow=never',
  '-C',
] as const;

const TYPE_OUTPUT = createCodec(
  'pinned-commit-object-type',
  { kind: 'object', exact: true, fields: { type: { kind: 'enum', values: ['blob', 'tree', 'commit'] } } },
  { isProxy: types.isProxy },
);

const SIZE_OUTPUT = createCodec(
  'pinned-commit-object-size',
  { kind: 'object', exact: true, fields: { size: { kind: 'string', maxLength: 16, pattern: '^[0-9]+$' } } },
  { isProxy: types.isProxy },
);

/** The hash `log --format=%H` printed, or empty when no commit matched. */
const LOG_OUTPUT = createCodec(
  'pinned-commit-log-match',
  {
    kind: 'object',
    exact: true,
    fields: { hash: { kind: 'string', maxLength: 64, pattern: '^([0-9a-f]{40}|[0-9a-f]{64})?$' } },
  },
  { isProxy: types.isProxy },
);

const MAX_LISTING_BYTES = 16 * 1024 * 1024;
const MAX_LINE_CHARS = 4096;
const MODULE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const QUOTES = ["'", '"', '`'] as const;

const LINE_OUTPUT = createCodec(
  'pinned-commit-bounded-line',
  { kind: 'object', exact: true, fields: { line: { kind: 'string', maxLength: MAX_LINE_CHARS } } },
  { isProxy: types.isProxy },
);

/** An import specifier ending in one of the module names. */
function importPattern(names: readonly string[]): string {
  const alternatives = names.map((name) => name.replaceAll('.', '\\.')).join('|');
  return `/(${alternatives})(\\.(js|jsx|ts|tsx))?['"]`;
}

const MAX_TOKEN_LENGTH = 128;
/** `[A-Z][A-Z0-9-]*[0-9][A-Za-z0-9-]*`, written as two linear tests. */
const TOKEN_CHARACTERS = /^[A-Za-z0-9-]+$/;
const TOKEN_START = /^[A-Z][A-Z-]*[0-9]/;

function isSearchToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length <= MAX_TOKEN_LENGTH &&
    TOKEN_CHARACTERS.test(token) &&
    TOKEN_START.test(token)
  );
}

/** `[A-Z][A-Za-z0-9-]*[0-9][A-Za-z0-9-]*`, written as two linear tests. */
const UNIT_ID_CHARACTERS = /^[A-Za-z0-9-]+$/;
const UNIT_ID_START = /^[A-Z][A-Za-z0-9-]*[0-9]/;

function isUnitId(id: unknown): id is string {
  return typeof id === 'string'
    && id.length <= UNIT_ID_MAX_CHARS
    && UNIT_ID_CHARACTERS.test(id)
    && UNIT_ID_START.test(id);
}

function escapePattern(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The token as a whole word: neither neighbour is a letter, a digit or a hyphen. */
function wholeWordPattern(token: string): string {
  return `(^|[^A-Za-z0-9-])${escapePattern(token)}($|[^A-Za-z0-9-])`;
}

/** The order id pattern shared by the git search and the line matcher. */
function orderIdPattern(id: string): string {
  return `wo-fleet-v2-${escapePattern(id.toLowerCase())}-[0-9]{4}[A-Za-z0-9-]*`;
}

/** An anchored `Fleet work order <order>` line for the unit id. */
function unitOrderPattern(id: string): string {
  return `^Fleet work order ${orderIdPattern(id)}$`;
}

function orderMatcher(id: string): RegExp | null {
  try {
    return new RegExp(`^Fleet work order (?<order>${orderIdPattern(id)})$`);
  } catch {
    return null;
  }
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

function isTestTitle(title: unknown): title is string {
  return typeof title === 'string'
    && title.length > 0
    && title.length <= TEST_TITLE_MAX_CHARS
    && !hasControlCharacter(title);
}

function isTitlesRequest(request: PinnedCommitTitlesRequest): boolean {
  const { repositoryPath, commit, titles } = request;
  return Array.isArray(titles)
    && titles.length <= REQUIRED_TEST_TITLES_MAX
    && titles.every(isTestTitle)
    && isPinnedCheckout(repositoryPath, commit);
}

/** The three quoted forms a title can stand as in a test file. */
function quotedForms(title: string): readonly string[] {
  return QUOTES.map((quote) => `${quote}${title}${quote}`);
}

function foundTitles(titles: readonly string[], lines: readonly string[]): readonly string[] {
  return titles.filter((title) => quotedForms(title).some((form) => lines.some((line) => line.includes(form))));
}

/** Git output lines decoded once at the boundary; null when over the byte bound or a line is malformed. */
function decodedLines(stdout: unknown): readonly string[] | null {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > MAX_LISTING_BYTES) {
    return null;
  }
  const lines: string[] = [];
  for (const line of stdout.split('\n')) {
    const decoded = LINE_OUTPUT.decode({ line });
    if (!decoded.ok) {
      return null;
    }
    lines.push(decoded.value.line);
  }
  return lines;
}

function isPinnedCheckout(repositoryPath: unknown, commit: unknown): boolean {
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) {
    return false;
  }
  return typeof repositoryPath === 'string' && repositoryPath.startsWith('/') && !hasControlCharacter(repositoryPath);
}

/** A package folder, or empty for the repository root. */
function isPackageRoot(root: string): boolean {
  return !root.startsWith('/') && !root.includes('..') && !hasControlCharacter(root);
}

/** One package's folder, matched literally; for the root, the files directly in it. */
function packagePathspec(root: string): string {
  return root === '' ? ':(glob)*' : `:(literal)${root}/`;
}

function isReadableRequest(request: PinnedCommitReadRequest): boolean {
  const { repositoryPath, commit, path } = request;
  if (!isPinnedCheckout(repositoryPath, commit) || typeof path !== 'string') {
    return false;
  }
  return path.length > 0 && !path.startsWith('/') && !path.includes('..') && !hasControlCharacter(path);
}

function succeeded(run: CommandRunResult): boolean {
  return run.error === undefined && run.exitCode === 0;
}

function objectName(request: PinnedCommitReadRequest): string {
  return `${request.commit}:${request.path}`;
}

/** The object type a successful `cat-file -t` printed, or null. */
function readType(run: CommandRunResult): 'blob' | 'tree' | 'commit' | null {
  if (!succeeded(run)) {
    return null;
  }
  const decoded = TYPE_OUTPUT.decode({ type: run.stdout.trim() });
  return decoded.ok ? decoded.value.type : null;
}

export class PinnedCommitReadAdapter implements PinnedCommitReadPort {
  private readonly executor: CommandExecutorPort;

  public constructor(options: PinnedCommitReadAdapterOptions) {
    this.executor = options.executor;
  }

  public async readKind(request: PinnedCommitReadRequest): Promise<PinnedPathKind> {
    if (!isReadableRequest(request) || !(await this.isCommit(request))) {
      return 'unreadable';
    }
    const run = await this.runGit(request.repositoryPath, ['cat-file', '-t', objectName(request)]);
    if (run === null) {
      return 'unreadable';
    }
    // Exit 128 covers a missing path and every other fatal error, so absence is confirmed separately.
    if (run.error === undefined && run.exitCode === 128) {
      return (await this.isMissingFromTree(request)) ? 'absent' : 'unreadable';
    }
    const type = readType(run);
    return type === 'blob' || type === 'tree' ? type : 'unreadable';
  }

  /** Whether the pinned id names a commit object itself, not a tree, blob or tag. */
  private async isCommit(request: Pick<PinnedCommitReadRequest, 'repositoryPath' | 'commit'>): Promise<boolean> {
    const run = await this.runGit(request.repositoryPath, ['cat-file', '-t', request.commit]);
    return run !== null && readType(run) === 'commit';
  }

  /** True only when listing the path in the commit's tree succeeds with no entry. */
  private async isMissingFromTree(request: PinnedCommitReadRequest): Promise<boolean> {
    const { repositoryPath, commit, path } = request;
    const listing = await this.runGit(repositoryPath, [
      '--literal-pathspecs',
      'ls-tree',
      '--full-tree',
      commit,
      '--',
      path,
    ]);
    return listing !== null && succeeded(listing) && listing.stdout === '';
  }

  public async readText(request: PinnedCommitReadRequest): Promise<PinnedTextRead> {
    const kind = await this.readKind(request);
    if (kind !== 'blob') {
      return { status: kind === 'absent' ? 'absent' : 'unreadable' };
    }
    const size = await this.readSize(request);
    if (size === null) {
      return { status: 'unreadable' };
    }
    if (size > MAX_BLOB_BYTES) {
      return { status: 'oversized' };
    }
    const content = await this.runGit(
      request.repositoryPath,
      ['cat-file', 'blob', objectName(request)],
      MAX_BLOB_BYTES + 1024,
    );
    if (content === null || !succeeded(content)) {
      return { status: 'unreadable' };
    }
    return { status: 'read', text: content.stdout };
  }

  public async commitMentionsToken(request: PinnedCommitTokenRequest): Promise<PinnedTokenMention> {
    const { repositoryPath, commit, token } = request;
    if (!isSearchToken(token) || !isPinnedCheckout(repositoryPath, commit) || !(await this.isCommit(request))) {
      return 'unreadable';
    }
    const run = await this.runGit(repositoryPath, [
      'log',
      commit,
      '-i',
      '--extended-regexp',
      '-n',
      '1',
      '--format=%H',
      '--no-show-signature',
      '--grep',
      wholeWordPattern(token),
    ]);
    if (run === null || !succeeded(run)) {
      return 'unreadable';
    }
    const decoded = LOG_OUTPUT.decode({ hash: run.stdout.trim() });
    if (!decoded.ok) {
      return 'unreadable';
    }
    return decoded.value.hash === '' ? 'not-mentioned' : 'mentioned';
  }

  public async findReferencingTests(request: PinnedCommitTestsRequest): Promise<PinnedTestsRead> {
    const { repositoryPath, commit, modules } = request;
    const wellFormed = modules.every((module) => MODULE_NAME.test(module.name)
      && MODULE_NAME.test(module.stem) && isPackageRoot(module.root));
    if (!wellFormed || !isPinnedCheckout(repositoryPath, commit) || !(await this.isCommit(request))) {
      return { status: 'unreadable' };
    }
    if (modules.length === 0) {
      return { status: 'read', paths: [] };
    }
    const listing = await this.runGit(
      repositoryPath,
      ['ls-tree', '-r', '--name-only', '--full-tree', '-z', commit],
      MAX_LISTING_BYTES,
    );
    if (listing === null || !succeeded(listing)) {
      return { status: 'unreadable' };
    }
    const importing: string[] = [];
    for (const root of new Set(modules.map((module) => module.root))) {
      const names = modules.filter((module) => module.root === root).map((module) => module.name);
      const found = await this.findImporters(request, root, names);
      if (found === null) {
        return { status: 'unreadable' };
      }
      importing.push(...found);
    }
    const named = listing.stdout.split('\0').filter((path) => modules.some((module) => isNamedAfter(path, module)));
    return { status: 'read', paths: [...new Set([...importing, ...named])] };
  }

  public async findTestTitles(request: PinnedCommitTitlesRequest): Promise<PinnedTitlesRead> {
    if (!isTitlesRequest(request) || !(await this.isCommit(request))) {
      return { status: 'unreadable' };
    }
    const titles = [...new Set(request.titles)];
    if (titles.length === 0) {
      return { status: 'read', titles: [] };
    }
    const patterns = titles.flatMap((title) => quotedForms(title).flatMap((form) => ['-e', form]));
    const run = await this.runGit(
      request.repositoryPath,
      ['grep', '-h', '-o', '-I', '--no-color', '-F', ...patterns, request.commit, '--', ...TEST_FILE_PATTERNS],
      MAX_LISTING_BYTES,
    );
    // `grep` exits 1 when nothing matched.
    if (run === null || run.error !== undefined || (run.exitCode !== 0 && run.exitCode !== 1)) {
      return { status: 'unreadable' };
    }
    // `grep` skips a blob it cannot read and names it on stderr only, so any message leaves the answer open.
    if (run.stderr !== '') {
      return { status: 'unreadable' };
    }
    const lines = decodedLines(run.stdout);
    return lines === null ? { status: 'unreadable' } : { status: 'read', titles: foundTitles(titles, lines) };
  }

  public async mergedUnitOrder(request: PinnedCommitUnitRequest): Promise<PinnedMergedOrderRead> {
    const { repositoryPath, commit, id } = request;
    if (!isUnitId(id) || !isPinnedCheckout(repositoryPath, commit) || !(await this.isCommit(request))) {
      return { status: 'unreadable' };
    }
    const matcher = orderMatcher(id);
    if (matcher === null) {
      return { status: 'unreadable' };
    }
    const run = await this.runGit(
      repositoryPath,
      [
        'log', commit, '--extended-regexp', '-n', '1',
        '--format=%B', '--no-show-signature', '--grep', unitOrderPattern(id),
      ],
      MAX_LISTING_BYTES,
    );
    if (run === null || !succeeded(run)) {
      return { status: 'unreadable' };
    }
    const lines = decodedLines(run.stdout);
    if (lines === null) {
      return { status: 'unreadable' };
    }
    const order = lines.map((line) => matcher.exec(line)?.groups?.order).find((candidate) => candidate !== undefined);
    if (order !== undefined) {
      return { status: 'read', order };
    }
    return (await this.hasFullHistory(repositoryPath)) ? { status: 'read', order: null } : { status: 'unreadable' };
  }

  /** Whether git says that the checkout is not shallow; a cut history cannot show that a commit is missing. */
  private async hasFullHistory(repositoryPath: string): Promise<boolean> {
    const run = await this.runGit(repositoryPath, ['rev-parse', '--is-shallow-repository']);
    return run !== null && succeeded(run) && run.stdout.trim() === 'false';
  }

  /** The tests of one package that import one of the names; null when the search failed. */
  private async findImporters(
    request: PinnedCommitTestsRequest,
    root: string,
    names: readonly string[],
  ): Promise<readonly string[] | null> {
    const { repositoryPath, commit } = request;
    const run = await this.runGit(
      repositoryPath,
      [
        'grep', '--full-name', '-l', '-z', '-I', '--no-color', '-E',
        '-e', importPattern(names), commit, '--', packagePathspec(root),
      ],
      MAX_LISTING_BYTES,
    );
    // `grep` exits 1 when nothing matched.
    if (run === null || run.error !== undefined || (run.exitCode !== 0 && run.exitCode !== 1)) {
      return null;
    }
    // `grep` skips a blob it cannot read and names it on stderr only, so any message leaves the answer open.
    if (run.stderr !== '') {
      return null;
    }
    return run.stdout
      .split('\0')
      .filter((line) => line !== '')
      .map((line) => line.slice(commit.length + 1))
      .filter((path) => isInPackageOf(path, root) && isTestFile(path));
  }

  private async readSize(request: PinnedCommitReadRequest): Promise<number | null> {
    const run = await this.runGit(request.repositoryPath, ['cat-file', '-s', objectName(request)]);
    if (run === null || !succeeded(run)) {
      return null;
    }
    const decoded = SIZE_OUTPUT.decode({ size: run.stdout.trim() });
    return decoded.ok ? Number(decoded.value.size) : null;
  }

  /** Null when the executor itself failed to answer. */
  private async runGit(
    repositoryPath: string,
    args: readonly string[],
    maxBufferBytes?: number,
  ): Promise<CommandRunResult | null> {
    try {
      return await this.executor.run(
        [...GIT_ARGV_PREFIX, repositoryPath, ...args],
        {
          cwd: repositoryPath,
          timeoutMs: GIT_TIMEOUT_MS,
          ...(maxBufferBytes === undefined ? {} : { maxBufferBytes }),
        },
      );
    } catch {
      return null;
    }
  }
}

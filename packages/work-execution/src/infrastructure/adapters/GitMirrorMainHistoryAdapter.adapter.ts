/**
 * GitMirrorMainHistoryAdapter implements MainHistoryReadPort against the bare
 * mirror at `<stateDir>/mirrors/<digest>.git`, with read-only git calls that
 * are pinned, bounded in their output and ended by the deadline. It never
 * fetches and keeps nothing between two calls. Whatever it cannot read for
 * certain is `unknown`: never a short list, and never a file called absent
 * because the mirror lacks an object. No method throws.
 */

import { constants, promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  MainHistoryCommit,
  MainHistoryReadPort,
  MainHistoryUnknownReason,
  ReadFilesAtRequest,
  ReadFilesAtResult,
  ReadMainCommitsRequest,
  ReadMainCommitsResult,
} from '../../application/ports/out/MainHistoryReadPort.out-port.js';
import { isZonedInstant } from '../../domain/park-release.js';
import { pinnedGitFolderArgv } from './GitClonePinning.helper.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';
import { commandRemainingTimeoutMs, isValidRepositoryDigest, isValidSha40 } from './GitMirrorPatchIdentityAdapter.adapter.js';

const FETCH_HEAD_MAX_BYTES = 4 * 1024 * 1024;
const GIT_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_HISTORY_COMMITS = 2000;
/** A fetch asks for the tips at its start and writes `FETCH_HEAD` at its end, so one that began before midnight can miss a merge. */
const MIN_FETCH_AFTER_DAY_MS = 10 * 60 * 1000;
const MAX_DIGESTS = 4;
const MAX_PATHS = 200;
const MAX_DAY_MS = 24 * 60 * 60 * 1000;

const MAIN_REF = 'refs/heads/main';
const FETCHED_MAIN_MARK = "\tbranch 'main' of ";
const FETCHED_MAIN_PATTERN = /^([0-9a-f]{40})\t(?:not-for-merge)?\tbranch 'main' of [^\t]*$/;
/** `<seconds> <sha> <parents…>` */
const HISTORY_LINE_PATTERN = /^(\d+) ([0-9a-f]{40})((?: [0-9a-f]{40})*)$/;
const BLOB_HEADER_PATTERN = /^[0-9a-f]{40} blob (\d+)$/;
const NEWLINE = 0x0a;

export interface GitMirrorMainHistoryAdapterOptions {
  readonly stateDir: string;
  /** Defaults to a local executor; tests inject a scripted one. */
  readonly executor?: CommandExecutorPort;
}

interface FetchedMain {
  readonly sha: string;
  readonly fetchedAtMs: number;
}

interface HistoryEntry {
  readonly sha: string;
  readonly parents: readonly string[];
  /** The highest time of this commit and of all before it: a commit is not on `main` before the one it builds on. */
  readonly timeMs: number;
}

/** Ends a read inside this file; the public methods turn it into the typed answer. */
class NotRead extends Error {
  constructor(readonly reason: MainHistoryUnknownReason) {
    super(reason);
  }
}

async function answer<T>(read: () => Promise<T>): Promise<T | { readonly outcome: 'unknown'; readonly reason: MainHistoryUnknownReason }> {
  try {
    return await read();
  } catch (error) {
    return { outcome: 'unknown', reason: error instanceof NotRead ? error.reason : 'git-unread' };
  }
}

function areDigests(digests: readonly string[]): boolean {
  return Array.isArray(digests) && digests.length >= 1 && digests.length <= MAX_DIGESTS
    && digests.every((digest) => typeof digest === 'string' && isValidRepositoryDigest(digest));
}

function isDay(startIso: string, endIso: string): boolean {
  if (!isZonedInstant(startIso) || !isZonedInstant(endIso)) {
    return false;
  }
  const lengthMs = Date.parse(endIso) - Date.parse(startIso);
  return lengthMs > 0 && lengthMs <= MAX_DAY_MS;
}

function isFilePath(path: unknown): boolean {
  return typeof path === 'string' && path !== '' && !path.startsWith('/') && !path.split('/').includes('..')
    && ![...path].some((char) => char < ' ' || char === '\u007f' || char === '\\');
}

function areFilePaths(paths: readonly string[]): boolean {
  return Array.isArray(paths) && paths.length >= 1 && paths.length <= MAX_PATHS
    && new Set(paths).size === paths.length && paths.every(isFilePath);
}

/**
 * The tip of `main` that the last fetch wrote down, and when. Time and text come from one open file, the time first: a
 * fetch in between can only make the time too early. Of the two times of the file the earlier one counts, because each
 * can be moved forward without a fetch.
 */
async function readFetchedMain(mirror: string): Promise<FetchedMain> {
  const file = await fs.open(join(mirror, 'FETCH_HEAD'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > FETCH_HEAD_MAX_BYTES) {
      throw new NotRead('mirror-stale');
    }
    const { bytesRead, buffer } = await file.read(Buffer.alloc(stat.size + 1), 0, stat.size + 1, 0);
    const text = buffer.toString('utf8', 0, bytesRead);
    const ofMain = text.split('\n').filter((line) => line.includes(FETCHED_MAIN_MARK));
    const sha = FETCHED_MAIN_PATTERN.exec(ofMain[0] ?? '')?.[1];
    if (bytesRead !== stat.size || !text.endsWith('\n') || ofMain.length !== 1 || sha === undefined) {
      throw new NotRead('mirror-stale');
    }
    return { sha, fetchedAtMs: Math.min(stat.mtimeMs, stat.ctimeMs) };
  } finally {
    await file.close();
  }
}

/** The printed history from the oldest commit on; every line must be the first parent of the one printed before it. */
function parseHistory(output: string, tip: string): readonly HistoryEntry[] {
  if (!output.endsWith('\n')) {
    throw new NotRead('git-unread');
  }
  const entries: HistoryEntry[] = [];
  let expectedParent: string | undefined;
  let timeMs = 0;
  for (const line of output.slice(0, -1).split('\n').reverse()) {
    const [, seconds, sha, parentText] = HISTORY_LINE_PATTERN.exec(line) ?? [];
    if (seconds === undefined || sha === undefined || parentText === undefined) {
      throw new NotRead('git-unread');
    }
    const parents = parentText.split(' ').slice(1);
    if (expectedParent !== undefined && parents[0] !== expectedParent) {
      throw new NotRead('git-unread');
    }
    timeMs = Math.max(timeMs, Number(seconds) * 1000);
    entries.push({ sha, parents, timeMs });
    expectedParent = sha;
  }
  if (expectedParent !== tip) {
    throw new NotRead('git-unread');
  }
  return entries;
}

function toCommit({ sha, parents, timeMs }: HistoryEntry): MainHistoryCommit {
  if (parents.length > 2) {
    // It merged several heads, and the answer has room for one.
    throw new NotRead('git-unread');
  }
  return { sha, mergedHeadOid: parents[1] ?? sha, committedAtIso: new Date(timeMs).toISOString() };
}

/** The commits of the day out of the whole list, both oldest first. */
function commitsOfDay(history: readonly HistoryEntry[], startMs: number, endMs: number, fetchedAtMs: number): MainHistoryCommit[] {
  const oldest = history[0];
  if (oldest === undefined || (history.at(-1)?.timeMs ?? Infinity) > fetchedAtMs) {
    throw new NotRead('mirror-stale');
  }
  if (oldest.timeMs >= startMs && oldest.parents.length > 0) {
    throw new NotRead('history-incomplete');
  }
  return history.filter(({ timeMs }) => timeMs >= startMs && timeMs < endMs).map(toCommit);
}

/** The answers of `cat-file --batch`, in the order asked; `null` where git printed `missing`. Sizes count bytes. */
function parseFiles(output: string, commit: string, paths: readonly string[]): Map<string, string | null> {
  // The decoder puts this sign for bytes that are not UTF-8.
  if (output.includes('\uFFFD')) {
    throw new NotRead('git-unread');
  }
  const bytes = Buffer.from(output, 'utf8');
  const files = new Map<string, string | null>();
  let offset = 0;
  for (const path of paths) {
    const headerEnd = bytes.indexOf(NEWLINE, offset);
    const header = headerEnd < 0 ? '' : bytes.toString('utf8', offset, headerEnd);
    offset = headerEnd + 1;
    if (header === `${commit}:${path} missing`) {
      files.set(path, null);
      continue;
    }
    const contentEnd = offset + Number(BLOB_HEADER_PATTERN.exec(header)?.[1]);
    if (bytes[contentEnd] !== NEWLINE) {
      throw new NotRead('git-unread');
    }
    files.set(path, bytes.toString('utf8', offset, contentEnd));
    offset = contentEnd + 1;
  }
  if (offset !== bytes.length) {
    throw new NotRead('git-unread');
  }
  return files;
}

export class GitMirrorMainHistoryAdapter implements MainHistoryReadPort {
  private readonly stateDir: string;
  private readonly executor: CommandExecutorPort;

  constructor(options: GitMirrorMainHistoryAdapterOptions) {
    this.stateDir = resolve(options.stateDir);
    this.executor = options.executor ?? new LocalExecutor();
  }

  readMainCommits(request: ReadMainCommitsRequest): Promise<ReadMainCommitsResult> {
    return answer(async () => {
      const { repositoryDigests, dayStartIso, dayEndIso, deadlineIso } = request;
      if (!areDigests(repositoryDigests) || !isDay(dayStartIso, dayEndIso) || !isZonedInstant(deadlineIso)) {
        throw new NotRead('bad-request');
      }
      const mirror = await this.pickMirror(repositoryDigests, deadlineIso);
      const endMs = Date.parse(dayEndIso);
      const fetched = await readFetchedMain(mirror).catch(() => null);
      if (fetched === null || fetched.fetchedAtMs < endMs + MIN_FETCH_AFTER_DAY_MS) {
        throw new NotRead('mirror-stale');
      }
      await this.requireTip(mirror, fetched.sha, deadlineIso);
      const output = await this.gitText(
        mirror,
        ['rev-list', '--first-parent', '--parents', '--timestamp', `--max-count=${MAX_HISTORY_COMMITS}`, MAIN_REF],
        deadlineIso,
      );
      await this.requireTip(mirror, fetched.sha, deadlineIso);
      const history = parseHistory(output, fetched.sha);
      return { outcome: 'read', commits: commitsOfDay(history, Date.parse(dayStartIso), endMs, fetched.fetchedAtMs) };
    });
  }

  readFilesAt(request: ReadFilesAtRequest): Promise<ReadFilesAtResult> {
    return answer(async () => {
      const { repositoryDigests, commit, paths, deadlineIso } = request;
      if (!areDigests(repositoryDigests) || typeof commit !== 'string' || !isValidSha40(commit)
        || !areFilePaths(paths) || !isZonedInstant(deadlineIso)) {
        throw new NotRead('bad-request');
      }
      const mirror = await this.pickMirror(repositoryDigests, deadlineIso);
      const found = await this.git(mirror, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`], deadlineIso);
      if (found.exitCode === 1) {
        throw new NotRead('commit-missing');
      }
      if (found.exitCode !== 0 || found.stdout !== `${commit}\n`) {
        throw new NotRead('git-unread');
      }
      const input = paths.map((path) => `${commit}:${path}\n`).join('');
      const files = parseFiles(await this.gitText(mirror, ['cat-file', '--batch'], deadlineIso, input), commit, paths);
      await this.requireAbsent(mirror, commit, paths.filter((path) => files.get(path) === null), deadlineIso);
      return { outcome: 'read', files };
    });
  }

  /**
   * `cat-file` prints `missing` for a path that the commit does not have, and also for an object that the mirror lacks.
   * Only the trees of the commit tell them apart: read in full, they must not list any of the paths.
   */
  private async requireAbsent(mirror: string, commit: string, paths: readonly string[], deadlineIso: string): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    const listed = await this.gitText(mirror, ['ls-tree', '-z', commit, '--', ...paths.map((path) => `:(literal)${path}`)], deadlineIso);
    if (listed !== '') {
      throw new NotRead('git-unread');
    }
  }

  private async requireTip(mirror: string, sha: string, deadlineIso: string): Promise<void> {
    const tip = await this.gitText(mirror, ['rev-parse', '--verify', '--end-of-options', MAIN_REF], deadlineIso);
    if (tip !== `${sha}\n`) {
      throw new NotRead('mirror-stale');
    }
  }

  /** The first mirror that exists decides, also when it cannot be read: another name is never tried after it. */
  private async pickMirror(digests: readonly string[], deadlineIso: string): Promise<string> {
    for (const digest of digests) {
      const mirror = join(this.stateDir, 'mirrors', `${digest}.git`);
      const stat = await fs.lstat(mirror).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return null;
        }
        throw error;
      });
      if (stat === null) {
        continue;
      }
      // The last commit of a shallow history looks like a first commit.
      const form = stat.isDirectory()
        ? await this.gitText(mirror, ['rev-parse', '--is-bare-repository', '--is-shallow-repository'], deadlineIso)
        : '';
      if (form !== 'true\nfalse\n') {
        throw new NotRead('git-unread');
      }
      return mirror;
    }
    throw new NotRead('no-mirror');
  }

  private async gitText(mirror: string, gitArgs: readonly string[], deadlineIso: string, input?: string): Promise<string> {
    const run = await this.git(mirror, gitArgs, deadlineIso, input);
    if (run.exitCode !== 0) {
      throw new NotRead('git-unread');
    }
    return run.stdout;
  }

  /** One git call that ended by itself, with any exit code. */
  private async git(mirror: string, gitArgs: readonly string[], deadlineIso: string, input?: string): Promise<CommandRunResult> {
    const timeoutMs = commandRemainingTimeoutMs(deadlineIso);
    if (timeoutMs === null) {
      throw new NotRead('git-unread');
    }
    const run = await this.executor.run(pinnedGitFolderArgv(mirror, gitArgs), {
      cwd: mirror,
      timeoutMs,
      maxBufferBytes: GIT_OUTPUT_MAX_BYTES,
      ...(input === undefined ? {} : { input }),
    });
    if (run.signal !== null || run.error !== undefined) {
      throw new NotRead('git-unread');
    }
    return run;
  }
}

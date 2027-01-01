/**
 * GitMirrorMainHistoryAdapter implements MainHistoryReadPort against the bare
 * mirror at `<stateDir>/mirrors/<digest>.git`. It reads the first-parent
 * commits of `main` in a day window and the texts of named files at a commit.
 * It only reads; it never fetches and keeps nothing between two calls. An old
 * or incomplete mirror answers `unknown`, never a short list. No method throws.
 */

import { promises as fs } from 'node:fs';
import { join, sep } from 'node:path';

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
import {
  commandRemainingTimeoutMs,
  isValidRepositoryDigest,
  isValidSha40,
} from './GitMirrorPatchIdentityAdapter.adapter.js';

const FETCH_HEAD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_COMMITS = 2000;
const MAX_FILE_OUTPUT_BYTES = 32 * 1024 * 1024;
const MIN_FETCH_FRESH_MS = 10 * 60 * 1000;
const MAX_DIGESTS = 4;
const MAX_PATHS = 200;
const MAX_DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface GitMirrorMainHistoryAdapterOptions {
  readonly stateDir: string;
  /** Defaults to a local executor; tests inject a scripted one. */
  readonly executor?: CommandExecutorPort;
}

interface MirrorSelection {
  readonly kind: 'mirror';
  readonly path: string;
}

interface MirrorFailure {
  readonly kind: 'unknown';
  readonly reason: MainHistoryUnknownReason;
}

type MirrorPick = MirrorSelection | MirrorFailure;

function cleanRun(outcome: CommandRunResult | null): outcome is CommandRunResult {
  return outcome !== null && outcome.signal === null && outcome.error === undefined && outcome.exitCode !== null;
}

function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || value[i] === '\\') {
      return true;
    }
  }
  return false;
}

function isBadPath(value: string): boolean {
  if (value.length === 0) return true;
  if (value.startsWith('/')) return true;
  if (hasControlOrBackslash(value)) return true;
  const parts = value.split('/');
  for (const part of parts) {
    if (part === '..') return true;
  }
  return false;
}

function isValidCommitSha(value: string): boolean {
  return isValidSha40(value);
}

function unknown(reason: MainHistoryUnknownReason): { readonly outcome: 'unknown'; readonly reason: MainHistoryUnknownReason } {
  return { outcome: 'unknown', reason };
}

export class GitMirrorMainHistoryAdapter implements MainHistoryReadPort {
  private readonly stateDir: string;
  private readonly executor: CommandExecutorPort;

  constructor(options: GitMirrorMainHistoryAdapterOptions) {
    this.stateDir = options.stateDir;
    this.executor = options.executor ?? new LocalExecutor();
  }

  async readMainCommits(request: ReadMainCommitsRequest): Promise<ReadMainCommitsResult> {
    try {
      return await this.readMainCommitsInner(request);
    } catch {
      return unknown('git-unread');
    }
  }

  async readFilesAt(request: ReadFilesAtRequest): Promise<ReadFilesAtResult> {
    try {
      return await this.readFilesAtInner(request);
    } catch {
      return unknown('git-unread');
    }
  }

  private validateDigests(repositoryDigests: readonly string[]): boolean {
    if (!Array.isArray(repositoryDigests)) return false;
    if (repositoryDigests.length < 1 || repositoryDigests.length > MAX_DIGESTS) return false;
    for (const digest of repositoryDigests) {
      if (typeof digest !== 'string' || !isValidRepositoryDigest(digest)) return false;
    }
    return true;
  }

  private validateReadMainCommits(request: ReadMainCommitsRequest): MainHistoryUnknownReason | null {
    if (!this.validateDigests(request.repositoryDigests)) return 'bad-request';
    if (!isZonedInstant(request.dayStartIso)) return 'bad-request';
    if (!isZonedInstant(request.dayEndIso)) return 'bad-request';
    if (!isZonedInstant(request.deadlineIso)) return 'bad-request';
    const startMs = Date.parse(request.dayStartIso);
    const endMs = Date.parse(request.dayEndIso);
    if (!(endMs > startMs)) return 'bad-request';
    if (endMs - startMs > MAX_DAY_WINDOW_MS) return 'bad-request';
    if (commandRemainingTimeoutMs(request.deadlineIso) === null) return 'git-unread';
    return null;
  }

  private validateReadFilesAt(request: ReadFilesAtRequest): MainHistoryUnknownReason | null {
    if (!this.validateDigests(request.repositoryDigests)) return 'bad-request';
    if (typeof request.commit !== 'string' || !isValidCommitSha(request.commit)) return 'bad-request';
    if (!isZonedInstant(request.deadlineIso)) return 'bad-request';
    if (!Array.isArray(request.paths)) return 'bad-request';
    if (request.paths.length < 1 || request.paths.length > MAX_PATHS) return 'bad-request';
    const seen = new Set<string>();
    for (const p of request.paths) {
      if (typeof p !== 'string') return 'bad-request';
      if (isBadPath(p)) return 'bad-request';
      if (seen.has(p)) return 'bad-request';
      seen.add(p);
    }
    if (commandRemainingTimeoutMs(request.deadlineIso) === null) return 'git-unread';
    return null;
  }

  private async pickMirror(repositoryDigests: readonly string[], deadlineIso: string): Promise<MirrorPick> {
    const mirrorsRoot = join(this.stateDir, 'mirrors');
    let foundDigest: string | null = null;
    for (const digest of repositoryDigests) {
      const candidate = join(mirrorsRoot, `${digest}.git`);
      let st;
      try {
        st = await fs.lstat(candidate);
      } catch {
        continue;
      }
      foundDigest = digest;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { kind: 'unknown', reason: 'git-unread' };
      }
      // realpath and containment check similar to other adapters
      let mirrorReal: string;
      let rootReal: string;
      try {
        rootReal = await fs.realpath(mirrorsRoot);
        mirrorReal = await fs.realpath(candidate);
      } catch {
        return { kind: 'unknown', reason: 'git-unread' };
      }
      if (mirrorReal === rootReal || !mirrorReal.startsWith(rootReal + sep)) {
        return { kind: 'unknown', reason: 'git-unread' };
      }
      // bare + shallow check
      const bare = await this.runGit(['rev-parse', '--is-bare-repository', '--is-shallow-repository'], mirrorReal, deadlineIso);
      if (!cleanRun(bare) || bare.exitCode !== 0) {
        return { kind: 'unknown', reason: 'git-unread' };
      }
      const lines = bare.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      if (lines.length !== 2 || lines[0] !== 'true' || lines[1] !== 'false') {
        return { kind: 'unknown', reason: 'git-unread' };
      }
      return { kind: 'mirror', path: mirrorReal };
    }
    if (foundDigest === null) {
      return { kind: 'unknown', reason: 'no-mirror' };
    }
    return { kind: 'unknown', reason: 'no-mirror' };
  }

  private async runGit(gitArgs: readonly string[], mirror: string, deadlineIso: string): Promise<CommandRunResult | null> {
    const timeoutMs = commandRemainingTimeoutMs(deadlineIso);
    if (timeoutMs === null) {
      return null;
    }
    try {
      return await this.executor.run(pinnedGitFolderArgv(mirror, gitArgs), {
        cwd: mirror,
        timeoutMs,
        maxBufferBytes: MAX_FILE_OUTPUT_BYTES,
      });
    } catch {
      return null;
    }
  }

  private async readFetchHeadMainSha(mirror: string, dayEndIso: string): Promise<{ ok: true; sha: string } | { ok: false }> {
    const fetchHeadPath = join(mirror, 'FETCH_HEAD');
    let st;
    try {
      st = await fs.lstat(fetchHeadPath);
    } catch {
      return { ok: false };
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false };
    }
    if (st.size <= 0 || st.size > FETCH_HEAD_MAX_BYTES) {
      return { ok: false };
    }
    const dayEndMs = Date.parse(dayEndIso);
    if (!Number.isFinite(dayEndMs)) {
      return { ok: false };
    }
    if (st.mtimeMs < dayEndMs + MIN_FETCH_FRESH_MS) {
      return { ok: false };
    }
    let content: string;
    try {
      content = await fs.readFile(fetchHeadPath, { encoding: 'utf8' });
    } catch {
      return { ok: false };
    }
    if (content.length === 0) {
      return { ok: false };
    }
    // "exactly one line of three fields..." (of this form) among possibly many lines
    const lines = content.split('\n');
    // If file ends with \n, split gives a trailing empty string - that's fine, ignore empty trailing?
    // But "empty file" is already handled. We should not accept malformed trailing garbage.
    const realLines: string[] = [];
    for (const line of lines) {
      if (line === '') continue;
      realLines.push(line);
    }
    const matches: string[] = [];
    for (const line of realLines) {
      // three fields parted by tabs: sha, either nothing or `not-for-merge`, and a text that starts with `branch 'main' of `
      const parts = line.split('\t');
      if (parts.length !== 3) continue;
      const sha = parts[0] ?? '';
      const middle = parts[1] ?? '';
      const third = parts[2] ?? '';
      if (!(middle === '' || middle === 'not-for-merge')) continue;
      if (!third.startsWith("branch 'main' of ")) continue;
      if (!isValidSha40(sha)) continue;
      matches.push(sha);
    }
    if (matches.length !== 1) {
      return { ok: false };
    }
    return { ok: true, sha: matches[0] as string };
  }

  private async revParseMain(mirror: string, deadlineIso: string): Promise<string | null> {
    const outcome = await this.runGit(['rev-parse', '--verify', '--end-of-options', 'refs/heads/main'], mirror, deadlineIso);
    if (!cleanRun(outcome) || outcome.exitCode !== 0) {
      return null;
    }
    const sha = outcome.stdout.trim();
    if (!isValidSha40(sha)) {
      return null;
    }
    return sha;
  }

  private async readMainCommitsInner(request: ReadMainCommitsRequest): Promise<ReadMainCommitsResult> {
    const validationError = this.validateReadMainCommits(request);
    if (validationError !== null) {
      return unknown(validationError);
    }
    const mirrorPick = await this.pickMirror(request.repositoryDigests, request.deadlineIso);
    if (mirrorPick.kind === 'unknown') {
      return unknown(mirrorPick.reason);
    }
    const mirror = mirrorPick.path;

    const fetchHead = await this.readFetchHeadMainSha(mirror, request.dayEndIso);
    if (!fetchHead.ok) {
      return unknown('mirror-stale');
    }

    const mainBefore = await this.revParseMain(mirror, request.deadlineIso);
    if (mainBefore === null) {
      return unknown('git-unread');
    }
    if (mainBefore !== fetchHead.sha) {
      return unknown('mirror-stale');
    }

    // get fetch head mtime for the "time after fetch" check
    let fetchHeadMtimeMs: number;
    try {
      const st = await fs.stat(join(mirror, 'FETCH_HEAD'));
      fetchHeadMtimeMs = st.mtimeMs;
    } catch {
      return unknown('mirror-stale');
    }

    const history = await this.runGit(
      ['rev-list', '--first-parent', '--parents', '--timestamp', '--max-count=2000', 'refs/heads/main'],
      mirror,
      request.deadlineIso,
    );
    if (!cleanRun(history) || history.exitCode !== 0) {
      return unknown('git-unread');
    }

    const mainAfter = await this.revParseMain(mirror, request.deadlineIso);
    if (mainAfter === null) {
      return unknown('git-unread');
    }
    if (mainAfter !== fetchHead.sha) {
      return unknown('mirror-stale');
    }

    return this.parseMainCommits(history.stdout, request.dayStartIso, request.dayEndIso, fetchHeadMtimeMs);
  }

  private parseMainCommits(stdout: string, dayStartIso: string, dayEndIso: string, fetchHeadMtimeMs: number): ReadMainCommitsResult {
    if (stdout.length === 0) {
      return unknown('git-unread');
    }
    if (!stdout.endsWith('\n')) {
      return unknown('git-unread');
    }
    const rawLines = stdout.slice(0, -1).split('\n');
    if (rawLines.length === 0) {
      return unknown('git-unread');
    }
    if (rawLines.length > MAX_HISTORY_COMMITS) {
      return unknown('history-incomplete');
    }

    type ParsedLine = { tsSeconds: number; sha: string; parents: string[] };
    const parsed: ParsedLine[] = [];
    for (const line of rawLines) {
      if (line.length === 0) {
        return unknown('git-unread');
      }
      const parts = line.split(' ');
      if (parts.length < 2) {
        return unknown('git-unread');
      }
      const tsRaw = parts[0] as string;
      const sha = parts[1] as string;
      // timestamp must be a plain integer number string
      if (!/^-?\d+$/.test(tsRaw)) {
        return unknown('git-unread');
      }
      const tsSeconds = Number(tsRaw);
      if (!Number.isFinite(tsSeconds) || !Number.isSafeInteger(tsSeconds)) {
        return unknown('git-unread');
      }
      if (!isValidSha40(sha)) {
        return unknown('git-unread');
      }
      const parents = parts.slice(2);
      for (const p of parents) {
        if (!isValidSha40(p)) {
          return unknown('git-unread');
        }
      }
      // "missing field in a history line" - the sha/ts must be present (we checked). parents can be 0 for root.
      // but what about a line like "<ts> <sha> ''"? split would produce empty string - caught by isValidSha40.
      parsed.push({ tsSeconds, sha, parents });
    }

    // check first-parent chain: line i's first parent must equal line i+1's sha
    for (let i = 0; i < parsed.length - 1; i += 1) {
      const cur = parsed[i] as ParsedLine;
      const next = parsed[i + 1] as ParsedLine;
      const firstParent = cur.parents[0];
      if (firstParent !== next.sha) {
        return unknown('git-unread');
      }
    }

    const dayStartMs = Date.parse(dayStartIso);
    const dayEndMs = Date.parse(dayEndIso);

    // compute effective times from oldest to newest
    const effectiveMs: number[] = new Array(parsed.length).fill(0);
    let highestSoFar = -Infinity;
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const ownMs = (parsed[i] as ParsedLine).tsSeconds * 1000;
      if (ownMs > highestSoFar) {
        highestSoFar = ownMs;
      }
      effectiveMs[i] = highestSoFar;
    }

    // "When the highest time of the whole list is later than the change time of `FETCH_HEAD`, answer `mirror-stale`"
    if (highestSoFar > fetchHeadMtimeMs) {
      return unknown('mirror-stale');
    }

    // "The list must hold a commit from before `dayStartIso`, or end at a commit without a parent; else `history-incomplete`."
    let reachesBeforeDay = false;
    for (let i = 0; i < parsed.length; i += 1) {
      if ((effectiveMs[i] as number) < dayStartMs) {
        reachesBeforeDay = true;
        break;
      }
    }
    if (!reachesBeforeDay) {
      const last = parsed[parsed.length - 1] as ParsedLine;
      const isRoot = last.parents.length === 0;
      if (!isRoot) {
        return unknown('history-incomplete');
      }
      // root commit is in or after day start - allowed ("a whole history whose first commit lies in the day is `read`")
    }

    // collect commits in window [dayStart, dayEnd), oldest first
    const inWindow: MainHistoryCommit[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const t = effectiveMs[i] as number;
      if (t >= dayStartMs && t < dayEndMs) {
        const p = parsed[i] as ParsedLine;
        let mergedHeadOid: string;
        if (p.parents.length === 2) {
          mergedHeadOid = p.parents[1] as string;
        } else {
          mergedHeadOid = p.sha;
        }
        inWindow.push({
          sha: p.sha,
          mergedHeadOid,
          committedAtIso: new Date(t).toISOString(),
        });
      }
    }

    // oldest first (list is newest first)
    inWindow.reverse();
    return { outcome: 'read', commits: inWindow };
  }

  private async readFilesAtInner(request: ReadFilesAtRequest): Promise<ReadFilesAtResult> {
    const validationError = this.validateReadFilesAt(request);
    if (validationError !== null) {
      return unknown(validationError);
    }
    const mirrorPick = await this.pickMirror(request.repositoryDigests, request.deadlineIso);
    if (mirrorPick.kind === 'unknown') {
      return unknown(mirrorPick.reason);
    }
    const mirror = mirrorPick.path;

    const verify = await this.runGit(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${request.commit}^{commit}`],
      mirror,
      request.deadlineIso,
    );
    if (verify === null) {
      return unknown('git-unread');
    }
    if (!cleanRun(verify)) {
      // signal/error handled by cleanRun? cleanRun returns false if signal or error.
      return unknown('git-unread');
    }
    if (verify.exitCode === 1) {
      return unknown('commit-missing');
    }
    if (verify.exitCode !== 0) {
      return unknown('git-unread');
    }

    const input = request.paths.map((p) => `${request.commit}:${p}`).join('\n') + '\n';
    const timeoutMs = commandRemainingTimeoutMs(request.deadlineIso);
    if (timeoutMs === null) {
      return unknown('git-unread');
    }
    let batch: CommandRunResult;
    try {
      batch = await this.executor.run(pinnedGitFolderArgv(mirror, ['cat-file', '--batch']), {
        cwd: mirror,
        timeoutMs,
        maxBufferBytes: MAX_FILE_OUTPUT_BYTES,
        input,
      });
    } catch {
      return unknown('git-unread');
    }
    if (!cleanRun(batch) || batch.exitCode !== 0) {
      return unknown('git-unread');
    }

    return this.parseCatFileBatch(batch.stdout, request.commit, request.paths);
  }

  private parseCatFileBatch(stdout: string, commit: string, paths: readonly string[]): ReadFilesAtResult {
    if (stdout.includes('\uFFFD')) {
      return unknown('git-unread');
    }
    const buf = Buffer.from(stdout, 'utf8');
    const files = new Map<string, string | null>();
    let offset = 0;
    let pathIndex = 0;

    while (offset < buf.length) {
      if (pathIndex >= paths.length) {
        return unknown('git-unread');
      }
      // read header line up to \n
      const nl = buf.indexOf(0x0a, offset); // '\n'
      if (nl === -1) {
        return unknown('git-unread');
      }
      const header = buf.slice(offset, nl).toString('utf8');
      offset = nl + 1;

      // missing form: "<name> missing" where name is exactly the requested "<commit>:<path>"
      const expectedName = `${commit}:${paths[pathIndex] as string}`;
      if (header === `${expectedName} missing`) {
        files.set(paths[pathIndex] as string, null);
        pathIndex += 1;
        continue;
      }

      // blob form: "<oid> blob <size>"
      const parts = header.split(' ');
      if (parts.length !== 3) {
        return unknown('git-unread');
      }
      const oid = parts[0] as string;
      const kind = parts[1] as string;
      const sizeRaw = parts[2] as string;
      if (!isValidSha40(oid)) {
        return unknown('git-unread');
      }
      if (kind !== 'blob') {
        return unknown('git-unread');
      }
      if (!/^\d+$/.test(sizeRaw)) {
        return unknown('git-unread');
      }
      const size = Number(sizeRaw);
      if (!Number.isSafeInteger(size) || size < 0) {
        return unknown('git-unread');
      }
      // need size bytes of content + trailing newline
      const end = offset + size;
      if (end + 1 > buf.length) {
        return unknown('git-unread');
      }
      if (buf[end] !== 0x0a) {
        return unknown('git-unread');
      }
      const contentBuf = buf.slice(offset, end);
      // validate utf8 - we already checked for U+FFFD on the whole string; but also the byte slice
      // The brief says "content that is not UTF-8: `git-unread`"
      // We already rejected whole stdout containing U+FFFD. But a slice might not be valid UTF-8 in a way that
      // survives roundtrip? U+FFFD check on full string is the mechanism the brief specifies.
      const contentText = contentBuf.toString('utf8');
      // double check: if re-encoding doesn't produce same bytes, there was invalid utf8 (which would have produced replacement chars, but we checked)
      // The brief explicitly states the U+FFFD check.
      files.set(paths[pathIndex] as string, contentText);
      offset = end + 1;
      pathIndex += 1;
    }

    if (pathIndex !== paths.length) {
      return unknown('git-unread');
    }

    return { outcome: 'read', files };
  }
}

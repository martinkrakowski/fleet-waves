/**
 * AttemptDiffFactsAdapter implements AttemptDiffFactsPort: a read-only
 * `git diff --numstat` of the attempt's recorded base against the candidate
 * head, run on the host that recorded the attempt in the repository CLONE that
 * holds the commit objects, never in the attempt's worktree (which may be
 * removed by the time an assessment runs). The base comes from the attempt
 * record and the clone from `cloneFor`, never from the request. The
 * argv is hardened exactly like the lane diff check (no replace refs, no
 * grafts, pinned config, no external diff or textconv), no shell is involved
 * and no stderr text is ever returned.
 */

import { ZERO_FINDING_PASS_DIFF_LINE_THRESHOLD } from '@fleet/evidence-and-acceptance';

import type { InspectAttemptPort } from '../../application/ports/in/InspectAttemptPort.in-port.js';
import type {
  AttemptDiffFactsPort,
  AttemptDiffFactsResult,
  ReadAttemptDiffFactsRequest,
} from '../../application/ports/out/AttemptDiffFactsPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRecord } from '../../domain/execution-records.js';
import { posix } from 'node:path';

import { pathUnderPrefix } from '../../domain/lane-diff-check.js';
import { hardenedGitArgv } from './LaneDiffCheckAdapter.adapter.js';

/** At most this many changed files are read; more is `too-large`. */
export const ATTEMPT_DIFF_MAX_FILES = 2000;
/** At most this many changed lines are counted; more is `too-large`. */
export const ATTEMPT_DIFF_MAX_LINES = 20000;
/** A path longer than this is unreadable. */
export const ATTEMPT_DIFF_MAX_PATH_LENGTH = 500;
/**
 * A binary file has no line count: it adds this many lines (the large-diff
 * threshold), so a mixed diff is never under-counted and a binary change can
 * never make a diff look small.
 */
export const ATTEMPT_DIFF_BINARY_FILE_LINES = ZERO_FINDING_PASS_DIFF_LINE_THRESHOLD;

const ATTEMPT_DIFF_TIMEOUT_MS = 30_000;
const ATTEMPT_DIFF_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const COUNT_PATTERN = /^\d{1,9}$/;

export interface AttemptDiffFactsAdapterDependencies {
  readonly inspectAttempt?: Pick<InspectAttemptPort, 'inspectAttempt'>;
  /**
   * The repository clone (on the attempt's recorded host) that holds the
   * attempt's commit objects, or null when it cannot be determined uniquely.
   */
  readonly cloneFor: (attempt: AttemptRecord) => Promise<string | null> | string | null;
  /** The executor for the host that recorded the attempt, or null when none is configured. */
  readonly executorFor: (attempt: AttemptRecord) => CommandExecutorPort | null;
}

const UNREADABLE: AttemptDiffFactsResult = { outcome: 'unavailable', reason: 'unreadable' };
const TOO_LARGE: AttemptDiffFactsResult = { outcome: 'unavailable', reason: 'too-large' };

/** True for a clean repository-relative POSIX path. */
export function isCleanDiffPath(path: string): boolean {
  if (path === '' || path.trim() !== path || path.length > ATTEMPT_DIFF_MAX_PATH_LENGTH) {
    return false;
  }
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Parse `git diff --numstat -z --no-renames` output (`added TAB deleted TAB path NUL`).
 * A binary entry (`- TAB - TAB path`) adds `ATTEMPT_DIFF_BINARY_FILE_LINES`. Any malformed,
 * duplicate-ambiguous or over-bound output is unavailable; never a truncated list.
 */
export function parseAttemptDiffNumstat(stdout: string): AttemptDiffFactsResult {
  if (stdout === '') {
    return { outcome: 'read', changedLines: 0, files: [] };
  }
  if (!stdout.endsWith('\0')) {
    return UNREADABLE;
  }
  const records = stdout.slice(0, -1).split('\0');
  if (records.length > ATTEMPT_DIFF_MAX_FILES) {
    return TOO_LARGE;
  }
  const files: string[] = [];
  const seen = new Set<string>();
  let changedLines = 0;
  for (const record of records) {
    const first = record.indexOf('\t');
    const second = first < 0 ? -1 : record.indexOf('\t', first + 1);
    if (first < 0 || second < 0) {
      return UNREADABLE;
    }
    const added = record.slice(0, first);
    const deleted = record.slice(first + 1, second);
    const path = record.slice(second + 1);
    if (!isCleanDiffPath(path) || seen.has(path)) {
      return UNREADABLE;
    }
    seen.add(path);
    if (added === '-' && deleted === '-') {
      changedLines += ATTEMPT_DIFF_BINARY_FILE_LINES;
    } else if (COUNT_PATTERN.test(added) && COUNT_PATTERN.test(deleted)) {
      changedLines += Number(added) + Number(deleted);
    } else {
      return UNREADABLE;
    }
    if (changedLines > ATTEMPT_DIFF_MAX_LINES) {
      return TOO_LARGE;
    }
    files.push(path);
  }
  return { outcome: 'read', changedLines, files };
}

export class AttemptDiffFactsAdapter implements AttemptDiffFactsPort {
  constructor(private readonly deps?: AttemptDiffFactsAdapterDependencies) {}

  async readAttemptDiffFacts(request: ReadAttemptDiffFactsRequest): Promise<AttemptDiffFactsResult> {
    const deps = this.deps;
    if (deps === undefined || deps.inspectAttempt === undefined) {
      return { outcome: 'unavailable', reason: 'not-configured' };
    }
    try {
      if (
        typeof request?.attemptId !== 'string' ||
        request.attemptId === '' ||
        typeof request.headCommit !== 'string' ||
        !SHA_PATTERN.test(request.headCommit)
      ) {
        return UNREADABLE;
      }
      const inspection = await deps.inspectAttempt.inspectAttempt({ attemptId: request.attemptId });
      if (inspection.outcome !== 'found') {
        return UNREADABLE;
      }
      const attempt = inspection.attempt;
      const base = attempt.baseCommit;
      if (typeof base !== 'string' || !SHA_PATTERN.test(base)) {
        return UNREADABLE;
      }
      const clone = await deps.cloneFor(attempt);
      if (typeof clone !== 'string' || !clone.startsWith('/')) {
        return UNREADABLE;
      }
      const executor = deps.executorFor(attempt);
      if (executor === null) {
        return { outcome: 'unavailable', reason: 'not-configured' };
      }
      const outcome = await executor.run(
        hardenedGitArgv(clone, [
          'diff',
          '--numstat',
          '-z',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          `${base}...${request.headCommit}`,
          '--',
        ]),
        { cwd: clone, timeoutMs: ATTEMPT_DIFF_TIMEOUT_MS, maxBufferBytes: ATTEMPT_DIFF_MAX_BUFFER_BYTES },
      );
      if (outcome.errorCode === 'max-buffer') {
        return TOO_LARGE;
      }
      if (outcome.exitCode !== 0 || outcome.signal !== null || outcome.error !== undefined) {
        return UNREADABLE;
      }
      return parseAttemptDiffNumstat(outcome.stdout);
    } catch {
      return UNREADABLE;
    }
  }
}

/** The clone shape this adapter needs from a project profile (structural subset). */
export interface DiffFactsProfileClone {
  readonly path: string;
  readonly worktreeRoot: string;
}

export interface DiffFactsProfileLister {
  listProjectProfiles(request: { readonly status: 'active' }): Promise<
    | { readonly outcome: 'listed'; readonly profiles: readonly { readonly clones: Readonly<Record<string, DiffFactsProfileClone>> }[] }
    | { readonly outcome: string }
  >;
}

/**
 * The one repository clone whose worktree root contains the attempt's
 * worktree path, from the active project profiles. Zero matches, several
 * different clones, or an unreadable listing is null (the diff is then
 * unreadable, never guessed).
 */
export async function cloneForAttemptFromProfiles(
  lister: DiffFactsProfileLister,
  attempt: Pick<AttemptRecord, 'worktreePath'> & { readonly runner?: { readonly hostName?: string | null } | null },
): Promise<string | null> {
  const worktreePath = attempt.worktreePath;
  // A path that is not absolute, or that normalisation would change (a `.` or
  // `..` segment, a doubled slash), could select another profile's clone.
  if (typeof worktreePath !== 'string' || !posix.isAbsolute(worktreePath) || posix.normalize(worktreePath) !== worktreePath) {
    return null;
  }
  // The profile's clone keys are logical host names, which is what the attempt
  // record's `hostName` carries (its `host` is the transport alias).
  const recordedHost = attempt.runner?.hostName;
  try {
    const listed = await lister.listProjectProfiles({ status: 'active' });
    if (listed.outcome !== 'listed' || !('profiles' in listed)) {
      return null;
    }
    const matches = new Set<string>();
    for (const profile of listed.profiles) {
      for (const [hostKey, clone] of Object.entries(profile.clones)) {
        if (typeof recordedHost === 'string' && recordedHost !== '' && hostKey !== recordedHost) {
          continue;
        }
        if (pathUnderPrefix(worktreePath, clone.worktreeRoot)) {
          matches.add(clone.path);
        }
      }
    }
    return matches.size === 1 ? [...matches][0]! : null;
  } catch {
    return null;
  }
}

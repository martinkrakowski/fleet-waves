/**
 * The real `ExtraRootHost`: git, /proc and the filesystem for the extra-root worktree cleanup. Every call is
 * bounded and a failure is a null answer (the entry is then kept). Nothing here deletes recursively: removal is
 * `git worktree remove` without force, and git itself refuses a worktree with changes.
 *
 * Every git call carries the shared fixed settings of `pinnedLocalGitArgv`. What those settings cannot fix is read
 * from the configuration first: a configuration that is not trusted or not readable is a null answer too.
 */

import { execFile } from 'node:child_process';
import { opendir, lstat, readdir, readlink, realpath } from 'node:fs/promises';

import {
  LocalExecutor,
  STATUS_NESTED_GIT_ARG,
  checkCloneConfigTrusted,
  filesAreReadable,
  pinnedLocalGitArgv,
  readNestedCommits,
} from '@fleet/work-execution';

import type { CwdProbe, ExtraRootHost, ExtraRootWorktree } from './conductor-extra-root-gc.js';

const GIT_TIMEOUT_MS = 60_000;
const REMOVE_TIMEOUT_MS = 10 * 60_000;
/** The most directory entries one idle-walk reads before it gives up (an unknown answer keeps the entry). */
const MAX_WALK_ENTRIES = 3_000_000;

interface GitResult {
  readonly code: number | null;
  readonly stdout: string;
}

/** One pinned git call in a clone or a worktree. */
function git(path: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
  const [command = 'env', ...rest] = pinnedLocalGitArgv(path, args);
  return new Promise((resolve) => {
    execFile(
      command,
      rest,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
      (error, stdout) => {
        if (error === null) {
          resolve({ code: 0, stdout });
          return;
        }
        const code = (error as { readonly code?: unknown }).code;
        resolve({ code: typeof code === 'number' ? code : null, stdout: '' });
      },
    );
  });
}

/** Parses `git worktree list --porcelain` blocks. */
export function parseWorktreeList(text: string): readonly ExtraRootWorktree[] {
  const out: ExtraRootWorktree[] = [];
  for (const block of text.split(/\n\n+/)) {
    let path: string | null = null;
    let head: string | null = null;
    let branch: string | null = null;
    let locked = false;
    let prunable = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) {
        path = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }
    if (path !== null) {
      out.push({ path, head, branch, locked, prunable });
    }
  }
  return out;
}

async function anyModifiedSince(root: string, sinceMs: number): Promise<boolean | null> {
  const stack: string[] = [root];
  let seen = 0;
  try {
    const own = await lstat(root);
    if (own.mtimeMs >= sinceMs) {
      return true;
    }
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      const handle = await opendir(dir);
      for await (const entry of handle) {
        seen += 1;
        if (seen > MAX_WALK_ENTRIES) {
          return null;
        }
        const full = `${dir}/${entry.name}`;
        const stat = await lstat(full);
        if (stat.mtimeMs >= sinceMs) {
          return true;
        }
        if (stat.isDirectory()) {
          stack.push(full);
        }
      }
    }
    return false;
  } catch {
    return null;
  }
}

/**
 * Looks at every process's cwd. A readable cwd inside `path` is `in-use`. A process that is gone (ENOENT, ESRCH) is
 * ignored; permission denied (EACCES, EPERM) makes the answer `uncertain`; any other read error fails closed as
 * `in-use`.
 */
export async function isCwdOfLiveProcess(path: string, procRoot = '/proc'): Promise<CwdProbe | null> {
  let pids: string[];
  try {
    pids = (await readdir(procRoot)).filter((name) => /^[0-9]+$/.test(name));
  } catch {
    return null;
  }
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return null;
  }
  path = real;
  let uncertain = false;
  for (const pid of pids) {
    try {
      const cwd = (await readlink(`${procRoot}/${pid}/cwd`)).replace(/ \(deleted\)$/, '');
      if (cwd === path || cwd.startsWith(`${path}/`)) {
        return 'in-use';
      }
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code;
      if (code === 'EACCES' || code === 'EPERM') {
        uncertain = true;
      } else if (code !== 'ENOENT' && code !== 'ESRCH') {
        return 'in-use';
      }
    }
  }
  return uncertain ? 'uncertain' : 'free';
}

export function createExtraRootHost(): ExtraRootHost {
  const executor = new LocalExecutor();
  const isTrusted = async (repository: string): Promise<boolean> =>
    (await checkCloneConfigTrusted(executor, repository, GIT_TIMEOUT_MS)).outcome === 'trusted';
  return {
    async listWorktrees(repository) {
      if (!(await isTrusted(repository))) {
        return null;
      }
      const result = await git(repository, ['worktree', 'list', '--porcelain']);
      return result.code === 0 ? parseWorktreeList(result.stdout) : null;
    },
    async isTrackedClean(path) {
      if (!(await filesAreReadable(executor, path, GIT_TIMEOUT_MS))) {
        return null;
      }
      const result = await git(path, ['status', '--porcelain', '--untracked-files=no', STATUS_NESTED_GIT_ARG]);
      return result.code === 0 ? result.stdout.trim() === '' : null;
    },
    async isAncestorOfOriginMain(repository, sha) {
      const result = await git(repository, ['merge-base', '--is-ancestor', sha, 'origin/main']);
      return result.code === 0 ? true : result.code === 1 ? false : null;
    },
    async isInRemoteBranch(repository, sha) {
      const result = await git(repository, ['branch', '-r', '--contains', sha]);
      if (result.code !== 0) {
        return null;
      }
      return result.stdout.split('\n').some((line) => line.trim() !== '' && !line.includes(' -> '));
    },
    anyModifiedSince,
    async realPath(path) {
      try {
        return await realpath(path);
      } catch {
        return null;
      }
    },
    async readHead(path) {
      const result = await git(path, ['rev-parse', 'HEAD']);
      const head = result.stdout.trim();
      return result.code === 0 && /^[0-9a-f]{40,64}$/.test(head) ? head : null;
    },
    isCwdOfLiveProcess,
    async nestedCommits(path) {
      // The search is slow and bounded: it answers `unknown` when it cannot answer.
      return readNestedCommits(executor, path);
    },
    async removeWorktree(repository, path) {
      // Git reads the files once more before it removes them.
      if (!(await isTrusted(repository))) {
        return false;
      }
      const result = await git(repository, ['worktree', 'remove', path], REMOVE_TIMEOUT_MS);
      return result.code === 0;
    },
  };
}

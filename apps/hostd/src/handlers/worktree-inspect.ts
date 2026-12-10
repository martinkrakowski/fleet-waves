import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { encodeBytes, type JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { probeWorktreePath, resolveConfinedWorktree } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';
import { ownRecord, ownValue, readOwnStringArray } from './own-args.js';

const execFileAsync = promisify(execFile);

/** Generous single git invocation budget; a timeout is refused, not retried. */
const GIT_TIMEOUT_MS = 10_000;
const MAX_EXISTS_PATHS = 256;

export interface WorktreeInspectOptions {
  readonly config: ConfigLoadResult;
}

/**
 * Defensive re-validation of the decoded args. The session already decodes
 * through `decodeWorktreeInspectArgs`; the handler still reads only own data
 * properties and re-checks the closed shape so no caller path bypasses it.
 */
function readInspectArgs(args: unknown): { ok: true; worktree: string; existsPaths: readonly string[] } | { ok: false } {
  const record = ownRecord(args);
  if (record === undefined) return { ok: false };
  const worktree = ownValue(record, 'worktree');
  if (typeof worktree !== 'string' || worktree.length === 0 || !worktree.startsWith('/')) return { ok: false };
  const existsPaths = readOwnStringArray(ownValue(record, 'existsPaths'), MAX_EXISTS_PATHS);
  if (existsPaths === undefined) return { ok: false };
  return { ok: true, worktree, existsPaths };
}

async function runGit(worktreeRoot: string, gitArgs: readonly string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', ['-C', worktreeRoot, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...gitArgs], {
    encoding: 'buffer',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Read-only `worktree.inspect`: confined `git rev-parse HEAD` and raw
 * `git status --porcelain=v1 -uall` bytes plus existence probes, never a
 * parsed or interpreted status field, and never a shell.
 */
export function createWorktreeInspectHandler(options: WorktreeInspectOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      const parsed = readInspectArgs(args);
      if (!parsed.ok) return { ok: false, code: 'invalid-args' };
      const roots = options.config.ok ? options.config.config.worktreeRoots : [];
      const confined = resolveConfinedWorktree(parsed.worktree, roots);
      if (!confined.ok) return { ok: false, code: 'path-refused' };
      const exists: boolean[] = [];
      for (const candidate of parsed.existsPaths) {
        const probe = probeWorktreePath(confined.realPath, candidate);
        if (!probe.ok) return { ok: false, code: probe.code };
        exists.push(probe.exists);
      }
      try {
        const head = (await runGit(confined.realPath, ['rev-parse', 'HEAD'])).toString('utf8').trim();
        const status = await runGit(confined.realPath, ['status', '--porcelain=v1', '-uall']);
        const result: JsonObject = {
          head,
          status: { ...encodeBytes(status) },
          exists,
        };
        return { ok: true, result };
      } catch {
        return { ok: false, code: 'internal' };
      }
    },
  };
}

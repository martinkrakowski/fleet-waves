import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { decodeWorktreeInspectArgs, encodeBytes, type JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { probeWorktreePath, resolveConfinedWorktree } from '../paths.js';
import { childEnv } from '../process-group.js';
import type { VerbHandlerOutcome } from '../session.js';

const execFileAsync = promisify(execFile);

/** Fixed, so the search path of the agent's service never decides which program reads the worktree. */
const GIT_BINARY = '/usr/bin/git';

/** Generous single git invocation budget; a timeout is refused, not retried. */
const GIT_TIMEOUT_MS = 10_000;

export interface WorktreeInspectOptions {
  readonly config: ConfigLoadResult;
}

async function runGit(worktreeRoot: string, gitArgs: readonly string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync(GIT_BINARY, ['-C', worktreeRoot, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...gitArgs], {
    encoding: 'buffer',
    env: childEnv(process.env),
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
      const decoded = decodeWorktreeInspectArgs(args);
      if (!decoded.ok) return { ok: false, code: 'invalid-args' };
      const parsed = decoded.value;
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

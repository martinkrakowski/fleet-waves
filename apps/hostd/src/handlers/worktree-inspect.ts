import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  CLONE_CONFIG_NAMES_GIT_ARGS,
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  INDEX_ENTRIES_GIT_ARGS,
  INDEX_ENTRIES_MAX_BUFFER_BYTES,
  INSPECTION_STATUS_GIT_ARGS,
  decodeWorktreeInspectArgs,
  encodeBytes,
  findUntrustedCloneConfigKeys,
  gitlinkPaths,
  type JsonObject,
} from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { probeWorktreePath, resolveConfinedWorktree } from '../paths.js';
import { childEnv } from '../process-group.js';
import type { VerbHandlerOutcome } from '../session.js';

const execFileAsync = promisify(execFile);

/** Fixed, so the search path of the agent's service never decides which program reads the worktree. */
const GIT_BINARY = '/usr/bin/git';

/** Generous single git invocation budget; a timeout is refused, not retried. */
const GIT_TIMEOUT_MS = 10_000;

/**
 * Cap on the captured status bytes. A pull job may deliver at most
 * `MAX_SINK_BYTES_PER_JOB` once the status is encoded, so a status that fills
 * half of the invocation budget already cannot fit and is refused `internal`.
 */
export const INSPECTION_STATUS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/** The shared `NAME=value` settings as the environment of a child process. */
const PINNED_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  CLONE_LOCAL_GIT_ENV_VARS.map((entry): [string, string] => {
    const equals = entry.indexOf('=');
    return [entry.slice(0, equals), entry.slice(equals + 1)];
  }),
);

export interface WorktreeInspectOptions {
  readonly config: ConfigLoadResult;
  /** A lower status byte cap for tests; the default is the shipped bound. */
  readonly statusMaxBufferBytes?: number;
}

async function runGit(worktreeRoot: string, gitArgs: readonly string[], maxBuffer: number): Promise<Buffer> {
  const { stdout } = await execFileAsync(GIT_BINARY, ['-C', worktreeRoot, ...CLONE_GIT_CONFIG_PINS, ...gitArgs], {
    encoding: 'buffer',
    env: { ...childEnv(process.env), ...PINNED_ENV },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
  });
  return stdout;
}

/**
 * Throws unless the worktree is one whose status can be read under the shared
 * rules: no configuration key outside them, and no nested repository checked
 * out, which would bring a configuration of its own.
 */
async function requireInspectable(worktreeRoot: string): Promise<void> {
  const names = (await runGit(worktreeRoot, CLONE_CONFIG_NAMES_GIT_ARGS, INDEX_ENTRIES_MAX_BUFFER_BYTES)).toString('utf8');
  if (findUntrustedCloneConfigKeys(names).length > 0) throw new Error('configuration refused');
  const gitlinks = gitlinkPaths((await runGit(worktreeRoot, INDEX_ENTRIES_GIT_ARGS, INDEX_ENTRIES_MAX_BUFFER_BYTES)).toString('utf8'));
  if (gitlinks === null) throw new Error('index not readable');
  for (const gitlink of gitlinks) {
    // Absent is the only passing answer; any other failure of the look-up throws.
    if (statSync(path.join(worktreeRoot, gitlink, '.git'), { throwIfNoEntry: false }) !== undefined) {
      throw new Error('nested repository checked out');
    }
  }
}

/**
 * Read-only `worktree.inspect`: confined `git rev-parse HEAD` and raw
 * `git status --porcelain=v1 -uall` bytes plus existence probes, never a
 * parsed or interpreted status field, and never a shell.
 */
export function createWorktreeInspectHandler(options: WorktreeInspectOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  const statusMaxBuffer = options.statusMaxBufferBytes ?? INSPECTION_STATUS_MAX_BUFFER_BYTES;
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
        await requireInspectable(confined.realPath);
        const head = (await runGit(confined.realPath, ['rev-parse', 'HEAD'], INDEX_ENTRIES_MAX_BUFFER_BYTES)).toString('utf8').trim();
        const status = await runGit(confined.realPath, INSPECTION_STATUS_GIT_ARGS, statusMaxBuffer);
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

/**
 * Read-only kind and text of one path at one pinned commit. Every git call is an argv array through
 * `CommandExecutorPort.run`: only `cat-file` runs, with no shell, no write, no fetch and no network transport. A blob
 * above 1 MiB is reported `oversized` before its content is read. A request that is not well formed runs nothing.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type {
  PinnedCommitReadPort,
  PinnedCommitReadRequest,
  PinnedPathKind,
  PinnedTextRead,
} from '../../application/ports/out/PinnedCommitReadPort.out-port.js';
import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';

export interface PinnedCommitReadAdapterOptions {
  readonly executor: CommandExecutorPort;
}

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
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
  { kind: 'object', exact: true, fields: { type: { kind: 'enum', values: ['blob', 'tree'] } } },
  { isProxy: types.isProxy },
);

const SIZE_OUTPUT = createCodec(
  'pinned-commit-object-size',
  { kind: 'object', exact: true, fields: { size: { kind: 'string', maxLength: 16, pattern: '^[0-9]+$' } } },
  { isProxy: types.isProxy },
);

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

function isReadableRequest(request: PinnedCommitReadRequest): boolean {
  const { commit, path } = request;
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit) || typeof path !== 'string') {
    return false;
  }
  return path.length > 0 && !path.startsWith('/') && !path.includes('..') && !hasControlCharacter(path);
}

function succeeded(run: CommandRunResult): boolean {
  return run.error === undefined && run.exitCode === 0;
}

export class PinnedCommitReadAdapter implements PinnedCommitReadPort {
  private readonly executor: CommandExecutorPort;

  public constructor(options: PinnedCommitReadAdapterOptions) {
    this.executor = options.executor;
  }

  public async readKind(request: PinnedCommitReadRequest): Promise<PinnedPathKind> {
    if (!isReadableRequest(request)) {
      return 'unreadable';
    }
    const run = await this.runGit(request, ['-t']);
    if (run === null) {
      return 'unreadable';
    }
    // `cat-file -t` exits 128 when the object does not exist.
    if (run.error === undefined && run.exitCode === 128) {
      return 'absent';
    }
    if (!succeeded(run)) {
      return 'unreadable';
    }
    const decoded = TYPE_OUTPUT.decode({ type: run.stdout.trim() });
    return decoded.ok ? decoded.value.type : 'unreadable';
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
    const content = await this.runGit(request, ['blob'], MAX_BLOB_BYTES + 1024);
    if (content === null || !succeeded(content)) {
      return { status: 'unreadable' };
    }
    return { status: 'read', text: content.stdout };
  }

  private async readSize(request: PinnedCommitReadRequest): Promise<number | null> {
    const run = await this.runGit(request, ['-s']);
    if (run === null || !succeeded(run)) {
      return null;
    }
    const decoded = SIZE_OUTPUT.decode({ size: run.stdout.trim() });
    return decoded.ok ? Number(decoded.value.size) : null;
  }

  /** Null when the executor itself failed to answer. */
  private async runGit(
    request: PinnedCommitReadRequest,
    mode: readonly string[],
    maxBufferBytes?: number,
  ): Promise<CommandRunResult | null> {
    const { repositoryPath, commit, path } = request;
    try {
      return await this.executor.run(
        [...GIT_ARGV_PREFIX, repositoryPath, 'cat-file', ...mode, `${commit}:${path}`],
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

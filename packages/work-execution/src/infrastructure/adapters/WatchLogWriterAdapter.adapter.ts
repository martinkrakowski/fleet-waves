/**
 * WatchLogWriterAdapter implements WatchLogWriterPort over files named
 * `<runId>.log` directly under `rootDir` (`<stateDir>/watch-logs`). The
 * directory is created with mode 0700 and each file with mode 0600. A root or a
 * file that is a link, of the wrong type, group- or world-writable, or owned by
 * another user is refused.
 *
 * A log is never cut back, because cutting could erase bytes that were already
 * read or acknowledged. A short write is refused and its bytes stay; the size of
 * the log then says where the piece goes on.
 *
 * A log has one writer: only the process that holds the conductor's driver lease
 * copies output, through one adapter and one call at a time. A second append to
 * a log whose append is still open is refused before it opens the file.
 */

import { constants as fsConstants, promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type {
  WatchLogAppendResult,
  WatchLogPiece,
  WatchLogRefusal,
  WatchLogRefusalReason,
  WatchLogRemoveResult,
  WatchLogSizeResult,
  WatchLogWriterPort,
} from '../../application/ports/out/WatchLogWriterPort.out-port.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';

const MAX_TEXT_CHARS = 262_144;
/** A UTF-16 unit takes at most three UTF-8 bytes. */
const MAX_PIECE_BYTES = MAX_TEXT_CHARS * 3;
const RUN_ID_CHARS = 30;
const APPEND_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_APPEND |
  fsConstants.O_CREAT |
  fsConstants.O_NOFOLLOW |
  fsConstants.O_NONBLOCK;

export type WatchLogOpen = (path: string, flags: number, mode: number) => Promise<FileHandle>;

export interface WatchLogWriterAdapterOptions {
  readonly rootDir: string;
  /** The user that must own the root and every log; the process user by default. */
  readonly uid?: number;
  readonly open?: WatchLogOpen;
}

function refusal(reason: WatchLogRefusalReason): WatchLogRefusal {
  return { outcome: 'refused', reason };
}

function errorCode(error: unknown): unknown {
  return (error as { readonly code?: unknown } | null)?.code;
}

/** Open errors that say the name is there but is not a plain file. */
function openRefusal(error: unknown): WatchLogRefusal {
  const code = errorCode(error);
  const unsafe = code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO';
  return refusal(unsafe ? 'unsafe-file' : 'io-error');
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length === RUN_ID_CHARS && LANE_RUN_ID_PATTERN.test(value);
}

/** The bytes of a piece; null when it is no piece or too long. */
function bytesOf(piece: unknown): Uint8Array | null {
  if (typeof piece === 'string') {
    return piece.length > MAX_TEXT_CHARS ? null : Buffer.from(piece, 'utf8');
  }
  return piece instanceof Uint8Array && piece.length <= MAX_PIECE_BYTES ? piece : null;
}

function isGroupOrWorldWritable(stat: Stats): boolean {
  return (stat.mode & 0o022) !== 0;
}

type Found = Stats | 'absent' | 'io-error';

async function lstatOf(path: string): Promise<Found> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'absent' : 'io-error';
  }
}

export class WatchLogWriterAdapter implements WatchLogWriterPort {
  private readonly rootDir: string | null;
  private readonly uid: number | undefined;
  private readonly open: WatchLogOpen;
  /** The runs whose append has not settled. */
  private readonly appending = new Set<string>();

  constructor(options: WatchLogWriterAdapterOptions) {
    // `resolve` drops a trailing separator, which would make lstat follow a link.
    this.rootDir = isAbsolute(options.rootDir) ? resolve(options.rootDir) : null;
    this.uid = options.uid ?? process.getuid?.();
    this.open = options.open ?? ((path, flags, mode) => fs.open(path, flags, mode));
  }

  async append(runId: string, piece: WatchLogPiece): Promise<WatchLogAppendResult> {
    if (!isRunId(runId)) return refusal('invalid-run-id');
    const bytes = bytesOf(piece);
    if (bytes === null) return refusal('invalid-text');
    if (this.appending.has(runId)) return refusal('io-error');
    this.appending.add(runId);
    try {
      const root = await this.makeRoot();
      if (root.outcome === 'refused') return root;
      return await this.appendTo(join(root.path, `${runId}.log`), bytes);
    } catch (error) {
      return openRefusal(error);
    } finally {
      this.appending.delete(runId);
    }
  }

  async size(runId: string): Promise<WatchLogSizeResult> {
    const found = await this.findLog(runId);
    return found.outcome === 'found' ? { outcome: 'ok', size: found.size } : found;
  }

  async removeForRun(runId: string): Promise<WatchLogRemoveResult> {
    const found = await this.findLog(runId);
    if (found.outcome !== 'found') return found;
    try {
      await fs.unlink(found.path);
      return { outcome: 'removed' };
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? { outcome: 'absent' } : refusal('io-error');
    }
  }

  private async appendTo(path: string, bytes: Uint8Array): Promise<WatchLogAppendResult> {
    const handle = await this.open(path, APPEND_FLAGS, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== this.uid || isGroupOrWorldWritable(stat)) {
        return refusal('unsafe-file');
      }
      const { bytesWritten } = await handle.write(bytes);
      return bytesWritten === bytes.length
        ? { outcome: 'appended', bytes: bytesWritten }
        : refusal('short-write');
    } finally {
      await handle.close();
    }
  }

  private async checkRoot(): Promise<
    { readonly outcome: 'ok'; readonly path: string } | { readonly outcome: 'absent' } | WatchLogRefusal
  > {
    if (this.rootDir === null) return refusal('unsafe-root');
    const stat = await lstatOf(this.rootDir);
    if (stat === 'absent') return { outcome: 'absent' };
    if (stat === 'io-error') return refusal('io-error');
    if (!stat.isDirectory() || stat.uid !== this.uid || isGroupOrWorldWritable(stat)) {
      return refusal('unsafe-root');
    }
    return { outcome: 'ok', path: this.rootDir };
  }

  private async makeRoot(): Promise<{ readonly outcome: 'ok'; readonly path: string } | WatchLogRefusal> {
    const before = await this.checkRoot();
    if (before.outcome !== 'absent') return before;
    try {
      await fs.mkdir(this.rootDir as string, { recursive: true, mode: 0o700 });
    } catch {
      return refusal('io-error');
    }
    const after = await this.checkRoot();
    return after.outcome === 'absent' ? refusal('io-error') : after;
  }

  private async findLog(
    runId: string,
  ): Promise<
    | { readonly outcome: 'found'; readonly path: string; readonly size: number }
    | { readonly outcome: 'absent' }
    | WatchLogRefusal
  > {
    if (!isRunId(runId)) return refusal('invalid-run-id');
    const root = await this.checkRoot();
    if (root.outcome !== 'ok') return root;
    const path = join(root.path, `${runId}.log`);
    const stat = await lstatOf(path);
    if (stat === 'absent') return { outcome: 'absent' };
    if (stat === 'io-error') return refusal('io-error');
    if (!stat.isFile() || stat.uid !== this.uid || isGroupOrWorldWritable(stat)) {
      return refusal('unsafe-file');
    }
    return { outcome: 'found', path, size: stat.size };
  }
}

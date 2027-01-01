/**
 * WatchLogWriterAdapter implements WatchLogWriterPort over files named
 * `<runId>.log` directly under `rootDir` (`<stateDir>/watch-logs`). The
 * directory is created with mode 0700 and each file with mode 0600. A root or a
 * file that is a link, of the wrong type, group- or world-writable, or owned by
 * another user is refused.
 *
 * The appends of one log are one after the other, so a cut back never overlaps
 * another append. A cut back removes only the bytes of the append that made it,
 * and only while the log still ends with those bytes: the bytes another append
 * acknowledged are never erased.
 *
 * A cut back that is not made leaves the bytes of the append in the log. Those
 * bytes are then reported as written, with the count of bytes that are really in
 * the log: the count the caller holds covers every byte of the log, so the piece
 * is never written a second time and the log never grows past that count.
 */

import { constants as fsConstants, promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type {
  WatchLogAppendResult,
  WatchLogRefusal,
  WatchLogRefusalReason,
  WatchLogRemoveResult,
  WatchLogSizeResult,
  WatchLogWriterPort,
} from '../../application/ports/out/WatchLogWriterPort.out-port.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';

const MAX_TEXT_CHARS = 262_144;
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
  /** The appends of one log, one after the other. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(options: WatchLogWriterAdapterOptions) {
    // `resolve` drops a trailing separator, which would make lstat follow a link.
    this.rootDir = isAbsolute(options.rootDir) ? resolve(options.rootDir) : null;
    this.uid = options.uid ?? process.getuid?.();
    this.open = options.open ?? ((path, flags, mode) => fs.open(path, flags, mode));
  }

  async append(runId: string, appendText: string): Promise<WatchLogAppendResult> {
    if (!isRunId(runId)) return refusal('invalid-run-id');
    if (typeof appendText !== 'string' || appendText.length > MAX_TEXT_CHARS) {
      return refusal('invalid-text');
    }
    const root = await this.makeRoot();
    if (root.outcome === 'refused') return root;
    try {
      return await this.appendTo(join(root.path, `${runId}.log`), Buffer.from(appendText, 'utf8'));
    } catch (error) {
      return openRefusal(error);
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

  private async appendTo(path: string, bytes: Buffer): Promise<WatchLogAppendResult> {
    return this.serialised(path, async () => {
      const handle = await this.open(path, APPEND_FLAGS, 0o600);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== this.uid || isGroupOrWorldWritable(stat)) {
          return refusal('unsafe-file');
        }
        const { bytesWritten } = await handle.write(bytes);
        if (bytesWritten === bytes.length) {
          return { outcome: 'appended', bytes: bytesWritten };
        }
        if (bytesWritten === 0) {
          // Nothing was written: the log is as it was before the call.
          return refusal('short-write');
        }
        if (await this.cutBack(handle, stat.size, bytesWritten)) {
          // The bytes of this call are cut back: the log is as it was before the call.
          return refusal('short-write');
        }
        // The cut back failed: the bytes of this call stay in the log. They are
        // reported as written, with the count of bytes that are really in the log,
        // so the caller's count covers them: the piece is never written a second
        // time and the log never grows past the count the caller holds.
        return { outcome: 'appended', bytes: bytesWritten };
      } finally {
        await handle.close();
      }
    });
  }

  /**
   * Runs `work` after every earlier append to the same log has settled. The
   * appends of one log are one after the other, so a cut back never overlaps
   * another append and can never erase bytes that append acknowledged.
   */
  private async serialised<T>(path: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(path) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(path, settled);
    try {
      return await run;
    } finally {
      if (this.chains.get(path) === settled) {
        this.chains.delete(path);
      }
    }
  }

  /**
   * Cuts the bytes of one append back from the end of the log, so the log is as
   * it was before the call. The cut is made only while the log still ends with
   * those bytes: the bytes another append acknowledged are never erased. False
   * when the cut was not made.
   */
  private async cutBack(handle: FileHandle, before: number, written: number): Promise<boolean> {
    try {
      const now = await handle.stat();
      if (now.size !== before + written) {
        return false;
      }
      await handle.truncate(before);
      return true;
    } catch {
      return false;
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

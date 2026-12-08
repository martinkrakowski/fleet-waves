/**
 * One physical JSONL journal segment: append one line, read complete lines, drop a torn tail and
 * sync a directory. `readSegment` covers a single segment only; a reader that returns entries for
 * an attempt must merge every sealed segment and the active segment before returning. Every
 * function fails closed with a `JournalSegmentError`. Appends and truncation are meant to run under
 * the caller's lock. Manifest updates must not use `writeJsonAtomically`: they write a same-directory
 * temp file, sync it, rename it over the manifest and `fsyncDirectory` before the lock is released.
 *
 * Paths are opened with `O_NOFOLLOW | O_NONBLOCK` and checked on the handle, so a symlinked or
 * non-regular final component is refused without hanging. `O_NOFOLLOW` covers only the last
 * component, so every function also lstat-checks each ancestor directory and refuses a symlink
 * (`fsyncDirectory` checks the directory itself too). That check and the open are two steps: it
 * closes a standing symlink, not a swap racing the open, which the caller's lock and the owner-only
 * state directory are relied on to exclude.
 */

import { constants as fsConstants, promises as fsPromises } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export type JournalSegmentErrorCode =
  | 'invalid-entry'
  | 'symlink'
  | 'non-regular-file'
  | 'short-write'
  | 'invalid-offset'
  | 'record-too-large'
  | 'malformed-json'
  | 'io-error';

export class JournalSegmentError extends Error {
  readonly code: JournalSegmentErrorCode;
  readonly path?: string;

  constructor(code: JournalSegmentErrorCode, options: { path?: string; message?: string; cause?: unknown } = {}) {
    super(options.message ?? `journal segment refused: ${code}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'JournalSegmentError';
    this.code = code;
    if (options.path !== undefined) {
      this.path = options.path;
    }
  }
}

export interface JournalSegmentFs {
  readonly open: (path: string, flags: number, mode?: number) => Promise<FileHandle>;
  readonly lstat: (path: string) => Promise<{ isSymbolicLink(): boolean }>;
  readonly constants: Pick<
    typeof fsConstants,
    'O_RDONLY' | 'O_WRONLY' | 'O_RDWR' | 'O_APPEND' | 'O_CREAT' | 'O_NOFOLLOW' | 'O_NONBLOCK'
  >;
}

export interface JournalSegmentOptions {
  readonly fs?: JournalSegmentFs;
}

export interface SegmentRead {
  readonly entries: unknown[];
  /** The file offset immediately after the last complete line read (`fromByte` when none). */
  readonly scannedBytes: number;
  /** The unterminated bytes after `scannedBytes`. */
  readonly tornTailBytes: number;
  /** The byte length of each complete line, including its trailing line feed, in entry order. */
  readonly lineByteLengths: readonly number[];
}

const DEFAULT_FS: JournalSegmentFs = {
  open: (path, flags, mode) => fsPromises.open(path, flags, mode),
  lstat: (path) => fsPromises.lstat(path),
  constants: fsConstants,
};

const LINE_FEED = 0x0a;
const SEGMENT_MODE = 0o600;
const READ_CHUNK_BYTES = 65_536;

/**
 * The most bytes one journal record, including its line feed, may occupy. It bounds both
 * `appendLine` (a larger record is refused before anything is opened) and `readSegmentRange`.
 */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function ioFailure(error: unknown, path: string): JournalSegmentError {
  if (error instanceof JournalSegmentError) {
    return error;
  }
  const code = errorCode(error);
  if (code === 'ELOOP') {
    return new JournalSegmentError('symlink', { path, cause: error });
  }
  if (code === 'ENXIO') {
    return new JournalSegmentError('non-regular-file', { path, cause: error });
  }
  return new JournalSegmentError('io-error', { path, cause: error });
}

async function assertNoSymlinkAncestors(fs: JournalSegmentFs, target: string, includeTarget: boolean): Promise<void> {
  if (target.split(/[\\/]/u).includes('..')) {
    throw new JournalSegmentError('io-error', { path: target, message: 'journal segment path may not contain ..' });
  }
  const absolute = resolve(target);
  const parts = absolute.split(sep).filter((part) => part.length > 0);
  const last = includeTarget ? parts.length : parts.length - 1;
  let current: string = sep;
  for (let index = 0; index < last; index += 1) {
    current = current === sep ? `${sep}${parts[index]}` : `${current}${sep}${parts[index]}`;
    let isLink: boolean;
    try {
      isLink = (await fs.lstat(current)).isSymbolicLink();
    } catch (error: unknown) {
      throw ioFailure(error, target);
    }
    if (isLink) {
      throw new JournalSegmentError('symlink', { path: target });
    }
  }
}

async function withHandle<T>(
  fs: JournalSegmentFs,
  path: string,
  flags: number,
  mode: number | undefined,
  includeTargetInSymlinkCheck: boolean,
  body: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  await assertNoSymlinkAncestors(fs, path, includeTargetInSymlinkCheck);
  let handle: FileHandle;
  try {
    handle = await fs.open(path, flags, mode);
  } catch (error: unknown) {
    throw ioFailure(error, path);
  }
  try {
    return await body(handle);
  } catch (error: unknown) {
    throw ioFailure(error, path);
  } finally {
    await handle.close();
  }
}

async function byteAt(handle: FileHandle, position: number): Promise<number | null> {
  const buffer = Buffer.alloc(1);
  const { bytesRead } = await handle.read(buffer, 0, 1, position);
  return bytesRead === 1 ? buffer[0] : null;
}

function serializeEntry(entryObject: unknown, path: string): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(entryObject);
  } catch (error: unknown) {
    throw new JournalSegmentError('invalid-entry', { path, cause: error });
  }
  if (typeof serialized !== 'string' || serialized.includes('\n') || serialized.includes('\r')) {
    throw new JournalSegmentError('invalid-entry', { path });
  }
  return serialized;
}

/**
 * Append one entry as one line and `datasync` once. Under the caller's lock. A segment whose last
 * byte is not a line feed holds a torn tail and is refused unmodified (`malformed-json`): recover
 * it with `truncateTornTail` first, or the new line would terminate the fragment into corruption.
 * The handle is opened read-write, with `O_APPEND`, only so that trailing byte can be read.
 */
export async function appendLine(path: string, entryObject: unknown, options?: JournalSegmentOptions): Promise<void> {
  const fs = options?.fs ?? DEFAULT_FS;
  const payload = Buffer.from(`${serializeEntry(entryObject, path)}\n`, 'utf8');
  if (payload.length > MAX_RECORD_BYTES) {
    throw new JournalSegmentError('record-too-large', {
      path,
      message: `journal segment record of ${payload.length} bytes exceeds the ${MAX_RECORD_BYTES} byte record limit`,
    });
  }
  const flags =
    fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  await withHandle(fs, path, flags, SEGMENT_MODE, false, async (handle) => {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new JournalSegmentError('non-regular-file', { path });
    }
    const originalSize = stat.size;
    if (originalSize > 0 && (await byteAt(handle, originalSize - 1)) !== LINE_FEED) {
      throw new JournalSegmentError('malformed-json', {
        path,
        message: 'journal segment ends in an unterminated fragment; truncate the torn tail first',
      });
    }
    await handle.chmod(SEGMENT_MODE);
    const { bytesWritten } = await handle.write(payload, 0, payload.length);
    if (bytesWritten !== payload.length) {
      await handle.truncate(originalSize);
      await handle.datasync();
      throw new JournalSegmentError('short-write', { path });
    }
    await handle.datasync();
  });
}

/**
 * Read the complete lines of one physical segment from a line boundary. An unterminated final
 * fragment is not an entry: it is reported in `tornTailBytes`. A terminated line that is not valid
 * UTF-8 or JSON refuses the whole read.
 */
export async function readSegment(path: string, fromByte = 0, options?: JournalSegmentOptions): Promise<SegmentRead> {
  if (!Number.isSafeInteger(fromByte) || fromByte < 0) {
    throw new JournalSegmentError('invalid-offset', { path });
  }
  const fs = options?.fs ?? DEFAULT_FS;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  return withHandle(fs, path, flags, undefined, false, async (handle) => {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new JournalSegmentError('non-regular-file', { path });
    }
    if (fromByte > stat.size) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    if (fromByte > 0 && (await byteAt(handle, fromByte - 1)) !== LINE_FEED) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    const chunks: Buffer[] = [];
    let position = fromByte;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    const bytes = Buffer.concat(chunks);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const entries: unknown[] = [];
    const lineByteLengths: number[] = [];
    let lineStart = 0;
    for (let index = bytes.indexOf(LINE_FEED); index !== -1; index = bytes.indexOf(LINE_FEED, lineStart)) {
      const line = bytes.subarray(lineStart, index);
      try {
        entries.push(JSON.parse(decoder.decode(line)));
      } catch (error: unknown) {
        throw new JournalSegmentError('malformed-json', { path, cause: error });
      }
      lineByteLengths.push(index + 1 - lineStart);
      lineStart = index + 1;
    }
    return { entries, scannedBytes: fromByte + lineStart, tornTailBytes: bytes.length - lineStart, lineByteLengths };
  });
}

/**
 * Read exactly one complete line, `[offset, offset + length)`, as listed by a segment index. The
 * range must start on a line boundary, end with a line feed and hold no other line feed; only
 * those `length` bytes are read, never the whole segment. `length` above `MAX_RECORD_BYTES` is
 * refused (`record-too-large`) before any buffer is allocated, whatever the file size claims.
 */
export async function readSegmentRange(
  path: string,
  offset: number,
  length: number,
  options?: JournalSegmentOptions,
): Promise<unknown> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
    throw new JournalSegmentError('invalid-offset', { path });
  }
  if (length > MAX_RECORD_BYTES) {
    throw new JournalSegmentError('record-too-large', {
      path,
      message: `journal segment range of ${length} bytes exceeds the ${MAX_RECORD_BYTES} byte record limit`,
    });
  }
  const fs = options?.fs ?? DEFAULT_FS;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  return withHandle(fs, path, flags, undefined, false, async (handle) => {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new JournalSegmentError('non-regular-file', { path });
    }
    if (offset + length > stat.size) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    if (offset > 0 && (await byteAt(handle, offset - 1)) !== LINE_FEED) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled);
      if (bytesRead === 0) {
        throw new JournalSegmentError('io-error', { path, message: 'journal segment range was cut short' });
      }
      filled += bytesRead;
    }
    if (bytes[length - 1] !== LINE_FEED || bytes.subarray(0, length - 1).includes(LINE_FEED)) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length - 1)));
    } catch (error: unknown) {
      throw new JournalSegmentError('malformed-json', { path, cause: error });
    }
  });
}

function isPlainFileName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

/**
 * Materialize index ranges, in input order, from the segments in `journalDir`. Every range is
 * validated before the first read, so a bad segment name refuses the whole call. Each range is
 * read with `readSegmentRange`, so every refusal there applies per range.
 */
export async function readSegmentRanges(
  journalDir: string,
  ranges: readonly { readonly segment: string; readonly offset: number; readonly length: number }[],
  options?: JournalSegmentOptions,
): Promise<unknown[]> {
  const planned = ranges.map((range) => {
    // Snapshot once: the validated name is the name that is read, never a re-read of the range.
    const { segment, offset, length } = range;
    if (typeof segment !== 'string' || !isPlainFileName(segment)) {
      throw new JournalSegmentError('io-error', {
        path: journalDir,
        message: 'journal segment range does not name a plain file',
      });
    }
    return { path: join(journalDir, segment), offset, length };
  });
  const records: unknown[] = [];
  for (const { path, offset, length } of planned) {
    records.push(await readSegmentRange(path, offset, length, options));
  }
  return records;
}

/**
 * Cut a segment back to `validBytes`, the `scannedBytes` of a `readSegment`, and sync it. Only under
 * the caller's lock. The offset must lie on a line boundary: a mid-line offset would destroy a
 * valid entry and is refused without touching the file.
 */
export async function truncateTornTail(path: string, validBytes: number, options?: JournalSegmentOptions): Promise<void> {
  if (!Number.isSafeInteger(validBytes) || validBytes < 0) {
    throw new JournalSegmentError('invalid-offset', { path });
  }
  const fs = options?.fs ?? DEFAULT_FS;
  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  await withHandle(fs, path, flags, undefined, false, async (handle) => {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new JournalSegmentError('non-regular-file', { path });
    }
    if (validBytes > stat.size) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    if (validBytes > 0 && validBytes < stat.size && (await byteAt(handle, validBytes - 1)) !== LINE_FEED) {
      throw new JournalSegmentError('invalid-offset', { path });
    }
    await handle.truncate(validBytes);
    await handle.sync();
  });
}

/** Sync a directory so a rename or create inside it is durable. */
export async function fsyncDirectory(dirPath: string, options?: JournalSegmentOptions): Promise<void> {
  const fs = options?.fs ?? DEFAULT_FS;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  await withHandle(fs, dirPath, flags, undefined, true, async (handle) => {
    const stat = await handle.stat();
    if (!stat.isDirectory()) {
      throw new JournalSegmentError('non-regular-file', { path: dirPath });
    }
    await handle.sync();
  });
}

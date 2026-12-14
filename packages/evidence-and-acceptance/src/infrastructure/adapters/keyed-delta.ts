/**
 * The pending delta of a keyed record store: `<store>.delta`, a JSON Lines file beside the snapshot array.
 * Line one is a header binding the delta to the exact snapshot it extends (the file's inode, size and
 * modification time); every further line is one complete, validated record. A later line for the same id
 * replaces an earlier one, and any delta line replaces the snapshot's record of that id. The snapshot stays
 * authoritative and keeps the array format older builds read; compaction writes the merged records as that
 * array (atomically) and then removes the delta.
 *
 * Reading classifies a (delta, snapshot) pair, never a guess:
 *  - `applied`: the snapshot is the one the header names, so the delta overlays it;
 *  - `consumed`: the snapshot is another file but already holds every delta record exactly (a compaction
 *    landed between the rename and the unlink), so the delta adds nothing;
 *  - `mismatch`: neither; the caller retries and then fails closed.
 * One trailing unterminated line is a torn append that was never acknowledged and is ignored.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';

import { StateFileUnreadableReadOnlyError } from './file-store.js';

export const KEYED_DELTA_SUFFIX = '.delta';
/** Compaction folds the delta once it holds this many lines. */
export const KEYED_DELTA_COMPACT_RECORDS = 512;
/** ...or this many bytes. */
export const KEYED_DELTA_COMPACT_BYTES = 4 * 1024 * 1024;
/** A delta beyond this is unreadable; compaction keeps it far below. */
export const KEYED_DELTA_MAX_BYTES = 32 * 1024 * 1024;
const DELTA_MAX_LINE_BYTES = 1024 * 1024;
const DELTA_VERSION = 1;

/** The identity of a snapshot file as the header records it; `null` when the snapshot does not exist. */
export interface KeyedSnapshotIdentity {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface KeyedDeltaHeader {
  readonly base: KeyedSnapshotIdentity | null;
}

export interface KeyedDeltaRead<R> {
  readonly header: KeyedDeltaHeader;
  readonly records: readonly R[];
  /** Byte offset just past the last newline: where the next line starts. */
  readonly offset: number;
  readonly size: number;
}

export type KeyedDeltaRelation = 'applied' | 'consumed' | 'mismatch';

export function keyedDeltaPath(target: string): string {
  return `${target}${KEYED_DELTA_SUFFIX}`;
}

export function sameSnapshotIdentity(a: KeyedSnapshotIdentity | null, b: KeyedSnapshotIdentity | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function encodeKeyedDeltaHeader(header: KeyedDeltaHeader): string {
  return `${JSON.stringify({ deltaVersion: DELTA_VERSION, base: header.base })}\n`;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseHeader(line: string): KeyedDeltaHeader | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'base' || keys[1] !== 'deltaVersion' || record['deltaVersion'] !== DELTA_VERSION) {
    return null;
  }
  const base = record['base'];
  if (base === null) {
    return { base: null };
  }
  if (typeof base !== 'object' || Array.isArray(base)) {
    return null;
  }
  const identity = base as Record<string, unknown>;
  const ino = identity['ino'];
  const size = identity['size'];
  const mtimeMs = identity['mtimeMs'];
  if (Object.keys(identity).length !== 3 || !isNonNegativeNumber(ino) || !isNonNegativeNumber(size) || !isNonNegativeNumber(mtimeMs)) {
    return null;
  }
  return { base: { ino, size, mtimeMs } };
}

/** Pure: parse delta bytes. Throws the store's refusal errors; never returns a partial list. */
export function parseKeyedDeltaBytes<R>(
  deltaPath: string,
  bytes: Buffer,
  parseRecord: (raw: unknown) => R | undefined,
): KeyedDeltaRead<R> | null {
  const lastNewline = bytes.lastIndexOf(0x0a);
  const offset = lastNewline + 1;
  if (offset === 0) {
    // No complete header line: a creation torn before its first fsync, never acknowledged. It holds nothing.
    return null;
  }
  const lines = bytes.subarray(0, offset - 1).toString('utf8').split('\n');
  const header = parseHeader(lines[0] ?? '');
  if (header === null) {
    throw new StateFileUnreadableReadOnlyError(deltaPath, 'the delta header is not valid');
  }
  const records: R[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (Buffer.byteLength(line, 'utf8') > DELTA_MAX_LINE_BYTES) {
      throw new StateFileUnreadableReadOnlyError(deltaPath, `delta line ${index} is over the line bound`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      throw new StateFileUnreadableReadOnlyError(deltaPath, `delta line ${index} is not valid JSON`);
    }
    const record = parseRecord(raw);
    if (record === undefined) {
      throw new StateFileUnreadableReadOnlyError(deltaPath, `delta line ${index} failed validation`);
    }
    records.push(record);
  }
  return { header, records, offset, size: bytes.length };
}

/** Reads the delta without following a symlink; null when absent. Bounded; never writes. */
export async function readKeyedDelta<R>(
  target: string,
  parseRecord: (raw: unknown) => R | undefined,
): Promise<KeyedDeltaRead<R> | null> {
  const deltaPath = keyedDeltaPath(target);
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(deltaPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') {
      return null;
    }
    throw new StateFileUnreadableReadOnlyError(deltaPath, 'the delta cannot be opened (not a plain file)');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new StateFileUnreadableReadOnlyError(deltaPath, 'the delta is not a regular file');
    }
    if (stat.size > KEYED_DELTA_MAX_BYTES) {
      throw new StateFileUnreadableReadOnlyError(deltaPath, 'the delta is over the size bound');
    }
    const buffer = Buffer.alloc(stat.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return parseKeyedDeltaBytes(deltaPath, buffer.subarray(0, filled), parseRecord);
  } finally {
    await handle.close();
  }
}

/**
 * Pure: how a delta relates to the snapshot it was read against. `isFolded` says whether the snapshot
 * already holds a delta record exactly (never merely "a later revision": a snapshot another writer rewrote
 * must read as a mismatch, and the delta is kept).
 */
export function relateKeyedDelta<R>(
  snapshotIdentity: KeyedSnapshotIdentity | null,
  delta: KeyedDeltaRead<R>,
  isFolded: (record: R) => boolean,
): KeyedDeltaRelation {
  if (sameSnapshotIdentity(snapshotIdentity, delta.header.base)) {
    return 'applied';
  }
  return delta.records.every(isFolded) ? 'consumed' : 'mismatch';
}

/** Writes every byte or throws; a short write is never reported as success. */
async function writeAll(handle: Awaited<ReturnType<typeof fs.open>>, bytes: Buffer): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
    if (bytesWritten <= 0) {
      throw new Error('short write to the keyed delta');
    }
    written += bytesWritten;
  }
}

async function syncDirectoryOf(filePath: string): Promise<void> {
  const dir = await fs.open(filePath.slice(0, filePath.lastIndexOf('/')) || '/', fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/**
 * Appends one complete line durably. The caller holds the store lock. `existing` is the delta as just read
 * (null when absent): a torn trailing fragment is cut back to the last newline first. `snapshotIdentity` is
 * the identity of the snapshot the merged view was read against; it is only used to start a new delta.
 */
export async function appendKeyedDeltaLine(
  target: string,
  existing: KeyedDeltaRead<unknown> | null,
  snapshotIdentity: KeyedSnapshotIdentity | null,
  recordLine: string,
): Promise<number> {
  const deltaPath = keyedDeltaPath(target);
  const line = `${recordLine}\n`;
  if (Buffer.byteLength(line, 'utf8') > DELTA_MAX_LINE_BYTES) {
    throw new Error('record is over the keyed delta line bound');
  }
  if (existing === null) {
    // An absent delta, or a creation torn before its header completed (read as absent): start clean.
    await fs.rm(deltaPath, { force: true });
    let createdBytes = 0;
    const handle = await fs.open(
      deltaPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    let created = false;
    try {
      const bytes = Buffer.from(encodeKeyedDeltaHeader({ base: snapshotIdentity }) + line, 'utf8');
      await writeAll(handle, bytes);
      await handle.sync();
      createdBytes = bytes.length;
      created = true;
    } finally {
      await handle.close().catch(() => undefined);
      if (!created) {
        // A partial creation is cut away: the record was never acknowledged and nothing may read it later.
        await fs.rm(deltaPath, { force: true }).catch(() => undefined);
      }
    }
    await syncDirectoryOf(deltaPath);
    return createdBytes;
  }
  const handle = await fs.open(deltaPath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW);
  try {
    if ((await handle.stat()).size > existing.offset) {
      await handle.truncate(existing.offset);
    }
    try {
      await writeAll(handle, Buffer.from(line, 'utf8'));
      await handle.sync();
    } catch (error: unknown) {
      // Cut a partial line back under the lock; the append is refused, never acknowledged.
      await handle.truncate(existing.offset).catch(() => undefined);
      throw error;
    }
  } finally {
    await handle.close();
  }
  return existing.offset + Buffer.byteLength(line, 'utf8');
}

/** Removes the delta (after a snapshot that holds its records was written); absent is fine. */
export async function removeKeyedDelta(target: string): Promise<void> {
  const deltaPath = keyedDeltaPath(target);
  try {
    await fs.unlink(deltaPath);
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') {
      throw error;
    }
    return;
  }
  await syncDirectoryOf(deltaPath);
}

/** True when the delta exists. Only ENOENT means absent; any other error is thrown (fail closed). */
export async function keyedDeltaExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(keyedDeltaPath(target));
    return true;
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** The bytes a record line occupies in the delta (the line plus its newline). */
export function keyedDeltaLineBytes(recordLine: string): number {
  return Buffer.byteLength(`${recordLine}\n`, 'utf8');
}

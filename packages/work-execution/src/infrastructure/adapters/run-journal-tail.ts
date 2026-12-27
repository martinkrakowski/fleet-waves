/**
 * The run journal's pending tail: `<journal>.tail`, a JSON Lines file beside the snapshot. Line one is a
 * header binding the tail to the snapshot it extends (entry count and last entry id); every further line is
 * one complete, validated entry. The snapshot stays authoritative; the tail is a pending suffix that
 * compaction folds into the snapshot (write the snapshot atomically, then remove the tail).
 *
 * Reading classifies a (tail, snapshot) pair, never a guess:
 *  - `applied`: the snapshot is exactly the header's base, so the tail's entries follow it;
 *  - `consumed`: the snapshot already holds every tail entry at the base offset (compaction landed between
 *    the unlink and this read), so the tail adds nothing;
 *  - `mismatch`: neither; the caller retries and then fails closed.
 * One trailing unterminated line is a torn append that was never acknowledged and is ignored.
 *
 * Every line is bounded: the file as a whole, and each line (header or entry) on its own bytes. A
 * line over the bound is refused before it is parsed.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import {
  StateFileUnknownVersionError,
  StateFileUnreadableReadOnlyError,
  type VersionedRecordParseResult,
} from './file-store.js';

export const RUN_JOURNAL_TAIL_SUFFIX = '.tail';
/** Compaction folds the tail once it holds this many entries. */
export const RUN_JOURNAL_TAIL_COMPACT_ENTRIES = 512;
/** ...or this many bytes. */
export const RUN_JOURNAL_TAIL_COMPACT_BYTES = 4 * 1024 * 1024;
/** A tail beyond this is unreadable; compaction keeps it far below. */
export const RUN_JOURNAL_TAIL_MAX_BYTES = 16 * 1024 * 1024;
/**
 * The bound of one tail line, header or entry. It is measured on the line's own bytes, without its
 * terminator: the writer and the reader take the same measure, so one exact-bound line is written
 * and read alike.
 */
export const RUN_JOURNAL_TAIL_MAX_LINE_BYTES = 64 * 1024;
const TAIL_VERSION = 1;

/**
 * The tail header's own schema. The header line is decoded once, here, at the boundary: the exact
 * three keys, the known version, a non-negative safe integer count and a bounded last entry id.
 * An unknown key, a reserved key, a missing field or a wrong type is refused by the schema.
 */
const TAIL_HEADER_CODEC = createCodec(
  'work-execution.run-journal-tail-header',
  {
    kind: 'object',
    exact: true,
    fields: {
      tailVersion: { kind: 'literal', value: TAIL_VERSION },
      baseCount: { kind: 'integer', min: 0 },
      baseLastEntryId: { kind: 'nullable', of: { kind: 'string', maxLength: 512 } },
    },
  },
  { isProxy: types.isProxy },
);

export interface RunJournalTailHeader {
  readonly baseCount: number;
  readonly baseLastEntryId: string | null;
}

export interface RunJournalTailRead {
  readonly header: RunJournalTailHeader;
  readonly records: readonly LaneRunJournalEntryRecord[];
  /** Byte offset just past the last newline: where the next line starts. */
  readonly offset: number;
  readonly size: number;
}

export type RunJournalTailRelation = 'applied' | 'consumed' | 'mismatch';

export function runJournalTailPath(target: string): string {
  return `${target}${RUN_JOURNAL_TAIL_SUFFIX}`;
}

export function encodeRunJournalTailHeader(header: RunJournalTailHeader): string {
  return `${JSON.stringify({ tailVersion: TAIL_VERSION, baseCount: header.baseCount, baseLastEntryId: header.baseLastEntryId })}\n`;
}

/**
 * The header line, decoded through the tail header's schema. Null when the line is not a valid
 * header: malformed JSON, a missing or mistyped field, an unknown or reserved key, a version this
 * build does not know, or a base that disagrees with itself (an empty base has no last entry id, a
 * non-empty one names it).
 */
function parseHeader(line: string): RunJournalTailHeader | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  const decoded = TAIL_HEADER_CODEC.decode(raw);
  if (!decoded.ok) {
    return null;
  }
  const { baseCount, baseLastEntryId } = decoded.value;
  if ((baseCount === 0) !== (baseLastEntryId === null)) {
    return null;
  }
  if (baseLastEntryId !== null && baseLastEntryId.length === 0) {
    return null;
  }
  return { baseCount, baseLastEntryId };
}

/** Pure: parse tail bytes. Throws the store's refusal errors; never returns a partial list. */
export function parseRunJournalTailBytes(
  tailPath: string,
  bytes: Buffer,
  parseRecord: (raw: unknown) => VersionedRecordParseResult<LaneRunJournalEntryRecord>,
): RunJournalTailRead | null {
  if (bytes.length > RUN_JOURNAL_TAIL_MAX_BYTES) {
    throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail is over the size bound');
  }
  const lastNewline = bytes.lastIndexOf(0x0a);
  const offset = lastNewline + 1;
  if (offset === 0) {
    // No complete header line: a creation torn before its first fsync, never acknowledged. It holds nothing.
    return null;
  }
  const lines = bytes.subarray(0, offset - 1).toString('utf8').split('\n');
  const headerLine = lines[0] ?? '';
  // The header line is bounded before it is parsed: an over-long line is refused unread, never decoded.
  if (Buffer.byteLength(headerLine, 'utf8') > RUN_JOURNAL_TAIL_MAX_LINE_BYTES) {
    throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail header is over the line bound');
  }
  const header = parseHeader(headerLine);
  if (header === null) {
    throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail header is not valid');
  }
  const records: LaneRunJournalEntryRecord[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (Buffer.byteLength(line, 'utf8') > RUN_JOURNAL_TAIL_MAX_LINE_BYTES) {
      throw new StateFileUnreadableReadOnlyError(tailPath, `tail line ${index} is over the line bound`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      throw new StateFileUnreadableReadOnlyError(tailPath, `tail line ${index} is not valid JSON`);
    }
    const checked = parseRecord(raw);
    if (checked.status === 'unknown-version') {
      throw new StateFileUnknownVersionError(tailPath, header.baseCount + index - 1);
    }
    if (checked.status === 'invalid') {
      throw new StateFileUnreadableReadOnlyError(tailPath, `tail line ${index} failed validation`);
    }
    records.push(checked.record);
  }
  return { header, records, offset, size: bytes.length };
}

/** Reads the tail without following a symlink; null when absent. Bounded; never writes. */
export async function readRunJournalTail(
  target: string,
  parseRecord: (raw: unknown) => VersionedRecordParseResult<LaneRunJournalEntryRecord>,
): Promise<RunJournalTailRead | null> {
  const tailPath = runJournalTailPath(target);
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      tailPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error: unknown) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail cannot be opened (not a plain file)');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail is not a regular file');
    }
    if (stat.size > RUN_JOURNAL_TAIL_MAX_BYTES) {
      throw new StateFileUnreadableReadOnlyError(tailPath, 'the tail is over the size bound');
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
    return parseRunJournalTailBytes(tailPath, buffer.subarray(0, filled), parseRecord);
  } finally {
    await handle.close();
  }
}

/** Pure: how a tail relates to the snapshot it was read against. */
export function relateRunJournalTail(
  snapshot: readonly LaneRunJournalEntryRecord[],
  tail: RunJournalTailRead,
): RunJournalTailRelation {
  const { baseCount, baseLastEntryId } = tail.header;
  const baseMatches = baseCount === 0 || snapshot[baseCount - 1]?.entryId === baseLastEntryId;
  if (snapshot.length < baseCount || !baseMatches) {
    return 'mismatch';
  }
  if (snapshot.length === baseCount) {
    return 'applied';
  }
  // The snapshot is longer than the base: only a completed compaction explains it.
  if (snapshot.length < baseCount + tail.records.length) {
    return 'mismatch';
  }
  for (let index = 0; index < tail.records.length; index += 1) {
    if (snapshot[baseCount + index]?.entryId !== tail.records[index]?.entryId) {
      return 'mismatch';
    }
  }
  return 'consumed';
}

export function runJournalTailHeaderFor(snapshot: readonly LaneRunJournalEntryRecord[]): RunJournalTailHeader {
  const last = snapshot[snapshot.length - 1];
  return { baseCount: snapshot.length, baseLastEntryId: last === undefined ? null : last.entryId };
}

/** Writes every byte or throws; a short write is never reported as success. */
async function writeAll(handle: Awaited<ReturnType<typeof fs.open>>, bytes: Buffer): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
    if (bytesWritten <= 0) {
      throw new Error('short write to the run journal tail');
    }
    written += bytesWritten;
  }
}

async function syncDirectoryOf(filePath: string): Promise<void> {
  const dir = await fs.open(dirname(filePath), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/**
 * Appends one complete line durably. Caller holds the journal lock. `existing` is the tail as just read
 * (null when absent): a torn trailing fragment is cut back to the last newline first.
 */
export async function appendRunJournalTailLine(
  target: string,
  existing: RunJournalTailRead | null,
  snapshot: readonly LaneRunJournalEntryRecord[],
  entryLine: string,
): Promise<void> {
  const tailPath = runJournalTailPath(target);
  // The bound is the entry line's own bytes, without its terminator: the same measure the reader
  // takes, so an exact-bound line is written and read alike.
  if (Buffer.byteLength(entryLine, 'utf8') > RUN_JOURNAL_TAIL_MAX_LINE_BYTES) {
    throw new Error('run journal entry is over the tail line bound');
  }
  const line = `${entryLine}\n`;
  if (existing === null) {
    // An absent tail, or a creation torn before its header completed (read as absent): start clean.
    await fs.rm(tailPath, { force: true });
    const handle = await fs.open(
      tailPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      await writeAll(handle, Buffer.from(encodeRunJournalTailHeader(runJournalTailHeaderFor(snapshot)) + line, 'utf8'));
      await handle.sync();
    } catch (error: unknown) {
      // A partial creation is cut away: the entry was never acknowledged and nothing may read it later.
      await handle.close().catch(() => undefined);
      await fs.rm(tailPath, { force: true }).catch(() => undefined);
      throw error;
    }
    await handle.close();
    await syncDirectoryOf(tailPath);
    return;
  }
  const handle = await fs.open(tailPath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW);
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
}

/** Removes the tail (after a snapshot that holds its entries was written); absent is fine. */
export async function removeRunJournalTail(target: string): Promise<void> {
  const tailPath = runJournalTailPath(target);
  try {
    await fs.unlink(tailPath);
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') {
      throw error;
    }
    return;
  }
  await syncDirectoryOf(tailPath);
}

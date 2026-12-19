/**
 * The journal segment index (JAO2). A sealed segment has an immutable `sealed-<n>.idx.json` listing
 * its entry ids (sorted) and, per attempt, the byte range of each entry. The active segment is
 * indexed in memory by `catchUp`, which reads only the bytes appended since the last call.
 *
 * Every failure is closed: a sealed index that is missing, unreadable or malformed throws
 * `SealedIndexUnreadableError` and is never treated as "no duplicate" or "no entries". The attempt
 * of an entry is always `entry.attemptId`, never parsed out of `entry.id` (`forge:<actionId>:...`
 * entries belong to their attempt like any other). `listForAttempt` always returns the sealed ranges
 * first, in manifest order, then the active ranges: callers rely on the full per-attempt history in
 * order for `forge:` sequence numbers and latest-completed scans.
 */

import { join } from 'node:path';

import {
  isSafeFileName,
  readFileName,
  readFileText,
  readNonNegativeInteger,
  readPlainArray,
  readPlainDictionary,
  readPlainRecord,
  writeFileDurably,
  type DurableFileFs,
  type SealedSegmentRef,
} from './manifest.js';
import { compareCodeUnits } from './code-unit-order.js';
import { readSegment, type JournalSegmentOptions } from './jsonl-segment.js';

export const SEALED_INDEX_SCHEMA_VERSION = 1;

export interface SegmentRange {
  readonly segment: string;
  readonly offset: number;
  readonly length: number;
}

export interface SealedSegmentIndex {
  readonly schemaVersion: 1;
  /** Every entry id of the segment, sorted ascending and unique. */
  readonly ids: readonly string[];
  readonly byAttempt: Readonly<Record<string, readonly SegmentRange[]>>;
}

export class SealedIndexUnreadableError extends Error {
  readonly path: string;

  constructor(path: string, detail: string, options: { cause?: unknown } = {}) {
    super(`sealed segment index unreadable: ${path} (${detail})`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SealedIndexUnreadableError';
    this.path = path;
  }
}

export type SegmentIndexErrorCode = 'invalid-entry' | 'duplicate-id' | 'length-mismatch';

export class SegmentIndexError extends Error {
  readonly code: SegmentIndexErrorCode;

  constructor(code: SegmentIndexErrorCode, detail: string) {
    super(`segment index refused: ${code} (${detail})`);
    this.name = 'SegmentIndexError';
    this.code = code;
  }
}

const SEALED_INDEX_KEYS = ['schemaVersion', 'ids', 'byAttempt'] as const;
const SEGMENT_RANGE_KEYS = ['segment', 'offset', 'length'] as const;

function readRange(value: unknown, where: string): SegmentRange {
  const record = readPlainRecord(value, SEGMENT_RANGE_KEYS, where);
  const offset = readNonNegativeInteger(record.offset, `${where}.offset`);
  const length = readNonNegativeInteger(record.length, `${where}.length`);
  if (length === 0) {
    throw new Error(`${where}.length is zero`);
  }
  return { segment: readFileName(record.segment, `${where}.segment`), offset, length };
}

function parseSealedIndex(raw: unknown): SealedSegmentIndex {
  const dictionary = readPlainDictionary(raw, 'index');
  if (dictionary.schemaVersion !== SEALED_INDEX_SCHEMA_VERSION) {
    throw new Error(`unsupported schemaVersion ${String(dictionary.schemaVersion)}`);
  }
  const record = readPlainRecord(dictionary, SEALED_INDEX_KEYS, 'index');
  const ids = readPlainArray(record.ids, 'index.ids').map((id, position) => {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`index.ids[${position}] is not a non-empty string`);
    }
    return id;
  });
  for (let position = 1; position < ids.length; position += 1) {
    if (!((ids[position - 1] as string) < (ids[position] as string))) {
      throw new Error('index.ids is not strictly ascending');
    }
  }
  const byAttempt: Record<string, readonly SegmentRange[]> = Object.create(null) as Record<string, readonly SegmentRange[]>;
  let rangeCount = 0;
  for (const [attemptId, rawRanges] of Object.entries(readPlainDictionary(record.byAttempt, 'index.byAttempt'))) {
    const ranges = readPlainArray(rawRanges, `index.byAttempt.${attemptId}`).map((range, position) =>
      readRange(range, `index.byAttempt.${attemptId}[${position}]`),
    );
    if (ranges.length === 0) {
      throw new Error(`index.byAttempt.${attemptId} is empty`);
    }
    for (let position = 1; position < ranges.length; position += 1) {
      const previous = ranges[position - 1] as SegmentRange;
      if ((ranges[position] as SegmentRange).offset < previous.offset + previous.length) {
        throw new Error(`index.byAttempt.${attemptId} is out of order`);
      }
    }
    rangeCount += ranges.length;
    byAttempt[attemptId] = ranges;
  }
  // Different attempts share the same physical segments, so overlap is checked across attempts,
  // not only within each attempt's own ordered list: the same range under two attempt ids must
  // refuse even when the total range count matches the id count.
  const rangesPerSegment = new Map<string, { offset: number; length: number; attemptId: string }[]>();
  for (const [attemptId, ranges] of Object.entries(byAttempt)) {
    for (const range of ranges) {
      const list = rangesPerSegment.get(range.segment);
      if (list === undefined) {
        rangesPerSegment.set(range.segment, [{ offset: range.offset, length: range.length, attemptId }]);
      } else {
        list.push({ offset: range.offset, length: range.length, attemptId });
      }
    }
  }
  for (const [segment, list] of rangesPerSegment) {
    list.sort((left, right) => left.offset - right.offset || left.length - right.length);
    for (let position = 1; position < list.length; position += 1) {
      const previous = list[position - 1] as { offset: number; length: number; attemptId: string };
      const current = list[position] as { offset: number; length: number; attemptId: string };
      if (current.offset < previous.offset + previous.length) {
        throw new Error(
          `index ranges overlap in ${segment} (attempts ${previous.attemptId} and ${current.attemptId})`,
        );
      }
    }
  }
  if (rangeCount !== ids.length) {
    throw new Error('index.byAttempt does not cover index.ids');
  }
  return { schemaVersion: SEALED_INDEX_SCHEMA_VERSION, ids, byAttempt };
}

/** Read and strictly validate a sealed index. Throws `SealedIndexUnreadableError` on any failure. */
export async function readSealedIndex(idxPath: string, fsDeps?: Partial<DurableFileFs>): Promise<SealedSegmentIndex> {
  const read = await readFileText(idxPath, fsDeps);
  if (!read.ok) {
    throw new SealedIndexUnreadableError(idxPath, read.detail === undefined ? read.reason : `${read.reason}: ${read.detail}`);
  }
  try {
    return parseSealedIndex(JSON.parse(read.text));
  } catch (error: unknown) {
    throw new SealedIndexUnreadableError(idxPath, error instanceof Error ? error.message : 'invalid index', { cause: error });
  }
}

/** Validate then durably write a sealed index. An invalid index is refused before any I/O. */
export async function writeSealedIndex(idxPath: string, index: SealedSegmentIndex, fsDeps?: Partial<DurableFileFs>): Promise<void> {
  let canonical: SealedSegmentIndex;
  try {
    canonical = parseSealedIndex(index);
  } catch (error: unknown) {
    throw new SealedIndexUnreadableError(idxPath, error instanceof Error ? error.message : 'invalid index', { cause: error });
  }
  const byAttempt: Record<string, readonly SegmentRange[]> = {};
  for (const [attemptId, ranges] of Object.entries(canonical.byAttempt)) {
    byAttempt[attemptId] = ranges.map((range) => ({ segment: range.segment, offset: range.offset, length: range.length }));
  }
  const text = JSON.stringify({ schemaVersion: canonical.schemaVersion, ids: canonical.ids, byAttempt });
  await writeFileDurably(idxPath, `${text}\n`, fsDeps);
}

interface LoadedSealedIndex {
  readonly index: SealedSegmentIndex;
  readonly ids: ReadonlySet<string>;
}

function entryField(entry: unknown, key: 'id' | 'attemptId', position: number): string {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new SegmentIndexError('invalid-entry', `entry ${position} is not an object`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(entry, key);
  const value = descriptor !== undefined && 'value' in descriptor ? (descriptor.value as unknown) : undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new SegmentIndexError('invalid-entry', `entry ${position} has no ${key}`);
  }
  return value;
}

/**
 * Check a sealed index against the sealed segment it describes: the segment must hold no torn tail
 * and exactly the manifest reference's `byteLength` and `entryCount`, and the index's sorted `ids`
 * and per-attempt ranges must equal those recomputed from the segment's own lines. Throws
 * `SealedIndexUnreadableError` on any difference, `SegmentIndexError` for an entry without an `id`
 * or `attemptId` or a repeated id, and the `JournalSegmentError` of `readSegment` when the segment
 * cannot be read. Never repairs anything.
 */
export async function verifySealedSegmentIndex(
  segmentPath: string,
  index: SealedSegmentIndex,
  ref: SealedSegmentRef,
  options?: JournalSegmentOptions,
): Promise<void> {
  const refuse = (detail: string): SealedIndexUnreadableError => new SealedIndexUnreadableError(segmentPath, detail);
  const read = await readSegment(segmentPath, 0, options);
  if (read.tornTailBytes > 0) {
    throw refuse('the sealed segment ends in a torn tail');
  }
  if (read.scannedBytes !== ref.byteLength) {
    throw refuse('the sealed segment byte length differs from the manifest');
  }
  if (read.entries.length !== ref.entryCount) {
    throw refuse('the sealed segment entry count differs from the manifest');
  }

  const ids = new Set<string>();
  const byAttempt = new Map<string, SegmentRange[]>();
  let offset = 0;
  read.entries.forEach((sealedEntry, position) => {
    const id = entryField(sealedEntry, 'id', position);
    const attemptId = entryField(sealedEntry, 'attemptId', position);
    if (ids.has(id)) {
      throw new SegmentIndexError('duplicate-id', `entry ${position} repeats an id`);
    }
    const length = read.lineByteLengths[position];
    if (length === undefined) {
      throw new SegmentIndexError('length-mismatch', `entry ${position} has no recorded byte length`);
    }
    ids.add(id);
    const range: SegmentRange = { segment: ref.file, offset, length };
    const ranges = byAttempt.get(attemptId);
    if (ranges === undefined) {
      byAttempt.set(attemptId, [range]);
    } else {
      ranges.push(range);
    }
    offset += length;
  });
  if (offset !== ref.byteLength) {
    throw refuse('the sealed segment line lengths do not add up to the manifest byte length');
  }

  const sortedIds = [...ids].sort(compareCodeUnits);
  if (index.ids.length !== sortedIds.length || sortedIds.some((id, position) => index.ids[position] !== id)) {
    throw refuse('the sealed index ids differ from the segment entries');
  }

  const indexedAttempts = Object.keys(index.byAttempt);
  if (indexedAttempts.length !== byAttempt.size) {
    throw refuse('the sealed index attempts differ from the segment entries');
  }
  for (const [attemptId, expected] of byAttempt) {
    const actual = Object.hasOwn(index.byAttempt, attemptId) ? (index.byAttempt[attemptId] as readonly SegmentRange[]) : undefined;
    if (
      actual === undefined ||
      actual.length !== expected.length ||
      expected.some((range, position) => {
        const indexed = actual[position] as SegmentRange;
        return indexed.segment !== range.segment || indexed.offset !== range.offset || indexed.length !== range.length;
      })
    ) {
      throw refuse(`the sealed index ranges of attempt ${attemptId} differ from the segment entries`);
    }
  }
}

/**
 * In-memory index of the active segment plus a lazy cache of the sealed segments' indexes. A sealed
 * index is trusted to describe its segment once its shape matches the manifest reference; matching
 * its content against the segment is the sealing check's job (`verifySealedSegmentIndex`), not this
 * reader's.
 */
export class SegmentIndex {
  readonly ids = new Set<string>();
  readonly byAttempt = new Map<string, SegmentRange[]>();
  scannedBytes = 0;
  /** The unterminated bytes after `scannedBytes` seen by the last successful catch-up. */
  tornTailBytes = 0;

  private activeSegmentName: string | null = null;
  private readonly sealedCache = new Map<string, LoadedSealedIndex>();
  private catchUpTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly fsDeps?: Partial<DurableFileFs>) {}

  /**
   * Index the complete lines appended to the active segment since the last call, reading only
   * `[scannedBytes, size)`. A torn tail is ignored and `scannedBytes` stops at the last newline. A
   * different `activeSegmentName` (a rotation) starts the index over. On any refusal nothing is
   * indexed. Returns the number of entries newly indexed.
   */
  catchUp(activeSegmentPath: string, activeSegmentName: string, options?: JournalSegmentOptions): Promise<number> {
    // Calls are serialised so two overlapping catch-ups never read from the same offset.
    const run = this.catchUpTail.then(() => this.catchUpOnce(activeSegmentPath, activeSegmentName, options));
    this.catchUpTail = run.catch(() => undefined);
    return run;
  }

  private async catchUpOnce(activeSegmentPath: string, activeSegmentName: string, options?: JournalSegmentOptions): Promise<number> {
    if (!isSafeFileName(activeSegmentName)) {
      throw new SegmentIndexError('invalid-entry', 'active segment name is not a plain file name');
    }
    const rotated = this.activeSegmentName !== null && this.activeSegmentName !== activeSegmentName;
    const from = rotated ? 0 : this.scannedBytes;
    const read = await readSegment(activeSegmentPath, from, options);

    const newIds = new Set<string>();
    const newRanges: { attemptId: string; range: SegmentRange }[] = [];
    let offset = from;
    read.entries.forEach((entry, position) => {
      const id = entryField(entry, 'id', position);
      const attemptId = entryField(entry, 'attemptId', position);
      if ((!rotated && this.ids.has(id)) || newIds.has(id)) {
        throw new SegmentIndexError('duplicate-id', `entry ${position} repeats an id`);
      }
      const length = read.lineByteLengths[position];
      if (length === undefined) {
        throw new SegmentIndexError('length-mismatch', `entry ${position} has no recorded byte length`);
      }
      newIds.add(id);
      newRanges.push({ attemptId, range: { segment: activeSegmentName, offset, length } });
      offset += length;
    });
    if (offset !== read.scannedBytes) {
      throw new SegmentIndexError('length-mismatch', 'entry lengths do not add up to the bytes scanned');
    }

    if (rotated) {
      this.ids.clear();
      this.byAttempt.clear();
    }
    for (const id of newIds) {
      this.ids.add(id);
    }
    for (const { attemptId, range } of newRanges) {
      const ranges = this.byAttempt.get(attemptId);
      if (ranges === undefined) {
        this.byAttempt.set(attemptId, [range]);
      } else {
        ranges.push(range);
      }
    }
    this.activeSegmentName = activeSegmentName;
    this.scannedBytes = read.scannedBytes;
    this.tornTailBytes = read.tornTailBytes;
    return newRanges.length;
  }

  /**
   * `catchUp` followed by `listForAttempt` as one queued task. A `catchUp` of a rotated segment
   * clears `byAttempt`, so listing outside the queue could observe the active part half replaced;
   * here the catch-up and the listing see the same state, and a refusal of either rejects the call.
   */
  catchUpAndListForAttempt(
    activeSegmentPath: string,
    activeSegmentName: string,
    attemptId: string,
    sealedRefs: readonly SealedSegmentRef[],
    journalDir: string,
    options?: JournalSegmentOptions,
  ): Promise<SegmentRange[]> {
    const run = this.catchUpTail.then(async () => {
      await this.catchUpOnce(activeSegmentPath, activeSegmentName, options);
      return this.listForAttempt(attemptId, sealedRefs, journalDir);
    });
    this.catchUpTail = run.catch(() => undefined);
    return run;
  }

  /**
   * Whether `id` is already journaled: the active ids first, then each sealed index, loaded lazily.
   * Throws `SealedIndexUnreadableError` when a declared sealed index cannot be read.
   */
  async isDuplicate(id: string, sealedRefs: readonly SealedSegmentRef[], journalDir: string): Promise<boolean> {
    if (this.ids.has(id)) {
      return true;
    }
    for (const ref of sealedRefs) {
      if ((await this.loadSealed(ref, journalDir)).ids.has(id)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Every range of the attempt, in journal order: the sealed segments in `sealedRefs` order, then
   * the active segment as of the last `catchUp`. Both parts are always merged.
   * Throws `SealedIndexUnreadableError` when a declared sealed index cannot be read.
   */
  async listForAttempt(attemptId: string, sealedRefs: readonly SealedSegmentRef[], journalDir: string): Promise<SegmentRange[]> {
    const merged: SegmentRange[] = [];
    for (const ref of sealedRefs) {
      const { index } = await this.loadSealed(ref, journalDir);
      if (Object.hasOwn(index.byAttempt, attemptId)) {
        merged.push(...(index.byAttempt[attemptId] as readonly SegmentRange[]));
      }
    }
    merged.push(...(this.byAttempt.get(attemptId) ?? []));
    return merged;
  }

  private async loadSealed(ref: SealedSegmentRef, journalDir: string): Promise<LoadedSealedIndex> {
    const idxPath = join(journalDir, ref.idxFile);
    if (!isSafeFileName(ref.idxFile) || !isSafeFileName(ref.file)) {
      throw new SealedIndexUnreadableError(idxPath, 'sealed segment reference is not a plain file name');
    }
    // The cache entry is bound to the whole reference, so a changed manifest reference reloads and revalidates.
    const cacheKey = JSON.stringify([idxPath, ref.file, ref.entryCount, ref.byteLength]);
    const cached = this.sealedCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const index = await readSealedIndex(idxPath, this.fsDeps);
    if (index.ids.length !== ref.entryCount) {
      throw new SealedIndexUnreadableError(idxPath, 'entry count differs from the manifest');
    }
    for (const ranges of Object.values(index.byAttempt)) {
      for (const range of ranges) {
        if (range.segment !== ref.file || range.offset + range.length > ref.byteLength) {
          throw new SealedIndexUnreadableError(idxPath, 'a range lies outside the sealed segment');
        }
      }
    }
    const loaded: LoadedSealedIndex = { index, ids: new Set(index.ids) };
    this.sealedCache.set(cacheKey, loaded);
    return loaded;
  }
}

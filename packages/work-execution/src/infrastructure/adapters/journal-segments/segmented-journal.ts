/**
 * Segmented journal facade (JAO3m): journal mode detection over a state directory, single-writer
 * append of one entry to the active segment, and lock-free per-attempt listing.
 *
 * Single-writer & mid-rotation contract:
 *
 * - `appendSegmentedEntry` is single-writer and MUST be called while holding `journal.json.lock`.
 *   It is the only writer here: mode detection and listing never write.
 * - `listSegmentedEntriesForAttempt` is lock-free: `detectJournalMode` reads `MANIFEST.json`,
 *   `manifest.active`, and `journal.json` across multiple filesystem calls, and a concurrent
 *   rotation may swap `MANIFEST.json` and segments between `detectJournalMode`, `catchUp`,
 *   `listForAttempt`, and `readSegmentRanges`. When a shared `SegmentIndex` is used across
 *   lock-free reads, `index.catchUpAndListForAttempt(activeSegmentPath, manifest.active,
 *   attemptId, manifest.sealed, journalDir, segmentOptions)` serializes `catchUp` +
 *   `listForAttempt` on that `SegmentIndex` so a rotation reset in `catchUp` never clears
 *   `byAttempt` mid-`listForAttempt`. If a concurrent rotation causes `manifest-without-active`,
 *   `ENOENT`, or `SealedIndexUnreadableError`, the lock-free reader fails closed (never falls back
 *   to legacy or empty).
 *
 * Mode detection re-reads the disk on every call (never caches the mode) and fails closed: an
 * ambiguous or invalid segmented state is refused with a `JournalModeError`, never defaulted to
 * legacy. The legacy `journal.json` sentinel check reads at most `JOURNAL_SENTINEL_MAX_BYTES + 1`
 * bytes, so an oversized file is classified without being read in full.
 */

import { constants as fsConstants, promises as fsPromises } from 'node:fs';
import { join } from 'node:path';

import { StateFileUnknownVersionError, type VersionedRecordParseResult } from '../file-store.js';
import {
  appendLine,
  JournalSegmentError,
  readSegment,
  readSegmentRanges,
  truncateTornTail,
  type JournalSegmentOptions,
} from './jsonl-segment.js';
import {
  MANIFEST_FILE_NAME,
  readManifest,
  readPlainArray,
  readPlainDictionary,
  type JournalManifest,
} from './manifest.js';
import type { SegmentIndex } from './segment-index.js';

export const JOURNAL_SENTINEL_SCHEMA_VERSION = 99;

/** The most bytes a `journal.json` sentinel may occupy; anything larger is a legacy journal. */
export const JOURNAL_SENTINEL_MAX_BYTES = 1024;

/**
 * Whether `bytes` decodes (fatal UTF-8) as the journal sentinel `[{"schemaVersion":99}]`: a plain
 * dense array of length 1 whose element is a plain non-null, non-array, non-`Proxy` object with the
 * own enumerable data property `schemaVersion === 99`. Getters are read through descriptors only
 * and hostile input returns `false`, never throws.
 */
export function isJournalSentinelBytes(bytes: Uint8Array | Buffer): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const array = readPlainArray(JSON.parse(text), 'journal sentinel');
    if (array.length !== 1) {
      return false;
    }
    const record = readPlainDictionary(array[0], 'journal sentinel[0]');
    return record.schemaVersion === JOURNAL_SENTINEL_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

export type JournalModeErrorCode =
  | 'manifest-without-active'
  | 'dir-without-manifest-or-legacy'
  | 'legacy-file-beside-manifest'
  | 'manifest-invalid'
  | 'sentinel-without-manifest';

export class JournalModeError extends Error {
  readonly code: JournalModeErrorCode;

  constructor(code: JournalModeErrorCode, options: { message?: string; cause?: unknown } = {}) {
    super(options.message ?? `journal mode refused: ${code}`, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'JournalModeError';
    this.code = code;
  }
}

export type JournalMode =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'segmented'; readonly journalDir: string; readonly manifest: JournalManifest };

type JournalJsonRead = 'missing' | 'sentinel' | 'other';

const JOURNAL_JSON_READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

/**
 * Classify `<stateDir>/journal.json` without ever reading more than
 * `JOURNAL_SENTINEL_MAX_BYTES + 1` bytes: `missing` (ENOENT), `sentinel`, or `other` (symlink,
 * non-regular, oversized, non-sentinel bytes, or unreadable). An oversized file is refused by size
 * on the handle before any read, so it is never read in full.
 */
async function readJournalJsonClassification(path: string): Promise<JournalJsonRead> {
  let handle;
  try {
    handle = await fsPromises.open(path, JOURNAL_JSON_READ_FLAGS);
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
    return code === 'ENOENT' ? 'missing' : 'other';
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > JOURNAL_SENTINEL_MAX_BYTES) {
      return 'other';
    }
    const buffer = Buffer.alloc(JOURNAL_SENTINEL_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return isJournalSentinelBytes(buffer.subarray(0, bytesRead)) ? 'sentinel' : 'other';
  } catch {
    return 'other';
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function isRegularNonSymlinkFile(path: string): Promise<boolean> {
  try {
    const stat = await fsPromises.lstat(path);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await fsPromises.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Detect the journal mode of `stateDir` by re-reading the disk. A valid `journal/MANIFEST.json`
 * requires a regular non-symlink active segment and a `journal.json` that is exactly the sentinel;
 * anything else beside a valid manifest is refused. A present but unreadable, unknown-version or
 * invalid manifest is refused and never falls back to legacy. Without a manifest, a sentinel
 * `journal.json` is refused, a missing `journal.json` beside a `journal/` directory is refused, and
 * a normal (or oversized, which cannot be a sentinel) legacy `journal.json` — with or without a
 * `journal/` directory — is legacy.
 */
export async function detectJournalMode(stateDir: string): Promise<JournalMode> {
  const journalDir = join(stateDir, 'journal');
  const manifest = await readManifest(join(journalDir, MANIFEST_FILE_NAME));
  if (manifest.ok) {
    const activePath = join(journalDir, manifest.manifest.active);
    if (!(await isRegularNonSymlinkFile(activePath))) {
      throw new JournalModeError('manifest-without-active', {
        message: `journal manifest names active segment ${manifest.manifest.active} that is missing, a symlink or not a regular file`,
      });
    }
    if ((await readJournalJsonClassification(join(stateDir, 'journal.json'))) !== 'sentinel') {
      throw new JournalModeError('legacy-file-beside-manifest', {
        message: 'journal.json beside a valid manifest is missing, a symlink, not a regular file, oversized or not the sentinel',
      });
    }
    return { kind: 'segmented', journalDir, manifest: manifest.manifest };
  }
  if (manifest.reason !== 'missing') {
    throw new JournalModeError('manifest-invalid', {
      message: `journal/MANIFEST.json is present but ${manifest.reason}; refusing instead of falling back to legacy`,
    });
  }
  const journalJson = await readJournalJsonClassification(join(stateDir, 'journal.json'));
  if (journalJson === 'sentinel') {
    throw new JournalModeError('sentinel-without-manifest', {
      message: 'journal.json is the segmented sentinel but journal/MANIFEST.json is missing',
    });
  }
  if (journalJson === 'missing' && (await isDirectory(journalDir))) {
    throw new JournalModeError('dir-without-manifest-or-legacy', {
      message: 'journal/ exists but neither journal/MANIFEST.json nor a legacy journal.json exists',
    });
  }
  return { kind: 'legacy' };
}

/**
 * Append one entry to the manifest's active segment. Single-writer: MUST be called while holding
 * `journal.json.lock`. The entry id comes from `parseRecord` (an `unknown-version` or `invalid`
 * verdict refuses before any write), the index catches up (a torn tail is truncated first), and a
 * duplicate id — in the active segment or any sealed segment — is refused without writing.
 */
export async function appendSegmentedEntry<T extends { readonly id: string }>(options: {
  readonly journalDir: string;
  readonly manifest: JournalManifest;
  readonly index: SegmentIndex;
  readonly entry: unknown;
  readonly parseRecord: (raw: unknown) => VersionedRecordParseResult<T>;
  readonly segmentOptions?: JournalSegmentOptions;
}): Promise<{ readonly outcome: 'appended' } | { readonly outcome: 'duplicate' }> {
  const activeSegmentPath = join(options.journalDir, options.manifest.active);
  const parsed = options.parseRecord(options.entry);
  if (parsed.status === 'unknown-version') {
    throw new StateFileUnknownVersionError(activeSegmentPath, 0);
  }
  if (parsed.status === 'invalid') {
    throw new JournalSegmentError('invalid-entry', { path: activeSegmentPath });
  }
  const entryId = parsed.record.id;
  await options.index.catchUp(activeSegmentPath, options.manifest.active, options.segmentOptions);
  if (options.index.tornTailBytes > 0) {
    await truncateTornTail(activeSegmentPath, options.index.scannedBytes, options.segmentOptions);
  }
  if (await options.index.isDuplicate(entryId, options.manifest.sealed, options.journalDir)) {
    return { outcome: 'duplicate' };
  }
  await appendLine(activeSegmentPath, options.entry, options.segmentOptions);
  return { outcome: 'appended' };
}

/**
 * List every journal entry of one attempt, in journal order: the sealed segments first, then the
 * active segment. Lock-free: the catch-up and the listing are serialized on the shared
 * `SegmentIndex` (see the module contract), the torn tail of the active segment is left on disk and
 * ignored, and every record is validated with `parseRecord` — an `unknown-version` or `invalid`
 * record fails closed, nothing is quarantined or skipped.
 */
export async function listSegmentedEntriesForAttempt<T>(options: {
  readonly journalDir: string;
  readonly manifest: JournalManifest;
  readonly index: SegmentIndex;
  readonly attemptId: string;
  readonly parseRecord: (raw: unknown) => VersionedRecordParseResult<T>;
  readonly segmentOptions?: JournalSegmentOptions;
}): Promise<T[]> {
  const activeSegmentPath = join(options.journalDir, options.manifest.active);
  const ranges = await options.index.catchUpAndListForAttempt(
    activeSegmentPath,
    options.manifest.active,
    options.attemptId,
    options.manifest.sealed,
    options.journalDir,
    options.segmentOptions,
  );
  const records = await readSegmentRanges(options.journalDir, ranges, options.segmentOptions);
  const entries: T[] = [];
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    const parsed = options.parseRecord(records[recordIndex]);
    if (parsed.status === 'unknown-version') {
      const segment = ranges[recordIndex]?.segment ?? options.manifest.active;
      throw new StateFileUnknownVersionError(join(options.journalDir, segment), recordIndex);
    }
    if (parsed.status === 'invalid') {
      throw new Error(`segmented journal record ${recordIndex} of attempt ${options.attemptId} is invalid`);
    }
    entries.push(parsed.record);
  }
  return entries;
}

/**
 * Visit every entry of the given attempts, in journal order, reading each segment ONCE: the sealed segments first,
 * then the active one. Lock-free like the per-attempt listing, and as strict: a sealed segment that differs in size
 * or entry count from its manifest reference, an entry without an `attemptId`, or an invalid or unknown-version
 * record of a wanted attempt refuses the whole scan. The torn tail of the active segment is ignored.
 */
export async function scanSegmentedEntries<T>(options: {
  readonly journalDir: string;
  readonly manifest: JournalManifest;
  readonly attemptIds: ReadonlySet<string>;
  readonly parseRecord: (raw: unknown) => VersionedRecordParseResult<T>;
  readonly visit: (entry: T) => void;
  readonly segmentOptions?: JournalSegmentOptions;
}): Promise<void> {
  const segments = [...options.manifest.sealed, { file: options.manifest.active, entryCount: null, byteLength: null }];
  for (const segment of segments) {
    const path = join(options.journalDir, segment.file);
    const read = await readSegment(path, 0, options.segmentOptions);
    if (
      segment.byteLength !== null &&
      (read.tornTailBytes > 0 || read.scannedBytes !== segment.byteLength || read.entries.length !== segment.entryCount)
    ) {
      throw new JournalSegmentError('io-error', { path, message: 'sealed journal segment differs from its manifest reference' });
    }
    read.entries.forEach((raw, position) => {
      const attemptId =
        typeof raw === 'object' && raw !== null ? (Object.getOwnPropertyDescriptor(raw, 'attemptId')?.value as unknown) : undefined;
      if (typeof attemptId !== 'string' || attemptId.length === 0) {
        throw new JournalSegmentError('invalid-entry', { path });
      }
      if (!options.attemptIds.has(attemptId)) return;
      const parsed = options.parseRecord(raw);
      if (parsed.status === 'unknown-version') throw new StateFileUnknownVersionError(path, position);
      if (parsed.status === 'invalid') throw new JournalSegmentError('invalid-entry', { path });
      options.visit(parsed.record);
    });
  }
}

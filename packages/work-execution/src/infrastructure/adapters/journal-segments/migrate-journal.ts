/**
 * Segmented journal migration and rollback (JAO4).
 *
 * `migrateJournalToSegments` converts a legacy `journal.json` array into the segmented layout
 * (`journal/sealed-1.jsonl`, `journal/sealed-1.idx.json`, `journal/active-1.jsonl`,
 * `journal/MANIFEST.json`) leaving `journal.json` as the `[{"schemaVersion":99}]` sentinel and a
 * hardlink backup `journal.json.pre-jsonl-<stamp>`. `rollbackJournalSegments` restores the legacy
 * array (including entries appended after the migration) and moves `journal/` aside to
 * `journal.rolled-back-<stamp>` without deleting any segment data.
 *
 * Both operations hold `journal.json.lock` from the first read to the final directory `fsync`, so
 * a concurrent legacy append waits instead of interleaving. Every step writes fsynced data and
 * fsyncs the parent directory; `MANIFEST.json` is written only after the sentinel rename, so a
 * crash anywhere leaves a state `detectJournalMode` classifies as either the pre-state mode or
 * `sentinel-without-manifest` — never an empty journal and never a legacy read of segmented data.
 * Every refusal is a typed result, never a throw; unknown state is never treated as success.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import {
  FileLockTimeoutError,
  inspectVersionedRecordListBytes,
  withFileLock,
} from '../file-store.js';
import {
  JOURNAL_APPEND_LOCK_TIMEOUT_MS,
  parseSegmentedJournalEntryStateRecord,
  parseVersionedJournalEntryStateRecord,
} from '../ExecutionJournalAdapter.adapter.js';
import { compareCodeUnits } from './code-unit-order.js';
import { JournalSegmentError, MAX_RECORD_BYTES, readSegment, fsyncDirectory } from './jsonl-segment.js';
import { readSealedIndex, verifySealedSegmentIndex } from './segment-index.js';
import { MANIFEST_FILE_NAME, writeManifest, type JournalManifest } from './manifest.js';
import { writeSealedIndex, type SealedSegmentIndex } from './segment-index.js';
import {
  detectJournalMode,
  JournalModeError,
  JOURNAL_SENTINEL_SCHEMA_VERSION,
} from './segmented-journal.js';

export type JournalMigrationRefusalReason =
  | 'already-segmented'
  | 'not-segmented'
  | 'legacy-unreadable'
  | 'segment-unreadable'
  | 'partial-journal-dir'
  | 'verify-mismatch'
  | 'mode-conflict'
  | 'lock-timeout'
  | 'io-error';

export type JournalMigrationResult =
  | {
      readonly status: 'migrated' | 'rolled-back';
      readonly entryCount: number;
      readonly attemptCount: number;
      readonly backupName?: string;
    }
  | { readonly status: 'refused'; readonly reason: JournalMigrationRefusalReason };

export interface JournalMigrationHooks {
  /**
   * Called after each numbered step (`'1'`..`'6'`) completes. A throw aborts the operation (the
   * error propagates to the caller and the lock is released) so tests can simulate a crash
   * between steps.
   */
  readonly afterStep?: (stepName: string) => Promise<void> | void;
  /**
   * Fault-injection seam for tests only: when set, the migration's verification step pretends the
   * sealed segment dropped the entry at this index, forcing a `verify-mismatch` refusal.
   */
  readonly verifyDropEntryIndex?: number;
}

export interface JournalMigrationOptions {
  readonly nowIso: string;
  readonly lockTimeoutMs?: number;
  readonly hooks?: JournalMigrationHooks;
}

/** The `journal.json` hardlink backup name for a migration stamp. */
export function journalBackupName(nowIso: string): string {
  return `journal.json.pre-jsonl-${stampOf(nowIso)}`;
}

/** The directory name `journal/` is renamed to on rollback. */
export function journalRolledBackDirName(nowIso: string): string {
  return `journal.rolled-back-${stampOf(nowIso)}`;
}

function stampOf(nowIso: string): string {
  return nowIso.replace(/[:.]/g, '-');
}

const SEALED_SEGMENT_NAME = 'sealed-1.jsonl';
const SEALED_INDEX_NAME = 'sealed-1.idx.json';
const ACTIVE_SEGMENT_NAME = 'active-1.jsonl';
const BACKUP_PREFIX = 'journal.json.pre-jsonl-';

/** Marker that rethrows a `hooks.afterStep` failure through the io-error mapping. */
class StepHookAborted extends Error {
  constructor(readonly step: string, readonly hookError: unknown) {
    super(`migration aborted by afterStep hook after step ${step}`);
    this.name = 'StepHookAborted';
  }
}

async function runHook(hooks: JournalMigrationHooks | undefined, step: string): Promise<void> {
  if (hooks?.afterStep === undefined) {
    return;
  }
  try {
    await hooks.afterStep(step);
  } catch (error: unknown) {
    throw new StepHookAborted(step, error);
  }
}

/** Drops own keys whose value is `undefined`, matching the `JSON.stringify` of a legacy write. */
function storageShape(entry: ActionJournalEntryRecord): Record<string, unknown> {
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined) {
      stripped[key] = value;
    }
  }
  return stripped;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isDirectory();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** Write one payload through a temp file, fsync, rename over the target, fsync the directory. */
async function renameDurably(directory: string, targetName: string, payload: string): Promise<void> {
  const tempPath = join(directory, `.${targetName}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.datasync();
  } finally {
    await handle.close();
  }
  await fs.rename(tempPath, join(directory, targetName));
  await fsyncDirectory(directory);
}

/** Create (or truncate) an empty file and make it durable. */
async function createEmptyFileDurably(directory: string, name: string): Promise<void> {
  await replaceFileDurably(directory, name, Buffer.alloc(0));
}

/** Temp file + fsync + rename + fsync parent: a crash leaves the old or the new file, never a short one. */
async function replaceFileDurably(directory: string, name: string, payload: Buffer): Promise<void> {
  const tempPath = join(directory, `.${name}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(payload);
    await handle.datasync();
  } finally {
    await handle.close();
  }
  await fs.rename(tempPath, join(directory, name));
  await fsyncDirectory(directory);
}

/** Write every entry as one compact JSON line each in a single fsynced write. */
async function writeSegmentFile(directory: string, name: string, entries: readonly ActionJournalEntryRecord[]): Promise<void> {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const payload = Buffer.from(`${JSON.stringify(storageShape(entry))}\n`, 'utf8');
    if (payload.length > MAX_RECORD_BYTES) {
      throw new JournalSegmentError('record-too-large', {
        path: join(directory, name),
        message: `journal segment record of ${payload.length} bytes exceeds the ${MAX_RECORD_BYTES} byte record limit`,
      });
    }
    chunks.push(payload);
  }
  await replaceFileDurably(directory, name, Buffer.concat(chunks));
}

/**
 * Read and validate the legacy `journal.json` array. Returns `null` on any parse or validation
 * failure (the caller refuses without quarantining or rewriting anything).
 */
async function readLegacyEntries(stateDir: string): Promise<ActionJournalEntryRecord[] | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(join(stateDir, 'journal.json'));
  } catch {
    return null;
  }
  const inspected = inspectVersionedRecordListBytes(bytes, parseVersionedJournalEntryStateRecord);
  return inspected.status === 'ok' ? [...inspected.records] : null;
}

/**
 * Validate one raw segment record. `null` means the record is malformed or carries an unknown
 * `schemaVersion`: the caller refuses closed.
 */
function parseSegmentRecord(raw: unknown): ActionJournalEntryRecord | null {
  const parsed = parseVersionedJournalEntryStateRecord(raw);
  return parsed.status === 'ok' ? parsed.record : null;
}

interface SegmentRebuild {
  /** Sealed entries followed by active entries. */
  readonly entries: ActionJournalEntryRecord[];
  /** Entries that belong in the sealed segment (the first `sealedCount` of `entries`). */
  readonly sealedCount: number;
  /** True when a verified `sealed-1.jsonl` already exists and must be reused, not rewritten. */
  readonly sealedPresent: boolean;
  readonly activePresent: boolean;
}

/**
 * Read every journal entry from a `journal/` directory without a manifest: the sealed segments of
 * the manifest are unavailable, so the rebuild reads `sealed-1.jsonl` directly — or, when no
 * sealed data exists, the pre-migration hardlink backup — followed by `active-1.jsonl`. Returns
 * `null` when a file is unreadable or any record is malformed or of an unknown version.
 */
async function rebuildEntriesWithoutManifest(stateDir: string, journalDir: string): Promise<SegmentRebuild | null> {
  const entries: ActionJournalEntryRecord[] = [];
  const sealedPath = join(journalDir, SEALED_SEGMENT_NAME);
  // A present sealed segment that is unreadable, torn or malformed refuses: it is never
  // silently replaced by the backup. Only an absent sealed segment falls back to the backup.
  let hasSealed: boolean;
  try {
    hasSealed = await pathExists(sealedPath);
  } catch {
    return null;
  }
  if (hasSealed) {
    try {
      const read = await readSegment(sealedPath);
      if (read.tornTailBytes > 0) {
        return null;
      }
      for (const raw of read.entries) {
        const record = parseSegmentRecord(raw);
        if (record === null) {
          return null;
        }
        entries.push(record);
      }
    } catch {
      return null;
    }
  } else {
    const restored = await readEntriesFromBackup(stateDir);
    if (restored === null) {
      return null;
    }
    entries.push(...restored);
  }
  const sealedCount = entries.length;
  const activePath = join(journalDir, ACTIVE_SEGMENT_NAME);
  let activePresent = false;
  try {
    // A missing active segment contributes nothing; a present one that is unreadable or torn refuses.
    activePresent = await pathExists(activePath);
    if (activePresent) {
      const read = await readSegment(activePath);
      if (read.tornTailBytes > 0) {
        return null;
      }
      for (const raw of read.entries) {
        const record = parseSegmentRecord(raw);
        if (record === null) {
          return null;
        }
        entries.push(record);
      }
    }
  } catch {
    return null;
  }
  // Cross-check against the pre-migration backup: a short sealed segment (cut at a line
  // boundary) must never be accepted as the whole journal.
  try {
    const backups = (await fs.readdir(stateDir)).filter((name) => name.startsWith(BACKUP_PREFIX));
    if (backups.length > 0) {
      const backup = await readEntriesFromBackup(stateDir);
      if (backup === null || backup.length > entries.length) {
        return null;
      }
      for (let index = 0; index < backup.length; index += 1) {
        if (
          JSON.stringify(storageShape(backup[index] as ActionJournalEntryRecord)) !==
          JSON.stringify(storageShape(entries[index] as ActionJournalEntryRecord))
        ) {
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return { entries, sealedCount, sealedPresent: hasSealed, activePresent };
}

/** Read the pre-migration hardlink backup as the legacy array. Returns `null` when unreadable. */
async function readEntriesFromBackup(stateDir: string): Promise<ActionJournalEntryRecord[] | null> {
  let backupName: string | null = null;
  try {
    const names = (await fs.readdir(stateDir)).filter((name) => name.startsWith(BACKUP_PREFIX)).sort();
    backupName = names.length > 0 ? (names[names.length - 1] as string) : null;
  } catch {
    return null;
  }
  if (backupName === null) {
    return null;
  }
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(join(stateDir, backupName));
  } catch {
    return null;
  }
  const inspected = inspectVersionedRecordListBytes(bytes, parseVersionedJournalEntryStateRecord);
  return inspected.status === 'ok' ? [...inspected.records] : null;
}

/**
 * Read every entry of a segmented journal under its manifest: the sealed segments in manifest
 * order, then the active segment, in file order. Returns `null` when a segment is unreadable or
 * any record is malformed or of an unknown version.
 */
async function readSegmentedEntries(
  journalDir: string,
  manifest: JournalManifest,
): Promise<ActionJournalEntryRecord[] | null> {
  const entries: ActionJournalEntryRecord[] = [];
  for (const ref of manifest.sealed) {
    try {
      const sealedPath = join(journalDir, ref.file);
      const read = await readSegment(sealedPath);
      // A sealed segment must hold no torn tail and exactly the manifest's byte length and entry
      // count; a truncated or torn segment is unreadable, never an incomplete-but-accepted journal.
      if (read.tornTailBytes > 0 || read.scannedBytes !== ref.byteLength || read.entries.length !== ref.entryCount) {
        return null;
      }
      for (const raw of read.entries) {
        const record = parseSegmentRecord(raw);
        if (record === null) {
          return null;
        }
        entries.push(record);
      }
      // The sealed index must match the manifest reference and the segment's own lines.
      const index = await readSealedIndex(join(journalDir, ref.idxFile));
      await verifySealedSegmentIndex(sealedPath, index, ref);
    } catch {
      return null;
    }
  }
  try {
    const activePath = join(journalDir, manifest.active);
    // A missing active segment contributes nothing; a present one that is unreadable or torn refuses.
    if (await pathExists(activePath)) {
      const read = await readSegment(activePath);
      if (read.tornTailBytes > 0) {
        return null;
      }
      for (const raw of read.entries) {
        const record = parseSegmentRecord(raw);
        if (record === null) {
          return null;
        }
        entries.push(record);
      }
    }
  } catch {
    return null;
  }
  return entries;
}

/** Equal total count, equal `id` set, and per-attempt ordered deep-equal entry lists. */
function entriesMatch(left: readonly ActionJournalEntryRecord[], right: readonly ActionJournalEntryRecord[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftIds = new Set(left.map((entry) => entry.id));
  const rightIds = new Set(right.map((entry) => entry.id));
  if (leftIds.size !== rightIds.size) {
    return false;
  }
  for (const id of rightIds) {
    if (!leftIds.has(id)) {
      return false;
    }
  }
  const byAttempt = (entries: readonly ActionJournalEntryRecord[]): Map<string, ActionJournalEntryRecord[]> => {
    const map = new Map<string, ActionJournalEntryRecord[]>();
    for (const entry of entries) {
      const list = map.get(entry.attemptId);
      if (list === undefined) {
        map.set(entry.attemptId, [entry]);
      } else {
        list.push(entry);
      }
    }
    return map;
  };
  const leftByAttempt = byAttempt(left);
  const rightByAttempt = byAttempt(right);
  if (leftByAttempt.size !== rightByAttempt.size) {
    return false;
  }
  for (const [attemptId, rightList] of rightByAttempt) {
    const leftList = leftByAttempt.get(attemptId);
    if (leftList === undefined || leftList.length !== rightList.length) {
      return false;
    }
    for (let index = 0; index < rightList.length; index += 1) {
      const leftEntry = leftList[index] as ActionJournalEntryRecord;
      const rightEntry = rightList[index] as ActionJournalEntryRecord;
      if (JSON.stringify(storageShape(leftEntry)) !== JSON.stringify(storageShape(rightEntry))) {
        return false;
      }
    }
  }
  return true;
}

function attemptCountOf(entries: readonly ActionJournalEntryRecord[]): number {
  return new Set(entries.map((entry) => entry.attemptId)).size;
}

/** Build the sealed segment index (sorted unique ids, per-attempt byte ranges) from a readback. */
function buildSealedIndex(
  entries: readonly ActionJournalEntryRecord[],
  lineByteLengths: readonly number[],
): { index: SealedSegmentIndex; byteLength: number } {
  const ids = [...new Set(entries.map((entry) => entry.id))].sort(compareCodeUnits);
  const byAttempt: Record<string, { segment: string; offset: number; length: number }[]> = {};
  let offset = 0;
  entries.forEach((entry, position) => {
    const length = lineByteLengths[position] ?? 0;
    const ranges = byAttempt[entry.attemptId];
    const range = { segment: SEALED_SEGMENT_NAME, offset, length };
    if (ranges === undefined) {
      byAttempt[entry.attemptId] = [range];
    } else {
      ranges.push(range);
    }
    offset += length;
  });
  return {
    index: { schemaVersion: 1 as const, ids, byAttempt },
    byteLength: offset,
  };
}

/** Remove the files a failed migration created, best effort, then fsync `journal/`. */
async function removeCreatedSegmentFiles(journalDir: string): Promise<void> {
  await Promise.all(
    [SEALED_SEGMENT_NAME, SEALED_INDEX_NAME, ACTIVE_SEGMENT_NAME].map((name) =>
      fs.unlink(join(journalDir, name)).catch(() => undefined),
    ),
  );
  await fsyncDirectory(journalDir).catch(() => undefined);
}

/**
 * Migrate a legacy `journal.json` into the segmented journal layout. Never throws on a refusal;
 * a `hooks.afterStep` failure does propagate (it simulates a crash).
 */
export async function migrateJournalToSegments(stateDir: string, options: JournalMigrationOptions): Promise<JournalMigrationResult> {
  const hooks = options.hooks ?? {};
  const journalDir = join(stateDir, 'journal');
  try {
    return await withFileLock(
      join(stateDir, 'journal.json.lock'),
      async () => {
        try {
          return await runMigration(stateDir, journalDir, options, hooks);
        } catch (error: unknown) {
          // Keep the marker: only the outer catch may unwrap a hook failure (it must propagate
          // raw, simulating a crash); every other unexpected error is a typed io-error refusal.
          if (error instanceof StepHookAborted) {
            throw error;
          }
          return { status: 'refused', reason: 'io-error' } as const;
        }
      },
      { timeoutMs: options.lockTimeoutMs ?? JOURNAL_APPEND_LOCK_TIMEOUT_MS },
    );
  } catch (error: unknown) {
    if (error instanceof StepHookAborted) {
      throw error.hookError;
    }
    if (error instanceof FileLockTimeoutError) {
      return { status: 'refused', reason: 'lock-timeout' };
    }
    // An unexpected error from acquiring or releasing the lock itself (for example a filesystem
    // error raised by withFileLock) is a typed refusal, never a rethrow.
    return { status: 'refused', reason: 'io-error' };
  }
}

async function runMigration(
  stateDir: string,
  journalDir: string,
  options: JournalMigrationOptions,
  hooks: JournalMigrationHooks,
): Promise<JournalMigrationResult> {
  const stamp = journalBackupName(options.nowIso);
  const backupPath = join(stateDir, stamp);
  const journalJsonPath = join(stateDir, 'journal.json');

  // Step 1: classify and read the legacy journal.
  let entries: ActionJournalEntryRecord[];
  let resumed = false;
  let rebuild: SegmentRebuild | null = null;
  try {
    const detected = await detectJournalMode(stateDir);
    if (detected.kind === 'segmented') {
      return { status: 'refused', reason: 'already-segmented' };
    }
    if (await isDirectory(journalDir)) {
      return { status: 'refused', reason: 'partial-journal-dir' };
    }
    const legacy = await readLegacyEntries(stateDir);
    if (legacy === null) {
      return { status: 'refused', reason: 'legacy-unreadable' };
    }
    entries = legacy;
  } catch (error: unknown) {
    if (!(error instanceof JournalModeError)) {
      return { status: 'refused', reason: 'io-error' };
    }
    if (error.code !== 'sentinel-without-manifest') {
      return { status: 'refused', reason: 'mode-conflict' };
    }
    // Half-migrated state (crash after the sentinel rename, before the manifest): resume by
    // rebuilding the entry array from `journal/` (or the backup) and redoing steps 2..6.
    const rebuilt = await rebuildEntriesWithoutManifest(stateDir, journalDir);
    if (rebuilt === null) {
      return { status: 'refused', reason: 'legacy-unreadable' };
    }
    entries = rebuilt.entries;
    rebuild = rebuilt;
    resumed = true;
  }
  await runHook(hooks, '1');

  // Step 2: create journal/ with the sealed segment, its index and an empty active segment,
  // every file fsynced and the directory fsynced — without any manifest yet.
  await fs.mkdir(journalDir, { recursive: true });
  await fsyncDirectory(stateDir);
  // On resume an already-present sealed segment was verified by the rebuild and is reused as is;
  // it is never rewritten in place, and the active segment is never truncated. Any file written
  // here goes through temp + fsync + rename + fsync of the parent.
  const reuseSealed = rebuild?.sealedPresent === true;
  const sealedSource = rebuild === null ? entries : entries.slice(0, rebuild.sealedCount);
  const activeEntries = rebuild === null ? [] : entries.slice(rebuild.sealedCount);
  if (!reuseSealed) {
    await writeSegmentFile(journalDir, SEALED_SEGMENT_NAME, sealedSource);
  }
  const sealedRead = await readSegment(join(journalDir, SEALED_SEGMENT_NAME));
  if (sealedRead.tornTailBytes > 0) {
    if (!resumed) {
      await removeCreatedSegmentFiles(journalDir);
    }
    return { status: 'refused', reason: 'verify-mismatch' };
  }
  const parsedSealed: ActionJournalEntryRecord[] = [];
  for (const raw of sealedRead.entries) {
    const parsed = parseSegmentedJournalEntryStateRecord(raw);
    if (parsed.status !== 'ok') {
      if (!resumed) {
        await removeCreatedSegmentFiles(journalDir);
      }
      return { status: 'refused', reason: 'verify-mismatch' };
    }
    parsedSealed.push(parsed.record);
  }
  const sealed = buildSealedIndex(parsedSealed, sealedRead.lineByteLengths);
  await writeSealedIndex(join(journalDir, SEALED_INDEX_NAME), sealed.index);
  if (rebuild === null || !rebuild.activePresent) {
    await createEmptyFileDurably(journalDir, ACTIVE_SEGMENT_NAME);
  }
  await fsyncDirectory(journalDir);
  await runHook(hooks, '2');

  // Step 3: verify the segments against the parsed legacy entries.
  const verifyTarget =
    hooks.verifyDropEntryIndex !== undefined
      ? parsedSealed.filter((_, index) => index !== hooks.verifyDropEntryIndex)
      : parsedSealed;
  if (!entriesMatch([...verifyTarget, ...activeEntries], entries)) {
    if (!resumed) {
      await removeCreatedSegmentFiles(journalDir);
    }
    return { status: 'refused', reason: 'verify-mismatch' };
  }
  await runHook(hooks, '3');

  // Step 4: hardlink backup of the legacy file (skipped on resume: the sealed segment already
  // carries the pre-migration entries, and journal.json is already the sentinel).
  let backupName: string | undefined;
  if (!resumed) {
    // A backup from an aborted earlier attempt is kept as-is: it hardlinks the same legacy bytes.
    if (!(await pathExists(backupPath))) {
      await fs.link(journalJsonPath, backupPath);
    } else {
      // Trust an existing same-stamp backup only if it is the same file or holds identical bytes.
      const [backupStat, legacyStat] = await Promise.all([fs.stat(backupPath), fs.stat(journalJsonPath)]);
      const sameInode = backupStat.ino === legacyStat.ino && backupStat.dev === legacyStat.dev;
      if (!sameInode) {
        const [backupBytes, legacyBytes] = await Promise.all([fs.readFile(backupPath), fs.readFile(journalJsonPath)]);
        if (!backupBytes.equals(legacyBytes)) {
          if (!resumed) {
            await removeCreatedSegmentFiles(journalDir);
          }
          return { status: 'refused', reason: 'verify-mismatch' };
        }
      }
    }
    backupName = stamp;
    await fsyncDirectory(stateDir);
  } else {
    try {
      await fs.access(backupPath);
      backupName = stamp;
    } catch {
      const existing = (await fs.readdir(stateDir)).filter((name) => name.startsWith(BACKUP_PREFIX)).sort();
      backupName = existing.length > 0 ? (existing[existing.length - 1] as string) : undefined;
    }
  }
  await runHook(hooks, '4');

  // Step 5: swap journal.json to the sentinel.
  await renameDurably(stateDir, 'journal.json', JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]));
  await runHook(hooks, '5');

  // Step 6: only now write the manifest and fsync journal/.
  const manifest = {
    schemaVersion: 1 as const,
    generation: 1,
    active: ACTIVE_SEGMENT_NAME,
    sealed: [
      {
        file: SEALED_SEGMENT_NAME,
        idxFile: SEALED_INDEX_NAME,
        entryCount: parsedSealed.length,
        byteLength: sealed.byteLength,
      },
    ],
  };
  await writeManifest(join(journalDir, MANIFEST_FILE_NAME), manifest);
  await fsyncDirectory(journalDir);
  await runHook(hooks, '6');

  return {
    status: 'migrated',
    entryCount: entries.length,
    attemptCount: attemptCountOf(entries),
    ...(backupName === undefined ? {} : { backupName }),
  };
}

/**
 * Roll a segmented journal back to the legacy `journal.json` array, keeping every entry appended
 * after the migration. `journal/` is renamed aside, never deleted. Never throws on a refusal; a
 * `hooks.afterStep` failure does propagate (it simulates a crash).
 */
export async function rollbackJournalSegments(stateDir: string, options: JournalMigrationOptions): Promise<JournalMigrationResult> {
  const hooks = options.hooks ?? {};
  const journalDir = join(stateDir, 'journal');
  try {
    return await withFileLock(
      join(stateDir, 'journal.json.lock'),
      async () => {
        try {
          return await runRollback(stateDir, journalDir, options, hooks);
        } catch (error: unknown) {
          // Keep the marker: only the outer catch may unwrap a hook failure (it must propagate
          // raw, simulating a crash); every other unexpected error is a typed io-error refusal.
          if (error instanceof StepHookAborted) {
            throw error;
          }
          return { status: 'refused', reason: 'io-error' } as const;
        }
      },
      { timeoutMs: options.lockTimeoutMs ?? JOURNAL_APPEND_LOCK_TIMEOUT_MS },
    );
  } catch (error: unknown) {
    if (error instanceof StepHookAborted) {
      throw error.hookError;
    }
    if (error instanceof FileLockTimeoutError) {
      return { status: 'refused', reason: 'lock-timeout' };
    }
    // An unexpected error from acquiring or releasing the lock itself (for example a filesystem
    // error raised by withFileLock) is a typed refusal, never a rethrow.
    return { status: 'refused', reason: 'io-error' };
  }
}

async function runRollback(
  stateDir: string,
  journalDir: string,
  options: JournalMigrationOptions,
  hooks: JournalMigrationHooks,
): Promise<JournalMigrationResult> {
  const journalJsonPath = join(stateDir, 'journal.json');
  const manifestPath = join(journalDir, MANIFEST_FILE_NAME);

  // Step 1: classify. Segmented, sentinel-without-manifest, or legacy-with-residue roll back;
  // anything else refuses.
  let entries: ActionJournalEntryRecord[];
  let hasManifest = false;
  try {
    const detected = await detectJournalMode(stateDir);
    if (detected.kind === 'segmented') {
      hasManifest = true;
      const read = await readSegmentedEntries(journalDir, detected.manifest);
      if (read === null) {
        return { status: 'refused', reason: 'segment-unreadable' };
      }
      entries = read;
    } else if (await isDirectory(journalDir)) {
      // Legacy journal.json beside journal/ residue (a migration crash before the sentinel
      // rename, or a prior rollback): move the residue aside and report the legacy journal,
      // which is intact, as restored.
      await fs.rename(journalDir, join(stateDir, journalRolledBackDirName(options.nowIso)));
      await fsyncDirectory(stateDir);
      await runHook(hooks, '1');
      return { status: 'rolled-back', entryCount: 0, attemptCount: 0 };
    } else {
      return { status: 'refused', reason: 'not-segmented' };
    }
  } catch (error: unknown) {
    if (error instanceof StepHookAborted) {
      throw error;
    }
    if (!(error instanceof JournalModeError)) {
      return { status: 'refused', reason: 'io-error' };
    }
    if (error.code === 'sentinel-without-manifest') {
      const rebuilt = await rebuildEntriesWithoutManifest(stateDir, journalDir);
      if (rebuilt === null) {
        return { status: 'refused', reason: 'segment-unreadable' };
      }
      entries = rebuilt.entries;
    } else {
      // Every other ambiguous segmented state (an invalid or orphaned manifest) fails closed
      // without modifying anything.
      return { status: 'refused', reason: 'segment-unreadable' };
    }
  }
  await runHook(hooks, '1');

  // Step 2 is the read above: every record was validated, or we refused without touching
  // MANIFEST.json or journal.json.
  await runHook(hooks, '2');

  // Step 3: write the rebuilt legacy array to a temp file, fsync, read it back and verify.
  const tempName = `.journal.json.rollback-${randomUUID()}.tmp`;
  const tempPath = join(stateDir, tempName);
  const payload = `${JSON.stringify(entries.map(storageShape))}\n`;
  try {
    const tempHandle = await fs.open(tempPath, 'wx');
    try {
      await tempHandle.writeFile(payload, 'utf8');
      await tempHandle.datasync();
    } finally {
      await tempHandle.close();
    }
  } catch {
    await fs.unlink(tempPath).catch(() => undefined);
    return { status: 'refused', reason: 'io-error' };
  }
  try {
    const readBack = await readLegacyTempEntries(tempPath);
    if (readBack === null || !entriesMatch(readBack, entries)) {
      await fs.unlink(tempPath).catch(() => undefined);
      return { status: 'refused', reason: 'verify-mismatch' };
    }
  } catch {
    await fs.unlink(tempPath).catch(() => undefined);
    return { status: 'refused', reason: 'io-error' };
  }
  await runHook(hooks, '3');

  // Step 4: remove the manifest first so readers and appenders fail closed during the swap.
  if (hasManifest) {
    await fs.unlink(manifestPath);
    await fsyncDirectory(journalDir);
  }
  await runHook(hooks, '4');

  // Step 5: rename the temp file over journal.json.
  await fs.rename(tempPath, journalJsonPath);
  await fsyncDirectory(stateDir);
  await runHook(hooks, '5');

  // Step 6: move journal/ aside (never deleting segment data).
  await fs.rename(journalDir, join(stateDir, journalRolledBackDirName(options.nowIso)));
  await fsyncDirectory(stateDir);
  await runHook(hooks, '6');

  return {
    status: 'rolled-back',
    entryCount: entries.length,
    attemptCount: attemptCountOf(entries),
  };
}

/** Parse the rollback temp file back with the legacy record parser. Never throws. */
async function readLegacyTempEntries(tempPath: string): Promise<ActionJournalEntryRecord[] | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(tempPath);
  } catch {
    return null;
  }
  const inspected = inspectVersionedRecordListBytes(bytes, parseVersionedJournalEntryStateRecord);
  return inspected.status === 'ok' ? [...inspected.records] : null;
}



// @generated adapter stub — signature-matched for step 4 (no behaviour).
/**
 * EvidenceAssessmentRepositoryAdapter implements EvidenceAssessmentRepositoryPort.
 * Records live in memory by default and persist as JSON via atomic
 * temp-file-then-rename writes under an exclusive lock when `stateDir` is configured.
 * With `readOnly` the store never writes: an unreadable file is a read
 * error with no quarantine copy, and every save is refused.
 */

import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import {
  declaredFindingDisposition,
  declaredReceiptSubject,
  declaredReviewFinding,
  declaredVerificationReceipt,
  readReviewDiagnostics,
  type EvidenceAssessmentRecord,
  type ReviewReceiptRecord,
} from '../../domain/evidence-records.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../../application/ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import { dropUnknownReceiptKeys } from '../../domain/entities/ReviewReceipt.js';
import { assertStoreWritable, inspectRecordListBytes, rejectUnreadableStateFile, StateFileUnreadableReadOnlyError, withFileLock, writeBytesAtomically } from './file-store.js';
import {
  appendKeyedDeltaLine,
  KEYED_DELTA_COMPACT_BYTES,
  KEYED_DELTA_COMPACT_RECORDS,
  keyedDeltaExists,
  KEYED_DELTA_MAX_BYTES,
  KEYED_DELTA_MAX_LINE_BYTES,
  keyedDeltaLineBytes,
  keyedDeltaPath,
  readKeyedDelta,
  relateKeyedDelta,
  removeKeyedDelta,
  type KeyedDeltaRead,
  type KeyedSnapshotIdentity,
} from './keyed-delta.js';

/**
 * Where the store reports how long its file work takes. Each member is called when that work starts and
 * returns the callback that ends it. A callback that throws never changes a read, a save or an error.
 */
export interface AssessmentStoreTiming {
  /** One merged read of the snapshot and its delta. */
  readonly read: () => () => void;
  /** One write: the snapshot's atomic replacement or one delta append. */
  readonly write: () => () => void;
  /** One wait for the store's lock, up to the moment it is held or the wait failed. */
  readonly lockWait: () => () => void;
}

/** Starts one measurement; the returned callback ends it once. Neither ever throws. */
function startTiming(start: (() => () => void) | undefined): () => void {
  let finish: (() => void) | undefined;
  try {
    finish = start?.();
  } catch {
    return () => {};
  }
  return () => {
    const end = finish;
    finish = undefined;
    try {
      end?.();
    } catch {
      // Timing never affects the store.
    }
  };
}

export interface EvidenceAssessmentRepositoryOptions {
  /** When set, assessments are also persisted as `assessments.json`. */
  readonly stateDir?: string;
  /**
   * Read-only (telemetry plan §3.3): an unreadable file is a read error with no quarantine copy
   * (`StateFileUnreadableReadOnlyError`), and every write throws `ReadOnlyStateStoreError`.
   */
  readonly readOnly?: boolean;
  /**
   * Delta appends: a save appends one durable line to `assessments.json.delta` instead of rewriting the
   * whole snapshot. Defaults to `FLEET_ASSESSMENT_DELTA=1`. Reading and compacting a delta never depend
   * on it: a present delta is always read, and a save with appends off folds it back into the snapshot.
   */
  readonly deltaAppend?: boolean;
  /** Reports how long reads, writes and lock waits take; absent measures nothing. */
  readonly timing?: AssessmentStoreTiming;
  /**
   * The largest `assessments.json` that is read or written, in bytes: a positive safe integer, else
   * {@link ASSESSMENT_SNAPSHOT_MAX_BYTES}. Set by tests.
   */
  readonly snapshotMaxBytes?: number;
  /**
   * Told once per instance when a snapshot that is read or about to be written is at 80 % of the limit or
   * more, while there is still room to act. A failing listener never changes the store's answer.
   */
  readonly onSnapshotNearLimit?: (bytes: number, maxBytes: number) => void;
}

/** The largest snapshot that is read or written. */
export const ASSESSMENT_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;

/** The share of the limit from which {@link EvidenceAssessmentRepositoryOptions.onSnapshotNearLimit} is told. */
const SNAPSHOT_ALERT_SHARE = 0.8;

/** The snapshot is, or would become, larger than the limit: it was neither read in full nor written. */
export class AssessmentSnapshotTooLargeError extends Error {
  constructor() {
    super('the assessments snapshot is over the size limit; it was refused and the snapshot was not changed');
    this.name = 'AssessmentSnapshotTooLargeError';
  }
}

/** The delta cannot take another line and could not be folded; the save is refused and nothing was written. */
export class AssessmentDeltaFullError extends Error {
  constructor() {
    super('the assessments delta is full and could not be folded into the snapshot; the save was refused; run state compact-assessments');
    this.name = 'AssessmentDeltaFullError';
  }
}

/** The fixed code reported when a compaction after an acknowledged save failed. */
export const ASSESSMENT_DELTA_COMPACTION_FAILED = 'delta-compaction-failed';

/**
 * The fixed code reported when the snapshot was committed (so the save stands) but removing the delta
 * afterwards failed. The leftover delta's records are all in the snapshot; the exact-match rule folds or
 * consumes it later.
 */
export const ASSESSMENT_DELTA_CLEANUP_FAILED = 'delta-cleanup-failed';

/** What a save answers when the snapshot commit that stood in for a delta append failed. */
function fallbackRefusal(error: unknown): Error {
  return error instanceof AssessmentSnapshotTooLargeError ? error : new AssessmentDeltaFullError();
}

type AssessmentDeltaWarningCode = typeof ASSESSMENT_DELTA_COMPACTION_FAILED | typeof ASSESSMENT_DELTA_CLEANUP_FAILED;

/** A merged view of the snapshot and its delta. */
interface MergedAssessments {
  readonly map: Map<string, EvidenceAssessmentRecord>;
  readonly identity: KeyedSnapshotIdentity | null;
  readonly delta: KeyedDeltaRead<EvidenceAssessmentRecord> | null;
  readonly state: 'none' | 'applied' | 'consumed';
}

interface SnapshotRead {
  readonly map: Map<string, EvidenceAssessmentRecord>;
  readonly identity: KeyedSnapshotIdentity | null;
}

/**
 * The last parse of each `assessments.json`, keyed by the exact bytes it came from. The shared map is never handed
 * out or changed: callers get a new Map, and records leave through `copyRecord`.
 */
interface ParsedSnapshotEntry {
  readonly bytes: Buffer;
  readonly map: Map<string, EvidenceAssessmentRecord>;
  /** Device, inode, size, and nanosecond modification and change times of the file the bytes came from. */
  identity: string;
  /** True when that file was settled (see {@link SETTLED_AFTER_MS}) when it was read, so the identity alone can be trusted. */
  settled: boolean;
}
/**
 * A file whose modification and change times were both older than this when it was read is "settled": a read that
 * finds the same identity (device, inode, size, both times to the nanosecond) may use the cached parse without
 * reading the file. Every writer replaces the file by rename, which gives it a new inode and times after the read
 * that cached it. A file changed more recently is never trusted by identity (timestamp granularity could hide a
 * second rewrite): it is read and compared byte for byte. A read under the write lock never takes the identity
 * shortcut, because a save rewrites the file from what it read.
 */
const SETTLED_AFTER_MS = 2_000;
const parsedSnapshots = new Map<string, ParsedSnapshotEntry>();
const PARSED_SNAPSHOT_LIMIT = 4;

/**
 * The validated snapshot a deltaAppend adapter retains: the file is not rewritten between appends. It is trusted
 * only by a read outside the write lock, and only under the settled rule of {@link SETTLED_AFTER_MS}: the same
 * device, inode, size, and nanosecond modification and change times, both older than the settle window. A read
 * under the write lock never takes it (a save or a compaction rewrites the whole file from what it read).
 */
/** The retained map is the one `parsedSnapshots` holds (never handed out or changed): callers get copies. */
const retainedSnapshots = new Map<string, { bigIdentity: string; settled: boolean; map: Map<string, EvidenceAssessmentRecord> }>();

const STATE_FILE = 'assessments.json';

/**
 * Reads the handle to its end, taking at most `maxBytes` plus one byte from it; a file that has more than
 * `maxBytes` is refused. `expectedSize` only sizes the first buffer: the file may have changed since.
 */
async function readWithinLimit(
  handle: Awaited<ReturnType<typeof fs.open>>,
  expectedSize: number,
  maxBytes: number,
): Promise<Buffer> {
  const ceiling = maxBytes + 1;
  let buffer = Buffer.allocUnsafe(Math.min(expectedSize + 1, ceiling));
  let length = 0;
  for (;;) {
    if (length === buffer.length) {
      if (length === ceiling) {
        throw new AssessmentSnapshotTooLargeError();
      }
      const larger = Buffer.allocUnsafe(Math.min(buffer.length * 2, ceiling));
      buffer.copy(larger);
      buffer = larger;
    }
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
    if (bytesRead === 0) {
      return buffer.subarray(0, length);
    }
    length += bytesRead;
  }
}

/**
 * A copy of a stored receipt. The optional `diagnostics` are kept only in the form `ReviewReceipt` accepts
 * (exactly the declared fields, on an unknown receipt); otherwise the key is left out and the receipt stays.
 * The subject and each finding keep their declared fields only. A receipt that is not an object with findings
 * throws here, which makes the store unreadable.
 */
function copyReviewReceipt(receipt: ReviewReceiptRecord): ReviewReceiptRecord {
  const declared = dropUnknownReceiptKeys(receipt);
  const { diagnostics: rawDiagnostics, ...rest } = declared;
  const diagnostics = declared.result === 'unknown' ? readReviewDiagnostics(rawDiagnostics) : null;
  return {
    // Kept diagnostics stay at their place among the keys: a receipt as `ReviewReceipt` stores it is written back unchanged.
    ...(diagnostics === null ? rest : { ...declared, diagnostics }),
    ...(declared.subject === undefined ? {} : { subject: declaredReceiptSubject(declared.subject) }),
    findings: receipt.findings.map(declaredReviewFinding),
  };
}

function copyRecord(record: EvidenceAssessmentRecord): EvidenceAssessmentRecord {
  return {
    ...record,
    requiredChecks: [...record.requiredChecks],
    verificationReceipts: record.verificationReceipts.map(declaredVerificationReceipt),
    reviewReceipts: record.reviewReceipts.map(copyReviewReceipt),
    findingDispositions: record.findingDispositions.map(declaredFindingDisposition),
    blockers: [...record.blockers],
  };
}

function isAssessmentRecord(value: unknown): value is EvidenceAssessmentRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<EvidenceAssessmentRecord>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.revision === 'number' &&
    Array.isArray(candidate.requiredChecks) &&
    Array.isArray(candidate.verificationReceipts) &&
    Array.isArray(candidate.reviewReceipts) &&
    Array.isArray(candidate.findingDispositions) &&
    Array.isArray(candidate.blockers)
  );
}

/** The reader's record parser, shared with `fleet-v2 state check`. */
export function parseAssessmentStateRecord(raw: unknown): EvidenceAssessmentRecord | undefined {
  if (!isAssessmentRecord(raw)) {
    return undefined;
  }
  try {
    return copyRecord(raw);
  } catch {
    return undefined;
  }
}

export class EvidenceAssessmentRepositoryAdapter implements EvidenceAssessmentRepositoryPort {
  private readonly inMemoryAssessments = new Map<string, EvidenceAssessmentRecord>();

  private compactionFailureCount = 0;
  private deltaCleanupFailureCount = 0;
  private lastCompactionFailureCode: AssessmentDeltaWarningCode | null = null;

  private nearLimitReported = false;

  constructor(private readonly options: EvidenceAssessmentRepositoryOptions = {}) {}

  private noteSnapshotSize(bytes: number): void {
    const maxBytes = this.snapshotMaxBytes;
    if (this.nearLimitReported || bytes < maxBytes * SNAPSHOT_ALERT_SHARE) {
      return;
    }
    this.nearLimitReported = true;
    try {
      this.options.onSnapshotNearLimit?.(bytes, maxBytes);
    } catch {
      // The alert never affects the store.
    }
  }

  /** Compactions that failed after an acknowledged save (the save itself stood). */
  get compactionFailures(): number {
    return this.compactionFailureCount;
  }

  /** Saves that were committed to the snapshot but whose delta could not be removed afterwards. */
  get deltaCleanupFailures(): number {
    return this.deltaCleanupFailureCount;
  }

  /** The fixed code of the latest such warning, or null. */
  get lastCompactionFailure(): AssessmentDeltaWarningCode | null {
    return this.lastCompactionFailureCode;
  }

  private noteCleanupFailed(): void {
    this.deltaCleanupFailureCount += 1;
    this.lastCompactionFailureCode = ASSESSMENT_DELTA_CLEANUP_FAILED;
  }

  /**
   * Revision-aware update: a write only lands when it moves the stored
   * revision forward, so concurrent writers cannot silently overwrite
   * evidence that a later decision already superseded. Evaluated against
   * the freshly read record inside an exclusive lock.
   */
  async saveAssessment(record: EvidenceAssessmentRecord): Promise<void> {
    assertStoreWritable(this.options.readOnly === true, 'EvidenceAssessmentRepositoryAdapter');
    const stateFilePath = this.stateFilePath;
    if (stateFilePath === null) {
      const existing = this.inMemoryAssessments.get(record.id);
      if (existing !== undefined && record.revision <= existing.revision) {
        throw new EvidenceAssessmentRevisionConflictError(
          record.id,
          record.revision,
          `Optimistic concurrency conflict for assessment ${record.id}: revision ${record.revision} does not advance stored revision ${existing.revision}`,
        );
      }
      this.inMemoryAssessments.set(record.id, copyRecord(record));
      return;
    }

    await this.withStoreLock(stateFilePath, async () => {
      const view = await this.readMerged(stateFilePath, 'exact');
      const existing = view.map.get(record.id);
      if (existing !== undefined && record.revision <= existing.revision) {
        throw new EvidenceAssessmentRevisionConflictError(
          record.id,
          record.revision,
          `Optimistic concurrency conflict for assessment ${record.id}: revision ${record.revision} does not advance stored revision ${existing.revision}`,
        );
      }
      const stored = copyRecord(record);
      const liveDelta = view.state === 'applied' ? view.delta : null;
      if (!this.deltaAppendEnabled) {
        // Appends off: the layout never drifts. Fold any delta into the snapshot with this write.
        await this.saveToSnapshot(stateFilePath, view, stored);
        return;
      }
      const line = JSON.stringify(stored);
      const lineBytes = keyedDeltaLineBytes(line);
      const projected = (liveDelta?.offset ?? 0) + lineBytes + (liveDelta === null ? 512 : 0);
      if (lineBytes > KEYED_DELTA_MAX_LINE_BYTES || projected > KEYED_DELTA_MAX_BYTES) {
        // A delta that could not be read back is never written: this save goes into the snapshot instead.
        // If that fails the save is refused with a fixed reason and nothing grows past the cap.
        // Before the snapshot commit any failure is a refusal; after it the save stands (warning only).
        try {
          await this.saveToSnapshot(stateFilePath, view, stored);
        } catch (error: unknown) {
          throw fallbackRefusal(error);
        }
        return;
      }
      view.map.set(record.id, stored);
      if (view.state === 'consumed') {
        // A compaction landed but its unlink did not: the delta holds nothing the snapshot lacks. It is removed
        // only here, before the append; a snapshot write removes it after its commit, so a refusal keeps it.
        await removeKeyedDelta(stateFilePath);
      }
      const sizeAfter = await this.timedWrite(() => appendKeyedDeltaLine(stateFilePath, liveDelta, view.identity, line));
      // Acknowledged. A compaction failure from here on never changes the outcome.
      const pendingRecords = (liveDelta?.records.length ?? 0) + 1;
      if (pendingRecords >= KEYED_DELTA_COMPACT_RECORDS || sizeAfter >= KEYED_DELTA_COMPACT_BYTES) {
        try {
          if ((await this.commitSnapshot(stateFilePath, view.map, view.identity, true)) === 'cleanup-failed') {
            this.noteCleanupFailed();
          }
        } catch {
          this.compactionFailureCount += 1;
          this.lastCompactionFailureCode = ASSESSMENT_DELTA_COMPACTION_FAILED;
        }
      }
    });
  }

  /**
   * Saves `record` by writing the snapshot; the caller holds the lock. An older revision of it still in the
   * delta is folded first, and the save is refused if the delta cannot be removed: a delta left beside a
   * snapshot holding a newer revision would not match it, and the store would be unreadable.
   */
  private async saveToSnapshot(target: string, view: MergedAssessments, record: EvidenceAssessmentRecord): Promise<void> {
    let base = view;
    if (view.delta?.records.some((pending) => pending.id === record.id) === true) {
      await this.foldIfPending(target);
      base = await this.readMerged(target, 'exact');
    }
    base.map.set(record.id, record);
    if ((await this.commitSnapshot(target, base.map, base.identity, base.delta !== null)) === 'cleanup-failed') {
      this.noteCleanupFailed();
    }
  }

  /** Runs `work` with the store's lock held and reports the wait for it. */
  private async withStoreLock<T>(
    target: string,
    work: () => Promise<T>,
    options?: { readonly timeoutMs: number },
  ): Promise<T> {
    const finishWait = startTiming(this.options.timing?.lockWait);
    try {
      return await withFileLock(
        `${target}.lock`,
        async () => {
          finishWait();
          return work();
        },
        options,
      );
    } finally {
      finishWait();
    }
  }

  private async timedWrite<T>(write: () => Promise<T>): Promise<T> {
    const finishWrite = startTiming(this.options.timing?.write);
    try {
      return await write();
    } finally {
      finishWrite();
    }
  }

  private get snapshotMaxBytes(): number {
    const given = this.options.snapshotMaxBytes;
    return given !== undefined && Number.isSafeInteger(given) && given > 0 ? given : ASSESSMENT_SNAPSHOT_MAX_BYTES;
  }

  private get deltaAppendEnabled(): boolean {
    return this.options.deltaAppend ?? process.env['FLEET_ASSESSMENT_DELTA'] === '1';
  }

  /**
   * Writes the merged records as the snapshot array (the commit point: an atomic rename), then removes the
   * delta. The caller holds the lock. Throws only when the commit did not happen. When the snapshot was
   * replaced but a later step failed (the directory sync inside the write, or removing the delta), the
   * records are committed and this answers `cleanup-failed`; the leftover delta holds nothing the snapshot
   * lacks, so a later read consumes it and a later write or compaction removes it. A snapshot over the size
   * limit is refused before anything is written, so the store never writes one it cannot read back.
   */
  private async commitSnapshot(
    target: string,
    merged: ReadonlyMap<string, EvidenceAssessmentRecord>,
    priorIdentity: KeyedSnapshotIdentity | null,
    removeDelta: boolean,
  ): Promise<'done' | 'cleanup-failed'> {
    // The bytes of `writeJsonAtomically`, built here so their size is checked before the write.
    const bytes = Buffer.from(`${JSON.stringify([...merged.values()], null, 2)}\n`, 'utf8');
    if (bytes.length > this.snapshotMaxBytes) {
      throw new AssessmentSnapshotTooLargeError();
    }
    this.noteSnapshotSize(bytes.length);
    let postCommitFailure = false;
    try {
      try {
        await this.timedWrite(() => writeBytesAtomically(target, bytes));
      } catch (error: unknown) {
        if (!(await this.snapshotReplaced(target, priorIdentity))) {
          throw error;
        }
        postCommitFailure = true;
      }
      if (removeDelta) {
        try {
          await removeKeyedDelta(target);
        } catch {
          postCommitFailure = true;
        }
      }
    } finally {
      retainedSnapshots.delete(target);
    }
    return postCommitFailure ? 'cleanup-failed' : 'done';
  }

  /** True when the snapshot file is no longer the one that was read (the rename landed). */
  private async snapshotReplaced(target: string, prior: KeyedSnapshotIdentity | null): Promise<boolean> {
    try {
      const stat = await fs.stat(target);
      return prior === null || stat.ino !== prior.ino || stat.size !== prior.size || stat.mtimeMs !== prior.mtimeMs;
    } catch {
      return false;
    }
  }

  /**
   * Folds the pending delta into `assessments.json` under the lock, leaving the layout older builds read.
   * The release swap and rollback call this before the served build changes; `state compact-assessments`
   * is the operator's form. A failure throws: the caller refuses, it never proceeds on a failed fold.
   */
  async compactDelta(): Promise<{ readonly outcome: 'none' | 'compacted'; readonly folded: number }> {
    assertStoreWritable(this.options.readOnly === true, 'EvidenceAssessmentRepositoryAdapter');
    const target = this.stateFilePath;
    if (target === null) {
      return { outcome: 'none', folded: 0 };
    }
    // The answer is taken under the lock: a "no delta" seen outside it could be overtaken by a save.
    return this.withStoreLock(target, async () => this.foldIfPending(target));
  }

  private async foldIfPending(target: string): Promise<{ readonly outcome: 'none' | 'compacted'; readonly folded: number }> {
    if (!(await keyedDeltaExists(target))) {
      return { outcome: 'none', folded: 0 };
    }
    const view = await this.readMerged(target, 'exact');
    if (view.delta === null || view.state === 'consumed') {
      // Torn creation (reads as absent) or an already folded delta: nothing to write, just remove it.
      await removeKeyedDelta(target);
      return { outcome: 'compacted', folded: 0 };
    }
    // An explicit fold must leave no delta behind: a failed cleanup is a failure for the operator and the swap.
    if ((await this.commitSnapshot(target, view.map, view.identity, true)) === 'cleanup-failed') {
      throw new Error('the assessments snapshot was written but the delta could not be removed');
    }
    return { outcome: 'compacted', folded: view.delta.records.length };
  }

  /**
   * Folds the pending delta, then runs `work` with the store lock still held, so no save can create a
   * delta in between (release swap and rollback run their repoint inside it). `{ ok: false }` when the
   * fold failed: `work` is not run. An error from `work` itself propagates.
   */
  async withDeltaFolded<T>(
    work: () => Promise<T>,
    options?: { readonly lockTimeoutMs?: number },
  ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
    assertStoreWritable(this.options.readOnly === true, 'EvidenceAssessmentRepositoryAdapter');
    const target = this.stateFilePath;
    if (target === null) {
      return { ok: true, value: await work() };
    }
    let entered = false;
    try {
      return await this.withStoreLock(
        target,
        async () => {
          entered = true;
          try {
            await this.foldIfPending(target);
          } catch {
            return { ok: false as const };
          }
          return { ok: true as const, value: await work() };
        },
        options?.lockTimeoutMs === undefined ? undefined : { timeoutMs: options.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (!entered) {
        return { ok: false };
      }
      throw error;
    }
  }

  async findAssessmentById(assessmentId: string): Promise<EvidenceAssessmentRecord | null> {
    const stateFilePath = this.stateFilePath;
    if (stateFilePath === null) {
      const found = this.inMemoryAssessments.get(assessmentId);
      return found === undefined ? null : copyRecord(found);
    }
    const assessments = (await this.readMerged(stateFilePath)).map;
    const found = assessments.get(assessmentId);
    return found === undefined ? null : copyRecord(found);
  }

  async findAssessmentByHead(candidateHeadSha: string): Promise<EvidenceAssessmentRecord | null> {
    const stateFilePath = this.stateFilePath;
    if (stateFilePath === null) {
      for (const record of this.inMemoryAssessments.values()) {
        if (record.candidateHeadSha === candidateHeadSha) {
          return copyRecord(record);
        }
      }
      return null;
    }
    const assessments = (await this.readMerged(stateFilePath)).map;
    for (const record of assessments.values()) {
      if (record.candidateHeadSha === candidateHeadSha) {
        return copyRecord(record);
      }
    }
    return null;
  }

  private get stateFilePath(): string | null {
    const stateDir = this.options.stateDir;
    return stateDir === undefined ? null : join(stateDir, STATE_FILE);
  }

  /**
   * The merged view. The delta is read first, then the snapshot, so a compaction landing between them shows
   * up as a consumed delta, never as lost records. A pair that does not relate is retried and then fails
   * closed with a refusal that changes nothing.
   */
  private async readMerged(stateFilePath: string, mode: 'cached' | 'exact' = 'cached'): Promise<MergedAssessments> {
    const finishRead = startTiming(this.options.timing?.read);
    try {
      return await this.readMatchingPair(stateFilePath, mode);
    } finally {
      finishRead();
    }
  }

  private async readMatchingPair(stateFilePath: string, mode: 'cached' | 'exact'): Promise<MergedAssessments> {
    let lastDetail = 'the delta does not match the snapshot';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const delta = await readKeyedDelta(stateFilePath, parseAssessmentStateRecord);
      const snapshot = await this.readSnapshot(stateFilePath, mode);
      if (delta === null) {
        return { map: snapshot.map, identity: snapshot.identity, delta: null, state: 'none' };
      }
      // Only the last line of an id counts, and the snapshot must hold exactly that record: a same-revision
      // record with other content means another writer rewrote the snapshot, which is a mismatch.
      const lastLine = new Map<string, EvidenceAssessmentRecord>();
      for (const record of delta.records) {
        lastLine.set(record.id, record);
      }
      const relation = relateKeyedDelta(snapshot.identity, delta, (record) => {
        if (lastLine.get(record.id) !== record) {
          return true;
        }
        const held = snapshot.map.get(record.id);
        return held !== undefined && JSON.stringify(held) === JSON.stringify(record);
      });
      if (relation === 'applied') {
        const map = new Map(snapshot.map);
        for (const record of delta.records) {
          map.set(record.id, record);
        }
        return { map, identity: snapshot.identity, delta, state: 'applied' };
      }
      if (relation === 'consumed') {
        return { map: snapshot.map, identity: snapshot.identity, delta, state: 'consumed' };
      }
      lastDetail = `the delta does not match the snapshot it was written against`;
    }
    throw new StateFileUnreadableReadOnlyError(
      keyedDeltaPath(stateFilePath),
      `${lastDetail}; recovery: stop writers, review ${basename(stateFilePath)}.delta, and if its records are not wanted move it aside (mv ${basename(stateFilePath)}.delta ${basename(stateFilePath)}.delta.orphan); nothing was changed`,
    );
  }

  /**
   * The snapshot and its identity (the opened handle's inode, size and modification time). In `cached` mode
   * (a read outside the write lock) a settled file with an unchanged full identity may be answered from the
   * retained or parsed map; in `exact` mode (every read under the write lock: save, fold, compaction) the file
   * is always read and compared byte for byte.
   */
  private async readSnapshot(stateFilePath: string, mode: 'cached' | 'exact'): Promise<SnapshotRead> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(stateFilePath, 'r');
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        retainedSnapshots.delete(stateFilePath);
        return { map: new Map(), identity: null };
      }
      throw error;
    }
    let buffer: Buffer;
    let identity: KeyedSnapshotIdentity;
    let bigIdentity = '';
    let settled = false;
    try {
      const stat = await handle.stat();
      // Refused from the size alone: no read and no quarantine copy, which would read the whole file.
      if (stat.size > this.snapshotMaxBytes) {
        throw new AssessmentSnapshotTooLargeError();
      }
      this.noteSnapshotSize(stat.size);
      identity = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
      const nowMs = Date.now();
      const big = await handle.stat({ bigint: true });
      bigIdentity = `${big.dev}:${big.ino}:${big.size}:${big.mtimeNs}:${big.ctimeNs}`;
      settled = nowMs - Number((big.mtimeNs > big.ctimeNs ? big.mtimeNs : big.ctimeNs) / 1_000_000n) > SETTLED_AFTER_MS;
      const retained = mode === 'cached' && this.deltaAppendEnabled ? retainedSnapshots.get(stateFilePath) : undefined;
      if (retained?.settled === true && retained.bigIdentity === bigIdentity) {
        return { map: new Map(retained.map), identity };
      }
      const trusted = parsedSnapshots.get(stateFilePath);
      if (mode === 'cached' && trusted?.settled === true && trusted.identity === bigIdentity) {
        return { map: new Map(trusted.map), identity };
      }
      buffer = await readWithinLimit(handle, stat.size, this.snapshotMaxBytes);
    } finally {
      await handle.close();
    }
    return { map: await this.snapshotMap(stateFilePath, buffer, bigIdentity, settled), identity };
  }

  /** The records of the bytes just read, reusing the last parse of identical bytes and keeping this one. */
  private async snapshotMap(
    stateFilePath: string,
    buffer: Buffer,
    bigIdentity: string,
    settled: boolean,
  ): Promise<Map<string, EvidenceAssessmentRecord>> {
    const reused = parsedSnapshots.get(stateFilePath);
    if (reused !== undefined && reused.bytes.equals(buffer)) {
      reused.identity = bigIdentity;
      reused.settled = settled;
      if (this.deltaAppendEnabled) {
        retainedSnapshots.set(stateFilePath, { bigIdentity, settled, map: reused.map });
      }
      return new Map(reused.map);
    }
    const map = await this.parseSnapshot(stateFilePath, buffer);
    parsedSnapshots.delete(stateFilePath);
    const kept = new Map(map);
    parsedSnapshots.set(stateFilePath, { bytes: buffer, map: kept, identity: bigIdentity, settled });
    while (parsedSnapshots.size > PARSED_SNAPSHOT_LIMIT) {
      const oldest = parsedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      parsedSnapshots.delete(oldest);
    }
    if (this.deltaAppendEnabled) {
      retainedSnapshots.set(stateFilePath, { bigIdentity, settled, map: kept });
    }
    return map;
  }

  private async parseSnapshot(
    stateFilePath: string,
    buffer: Buffer,
  ): Promise<Map<string, EvidenceAssessmentRecord>> {
    const map = new Map<string, EvidenceAssessmentRecord>();
    const inspection = inspectRecordListBytes(buffer, parseAssessmentStateRecord);
    if (inspection.status === 'unreadable') {
      return rejectUnreadableStateFile(stateFilePath, inspection.detail, buffer, this.options.readOnly === true);
    }
    for (const item of inspection.records) {
      map.set(item.id, item);
    }
    return map;
  }
}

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
import type {
  EvidenceAssessmentRecord,
} from '../../domain/evidence-records.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../../application/ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import { assertStoreWritable, inspectRecordListBytes, rejectUnreadableStateFile, StateFileUnreadableReadOnlyError, withFileLock, writeJsonAtomically } from './file-store.js';
import {
  appendKeyedDeltaLine,
  KEYED_DELTA_COMPACT_BYTES,
  KEYED_DELTA_COMPACT_RECORDS,
  keyedDeltaExists,
  KEYED_DELTA_MAX_BYTES,
  keyedDeltaLineBytes,
  keyedDeltaPath,
  readKeyedDelta,
  relateKeyedDelta,
  removeKeyedDelta,
  type KeyedDeltaRead,
  type KeyedSnapshotIdentity,
} from './keyed-delta.js';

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

/** The validated snapshot a deltaAppend adapter retains: the file is not rewritten between appends. */
const retainedSnapshots = new Map<string, { identity: KeyedSnapshotIdentity; map: Map<string, EvidenceAssessmentRecord> }>();

const STATE_FILE = 'assessments.json';

function copyRecord(record: EvidenceAssessmentRecord): EvidenceAssessmentRecord {
  return {
    ...record,
    requiredChecks: [...record.requiredChecks],
    verificationReceipts: record.verificationReceipts.map((receipt) => ({ ...receipt })),
    reviewReceipts: record.reviewReceipts.map((receipt) => ({
      ...receipt,
      findings: receipt.findings.map((finding) => ({ ...finding })),
    })),
    findingDispositions: record.findingDispositions.map((disposition) => ({ ...disposition })),
    blockers: [...record.blockers],
  };
}

function isAssessmentRecord(value: unknown): value is EvidenceAssessmentRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { revision?: unknown }).revision === 'number'
  );
}

/** The reader's record parser, shared with `fleet-v2 state check`. */
export function parseAssessmentStateRecord(raw: unknown): EvidenceAssessmentRecord | undefined {
  return isAssessmentRecord(raw) ? copyRecord(raw) : undefined;
}

export class EvidenceAssessmentRepositoryAdapter implements EvidenceAssessmentRepositoryPort {
  private readonly inMemoryAssessments = new Map<string, EvidenceAssessmentRecord>();

  private compactionFailureCount = 0;
  private lastCompactionFailureCode: typeof ASSESSMENT_DELTA_COMPACTION_FAILED | null = null;

  constructor(private readonly options: EvidenceAssessmentRepositoryOptions = {}) {}

  /** Compactions that failed after an acknowledged save (the save itself stood). */
  get compactionFailures(): number {
    return this.compactionFailureCount;
  }

  /** The fixed code of the latest such failure, or null. */
  get lastCompactionFailure(): typeof ASSESSMENT_DELTA_COMPACTION_FAILED | null {
    return this.lastCompactionFailureCode;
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

    const lockPath = `${stateFilePath}.lock`;

    await withFileLock(lockPath, async () => {
      const view = await this.readMerged(stateFilePath);
      if (view.state === 'consumed') {
        // A compaction landed but its unlink did not: the delta holds nothing the snapshot lacks.
        await removeKeyedDelta(stateFilePath);
      }
      const existing = view.map.get(record.id);
      if (existing !== undefined && record.revision <= existing.revision) {
        throw new EvidenceAssessmentRevisionConflictError(
          record.id,
          record.revision,
          `Optimistic concurrency conflict for assessment ${record.id}: revision ${record.revision} does not advance stored revision ${existing.revision}`,
        );
      }
      const stored = copyRecord(record);
      view.map.set(record.id, stored);
      const liveDelta = view.state === 'applied' ? view.delta : null;
      if (!this.deltaAppendEnabled) {
        // Appends off: the layout never drifts. Fold any delta into the snapshot with this write.
        try {
          await writeJsonAtomically(stateFilePath, [...view.map.values()]);
          if (liveDelta !== null || view.state === 'consumed' || view.delta !== null) {
            await removeKeyedDelta(stateFilePath);
          }
        } finally {
          retainedSnapshots.delete(stateFilePath);
        }
        return;
      }
      const line = JSON.stringify(stored);
      const projected = (liveDelta?.offset ?? 0) + keyedDeltaLineBytes(line) + (liveDelta === null ? 512 : 0);
      if (projected > KEYED_DELTA_MAX_BYTES) {
        // A delta that could not be read back is never written: this save goes into the snapshot instead.
        // If that fails the save is refused with a fixed reason and nothing grows past the cap.
        try {
          await this.compactLocked(stateFilePath, view.map);
        } catch {
          throw new AssessmentDeltaFullError();
        }
        return;
      }
      const sizeAfter = await appendKeyedDeltaLine(stateFilePath, liveDelta, view.identity, line);
      // Acknowledged. A compaction failure from here on never changes the outcome.
      const pendingRecords = (liveDelta?.records.length ?? 0) + 1;
      if (pendingRecords >= KEYED_DELTA_COMPACT_RECORDS || sizeAfter >= KEYED_DELTA_COMPACT_BYTES) {
        await this.compactLocked(stateFilePath, view.map).catch(() => {
          this.compactionFailureCount += 1;
          this.lastCompactionFailureCode = ASSESSMENT_DELTA_COMPACTION_FAILED;
        });
      }
    });
  }

  private get deltaAppendEnabled(): boolean {
    return this.options.deltaAppend ?? process.env['FLEET_ASSESSMENT_DELTA'] === '1';
  }

  /** Writes the merged records as the snapshot array, then removes the delta. The caller holds the lock. */
  private async compactLocked(
    target: string,
    merged: ReadonlyMap<string, EvidenceAssessmentRecord>,
  ): Promise<void> {
    try {
      await writeJsonAtomically(target, [...merged.values()]);
      await removeKeyedDelta(target);
    } finally {
      retainedSnapshots.delete(target);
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
    return withFileLock(`${target}.lock`, async () => this.foldIfPending(target));
  }

  private async foldIfPending(target: string): Promise<{ readonly outcome: 'none' | 'compacted'; readonly folded: number }> {
    if (!(await keyedDeltaExists(target))) {
      return { outcome: 'none', folded: 0 };
    }
    const view = await this.readMerged(target);
    if (view.delta === null || view.state === 'consumed') {
      // Torn creation (reads as absent) or an already folded delta: nothing to write, just remove it.
      await removeKeyedDelta(target);
      return { outcome: 'compacted', folded: 0 };
    }
    await this.compactLocked(target, view.map);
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
      return await withFileLock(
        `${target}.lock`,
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
  private async readMerged(stateFilePath: string): Promise<MergedAssessments> {
    let lastDetail = 'the delta does not match the snapshot';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const delta = await readKeyedDelta(stateFilePath, parseAssessmentStateRecord);
      const snapshot = await this.readSnapshot(stateFilePath);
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
   * The snapshot and its identity (the opened handle's inode, size and modification time). A deltaAppend
   * adapter keeps the parsed map while the identity is unchanged, since only an atomic rewrite changes it.
   */
  private async readSnapshot(stateFilePath: string): Promise<SnapshotRead> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(stateFilePath, 'r');
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return { map: new Map(), identity: null };
      }
      throw error;
    }
    let buffer: Buffer;
    let identity: KeyedSnapshotIdentity;
    try {
      const stat = await handle.stat();
      identity = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
      const retained = this.deltaAppendEnabled ? retainedSnapshots.get(stateFilePath) : undefined;
      if (
        retained !== undefined &&
        retained.identity.ino === identity.ino &&
        retained.identity.size === identity.size &&
        retained.identity.mtimeMs === identity.mtimeMs
      ) {
        return { map: new Map(retained.map), identity };
      }
      buffer = await handle.readFile();
    } finally {
      await handle.close();
    }
    const map = await this.parseSnapshot(stateFilePath, buffer);
    if (this.deltaAppendEnabled) {
      retainedSnapshots.set(stateFilePath, { identity, map: new Map(map) });
    }
    return { map, identity };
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

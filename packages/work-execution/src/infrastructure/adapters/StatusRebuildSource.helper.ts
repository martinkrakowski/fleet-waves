/**
 * The two parts a rebuild of the status index needs: a bounded, element by
 * element reader of a JSON array store file, and the accumulator that turns lane
 * run records and journal entries into status events and folds them.
 */
import { constants as fsConstants, promises as fs } from 'node:fs';

import type { IsProxy } from '@fleet/shared';

import { resolveLaneRunBaseBranch } from '../../domain/base-branch.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunStopKeyMode } from '../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import {
  STATUS_PROJECTION_VERSION,
  STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  reduceStatusEvents,
} from '../../domain/status-projection.js';
import type {
  StatusEventRecord,
  StatusSnapshotIndex,
  StatusValidationReason,
} from '../../domain/status-projection.js';

/** The hard cap on one rebuild source file (128 MiB). */
export const STATUS_REBUILD_MAX_SOURCE_BYTES = 128 * 1024 * 1024;
/** The hard cap on one element of a rebuild source file (1 MiB). */
export const STATUS_REBUILD_MAX_ELEMENT_BYTES = 1024 * 1024;

/** The chunk size of the streaming source reader (64 KiB). */
const STREAM_CHUNK_BYTES = 64 * 1024;

/** Why a rebuild or a read refused; never an input value. */
export type LaneRunStatusRebuildRefusalReason =
  | StatusValidationReason
  | 'read-only'
  | 'store-unreadable'
  | 'write-failed'
  | 'lock-busy';

/** The abort of a rebuild: a typed reason, never an input value. */
export class StatusRebuildAbort extends Error {
  constructor(readonly reason: LaneRunStatusRebuildRefusalReason) {
    super('the status rebuild was refused');
    this.name = 'StatusRebuildAbort';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

type SourceRefusal = 'malformed' | 'too-large' | 'store-unreadable';

/** The abort of the streaming source reader. */
class SourceScanAbort extends Error {
  constructor(readonly reason: SourceRefusal) {
    super('the status source was refused');
    this.name = 'SourceScanAbort';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** What one byte means for the element being collected. */
type ScanStep = 'more' | 'opened' | 'element-end' | 'array-end';

function isWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/** The state of one scan over a top-level JSON array, fed chunk by chunk. */
class ArrayScanner {
  private phase: 'before' | 'inside' | 'after' = 'before';
  private depth = 0;
  private inString = false;
  private escaped = false;
  private elementPending = false;
  private elementsEmitted = 0;
  private elementBytes = 0;
  private elementParts: Buffer[] = [];

  constructor(
    private readonly maxElementBytes: number,
    private readonly onElement: (element: unknown) => void | Promise<void>,
  ) {}

  /** Whether the array was opened and closed. */
  get closed(): boolean {
    return this.phase === 'after';
  }

  async scan(chunk: Buffer): Promise<void> {
    let runStart = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      const step = this.step(chunk[index] as number);
      if (step === 'more') {
        continue;
      }
      if (step !== 'opened') {
        this.keep(chunk, runStart, index);
        await this.flush(step);
      }
      runStart = index + 1;
    }
    if (this.phase === 'inside') {
      this.keep(chunk, runStart, chunk.length);
    }
  }

  private step(byte: number): ScanStep {
    if (this.phase === 'before') {
      return this.beforeArray(byte);
    }
    if (this.phase === 'after') {
      return this.afterArray(byte);
    }
    return this.inString ? this.insideString(byte) : this.insideArray(byte);
  }

  private beforeArray(byte: number): ScanStep {
    if (isWhitespaceByte(byte)) {
      return 'more';
    }
    if (byte !== 0x5b) {
      throw new SourceScanAbort('malformed');
    }
    this.phase = 'inside';
    return 'opened';
  }

  private afterArray(byte: number): ScanStep {
    if (!isWhitespaceByte(byte)) {
      throw new SourceScanAbort('malformed');
    }
    return 'more';
  }

  /** Only the quote and the backslash change the state inside a string. */
  private insideString(byte: number): ScanStep {
    if (this.escaped) {
      this.escaped = false;
    } else if (byte === 0x5c) {
      this.escaped = true;
    } else if (byte === 0x22) {
      this.inString = false;
    }
    return 'more';
  }

  private insideArray(byte: number): ScanStep {
    if (isWhitespaceByte(byte)) {
      return 'more';
    }
    // An element left empty by a comma does not parse, so the flush refuses it.
    if (this.depth === 0 && byte === 0x2c) {
      return 'element-end';
    }
    if (this.depth === 0 && byte === 0x5d) {
      return 'array-end';
    }
    this.elementPending = true;
    if (byte === 0x22) {
      this.inString = true;
    } else if (byte === 0x7b || byte === 0x5b) {
      this.depth += 1;
    } else if (byte === 0x7d || byte === 0x5d) {
      this.close();
    }
    return 'more';
  }

  private close(): void {
    this.depth -= 1;
    if (this.depth < 0) {
      throw new SourceScanAbort('malformed');
    }
  }

  private keep(chunk: Buffer, from: number, to: number): void {
    if (to <= from) {
      return;
    }
    this.elementBytes += to - from;
    if (this.elementBytes > this.maxElementBytes) {
      throw new SourceScanAbort('too-large');
    }
    // A copy: the read buffer is used again for the next chunk.
    this.elementParts.push(Buffer.from(chunk.subarray(from, to)));
  }

  private async flush(step: 'element-end' | 'array-end'): Promise<void> {
    const pending = this.elementPending;
    const text = Buffer.concat(this.elementParts, this.elementBytes).toString('utf8');
    this.elementParts = [];
    this.elementBytes = 0;
    this.elementPending = false;
    if (step === 'array-end') {
      this.phase = 'after';
      // An empty array: no element, no refusal.
      if (!pending && this.elementsEmitted === 0) {
        return;
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new SourceScanAbort('malformed');
    }
    this.elementsEmitted += 1;
    await this.onElement(parsed);
  }
}

/** A failure of the file system is a refusal of the store, never a throw. */
async function fromStore<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new SourceScanAbort('store-unreadable');
  }
}

/** Opens without following a symlink or blocking on a FIFO; null when there is no file. */
async function openSource(filePath: string): Promise<fs.FileHandle | null> {
  try {
    return await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return null;
    }
    throw new SourceScanAbort('store-unreadable');
  }
}

async function scanSource(
  handle: fs.FileHandle,
  maxSourceBytes: number,
  scanner: ArrayScanner,
): Promise<void> {
  const stat = await fromStore(() => handle.stat());
  if (!stat.isFile()) {
    throw new SourceScanAbort('store-unreadable');
  }
  if (stat.size > maxSourceBytes) {
    throw new SourceScanAbort('too-large');
  }
  const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const { bytesRead } = await fromStore(() =>
      handle.read(buffer, 0, STREAM_CHUNK_BYTES, position),
    );
    if (bytesRead === 0) {
      break;
    }
    position += bytesRead;
    // Counted as read: the file may have grown since the size was taken.
    if (position > maxSourceBytes) {
      throw new SourceScanAbort('too-large');
    }
    await scanner.scan(buffer.subarray(0, bytesRead));
  }
  if (!scanner.closed) {
    throw new SourceScanAbort('malformed');
  }
}

/**
 * Streams one JSON array from a file and hands each parsed element to
 * `onElement`, in order, waiting for it. The peak working set is one element
 * plus one chunk. A missing file has no element. An error of `onElement`
 * passes through unchanged.
 */
export async function streamJsonArrayElements(
  filePath: string,
  maxSourceBytes: number,
  maxElementBytes: number,
  onElement: (element: unknown) => void | Promise<void>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: SourceRefusal }> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await openSource(filePath);
    if (handle !== null) {
      await scanSource(handle, maxSourceBytes, new ArrayScanner(maxElementBytes, onElement));
    }
    return { ok: true };
  } catch (error: unknown) {
    if (error instanceof SourceScanAbort) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  } finally {
    // Everything was read by now, so an error of the close changes nothing.
    await handle?.close().catch(() => undefined);
  }
}

type StatusChange = Partial<
  Pick<
    StatusEventRecord,
    'state' | 'round' | 'tier' | 'baseBranch' | 'stopMode' | 'prNumber'
  >
>;

/**
 * Folds the rebuild's events into the snapshot index. The events are produced
 * in source order and folded in chunks of at most
 * `STATUS_REDUCE_MAX_EVENTS_PER_CHUNK`, so the pending chunk, the index and a
 * small note per run are the only state the rebuild keeps.
 */
export class StatusRebuildAccumulator {
  private index: StatusSnapshotIndex | undefined;
  private pending: StatusEventRecord[] = [];
  private readonly knownRunIds = new Set<string>();
  private readonly lastRevision = new Map<string, number>();
  private readonly strongestStop = new Map<string, LaneRunStopKeyMode>();
  private eventCount = 0;

  constructor(
    private readonly isProxy: IsProxy,
    private readonly nowMs: number,
    private readonly sink: (event: StatusEventRecord) => Promise<void>,
  ) {}

  /** How many events the sources produced. */
  get events(): number {
    return this.eventCount;
  }

  /**
   * One run of `lane-runs.json`: the run's creation and its pull request.
   *
   * The run store writes each id once, so a repeated id means the file was
   * damaged or edited by hand. It is refused before the second record emits
   * anything, and the old index stays as it is. The next save of the run store
   * writes each id once, after which a rebuild works again.
   */
  async addRun(record: LaneRunRecord): Promise<void> {
    if (this.knownRunIds.has(record.runId)) {
      throw new StatusRebuildAbort('malformed');
    }
    const revision = 1;
    this.knownRunIds.add(record.runId);
    await this.emit(record.runId, revision, 'run-created', {
      state: 'ready',
      round: record.round,
      tier: record.tier,
      baseBranch: resolveLaneRunBaseBranch(record),
    });
    if (record.prNumber !== null) {
      await this.emit(record.runId, revision + 1, 'pr-updated', { prNumber: record.prNumber });
    }
  }

  /** One entry of `run-journal.json`: a state change or a stop request. */
  async addJournalEntry(entry: LaneRunJournalEntryRecord): Promise<void> {
    const runId = entry.runId;
    if (runId === null || !this.knownRunIds.has(runId)) {
      return;
    }
    if (entry.kind === 'conduct' && entry.state !== null) {
      await this.emitNext(runId, 'state-changed', { state: entry.state });
      return;
    }
    const mode = entry.mode;
    if (entry.kind !== 'intent' || (mode !== 'graceful' && mode !== 'force')) {
      return;
    }
    // A graceful stop never downgrades a forced one.
    if (mode === 'graceful' && this.strongestStop.get(runId) === 'force') {
      return;
    }
    this.strongestStop.set(runId, mode);
    await this.emitNext(runId, 'stop-requested', { stopMode: mode });
  }

  /** Folds the remaining events and returns the index. */
  finish(): StatusSnapshotIndex {
    return this.fold();
  }

  private async emitNext(
    runId: string,
    kind: StatusEventRecord['kind'],
    change: StatusChange,
  ): Promise<void> {
    await this.emit(runId, (this.lastRevision.get(runId) ?? 0) + 1, kind, change);
  }

  private async emit(
    runId: string,
    revision: number,
    kind: StatusEventRecord['kind'],
    change: StatusChange,
  ): Promise<void> {
    this.lastRevision.set(runId, revision);
    const event: StatusEventRecord = {
      version: STATUS_PROJECTION_VERSION,
      runId,
      revision,
      recordedAtMs: this.nowMs,
      kind,
      state: null,
      round: null,
      tier: null,
      baseBranch: null,
      stopMode: null,
      prNumber: null,
      ...change,
    };
    await this.sink(event);
    this.eventCount += 1;
    this.pending.push(event);
    if (this.pending.length >= STATUS_REDUCE_MAX_EVENTS_PER_CHUNK) {
      this.fold();
    }
  }

  private fold(): StatusSnapshotIndex {
    const reduced = reduceStatusEvents(this.pending, this.isProxy, this.index);
    if (!reduced.ok) {
      throw new StatusRebuildAbort(reduced.reason);
    }
    this.index = reduced.value;
    this.pending = [];
    return reduced.value;
  }
}

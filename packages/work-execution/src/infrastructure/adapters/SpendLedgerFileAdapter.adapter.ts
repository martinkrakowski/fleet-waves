// Infrastructure adapter for CL2.
/**
 * SpendLedgerFileAdapter implements SpendLedgerPort over one JSONL file per
 * UTC month under `<stateDir>/telemetry/spend-ledger-YYYY-MM.jsonl`: the
 * first line is `{"schemaVersion":1}` and every later line is one
 * `SpendLedgerRow`. Every append takes `<file>.lock`, reads the month file
 * under it, refuses an `attemptId` it already holds and rewrites the whole
 * file with an atomic rename, so a crash leaves either the old file or the
 * new one. The store's per-month row and byte budgets are enforced on every
 * append. A read reports a line it cannot validate by its line number and
 * never turns it into a row. Without a `stateDir` the rows are held in
 * memory only, with the same deduplication and budgets. No result carries a
 * path, a file content or an error message, and the adapter never logs or
 * throws. A marker (`spend-pending.ts`) is written before each append, so
 * `hasGap` can say that a month may be missing a row. A refused append is
 * tried again a bounded number of times, and `listPending` and `clearPending`
 * let an operator see and remove the markers that remain.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { types } from 'node:util';

import {
  SPEND_LEDGER_MAX_ROWS,
  SPEND_LEDGER_ROW_KEYS,
  readSpendLedgerRow,
  type SpendLedgerRow,
} from '../../domain/spend-ledger.js';
import type {
  SpendLedgerAppendResult,
  SpendLedgerClearPendingOptions,
  SpendLedgerClearPendingResult,
  SpendLedgerListPendingResult,
  SpendLedgerPort,
  SpendLedgerReadMonthResult,
} from '../../application/ports/out/SpendLedgerPort.out-port.js';
import { FileLockTimeoutError, withFileLock, writeBytesAtomically } from './file-store.js';
import {
  armSpendPending,
  disarmSpendPending,
  hasSpendPending,
  listSpendPendingNames,
  recordSpendClear,
  removeSpendPending,
  SPEND_MARKER_PATTERN,
  spendPendingMarker,
  spendPendingPath,
  syncDirectory,
} from './spend-pending.js';

/** The store's byte budget: 4 MiB per month file, header included. */
const SPEND_LEDGER_MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface SpendLedgerFileAdapterOptions {
  /** When set, the rows persist under `<stateDir>/telemetry/`; without it they are held in memory. */
  readonly stateDir?: string;
  /** The lock give-up of every append. */
  readonly lockTimeoutMs?: number;
  /** Budget overrides; the store constants are the defaults. */
  readonly maxRows?: number;
  readonly maxFileBytes?: number;
}

/** Tries of one append before it is refused. */
const APPEND_TRIES = 3;
const APPEND_RETRY_DELAY_MS = 50;
/** Held markers written again in one call, so that the call stays short. */
const REARM_LIMIT = 32;
const DIRECTORY_NAME = 'telemetry';
const HEADER_LINE = '{"schemaVersion":1}';
const HEADER_BYTES = Buffer.byteLength(`${HEADER_LINE}\n`, 'utf8');
/** A UTC month key: `YYYY-MM`, month `01`..`12`. File names are built only from validated keys. */
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

type ParsedMonthFile =
  | { readonly kind: 'invalid-header' }
  | {
      readonly kind: 'parsed';
      readonly rows: readonly SpendLedgerRow[];
      readonly dataLineCount: number;
      readonly endsWithLineFeed: boolean;
    }
  | { readonly kind: 'malformed-row'; readonly lineNumber: number };

type MonthFileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

/** The serialized row line, keys in the canonical order, `null` when it cannot serialize. */
function serializeSpendLedgerRow(row: SpendLedgerRow): string | null {
  try {
    const out: Record<string, unknown> = {};
    for (const key of SPEND_LEDGER_ROW_KEYS) {
      out[key] = row[key];
    }
    const text = JSON.stringify(out);
    return typeof text === 'string' && !text.includes('\n') ? text : null;
  } catch {
    return null;
  }
}

/**
 * Parse one month file's bytes: header first, then every data line through
 * `readSpendLedgerRow`, tracking seen `attemptId`s. The first bad data line
 * names itself by its 1-based file line number.
 */
function parseMonthFile(bytes: Buffer): ParsedMonthFile {
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  if (lines[0] !== HEADER_LINE) {
    return { kind: 'invalid-header' };
  }
  const endsWithLineFeed = lines[lines.length - 1] === '';
  const dataLines = endsWithLineFeed ? lines.slice(1, -1) : lines.slice(1);
  const rows: SpendLedgerRow[] = [];
  const seenAttemptIds = new Set<string>();
  for (let index = 0; index < dataLines.length; index += 1) {
    let row: SpendLedgerRow | null = null;
    try {
      const read = readSpendLedgerRow(JSON.parse(dataLines[index]), types.isProxy);
      row = read.ok ? read.row : null;
    } catch {
      row = null;
    }
    if (row === null || seenAttemptIds.has(row.attemptId)) {
      return { kind: 'malformed-row', lineNumber: index + 2 };
    }
    seenAttemptIds.add(row.attemptId);
    rows.push(row);
  }
  return { kind: 'parsed', rows, dataLineCount: dataLines.length, endsWithLineFeed };
}

interface MemoryMonth {
  readonly rows: SpendLedgerRow[];
  bytes: number;
}

/**
 * Attempt ids by pending directory path, held when an append was refused and
 * could not be armed afterwards: no entry could be written, or it exists but
 * a sync failed. Every later `append` and `hasGap` of the month tries to arm
 * them again; an id leaves when its marker or its row is stored. Held by this
 * process only: not shared, and gone at restart. A second process is covered
 * by the write probe of `hasGap` for as long as the disk refuses writes.
 */
const unrecordedGaps = new Map<string, Set<string>>();

function addGap(gaps: Map<string, Set<string>>, key: string, attemptId: string): void {
  const held = gaps.get(key);
  if (held === undefined) {
    gaps.set(key, new Set([attemptId]));
    return;
  }
  held.add(attemptId);
}

export class SpendLedgerFileAdapter implements SpendLedgerPort {
  private readonly stateDir: string | null;
  private readonly lockTimeoutMs: number;
  private readonly maxRows: number;
  private readonly maxFileBytes: number;
  private readonly memoryMonths = new Map<string, MemoryMonth>();
  /** Refused attempt ids by month, for a ledger without a state directory. */
  private readonly memoryGaps = new Map<string, Set<string>>();

  constructor(options: SpendLedgerFileAdapterOptions = {}) {
    const { stateDir } = options;
    this.stateDir = stateDir === undefined || stateDir.trim().length === 0 ? null : stateDir;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 500;
    this.maxRows = options.maxRows ?? SPEND_LEDGER_MAX_ROWS;
    this.maxFileBytes = options.maxFileBytes ?? SPEND_LEDGER_MAX_FILE_BYTES;
  }

  /** The month file's path; `null` for a month key the store refuses to name a file after. */
  private monthFilePath(month: string): string | null {
    // A primitive string only: a boxed String object or a stateful coercion
    // must never reach the interpolation, so the path is built from exactly
    // the value this check validated.
    if (this.stateDir === null || typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
      return null;
    }
    return join(this.stateDir, DIRECTORY_NAME, `spend-ledger-${month}.jsonl`);
  }

  async readMonth(month: string): Promise<SpendLedgerReadMonthResult> {
    if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
      return { outcome: 'unreadable', reason: 'invalid-month' };
    }
    if (this.stateDir === null) {
      const held = this.memoryMonths.get(month);
      // Every returned row is a copy: a caller that mutates a row it read
      // back must never corrupt the stored deduplication or budgets.
      return {
        outcome: 'read',
        rows: held === undefined ? [] : held.rows.map((stored) => ({ ...stored })),
      };
    }
    const target = this.monthFilePath(month);
    if (target === null) {
      return { outcome: 'unreadable', reason: 'invalid-month' };
    }
    try {
      const file = await this.readBounded(target);
      if (file.kind === 'absent') {
        return { outcome: 'read', rows: [] };
      }
      if (file.kind === 'too-large') {
        return { outcome: 'unreadable', reason: 'store-unreadable' };
      }
      const parsed = parseMonthFile(file.bytes);
      if (parsed.kind === 'invalid-header') {
        return { outcome: 'unreadable', reason: 'invalid-header' };
      }
      if (parsed.kind === 'malformed-row') {
        return { outcome: 'unreadable', reason: 'malformed-row', lineNumber: parsed.lineNumber };
      }
      return { outcome: 'read', rows: parsed.rows };
    } catch {
      return { outcome: 'unreadable', reason: 'store-unreadable' };
    }
  }

  async append(row: SpendLedgerRow): Promise<SpendLedgerAppendResult> {
    const checked = readSpendLedgerRow(row, types.isProxy);
    if (!checked.ok) {
      return { outcome: 'refused', reason: 'invalid-row' };
    }
    const validRow = checked.row;
    if (this.stateDir === null) {
      const held = this.appendInMemory(validRow);
      if (held.outcome === 'refused' && held.reason !== 'invalid-row') {
        addGap(this.memoryGaps, validRow.month, validRow.attemptId);
      }
      return held;
    }
    const stateDir = this.stateDir;
    const target = this.monthFilePath(validRow.month);
    if (target === null) {
      return { outcome: 'refused', reason: 'invalid-row' };
    }
    const { month, attemptId } = validRow;
    await this.rearmHeld(stateDir, month);
    // Armed before the month lock: an append waiting for it is already a gap.
    await armSpendPending(stateDir, month, attemptId);
    const result = await this.appendWithRetry(stateDir, target, validRow);
    if (result.outcome !== 'refused' || result.reason === 'invalid-row') {
      await disarmSpendPending(stateDir, month, attemptId);
      if (result.outcome !== 'refused') {
        unrecordedGaps.get(spendPendingPath(stateDir, month))?.delete(attemptId);
      }
    } else if (!(await armSpendPending(stateDir, month, attemptId))) {
      addGap(unrecordedGaps, spendPendingPath(stateDir, month), attemptId);
    }
    return result;
  }

  async listPending(month: string): Promise<SpendLedgerListPendingResult> {
    if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
      return { outcome: 'refused', reason: 'invalid-month' };
    }
    if (this.stateDir === null) {
      return { outcome: 'refused', reason: 'no-state-directory' };
    }
    try {
      const { markers, otherEntries, truncated } = await listSpendPendingNames(this.stateDir, month);
      // Read after the listing: an append in between then shows as recorded.
      const stored = markers.length === 0 ? null : await this.storedMarkers(month);
      const entries = markers.map((marker) => ({ marker, recorded: stored === null ? null : stored.has(marker) }));
      return { outcome: 'listed', entries, otherEntries, truncated };
    } catch {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
  }

  /** The markers of the month's stored rows; `null` when the month cannot be read. */
  private async storedMarkers(month: string): Promise<ReadonlySet<string> | null> {
    const read = await this.readMonth(month);
    return read.outcome === 'read' ? new Set(read.rows.map((row) => spendPendingMarker(row.attemptId))) : null;
  }

  async clearPending(
    month: string,
    marker: string,
    options: SpendLedgerClearPendingOptions = {},
  ): Promise<SpendLedgerClearPendingResult> {
    if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
      return { outcome: 'refused', reason: 'invalid-month' };
    }
    if (typeof marker !== 'string' || !SPEND_MARKER_PATTERN.test(marker)) {
      return { outcome: 'refused', reason: 'invalid-marker' };
    }
    if (this.stateDir === null) {
      return { outcome: 'refused', reason: 'no-state-directory' };
    }
    try {
      const stateDir = this.stateDir;
      const removed = await removeSpendPending(stateDir, month, marker, async () => {
        const stored = await this.storedMarkers(month);
        const recorded = stored === null ? null : stored.has(marker);
        if (recorded !== true && options.allowUnrecorded !== true) {
          return false;
        }
        await recordSpendClear(stateDir, month, { marker, recorded, clearedAtIso: new Date().toISOString() });
        return true;
      });
      if (removed === 'kept') {
        return { outcome: 'refused', reason: 'unrecorded-row' };
      }
      if (removed === 'recent') {
        return { outcome: 'refused', reason: 'recent-marker' };
      }
      return { outcome: removed === 'removed' ? 'cleared' : 'not-found' };
    } catch {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
  }

  /**
   * Whether the month may be missing a row of an attempt outside
   * `settledAttemptIds`. It takes no lock: a caller reads the month first and
   * asks this second, and after `false` reads the month again, since a row can
   * be stored and its marker removed between the two.
   */
  async hasGap(month: string, settledAttemptIds: readonly string[]): Promise<boolean> {
    if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
      return true;
    }
    try {
      const settled = Array.isArray(settledAttemptIds)
        ? settledAttemptIds.filter((id) => typeof id === 'string')
        : [];
      if (this.stateDir !== null) {
        await this.rearmHeld(this.stateDir, month);
      }
      const held =
        this.stateDir === null
          ? this.memoryGaps.get(month)
          : unrecordedGaps.get(spendPendingPath(this.stateDir, month));
      if (held !== undefined) {
        const known = new Set(settled);
        if ([...held].some((id) => !known.has(id))) {
          return true;
        }
      }
      return this.stateDir === null ? false : await hasSpendPending(this.stateDir, month, settled);
    } catch {
      return true;
    }
  }

  /** Arm the oldest held ids of the month again; an id whose marker is stored leaves the memory. */
  private async rearmHeld(stateDir: string, month: string): Promise<void> {
    const held = unrecordedGaps.get(spendPendingPath(stateDir, month));
    if (held === undefined) {
      return;
    }
    for (const attemptId of [...held].slice(0, REARM_LIMIT)) {
      if (await armSpendPending(stateDir, month, attemptId)) {
        held.delete(attemptId);
      }
    }
  }

  /** A lock or store refusal may pass; each try takes the lock and reads the month again. */
  private async appendWithRetry(
    stateDir: string,
    target: string,
    validRow: SpendLedgerRow,
  ): Promise<SpendLedgerAppendResult> {
    let result = await this.appendToFile(stateDir, target, validRow);
    for (
      let tries = 1;
      tries < APPEND_TRIES &&
      result.outcome === 'refused' &&
      (result.reason === 'lock-timeout' || result.reason === 'store-unreadable');
      tries += 1
    ) {
      await delay(APPEND_RETRY_DELAY_MS);
      result = await this.appendToFile(stateDir, target, validRow);
    }
    return result;
  }

  private async appendToFile(
    stateDir: string,
    target: string,
    validRow: SpendLedgerRow,
  ): Promise<SpendLedgerAppendResult> {
    try {
      return await withFileLock(
        `${target}.lock`,
        async (): Promise<SpendLedgerAppendResult> => {
          await fs.mkdir(join(stateDir, DIRECTORY_NAME), { recursive: true });
          const line = serializeSpendLedgerRow(validRow);
          if (line === null) {
            return { outcome: 'refused', reason: 'invalid-row' };
          }
          const rowBytes = Buffer.from(`${line}\n`, 'utf8');
          const file = await this.readBounded(target);
          if (file.kind === 'too-large') {
            return { outcome: 'refused', reason: 'ledger-budget-exhausted' };
          }
          if (file.kind === 'absent') {
            // The first append is budgeted too: header plus one row.
            const initial = Buffer.concat([Buffer.from(`${HEADER_LINE}\n`, 'utf8'), rowBytes]);
            if (this.maxRows < 1 || initial.length > this.maxFileBytes) {
              return { outcome: 'refused', reason: 'ledger-budget-exhausted' };
            }
            await writeBytesAtomically(target, initial);
            return { outcome: 'appended' };
          }
          const parsed = parseMonthFile(file.bytes);
          if (parsed.kind === 'invalid-header' || parsed.kind === 'malformed-row') {
            // The damaged line may already hold this attempt id, so nothing
            // is ever appended over a store the adapter cannot fully parse.
            return { outcome: 'refused', reason: 'store-unreadable' };
          }
          if (parsed.rows.some((stored) => stored.attemptId === validRow.attemptId)) {
            // An earlier write may have renamed the file and then failed to sync it.
            await syncDirectory(join(stateDir, DIRECTORY_NAME));
            return { outcome: 'duplicate' };
          }
          const separator = parsed.endsWithLineFeed ? Buffer.alloc(0) : Buffer.from('\n', 'utf8');
          const next = Buffer.concat([file.bytes, separator, rowBytes]);
          if (parsed.dataLineCount >= this.maxRows || next.length > this.maxFileBytes) {
            return { outcome: 'refused', reason: 'ledger-budget-exhausted' };
          }
          await writeBytesAtomically(target, next);
          return { outcome: 'appended' };
        },
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-timeout' };
      }
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
  }

  private appendInMemory(row: SpendLedgerRow): SpendLedgerAppendResult {
    const line = serializeSpendLedgerRow(row);
    if (line === null) {
      return { outcome: 'refused', reason: 'invalid-row' };
    }
    let held = this.memoryMonths.get(row.month);
    if (held === undefined) {
      held = { rows: [], bytes: HEADER_BYTES };
      this.memoryMonths.set(row.month, held);
    }
    if (held.rows.some((stored) => stored.attemptId === row.attemptId)) {
      return { outcome: 'duplicate' };
    }
    if (held.rows.length >= this.maxRows) {
      return { outcome: 'refused', reason: 'ledger-budget-exhausted' };
    }
    const rowBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (held.bytes + rowBytes > this.maxFileBytes) {
      return { outcome: 'refused', reason: 'ledger-budget-exhausted' };
    }
    held.rows.push(row);
    held.bytes += rowBytes;
    return { outcome: 'appended' };
  }

  /**
   * The month file's bytes within the size bound. The open refuses a symlink
   * (O_NOFOLLOW) and a non-regular file is refused after fstat on the same
   * handle, and the read itself takes at most the cap plus one byte, so a
   * file that grows after the open cannot make it unbounded. A refusal or a
   * filesystem error other than absence throws; callers report it as
   * store-unreadable.
   */
  private async readBounded(target: string): Promise<MonthFileBytes> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
        return { kind: 'absent' };
      }
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('spend ledger month file is not a regular file');
      }
      if (stat.size > this.maxFileBytes) {
        return { kind: 'too-large' };
      }
      const limit = this.maxFileBytes + 1;
      const buffer = Buffer.alloc(limit);
      let filled = 0;
      while (filled < limit) {
        const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
        if (bytesRead === 0) {
          break;
        }
        filled += bytesRead;
      }
      if (filled > this.maxFileBytes) {
        return { kind: 'too-large' };
      }
      return { kind: 'bytes', bytes: buffer.subarray(0, filled) };
    } finally {
      await handle.close();
    }
  }
}

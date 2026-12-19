/**
 * HostThrottleShadowJournalAdapter implements HostThrottleShadowJournalPort as an append-only
 * JSONL file at `<stateDir>/host-throttle/shadow.jsonl` (in memory when no state directory is
 * given). Appends run under the shared file lock and open with `O_APPEND | O_NOFOLLOW` at mode
 * 0600, chmod'ed again so the mode holds whatever the umask. Reads are bounded
 * (`O_NOFOLLOW | O_NONBLOCK`, a regular-file check on the handle, a byte cap plus one) and a
 * damaged row makes the whole journal unreadable rather than silently shorter: unknown is never
 * an empty list. A full journal is rotated through the numbered generations `shadow.jsonl.1` ..
 * `shadow.jsonl.5`: the fresh journal holding the new row is written and synced at
 * `shadow.jsonl.next` before any rename, the generations shift one step older and the one beyond
 * the cap is evicted only once the row is in place, so a refused append never rewrites or loses a
 * recorded row. A rotation that was interrupted at any step is healed under the next append's lock
 * (a leftover staged file or evicted generation is dropped or put back), and an append reads only
 * the end of the current journal, never the generations. A linked `host-throttle` directory is
 * refused. Every row is validated strictly and stores only ids, codes, a zoned ISO time and
 * finite numbers. Deterministic; never throws.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import type {
  HostThrottleShadowAppendRefusalCode,
  HostThrottleShadowAppendResult,
  HostThrottleShadowJournalPort,
  HostThrottleShadowLatestResult,
  HostThrottleShadowListResult,
  HostThrottleShadowQuery,
  HostThrottleShadowReadRefusalCode,
  HostThrottleShadowRow,
  HostThrottleShadowSignals,
} from '../../application/ports/out/HostThrottleShadowJournalPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { FileLockTimeoutError, withFileLock } from './file-store.js';

export const HOST_THROTTLE_SHADOW_MAX_FILE_BYTES = 1_048_576;
export const HOST_THROTTLE_SHADOW_MAX_GENERATIONS = 5;
export const HOST_THROTTLE_SHADOW_LIST_DEFAULT_MAX = 100;
export const HOST_THROTTLE_SHADOW_LIST_MIN = 64;
export const HOST_THROTTLE_SHADOW_LIST_MAX = 500;

const DIRECTORY_NAME = 'host-throttle';
const FILE_NAME = 'shadow.jsonl';
const ROW_KIND = 'host-throttle-shadow';
const ROW_KEYS: readonly string[] = [
  'kind',
  'recordedAtIso',
  'hostName',
  'configuredMaxLanes',
  'activeRuns',
  'continuingPending',
  'lookAheadGateDemand',
  'reasonCode',
  'signals',
];
const COUNT_KEYS: readonly string[] = [
  'configuredMaxLanes',
  'activeRuns',
  'continuingPending',
  'lookAheadGateDemand',
];
const SIGNAL_KEYS: readonly string[] = [
  'memAvailableBytes',
  'psiCpuSome10',
  'psiCpuSome300',
  'psiCpuFull10',
  'psiCpuFull300',
  'psiMemorySome10',
  'psiMemorySome300',
  'psiMemoryFull10',
  'psiMemoryFull300',
  'psiIoSome10',
  'psiIoSome300',
  'psiIoFull10',
  'psiIoFull300',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'btrfsCommitMs',
  'gateQueueDepth',
  'gateWaitMs',
  'gateHeldSlots',
];
const REASON_CODES: readonly string[] = ['ok', 'sample-unavailable', 'facts-unavailable'];
const QUERY_KEYS: readonly string[] = ['sinceIso', 'untilIso', 'hostName', 'max'];
const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PATH_SHAPE_PATTERN = /[/\\]|\.\./;
const ROW_LIMITS: PlainDataLimits = {
  maxDepth: 4,
  maxKeys: 24,
  maxArrayLength: 4,
  maxNodes: 64,
  maxStringLength: 1024,
};
const QUERY_LIMITS: PlainDataLimits = {
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 4,
  maxNodes: 16,
  maxStringLength: 256,
};
const HOSTILE_REASONS: ReadonlySet<string> = new Set([
  'proxy',
  'accessor',
  'hostile',
  'not-plain',
  'detector-threw',
]);
const ROW_REASONS: ReadonlySet<string> = new Set([
  'non-finite-number',
  'negative-zero',
  'too-long',
  'too-many-keys',
]);
const NEWLINE = Buffer.from('\n', 'utf8');
/** The most of the journal's end an append reads: far above one row, never a whole file. */
const TAIL_WINDOW_BYTES = 8192;
const MAX_FILE_BYTES_LIMIT = 16_777_216;
const MAX_GENERATIONS_LIMIT = 20;
const MAX_LOCK_TIMEOUT_MS = 10_000;
const PSI_MAX_PERCENT = 100;

type UnknownRecord = Record<string, unknown>;

type FileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

interface JournalState {
  readonly rows: readonly HostThrottleShadowRow[];
  /** The current journal's size in bytes, or null when the journal file is absent. */
  readonly size: number | null;
  readonly endsWithNewline: boolean;
}

/** The end of the current journal: all an append needs to know about it. */
type Tail =
  | { readonly ok: true; readonly size: number | null; readonly endsWithNewline: boolean }
  | { readonly ok: false };

type Loaded =
  | { readonly ok: true; readonly state: JournalState }
  | { readonly ok: false; readonly reasonCode: HostThrottleShadowReadRefusalCode };

type Parsed =
  | { readonly ok: true; readonly rows: readonly HostThrottleShadowRow[]; readonly endsWithNewline: boolean }
  | { readonly ok: false };

/**
 * The options as given: a value outside its bound makes the adapter refuse every call with
 * `invalid-input` rather than run on a silently different setting.
 */
export interface HostThrottleShadowJournalOptions {
  /** The installation state directory; omitted or blank means an in-memory journal for the process. */
  readonly stateDir?: string;
  /** The size at which the journal rotates, a safe integer from 1 to 16 MiB; default 1 MiB. */
  readonly maxFileBytes?: number;
  /** The generations kept, an integer from 1 to 20; default 5. */
  readonly maxGenerations?: number;
  /** The wait for the file lock, an integer from 1 to 10000 ms; default 500. */
  readonly lockTimeoutMs?: number;
  readonly isProxy?: IsProxy;
}

/** An absent option is its default; a present one must be an integer within the bounds. */
function isIntegerWithin(value: unknown, min: number, max: number): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
}

/** The error's own code, or undefined when it carries none. */
function errnoOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * One filesystem step on a path that may be absent: an absent path is not a failure, every other
 * failure is thrown.
 */
async function unlessAbsent(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error: unknown) {
    if (errnoOf(error) !== 'ENOENT') {
      throw error;
    }
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exactly these keys, no more and no less: an extra or a missing key is a different row. */
function hasExactly(value: UnknownRecord, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && own.every((key) => keys.includes(key));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A host is an id: it is never a path, never a secret shape and never over-long. */
function isHostName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    HOST_NAME_PATTERN.test(value) &&
    !PATH_SHAPE_PATTERN.test(value) &&
    !containsSecretShape(value)
  );
}

/**
 * A signal is a measured number or null; a negative value, a negative zero and a number past the
 * signal's bound are refused: a pressure average is a percent from 0 to 100 (never a fraction
 * scaled the other way), every other signal stays within the safe integers.
 */
function isSignalValue(key: string, value: unknown): value is number | null {
  if (value === null) {
    return true;
  }
  const bound = key.startsWith('psi') ? PSI_MAX_PERCENT : Number.MAX_SAFE_INTEGER;
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    !Object.is(value, -0) &&
    value >= 0 &&
    value <= bound
  );
}

function isSignalSet(value: unknown): value is HostThrottleShadowSignals {
  if (!isRecord(value) || !hasExactly(value, SIGNAL_KEYS)) {
    return false;
  }
  return SIGNAL_KEYS.every((key) => isSignalValue(key, value[key]));
}

/**
 * The reason code belongs to the signals: `sample-unavailable` is a sample that gave no value, so
 * every signal is null, and `ok` is a sample that gave something, so a row with nothing read is
 * never `ok` (unknown is never read as fulfilled).
 */
function reasonMatchesSignals(reasonCode: string, signals: HostThrottleShadowSignals): boolean {
  const values = Object.values(signals) as Array<number | null>;
  const anyRead = values.some((entry) => entry !== null);
  if (reasonCode === 'sample-unavailable') {
    return !anyRead;
  }
  return reasonCode !== 'ok' || anyRead;
}

/** The row as a validated record, or null when it is not a valid shadow row. Never echoes input. */
function parseRow(value: unknown): HostThrottleShadowRow | null {
  if (!isRecord(value) || !hasExactly(value, ROW_KEYS) || value.kind !== ROW_KIND) {
    return null;
  }
  if (!isZonedIsoDateTime(value.recordedAtIso) || !isHostName(value.hostName)) {
    return null;
  }
  if (!COUNT_KEYS.every((key) => isCount(value[key]))) {
    return null;
  }
  if (typeof value.reasonCode !== 'string' || !REASON_CODES.includes(value.reasonCode)) {
    return null;
  }
  if (!isSignalSet(value.signals) || !reasonMatchesSignals(value.reasonCode, value.signals)) {
    return null;
  }
  return value as unknown as HostThrottleShadowRow;
}

interface ParsedQuery {
  readonly sinceIso: string | undefined;
  readonly untilIso: string | undefined;
  readonly hostName: string | undefined;
  readonly max: number;
}

function parseQuery(value: unknown): ParsedQuery | null {
  if (!isRecord(value) || !Object.keys(value).every((key) => QUERY_KEYS.includes(key))) {
    return null;
  }
  const max = value.max === undefined ? HOST_THROTTLE_SHADOW_LIST_DEFAULT_MAX : value.max;
  if (!isCount(max) || max < HOST_THROTTLE_SHADOW_LIST_MIN || max > HOST_THROTTLE_SHADOW_LIST_MAX) {
    return null;
  }
  if (value.sinceIso !== undefined && !isZonedIsoDateTime(value.sinceIso)) {
    return null;
  }
  if (value.untilIso !== undefined && !isZonedIsoDateTime(value.untilIso)) {
    return null;
  }
  if (value.hostName !== undefined && !isHostName(value.hostName)) {
    return null;
  }
  return {
    sinceIso: value.sinceIso as string | undefined,
    untilIso: value.untilIso as string | undefined,
    hostName: value.hostName as string | undefined,
    max,
  };
}

function appendRefusalFor(reason: string): HostThrottleShadowAppendRefusalCode {
  if (HOSTILE_REASONS.has(reason)) {
    return 'hostile-input';
  }
  if (ROW_REASONS.has(reason)) {
    return 'invalid-row';
  }
  return 'invalid-input';
}

function readRefusalFor(reason: string): HostThrottleShadowReadRefusalCode {
  return HOSTILE_REASONS.has(reason) ? 'hostile-input' : 'invalid-input';
}

/** The journal's rows, or null when a row is damaged: a damaged row is never a shorter journal. */
function parseJournalText(bytes: Buffer): Parsed {
  const text = bytes.toString('utf8');
  if (text.length === 0) {
    return { ok: true, rows: [], endsWithNewline: true };
  }
  const endsWithNewline = text.endsWith('\n');
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split('\n');
  const rows: HostThrottleShadowRow[] = [];
  for (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { ok: false };
    }
    const row = parseRow(value);
    if (row === null) {
      return { ok: false };
    }
    rows.push(row);
  }
  return { ok: true, rows, endsWithNewline };
}

/**
 * One page: the newest matching rows, newest first, whole groups of one time only. When more rows
 * match than fit, the oldest group on the page is left out if rows of its time are cut off (it
 * moves to the next page whole), and `nextUntilIso` is the oldest time on the page, so the next page
 * starts below it. A group of one time larger than `max` is refused: it could never be paged.
 * Paging is complete for the rows stored before the first page was read; a row stored later with the
 * time of the border may be missing from the next page (the journal is shadow data, read afterwards).
 */
function pageOf(rows: readonly HostThrottleShadowRow[], query: ParsedQuery): PageOf {
  const sinceMs = query.sinceIso === undefined ? Number.NEGATIVE_INFINITY : Date.parse(query.sinceIso);
  const untilMs = query.untilIso === undefined ? Number.POSITIVE_INFINITY : Date.parse(query.untilIso);
  const timeOf = (row: HostThrottleShadowRow): number => Date.parse(row.recordedAtIso);
  const matched = rows
    .map((row, index) => ({ row, index, ms: timeOf(row) }))
    .filter(
      (entry) =>
        (query.hostName === undefined || entry.row.hostName === query.hostName) &&
        entry.ms >= sinceMs &&
        entry.ms < untilMs,
    )
    .sort((left, right) => right.ms - left.ms || right.index - left.index);
  if (matched.length <= query.max) {
    return { outcome: 'ok', rows: matched.map((entry) => entry.row), truncated: false };
  }
  const cutMs = matched[query.max - 1].ms;
  const cutsGroup = matched[query.max].ms === cutMs;
  const kept = cutsGroup ? matched.filter((entry) => entry.ms > cutMs) : matched.slice(0, query.max);
  if (kept.length === 0) {
    return { outcome: 'group-too-large' };
  }
  return {
    outcome: 'ok',
    rows: kept.map((entry) => entry.row),
    truncated: true,
    nextUntilIso: kept[kept.length - 1].row.recordedAtIso,
  };
}

type PageOf =
  | {
      readonly outcome: 'ok';
      readonly rows: readonly HostThrottleShadowRow[];
      readonly truncated: boolean;
      readonly nextUntilIso?: string;
    }
  | { readonly outcome: 'group-too-large' };

export class HostThrottleShadowJournalAdapter implements HostThrottleShadowJournalPort {
  private readonly target: string | null;
  private readonly maxFileBytes: number;
  private readonly maxGenerations: number;
  private readonly lockTimeoutMs: number;
  private readonly isProxy: IsProxy;
  private readonly optionsValid: boolean;
  private memory: HostThrottleShadowRow[] = [];
  private memoryBytes = 0;

  constructor(options: HostThrottleShadowJournalOptions = {}) {
    const stateDir = options.stateDir;
    this.optionsValid =
      (stateDir === undefined || typeof stateDir === 'string') &&
      isIntegerWithin(options.maxFileBytes, 1, MAX_FILE_BYTES_LIMIT) &&
      isIntegerWithin(options.maxGenerations, 1, MAX_GENERATIONS_LIMIT) &&
      isIntegerWithin(options.lockTimeoutMs, 1, MAX_LOCK_TIMEOUT_MS);
    this.target =
      typeof stateDir !== 'string' || stateDir.trim().length === 0
        ? null
        : join(stateDir, DIRECTORY_NAME, FILE_NAME);
    this.maxFileBytes = options.maxFileBytes ?? HOST_THROTTLE_SHADOW_MAX_FILE_BYTES;
    this.maxGenerations = options.maxGenerations ?? HOST_THROTTLE_SHADOW_MAX_GENERATIONS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 500;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async append(row: HostThrottleShadowRow): Promise<HostThrottleShadowAppendResult> {
    if (!this.optionsValid) {
      return { outcome: 'refused', reasonCode: 'invalid-input' };
    }
    try {
      const snapshot = snapshotPlainData(row, this.isProxy, ROW_LIMITS);
      if (!snapshot.ok) {
        return { outcome: 'refused', reasonCode: appendRefusalFor(snapshot.reason) };
      }
      const checked = parseRow(snapshot.value);
      if (checked === null) {
        return { outcome: 'refused', reasonCode: 'invalid-row' };
      }
      const line = Buffer.from(`${JSON.stringify(checked)}\n`, 'utf8');
      if (line.length > this.maxFileBytes) {
        return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
      }
      if (this.target === null) {
        this.appendToMemory(checked, line.length);
        return { outcome: 'appended' };
      }
      return await this.appendToFile(this.target, line);
    } catch {
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
  }

  async latestForHost(hostName: string): Promise<HostThrottleShadowLatestResult> {
    if (!this.optionsValid) {
      return { outcome: 'unreadable', reasonCode: 'invalid-input' };
    }
    try {
      const snapshot = snapshotPlainData(hostName, this.isProxy, QUERY_LIMITS);
      if (!snapshot.ok) {
        return { outcome: 'unreadable', reasonCode: readRefusalFor(snapshot.reason) };
      }
      if (!isHostName(snapshot.value)) {
        return { outcome: 'unreadable', reasonCode: 'invalid-input' };
      }
      const loaded = await this.loadState();
      if (!loaded.ok) {
        return { outcome: 'unreadable', reasonCode: loaded.reasonCode };
      }
      const rows = loaded.state.rows;
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (rows[index].hostName === snapshot.value) {
          return { outcome: 'found', row: rows[index] };
        }
      }
      return { outcome: 'not-found' };
    } catch {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
  }

  async list(query: HostThrottleShadowQuery): Promise<HostThrottleShadowListResult> {
    if (!this.optionsValid) {
      return { outcome: 'unreadable', reasonCode: 'invalid-input' };
    }
    try {
      const snapshot = snapshotPlainData(query, this.isProxy, QUERY_LIMITS);
      if (!snapshot.ok) {
        return { outcome: 'unreadable', reasonCode: readRefusalFor(snapshot.reason) };
      }
      const checked = parseQuery(snapshot.value);
      if (checked === null) {
        return { outcome: 'unreadable', reasonCode: 'invalid-input' };
      }
      const loaded = await this.loadState();
      if (!loaded.ok) {
        return { outcome: 'unreadable', reasonCode: loaded.reasonCode };
      }
      const page = pageOf(loaded.state.rows, checked);
      if (page.outcome === 'group-too-large') {
        return { outcome: 'unreadable', reasonCode: 'group-too-large' };
      }
      return {
        outcome: 'listed',
        rows: page.rows,
        truncated: page.truncated,
        ...(page.nextUntilIso === undefined ? {} : { nextUntilIso: page.nextUntilIso }),
      };
    } catch {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
  }

  /** The in-memory journal keeps the same bounded history as the file: the oldest rows go first. */
  private appendToMemory(row: HostThrottleShadowRow, length: number): void {
    while (this.memory.length > 0 && this.memoryBytes + length > this.maxFileBytes) {
      const dropped = this.memory.shift();
      if (dropped === undefined) {
        break;
      }
      this.memoryBytes -= this.rowLength(dropped);
    }
    this.memory.push(row);
    this.memoryBytes += length;
  }

  private rowLength(row: HostThrottleShadowRow): number {
    return Buffer.byteLength(`${JSON.stringify(row)}\n`, 'utf8');
  }

  private async appendToFile(target: string, line: Buffer): Promise<HostThrottleShadowAppendResult> {
    // Held outside the write so that a later close or lock release failure cannot hide it.
    let restoreFailed = false;
    try {
      // A linked directory or lock path is refused before anything is created or opened: the lock
      // helper would otherwise follow it.
      if ((await this.directoryState(target)) === 'unsafe' || !(await this.safeTarget(`${target}.lock`))) {
        return { outcome: 'refused', reasonCode: 'unsafe-directory' };
      }
      await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
      if ((await this.directoryState(target)) !== 'ok') {
        return { outcome: 'refused', reasonCode: 'unsafe-directory' };
      }
      return await withFileLock(
        `${target}.lock`,
        async (): Promise<HostThrottleShadowAppendResult> => {
          // An interrupted rotation is put right first, so no earlier crash can block this append.
          await this.healRotation(target);
          const loaded = await this.readTail(target);
          if (!loaded.ok) {
            // Nothing is appended over (or rotated away from) a journal whose end cannot be read back.
            return { outcome: 'refused', reasonCode: 'store-unreadable' };
          }
          const current = loaded;
          const payload = this.payloadFor(current, line);
          if (current.size !== null && current.size + payload.length > this.maxFileBytes) {
            return await this.rotate(target, line, () => {
              restoreFailed = true;
            });
          }
          if (!(await this.writeRow(target, payload))) {
            // A refused append writes nothing: the journal goes back to the bytes it had, so no
            // partial or unsynced row is left behind for the readers.
            const restored = await this.restoreSize(target, current.size);
            if (!restored) {
              restoreFailed = true;
            }
            return {
              outcome: 'refused',
              reasonCode: restoreFailed ? 'journal-restore-failed' : 'store-unreadable',
            };
          }
          await this.dropSetAside(target);
          return { outcome: 'appended' };
        },
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (restoreFailed) {
        return { outcome: 'refused', reasonCode: 'journal-restore-failed' };
      }
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reasonCode: 'lock-timeout' };
      }
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
  }

  /** The `host-throttle` directory: absent, a real directory, or unsafe (a link or not a directory). */
  private async directoryState(target: string): Promise<'absent' | 'ok' | 'unsafe'> {
    try {
      const stat = await fs.lstat(dirname(target));
      return stat.isDirectory() && !stat.isSymbolicLink() ? 'ok' : 'unsafe';
    } catch (error: unknown) {
      return errnoOf(error) === 'ENOENT' ? 'absent' : 'unsafe';
    }
  }

  /** False when the path exists as a link or any other non-regular file. */
  private async safeTarget(path: string): Promise<boolean> {
    try {
      const stat = await fs.lstat(path);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch (error: unknown) {
      return errnoOf(error) === 'ENOENT';
    }
  }

  /**
   * Puts an interrupted rotation right, under the lock, before an append reads or rotates. The
   * rotation's steps are: stage `.next`, move the oldest generation to `.<n>.preserved`, shift the
   * others, rename the staged file into place, then drop `.<n>.preserved` and `.<n+1>`. Whatever
   * step it stopped at (a crash, or an unlink that failed and was ignored), what is left over is
   * one of three things and each has one answer:
   * - a staged `.next` was never acknowledged: it is dropped (a rotation that completed has none);
   * - `.<n>.preserved` is the oldest generation set aside: it goes back to `.<n>` when that slot
   *   is empty (nothing was shifted, or it is simply the oldest data again); when the slot is
   *   taken it is the generation a finished rotation evicts, and it goes only after an append
   *   worked (`dropSetAside`), as does `.<n+1>` (the end of a rotation that worked).
   * Nothing that holds recorded rows is deleted before the append is known to work.
   */
  private async healRotation(target: string): Promise<void> {
    const oldest = `${target}.${this.maxGenerations}`;
    const preserved = `${oldest}.preserved`;
    await unlessAbsent(() => fs.unlink(`${target}.next`));
    if ((await this.exists(preserved)) && !(await this.exists(oldest))) {
      await fs.rename(preserved, oldest);
    }
  }

  /**
   * After an append that worked: a generation set aside by an interrupted rotation, while its slot
   * is taken again, is the one a finished rotation evicts, so it goes now and not before. Best
   * effort: a failure leaves it for the next append or rotation.
   */
  private async dropSetAside(target: string): Promise<void> {
    const oldest = `${target}.${this.maxGenerations}`;
    try {
      if (await this.exists(oldest)) {
        await unlessAbsent(() => fs.unlink(`${oldest}.preserved`));
      }
    } catch {
      // Left for the next append.
    }
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await fs.lstat(path);
      return true;
    } catch (error: unknown) {
      if (errnoOf(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  /**
   * The end of the current journal, all an append needs: its size, whether it ends with a line
   * feed, and that its last row is a valid row. At most the last 8 KiB are read; the generations
   * and the rest of the file are never read. A last row that is torn or damaged, a file that is not
   * a regular file and a file past the size cap are refused.
   */
  private async readTail(target: string): Promise<Tail> {
    const handle = await this.openForRead(target);
    if (handle === null) {
      return { ok: true, size: null, endsWithNewline: true };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > this.maxFileBytes) {
        return { ok: false };
      }
      if (stat.size === 0) {
        return { ok: true, size: 0, endsWithNewline: true };
      }
      const length = Math.min(stat.size, TAIL_WINDOW_BYTES);
      const buffer = Buffer.alloc(length);
      const read = await this.readFully(handle, buffer, length, stat.size - length);
      if (read !== length) {
        return { ok: false };
      }
      const text = buffer.toString('utf8');
      const endsWithNewline = text.endsWith('\n');
      const body = endsWithNewline ? text.slice(0, -1) : text;
      const cut = body.lastIndexOf('\n');
      if (cut < 0 && stat.size > length) {
        return { ok: false };
      }
      let last: unknown;
      try {
        last = JSON.parse(body.slice(cut + 1));
      } catch {
        return { ok: false };
      }
      return parseRow(last) === null ? { ok: false } : { ok: true, size: stat.size, endsWithNewline };
    } finally {
      await handle.close();
    }
  }

  /** A journal that ends without a line feed gets one before the next row, never a joined row. */
  private payloadFor(current: { readonly size: number | null; readonly endsWithNewline: boolean }, line: Buffer): Buffer {
    if (current.size !== null && current.size > 0 && !current.endsWithNewline) {
      return Buffer.concat([NEWLINE, line]);
    }
    return line;
  }

  private async writeRow(target: string, payload: Buffer): Promise<boolean> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(
        target,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
        0o600,
      );
    } catch {
      return false;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return false;
      }
      await handle.chmod(0o600);
      await handle.writeFile(payload);
      await handle.sync();
      return true;
    } catch {
      return false;
    } finally {
      // The row is written and synced before this runs: a close that fails cannot undo it, and
      // reporting a refusal would invite a retry that appends the same row twice.
      await handle.close().catch(() => undefined);
    }
  }

  /**
   * Puts the journal back to the bytes it had before a failed write: the file is truncated to the
   * size it had under the lock, so the exact previous bytes are back and no partial row is left.
   * The file is not truncated at open: that would drop the previous bytes the truncate can no
   * longer bring back. A journal that was absent before the append is left absent again.
   */
  private async restoreSize(target: string, size: number | null): Promise<boolean> {
    try {
      if (size === null) {
        await unlessAbsent(() => fs.unlink(target));
        return true;
      }
      const handle = await fs.open(target, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, 0o600);
      try {
        await handle.truncate(size);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const stat = await fs.stat(target);
      return stat.size === size;
    } catch {
      return false;
    }
  }

  /**
   * Rotation: the fresh journal holding only the new row is written and synced at
   * `<target>.next` first. The oldest kept generation is moved aside, the other generations shift
   * one step older and the full journal moves to `.1`; only then is the staged file renamed into
   * place. The generation beyond the cap is untouched until that rename succeeds, so a failed
   * rotation leaves it exactly as it was. A failure at any step undoes the renames that completed,
   * so a refused append leaves every generation and the journal as they were; when an undo itself
   * fails the caller reports `journal-restore-failed`.
   */
  private async rotate(
    target: string,
    line: Buffer,
    onRestoreFailed: () => void,
  ): Promise<HostThrottleShadowAppendResult> {
    const staged = `${target}.next`;
    const oldest = `${target}.${this.maxGenerations}`;
    const preserved = `${oldest}.preserved`;
    const evictionPath = `${target}.${this.maxGenerations + 1}`;
    try {
      await this.writeFresh(staged, line);
    } catch (error: unknown) {
      // Staging failed before anything was renamed; a refused append leaves no staged file behind.
      await unlessAbsent(() => fs.unlink(staged)).catch(() => undefined);
      throw error;
    }
    const done: Array<readonly [string, string]> = [];
    try {
      const movedOldest = await this.renameIfPresent(oldest, preserved);
      if (movedOldest) {
        done.push([oldest, preserved]);
      }
      for (const [from, to] of this.rotationMoves(target)) {
        const moved = await this.renameIfPresent(from, to);
        if (moved) {
          done.push([from, to]);
        }
      }
      await fs.rename(staged, target);
    } catch (error: unknown) {
      // Undo the completed renames in reverse: each target path was vacated by its own shift, so
      // renaming it back restores the previous generation layout, the oldest generation included.
      const restored = await this.undoMoves(done);
      if (!restored) {
        onRestoreFailed();
      } else {
        await unlessAbsent(() => fs.unlink(staged)).catch(() => undefined);
      }
      throw error;
    }
    // The new row is durable in the fresh journal; only now may the generations beyond the cap go.
    await unlessAbsent(() => fs.unlink(preserved)).catch(() => undefined);
    await unlessAbsent(() => fs.unlink(evictionPath)).catch(() => undefined);
    return { outcome: 'appended' };
  }

  /** The renames a rotation performs after the oldest generation is moved aside. */
  private rotationMoves(target: string): Array<readonly [string, string]> {
    const moves: Array<readonly [string, string]> = [];
    for (let generation = this.maxGenerations - 1; generation >= 1; generation -= 1) {
      moves.push([`${target}.${generation}`, `${target}.${generation + 1}`]);
    }
    moves.push([target, `${target}.1`]);
    return moves;
  }

  /** Moves a generation when it exists; an absent source is not a failed move. */
  private async renameIfPresent(from: string, to: string): Promise<boolean> {
    try {
      await fs.rename(from, to);
      return true;
    } catch (error: unknown) {
      if (errnoOf(error) === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  private async undoMoves(moves: readonly (readonly [string, string])[]): Promise<boolean> {
    for (let index = moves.length - 1; index >= 0; index -= 1) {
      const move = moves[index];
      try {
        const restored = await this.renameIfPresent(move[1], move[0]);
        if (!restored) {
          return false;
        }
      } catch {
        // The first undo that fails ends the rollback: its source path stays occupied, so a
        // further rename would overwrite a generation.
        return false;
      }
    }
    return true;
  }

  private async writeFresh(path: string, line: Buffer): Promise<void> {
    const handle = await fs.open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('the staged shadow journal is not a regular file');
      }
      await handle.chmod(0o600);
      await handle.writeFile(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async loadState(): Promise<Loaded> {
    if (this.target === null) {
      return { ok: true, state: { rows: [...this.memory], size: null, endsWithNewline: true } };
    }
    const target = this.target;
    const directory = await this.directoryState(target);
    if (directory === 'unsafe' || !(await this.safeTarget(`${target}.lock`))) {
      return { ok: false, reasonCode: 'unsafe-directory' };
    }
    if (directory === 'absent') {
      // Nothing was ever recorded here, and a read creates no directory and no lock.
      return { ok: true, state: { rows: [], size: null, endsWithNewline: true } };
    }
    try {
      return await withFileLock(
        `${target}.lock`,
        () => this.scanJournal(target),
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { ok: false, reasonCode: 'lock-timeout' };
      }
      return { ok: false, reasonCode: 'store-unreadable' };
    }
  }

  /** Every kept generation and the journal, read in chronological order; the caller holds the lock. */
  private async scanJournal(target: string): Promise<Loaded> {
    const rows: HostThrottleShadowRow[] = [];
    let size: number | null = null;
    let endsWithNewline = true;
    for (const path of this.journalPaths(target)) {
      const file = await this.readBounded(path);
      if (file.kind === 'too-large') {
        return { ok: false, reasonCode: 'store-too-large' };
      }
      if (file.kind === 'absent') {
        continue;
      }
      const parsed = parseJournalText(file.bytes);
      if (!parsed.ok) {
        return { ok: false, reasonCode: 'malformed-row' };
      }
      rows.push(...parsed.rows);
      if (path === target) {
        size = file.bytes.length;
        endsWithNewline = parsed.endsWithNewline;
      }
    }
    return { ok: true, state: { rows, size, endsWithNewline } };
  }

  /** The generations oldest first, then the journal itself. */
  private journalPaths(target: string): string[] {
    const paths: string[] = [];
    for (let generation = this.maxGenerations; generation >= 1; generation -= 1) {
      paths.push(`${target}.${generation}`);
    }
    paths.push(target);
    return paths;
  }

  /**
   * The file's bytes within the size bound. A symlink is refused at open (O_NOFOLLOW), a
   * non-regular file after the stat on the same handle, and the read takes at most the cap plus
   * one byte, so a file that grows after the open cannot make it unbounded. Absence is `absent`;
   * every other failure throws and is reported by the caller as unreadable.
   */
  private async readBounded(target: string): Promise<FileBytes> {
    const handle = await this.openForRead(target);
    if (handle === null) {
      return { kind: 'absent' };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('the shadow journal is not a regular file');
      }
      if (stat.size > this.maxFileBytes) {
        return { kind: 'too-large' };
      }
      const limit = this.maxFileBytes + 1;
      const buffer = Buffer.alloc(limit);
      const read = await this.readFully(handle, buffer, limit);
      if (read > this.maxFileBytes) {
        return { kind: 'too-large' };
      }
      return { kind: 'bytes', bytes: buffer.subarray(0, read) };
    } finally {
      await handle.close();
    }
  }

  /** The journal opened for a bounded read, or null when the file is absent. */
  private async openForRead(target: string): Promise<fs.FileHandle | null> {
    try {
      return await fs.open(
        target,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
    } catch (error: unknown) {
      if (errnoOf(error) === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  /** Fills the buffer until it is full or the file ends; the number of bytes read is returned. */
  private async readFully(
    handle: fs.FileHandle,
    buffer: Buffer,
    limit: number,
    start = 0,
  ): Promise<number> {
    let filled = 0;
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, start + filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return filled;
  }
}

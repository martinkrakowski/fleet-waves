/**
 * WorkOrderingJournalAdapter implements WorkOrderingJournalPort as an append-only JSONL file under
 * `<stateDir>/work-ordering/journal.jsonl` (in memory when no state directory is given). Appends run
 * under the file lock and open with `O_APPEND | O_NOFOLLOW` at mode 0600, chmod'ed again so the mode
 * holds whatever the umask. Reads are bounded (`O_NOFOLLOW | O_NONBLOCK`, a regular-file check on the
 * handle, a byte cap plus one) and a damaged row makes the whole journal unreadable rather than
 * silently shorter: unknown is never an empty list. A full journal is rotated through numbered
 * generations `journal.jsonl.1` .. `journal.jsonl.5`: the fresh journal holding the new row is
 * written and synced at `journal.jsonl.next` before any rename, generations shift one step older
 * and the oldest is evicted only once the row is in place, so a refused append never rewrites or
 * loses a recorded row. A failed append that cannot be undone is `journal-restore-failed`. Every entry is validated strictly and
 * stores only ids, codes, digests, zoned ISO times and finite numbers. Deterministic; never throws.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

import type {
  WorkOrderingJournalAppendResult,
  WorkOrderingJournalEntry,
  WorkOrderingJournalEntryKind,
  WorkOrderingJournalListResult,
  WorkOrderingJournalLatestResult,
  WorkOrderingJournalPort,
  WorkOrderingJournalQuery,
  WorkOrderingJournalReadRefusalCode,
  WorkOrderingMode,
  WorkOrderingSuggestionEntry,
} from '../../application/ports/out/WorkOrderingJournalPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { FileLockTimeoutError, withFileLock } from './file-store.js';

export const WORK_ORDERING_JOURNAL_MAX_FILE_BYTES = 1_048_576;
export const WORK_ORDERING_JOURNAL_MAX_LINES = 5000;
export const WORK_ORDERING_JOURNAL_MAX_GENERATIONS = 5;
export const WORK_ORDERING_LIST_DEFAULT_MAX = 100;
export const WORK_ORDERING_LIST_MAX = 500;
const DIRECTORY_NAME = 'work-ordering';
const FILE_NAME = 'journal.jsonl';
const MAX_ARRAY_LENGTH = 256;
const ENTRY_LIMITS: PlainDataLimits = { maxDepth: 6, maxKeys: 16, maxArrayLength: MAX_ARRAY_LENGTH, maxNodes: 4096, maxStringLength: 256 };
const QUERY_LIMITS: PlainDataLimits = { maxDepth: 2, maxKeys: 8, maxArrayLength: 4, maxNodes: 16, maxStringLength: 128 };
const HOSTILE_REASONS: ReadonlySet<string> = new Set(['proxy', 'accessor', 'hostile', 'not-plain', 'detector-threw']);
const NON_FINITE_REASONS: ReadonlySet<string> = new Set(['non-finite-number', 'negative-zero']);

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DIGEST_PATTERN = /^[0-9a-f]{16,64}$/;
const MODES: readonly WorkOrderingMode[] = ['off', 'shadow', 'live'];
const KINDS: readonly WorkOrderingJournalEntryKind[] = ['suggestion', 'comparison', 'pin-change', 'mode-change', 'start-attribution'];
const PIN_ACTIONS: readonly string[] = ['set', 'remove', 'expire'];
const PIN_KINDS: readonly string[] = ['pin-first', 'pin-before', 'pin-after', 'hold', 'lock-order'];
const BASES: readonly string[] = ['computed', 'pinned'];
const COMMON_KEYS: readonly string[] = ['kind', 'recordId', 'projectId', 'recordedAtIso'];
const KIND_KEYS: Record<WorkOrderingJournalEntryKind, readonly string[]> = {
  suggestion: ['mode', 'inputDigest', 'policyRevision', 'pinsApplied', 'waves'],
  comparison: ['suggestionId', 'startedWorkOrderIds', 'inWave1Count', 'totalStartedCount', 'idleSlotMinutes'],
  'pin-change': ['pinId', 'action', 'actor', 'pinKind', 'workOrderId'],
  'mode-change': ['actor', 'fromMode', 'toMode'],
  'start-attribution': ['workOrderId', 'suggestionId', 'basis', 'reasonCodes', 'pinId', 'pinnedBy', 'pinnedAtIso'],
};
const WAVE_ROW_KEYS: readonly string[] = ['workOrderId', 'wave', 'position', 'reasonCodes', 'numbers'];
const NUMBER_KEYS: readonly string[] = ['code', 'value'];
const QUERY_KEYS: readonly string[] = ['projectId', 'max', 'kind', 'sinceIso'];

type PlainRecord = Record<string, unknown>;

type Input = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string };

type FileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

type Parsed =
  | { readonly ok: true; readonly rows: readonly WorkOrderingJournalEntry[]; readonly endsWithLineFeed: boolean }
  | { readonly ok: false };

type Current = {
  readonly size: number;
  readonly rowCount: number;
  readonly endsWithLineFeed: boolean;
  readonly bytes: Buffer;
};

type Loaded =
  | { readonly ok: true; readonly rows: readonly WorkOrderingJournalEntry[]; readonly current: Current | null }
  | { readonly ok: false; readonly reasonCode: WorkOrderingJournalReadRefusalCode };

export interface WorkOrderingJournalOptions {
  /** The installation state directory; omitted or blank means an in-memory journal for the process. */
  readonly stateDir?: string;
  readonly maxFileBytes?: number;
  readonly maxLines?: number;
  readonly lockTimeoutMs?: number;
  readonly maxGenerations?: number;
  readonly isProxy?: IsProxy;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

async function renameIfPresent(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') {
      throw error;
    }
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await fs.unlink(path);
  } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') {
      throw error;
    }
  }
}

function snapshotInput(value: unknown, isProxy: IsProxy, limits: PlainDataLimits): Input {
  const snapshot = snapshotPlainData(value, isProxy, limits);
  if (snapshot.ok) {
    return { ok: true, value: snapshot.value };
  }
  return { ok: false, reason: snapshot.reason };
}

function readRefusal(input: Extract<Input, { ok: false }>): WorkOrderingJournalReadRefusalCode {
  return HOSTILE_REASONS.has(input.reason) ? 'hostile-input' : 'invalid-input';
}

function isRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: PlainRecord, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && own.every((key) => keys.includes(key));
}

function isMember<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value) && !containsSecretShape(value);
}

function isCode(value: unknown): value is string {
  return typeof value === 'string' && CODE_PATTERN.test(value) && !containsSecretShape(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isBoundedList(value: unknown, item: (element: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length <= MAX_ARRAY_LENGTH && value.every((element) => item(element));
}

function isNumberPair(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, NUMBER_KEYS) && isCode(value.code) && isFiniteNumber(value.value);
}

function isWaveRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, WAVE_ROW_KEYS) &&
    isId(value.workOrderId) &&
    isPositiveInteger(value.wave) &&
    isPositiveInteger(value.position) &&
    isBoundedList(value.reasonCodes, isCode) &&
    isBoundedList(value.numbers, isNumberPair)
  );
}

const BODY_CHECKS: Record<WorkOrderingJournalEntryKind, (record: PlainRecord) => boolean> = {
  suggestion: (record) =>
    isMember(MODES, record.mode) &&
    typeof record.inputDigest === 'string' &&
    DIGEST_PATTERN.test(record.inputDigest) &&
    isId(record.policyRevision) &&
    isBoundedList(record.pinsApplied, isId) &&
    isBoundedList(record.waves, isWaveRow),
  comparison: (record) =>
    isId(record.suggestionId) &&
    isBoundedList(record.startedWorkOrderIds, isId) &&
    isNonNegativeInteger(record.inWave1Count) &&
    isNonNegativeInteger(record.totalStartedCount) &&
    (record.idleSlotMinutes === null || (isFiniteNumber(record.idleSlotMinutes) && record.idleSlotMinutes >= 0)),
  'pin-change': (record) =>
    isId(record.pinId) &&
    isMember(PIN_ACTIONS, record.action) &&
    isId(record.actor) &&
    isMember(PIN_KINDS, record.pinKind) &&
    isId(record.workOrderId),
  'mode-change': (record) => isId(record.actor) && isMember(MODES, record.fromMode) && isMember(MODES, record.toMode),
  'start-attribution': (record) =>
    isId(record.workOrderId) &&
    (record.suggestionId === null || isId(record.suggestionId)) &&
    isMember(BASES, record.basis) &&
    isBoundedList(record.reasonCodes, isCode) &&
    (record.pinId === null || isId(record.pinId)) &&
    (record.pinnedBy === null || isId(record.pinnedBy)) &&
    (record.pinnedAtIso === null || isZonedIsoDateTime(record.pinnedAtIso)),
};

/** The entry as a validated record, or null when it is not a valid journal entry. Never echoes input. */
function parseEntry(value: unknown): WorkOrderingJournalEntry | null {
  if (!isRecord(value) || !isMember(KINDS, value.kind)) {
    return null;
  }
  if (!hasExactKeys(value, [...COMMON_KEYS, ...KIND_KEYS[value.kind]])) {
    return null;
  }
  if (!isId(value.recordId) || !isId(value.projectId) || !isZonedIsoDateTime(value.recordedAtIso)) {
    return null;
  }
  if (!BODY_CHECKS[value.kind](value)) {
    return null;
  }
  return value as unknown as WorkOrderingJournalEntry;
}

interface ParsedQuery {
  readonly projectId: string;
  readonly max: number;
  readonly kind: WorkOrderingJournalEntryKind | undefined;
  readonly sinceIso: string | undefined;
}

function parseQuery(value: unknown): ParsedQuery | null {
  if (!isRecord(value) || !Object.keys(value).every((key) => QUERY_KEYS.includes(key)) || !isId(value.projectId)) {
    return null;
  }
  const max = value.max === undefined ? WORK_ORDERING_LIST_DEFAULT_MAX : value.max;
  if (!isPositiveInteger(max) || max > WORK_ORDERING_LIST_MAX) {
    return null;
  }
  if (value.kind !== undefined && !isMember(KINDS, value.kind)) {
    return null;
  }
  if (value.sinceIso !== undefined && !isZonedIsoDateTime(value.sinceIso)) {
    return null;
  }
  return { projectId: value.projectId, max, kind: value.kind, sinceIso: value.sinceIso };
}

export class WorkOrderingJournalAdapter implements WorkOrderingJournalPort {
  private readonly target: string | null;
  private readonly maxFileBytes: number;
  private readonly maxLines: number;
  private readonly lockTimeoutMs: number;
  private readonly maxGenerations: number;
  private readonly isProxy: IsProxy;
  private memory: WorkOrderingJournalEntry[] = [];
  /** Rotated generations, oldest first; at most `maxGenerations` are kept. */
  private memoryGenerations: (readonly WorkOrderingJournalEntry[])[] = [];
  private memoryBytes = 0;

  constructor(options: WorkOrderingJournalOptions = {}) {
    const stateDir = options.stateDir;
    this.target = stateDir === undefined || stateDir.trim().length === 0 ? null : join(stateDir, DIRECTORY_NAME, FILE_NAME);
    this.maxFileBytes = options.maxFileBytes ?? WORK_ORDERING_JOURNAL_MAX_FILE_BYTES;
    this.maxLines = options.maxLines ?? WORK_ORDERING_JOURNAL_MAX_LINES;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 500;
    this.maxGenerations = options.maxGenerations ?? WORK_ORDERING_JOURNAL_MAX_GENERATIONS;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async append(entry: WorkOrderingJournalEntry): Promise<WorkOrderingJournalAppendResult> {
    try {
      const input = snapshotInput(entry, this.isProxy, ENTRY_LIMITS);
      if (!input.ok) {
        if (HOSTILE_REASONS.has(input.reason)) {
          return { outcome: 'refused', reasonCode: 'hostile-input' };
        }
        return { outcome: 'refused', reasonCode: NON_FINITE_REASONS.has(input.reason) ? 'invalid-entry' : 'invalid-input' };
      }
      if (!isRecord(input.value)) {
        return { outcome: 'refused', reasonCode: 'invalid-input' };
      }
      const checked = parseEntry(input.value);
      if (checked === null) {
        return { outcome: 'refused', reasonCode: 'invalid-entry' };
      }
      const line = Buffer.from(`${JSON.stringify(checked)}\n`, 'utf8');
      if (line.length > this.maxFileBytes) {
        return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
      }
      if (this.target === null) {
        return this.appendToMemory(checked, line.length);
      }
      return await this.appendToFile(this.target, line);
    } catch {
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
  }

  async listRecent(query: WorkOrderingJournalQuery): Promise<WorkOrderingJournalListResult> {
    try {
      const input = snapshotInput(query, this.isProxy, QUERY_LIMITS);
      if (!input.ok) {
        return { outcome: 'unreadable', reasonCode: readRefusal(input) };
      }
      const checked = parseQuery(input.value);
      if (checked === null) {
        return { outcome: 'unreadable', reasonCode: 'invalid-input' };
      }
      const loaded = await this.loadRows();
      if (!loaded.ok) {
        return { outcome: 'unreadable', reasonCode: loaded.reasonCode };
      }
      const sinceMs = checked.sinceIso === undefined ? Number.NEGATIVE_INFINITY : Date.parse(checked.sinceIso);
      const matched = loaded.rows.filter(
        (row) =>
          row.projectId === checked.projectId &&
          (checked.kind === undefined || row.kind === checked.kind) &&
          Date.parse(row.recordedAtIso) >= sinceMs,
      );
      return { outcome: 'listed', entries: matched.slice(-checked.max) };
    } catch {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
  }

  async readLatestSuggestion(projectId: string): Promise<WorkOrderingJournalLatestResult> {
    try {
      const input = snapshotInput(projectId, this.isProxy, QUERY_LIMITS);
      if (!input.ok) {
        return { outcome: 'unreadable', reasonCode: readRefusal(input) };
      }
      if (!isId(input.value)) {
        return { outcome: 'unreadable', reasonCode: 'invalid-input' };
      }
      const loaded = await this.loadRows();
      if (!loaded.ok) {
        return { outcome: 'unreadable', reasonCode: loaded.reasonCode };
      }
      for (let index = loaded.rows.length - 1; index >= 0; index -= 1) {
        const row = loaded.rows[index];
        if (row.kind === 'suggestion' && row.projectId === input.value) {
          return { outcome: 'found', entry: row as WorkOrderingSuggestionEntry };
        }
      }
      return { outcome: 'not-found' };
    } catch {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
  }

  private appendToMemory(entry: WorkOrderingJournalEntry, length: number): WorkOrderingJournalAppendResult {
    if (this.memory.length >= this.maxLines || this.memoryBytes + length > this.maxFileBytes) {
      this.memoryGenerations.push(this.memory);
      if (this.memoryGenerations.length > this.maxGenerations) {
        this.memoryGenerations.shift();
      }
      this.memory = [];
      this.memoryBytes = 0;
    }
    this.memory.push(entry);
    this.memoryBytes += length;
    return { outcome: 'appended' };
  }

  private async appendToFile(target: string, line: Buffer): Promise<WorkOrderingJournalAppendResult> {
    // Held outside the write so that a later close or lock release failure cannot hide it.
    let restoreFailed = false;
    try {
      await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
      return await withFileLock(
        `${target}.lock`,
        async (): Promise<WorkOrderingJournalAppendResult> => {
          const loaded = await this.loadFilesUnlocked(target);
          if (!loaded.ok) {
            // Nothing is appended over (or rotated away from) a journal that cannot be fully read back.
            return { outcome: 'refused', reasonCode: 'store-unreadable' };
          }
          const current = loaded.current;
          let prefix = Buffer.alloc(0);
          if (current !== null && current.size > 0 && !current.endsWithLineFeed) {
            prefix = Buffer.from('\n', 'utf8');
          }
          const rotate =
            current !== null &&
            (current.rowCount >= this.maxLines || current.size + prefix.length + line.length > this.maxFileBytes);
          if (rotate) {
            // Rotation stages and syncs the fresh journal before any rename, so a failure to create,
            // write or sync it leaves the journal and every generation exactly as they were.
            return await this.appendRotated(target, line, () => {
              restoreFailed = true;
            });
          }
          const payload = Buffer.concat([prefix, line]);
          const handle = await fs.open(
            target,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
            0o600,
          );
          try {
            const stat = await handle.stat();
            if (!stat.isFile()) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            await handle.chmod(0o600);
            try {
              let written = 0;
              while (written < payload.length) {
                const result = await handle.write(payload, written, payload.length - written);
                if (result.bytesWritten <= 0) {
                  throw new Error('work-ordering journal write made no progress');
                }
                written += result.bytesWritten;
              }
              await handle.sync();
            } catch (error: unknown) {
              // A refused append writes nothing: the exact pre-append bytes go back (a bare truncate
              // back is not trusted), so no partial or unsynced row is left behind for readers.
              await this.restoreCurrent(target, current).catch(() => {
                restoreFailed = true;
              });
              throw error;
            }
          } finally {
            // The row is already written and synced; a failed close cannot undo it, and reporting a
            // refusal would invite a retry that appends the same row twice.
            await handle.close().catch(() => undefined);
          }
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

  /**
   * Rotation append: the fresh journal holding only the new row is written and synced at
   * `<target>.next` first; only then are the kept generations shifted one step older, the full
   * journal moved to `.1` and the staged file renamed into place. A failure at any step undoes the
   * renames that completed, so a refused append leaves every generation and the journal byte for
   * byte as they were; when an undo itself fails, `onRestoreFailed` is called and the remaining
   * files stay where they are. The generation beyond the cap is evicted only after success.
   */
  private async appendRotated(
    target: string,
    line: Buffer,
    onRestoreFailed: () => void,
  ): Promise<WorkOrderingJournalAppendResult> {
    const staged = `${target}.next`;
    try {
      const handle = await fs.open(
        staged,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
        0o600,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new Error('work-ordering staged journal is not a regular file');
        }
        await handle.chmod(0o600);
        let written = 0;
        while (written < line.length) {
          const result = await handle.write(line, written, line.length - written);
          if (result.bytesWritten <= 0) {
            throw new Error('work-ordering journal write made no progress');
          }
          written += result.bytesWritten;
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error: unknown) {
      // Staging failed before anything was renamed; a refused append leaves no staged file behind.
      await unlinkIfPresent(staged).catch(() => undefined);
      throw error;
    }
    const completed: Array<readonly [string, string]> = [];
    try {
      // The oldest generation moves to the eviction slot first, so no shift below overwrites a
      // generation that a rollback could not bring back.
      const evicted = `${target}.${this.maxGenerations + 1}`;
      const oldest = `${target}.${this.maxGenerations}`;
      await renameIfPresent(oldest, evicted);
      completed.push([oldest, evicted]);
      for (let generation = this.maxGenerations - 1; generation >= 1; generation -= 1) {
        const from = `${target}.${generation}`;
        const to = `${target}.${generation + 1}`;
        await renameIfPresent(from, to);
        completed.push([from, to]);
      }
      const first = `${target}.1`;
      await renameIfPresent(target, first);
      completed.push([target, first]);
      await fs.rename(staged, target);
    } catch (error: unknown) {
      // Undo the completed renames in reverse: each `to` path was vacated by its own shift, so
      // renaming it back restores the previous generation layout, oldest generation included.
      // The first undo that fails ends the rollback: its `from` path stays occupied, so a further
      // rename would overwrite a generation.
      try {
        for (const [from, to] of completed.reverse()) {
          await renameIfPresent(to, from);
        }
      } catch {
        onRestoreFailed();
      }
      await unlinkIfPresent(staged).catch(() => undefined);
      throw error;
    }
    // The new row is durable in the fresh journal; only now may the oldest generation go.
    await unlinkIfPresent(`${target}.${this.maxGenerations + 1}`).catch(() => undefined);
    return { outcome: 'appended' };
  }

  /**
   * Puts the exact pre-append bytes back after a failed write: the file is truncated at open and
   * rewritten from the bytes that were read under the lock, then read back and compared, so the
   * journal is restored even when truncating the partial row back alone does not hold. When there
   * was no journal file before the append, a refused append must leave it absent.
   */
  private async restoreCurrent(target: string, current: Current | null): Promise<void> {
    if (current === null) {
      await unlinkIfPresent(target);
      return;
    }
    const handle = await fs.open(target, fsConstants.O_WRONLY | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o600);
    try {
      await handle.chmod(0o600);
      let written = 0;
      while (written < current.bytes.length) {
        const result = await handle.write(current.bytes, written, current.bytes.length - written);
        if (result.bytesWritten <= 0) {
          throw new Error('work-ordering journal restore made no progress');
        }
        written += result.bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    const restored = await this.readBounded(target);
    if (restored.kind !== 'bytes' || !restored.bytes.equals(current.bytes)) {
      throw new Error('work-ordering journal restore did not reproduce the previous journal');
    }
  }

  private async loadRows(): Promise<Loaded> {
    if (this.target === null) {
      return { ok: true, rows: [...this.memoryGenerations.flat(), ...this.memory], current: null };
    }
    const target = this.target;
    try {
      return await withFileLock(`${target}.lock`, () => this.loadFilesUnlocked(target), { timeoutMs: this.lockTimeoutMs });
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { ok: false, reasonCode: 'lock-timeout' };
      }
      return { ok: false, reasonCode: 'store-unreadable' };
    }
  }

  /** Every kept generation and the journal, read in chronological order; the caller holds the lock. */
  private async loadFilesUnlocked(target: string): Promise<Loaded> {
    const paths: string[] = [];
    for (let generation = this.maxGenerations; generation >= 1; generation -= 1) {
      paths.push(`${target}.${generation}`);
    }
    paths.push(target);
    const rows: WorkOrderingJournalEntry[] = [];
    let current: Current | null = null;
    for (const path of paths) {
      const file = await this.readBounded(path);
      if (file.kind === 'too-large') {
        return { ok: false, reasonCode: 'store-too-large' };
      }
      if (file.kind === 'absent') {
        continue;
      }
      const parsed = this.parse(file.bytes);
      if (!parsed.ok) {
        return { ok: false, reasonCode: 'malformed-row' };
      }
      rows.push(...parsed.rows);
      if (path === target) {
        current = {
          size: file.bytes.length,
          rowCount: parsed.rows.length,
          endsWithLineFeed: parsed.endsWithLineFeed,
          bytes: file.bytes,
        };
      }
    }
    return { ok: true, rows, current };
  }

  private parse(bytes: Buffer): Parsed {
    const text = bytes.toString('utf8');
    const rows: WorkOrderingJournalEntry[] = [];
    const endsWithLineFeed = text.length === 0 || text.endsWith('\n');
    const body = text.length === 0 ? '' : endsWithLineFeed ? text.slice(0, -1) : text;
    const lines = text.length === 0 ? [] : body.split('\n');
    for (const raw of lines) {
      if (raw.length === 0) {
        return { ok: false };
      }
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        return { ok: false };
      }
      const checked = parseEntry(value);
      if (checked === null) {
        return { ok: false };
      }
      rows.push(checked);
      if (rows.length > this.maxLines) {
        return { ok: false };
      }
    }
    return { ok: true, rows, endsWithLineFeed };
  }

  /**
   * The file's bytes within the size bound. A symlink is refused at open (O_NOFOLLOW), a
   * non-regular file after fstat on the same handle, and the read takes at most the cap plus one
   * byte, so a file that grows after the open cannot make it unbounded. Absence is `absent`;
   * every other failure throws and is reported by the caller as unreadable.
   */
  private async readBounded(target: string): Promise<FileBytes> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { kind: 'absent' };
      }
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('work-ordering journal is not a regular file');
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

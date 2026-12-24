/**
 * FindingsLogJsonlAdapter implements FindingsLogPort as an append-only JSONL file under
 * `<stateDir>/sentinel/findings.jsonl` (in memory when no state directory is given). Appends run
 * under the shared file lock and open with `O_APPEND | O_NOFOLLOW` at mode 0600, chmod'ed
 * again so the mode holds whatever the umask. Reads are bounded (`O_NOFOLLOW | O_NONBLOCK`, a
 * regular-file check on the handle, a byte cap plus one) and a damaged row makes the whole log
 * unreadable rather than silently shorter: unknown is never an empty list. Byte and line budgets
 * are enforced on append by a bounded rotation: a full log is renamed to `findings.jsonl.1` (one
 * previous generation is kept) and a fresh log starts; reads cover both, so the debounce still sees
 * recent findings. Never throws; refusals are typed and echo no file content.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  AppendFindingResult,
  DoctorFindingRecord,
  FindingsLogPort,
  ListFindingsResult,
  UnknownCheckFindingRecord,
} from '../../application/ports/out/FindingsLogPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { INVARIANT_IDS, isUnknownInvariantId } from '../../domain/invariant-checks.js';
import { FINDING_OPTIONAL_KEYS, FINDING_RECORD_KEYS, parseFindingRecord } from './DoctorFindingRecord.helper.js';
import { FileLockTimeoutError, withFileLock } from './file-store.js';

export const FINDINGS_LOG_MAX_FILE_BYTES = 1_048_576;
export const FINDINGS_LOG_MAX_LINES = 5000;
const DIRECTORY_NAME = 'sentinel';
const FILE_NAME = 'findings.jsonl';
const RECORD_LIMITS = { maxDepth: 2, maxKeys: 16, maxArrayLength: 4, maxNodes: 32, maxStringLength: 1024 } as const;
const QUERY_LIMITS = { maxDepth: 2, maxKeys: 4, maxArrayLength: 4, maxNodes: 8, maxStringLength: 64 } as const;

export interface FindingsLogJsonlOptions {
  /** The installation state directory; omitted means an in-memory log for the process. */
  readonly stateDir?: string;
  readonly maxFileBytes?: number;
  readonly maxLines?: number;
  readonly lockTimeoutMs?: number;
  /**
   * Findings newer than this many minutes (default 30; pass the debounce window) are never rotated
   * away: a rotation that would discard one is refused as `log-budget-exhausted`, so the caller fails
   * closed instead of re-diagnosing.
   */
  readonly retainMinutes?: number;
  readonly isProxy?: IsProxy;
}

type FileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

type Parsed =
  | { readonly ok: true; readonly rows: readonly UnknownCheckFindingRecord[]; readonly endsWithLineFeed: boolean }
  | { readonly ok: false };

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function serialize(record: DoctorFindingRecord): string {
  const ordered: Record<string, unknown> = {};
  for (const key of [...FINDING_RECORD_KEYS, ...FINDING_OPTIONAL_KEYS]) {
    ordered[key] = (record as unknown as Record<string, unknown>)[key] ?? null;
  }
  return JSON.stringify(ordered);
}

/**
 * One stored row. A row of an unknown check passes the same rules, on a copy that carries a known id, and
 * gets its own id back.
 */
function parseStoredRow(value: unknown): UnknownCheckFindingRecord | null {
  const row = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (row === null || !isUnknownInvariantId(row.invariantId)) {
    return parseFindingRecord(value);
  }
  const checked = parseFindingRecord({ ...row, invariantId: INVARIANT_IDS[0] });
  return checked === null ? null : { ...checked, invariantId: row.invariantId as string };
}

export class FindingsLogJsonlAdapter implements FindingsLogPort {
  private readonly target: string | null;
  private readonly maxFileBytes: number;
  private readonly maxLines: number;
  private readonly lockTimeoutMs: number;
  private readonly retainMs: number;
  private readonly isProxy: IsProxy;
  private memory: DoctorFindingRecord[] = [];
  private memoryPrevious: readonly DoctorFindingRecord[] = [];
  private memoryBytes = 0;

  constructor(options: FindingsLogJsonlOptions = {}) {
    const stateDir = options.stateDir;
    this.target = stateDir === undefined || stateDir.trim().length === 0 ? null : join(stateDir, DIRECTORY_NAME, FILE_NAME);
    this.maxFileBytes = options.maxFileBytes ?? FINDINGS_LOG_MAX_FILE_BYTES;
    this.maxLines = options.maxLines ?? FINDINGS_LOG_MAX_LINES;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 500;
    this.retainMs = (options.retainMinutes ?? 30) * 60_000;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async listRecentFindings(query: { readonly sinceIso: string }): Promise<ListFindingsResult> {
    try {
      const snapshot = snapshotPlainData(query, this.isProxy, QUERY_LIMITS);
      if (!snapshot.ok) {
        return { outcome: 'unreadable', reasonCode: snapshot.reason === 'hostile' || snapshot.reason === 'proxy' || snapshot.reason === 'accessor' ? 'hostile-input' : 'invalid-input' };
      }
      const value = snapshot.value as Record<string, unknown> | null;
      if (typeof value !== 'object' || value === null || Object.keys(value).length !== 1 || !isZonedIsoDateTime(value.sinceIso)) {
        return { outcome: 'unreadable', reasonCode: 'invalid-input' };
      }
      const sinceMs = Date.parse(value.sinceIso);
      let rows: readonly UnknownCheckFindingRecord[];
      if (this.target === null) {
        rows = [...this.memoryPrevious, ...this.memory];
      } else {
        // The previous (rotated) file is read too, so a rotation never hides a recent finding.
        const all: UnknownCheckFindingRecord[] = [];
        for (const path of [`${this.target}.1`, this.target]) {
          const file = await this.readBounded(path);
          if (file.kind === 'too-large') {
            return { outcome: 'unreadable', reasonCode: 'store-too-large' };
          }
          if (file.kind === 'absent') {
            continue;
          }
          const parsed = this.parse(file.bytes);
          if (!parsed.ok) {
            return { outcome: 'unreadable', reasonCode: 'malformed-row' };
          }
          all.push(...parsed.rows);
        }
        rows = all;
      }
      const recent = rows.filter((row) => Date.parse(row.recordedAtIso) >= sinceMs);
      const unknown = recent.filter((row) => isUnknownInvariantId(row.invariantId));
      const findings = recent.filter((row) => !isUnknownInvariantId(row.invariantId)) as DoctorFindingRecord[];
      return { outcome: 'listed', findings, ...(unknown.length === 0 ? {} : { unknownCheckFindings: unknown }) };
    } catch {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
  }

  async appendFinding(record: DoctorFindingRecord): Promise<AppendFindingResult> {
    try {
      const snapshot = snapshotPlainData(record, this.isProxy, RECORD_LIMITS);
      if (!snapshot.ok) {
        return { outcome: 'refused', reasonCode: snapshot.reason === 'hostile' || snapshot.reason === 'proxy' || snapshot.reason === 'accessor' ? 'hostile-input' : 'invalid-input' };
      }
      const checked = parseFindingRecord(snapshot.value);
      if (checked === null) {
        return { outcome: 'refused', reasonCode: 'invalid-record' };
      }
      const line = Buffer.from(`${serialize(checked)}\n`, 'utf8');
      if (this.target === null) {
        if (line.length > this.maxFileBytes) {
          return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
        }
        if (this.memory.length >= this.maxLines || this.memoryBytes + line.length > this.maxFileBytes) {
          // The same bounded rotation as the file: one previous generation is kept, and never at the
          // cost of a finding still inside the retention window.
          if (this.newestMs(this.memoryPrevious) > Date.parse(checked.recordedAtIso) - this.retainMs) {
            return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
          }
          this.memoryPrevious = this.memory;
          this.memory = [];
          this.memoryBytes = 0;
        }
        this.memory.push(checked);
        this.memoryBytes += line.length;
        return { outcome: 'appended' };
      }
      return await this.appendToFile(this.target, line, Date.parse(checked.recordedAtIso));
    } catch {
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
  }

  private async appendToFile(target: string, line: Buffer, atMs: number): Promise<AppendFindingResult> {
    try {
      await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
      return await withFileLock(
        `${target}.lock`,
        async (): Promise<AppendFindingResult> => {
          let existing = await this.readBounded(target);
          let prefix = Buffer.alloc(0);
          let rotate = existing.kind === 'too-large';
          if (existing.kind === 'bytes') {
            const parsed = this.parse(existing.bytes);
            if (!parsed.ok) {
              // Nothing is appended over (or rotated away from) a log that cannot be fully read back.
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            rotate = parsed.rows.length >= this.maxLines || existing.bytes.length + line.length + 1 > this.maxFileBytes;
            if (!rotate && existing.bytes.length > 0 && !parsed.endsWithLineFeed) {
              prefix = Buffer.from('\n', 'utf8');
            }
          }
          if (rotate) {
            // Bounded rotation: the full log becomes the one previous file (replacing an older one)
            // and a fresh log starts, so recording never stops and the debounce keeps seeing recent rows.
            const previous = await this.readBounded(`${target}.1`);
            if (previous.kind === 'too-large') {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            if (previous.kind === 'bytes') {
              const parsedPrevious = this.parse(previous.bytes);
              if (!parsedPrevious.ok) {
                return { outcome: 'refused', reasonCode: 'store-unreadable' };
              }
              // Replacing the previous file must not drop a finding the debounce still needs.
              if (this.newestMs(parsedPrevious.rows) > atMs - this.retainMs) {
                return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
              }
            }
            await fs.rename(target, `${target}.1`);
            existing = { kind: 'absent' };
          }
          const size = existing.kind === 'bytes' ? existing.bytes.length : 0;
          const payload = Buffer.concat([prefix, line]);
          if (size + payload.length > this.maxFileBytes) {
            return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
          }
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
            await handle.write(payload);
            await handle.sync();
          } finally {
            await handle.close();
          }
          return { outcome: 'appended' };
        },
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reasonCode: 'lock-timeout' };
      }
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
  }

  private newestMs(rows: readonly UnknownCheckFindingRecord[]): number {
    let newest = Number.NEGATIVE_INFINITY;
    for (const row of rows) {
      newest = Math.max(newest, Date.parse(row.recordedAtIso));
    }
    return newest;
  }

  private parse(bytes: Buffer): Parsed {
    const text = bytes.toString('utf8');
    const rows: UnknownCheckFindingRecord[] = [];
    const lines = text.split('\n');
    const endsWithLineFeed = text.length === 0 || text.endsWith('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      if (raw.length === 0) {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        return { ok: false };
      }
      const checked = parseStoredRow(value);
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
        throw new Error('findings log is not a regular file');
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

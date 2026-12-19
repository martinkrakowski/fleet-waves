/**
 * IncidentStoreAdapter is the append-only incident store used by Lane Doctor.
 *
 * On disk, incidents live at `<stateDir>/sentinel/incidents.jsonl`, rotate into
 * numbered sealed segments, and are indexed by `incidents.index.json`. All
 * mutations are serialized by `<stateDir>/sentinel/doctor.lock`. Free text is
 * screened before it is serialized and screened again before it is returned,
 * so a row left by an older writer cannot expose a credential.
 *
 * A crash after a segment rename but before the index update leaves one
 * valid next segment unindexed. Reads include that segment, and the next
 * locked append repairs the index before writing the active log.
 *
 * The adapter fails closed: malformed or hostile input and unreadable state
 * produce typed results rather than exceptions, an empty list, or a partial
 * write over data that could not be understood.
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
} from '@fleet/shared';

import {
  INCIDENT_STORE_REASON_CODES,
  type AppendIncidentResult,
  type IncidentCount,
  type IncidentStorePort,
  type IncidentStoreReasonCode,
  type IncidentStoreRecord,
  type ListIncidentsResult,
} from '../../application/ports/out/IncidentStorePort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { INVARIANT_IDS } from '../../domain/invariant-checks.js';
import { FileLockTimeoutError, withFileLock } from './file-store.js';

export const INCIDENT_STORE_MAX_FILE_BYTES = 1_048_576;
export const INCIDENT_INDEX_MAX_BYTES = 1_048_576;
export const MEMORY_PREVIOUS_BYTE_CAP = 4_194_304;
export const INCIDENT_MAX_COUNTS = 64;

export const INCIDENT_TEXT_LIMITS = {
  summary: 600,
  detail: 2_000,
  reason: 1_000,
} as const;

type IncidentRecord = IncidentStoreRecord;

export interface IncidentStoreOptions {
  /** The installation state directory; omitted or blank means in-memory storage. */
  readonly stateDir?: string;
  readonly maxFileBytes?: number;
  readonly indexMaxBytes?: number;
  readonly lockTimeoutMs?: number;
  readonly isProxy?: IsProxy;
}

export const INCIDENT_RECORD_KEYS: readonly string[] = [
  'invariantId',
  'recordedAtIso',
  'summary',
  'detail',
  'reason',
  'reasonCode',
  'counts',
];

/** A listing retakes its snapshot at most this many times when a sealed segment no longer matches the index. */
const LIST_SNAPSHOT_ATTEMPTS = 3;
const DIRECTORY_NAME = 'sentinel';
const FILE_NAME = 'incidents.jsonl';
const INDEX_FILE_NAME = 'incidents.index.json';
const LOCK_FILE_NAME = 'doctor.lock';
const SEGMENT_NAME = /^incidents\.jsonl\.([1-9][0-9]*)$/;
const COUNT_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REDACTED_CODE = /^redacted:[a-z0-9-]{1,48}$/;
const WHITESPACE = /\s+/g;
const RECORD_LIMITS = {
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: INCIDENT_MAX_COUNTS,
  maxNodes: 256,
  maxStringLength: 262_144,
} as const;
const QUERY_LIMITS = {
  maxDepth: 2,
  maxKeys: 16,
  maxArrayLength: 1,
  maxNodes: 32,
  maxStringLength: 64,
} as const;

interface SegmentMetadata {
  readonly sequence: number;
  readonly fileName: string;
  readonly bytes: number;
}

interface SegmentIndex {
  readonly schemaVersion: 1;
  readonly segments: readonly SegmentMetadata[];
}

type FileBytes =
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'bytes'; readonly bytes: Buffer };

type ListSnapshot =
  | { readonly kind: 'result'; readonly result: ListIncidentsResult }
  | { readonly kind: 'snapshot'; readonly segments: readonly SegmentMetadata[]; readonly active: FileBytes };

type ParsedJsonl =
  | {
      readonly ok: true;
      readonly rows: readonly IncidentRecord[];
      readonly completeBytes: number;
      readonly trailingBytes: number;
    }
  | { readonly ok: false };

type IndexState =
  | {
      readonly kind: 'ok';
      readonly segments: readonly SegmentMetadata[];
      readonly recoveredSegment: SegmentMetadata | null;
    }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'too-large' };

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function isHostileSnapshotReason(reason: string): boolean {
  return reason === 'hostile' || reason === 'proxy' || reason === 'accessor';
}

function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length) {
    return false;
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !expected.includes(key)) {
      return false;
    }
  }
  return true;
}

/**
 * A count code is validated for shape, then screened like the other text fields: a code that trips a pattern is stored as
 * `redacted:<pattern-name>`, and a redacted form already stored is accepted back on read.
 */
function screenCountCode(code: string): string | null {
  if (REDACTED_CODE.test(code)) {
    return code;
  }
  if (!COUNT_CODE.test(code)) {
    return null;
  }
  const screened = screenFreeText(code, 64);
  return screened === code || REDACTED_CODE.test(screened) ? screened : null;
}

function parseCount(value: unknown): IncidentCount | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!hasExactKeys(value, ['code', 'count'])) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.code !== 'string') {
    return null;
  }
  const code = screenCountCode(record.code);
  if (code === null) {
    return null;
  }
  if (
    typeof record.count !== 'number' ||
    !Number.isSafeInteger(record.count) ||
    record.count < 0
  ) {
    return null;
  }
  return { code, count: record.count };
}

function parseIncidentRecord(value: unknown): IncidentRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!hasExactKeys(value, INCIDENT_RECORD_KEYS)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.invariantId !== 'string' ||
    !(INVARIANT_IDS as readonly string[]).includes(record.invariantId)
  ) {
    return null;
  }
  if (!isZonedIsoDateTime(record.recordedAtIso)) {
    return null;
  }
  if (typeof record.summary !== 'string' || typeof record.reason !== 'string') {
    return null;
  }
  if (record.detail !== null && typeof record.detail !== 'string') {
    return null;
  }
  if (
    typeof record.reasonCode !== 'string' ||
    !(INCIDENT_STORE_REASON_CODES as readonly string[]).includes(record.reasonCode)
  ) {
    return null;
  }
  if (!Array.isArray(record.counts) || record.counts.length > INCIDENT_MAX_COUNTS) {
    return null;
  }
  const counts: IncidentCount[] = [];
  for (let index = 0; index < record.counts.length; index += 1) {
    if (!Object.hasOwn(record.counts, index)) {
      return null;
    }
    const count = parseCount(record.counts[index]);
    if (count === null) {
      return null;
    }
    counts.push(count);
  }
  return {
    invariantId: record.invariantId,
    recordedAtIso: record.recordedAtIso,
    summary: screenFreeText(record.summary, INCIDENT_TEXT_LIMITS.summary),
    detail:
      record.detail === null
        ? null
        : screenFreeText(record.detail, INCIDENT_TEXT_LIMITS.detail),
    reason: screenFreeText(record.reason, INCIDENT_TEXT_LIMITS.reason),
    reasonCode: record.reasonCode as IncidentStoreReasonCode,
    counts,
  };
}

function stripControlCharacters(text: string): string {
  const kept: string[] = [];
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      continue;
    }
    kept.push(character);
  }
  return kept.join('');
}

/**
 * Remove C0/C1 controls, then screen both the original and normalized forms.
 * Screening the original as well as the stripped form means a control inserted
 * into a credential cannot hide the credential until after it is stripped.
 */
export function screenFreeText(text: string, maxLength: number = INCIDENT_TEXT_LIMITS.summary): string {
  const stripped = stripControlCharacters(text);
  const squeezed = stripped.replace(WHITESPACE, ' ').trim();
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    if (pattern.regex.test(text) || pattern.regex.test(stripped) || pattern.regex.test(squeezed)) {
      return `redacted:${pattern.name}`;
    }
  }
  if (containsSecretShape(text) || containsSecretShape(stripped) || containsSecretShape(squeezed)) {
    return 'redacted:secret-shape';
  }
  const limit = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : 0;
  return stripped.slice(0, limit);
}

function serializeIncident(record: IncidentRecord): Buffer {
  const ordered = {
    invariantId: record.invariantId,
    recordedAtIso: record.recordedAtIso,
    summary: record.summary,
    detail: record.detail,
    reason: record.reason,
    reasonCode: record.reasonCode,
    counts: record.counts.map((count) => ({ code: count.code, count: count.count })),
  };
  return Buffer.from(`${JSON.stringify(ordered)}\n`, 'utf8');
}

function serializeSegmentIndex(index: SegmentIndex): Buffer {
  return Buffer.from(`${JSON.stringify(index)}\n`, 'utf8');
}

async function writeAll(handle: Awaited<ReturnType<typeof fs.open>>, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
    if (bytesWritten <= 0) {
      throw new Error('the incident store write made no progress');
    }
    offset += bytesWritten;
  }
}

function parseIndex(value: unknown): SegmentIndex | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!hasExactKeys(value, ['schemaVersion', 'segments'])) {
    return null;
  }
  const index = value as Record<string, unknown>;
  if (index.schemaVersion !== 1 || !Array.isArray(index.segments)) {
    return null;
  }
  const segments: SegmentMetadata[] = [];
  let previousSequence = 0;
  for (let position = 0; position < index.segments.length; position += 1) {
    if (!Object.hasOwn(index.segments, position)) {
      return null;
    }
    const valueSegment = index.segments[position];
    if (
      typeof valueSegment !== 'object' ||
      valueSegment === null ||
      Array.isArray(valueSegment) ||
      !hasExactKeys(valueSegment, ['sequence', 'fileName', 'bytes'])
    ) {
      return null;
    }
    const segment = valueSegment as Record<string, unknown>;
    if (
      typeof segment.sequence !== 'number' ||
      !Number.isSafeInteger(segment.sequence) ||
      segment.sequence <= previousSequence
    ) {
      return null;
    }
    if (
      segment.fileName !== `${FILE_NAME}.${segment.sequence}` ||
      typeof segment.bytes !== 'number' ||
      !Number.isSafeInteger(segment.bytes) ||
      segment.bytes < 0
    ) {
      return null;
    }
    segments.push({
      sequence: segment.sequence,
      fileName: segment.fileName,
      bytes: segment.bytes,
    });
    previousSequence = segment.sequence;
  }
  return { schemaVersion: 1, segments };
}

export class IncidentStoreAdapter implements IncidentStorePort {
  private readonly target: string | null;
  private readonly indexPath: string | null;
  private readonly lockPath: string | null;
  private readonly maxFileBytes: number;
  private readonly indexMaxBytes: number;
  private readonly lockTimeoutMs: number;
  private readonly isProxy: IsProxy;
  private memory: IncidentRecord[] = [];
  private memoryPrevious: IncidentRecord[] = [];
  private memoryBytes = 0;
  private memoryPreviousBytes = 0;

  constructor(options: IncidentStoreOptions = {}) {
    const stateDir = options.stateDir;
    const inMemory = stateDir === undefined || stateDir.trim().length === 0;
    this.target = inMemory ? null : join(stateDir, DIRECTORY_NAME, FILE_NAME);
    this.indexPath = inMemory ? null : join(stateDir, DIRECTORY_NAME, INDEX_FILE_NAME);
    this.lockPath = inMemory ? null : join(stateDir, DIRECTORY_NAME, LOCK_FILE_NAME);
    this.maxFileBytes =
      typeof options.maxFileBytes === 'number' &&
      Number.isSafeInteger(options.maxFileBytes) &&
      options.maxFileBytes > 0
        ? options.maxFileBytes
        : INCIDENT_STORE_MAX_FILE_BYTES;
    this.indexMaxBytes =
      typeof options.indexMaxBytes === 'number' &&
      Number.isSafeInteger(options.indexMaxBytes) &&
      options.indexMaxBytes > 0
        ? options.indexMaxBytes
        : INCIDENT_INDEX_MAX_BYTES;
    this.lockTimeoutMs =
      typeof options.lockTimeoutMs === 'number' &&
      Number.isFinite(options.lockTimeoutMs) &&
      options.lockTimeoutMs >= 0
        ? Math.floor(options.lockTimeoutMs)
        : 500;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async appendIncident(record: unknown): Promise<AppendIncidentResult> {
    const snapshot = snapshotPlainData(record, this.isProxy, RECORD_LIMITS);
    if (!snapshot.ok) {
      return {
        outcome: 'refused',
        reasonCode: isHostileSnapshotReason(snapshot.reason) ? 'hostile-input' : 'invalid-input',
      };
    }
    const checked = parseIncidentRecord(snapshot.value);
    if (checked === null) {
      return { outcome: 'refused', reasonCode: 'invalid-input' };
    }
    const line = serializeIncident(checked);
    if (line.length > this.maxFileBytes) {
      return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
    }
    if (this.target === null) {
      return this.appendInMemory(checked, line);
    }
    return this.appendToFile(line);
  }

  async listIncidents(input?: unknown): Promise<ListIncidentsResult> {
    const hasInput = arguments.length > 0;
    const candidate = hasInput ? input : {};
    const snapshot = snapshotPlainData(candidate, this.isProxy, QUERY_LIMITS);
    if (!snapshot.ok) {
      return {
        outcome: 'unreadable',
        reasonCode: isHostileSnapshotReason(snapshot.reason) ? 'hostile-input' : 'invalid-input',
      };
    }
    if (
      typeof snapshot.value !== 'object' ||
      snapshot.value === null ||
      Array.isArray(snapshot.value) ||
      !hasExactKeys(snapshot.value, [])
    ) {
      return { outcome: 'unreadable', reasonCode: 'invalid-input' };
    }
    if (this.target === null) {
      return {
        outcome: 'listed',
        incidents: [...this.memoryPrevious, ...this.memory],
      };
    }
    return this.listLocked();
  }

  /**
   * A listing needs a consistent view of the index, the directory and the active file: a rotation between those reads would
   * return an incomplete list as `listed`. So those three are read under the same lock as an append, and only those: a sealed
   * segment never changes after it is sealed, so the segments are read after the lock is released (a long read cannot make an
   * append time out). A segment that is missing or differs from the index by then is a stale snapshot: the snapshot is taken
   * again, a bounded number of times, and the last answer stands. A held lock past the timeout is an unreadable store, never a
   * partial list. With no state directory yet there is nothing to rotate.
   */
  private async listLocked(): Promise<ListIncidentsResult> {
    const lockPath = this.lockPath;
    const target = this.target;
    if (lockPath === null || target === null) {
      return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
    try {
      await fs.stat(dirname(target));
    } catch (error: unknown) {
      return errorCode(error) === 'ENOENT'
        ? { outcome: 'listed', incidents: [] }
        : { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    }
    let last: ListIncidentsResult = { outcome: 'unreadable', reasonCode: 'store-unreadable' };
    for (let attempt = 0; attempt < LIST_SNAPSHOT_ATTEMPTS; attempt += 1) {
      try {
        const snapshot = await withFileLock(lockPath, async () => await this.snapshotForList(), {
          timeoutMs: this.lockTimeoutMs,
        });
        if (snapshot.kind === 'result') {
          return snapshot.result;
        }
        const outcome = await this.assembleList(snapshot);
        if (outcome.kind === 'done') {
          return outcome.result;
        }
        last = outcome.result;
      } catch {
        return { outcome: 'unreadable', reasonCode: 'store-unreadable' };
      }
    }
    return last;
  }

  /** Under the lock: the index, the directory and the active file, read once. */
  private async snapshotForList(): Promise<ListSnapshot> {
    const target = this.target;
    if (target === null) {
      return { kind: 'result', result: { outcome: 'unreadable', reasonCode: 'store-unreadable' } };
    }
    const indexState = await this.readIndexState();
    if (indexState.kind === 'malformed') {
      return { kind: 'result', result: { outcome: 'unreadable', reasonCode: 'malformed-index' } };
    }
    if (indexState.kind === 'too-large') {
      return { kind: 'result', result: { outcome: 'unreadable', reasonCode: 'store-too-large' } };
    }
    const segments =
      indexState.recoveredSegment === null ? indexState.segments : [...indexState.segments, indexState.recoveredSegment];
    const active = await this.readBounded(target);
    if (active.kind === 'too-large') {
      return { kind: 'result', result: { outcome: 'unreadable', reasonCode: 'store-too-large' } };
    }
    return { kind: 'snapshot', segments, active };
  }

  /** Outside the lock: the sealed segments of a snapshot, then its active rows. `retry` means the snapshot went stale. */
  private async assembleList(
    snapshot: Extract<ListSnapshot, { kind: 'snapshot' }>,
  ): Promise<{ kind: 'done' | 'retry'; result: ListIncidentsResult }> {
    const target = this.target;
    if (target === null) {
      return { kind: 'done', result: { outcome: 'unreadable', reasonCode: 'store-unreadable' } };
    }
    const incidents: IncidentRecord[] = [];
    for (const segment of snapshot.segments) {
      const file = await this.readBounded(join(dirname(target), segment.fileName));
      if (file.kind === 'too-large') {
        return { kind: 'done', result: { outcome: 'unreadable', reasonCode: 'store-too-large' } };
      }
      if (file.kind === 'absent' || file.bytes.length !== segment.bytes) {
        return { kind: 'retry', result: { outcome: 'unreadable', reasonCode: 'malformed-index' } };
      }
      const parsed = this.parseJsonl(file.bytes);
      if (!parsed.ok || parsed.trailingBytes > 0) {
        return { kind: 'done', result: { outcome: 'unreadable', reasonCode: 'malformed-row' } };
      }
      incidents.push(...parsed.rows);
    }
    if (snapshot.active.kind === 'bytes') {
      const parsed = this.parseJsonl(snapshot.active.bytes);
      if (!parsed.ok) {
        return { kind: 'done', result: { outcome: 'unreadable', reasonCode: 'malformed-row' } };
      }
      incidents.push(...parsed.rows);
    }
    return { kind: 'done', result: { outcome: 'listed', incidents } };
  }

  private appendInMemory(record: IncidentRecord, line: Buffer): AppendIncidentResult {
    if (this.memoryBytes + line.length > this.maxFileBytes) {
      if (this.memoryPreviousBytes + this.memoryBytes > MEMORY_PREVIOUS_BYTE_CAP) {
        return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
      }
      this.memoryPrevious = [...this.memoryPrevious, ...this.memory];
      this.memoryPreviousBytes += this.memoryBytes;
      this.memory = [];
      this.memoryBytes = 0;
    }
    this.memory.push(record);
    this.memoryBytes += line.length;
    return { outcome: 'appended' };
  }

  private async appendToFile(line: Buffer): Promise<AppendIncidentResult> {
    const target = this.target;
    const indexPath = this.indexPath;
    const lockPath = this.lockPath;
    if (target === null || indexPath === null || lockPath === null) {
      return { outcome: 'refused', reasonCode: 'store-unreadable' };
    }
    try {
      await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
      return await withFileLock(
        lockPath,
        async (): Promise<AppendIncidentResult> => {
          const indexState = await this.readIndexState();
          if (indexState.kind !== 'ok') {
            return { outcome: 'refused', reasonCode: 'store-unreadable' };
          }
          const segments =
            indexState.recoveredSegment === null
              ? indexState.segments
              : [...indexState.segments, indexState.recoveredSegment];
          // Sealed segments were validated when they were sealed (or, for a recovered one, just below): an append checks
          // that each is still a readable regular file of its indexed length, and re-reads none of them.
          for (const segment of indexState.segments) {
            if (!(await this.sealedSegmentIntact(join(dirname(target), segment.fileName), segment.bytes))) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
          }
          if (indexState.recoveredSegment !== null) {
            const recovered = await this.readBounded(join(dirname(target), indexState.recoveredSegment.fileName));
            const parsedRecovered = recovered.kind === 'bytes' ? this.parseJsonl(recovered.bytes) : null;
            if (parsedRecovered === null || !parsedRecovered.ok || parsedRecovered.trailingBytes > 0) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
          }

          let active = await this.readBounded(target);
          if (active.kind === 'too-large') {
            return { outcome: 'refused', reasonCode: 'store-unreadable' };
          }
          if (indexState.recoveredSegment !== null) {
            if (active.kind !== 'absent') {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            const recoveredIndex: SegmentIndex = { schemaVersion: 1, segments };
            if (!(await this.writeIndexAtomically(recoveredIndex))) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
          }
          let activeBytes = 0;
          if (active.kind === 'bytes') {
            const parsed = this.parseJsonl(active.bytes);
            if (!parsed.ok) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            if (parsed.trailingBytes > 0) {
              const truncated = await this.truncateActive(parsed.completeBytes, active.bytes.length);
              if (!truncated) {
                return { outcome: 'refused', reasonCode: 'store-unreadable' };
              }
            }
            activeBytes = parsed.completeBytes;
          }

          if (activeBytes + line.length > this.maxFileBytes) {
            if (active.kind !== 'bytes' || activeBytes === 0) {
              return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
            }
            const sequence = (segments.at(-1)?.sequence ?? 0) + 1;
            const fileName = `${FILE_NAME}.${sequence}`;
            const segmentPath = join(dirname(target), fileName);
            const nextIndex: SegmentIndex = {
              schemaVersion: 1,
              segments: [
                ...segments,
                { sequence, fileName, bytes: activeBytes },
              ],
            };
            if (serializeSegmentIndex(nextIndex).length > this.indexMaxBytes) {
              return { outcome: 'refused', reasonCode: 'log-budget-exhausted' };
            }
            try {
              await fs.lstat(segmentPath);
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            } catch (error: unknown) {
              if (errorCode(error) !== 'ENOENT') {
                return { outcome: 'refused', reasonCode: 'store-unreadable' };
              }
            }
            try {
              await fs.rename(target, segmentPath);
              await this.syncDirectory(dirname(target));
            } catch {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            if (!(await this.writeIndexAtomically(nextIndex))) {
              return { outcome: 'refused', reasonCode: 'store-unreadable' };
            }
            active = { kind: 'absent' };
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
            await writeAll(handle, line);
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

  private async sealedSegmentIntact(path: string, expectedBytes: number): Promise<boolean> {
    try {
      const stat = await fs.lstat(path);
      if (!stat.isFile() || stat.size !== expectedBytes || stat.size > this.maxFileBytes) {
        return false;
      }
      await fs.access(path, fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  private async truncateActive(completeBytes: number, expectedBytes: number): Promise<boolean> {
    if (this.target === null) {
      return false;
    }
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(this.target, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW);
    } catch {
      return false;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== expectedBytes || stat.size > this.maxFileBytes) {
        return false;
      }
      await handle.truncate(completeBytes);
      await handle.sync();
      return true;
    } catch {
      return false;
    } finally {
      await handle.close();
    }
  }

  private async readIndexState(): Promise<IndexState> {
    if (this.indexPath === null || this.target === null) {
      return { kind: 'ok', segments: [], recoveredSegment: null };
    }
    const file = await this.readBounded(this.indexPath, this.indexMaxBytes);
    let segments: readonly SegmentMetadata[] = [];
    if (file.kind === 'too-large') {
      return { kind: 'malformed' };
    }
    if (file.kind === 'bytes') {
      let value: unknown;
      try {
        value = JSON.parse(file.bytes.toString('utf8'));
      } catch {
        return { kind: 'malformed' };
      }
      const index = parseIndex(value);
      if (index === null) {
        return { kind: 'malformed' };
      }
      segments = index.segments;
      if (segments.length === 0) {
        return { kind: 'malformed' };
      }
    }

    let directoryEntries: string[] = [];
    try {
      directoryEntries = await fs.readdir(dirname(this.target));
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
    const sealedSegments: SegmentMetadata[] = [];
    for (const entry of directoryEntries) {
      const match = SEGMENT_NAME.exec(entry);
      if (match === null) {
        continue;
      }
      const sequence = Number(match[1]);
      if (!Number.isSafeInteger(sequence) || sequence <= 0) {
        return { kind: 'malformed' };
      }
      sealedSegments.push({ sequence, fileName: entry, bytes: 0 });
    }
    sealedSegments.sort((left, right) => left.sequence - right.sequence);

    const indexedNames = new Set(segments.map((segment) => segment.fileName));
    for (const name of indexedNames) {
      if (!sealedSegments.some((segment) => segment.fileName === name)) {
        return { kind: 'malformed' };
      }
    }

    const unindexed = sealedSegments.filter((segment) => !indexedNames.has(segment.fileName));
    if (unindexed.length > 1) {
      return { kind: 'malformed' };
    }
    let recoveredSegment: SegmentMetadata | null = null;
    if (unindexed.length === 1) {
      const candidate = unindexed[0];
      if (candidate === undefined) {
        return { kind: 'malformed' };
      }
      const expectedSequence = (segments.at(-1)?.sequence ?? 0) + 1;
      if (candidate.sequence !== expectedSequence) {
        return { kind: 'malformed' };
      }
      const candidateFile = await this.readBounded(join(dirname(this.target), candidate.fileName));
      if (candidateFile.kind === 'too-large') {
        return { kind: 'too-large' };
      }
      if (candidateFile.kind !== 'bytes') {
        return { kind: 'malformed' };
      }
      recoveredSegment = {
        sequence: candidate.sequence,
        fileName: candidate.fileName,
        bytes: candidateFile.bytes.length,
      };
    }
    return { kind: 'ok', segments, recoveredSegment };
  }

  private async writeIndexAtomically(index: SegmentIndex): Promise<boolean> {
    if (this.indexPath === null) {
      return false;
    }
    const bytes = serializeSegmentIndex(index);
    if (bytes.length > this.indexMaxBytes) {
      return false;
    }
    const temporaryPath = `${this.indexPath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(
        temporaryPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return false;
      }
      await handle.chmod(0o600);
      await writeAll(handle, bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temporaryPath, this.indexPath);
      await this.syncDirectory(dirname(this.indexPath));
      return true;
    } catch {
      return false;
    } finally {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      try {
        await fs.unlink(temporaryPath);
      } catch {
        // ignore
      }
    }
  }

  private async syncDirectory(path: string): Promise<void> {
    const handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private parseJsonl(bytes: Buffer): ParsedJsonl {
    const lastLineFeed = bytes.lastIndexOf(0x0a);
    const complete = lastLineFeed === -1 ? Buffer.alloc(0) : bytes.subarray(0, lastLineFeed + 1);
    const trailingBytes = lastLineFeed === -1 ? bytes.length : bytes.length - lastLineFeed - 1;
    const rows: IncidentRecord[] = [];
    if (complete.length === 0) {
      return { ok: true, rows, completeBytes: 0, trailingBytes };
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(complete);
    } catch {
      return { ok: false };
    }
    const lines = text.split('\n');
    for (let index = 0; index < lines.length - 1; index += 1) {
      let value: unknown;
      try {
        value = JSON.parse(lines[index]);
      } catch {
        return { ok: false };
      }
      const record = parseIncidentRecord(value);
      if (record === null) {
        return { ok: false };
      }
      rows.push(record);
    }
    return { ok: true, rows, completeBytes: complete.length, trailingBytes };
  }

  /**
   * Read at most `cap` bytes from a regular file. A symlink, FIFO, directory
   * or unreadable file throws to the caller; absence is represented separately.
   */
  private async readBounded(target: string, cap = this.maxFileBytes): Promise<FileBytes> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(
        target,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { kind: 'absent' };
      }
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('incident store path is not a regular file');
      }
      if (stat.size > cap) {
        return { kind: 'too-large' };
      }
      const limit = cap + 1;
      const buffer = Buffer.alloc(limit);
      let filled = 0;
      while (filled < limit) {
        const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
        if (bytesRead === 0) {
          break;
        }
        filled += bytesRead;
      }
      if (filled > cap) {
        return { kind: 'too-large' };
      }
      return { kind: 'bytes', bytes: buffer.subarray(0, filled) };
    } finally {
      await handle.close();
    }
  }
}

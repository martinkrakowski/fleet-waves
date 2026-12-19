/**
 * FileOrchestratorTickJournalAdapter implements OrchestratorTickJournalPort as
 * one append-only JSON-lines file per UTC day under
 * `<stateDir>/orchestrator-ticks/`. The journal directory is private (0700),
 * day files are private (0600), and neither a symlinked directory nor a
 * symlinked day file is followed.
 *
 * A record is copied and validated before any filesystem work. The copy is
 * bounded, has a closed key set and is checked against the shared secret-shape
 * registry. Appends use one O_APPEND write of the complete line, so an
 * interrupted write can leave only a torn final line. A torn line is a line the
 * writer never terminated: its bytes are never read back as a record, whether
 * or not they happen to be complete JSON. Reads skip malformed lines and count
 * them; unreadable storage is reported as unreadable rather than as an empty
 * journal.
 */

import { constants as fsConstants, existsSync, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { types } from 'node:util';

import {
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
} from '@fleet/shared';

import type {
  OrchestratorJournalWrite,
  OrchestratorTickJournalPort,
  OrchestratorTickRecord,
} from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';

export const ORCHESTRATOR_TICK_DIRECTORY_NAME = 'orchestrator-ticks';
export const ORCHESTRATOR_TICK_REASONING_MAX_BYTES = 65_536;
export const ORCHESTRATOR_TICK_STRING_MAX_BYTES = 65_536;
export const ORCHESTRATOR_TICK_COLLECTION_MAX = 50;
export const ORCHESTRATOR_TICK_LIST_MAX = 500;
export const ORCHESTRATOR_TICK_KEEP_DAYS = 7;
export const ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES = 67_108_864;
export const ORCHESTRATOR_TICK_MEMORY_MAX_BYTES = 16_777_216;

const TICK_ID_PATTERN = /^tick-[0-9A-Z]{26}$/;
const DAY_FILE_PATTERN = /^ticks-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LINE_FEED = 0x0a;
/**
 * Closes a torn tail so that its bytes can never be read back as a record.
 * The byte is not valid JSON, so a torn line stays malformed even after a
 * later append terminates it.
 */
const TORN_TAIL_INVALIDATOR = '!';
const MILLISECONDS_PER_DAY = 86_400_000;
const MIN_JOURNAL_YEAR = 1_000;
const MAX_JOURNAL_YEAR = 9_999;
export const ORCHESTRATOR_TICK_RECORD_MAX_BYTES = 33_554_432;
const LIST_OUTPUT_MAX_BYTES = 67_108_864;
const PROCESS_FILE_DESCRIPTOR_DIRECTORY = '/proc/self/fd';
const DESCRIPTOR_PATHS_SUPPORTED =
  process.platform === 'linux' && existsSync(PROCESS_FILE_DESCRIPTOR_DIRECTORY);
const RECORD_LIMITS = {
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: ORCHESTRATOR_TICK_COLLECTION_MAX,
  maxNodes: 1_024,
  maxStringLength: ORCHESTRATOR_TICK_REASONING_MAX_BYTES,
} as const;

const MODES = new Set(['shadow', 'act']);
const OUTCOMES = new Set([
  'proposed',
  'actions-applied',
  'no-op',
  'skipped-unchanged',
  'model-unavailable',
  'unparseable',
  'failed',
]);
const ACTION_RESULTS = new Set([
  'queued',
  'applied',
  'refused',
  'not-wired',
  'failed',
  'already-applied',
]);
const DOCUMENTED_AWS_EXAMPLE_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}(?![A-Za-z0-9_])`,
  'g',
);

type UnknownRecord = Record<string, unknown>;

interface JournalEntry {
  readonly record: OrchestratorTickRecord;
  readonly serializedBytes: number;
}

type JournalVisitor = (entry: JournalEntry) => void | Promise<void>;

type ValidatedRecord =
  | {
      readonly ok: true;
      readonly record: OrchestratorTickRecord;
      readonly serialized: string;
      readonly day: string;
    }
  | { readonly ok: false };

export interface FileOrchestratorTickJournalAdapterOptions {
  /** The installation state directory. An absent or blank value uses memory. */
  readonly stateDir?: string;
  /** The trusted Proxy detector used at the record boundary. */
  readonly isProxy?: IsProxy;
}

/** Whether this host can safely address persistent journal children by directory inode. */
export function supportsPersistentOrchestratorTickJournal(): boolean {
  return DESCRIPTOR_PATHS_SUPPORTED;
}

export interface OrchestratorTickListDiagnostics {
  readonly records: readonly OrchestratorTickRecord[];
  readonly skippedMalformedLines: number;
}

/** Raised when the journal exists but cannot be read without following a link. */
export class OrchestratorTickJournalUnreadableError extends Error {
  constructor() {
    super('The orchestrator tick journal is unreadable.');
    this.name = 'OrchestratorTickJournalUnreadableError';
  }
}

/** Raised when the host cannot safely address children through an open directory. */
export class OrchestratorTickJournalUnsupportedPlatformError extends OrchestratorTickJournalUnreadableError {
  constructor() {
    super();
    this.message =
      'Persistent orchestrator tick journals require Linux procfs at /proc/self/fd.';
    this.name = 'OrchestratorTickJournalUnsupportedPlatformError';
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: unknown,
  expected: readonly string[],
): value is UnknownRecord {
  if (!isRecord(value)) {
    return false;
  }
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isBoundedString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') <= ORCHESTRATOR_TICK_STRING_MAX_BYTES
  );
}

function isNonEmptyString(value: unknown): value is string {
  return isBoundedString(value) && value.length > 0;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableNonNegativeNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeNumber(value);
}

function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value);
}

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTickId(value: unknown): value is string {
  return typeof value === 'string' && TICK_ID_PATTERN.test(value);
}

function isDispatchProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'lane', 'reason']) &&
    isNonEmptyString(value['lane']) &&
    isBoundedString(value['reason'])
  );
}

function isStopProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'runId', 'reason']) &&
    isNonEmptyString(value['runId']) &&
    isBoundedString(value['reason'])
  );
}

function isResumeProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'runId', 'reason']) &&
    isNonEmptyString(value['runId']) &&
    isBoundedString(value['reason'])
  );
}

function isCloseProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'workOrderId', 'as', 'reason']) &&
    isNonEmptyString(value['workOrderId']) &&
    value['as'] === 'stopped' &&
    isBoundedString(value['reason'])
  );
}

function isAckProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'id', 'reason']) &&
    isNonEmptyString(value['id']) &&
    isBoundedString(value['reason'])
  );
}

function isEscalateProposal(value: UnknownRecord): boolean {
  return (
    hasExactKeys(value, ['kind', 'text', 'reason']) &&
    isBoundedString(value['text']) &&
    isBoundedString(value['reason'])
  );
}

function isProposal(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value['kind']) {
    case 'dispatch':
      return isDispatchProposal(value);
    case 'stop':
      return isStopProposal(value);
    case 'resume':
      return isResumeProposal(value);
    case 'close':
      return isCloseProposal(value);
    case 'ackFinding':
      return isAckProposal(value);
    case 'escalateToOwner':
      return isEscalateProposal(value);
    default:
      return false;
  }
}

function isVerdict(value: unknown): boolean {
  return (
    hasExactKeys(value, ['index', 'accepted', 'code']) &&
    isIndex(value['index']) &&
    typeof value['accepted'] === 'boolean' &&
    isNonEmptyString(value['code'])
  );
}

function isAction(value: unknown): boolean {
  return (
    hasExactKeys(value, ['index', 'kind', 'ref', 'result', 'entryId']) &&
    isIndex(value['index']) &&
    isNonEmptyString(value['kind']) &&
    isNonEmptyString(value['ref']) &&
    typeof value['result'] === 'string' &&
    ACTION_RESULTS.has(value['result']) &&
    isNullableNonEmptyString(value['entryId'])
  );
}

function isUsage(value: unknown): boolean {
  return (
    hasExactKeys(value, [
      'inputTokens',
      'outputTokens',
      'costUsd',
      'durationMs',
    ]) &&
    isNullableNonNegativeInteger(value['inputTokens']) &&
    isNullableNonNegativeInteger(value['outputTokens']) &&
    isNullableNonNegativeNumber(value['costUsd']) &&
    isNonNegativeInteger(value['durationMs'])
  );
}

function isBoundedCollection(
  value: unknown,
  predicate: (item: unknown) => boolean,
): boolean {
  return (
    Array.isArray(value) &&
    value.length <= ORCHESTRATOR_TICK_COLLECTION_MAX &&
    value.every(predicate)
  );
}

function parseTimestamp(value: unknown): number | null {
  if (!isZonedIsoDateTime(value)) {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  const year = new Date(parsed).getUTCFullYear();
  return year >= MIN_JOURNAL_YEAR && year <= MAX_JOURNAL_YEAR ? parsed : null;
}

function utcDay(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function hasValidTopLevelFields(value: UnknownRecord): boolean {
  return (
    isTickId(value['tickId']) &&
    parseTimestamp(value['startedAt']) !== null &&
    typeof value['modeConfigured'] === 'string' &&
    MODES.has(value['modeConfigured']) &&
    typeof value['modeApplied'] === 'string' &&
    MODES.has(value['modeApplied']) &&
    isNonEmptyString(value['snapshotHash']) &&
    isNonNegativeInteger(value['snapshotBytes']) &&
    isNullableNonEmptyString(value['seatId']) &&
    typeof value['outcome'] === 'string' &&
    OUTCOMES.has(value['outcome']) &&
    isBoundedString(value['reasoning']) &&
    Buffer.byteLength(value['reasoning'], 'utf8') <=
      ORCHESTRATOR_TICK_REASONING_MAX_BYTES &&
    isNullableNonEmptyString(value['appliedFor'])
  );
}

function hasValidCollections(value: UnknownRecord): boolean {
  return (
    isBoundedCollection(value['proposals'], isProposal) &&
    isBoundedCollection(value['verdicts'], isVerdict) &&
    isBoundedCollection(value['actions'], isAction) &&
    (value['usage'] === null || isUsage(value['usage']))
  );
}

function containsCredentialShape(value: unknown): boolean {
  if (typeof value === 'string') {
    return LANE_DIFF_SECRET_PATTERNS.some((pattern) => {
      const scanned =
        pattern.name === 'aws-access-key'
          ? value.replace(DOCUMENTED_AWS_EXAMPLE_PATTERN, ' ')
          : value;
      return pattern.regex.test(scanned);
    });
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsCredentialShape(item));
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsCredentialShape(item));
  }
  return false;
}

function validateRecord(input: unknown, isProxy: IsProxy): ValidatedRecord {
  const snapshot = snapshotPlainData(input, isProxy, RECORD_LIMITS);
  if (!snapshot.ok || !isRecord(snapshot.value)) {
    return { ok: false };
  }
  const value = snapshot.value;
  if (
    !hasExactKeys(value, [
      'tickId',
      'startedAt',
      'modeConfigured',
      'modeApplied',
      'snapshotHash',
      'snapshotBytes',
      'seatId',
      'outcome',
      'reasoning',
      'proposals',
      'verdicts',
      'actions',
      'usage',
      'appliedFor',
    ])
  ) {
    return { ok: false };
  }
  if (!hasValidTopLevelFields(value) || !hasValidCollections(value)) {
    return { ok: false };
  }
  if (containsCredentialShape(value)) {
    return { ok: false };
  }
  const startedAt = parseTimestamp(value['startedAt']);
  if (startedAt === null) {
    return { ok: false };
  }
  const serialized = JSON.stringify(value);
  if (
    serialized === undefined ||
    Buffer.byteLength(serialized, 'utf8') > ORCHESTRATOR_TICK_RECORD_MAX_BYTES
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    record: value as unknown as OrchestratorTickRecord,
    serialized,
    day: utcDay(startedAt),
  };
}

function dayFromFileName(name: string): string | null {
  const match = DAY_FILE_PATTERN.exec(name);
  if (match === null) {
    return null;
  }
  const day = match[1];
  if (Number(day.slice(0, 4)) < MIN_JOURNAL_YEAR) {
    return null;
  }
  const parsed = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(parsed) || utcDay(parsed) !== day) {
    return null;
  }
  return day;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? (error as { readonly code?: string }).code
    : undefined;
}

/** Uses the held directory inode so a path replacement cannot redirect a child operation. */
function descriptorPath(handle: FileHandle, name?: string): string {
  if (!DESCRIPTOR_PATHS_SUPPORTED) {
    throw new OrchestratorTickJournalUnsupportedPlatformError();
  }
  const base = join(PROCESS_FILE_DESCRIPTOR_DIRECTORY, String(handle.fd));
  return name === undefined ? base : join(base, name);
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) {
    return 0;
  }
  return Math.min(ORCHESTRATOR_TICK_LIST_MAX, Math.max(0, Math.floor(limit)));
}

function insertNewest(candidates: JournalEntry[], entry: JournalEntry): void {
  const timestamp = Date.parse(entry.record.startedAt);
  const index = candidates.findIndex(
    (candidate) => Date.parse(candidate.record.startedAt) <= timestamp,
  );
  if (index === -1) {
    candidates.push(entry);
  } else {
    candidates.splice(index, 0, entry);
  }
}

function cutoffDay(nowTimestamp: number, keepDays: number): string | null {
  if (!Number.isSafeInteger(keepDays) || keepDays < 0) {
    return null;
  }
  const now = new Date(nowTimestamp);
  const startOfDay = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const cutoff = startOfDay - keepDays * MILLISECONDS_PER_DAY;
  if (!Number.isFinite(cutoff) || Math.abs(cutoff) > 8_640_000_000_000_000) {
    return null;
  }
  return utcDay(cutoff);
}

export class FileOrchestratorTickJournalAdapter implements OrchestratorTickJournalPort {
  private readonly directory: string | null;
  private readonly isProxy: IsProxy;
  private readonly memory: JournalEntry[] = [];
  private memoryBytes = 0;

  constructor(options: FileOrchestratorTickJournalAdapterOptions = {}) {
    const stateDir = options.stateDir?.trim();
    this.directory =
      stateDir === undefined || stateDir.length === 0
        ? null
        : join(stateDir, ORCHESTRATOR_TICK_DIRECTORY_NAME);
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async append(
    record: OrchestratorTickRecord,
  ): Promise<OrchestratorJournalWrite> {
    let validated: ValidatedRecord;
    try {
      validated = validateRecord(record, this.isProxy);
    } catch {
      return { ok: false, reason: 'invalid-record' };
    }
    if (!validated.ok) {
      return { ok: false, reason: 'invalid-record' };
    }
    try {
      if (this.directory === null) {
        const serializedBytes = Buffer.byteLength(validated.serialized, 'utf8');
        if (
          this.memoryBytes + serializedBytes >
          ORCHESTRATOR_TICK_MEMORY_MAX_BYTES
        ) {
          return { ok: false, reason: 'io' };
        }
        this.memory.push({ record: validated.record, serializedBytes });
        this.memoryBytes += serializedBytes;
        return { ok: true };
      }
      await this.appendToDayFile(validated.serialized, validated.day);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'io' };
    }
  }

  async list(query: {
    since?: string;
    limit: number;
  }): Promise<readonly OrchestratorTickRecord[]> {
    const listed = await this.listWithDiagnostics(query);
    return listed.records;
  }

  async listWithDiagnostics(query: {
    since?: string;
    limit: number;
  }): Promise<OrchestratorTickListDiagnostics> {
    try {
      const limit = boundedLimit(query.limit);
      const hasSince = query.since !== undefined;
      const since = hasSince ? parseTimestamp(query.since) : null;
      const include = (record: OrchestratorTickRecord): boolean =>
        !hasSince || (since !== null && Date.parse(record.startedAt) >= since);
      const candidates: JournalEntry[] = [];
      let outputBytes = 0;
      const skippedMalformedLines = await this.scanJournal((entry) => {
        if (limit === 0 || !include(entry.record)) {
          return;
        }
        if (entry.serializedBytes > LIST_OUTPUT_MAX_BYTES) {
          return;
        }
        insertNewest(candidates, entry);
        outputBytes += entry.serializedBytes;
        while (candidates.length > limit) {
          const removed = candidates.pop();
          if (removed !== undefined) {
            outputBytes -= removed.serializedBytes;
          }
        }
        while (outputBytes > LIST_OUTPUT_MAX_BYTES) {
          const removed = candidates.pop();
          if (removed === undefined) {
            break;
          }
          outputBytes -= removed.serializedBytes;
        }
      });
      return {
        records: candidates.map((candidate) => candidate.record),
        skippedMalformedLines,
      };
    } catch (error: unknown) {
      if (error instanceof OrchestratorTickJournalUnreadableError) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
  }

  async get(tickId: string): Promise<OrchestratorTickRecord | null> {
    if (!isTickId(tickId)) {
      return null;
    }
    try {
      const found: { value: JournalEntry | null } = { value: null };
      await this.scanJournal((entry) => {
        if (entry.record.tickId !== tickId) {
          return;
        }
        if (
          found.value === null ||
          Date.parse(entry.record.startedAt) >=
            Date.parse(found.value.record.startedAt)
        ) {
          found.value = entry;
        }
      });
      return found.value?.record ?? null;
    } catch (error: unknown) {
      if (error instanceof OrchestratorTickJournalUnreadableError) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
  }

  async prune(
    nowIso: string,
    keepDays: number = ORCHESTRATOR_TICK_KEEP_DAYS,
  ): Promise<number> {
    const now = parseTimestamp(nowIso);
    if (now === null) {
      return 0;
    }
    const cutoff = cutoffDay(now, keepDays);
    if (cutoff === null) {
      return 0;
    }
    if (this.directory === null) {
      return this.pruneMemory(cutoff);
    }
    return this.pruneFiles(cutoff);
  }

  private async appendToDayFile(
    serialized: string,
    day: string,
  ): Promise<void> {
    const directoryHandle = await this.openPrivateDirectory();
    try {
      const target = descriptorPath(directoryHandle, `ticks-${day}.jsonl`);
      const flags =
        fsConstants.O_RDWR |
        fsConstants.O_CREAT |
        fsConstants.O_APPEND |
        fsConstants.O_NOFOLLOW |
        fsConstants.O_NONBLOCK;
      const handle = await fs.open(target, flags, 0o600);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new Error('The tick journal day file is not a regular file.');
        }
        await handle.chmod(0o600);
        const prefix = await this.linePrefix(handle, stat.size);
        const payload = Buffer.from(`${prefix}${serialized}\n`, 'utf8');
        if (
          stat.size + payload.byteLength >
          ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES
        ) {
          throw new Error('The tick journal day file reached its byte budget.');
        }
        const written = await handle.write(payload);
        if (written.bytesWritten !== payload.byteLength) {
          throw new Error('The tick journal append was incomplete.');
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
    } finally {
      await directoryHandle.close();
    }
  }

  /**
   * Closes a prior torn tail without rewriting it; the new record remains one
   * line. The closing byte is not valid JSON, so the torn bytes stay an
   * unreadable line once a later append terminates them: a torn record never
   * comes back as a record.
   */
  private async linePrefix(handle: FileHandle, size: number): Promise<string> {
    if (size === 0) {
      return '';
    }
    const finalByte = Buffer.alloc(1);
    const read = await handle.read(finalByte, 0, 1, size - 1);
    if (read.bytesRead === 1 && finalByte[0] === LINE_FEED) {
      return '';
    }
    return `${TORN_TAIL_INVALIDATOR}\n`;
  }

  private async openPrivateDirectory(): Promise<FileHandle> {
    if (!DESCRIPTOR_PATHS_SUPPORTED) {
      throw new OrchestratorTickJournalUnsupportedPlatformError();
    }
    const directory = this.directory as string;
    try {
      const existing = await fs.lstat(directory);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error('The tick journal path is not a directory.');
      }
    } catch (error: unknown) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const flags =
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
    const handle = await fs.open(directory, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isDirectory()) {
        throw new Error('The tick journal path is not a directory.');
      }
      await handle.chmod(0o700);
      return handle;
    } catch (error: unknown) {
      await handle.close();
      throw error;
    }
  }

  private async openExistingDirectory(): Promise<FileHandle | null> {
    if (!DESCRIPTOR_PATHS_SUPPORTED) {
      throw new OrchestratorTickJournalUnsupportedPlatformError();
    }
    const directory = this.directory as string;
    const flags =
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
    let handle: FileHandle;
    try {
      handle = await fs.open(directory, flags);
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return null;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
    try {
      const stat = await handle.stat();
      if (!stat.isDirectory()) {
        throw new OrchestratorTickJournalUnreadableError();
      }
      return handle;
    } catch (error: unknown) {
      await handle.close();
      throw error;
    }
  }

  private async scanJournal(visitor: JournalVisitor): Promise<number> {
    if (this.directory === null) {
      for (const entry of [...this.memory]) {
        await visitor(entry);
      }
      return 0;
    }
    const directoryHandle = await this.openExistingDirectory();
    if (directoryHandle === null) {
      return 0;
    }
    try {
      const names = await this.dayFileNames(directoryHandle);
      let skippedMalformedLines = 0;
      for (const name of names) {
        skippedMalformedLines += await this.scanDayFile(
          descriptorPath(directoryHandle, name),
          visitor,
        );
      }
      return skippedMalformedLines;
    } finally {
      await directoryHandle.close();
    }
  }

  private async dayFileNames(directoryHandle: FileHandle): Promise<string[]> {
    try {
      const names = await fs.readdir(descriptorPath(directoryHandle));
      return names
        .filter((name) => dayFromFileName(name) !== null)
        .sort((left, right) => right.localeCompare(left));
    } catch (error: unknown) {
      if (error instanceof OrchestratorTickJournalUnreadableError) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
  }

  /**
   * Yields complete lines while discarding an overlong line without retaining
   * it. A final line the writer never terminated is a torn append: it is
   * yielded as `null`, so it is skipped and counted and never parsed as a
   * record even when its bytes are complete JSON.
   */
  private async *boundedLines(stream: Readable): AsyncGenerator<Buffer | null> {
    const chunks: Buffer[] = [];
    let length = 0;
    let overflow = false;
    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(LINE_FEED, cursor);
        const end = newline === -1 ? chunk.length : newline;
        const segment = chunk.subarray(cursor, end);
        if (!overflow) {
          if (length + segment.length > ORCHESTRATOR_TICK_RECORD_MAX_BYTES) {
            overflow = true;
            chunks.length = 0;
            length = 0;
          } else {
            chunks.push(segment);
            length += segment.length;
          }
        }
        cursor = end;
        if (newline === -1) {
          break;
        }
        yield overflow ? null : Buffer.concat(chunks, length);
        chunks.length = 0;
        length = 0;
        overflow = false;
        cursor = newline + 1;
      }
    }
    if (overflow || length > 0) {
      yield null;
    }
  }

  private async scanDayFile(
    path: string,
    visitor: JournalVisitor,
  ): Promise<number> {
    const flags =
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
    let handle: FileHandle;
    try {
      handle = await fs.open(path, flags);
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return 0;
      }
      throw new OrchestratorTickJournalUnreadableError();
    }
    let skippedMalformedLines = 0;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new OrchestratorTickJournalUnreadableError();
      }
      const stream = handle.createReadStream({ autoClose: false });
      try {
        for await (const line of this.boundedLines(stream)) {
          if (line === null) {
            skippedMalformedLines += 1;
            continue;
          }
          const text = line.toString('utf8');
          if (text.length === 0) {
            skippedMalformedLines += 1;
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text) as unknown;
          } catch {
            skippedMalformedLines += 1;
            continue;
          }
          let validated: ValidatedRecord;
          try {
            validated = validateRecord(parsed, this.isProxy);
          } catch {
            skippedMalformedLines += 1;
            continue;
          }
          if (!validated.ok) {
            skippedMalformedLines += 1;
            continue;
          }
          await visitor({
            record: validated.record,
            serializedBytes: Buffer.byteLength(validated.serialized, 'utf8'),
          });
        }
      } finally {
        stream.destroy();
      }
    } catch (error: unknown) {
      if (error instanceof OrchestratorTickJournalUnreadableError) {
        throw error;
      }
      throw new OrchestratorTickJournalUnreadableError();
    } finally {
      await handle.close();
    }
    return skippedMalformedLines;
  }

  private pruneMemory(cutoff: string): number {
    let removed = 0;
    for (let index = this.memory.length - 1; index >= 0; index -= 1) {
      const entry = this.memory[index];
      const startedAt = parseTimestamp(entry.record.startedAt);
      if (startedAt !== null && utcDay(startedAt) < cutoff) {
        this.memory.splice(index, 1);
        this.memoryBytes -= entry.serializedBytes;
        removed += 1;
      }
    }
    return removed;
  }

  private async pruneFiles(cutoff: string): Promise<number> {
    const directoryHandle = await this.openExistingDirectory();
    if (directoryHandle === null) {
      return 0;
    }
    try {
      const names = await this.dayFileNames(directoryHandle);
      let removed = 0;
      for (const name of names) {
        const day = dayFromFileName(name);
        if (day === null || day >= cutoff) {
          continue;
        }
        const path = descriptorPath(directoryHandle, name);
        try {
          const stat = await fs.lstat(path);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new OrchestratorTickJournalUnreadableError();
          }
          await fs.unlink(path);
          removed += 1;
        } catch (error: unknown) {
          if (errorCode(error) !== 'ENOENT') {
            throw new OrchestratorTickJournalUnreadableError();
          }
        }
      }
      return removed;
    } finally {
      await directoryHandle.close();
    }
  }
}
